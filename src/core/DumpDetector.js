'use strict';

/**
 * DumpDetector (v3)
 * =================
 * 接收 LaserStream 推送的交易，解析其是否为：
 *   - 涉及监控代币的 swap
 *   - 方向为 SELL（base → SOL）
 *   - 卖出 SOL >= 阈值
 *   - 单笔自身造成 priceImpact <= -10%
 *
 * v3 vs v2：
 * 新增 CPI 路由检测（Jupiter / OKX / Flash / Trojan 等 bot 通过 CPI 调 Pump AMM）。
 * 这类交易 pool_base_vault 在 accountKeys 中，但 pool_quote_vault 不在
 * （Jupiter 用中间 WSOL wrapping 账户路由）。
 * v3 回退逻辑：仅凭 base_vault 余额变化 + SOL native balance 推算价格。
 *
 * 解析路径：
 *   1. 完整路径：pool_base_vault + pool_quote_vault 都在 accountKeys
 *      → 直接读两个 vault 余额变化，精确算价格和方向
 *   2. CPI 回退路径：pool_base_vault 在但 pool_quote_vault 不在
 *      → 读 base_vault 余额变化 + SOL native balance 推算
 *      → 标记 source='cpi' 供下游判断
 *   3. 完全缺失：两个 vault 都不在 → 跳过（可能走别的 DEX）
 *
 * priceTick：仅当 pool 已知时才 emit（保证 PriceTracker 拿到的价格质量）
 */

const EventEmitter = require('events');
const bs58Lib = require('bs58');
const bs58 = bs58Lib.default || bs58Lib;
const { config } = require('../config');
const { getMonitor } = require('../monitor/HealthMonitor');

const monitor = getMonitor();
monitor.registerModule('DumpDetector', { staleMs: 120_000, label: 'Dump Detector' });

const WSOL_MINT = 'So11111111111111111111111111111111111111112';
const PUMP_AMM_PROGRAM_ID = config.programs.pumpAmm;

function encodeBase58(value) {
  if (value == null) return null;
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return bs58.encode(value);
  if (value instanceof Uint8Array) return bs58.encode(Buffer.from(value));
  return null;
}

class DumpDetector extends EventEmitter {
  constructor(tokenRegistry) {
    super();
    this.tokenRegistry = tokenRegistry;
    this.poolStateCache = null;

    // v3.17.13: 短窗口累计砸盘追踪
    //   记录每个 mint 最近 N 秒内的所有卖出，用于检测 rug
    //   格式: mint → [{ sellSol, priceBefore, priceAfter, ts }, ...]
    this._recentSells = new Map();
    this._recentSellWindowMs = 10_000; // 追踪最近 10 秒

    // 定期清理过期记录
    this._recentSellCleanup = setInterval(() => {
      const cutoff = Date.now() - this._recentSellWindowMs;
      for (const [mint, sells] of this._recentSells) {
        while (sells.length > 0 && sells[0].ts < cutoff) sells.shift();
        if (sells.length === 0) this._recentSells.delete(mint);
      }
    }, 5_000);
    if (this._recentSellCleanup.unref) this._recentSellCleanup.unref();
  }

  setPoolStateCache(cache) {
    this.poolStateCache = cache;
  }

  /**
   * v3.17.13: 获取代币最近 N 秒内的累计砸盘统计
   * @returns {{ totalSellSol, cumImpactPct, sellCount, oldestTs } | null}
   */
  getRecentDumpStats(mint) {
    const sells = this._recentSells.get(mint);
    if (!sells || sells.length === 0) return null;
    const totalSellSol = sells.reduce((s, x) => s + x.sellSol, 0);
    const first = sells[0];
    const last = sells[sells.length - 1];
    let cumImpactPct = 0;
    if (first.priceBefore > 0 && last.priceAfter > 0) {
      cumImpactPct = ((first.priceBefore - last.priceAfter) / first.priceBefore) * 100;
    }
    return { totalSellSol, cumImpactPct, sellCount: sells.length, oldestTs: first.ts };
  }

