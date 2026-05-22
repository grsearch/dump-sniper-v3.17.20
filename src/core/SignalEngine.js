'use strict';

const EventEmitter = require('events');
const { config } = require('../config');
const { getMonitor } = require('../monitor/HealthMonitor');

const monitor = getMonitor();
// SignalEngine 只在收到 dump 信号时 beat，没信号时不会心跳。砸盘信号本来就稀疏，
// 阈值 600s（10min）会经常误报。改 1h；如果 1h 没有任何砸盘信号才算异常。
monitor.registerModule('SignalEngine', { staleMs: 3600_000, label: 'Signal Engine' });

/**
 * SignalEngine
 * ============
 * 接收 DumpDetector 的 dumpSignal，应用：
 *   - 自触发过滤（不买自己刚卖出的）
 *   - 同代币冷却（cooldownMsPerToken）
 *   - 同砸单去重（v3.17.6: 同一 seller_tx 在 sellerTxDedupMs 内不重复触发）
 *   - 全局并发限制（maxConcurrentPositions）
 *
 * 通过后发出 buyOrder 事件给 Executor。
 *
 * v3.17.6 同砸单去重：
 *   实战发现:LaserStream 多 region 订阅时，同一笔砸单交易可能跨越 region 推送时间差，
 *   在 dedup TTL 过期后（5min）被某个慢 region 重新推过来。这会让冷却期失效:
 *   - mint 冷却是 60s，到 5+分钟时已经过了
 *   - 同一砸单的 LaserStream 重推 → mint 冷却通过 → 触发第二次 BUY
 *   - 但这时价格已经跌了 20%，根本不是反弹窗口 → 亏
 *
 *   修复思路:在 SignalEngine 层加 seller_tx 去重，同砸单 N 分钟内不重复触发。
 *   持久化:同时记录到 SQLite signals 表(已有 seller_tx 字段)。启动时从 DB
 *           恢复最近 N 分钟内 accepted=1 的 seller_tx 进内存，重启不丢。
 */
class SignalEngine extends EventEmitter {
  constructor({ tradeLogger, positionManager, tickStream = null, dumpDetector = null, rsiCalculator = null }) {
    super();
    this.tradeLogger = tradeLogger;
    this.positionManager = positionManager;
    // v3.17.7: 可选 tickStream 引用，用于读 latestSlot 做信号过期判断
    //   不传也能工作（fallback：不做过期检查）
    this.tickStream = tickStream;

    this.dumpDetector = dumpDetector;
    // v3.17.17: 可选 RSI 计算器,用于"反弹起点"过滤
    this.rsiCalculator = rsiCalculator;
    this.lastTriggerTs = new Map();    // mint → ts
    this.ourSignatures = new Set();    // 我们自己发出的 tx 签名（避免自触发）
    this.inflightBuys = new Set();     // 正在 buy 但还没 registerOpen 的 mint（防并发超额）
    // v3.17.6: 已经触发过买入的砸单 tx → expireAt
    this.triggeredSellerTxs = new Map();
    // v3.17.7: 已经触发过买入的 (seller wallet × mint) → expireAt
    //   防"同一卖家持续出货"反复触发买入（不同 seller_tx 但同一钱包同一币）
    //   实战案例：ikG8tz5e 18 秒内对 POSITIONS 砸了 2 次，2 次都被买入，2 次都亏
    this.triggeredSellerMintPairs = new Map();

    // v3.17.15: 同卖家短期累计卖出追踪
    //   同一卖家可能拆分多笔 tx 砸盘，每笔 < MIN_SELL_SOL 但合计 > MIN_SELL_SOL
    //   这说明是拆分砸盘，应拒绝买入
    this.sellerRecentSells = new Map(); // seller:mint → [{ sellSol, ts }] (unused, kept for compat)

    // 启动时从 DB 恢复最近的 accepted seller_tx，防止重启后 LaserStream 重推同砸单
    this._restoreSellerTxsFromDb();

    // 后台定期清理过期项（避免内存泄漏；setTimeout 也有但 Map 用一个统一清理更可靠）
    this._cleanupInterval = setInterval(() => this._cleanupExpired(), 60_000);
    if (this._cleanupInterval.unref) this._cleanupInterval.unref();
  }

  shutdown() {
    if (this._cleanupInterval) clearInterval(this._cleanupInterval);
  }