  /**
   * v3.17.20: 返回最近窗口内**单笔最大**卖出（含其 impact），用于分析竞争对手
   *   "跟着多大的砸单买入"。竞争对手 BUY 落链通常在触发砸单后 1-2 slot 内，
   *   10 秒窗口足够覆盖。返回 null 表示该 mint 近期没有记录到卖单
   *   （可能竞争对手跟的是我们没解析到的砸单，或买入并非砸单驱动）。
   * @returns {{ maxSingleSellSol, maxSellImpactPct, totalSellSol, sellCount } | null}
   */
  getRecentMaxSell(mint) {
    const sells = this._recentSells.get(mint);
    if (!sells || sells.length === 0) return null;
    let maxSingleSellSol = 0;
    let maxSellImpactPct = 0;
    let maxSellSlot = null;
    let totalSellSol = 0;
    for (const s of sells) {
      totalSellSol += s.sellSol;
      if (s.sellSol > maxSingleSellSol) {
        maxSingleSellSol = s.sellSol;
        maxSellSlot = s.slot || null;
        if (s.priceBefore > 0 && s.priceAfter > 0) {
          maxSellImpactPct = ((s.priceBefore - s.priceAfter) / s.priceBefore) * 100;
        }
      }
    }
    return { maxSingleSellSol, maxSellImpactPct, maxSellSlot, totalSellSol, sellCount: sells.length };
  }

  handleTransaction(txMessage) {
    monitor.inc('DumpDetector.txParsed', 1, 'DumpDetector');
    monitor.beat('DumpDetector', 'parse');
    try {
      const parsed = this._parseTx(txMessage);
      if (!parsed) {
        monitor.inc('DumpDetector.parsedNull', 1, 'DumpDetector');
        return;
      }

      // emit priceTick (DumpDetector 只 emit "可信"价格——pool 已知的)
      // v3.17.17: 带 side + quoteAmount + poolQuoteAfter 让 RSI 能做 volume-weighted
      monitor.inc('DumpDetector.priceTicks', 1, 'DumpDetector');
      this.emit('priceTick', {
        mint: parsed.baseMint,
        price: parsed.priceAfter,
        ts: parsed.ts,
        poolAddress: parsed.poolAddress,
        side: parsed.side,                 // 'BUY' | 'SELL'
        solVolume: parsed.quoteAmount,     // 这笔交易的 SOL 体积
        poolQuoteAfter: parsed.poolQuoteAfter, // 池子当前 SOL
      });

      // v3.17.20: emit swapParsed —— 给 CompetitorTracker 用。
      //   每一笔被监控代币上的 swap(无论 BUY/SELL)都带上 signer(钱包)、side、SOL 体积、价格。
      //   CompetitorTracker 只关心被追踪钱包的交易,其余直接忽略,零额外开销。
      this.emit('swapParsed', {
        mint: parsed.baseMint,
        symbol: parsed.symbol,
        signer: parsed.signer,             // 交易钱包(竞争对手地址比对用)
        side: parsed.side,                 // 'BUY' | 'SELL'
        solVolume: parsed.quoteAmount,     // 这笔 swap 的 SOL 体积
        price: parsed.priceAfter,
        ts: parsed.ts,
        slot: parsed.slot,
        signature: parsed.signature,
        poolAddress: parsed.poolAddress,
      });

      // 仅卖单进入下游判定
      if (parsed.side !== 'SELL') return;

      const sellSol = parsed.quoteAmount; // 用户得到的 quote (SOL)
      const priceImpactPct = -parsed.priceChangePct; // 转为正数表示跌幅
      const poolQuoteAfter = parsed.poolQuoteAfter; // 池子 SOL 余额

      // v3.10: 三条过滤
      // 1. sellSol 下限（决心卖单）
      // 2. priceImpact 在区间 [min, max]：太小没反弹空间；太大说明池子已经空了/流动性危险
      // 3. 池子流动性下限：太小的池子进出滑点大，容易亏在 spread 上
      const passSize = sellSol >= config.strategy.minSellSol;
      const passImpact = priceImpactPct >= config.strategy.minPriceImpactPct
                      && priceImpactPct <= config.strategy.maxPriceImpactPct;
      const passLiquidity = poolQuoteAfter >= config.strategy.minPoolQuoteSol;
      const passAll = passSize && passImpact && passLiquidity;

      this.emit('sellAnalyzed', {
        mint: parsed.baseMint,
        symbol: parsed.symbol,
        sellSol,
        priceImpactPct,
        poolQuoteAfter,
        passSize,
        passImpact,
        passLiquidity,
        seller: parsed.signer,
        signature: parsed.signature,
        ts: parsed.ts,
        poolAddress: parsed.poolAddress,
        priceAfter: parsed.priceAfter,
        priceBefore: parsed.priceBefore,
      });

      // v3.17.15: 跨 slot RUG 检测已移除 — RUG 必须同 slot（相同 GAS）才算

      // v3.17.13: 记录所有卖出（不管是否通过过滤），用于累计砸盘检测
      const recentMint = parsed.baseMint;
      if (!this._recentSells.has(recentMint)) {
        this._recentSells.set(recentMint, []);
      }
      this._recentSells.get(recentMint).push({
        sellSol,
        priceBefore: parsed.priceBefore,
        priceAfter: parsed.priceAfter,
        ts: parsed.ts,
        slot: parsed.slot || null, // v3.17.20: 供 CompetitorTracker 算 dump→buy slot lag
      });

      if (passAll) {
        // v3.17.16 (FAST-PATH): 立即 emit dumpSignal，零延迟
        //
        // 上一版 (v3.17.15) 加了 500ms setTimeout 等"是否有协调出货"，
        // 但 500ms = 1.25 slot，让所有单笔砸单都晚 1-2 个 slot 才发信号，
        // 导致 BUY 永远买在反弹之后，亏多赚少（实战已验证）。
        //
        // 新策略：
        //   - 单笔 passAll 的砸单：立即 emit（追求最快进 BUY 通道）
        //   - 同 slot 协调出货检测：放在 SignalEngine 层做（dedup map 已经能
        //     防止同一 mint 短时间内重复触发）
        //   - 仍然把这笔记到 slot 桶里供 AGGREGATED 路径使用，但 _checkSlotBucket
        //     里有 bucket.fired 的标记防止 single 已经 fire 后 AGGREGATED 再 fire
        if (process.env.DUMP_SIGNAL_DEBUG === 'true') {
          console.log(
            `[DumpDetector] 🚨 dump signal (fast-path): ${parsed.symbol || parsed.baseMint.slice(0, 6)} ` +
            `sellSol=${sellSol.toFixed(2)} impact=${priceImpactPct.toFixed(1)}% ` +
            `slot=${parsed.slot} sig=${parsed.signature?.slice(0, 12) || 'n/a'}..`,
          );
        }
        monitor.inc('DumpDetector.dumpSignals', 1, 'DumpDetector');
        this._emitSingleDumpSignal(parsed, sellSol, priceImpactPct, poolQuoteAfter);
        // 把这笔加入 slot 桶，但标记 fired=true（避免 AGGREGATED 路径重复 emit）
        this._accumulateSlotSell(parsed, /* alreadyFired */ true);
      } else {
        // v3.17.14: 同 slot 聚合检测
        // 同一 slot 内多笔小卖单可能累积成大砸盘，单笔检测不到
        // 每笔小单记录到 slot 桶，立即检查桶内总 SOL 和累积 impact
        this._accumulateSlotSell(parsed);
      }
    } catch (err) {
      monitor.inc('DumpDetector.parseErrors', 1, 'DumpDetector');
      monitor.recordError('DumpDetector', err, {
        signature: this._extractSignature(txMessage?.transaction),
      });
      console.error(`[DumpDetector] parse error: ${err.message}`);
    }
  }

  /**
   * v3.17.14: 同 slot 卖单实时聚合
   * 同一 slot 内对同一 mint 的多笔小卖单累积为一次大砸盘检测
   * 实战：Bear 同 slot 7 笔小单 (8-16 SOL)，单笔 impact 不够，但累积 95 SOL / 40%+
   * 
   * 关键：每收到一笔就立即检查聚合结果，不等待！
   * 同 slot 交易在 LaserStream 里通常几十毫秒内连续到达，
   * 等待 2 秒 = 错过 5 个 slot = 来不及买入
   */
  _slotSells = new Map(); // key: `${slot}:${mint}` → { sells: [...], fired }
  _slotSellCleanup = null;

  /**
   * v3.17.16: 立即 emit 单笔 dumpSignal（零延迟）
   * 不再做"等 500ms 看是否协调出货"——协调出货检测靠：
   *   1) SignalEngine 层的 sellerTxDedupMs / sellerMintDedupMs（不会同一 mint 反复触发）
   *   2) AGGREGATED 路径（多卖家小单累计达到阈值时另发 _aggregated signal）
   *   3) RUG 信号（同 slot 5+ 卖家 → 强制卖出）
   */
  _emitSingleDumpSignal(parsed, sellSol, priceImpactPct, poolQuoteAfter) {
    this.emit('dumpSignal', {
      mint: parsed.baseMint,
      symbol: parsed.symbol,
      sellSol,
      priceImpactPct,
      poolQuoteAfter,
      seller: parsed.signer,
      signature: parsed.signature,
      ts: parsed.ts,
      slot: parsed.slot,
      poolAddress: parsed.poolAddress,
      poolBaseVault: parsed.poolBaseVault,
      poolQuoteVault: parsed.poolQuoteVault,
      priceAfter: parsed.priceAfter,
      priceBefore: parsed.priceBefore,
      baseDecimals: parsed.baseDecimals,
      quoteDecimals: parsed.quoteDecimals,
    });
  }