  _restoreSellerTxsFromDb() {
    const dedupMs = config.strategy.sellerTxDedupMs;
    try {
      const rows = this.tradeLogger.getRecentAcceptedSellerTxs(dedupMs);
      const now = Date.now();
      let restored = 0;
      for (const row of rows) {
        if (!row.seller_tx) continue;
        const expireAt = row.ts + dedupMs;
        if (expireAt > now) {
          this.triggeredSellerTxs.set(row.seller_tx, expireAt);
          restored += 1;
        }
      }
      if (restored > 0) {
        console.log(
          `[SignalEngine] restored ${restored} triggered seller_tx from DB ` +
            `(within last ${Math.round(dedupMs / 60_000)}min, dedup window)`,
        );
        monitor.set('SignalEngine.sellerTxRestored', restored, 'SignalEngine');
      }
    } catch (err) {
      monitor.recordError('SignalEngine', err, { phase: 'restoreSellerTxs' });
      console.warn(`[SignalEngine] failed to restore seller_tx dedup: ${err.message}`);
    }
  }

  _cleanupExpired() {
    const now = Date.now();
    let cleaned = 0;
    for (const [sig, expireAt] of this.triggeredSellerTxs) {
      if (expireAt <= now) {
        this.triggeredSellerTxs.delete(sig);
        cleaned += 1;
      }
    }
    // v3.17.7: 同样清理 sellerMintPairs
    for (const [key, expireAt] of this.triggeredSellerMintPairs) {
      if (expireAt <= now) {
        this.triggeredSellerMintPairs.delete(key);
        cleaned += 1;
      }
    }
    // v3.17.15: 清理过期的卖家累计卖出
    for (const [key, sells] of this.sellerRecentSells) {
      const cutoff = Date.now() - 30_000;
      while (sells.length > 0 && sells[0].ts < cutoff) sells.shift();
      if (sells.length === 0) this.sellerRecentSells.delete(key);
    }
    if (cleaned > 0) {
      monitor.set('SignalEngine.sellerTxsTracked', this.triggeredSellerTxs.size, 'SignalEngine');
      monitor.set('SignalEngine.sellerMintPairsTracked', this.triggeredSellerMintPairs.size, 'SignalEngine');
    }
  }

  /**
   * 由 main 在调用 executor.buy 前后通知 SignalEngine。
   * 这样 openPositionCount + inflightBuys 一起算"占用槽位"。
   */
  markBuyInflight(mint) {
    this.inflightBuys.add(mint);
  }
  markBuyDone(mint) {
    this.inflightBuys.delete(mint);
  }

  registerOurSignature(sig) {
    if (!sig) return;
    this.ourSignatures.add(sig);
    setTimeout(() => this.ourSignatures.delete(sig), 5 * 60_000);
  }