  _accumulateSlotSell(parsed, alreadyFired = false) {
    const key = `${parsed.slot}:${parsed.baseMint}`;
    let bucket = this._slotSells.get(key);
    if (!bucket) {
      bucket = { sells: [], fired: false };
      this._slotSells.set(key, bucket);
    }

    // 仍然 push 到 bucket(用于 RUG 检测计数,即使 buy signal 已经 fired)
    bucket.sells.push({
      mint: parsed.baseMint,
      sellSol: parsed.quoteAmount,
      priceImpactPct: -parsed.priceChangePct,
      poolQuoteAfter: parsed.poolQuoteAfter,
      seller: parsed.signer,
      signature: parsed.signature,
      ts: parsed.ts,
      slot: parsed.slot,
      symbol: parsed.symbol,
      poolAddress: parsed.poolAddress,
      priceBefore: parsed.priceBefore,
      priceAfter: parsed.priceAfter,
      poolBaseVault: parsed.poolBaseVault,
      poolQuoteVault: parsed.poolQuoteVault,
      baseDecimals: parsed.baseDecimals,
      quoteDecimals: parsed.quoteDecimals,
    });

    if (alreadyFired) {
      // v3.17.16: 调用方已经发出 single signal,标记 fired 避免后续 AGGREGATED 二次发射
      bucket.fired = true;
    }

    if (bucket.fired) {
      // 已经 fired(无论本次 single 还是历史 AGGREGATED),不再检查 _checkSlotBucket(避免重复 buy signal)
      // 但 RUG 检测仍然要跑(独立 rugFired 标志保护)
      const totalSellSol = bucket.sells.reduce((s, x) => s + x.sellSol, 0);
      const sellers = [...new Set(bucket.sells.map(s => s.seller).filter(Boolean))];
      this._checkRug(bucket, totalSellSol, sellers, bucket.sells[bucket.sells.length - 1]);
    } else {
      // 立即检查聚合结果!(内部会跑 _checkRug)
      this._checkSlotBucket(key);
    }

    // 延迟清理过期桶（10 秒后清理，防内存泄漏）
    if (!this._slotSellCleanup) {
      this._slotSellCleanup = setTimeout(() => {
        this._slotSells.clear();
        this._slotSellCleanup = null;
      }, 10_000);
      if (this._slotSellCleanup.unref) this._slotSellCleanup.unref();
    }
  }

  _checkSlotBucket(key) {
    const bucket = this._slotSells.get(key);
    if (!bucket || bucket.sells.length < 2) return;

    // 聚合计算
    const totalSellSol = bucket.sells.reduce((sum, s) => sum + s.sellSol, 0);
    const lastSell = bucket.sells[bucket.sells.length - 1];
    const firstSell = bucket.sells[0];
    // 累积 impact：从第一笔的 priceBefore 到最后一笔的 priceAfter
    const priceBefore = firstSell.priceBefore;
    const priceAfter = lastSell.priceAfter;
    let cumulativeImpactPct = 0;
    if (priceBefore > 0 && priceAfter > 0) {
      cumulativeImpactPct = ((priceBefore - priceAfter) / priceBefore) * 100;
    }
    const poolQuoteAfter = lastSell.poolQuoteAfter;
    const sellers = [...new Set(bucket.sells.map(s => s.seller).filter(Boolean))];

    // 过滤
    const passSize = totalSellSol >= config.strategy.minSellSol;
    const passImpact = cumulativeImpactPct >= config.strategy.minPriceImpactPct
                    && cumulativeImpactPct <= config.strategy.maxPriceImpactPct;
    const passLiquidity = poolQuoteAfter >= config.strategy.minPoolQuoteSol;

    if (!passSize || !passImpact || !passLiquidity) {
      // 还不够触发 AGGREGATED buy signal，但仍要检查 RUG（防止只数小卖单的场景漏掉）
      this._checkRug(bucket, totalSellSol, sellers, lastSell);
      return;
    }

    // 达标！立即触发聚合信号
    bucket.fired = true;
    monitor.inc('DumpDetector.dumpSignalsAggregated', 1, 'DumpDetector');
    console.log(
      `[DumpDetector] 🚨🚨 AGGREGATED dump signal: ${lastSell.symbol || '???'} ` +
      `${bucket.sells.length} sells in slot ${lastSell.slot}, ` +
      `totalSellSol=${totalSellSol.toFixed(1)} cumImpact=${cumulativeImpactPct.toFixed(1)}% ` +
      `poolAfter=${(poolQuoteAfter || 0).toFixed(0)} SOL sellers=${sellers.join(',')}`,
    );
    this.emit('dumpSignal', {
      mint: lastSell.mint || bucket.sells[0].mint,
      symbol: lastSell.symbol,
      sellSol: totalSellSol,
      priceImpactPct: cumulativeImpactPct,
      poolQuoteAfter,
      seller: sellers[0], // 主卖家（第一个）
      signature: lastSell.signature, // 用最后一笔的 sig
      ts: lastSell.ts,
      slot: lastSell.slot,
      poolAddress: lastSell.poolAddress,
      poolBaseVault: lastSell.poolBaseVault,
      poolQuoteVault: lastSell.poolQuoteVault,
      priceAfter: lastSell.priceAfter,
      priceBefore: firstSell.priceBefore,
      baseDecimals: lastSell.baseDecimals,
      quoteDecimals: lastSell.quoteDecimals,
      _aggregated: true, // 标记为聚合信号
      _sellCount: bucket.sells.length,
      _sellers: sellers,
    });

    // RUG 检测一并执行
    this._checkRug(bucket, totalSellSol, sellers, lastSell);
  }

  /**
   * v3.17.16: RUG 检测独立路径
   *   同 slot 5+ 笔卖出、合计 ≥ 5 SOL → 强制卖出持仓
   *   不依赖 bucket.fired 状态，无论 single 还是 AGGREGATED 路径 fire 过都仍然检查
   *   防止 RUG 在 single fire 之后才到的小卖单中被漏掉
   */
  _checkRug(bucket, totalSellSol, sellers, lastSell) {
    if (bucket.rugFired) return; // 已经发过 rug signal
    if (bucket.sells.length < 5 || totalSellSol < 5) return;
    bucket.rugFired = true;
    monitor.inc('DumpDetector.rugSignals', 1, 'DumpDetector');
    console.log(
      `[DumpDetector] 🚨🚨🚨 RUG PULL detected: ${lastSell.symbol || '???'} ` +
      `${bucket.sells.length} sells in slot ${lastSell.slot}, ` +
      `totalSellSol=${totalSellSol.toFixed(1)} SOL, ${sellers.length} sellers — forcing exit`,
    );
    this.emit('rugSignal', {
      mint: lastSell.mint || bucket.sells[0].mint,
      symbol: lastSell.symbol,
      sellSol: totalSellSol,
      sellCount: bucket.sells.length,
      sellers,
      slot: lastSell.slot,
      ts: lastSell.ts,
    });
  }