  handleDumpSignal(signal) {
    monitor.beat('SignalEngine', 'signal');
    // v3.17.16: 记录信号到达 SignalEngine 的时间,用于事后分析 emit→BUY 延迟
    const _signalReceivedAt = Date.now();
    const { mint, symbol, sellSol, priceImpactPct, seller, signature, ts, slot } = signal;

    // 1. 自触发过滤
    if (signature && this.ourSignatures.has(signature)) {
      monitor.inc('SignalEngine.rejectedSelfTrigger', 1, 'SignalEngine');
      this._logReject(signal, 'self-triggered');
      return;
    }

    // 2. v3.17.15: 协调出货检测 — 同 slot（相同 GAS）3+ 卖家砸盘
    //    必须同时满足：3+ 不同卖家 + 同一个 slot（相同 GAS）+ 合计 > MIN_SELL_SOL
    //    只有同 slot 才能认定是协调出货（Jito bundle 打包），跨 slot 的不算
    const _sellers = signal._sellers;
    if (_sellers && _sellers.length >= 3 && signal._aggregated) {
      const minSellSol = config.strategy.minSellSol;
      if (sellSol > minSellSol) {
        monitor.inc('SignalEngine.rejectedCoordinatedDump', 1, 'SignalEngine');
        this._logReject(
          signal,
          `COORDINATED_DUMP: ${_sellers.length} sellers in same slot (same GAS), total ${sellSol.toFixed(1)} SOL — coordinated exit`,
        );
        return;
      }
    }

    // 3. (SELLER_SPLIT_DUMP removed v3.17.15)
    //    同卖家多笔大单 = 大砸盘，应该买入不是拒绝
    const minSellSol = config.strategy.minSellSol;

    // 4. slot 过期检查 — 砸盘 slot 太老就丢弃
    //    根因：LaserStream 多 region 仍然可能对某些代币推送延迟 48-88 秒
    //    （127+ slot），那时候反弹早结束，买在山顶 → emergency_stop 出场
    //    例：POSITIONS 监测到 9 笔信号，3 笔慢的 slot gap 121-214（延迟 48-88s），全亏
    //    设 maxSignalSlotGap=0 可禁用此检查（fallback 旧行为）
    const maxSlotGap = config.strategy.maxSignalSlotGap;
    if (maxSlotGap > 0 && slot && this.tickStream) {
      const latestSlot = this.tickStream.latestSlot || 0;
      if (latestSlot > 0) {
        const slotGap = latestSlot - slot;
        if (slotGap > maxSlotGap) {
          monitor.inc('SignalEngine.rejectedSlotGapTooLarge', 1, 'SignalEngine');
          this._logReject(
            signal,
            `slot gap too large: dump@${slot}, now@${latestSlot}, gap=${slotGap} (>${maxSlotGap}, ~${(slotGap * 0.4).toFixed(0)}s late)`,
          );
          return;
        }
      }
    }

    // 3. v3.17.6: 同砸单去重 — 同一 seller_tx 在 sellerTxDedupMs 内不重复触发
    //    防止 LaserStream 多 region 跨越 dedup TTL 后重推同一砸单
    if (signature && this.triggeredSellerTxs.has(signature)) {
      const expireAt = this.triggeredSellerTxs.get(signature);
      if (expireAt > Date.now()) {
        monitor.inc('SignalEngine.rejectedDuplicateSellerTx', 1, 'SignalEngine');
        this._logReject(signal, `duplicate seller_tx (already triggered, expires in ${Math.round((expireAt - Date.now()) / 1000)}s)`);
        return;
      }
      this.triggeredSellerTxs.delete(signature);
    }

    // 4. v3.17.7: 同卖家×同mint去重 — 防"持续出货"场景反复触发
    //    实战案例：同一卖家 ikG8tz5e 18 秒内对 POSITIONS 砸了 2 次
    //    （seller_tx 不同，但 seller wallet + mint 相同），2 次都被买入 2 次都亏
    //    这表明该卖家在持续出货,不是一次性恐慌抛售,买入反弹概率小
    //    设 sellerMintDedupMs=0 可禁用此检查
    if (seller && mint && config.strategy.sellerMintDedupMs > 0) {
      const key = `${seller}:${mint}`;
      const expireAt = this.triggeredSellerMintPairs.get(key);
      if (expireAt && expireAt > Date.now()) {
        monitor.inc('SignalEngine.rejectedSellerMintPair', 1, 'SignalEngine');
        this._logReject(
          signal,
          `same seller+mint cooldown (seller ${seller.slice(0, 6)}.. dumped ${symbol || mint.slice(0, 6)} again, expires in ${Math.round((expireAt - Date.now()) / 1000)}s)`,
        );
        return;
      }
      if (expireAt) {
        this.triggeredSellerMintPairs.delete(key);
      }
    }

    // 5. 冷却
    //    买入后冷却 + 卖出后冷却（防止同一根K线买卖）
    const last = this.lastTriggerTs.get(mint);
    if (last && Date.now() - last < config.strategy.cooldownMsPerToken) {
      monitor.inc('SignalEngine.rejectedCooldown', 1, 'SignalEngine');
      this._logReject(signal, `cooldown (${Math.round((Date.now() - last) / 1000)}s ago)`);
      return;
    }

    // 6. 并发限制（同时计算已开仓 + 正在 buy 的）
    const openCount = this.positionManager.openPositionCount();
    const inflightCount = this.inflightBuys.size;
    const totalSlotsUsed = openCount + inflightCount;
    if (totalSlotsUsed >= config.strategy.maxConcurrentPositions) {
      monitor.inc('SignalEngine.rejectedMaxConcurrent', 1, 'SignalEngine');
      this._logReject(
        signal,
        `max concurrent (${openCount} open + ${inflightCount} inflight / ${config.strategy.maxConcurrentPositions})`,
      );
      return;
    }

    // 7. v3.17.20: 关闭加仓 — 同一代币已有持仓或正在买入时，新信号直接拒绝
    //    （用户需求：不再对同币加仓，避免单币过度集中 + 重复买在下跌途中）
    if (this.inflightBuys.has(mint)) {
      monitor.inc('SignalEngine.rejectedInflightBuy', 1, 'SignalEngine');
      this._logReject(signal, 'buy in-flight (no add-on)');
      return;
    }
    if (this.positionManager.hasOpenPosition(mint)) {
      monitor.inc('SignalEngine.rejectedAlreadyHolding', 1, 'SignalEngine');
      this._logReject(signal, 'already holding this mint (add-on disabled)');
      return;
    }

    // 8. 短窗口累计跌幅检查 — 防止买入 RUG
    //    单笔砸盘 impact 可能在 8-30% 范围内，但如果最近 10 秒内累计跌幅 > MAX_PRICE_IMPACT_PCT
    //    说明是连续砸盘（RUG），买入会亏
    if (this.dumpDetector) {
      const stats = this.dumpDetector.getRecentDumpStats(mint);
      if (stats && stats.sellCount >= 3 && stats.cumImpactPct > config.strategy.maxPriceImpactPct) {
        monitor.inc('SignalEngine.rejectedCumulativeRug', 1, 'SignalEngine');
        this._logReject(
          signal,
          `CUMULATIVE_RUG: ${stats.sellCount} sells in 10s, cumImpact=${stats.cumImpactPct.toFixed(1)}% > ${config.strategy.maxPriceImpactPct}%, totalSell=${stats.totalSellSol.toFixed(1)} SOL`,
        );
        return;
      }
    }

    // 9. v3.17.17 (revised v2): RSI 过滤 — 只保留 PEAK 兜底
    //    ⚠️ 经过实战分析,任何看「RSI 低位」的拒绝逻辑都会跟 sniper "+1 slot 抢入"
    //       策略冲突 — 砸盘瞬间 RSI 必然极低,这就是我们想抓的状态,
    //       没办法靠 RSI 数值区分「好砸盘」和「真 rug」(数据特征一样)。
    //    ✅ 唯一安全的过滤: RSI_PEAK
    //       RSI > 92 说明价格刚刚连涨 30+ 秒还没回调,这时来的「砸盘」
    //       通常是大户测试卖出 / 假突破回调,反弹空间很小,拒掉合理。
    //
    //    模式:
    //      off       — 完全跳过(默认,推荐)
    //      peak      — 只拒绝 rsi5s > RSI_PEAK_MAX(默认 92)
    //      slope     — 旧"反弹起点"逻辑 ⚠️ 跟 sniper 矛盾,不推荐
    const rsiMode = process.env.RSI_FILTER || 'off';
    if (this.rsiCalculator && rsiMode !== 'off') {
      const rsiMinPoolSol = parseFloat(process.env.RSI_MIN_POOL_SOL || '50');
      const snap = this.rsiCalculator.snapshot(mint, rsiMinPoolSol);

      if (snap && snap.poolHealthy && snap.bucketCount5s >= 8) {
        if (rsiMode === 'peak') {
          // 唯一推荐的兜底模式
          const peakMax = parseFloat(process.env.RSI_PEAK_MAX || '92');
          if (snap.rsi5s != null && snap.rsi5s > peakMax) {
            monitor.inc('SignalEngine.rejectedRsiPeak', 1, 'SignalEngine');
            this._logReject(signal,
              `RSI_PEAK: rsi5s=${snap.rsi5s.toFixed(1)} > ${peakMax} ` +
              `(price still pumping for 30+s, suspicious "dump", little rebound room)`);
            return;
          }
        } else if (rsiMode === 'slope') {
          // ⚠️ 不推荐 — 跟 sniper 矛盾,只为向后兼容保留
          if (snap.bucketCount1s >= 15) {
            const rsi5sMax = parseFloat(process.env.RSI_5S_MAX || '75');
            if (snap.rsi5s != null && snap.rsi5s > rsi5sMax) {
              monitor.inc('SignalEngine.rejectedRsiOverbought', 1, 'SignalEngine');
              this._logReject(signal, `RSI_OVERBOUGHT: rsi5s=${snap.rsi5s.toFixed(1)} > ${rsi5sMax}`);
              return;
            }
            const slopeMin = parseFloat(process.env.RSI_1S_SLOPE_MIN || '-5');
            if (snap.rsi1sSlope != null && snap.rsi1sSlope < slopeMin) {
              monitor.inc('SignalEngine.rejectedRsiStillFalling', 1, 'SignalEngine');
              this._logReject(signal,
                `RSI_STILL_FALLING: rsi1s=${snap.rsi1s?.toFixed(1)} slope=${snap.rsi1sSlope.toFixed(1)} < ${slopeMin}`);
              return;
            }
          }
        }
      } else if (snap && !snap.poolHealthy && process.env.RSI_DEBUG === 'true') {
        const rsiMinPoolSol = parseFloat(process.env.RSI_MIN_POOL_SOL || '50');
        console.log(`[SignalEngine] ⚠️ RSI skipped (pool too small: ${snap.lastPoolQuoteSol?.toFixed(0)} SOL < ${rsiMinPoolSol})`);
      }
    }

    // ============ 通过 → 触发买入 ============
    monitor.inc('SignalEngine.signalsAccepted', 1, 'SignalEngine');
    this.lastTriggerTs.set(mint, Date.now());

    // v3.17.6: 记录此 seller_tx，避免后续 N 分钟内被同一砸单二次触发
    if (signature) {
      const dedupMs = config.strategy.sellerTxDedupMs;
      this.triggeredSellerTxs.set(signature, Date.now() + dedupMs);
      monitor.set('SignalEngine.sellerTxsTracked', this.triggeredSellerTxs.size, 'SignalEngine');
    }
    // v3.17.7: 记录此 seller+mint pair
    if (seller && mint && config.strategy.sellerMintDedupMs > 0) {
      const key = `${seller}:${mint}`;
      this.triggeredSellerMintPairs.set(key, Date.now() + config.strategy.sellerMintDedupMs);
      monitor.set('SignalEngine.sellerMintPairsTracked', this.triggeredSellerMintPairs.size, 'SignalEngine');
    }

    // v3.17.7: 日志带上 slot 和 slot gap（用于事后分析延迟分布）
    const latestSlot = this.tickStream ? (this.tickStream.latestSlot || 0) : 0;
    const slotGap = (slot && latestSlot) ? (latestSlot - slot) : null;

    // v3.10: 先 emit buyOrder（让 Executor 立即开始工作），再异步写 DB
    // SQLite WAL 模式下写入也要 1-3ms，省下来给关键路径
    this.emit('buyOrder', {
      ...signal,
      reason: `dump: sell ${sellSol.toFixed(2)} SOL, impact -${priceImpactPct.toFixed(2)}%`,
      sizeSol: config.strategy.positionSizeSol,
      _signalReceivedAt, // v3.17.16: 让上游算 signal→BUY 延迟
    });

    // v3.17.16: 监控 signal 到 emit buyOrder 的耗时(应该 < 5ms)
    const inSignalEngineMs = Date.now() - _signalReceivedAt;
    monitor.set('SignalEngine.lastInEngineMs', inSignalEngineMs, 'SignalEngine');
    if (inSignalEngineMs > 20) {
      console.warn(`[SignalEngine] ⚠️ slow path: ${inSignalEngineMs}ms in handleDumpSignal for ${symbol || mint.slice(0,6)}`);
    }

    console.log(
      `[SignalEngine] ✅ BUY_SIGNAL ${symbol || mint.slice(0, 6)}: sell=${sellSol.toFixed(
        2,
      )} SOL, impact=-${priceImpactPct.toFixed(2)}%, seller=${seller ? seller.slice(0, 6) + '..' : 'n/a'}, ` +
        `seller_tx=${signature ? signature.slice(0, 8) + '..' : 'n/a'}` +
        (slotGap !== null ? `, slot_gap=${slotGap}` : ''),
    );

    // 异步写 DB（不阻塞 BUY 路径）
    // 写入时 accepted=1 + seller_tx，启动时 _restoreSellerTxsFromDb 就靠这个恢复
    setImmediate(() => {
      try {
        this.tradeLogger.logSignal({
          ts,
          mint,
          symbol,
          kind: 'BUY_SIGNAL',
          sellSol,
          priceImpactPct,
          seller,
          sellerTx: signature,
          notes: `accepted; sellSol=${sellSol.toFixed(2)}, impact=${priceImpactPct.toFixed(2)}%` +
                 (slotGap !== null ? `, slot_gap=${slotGap}` : ''),
          accepted: true,
        });
      } catch (err) {
        monitor.recordError('SignalEngine', err, { phase: 'logSignal_async' });
      }
    });
  }

  _logReject(signal, reason) {
    this.tradeLogger.logSignal({
      ts: signal.ts,
      mint: signal.mint,
      symbol: signal.symbol,
      kind: 'DUMP_DETECTED',
      sellSol: signal.sellSol,
      priceImpactPct: signal.priceImpactPct,
      seller: signal.seller,
      sellerTx: signal.signature,
      notes: 'detected but rejected',
      accepted: false,
      rejectReason: reason,
    });
    console.log(
      `[SignalEngine] ⏭  rejected ${signal.symbol || signal.mint.slice(0, 6)}: ${reason}`,
    );
  }
}

module.exports = SignalEngine;