  /**
   * 解析交易，返回 { side, baseMint, quoteAmount, priceChangePct, ... } 或 null。
   *
   * 算法：
   *   1. 在 pre/postTokenBalances 里找属于监控代币的 mint
   *   2. 查 tokenRegistry.getToken(mint).pool_base_vault / pool_quote_vault
   *   3. 在 pre/postTokenBalances 的 accountIndex/owner 里精确定位这两个 vault 的变化
   *   4. 计算 baseBefore/baseAfter/quoteBefore/quoteAfter，得到价格和方向
   */
  _parseTx(txMessage) {
    const tx = txMessage.transaction;
    if (!tx) return null;
    const meta = tx.meta;
    if (!meta || meta.err) return null;

    // v3.17.7: 提取 slot 用于下游过期判断
    // yellowstone gRPC 把 slot 编码成 string，我们一路传到 SignalEngine
    const slotRaw = txMessage.slot;
    const slot = slotRaw != null
      ? (typeof slotRaw === 'string' ? Number(slotRaw) : slotRaw)
      : null;

    const signature = this._extractSignature(tx);
    const signer = this._extractSigner(tx);

    const preBalances = meta.preTokenBalances || [];
    const postBalances = meta.postTokenBalances || [];
    if (preBalances.length === 0 || postBalances.length === 0) return null;

    // 找出涉及的监控代币
    let baseMint = null;
    let baseDecimals = 6;
    for (const b of preBalances) {
      if (this.tokenRegistry.isActive(b.mint)) {
        baseMint = b.mint;
        baseDecimals = b.uiTokenAmount?.decimals ?? 6;
        break;
      }
    }
    if (!baseMint) {
      // 也可能在 post 里出现（极少见的 case，比如 base ATA 是这次新建的）
      for (const b of postBalances) {
        if (this.tokenRegistry.isActive(b.mint)) {
          baseMint = b.mint;
          baseDecimals = b.uiTokenAmount?.decimals ?? 6;
          break;
        }
      }
    }
    if (!baseMint) {
      // v3.17.14 debug: 检查为什么 BABYWOJAK 等活跃币的卖单没被识别
      const mintsInTx = [...new Set([...preBalances.map(b => b.mint), ...postBalances.map(b => b.mint)])];
      const watched = mintsInTx.filter(m => this.tokenRegistry.isActive(m));
      if (mintsInTx.length > 0 && watched.length === 0 && mintsInTx.some(m => m.includes('pump'))) {
        console.log(`[DumpDetector] DEBUG: tx with ${mintsInTx.length} mints but 0 watched: ${mintsInTx.slice(0,3).join(',')}..`);
      }
      return null;
    }

    const tokenInfo = this.tokenRegistry.getToken(baseMint);
    if (!tokenInfo) {
      monitor.inc('DumpDetector.noTokenInfo', 1, 'DumpDetector');
      return null;
    }

    // 必须有 pool base vault 信息才解析
    const poolBaseVault = tokenInfo.pool_base_vault;
    const poolQuoteVault = tokenInfo.pool_quote_vault;
    if (!poolBaseVault) {
      monitor.inc('DumpDetector.skippedNoPoolInfo', 1, 'DumpDetector');
      return null;
    }

    // accountKeys (静态 + loaded address)
    const staticKeys = tx.transaction?.message?.accountKeys || [];
    const loadedWritable = meta.loadedWritableAddresses || [];
    const loadedReadonly = meta.loadedReadonlyAddresses || [];
    const allKeys = [
      ...staticKeys.map((k) => encodeBase58(k)),
      ...loadedWritable.map((k) => encodeBase58(k)),
      ...loadedReadonly.map((k) => encodeBase58(k)),
    ];

    // 在 accountKeys 中找 vault 对应的 accountIndex
    const baseVaultIdx = allKeys.findIndex((k) => k === poolBaseVault);
    const quoteVaultIdx = poolQuoteVault
      ? allKeys.findIndex((k) => k === poolQuoteVault)
      : -1;

    // 两个 vault 都不在 → 这笔交易不涉及 Pump AMM 池子，跳过
    if (baseVaultIdx < 0 && quoteVaultIdx < 0) {
      monitor.inc('DumpDetector.poolNotInTx', 1, 'DumpDetector');
//      console.log(`[DumpDetector] DEBUG: poolNotInTx for ${baseMint?.slice(0,8)} baseVault=${poolBaseVault?.slice(0,8)} quoteVault=${poolQuoteVault?.slice(0,8)} allKeys=${allKeys.length}`);
      return null;
    }

    // ---- 完整路径：base_vault + quote_vault 都在 ----
    if (baseVaultIdx >= 0 && quoteVaultIdx >= 0) {
      return this._parseFullVault(
        tx, meta, preBalances, postBalances,
        baseVaultIdx, quoteVaultIdx, baseMint, baseDecimals,
        tokenInfo, poolBaseVault, poolQuoteVault,
        signature, signer, slot, allKeys,
      );
    }

    // ---- CPI 回退路径：只有 base_vault 在（Jupiter/OKX/Flash 等 bot 路由） ----
    if (baseVaultIdx >= 0) {
      monitor.inc('DumpDetector.cpiFallback', 1, 'DumpDetector');
      return this._parseCpiFallback(
        tx, meta, preBalances, postBalances,
        baseVaultIdx, baseMint, baseDecimals,
        tokenInfo, poolBaseVault, poolQuoteVault,
        signature, signer, slot, allKeys,
      );
    }

    // quote_vault 在但 base_vault 不在 — 不太可能，但安全处理
    monitor.inc('DumpDetector.poolNotInTx', 1, 'DumpDetector');
    return null;
  }

  /**
   * 完整路径解析：base_vault + quote_vault 都在 accountKeys 中。
   * 直接读两个 vault 的 token balance 变化，精确算价格和方向。
   * 这是 v2 的原始逻辑，对 Pump AMM 直调交易。
   */
  _parseFullVault(
    tx, meta, preBalances, postBalances,
    baseVaultIdx, quoteVaultIdx, baseMint, baseDecimals,
    tokenInfo, poolBaseVault, poolQuoteVault,
    signature, signer, slot, allKeys,
  ) {
    const baseBefore = this._findBalance(preBalances, baseVaultIdx, baseMint);
    const baseAfter = this._findBalance(postBalances, baseVaultIdx, baseMint);
    const quoteBefore = this._findBalance(preBalances, quoteVaultIdx, WSOL_MINT);
    const quoteAfter = this._findBalance(postBalances, quoteVaultIdx, WSOL_MINT);

    if (
      baseBefore === null || baseAfter === null ||
      quoteBefore === null || quoteAfter === null
    ) {
      monitor.inc('DumpDetector.vaultBalanceMissing', 1, 'DumpDetector');
      return null;
    }

    const poolBaseDelta = baseAfter - baseBefore;
    const poolQuoteDelta = quoteAfter - quoteBefore;

    if (
      !Number.isFinite(baseBefore) || !Number.isFinite(baseAfter) ||
      !Number.isFinite(quoteBefore) || !Number.isFinite(quoteAfter) ||
      baseBefore <= 0 || baseAfter <= 0 ||
      quoteBefore <= 0 || quoteAfter <= 0
    ) {
      return null;
    }

    const priceBefore = quoteBefore / baseBefore;
    const priceAfter = quoteAfter / baseAfter;
    if (priceBefore <= 0 || priceAfter <= 0) return null;
    const priceChangePct = ((priceAfter - priceBefore) / priceBefore) * 100;

    let side;
    if (poolBaseDelta > 0 && poolQuoteDelta < 0) side = 'SELL';
    else if (poolBaseDelta < 0 && poolQuoteDelta > 0) side = 'BUY';
    else return null;

    const quoteAmount = Math.abs(poolQuoteDelta);

    return {
      signature,
      signer,
      ts: Date.now(),
      slot,
      side,
      baseMint,
      baseDecimals,
      quoteDecimals: 9,
      symbol: tokenInfo.symbol || null,
      quoteAmount,
      priceBefore,
      priceAfter,
      priceChangePct,
      poolAddress: tokenInfo.pool_address,
      poolBaseVault,
      poolQuoteVault,
      poolQuoteAfter: quoteAfter,
      poolBaseAfter: baseAfter,
      source: 'direct',
    };
  }

  /**
   * CPI 回退路径解析：只有 base_vault 在 accountKeys 中。
   * 典型场景：Jupiter / OKX DEX Router / Flash / Trojan 等通过 CPI 调 Pump AMM，
   * 但 Jupiter 用中间 WSOL wrapping 账户路由，导致 pool_quote_vault 不在交易中。
   *
   * 算法：
   *   1. 读 base_vault 余额变化 → 确定 swap 方向和 base 数量
   *   2. 卖出时 base_vault 增加 → 找所有 WSOL token balance 减少（或 SOL native）的账户
   *   3. 用 base_vault 变化推算价格（需要参考 PoolStateCache 的实时价格）
   *
   * 关键限制：无法精确读到 quote_vault 的 SOL 变化，
   * 所以 quoteAmount 用 base_vault 变化 × 参考价格推算，
   * priceChangePct 用 base_vault 前后比例变化近似计算。
   */
  _parseCpiFallback(
    tx, meta, preBalances, postBalances,
    baseVaultIdx, baseMint, baseDecimals,
    tokenInfo, poolBaseVault, poolQuoteVault,
    signature, signer, slot, allKeys,
  ) {
    // 1. 读 base_vault 余额变化
    const baseBefore = this._findBalance(preBalances, baseVaultIdx, baseMint);
    const baseAfter = this._findBalance(postBalances, baseVaultIdx, baseMint);

    if (baseBefore === null || baseAfter === null) {
      monitor.inc('DumpDetector.cpiVaultBalanceMissing', 1, 'DumpDetector');
      return null;
    }

    if (!Number.isFinite(baseBefore) || !Number.isFinite(baseAfter) || baseBefore <= 0 || baseAfter <= 0) {
      return null;
    }

    const poolBaseDelta = baseAfter - baseBefore;

    // 2. 方向判定：base 增加 = 有人往池子卖代币 = SELL
    let side;
    if (poolBaseDelta > 0) side = 'SELL';
    else if (poolBaseDelta < 0) side = 'BUY';
    else return null; // 无变化，跳过

    // 3. 估算 quoteAmount（SOL）
    //    CPI 路由下 quote_vault 不在交易中，但可以估算：
    //    卖出 = 用户得到的 SOL ≈ 池子失去的 SOL
    //    用 AMM 常数乘积近似：
    //      quote_out = quote_before - (quote_before * base_before / base_after)
    //    这等价于: quoteAmount = quote_before * (1 - base_before / base_after)
    //    简化为: quoteAmount ≈ |baseDelta| * price_before
    //
    //    更好的方法：遍历 preTokenBalances 找所有 WSOL 账户的变化之和
    //    但 CPI 中间账户会混淆，所以我们用 base_vault 变化 + AMM 近似

    // 用 AMM 常数乘积近似报价
    // 需要池子的当前 quote/base reserve — 从 PoolStateCache 获取
    const poolState = this.poolStateCache
      ? this.poolStateCache.get(tokenInfo.pool_address)
      : null;

    let quoteAmount = 0;
    let priceBefore = 0;
    let priceAfter = 0;
    let priceChangePct = 0;
    let poolQuoteAfter = 0;

    if (poolState && poolState.poolQuoteAmount && poolState.poolBaseAmount) {
      // 有实时池子状态，用 AMM 常数乘积精确计算
      // BN → number（lamports → SOL, raw base → ui amount）
      const qBefore = poolState.poolQuoteAmount.toNumber
        ? poolState.poolQuoteAmount.toNumber() / 1e9
        : Number(poolState.poolQuoteAmount) / 1e9;
      const bBefore = poolState.poolBaseAmount.toNumber
        ? poolState.poolBaseAmount.toNumber() / Math.pow(10, baseDecimals)
        : Number(poolState.poolBaseAmount) / Math.pow(10, baseDecimals);

      if (qBefore > 0 && bBefore > 0) {
        priceBefore = qBefore / bBefore;
        const qAfter = (qBefore * bBefore) / baseAfter;
        quoteAmount = Math.abs(qBefore - qAfter);
        priceAfter = qAfter / baseAfter;
        priceChangePct = ((priceAfter - priceBefore) / priceBefore) * 100;
        poolQuoteAfter = qAfter;
      } else {
        priceBefore = 1;
        priceAfter = baseBefore / baseAfter;
        priceChangePct = ((priceAfter - priceBefore) / priceBefore) * 100;
        quoteAmount = 0;
        poolQuoteAfter = 0;
      }
    } else {
      // 没有实时池子状态 — 用 base 余额比例变化近似
      // price_after / price_before ≈ base_before / base_after (AMM 常数乘积)
      // 这是近似值，对于大额砸盘可能不准确
      priceBefore = 1; // 归一化
      priceAfter = baseBefore / baseAfter;
      priceChangePct = ((priceAfter - priceBefore) / priceBefore) * 100;
      // quoteAmount 无法精确计算，用 0 标记（下游 minSellSol 过滤会跳过）
      quoteAmount = 0;
      poolQuoteAfter = 0;
      monitor.inc('DumpDetector.cpiNoPoolState', 1, 'DumpDetector');
    }

    // CPI 路径只处理 SELL 且 quoteAmount > 0 的情况
    if (side === 'SELL' && quoteAmount <= 0) return null;

    return {
      signature,
      signer,
      ts: Date.now(),
      slot,
      side,
      baseMint,
      baseDecimals,
      quoteDecimals: 9,
      symbol: tokenInfo.symbol || null,
      quoteAmount,
      priceBefore,
      priceAfter,
      priceChangePct,
      poolAddress: tokenInfo.pool_address,
      poolBaseVault,
      poolQuoteVault: poolQuoteVault || null,
      poolQuoteAfter,
      poolBaseAfter: baseAfter,
      source: 'cpi',
    };
  }

  /**
   * 在 balances 数组里找指定 accountIndex + mint 的余额。
   * 返回 ui 数额（float），找不到返回 null。
   */
  _findBalance(balances, accountIndex, expectedMint) {
    for (const b of balances) {
      if (b.accountIndex !== accountIndex) continue;
      if (expectedMint && b.mint !== expectedMint) continue;
      const ui = b.uiTokenAmount;
      if (!ui) return null;
      // uiAmountString 比 uiAmount 更精确（不丢精度）
      const v = parseFloat(ui.uiAmountString || ui.uiAmount || '0');
      if (!Number.isFinite(v)) return null;
      return v;
    }
    return null;
  }

  _extractSignature(tx) {
    try {
      const sig = tx?.transaction?.signatures?.[0];
      return encodeBase58(sig);
    } catch (_) {
      return null;
    }
  }

  _extractSigner(tx) {
    try {
      const accountKeys = tx?.transaction?.message?.accountKeys || [];
      return encodeBase58(accountKeys[0]);
    } catch (_) {
      return null;
    }
  }
}

module.exports = DumpDetector;
module.exports.PUMP_AMM_PROGRAM_ID = PUMP_AMM_PROGRAM_ID;
// TEMP DEBUG - will remove
