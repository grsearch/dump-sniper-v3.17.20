'use strict';

/**
 * PositionManager (v2)
 * ====================
 * 维护当前持仓。每次 PriceTracker 更新价格时检查是否止盈/紧急止损/超时。
 * 100ms tick 兜底，防止价格不更新时无法触发超时退出。
 *
 * 关键修复（v2）：
 *
 * 1. 双确认止盈：连续 N 次（默认 2）满足 TP 条件，且首次和最近一次间隔
 *    >= tpConfirmMinGapMs（默认 300ms），才真正触发卖出。挡住单次价格污染。
 *
 * 2. 紧急止损：跌幅 <= emergencyStopLossPct（默认 -15%）立即出场。
 *    防止 PRATT/Goblin/COMPUTA 那种 -97% 灾难。
 *
 * 3. PnL 用真实成交价计算：sellResult.solOut 来自钱包真实余额变化（LIVE）
 *    或 Jupiter quote 的 outAmount。entry_price 来自 BUY 真实成交比率。
 *    不再用"trigger 时的 price tracker 价格"做 PnL 分母。
 *
 * 4. SELL 失败按指数退避重试，且重试时使用最新价格做 sanity 检查
 *
 * 5. registerOpen 接受外部 positionId（与 BUY trade 配对）
 *
 * 6. restoreFromDb 启动时恢复未平仓持仓
 */

const EventEmitter = require('events');
const crypto = require('crypto');
const { config } = require('../config');
const { getMonitor } = require('../monitor/HealthMonitor');

const monitor = getMonitor();
monitor.registerModule('PositionManager', { staleMs: 10_000, label: 'Position Manager' });

const SELL_RETRY_DELAYS_MS = [500, 1500, 3000, 5000, 10_000, 20_000]; // 之后保持 30s

class PositionManager extends EventEmitter {
  constructor({ tradeLogger, executor, priceTracker, tokenRegistry, tickStream }) {
    super();
    this.tradeLogger = tradeLogger;
    this.executor = executor;
    this.priceTracker = priceTracker;
    this.tokenRegistry = tokenRegistry;
    this.tickStream = tickStream;  // v3.17.11: 用于读 latestSlot


    // v3.17.13: 同币多仓卖出队列
    //   同一 mint 的卖出请求排队，等上一笔确认后再卖下一笔
    //   防止多仓并发卖导致滑点不够全部失败
    this._sellQueues = new Map();    // mint → [{pos, exitPrice}, ...]
    this._sellInProgress = new Set(); // 正在卖出的 mint

    this.positions = new Map(); // positionId → position obj
    this.byMint = new Map();    // mint → Set<positionId> (v3.17.13: 同币多仓)

    this.tickTimer = setInterval(() => {
      monitor.beat('PositionManager', 'tick');
      monitor.inc('PositionManager.ticks', 1, 'PositionManager');
      this._tick();
    }, 100);

    // v3.3: 重试 reconciler — 每 5 秒扫描 DB 找到期的 pending sell 和 stuck position
    // 处理重启场景（setTimeout 丢失）+ 长时间错过的重试
    this.reconcilerTimer = setInterval(() => {
      this._reconcileRetries().catch((err) => {
        monitor.recordError('PositionManager', err, { phase: 'reconciler' });
      });
    }, 5000);

    // v3.4: 主动池子轮询 — 持仓期间每 500ms 拉一次每个 token 的 pool state 算价格
    // 修复：原来 PriceTracker 只在外部砸盘交易触发时更新；微盘币 15s 内可能没有任何 swap
    // → 价格永远是 entryPrice → 永远不止盈也不止损 → 全部 TIMEOUT 出场
    this.poolPollIntervalMs = parseInt(process.env.POOL_POLL_INTERVAL_MS || '500', 10);
    this.poolPollTimer = setInterval(() => {
      this._pollPoolPrices().catch((err) => {
        monitor.recordError('PositionManager', err, { phase: 'pool_poll' });
      });
    }, this.poolPollIntervalMs);

    this.priceTracker.on('update', ({ mint, price }) => {
      const pids = this.byMint.get(mint);
      if (!pids || pids.size === 0) return;
      for (const pid of pids) {
        this._checkExit(pid, price);
      }
    });
  }

  stop() {
    clearInterval(this.tickTimer);
    clearInterval(this.reconcilerTimer);
    clearInterval(this.poolPollTimer);
  }

  hasOpenPosition(mint) {
    const pids = this.byMint.get(mint);
    return pids != null && pids.size > 0;
  }

  /**
   * v3.17.13: 获取同币持仓数量
   */
  openPositionCountByMint(mint) {
    const pids = this.byMint.get(mint);
    return pids ? pids.size : 0;
  }

  /**
   * v3.17.13: 添加 mint → positionId 映射（支持同币多仓）
   */
  _addByMint(mint, positionId) {
    let pids = this.byMint.get(mint);
    if (!pids) {
      pids = new Set();
      this.byMint.set(mint, pids);
    }
    pids.add(positionId);
  }

  /**
   * v3.17.13: 移除 mint → positionId 映射（Set 为空时删除 key）
   */
  _removeByMint(mint, positionId) {
    const pids = this.byMint.get(mint);
    if (!pids) return;
    pids.delete(positionId);
    if (pids.size === 0) {
      this.byMint.delete(mint);
    }
  }

  /**
   * v3.17.15: 卖出同币所有持仓（RSI 超买等场景）
   * 所有仓位排队卖出（_exit 内部有 sellQueue 机制防并发）
   */
  _exitAllByMint(mint, price, reason) {
    const pids = this.byMint.get(mint);
    if (!pids || pids.size === 0) return;
    let count = 0;
    for (const pid of pids) {
      const pos = this.positions.get(pid);
      if (pos && !pos.exiting) {
        count++;
        this._exit(pos, price, reason);
      }
    }
    console.log(
      `[PositionManager] _exitAllByMint ${mint.slice(0, 8)}: triggered ${count} exits (${reason})`,
    );
  }

  openPositionCount() {
    return this.positions.size;
  }

  /**
   * v3.17.13: 从 PoolStateCache 获取代币当前价格
   *   用于 PriceTracker 没有价格时的 fallback
   */
  _getPoolPrice(mint) {
    try {
      const token = this.tokenRegistry.getToken(mint);
      if (!token || !token.pool_address) return null;
      // PoolStateCache 在 Executor 上
      const cache = this.executor?.poolStateCache;
      if (!cache) return null;
      const cached = cache.get(token.pool_address);
      if (!cached?.state) return null;
      const state = cached.state;
      // poolQuoteAmount / poolBaseAmount = price per token in SOL
      const quoteLamports = typeof state.poolQuoteAmount === 'object' && state.poolQuoteAmount.toNumber
        ? state.poolQuoteAmount.toNumber() : Number(state.poolQuoteAmount);
      const baseRaw = typeof state.poolBaseAmount === 'object' && state.poolBaseAmount.toNumber
        ? state.poolBaseAmount.toNumber() : Number(state.poolBaseAmount);
      if (!quoteLamports || !baseRaw) return null;
      const quoteSol = quoteLamports / 1e9;
      const baseTokens = baseRaw / Math.pow(10, token.decimals || 6);
      if (baseTokens <= 0) return null;
      return quoteSol / baseTokens;
    } catch (_) {
      return null;
    }
  }

  listOpen() {
    return Array.from(this.positions.values());
  }

  /**
   * 启动时从 DB 恢复未平仓的持仓。
   * 对每个恢复的持仓：
   *   - 如果 openedAt + maxHoldMs 已过：立即触发 SELL（exitReason=TIMEOUT_RESTORED）
   *   - 否则：正常进入 _tick 循环
   */
  restoreFromDb() {
    const open = this.tradeLogger.getOpenPositions();
    if (open.length === 0) return [];

    const restored = [];
    for (const row of open) {
      const pos = {
        positionId: row.position_id,
        mint: row.mint,
        symbol: row.symbol,
        entrySol: row.entry_sol,
        entryPrice: row.entry_price,
        tokenAmount: row.token_amount,
        openedAt: row.opened_at,
        dryRun: !!row.dry_run,
        buySignature: row.buy_signature,
        buySlot: row.buy_slot || 0,  // v3.17.11: 恢复时可能没有 buySlot
        dumpSlot: row.dump_slot || 0, // v3.17.19: 恢复时可能没有 dumpSlot
        exiting: false,
        sellAttempts: row.sell_attempts || 0,
        // 双确认状态
        _tpConfirmCount: 0,
        _tpFirstTriggerTs: null,
        // v3.3: 重试相关
        status: row.status || 'open',
        exitReason: row.exit_intent || row.exit_reason || null,
        nextRetryAt: row.next_retry_at || null,
        _lastSellSignature: row.pending_sell_signature || null,
        // v3.17: trailing 字段（DB 未持久化，重启后保守地从 entryPrice 重新追踪）
        //   缺点：如果重启时价格已经远高于 entryPrice，trailing 会"重置" highWaterMark
        //         相当于重启后让出一次本可以触发的 trailing。这是为了简化 DB schema 而做的取舍。
        highWaterMark: row.entry_price,
        highWaterMarkTs: Date.now(),
        trailingArmed: false,
        // v3.17.6: 重启时也进入 stabilization 期
        //   避免重启后第一个 tick 拿到的剧烈波动价格污染 HWM
        stabilizing: true,
        reconciledAt: Date.now(),
        _stabilizeSamples: [],
        // 恢复时已经 reconciled（DB 里的 entryPrice 已经是真实成交价）
        reconciled: true,
      };
      // 已经在 sell flow 中：标记 exiting=true 防止重新触发 _exit
      if (pos.status === 'sell_pending' || pos.status === 'sell_confirming') {
        pos.exiting = true;
      }
      this.positions.set(pos.positionId, pos);
      this._addByMint(pos.mint, pos.positionId);
      restored.push(pos);
      const statusBadge = pos.status === 'open' ? '' : ` [status=${pos.status}, attempts=${pos.sellAttempts}]`;
      console.log(
        `[PositionManager] 🔄 RESTORED ${pos.symbol || pos.mint.slice(0, 6)} ` +
          `opened ${Math.round((Date.now() - pos.openedAt) / 1000)}s ago, ` +
          `${(pos.tokenAmount ?? 0).toFixed(2)} tokens${statusBadge}`,
      );
    }
    monitor.set('PositionManager.openCount', this.positions.size, 'PositionManager');
    return restored;
  }

  /**
   * BUY 成功后由 main 流程调用。
   * @param {object} p
   * @param {string} [p.positionId] - 必须传，与 BUY trade 同 ID
   * @param {string} p.mint
   * @param {string} p.symbol
   * @param {number} p.entrySol - 真实付出的 SOL（含滑点和 fee 损耗）
   * @param {number} p.entryPrice - 真实成交价 = entrySol / tokenAmount
   * @param {number} p.tokenAmount - 真实买到的 token UI amount
   * @param {boolean} p.dryRun
   * @param {string} p.signature
   * @param {number} [p.buyFeeLamports] - BUY tx 的 priority fee + base fee (lamports)
   */
  registerOpen({ positionId, mint, symbol, entrySol, entryPrice, tokenAmount, dryRun, signature, buyFeeLamports, buySlot, dumpSlot }) {
    const pid = positionId || crypto.randomUUID();
    const pos = {
      positionId: pid,
      mint,
      symbol,
      entrySol,
      entryPrice,
      tokenAmount,
      openedAt: Date.now(),
      dryRun: !!dryRun,
      buySignature: signature,
      buyFeeLamports: buyFeeLamports || 0,  // v3.4: 真实成本
      sellFeeLamports: 0,                    // 卖出时累加（包括所有重试的 fee）
      buySlot: buySlot || 0,                // v3.17.11: BUY 时的链上 slot
      dumpSlot: dumpSlot || 0,              // v3.17.19: 砸单的链上 slot (用于计算 BUY 落链领先几个 slot)
      exiting: false,
      sellAttempts: 0,
      _tpConfirmCount: 0,
      _tpFirstTriggerTs: null,
      // v3.12: 等 _reconcileBuyAsync 完成才允许触发 exit；防止用错的 entryPrice 误判 PnL
      // DRY_RUN 不走 reconcile，直接标 true
      reconciled: !!dryRun,
      // v3.17: 移动止盈追踪
      highWaterMark: entryPrice,
      highWaterMarkTs: Date.now(),
      trailingArmed: false,
      // v3.17.6: stabilization 期
      //   DRY_RUN：开仓即进入 stabilization(用估算价格作起点)
      //   LIVE：reconcile 完成时进入 stabilization
      stabilizing: !!dryRun,
      reconciledAt: dryRun ? Date.now() : null,
      _stabilizeSamples: dryRun ? [] : null,
    };
    this.positions.set(pid, pos);
    this._addByMint(mint, pid);

    this.tradeLogger.openPosition({
      positionId: pid,
      mint,
      symbol,
      openedAt: pos.openedAt,
      entrySol,
      entryPrice,
      tokenAmount,
      dryRun: !!dryRun,
      buySignature: signature,
      buyFeeLamports: pos.buyFeeLamports,
      buySlot: pos.buySlot,                 // v3.17.19: 之前没传,SQLite 一直是 0
      dumpSlot: pos.dumpSlot,                // v3.17.19: 新增
    });

    // v3.17.19: log slot lag (砸单 → BUY 落链相差几个 slot, 0 = 同 slot 抢入)
    if (pos.dumpSlot > 0 && pos.buySlot > 0) {
      const slotLag = pos.buySlot - pos.dumpSlot;
      console.log(
        `[PositionManager] 📈 OPEN ${symbol || mint.slice(0, 6)} @ ${entryPrice.toExponential(4)}, ` +
          `${tokenAmount.toFixed(2)} tokens, ${entrySol.toFixed(4)} SOL ` +
          `(dump_slot=${pos.dumpSlot}, buy_slot=${pos.buySlot}, lag=${slotLag} slot${slotLag === 0 ? ' ⚡ SAME-SLOT' : ''})`,
      );
    } else {
      console.log(
        `[PositionManager] 📈 OPEN ${symbol || mint.slice(0, 6)} @ ${entryPrice.toExponential(4)}, ` +
          `${tokenAmount.toFixed(2)} tokens, ${entrySol.toFixed(4)} SOL`,
      );
    }

    monitor.inc('PositionManager.opened', 1, 'PositionManager');
    monitor.set('PositionManager.openCount', this.positions.size, 'PositionManager');
    this.emit('opened', pos);

    // v3.6: 异步等链上确认并用真实数据修正 position
    // 这是关键 PnL 准确性修复：sizeSol 是配置值（如 3.0），但实际链上花费可能是 2.6
    // SDK 的 buyQuoteInput 把 quote 当 max；slippage 让链上以更优价格成交，少花一些 SOL
    if (!dryRun && signature && !signature.startsWith('DRYRUN')) {
      this._reconcileBuyAsync(pid, mint, signature).catch((err) => {
        monitor.recordError('PositionManager', err, {
          phase: 'reconcile_buy',
          mint,
          signature,
        });
      });

      // v3.17.9: reconcile watchdog —— 兜底机制
      //   背景:openclaw 实战发现 1 笔 BUY 链上 ProgramFailedToComplete,
      //         token 没到账,但 status 一直停在 open(认为买成功)。
      //         理论上 _reconcileBuyAsync 应该检测到 confirmed=false 并关闭 position,
      //         但实战中存在异常路径导致 reconcile 没正常工作:
      //           - setImmediate / Promise 异常被吞(已 catch 但实际可能没触发)
      //           - confirmTx 内部 RPC 长期阻塞(>60s)
      //           - getSignatureStatuses 对失败 tx 返回 null,poll 到超时(8s)然后正常关闭
      //             但极端情况下 poll 异常 → reconcile 退出但没标记
      //   兜底:开仓后 60 秒 watchdog
      //         如果 position 仍存在 AND reconciled=false → 强制按"BUY chain failed"处理
      //         (60s 远大于正常 reconcile 完成时间 1-3s,正常路径不会触发)
      const watchdogTimer = setTimeout(async () => {
        const p = this.positions.get(pid);
        if (p && !p.reconciled && !p.exiting) {
          // v3.17.13: 先查钱包余额 — 可能 confirmTx 超时但买入实际成功了
          const walletBalance = await this.executor.getWalletTokenBalance(mint).catch(() => 0);
          if (walletBalance > 0) {
            // 买入成功，只是 reconcile 没完成
            console.warn(
              `[PositionManager] ⚠️ reconcile watchdog: ${p.symbol || mint.slice(0, 6)} ` +
                `still un-reconciled after 60s but wallet has ${walletBalance} tokens → treating as BUY success`,
            );
            p.reconciled = true;
            p.reconciledAt = Date.now();
            p.stabilizing = true;
            p._stabilizeSamples = [];
            if (p._reconcileWatchdog) {
              clearTimeout(p._reconcileWatchdog);
              p._reconcileWatchdog = null;
            }
            monitor.inc('PositionManager.reconcileWatchdogRecovered', 1, 'PositionManager');
            return;
          }

          console.error(
            `[PositionManager] ⚠️ reconcile watchdog: ${p.symbol || mint.slice(0, 6)} ` +
              `still un-reconciled after 60s, no tokens in wallet → forcing BUY_CHAIN_FAILED`,
          );
          monitor.inc('PositionManager.reconcileWatchdog', 1, 'PositionManager');
          const feeSol = ((p.buyFeeLamports || 0) + 5000) / 1e9;
          try {
            this.tradeLogger.closePosition(pid, {
              closedAt: Date.now(),
              exitPrice: p.entryPrice,
              exitSol: 0,
              pnlSol: -feeSol,
              pnlPct: -100,
              exitReason: 'BUY_RECONCILE_TIMEOUT',
              sellSignature: null,
            });
          } catch (err) {
            monitor.recordError('PositionManager', err, { phase: 'watchdog_close' });
          }
          this.positions.delete(pid);
          this._removeByMint(mint, pid);
          monitor.set('PositionManager.openCount', this.positions.size, 'PositionManager');
        }
      }, 60_000);
      if (watchdogTimer.unref) watchdogTimer.unref();
      pos._reconcileWatchdog = watchdogTimer;
    }
    return pos;
  }

  /**
   * v3.6: BUY 提交后异步等链上确认，用真实 SOL 出账 / 真实 token 入账 修正 position
   * 解决 BUY 实际花费 ≠ 配置 sizeSol 的问题（典型偏差 5-15%）
   */
  async _reconcileBuyAsync(positionId, mint, signature) {
    // v3.7: 等 1 秒让 tx 落链（BUY 通常 400-800ms 落链，1s 是合理初始延迟）
    await new Promise((r) => setTimeout(r, 1000));

    // 短超时确认（confirmTx 内部 poll，最多 15 秒）
    // v3.17.14: 从 8s 提到 15s，三路 race 后 tx 可能走慢通道需要更长时间落链
    let result = await this.executor.confirmTx(signature, {
      timeoutMs: 15_000,
      pollIntervalMs: 500,
    });

    const pos = this.positions.get(positionId);
    if (!pos) return; // position 已被外部清理

    // v3.17.14: confirmTx 超时返回 not_landed 时，先查钱包余额做二次验证
    // 实战发现：三路 race 后 tx 可能走慢通道，>15s 才确认但实际已上链
    // 直接判死会导致：钱包有 token 但 position 被关闭 → token 卡死无法卖出
    if (!result.confirmed) {
      const walletBalance = await this.executor.getWalletTokenBalance(mint);
      if (walletBalance > 0) {
        console.log(
          `[PositionManager] ⚠️ confirmTx timeout but wallet has ${walletBalance} tokens ` +
            `→ treating as confirmed (slow channel)`,
        );
        result = { confirmed: true, slot: null };
      }
    }

    // ============ 分支 A: BUY tx 链上失败 ============
    if (!result.confirmed) {
      monitor.inc('PositionManager.buyChainFail', 1, 'PositionManager');
      const errMsg = result.error || 'not_landed';
      console.error(
        `[PositionManager] ⚠️ BUY tx FAILED on chain: ${pos.symbol || mint.slice(0, 6)} ` +
          `sig=${signature.slice(0, 8)}.. error=${errMsg}`,
      );

      // 真实损失 = 已付 priority fee + base fee（链上 tx 失败也扣 fee）
      // 没买到 token，所以 exitSol = 0, tokenAmount 应该是 0
      const feeSol = ((pos.buyFeeLamports || 0) + 5000) / 1e9;

      this.tradeLogger.closePosition(positionId, {
        closedAt: Date.now(),
        exitPrice: pos.entryPrice,
        exitSol: 0,
        pnlSol: -feeSol, // 仅损失 fee
        pnlPct: -100,
        exitReason: 'BUY_CHAIN_FAILED',
        sellSignature: null,
      });

      this.positions.delete(positionId);
      this._removeByMint(mint, positionId);
      monitor.inc('PositionManager.buyFailedClosed', 1, 'PositionManager');
      monitor.set('PositionManager.openCount', this.positions.size, 'PositionManager');
      monitor.recordError('PositionManager', new Error('BUY chain failed'), {
        mint,
        symbol: pos.symbol,
        signature,
        error: errMsg,
      });
      // v3.17.9: 清 watchdog
      if (pos._reconcileWatchdog) {
        clearTimeout(pos._reconcileWatchdog);
        pos._reconcileWatchdog = null;
      }
      this.emit('buyChainFailed', { positionId, mint, symbol: pos.symbol, signature, error: errMsg });
      return;
    }

    // ============ 分支 B: BUY 链上成功，但解析失败 ============
    // v3.17.14: 三路 race 时 Slipstream 返回的 sig 可能不是链上 sig
    // 如果 fetchTxSwapResult 失败，先用钱包余额判断是否真的买到了
    const swap = await this.executor.fetchTxSwapResult(signature, mint);
    if (!swap || !swap.success) {
      // 二次验证：钱包里有 token 就说明买入成功，只是 sig 不对
      const walletBalance = await this.executor.getWalletTokenBalance(mint);
      if (walletBalance > 0) {
        console.log(
          `[PositionManager] ⚠️ tx parse failed but wallet has ${walletBalance} tokens ` +
            `→ treating as BUY success (sig likely from Slipstream internal ID)`,
        );
        // 不关闭 position，保持开放让后续止盈/止损逻辑正常工作
        // 用估算值 reconcile
        pos.reconciled = true;
        pos.reconciledAt = Date.now();
        monitor.inc('PositionManager.buyReconcileFallback', 1, 'PositionManager');
        if (pos._reconcileWatchdog) {
          clearTimeout(pos._reconcileWatchdog);
          pos._reconcileWatchdog = null;
        }
        return;
      }

      // 钱包也没 token → 真的失败了
      monitor.inc('PositionManager.buyReconcileFetchFail', 1, 'PositionManager');
      console.error(
        `[PositionManager] ⚠️ BUY confirmed but tx parse failed: ${pos.symbol || mint.slice(0, 6)} ` +
          `sig=${signature.slice(0, 8)}..`,
      );
      // 同样按链上失败处理（保险起见）
      const feeSol = ((pos.buyFeeLamports || 0) + 5000) / 1e9;
      this.tradeLogger.closePosition(positionId, {
        closedAt: Date.now(),
        exitPrice: pos.entryPrice,
        exitSol: 0,
        pnlSol: -feeSol,
        pnlPct: -100,
        exitReason: 'BUY_PARSE_FAILED',
        sellSignature: null,
      });
      this.positions.delete(positionId);
      this._removeByMint(mint, positionId);
      monitor.inc('PositionManager.buyFailedClosed', 1, 'PositionManager');
      monitor.set('PositionManager.openCount', this.positions.size, 'PositionManager');
      // v3.17.9: 清 watchdog
      if (pos._reconcileWatchdog) {
        clearTimeout(pos._reconcileWatchdog);
        pos._reconcileWatchdog = null;
      }
      return;
    }

    // ============ 分支 C: BUY 成功，回写真实数据 ============
    // realSolDelta 是负数（出账）。priority fee + base fee 也含在内
    const realSolSpent = -swap.realSolDelta;
    const realTokenReceived = swap.realTokenDelta;

    if (realSolSpent <= 0 || realTokenReceived <= 0) {
      monitor.recordError('PositionManager', new Error('reconcile: invalid swap deltas'), {
        signature,
        realSolSpent,
        realTokenReceived,
      });
      return;
    }

    const oldEntrySol = pos.entrySol;
    const oldEntryPrice = pos.entryPrice;
    const oldTokenAmount = pos.tokenAmount;

    // 修正：扣掉 priority fee + base fee，剩下的才是真正花在 swap 上
    // 但对策略判断来说，"我亏了多少 SOL" 用 realSolSpent 全口径比较合理
    pos.entrySol = realSolSpent;
    pos.tokenAmount = realTokenReceived;
    pos.entryPrice = realSolSpent / realTokenReceived;
    // realSolSpent 已含 priority fee 与 base fee；为避免双重扣减，把 buyFeeLamports 清零
    pos.buyFeeLamports = 0;

    // v3.17.6 关键修复（基于实战数据三个 bug 的根治方案）：
    //
    // Bug #1 修复：OPEN 时 highWaterMark = 估算 entryPrice（高估 5-15%）
    //              reconcile 后真实 entryPrice 更低 → 旧 HWM 变成"虚假高点"
    //              → 紧接着的真实价格被误判为"从 peak 大幅回撤" → trailing 误杀
    //              修复：reconcile 完成时重置 HWM 到真实 entryPrice
    //
    // Bug #3 修复：reconcile 完成那一刻，砸盘后价格还在剧烈波动 + 我们自买入
    //              推高了 AMM 池子价格 5-10%。第一个 priceTick 拿到的就是这个
    //              虚高瞬态值 → trailing 立刻 armed → 真实价格回归被误判为
    //              "回撤" → trailing 误杀
    //              修复：进入 stabilization 期（默认 5 秒），期间：
    //                - 不更新 highWaterMark（让 _checkExit 跳过 trailing 流程）
    //                - 收集所有 priceTick 到 _stabilizeSamples
    //                - emergency_stop 正常工作（救命路径不能屏蔽）
    //              stabilization 期结束时，取中位数作为 stabilizedBaseline，
    //              作为 trailing 的新起点。
    pos.highWaterMark = pos.entryPrice;
    pos.highWaterMarkTs = Date.now();
    pos.trailingArmed = false;
    pos._tpConfirmCount = 0;
    pos._tpFirstTriggerTs = null;

    // v3.17.13: reconcile 后 drift 检查 — 防止 RUG 后继续持有
    //   drift 必须在这里先算（原来在后面 console.log 那行定义的）
    const drift = ((realSolSpent - oldEntrySol) / oldEntrySol) * 100;
    const maxReconcileDriftPct = parseFloat(process.env.MAX_RECONCILE_DRIFT_PCT || '-40');
    if (maxReconcileDriftPct < 0 && drift < maxReconcileDriftPct) {
      console.warn(
        `[PositionManager] 🚨 RECONCILE_RUG ${pos.symbol || mint.slice(0, 6)}: ` +
          `drift=${drift.toFixed(2)}% < ${maxReconcileDriftPct}%, ` +
          `entrySol ${oldEntrySol.toFixed(4)}→${realSolSpent.toFixed(4)}, ` +
          `immediate sell`,
      );
      monitor.inc('PositionManager.reconcileRug', 1, 'PositionManager');
      // 不进入 stabilization，直接卖出
      pos.reconciled = true;
      pos.reconciledAt = Date.now();
      this._exit(pos, pos.entryPrice, 'RECONCILE_RUG');
      return;
    }

    // 进入 stabilization 期
    pos.reconciledAt = Date.now();
    pos.stabilizing = true;
    pos._stabilizeSamples = []; // 期间收到的所有价格

    // v3.12: 标记 reconciled，解除 _checkExit 的"完全跳过"锁定
    //        进入 stabilization 模式（_checkExit 内部判断 stabilizing 时只跑 emergency）
    pos.reconciled = true;

    // v3.17.9: reconcile 正常完成,清掉 watchdog 避免 60s 后误触发
    if (pos._reconcileWatchdog) {
      clearTimeout(pos._reconcileWatchdog);
      pos._reconcileWatchdog = null;
    }

    // 同步到 DB
    this.tradeLogger.updatePositionEntry(positionId, {
      entrySol: pos.entrySol,
      entryPrice: pos.entryPrice,
      tokenAmount: pos.tokenAmount,
      buyFeeLamports: 0,
    });

    monitor.inc('PositionManager.buyReconciled', 1, 'PositionManager');
    console.log(
      `[PositionManager] 🔧 BUY reconciled ${pos.symbol || mint.slice(0, 6)}: ` +
        `entrySol ${oldEntrySol.toFixed(4)}→${realSolSpent.toFixed(4)} (${drift.toFixed(2)}%), ` +
        `tokens ${oldTokenAmount.toFixed(2)}→${realTokenReceived.toFixed(2)}, ` +
        `entryPrice ${oldEntryPrice.toExponential(4)}→${pos.entryPrice.toExponential(4)}`,
    );

    // v3.9: 监控真实 CU 消耗，逼近 limit 时告警
    const cuConsumed = swap.computeUnitsConsumed || 0;
    const cuLimit = this.executor.computeUnitLimit || 200000;
    if (cuConsumed > 0) {
      monitor.set('PositionManager.lastBuyCuConsumed', cuConsumed, 'PositionManager');
      const cuUtilPct = (cuConsumed / cuLimit) * 100;
      monitor.set('PositionManager.lastBuyCuUtilPct', Math.round(cuUtilPct), 'PositionManager');

      if (cuUtilPct >= 90) {
        monitor.inc('PositionManager.cuNearLimit', 1, 'PositionManager');
        console.warn(
          `[PositionManager] ⚠️ ${pos.symbol || mint.slice(0, 6)} CU 消耗 ${cuConsumed} / ${cuLimit} ` +
            `(${cuUtilPct.toFixed(0)}%) — 接近上限，建议调高 COMPUTE_UNIT_LIMIT 或观察是否有 BUY_CHAIN_FAILED`,
        );
      }
    }
  }

  _tick() {
    const now = Date.now();
    const currentSlot = this.tickStream ? this.tickStream.latestSlot : 0;

    for (const pos of this.positions.values()) {
      if (pos.exiting) continue;

      // v3.17.11: SLOT_EXIT — 买入后 N 个 slot 全部卖出
      // 优先级最高，不受 reconciled/stabilizing 限制
      const slotExitGap = config.strategy.slotExitGap;
      if (slotExitGap > 0 && pos.buySlot > 0 && currentSlot > 0) {
        const slotsSinceBuy = currentSlot - pos.buySlot;
        if (slotsSinceBuy >= slotExitGap) {
          const lastPrice = this.priceTracker.getPrice(pos.mint) || pos.entryPrice;
          console.log(
            `[PositionManager] ⚡ SLOT_EXIT ${pos.symbol || pos.mint.slice(0, 6)} ` +
              `buySlot=${pos.buySlot} currentSlot=${currentSlot} gap=${slotsSinceBuy} (>=${slotExitGap})`,
          );
          this._exitAllByMint(pos.mint, lastPrice, 'SLOT_EXIT');
          continue;
        }
      }

      const age = now - pos.openedAt;
      // maxHoldMs=0 means disabled (no timeout exit)
      if (config.strategy.maxHoldMs > 0 && age >= config.strategy.maxHoldMs) {
        const lastPrice = this.priceTracker.getPrice(pos.mint) || pos.entryPrice;
        this._exitAllByMint(pos.mint, lastPrice, 'TIMEOUT');
      }

      // v3.17.13: stabilization 超时 — 防止 PriceTracker 不推价格导致卡死
      //   实战：BABYELON reconcile watchdog 恢复后进入 stabilization，
      //   但 PriceTracker 不再推价格（代币交易冷清），stabilization 永远结束不了
      if (pos.stabilizing && pos.reconciledAt) {
        const stabElapsed = now - pos.reconciledAt;
        if (stabElapsed >= config.strategy.stabilizationMs) {
          const samples = pos._stabilizeSamples ? pos._stabilizeSamples.slice().sort((a, b) => a - b) : [];
          let baseline;
          if (samples.length === 0) {
            // 没有 tick 数据，用 PoolStateCache 或 entryPrice
            const poolPrice = this._getPoolPrice(pos.mint);
            baseline = poolPrice || pos.entryPrice;
          } else {
            const mid = Math.floor(samples.length / 2);
            baseline = samples.length % 2 === 0
              ? (samples[mid - 1] + samples[mid]) / 2
              : samples[mid];
          }
          pos.highWaterMark = baseline;
          pos.highWaterMarkTs = Date.now();
          pos.stabilizing = false;
          pos._stabilizeSamples = null;
          pos.baselinePrice = baseline; // v3.17.15: 记录稳定期结束时的实际价格
          const baselinePnlPct = ((baseline - pos.entryPrice) / pos.entryPrice) * 100;
          console.log(
            `[PositionManager] ✅ stabilization done (tick-timeout) ${pos.symbol || pos.mint.slice(0, 6)}: ` +
              `samples=${samples.length}, baseline=${baseline.toExponential(4)} (${baselinePnlPct.toFixed(2)}%), ` +
              `HWM set to ${pos.highWaterMark.toExponential(4)}`,
          );
        }
      }
    }
  }

  _checkExit(positionId, price) {
    const pos = this.positions.get(positionId);
    if (!pos || pos.exiting) return;

    // v3.17.13: 价格合理性检查 — 防止假价格污染 HWM 和触发错误卖出
    //   实战：STICKO 出现价格从 8e-7 突变到 ~1.0 (ratio > 1M)，
    //   导致 HWM 被设成 1.0，trailing 在 -99.9% 时触发
    //   修复：如果价格相对 HWM 涨超 10x 或跌超 90%，忽略这个 tick
    if (pos.highWaterMark > 0 && price > 0) {
      const priceRatio = price / pos.highWaterMark;
      if (priceRatio > 10 || priceRatio < 0.1) {
        // 极端跳变，忽略
        return;
      }
    }
    // 对 entryPrice 也做类似检查（stabilization 期间 HWM=entryPrice）
    if (pos.entryPrice > 0 && price > 0) {
      const entryRatio = price / pos.entryPrice;
      if (entryRatio > 10 || entryRatio < 0.1) {
        return;
      }
    }

    // v3.17.11: SLOT_EXIT — 最高优先级，不受 reconciled/stabilizing 限制
    const slotExitGap = config.strategy.slotExitGap;
    const currentSlot = this.tickStream ? this.tickStream.latestSlot : 0;
    if (slotExitGap > 0 && pos.buySlot > 0 && currentSlot > 0) {
      const slotsSinceBuy = currentSlot - pos.buySlot;
      if (slotsSinceBuy >= slotExitGap) {
        console.log(
          `[PositionManager] ⚡ SLOT_EXIT ${pos.symbol || pos.mint.slice(0, 6)} ` +
            `buySlot=${pos.buySlot} currentSlot=${currentSlot} gap=${slotsSinceBuy} (>=${slotExitGap})`,
        );
        this._exitAllByMint(pos.mint, price, 'SLOT_EXIT');
        return;
      }
    }

    // v3.12: reconcile 完成前完全跳过（entryPrice 是估算值，所有 exit 检查都不可靠）
    //        例外：MAX_HOLD_MS 超时由 _tick 那条路径触发
    if (!pos.reconciled && !pos.dryRun) {
      return;
    }

    const pnlPct = ((price - pos.entryPrice) / pos.entryPrice) * 100;

    // ============ v3.17.7 stabilization 期处理 ============
    // 期间只收集价格样本，不更新 HWM，不武装 trailing，不检查 TP
    // 期满时取样本中位数作为 stabilizedBaseline，过滤砸盘瞬态 + 自买入推高
    if (pos.stabilizing) {
      // v3.17.13: stabilization 样本也过滤极端价格
      if (pos.entryPrice > 0 && price > 0) {
        const sr = price / pos.entryPrice;
        if (sr < 0.1 || sr > 10) {
          // 忽略极端样本
        } else {
          pos._stabilizeSamples.push(price);
        }
      } else {
        pos._stabilizeSamples.push(price);
      }

      // ============ stabilization 期内的紧急止损 ============
      //
      // 设计动机：
      //   实战发现 stabilization 期内直接用"相对 entryPrice"的 -15% 阈值会误杀。
      //   根因：3 SOL 买入推高 30 SOL 池子 ~10%，然后价格回归，第一个 tick 就是
      //         "相对 entryPrice -15%" 的假信号。但这是自买入造成的虚高回归，
      //         不是市场灾难。
      //
      //   openclaw 的修复：stabilization 期 emergency 阈值放宽到 -30%
      //     问题：拍脑袋的数字。如果真的暴跌 -25%，会被放过 5 秒。
      //
      //   我的方案：stabilization 期改用"相对样本最高价的回撤"判断 emergency
      //     - max(samples) ≈ 自买入推高的峰值
      //     - 从这个峰值真的跌 stabilizationEmergencyDrawdownPct%（默认 20%）才认作灾难
      //     - 这样能区分"AMM 自然回归" vs "真实大跌"
      //     - 例：entryPrice 估算 8.2e-6，buy 后样本 [7.5, 7.3, 7.1]，max=7.5
      //           当前 6.8 → 回撤 9.3%，不触发（这正是 openclaw 想避免的误杀场景）
      //           若当前 5.8 → 回撤 22.7%，触发 emergency（真灾难）
      const sampleMax = pos._stabilizeSamples.reduce(
        (m, p) => (p > m ? p : m),
        pos.entryPrice,
      );
      const drawdownFromMax = ((sampleMax - price) / sampleMax) * 100;
      const stabEmergencyDD = config.strategy.stabilizationEmergencyDrawdownPct;
      // v3.17.13: stabilization emergency 也受 EMERGENCY_STOP_LOSS_PCT=0 控制
      //   如果用户关闭了紧急止损，stabilization 期内也不应触发
      const emergencyEnabled = config.strategy.emergencyStopLossPct !== 0;
      // v3.17.16: stabilization 期内的 emergency 不再加额外 grace
      //   stabilization 期本身就是保护(只用相对峰值回撤判断,不用 entryPrice PnL),
      //   再加 5 分钟 grace 等于"前 5 分钟即使从稳定期峰值跌 50% 也不卖"。
      //   这跟"反弹就卖"的策略完全矛盾。stabEmergencyDD=20% 已经足够宽容。
      if (emergencyEnabled && stabEmergencyDD > 0 && drawdownFromMax >= stabEmergencyDD) {
        console.warn(
          `[PositionManager] 🚨 EMERGENCY_STOP (stabilization) ${pos.symbol || pos.mint.slice(0, 6)} ` +
            `drawdown ${drawdownFromMax.toFixed(2)}% from stabilization peak ` +
            `(sampleMax=${sampleMax.toExponential(3)}, current=${price.toExponential(3)}, pnl=${pnlPct.toFixed(2)}%)`,
        );
        this._exitAllByMint(pos.mint, price, 'EMERGENCY_STOP');
        return;
      }

      const elapsed = Date.now() - pos.reconciledAt;
      const stabilizeMs = config.strategy.stabilizationMs;
      if (elapsed >= stabilizeMs) {
        // stabilization 结束 — 计算中位数 baseline
        const samples = pos._stabilizeSamples.slice().sort((a, b) => a - b);
        let baseline;
        if (samples.length === 0) {
          baseline = pos.entryPrice; // 期内没收到任何 tick（罕见）
        } else {
          const mid = Math.floor(samples.length / 2);
          baseline = samples.length % 2 === 0
            ? (samples[mid - 1] + samples[mid]) / 2
            : samples[mid];
        }
        // v3.17.15: HWM 设成 baseline（当前实际价格），不用 entryPrice
        //   如果稳定期价格已跌，HWM 从实际价格算起，避免假峰值触发 trailing
        pos.highWaterMark = baseline;
        pos.highWaterMarkTs = Date.now();
        pos.stabilizing = false;
        pos._stabilizeSamples = null; // 释放内存
        pos.baselinePrice = baseline; // v3.17.15: 记录稳定期结束时的实际价格

        const baselinePnlPct = ((baseline - pos.entryPrice) / pos.entryPrice) * 100;
        console.log(
          `[PositionManager] ✅ stabilization done ${pos.symbol || pos.mint.slice(0, 6)}: ` +
            `samples=${samples.length}, baseline=${baseline.toExponential(4)} (${baselinePnlPct.toFixed(2)}%), ` +
            `HWM set to ${pos.highWaterMark.toExponential(4)}`,
        );
        monitor.inc('PositionManager.stabilizationDone', 1, 'PositionManager');
        monitor.set('PositionManager.lastStabilizeSamples', samples.length, 'PositionManager');
      }
      // stabilizing 期内不进入 TP / trailing 流程
      return;
    }

    // ============ 1. 紧急止损：救命路径，最高优先级 ============
    //    v3.17.16: grace 从 5min 降到 30s（默认）。
    //
    //    原 5min 的设计是为了避开"刚买入时滑点+自买入推高造成的假亏损 PnL"。
    //    但 stabilization 期(默认 5s)已经用"相对峰值回撤"模式做了同样保护,
    //    stabilization 结束后 entryPrice 已经是真实成交价、HWM 已经是稳定期 baseline,
    //    pnlPct 是可靠的。再加 5min grace 等于"前 5 分钟跌 30%、50% 都不卖",
    //    跟"反弹就卖"的策略矛盾。
    //
    //    新默认 30s 给一个小缓冲(stabilization 5s + 一点反弹观察期),
    //    之后 -15% 必须立即出场。如果想恢复旧行为,设 EMERGENCY_STOP_GRACE_MS=300000。
    const emergencyPct = config.strategy.emergencyStopLossPct;
    const emergencyGraceMs = parseInt(process.env.EMERGENCY_STOP_GRACE_MS || '30000', 10); // v3.17.16: 30秒
    const posAge = Date.now() - (pos.openedAt || pos.ts);
    if (emergencyPct < 0 && pnlPct <= emergencyPct && posAge >= emergencyGraceMs) {
      console.warn(
        `[PositionManager] 🚨 EMERGENCY_STOP ${pos.symbol || pos.mint.slice(0, 6)} ` +
          `pnl=${pnlPct.toFixed(2)}% (age=${(posAge/1000).toFixed(0)}s)`,
      );
      this._exitAllByMint(pos.mint, price, 'EMERGENCY_STOP');
      return;
    }

    // ============ 2. 始终更新 HWM 和 trailing 状态 ============
    //    现在先更新所有状态，再评估退出条件
    if (price > pos.highWaterMark) {
      pos.highWaterMark = price;
      pos.highWaterMarkTs = Date.now();
    }

    // v3.17.20 (MILHOUSE bug fix):
    //   旧逻辑 peakPnlPct 用 baselinePrice（稳定期价格，通常 < entryPrice）算，
    //   导致"相对 baseline 涨 8%"就武装 trailing — 但相对真实买入价 entryPrice
    //   可能还在亏损。实战 MILHOUSE：entryPrice=2.777e-6，baseline≈2.5e-6，
    //   价格涨到 2.7e-6 → 相对 baseline +8% 武装 trailing，但相对 entryPrice 仍 -2.8%，
    //   再回撤 3% → TRAILING_STOP 在 -10.12% 亏损卖出。
    //   25% 的移动止盈(11/44)都是这个 bug 造成的亏损卖出。
    //   修复：trailing 武装 + TP 一律以 entryPrice 为基准（真实买入价），
    //         只有真正赚到 TRAILING_ACTIVATE_PCT% 才武装，不会再"亏着卖但写移动止盈"。
    const peakPnlPct = ((pos.highWaterMark - pos.entryPrice) / pos.entryPrice) * 100;

    const trailingActivatePct = config.strategy.trailingActivatePct;
    const trailingDrawdownPct = config.strategy.trailingDrawdownPct;
    const trailingMinHwmAgeMs = config.strategy.trailingMinHwmAgeMs;
    const tpPct = config.strategy.takeProfitPct;

    // trailing armed 状态始终更新（基于 entryPrice 的 peakPnl）
    if (trailingActivatePct > 0 && trailingDrawdownPct > 0) {
      if (!pos.trailingArmed && peakPnlPct >= trailingActivatePct) {
        pos.trailingArmed = true;
        console.log(
          `[PositionManager] 🎯 TRAILING_ARMED ${pos.symbol || pos.mint.slice(0, 6)} ` +
            `peakPnl=${peakPnlPct.toFixed(2)}% (vs entryPrice), highWaterMark=${pos.highWaterMark.toExponential(4)}`,
        );
        monitor.inc('PositionManager.trailingArmed', 1, 'PositionManager');
      }
    }

    // ============ 3. 评估退出条件 ============
    //    v3.17.20 策略改造（用户需求）：
    //      优先级：TP(固定止盈) > trailing(移动止盈)
    //      - 8% 激活 trailing
    //      - 涨到 10%(TAKE_PROFIT_PCT) → 立即 TP 卖出，不等双确认
    //      - 涨到 8%-10% 之间回撤 3% → trailing 卖出
    //    所以先检查 TP，再检查 trailing，两者不冲突。

    // 3a. 固定止盈：到 TAKE_PROFIT_PCT 立即卖，无需双确认（最高优先级）
    if (tpPct > 0 && pnlPct >= tpPct) {
      console.log(
        `[PositionManager] ✅ TAKE_PROFIT ${pos.symbol || pos.mint.slice(0, 6)} ` +
          `pnl=${pnlPct.toFixed(2)}% >= ${tpPct}% (immediate, no confirm)`,
      );
      this._exitAllByMint(pos.mint, price, 'TAKE_PROFIT');
      return;
    }

    // 3b. 移动止盈：armed 后从 HWM 回撤 TRAILING_DRAWDOWN_PCT% 卖出
    if (trailingActivatePct > 0 && trailingDrawdownPct > 0 && pos.trailingArmed) {
      const drawdownPct = ((pos.highWaterMark - price) / pos.highWaterMark) * 100;
      const hwmAge = Date.now() - pos.highWaterMarkTs;
      if (drawdownPct >= trailingDrawdownPct && hwmAge >= trailingMinHwmAgeMs) {
        console.log(
          `[PositionManager] 📉 TRAILING_STOP ${pos.symbol || pos.mint.slice(0, 6)} ` +
            `peakPnl=${peakPnlPct.toFixed(2)}% → currentPnl=${pnlPct.toFixed(2)}% ` +
            `(drawdown ${drawdownPct.toFixed(2)}% from peak, hwmAge=${hwmAge}ms)`,
        );
        this._exitAllByMint(pos.mint, price, 'TRAILING_STOP');
        return;
      }
    }
  }

  async _exit(pos, exitPrice, reason) {
    if (pos.exiting) return;
    pos.exiting = true;
    pos.exitReason = reason;

    monitor.inc(`PositionManager.exitsBy_${reason}`, 1, 'PositionManager');

    console.log(
      `[PositionManager] 📉 EXIT ${pos.symbol || pos.mint.slice(0, 6)} reason=${reason} ` +
        `triggerPnl=${(((exitPrice - pos.entryPrice) / pos.entryPrice) * 100).toFixed(2)}%`,
    );

    // v3.17.13: 同币卖出排队 — 防止多仓并发卖出导致滑点不够全部失败
    const mint = pos.mint;
    if (!this._sellQueues.has(mint)) {
      this._sellQueues.set(mint, []);
    }
    this._sellQueues.get(mint).push({ pos, exitPrice });
    this._processSellQueue(mint);
  }

  /**
   * v3.17.13: 处理同币卖出队列 — 串行卖出，上一笔完成后再卖下一笔
   */
  _processSellQueue(mint) {
    if (this._sellInProgress.has(mint)) return; // 上一笔还在卖
    const queue = this._sellQueues.get(mint);
    if (!queue || queue.length === 0) return;

    const { pos, exitPrice } = queue.shift();
    if (queue.length === 0) this._sellQueues.delete(mint);

    this._sellInProgress.add(mint);
    this._attemptSell(pos, exitPrice).finally(() => {
      this._sellInProgress.delete(mint);
      // 检查是否还有排队
      this._processSellQueue(mint);
    });
  }

  async _attemptSell(pos, triggerPrice) {
    const tokenInfo = this.tokenRegistry.getToken(pos.mint);

    let sellResult;
    try {
      sellResult = await this.executor.sell({
        mint: pos.mint,
        symbol: pos.symbol,
        poolAddress: tokenInfo?.pool_address,
        poolBaseVault: tokenInfo?.pool_base_vault,
        poolQuoteVault: tokenInfo?.pool_quote_vault,
        tokenAmount: pos.tokenAmount,
        baseDecimals: tokenInfo?.decimals ?? 6,
        currentPrice: triggerPrice,
      });
    } catch (err) {
      monitor.recordError('PositionManager', err, {
        phase: 'sell_throw',
        mint: pos.mint,
        symbol: pos.symbol,
      });
      sellResult = { success: false, error: err.message, latencyMs: 0 };
    }

    pos.sellAttempts = (pos.sellAttempts || 0) + 1;

    const realSolOut = sellResult.solOut ?? null;
    const realExitPrice = sellResult.price ?? triggerPrice;

    // v3.4: 累加每次 sell 尝试的 priority fee（含失败的，因为失败也消耗了 fee）
    if (sellResult.priorityFeeLamports) {
      pos.sellFeeLamports = (pos.sellFeeLamports || 0) + sellResult.priorityFeeLamports;
    }

    // 记录 trade 提交事件（成功/失败都记）
    this.tradeLogger.logTrade({
      positionId: pos.positionId,
      ts: Date.now(),
      mint: pos.mint,
      symbol: pos.symbol,
      side: 'SELL',
      solAmount: realSolOut,
      tokenAmount: pos.tokenAmount,
      price: realExitPrice,
      signature: sellResult.signature,
      success: sellResult.success,
      dryRun: pos.dryRun,
      reason: pos.exitReason + (pos.sellAttempts > 1 ? `_retry_${pos.sellAttempts}` : ''),
      latencyMs: sellResult.latencyMs,
      error: sellResult.error,
    });

    // ============ 分支 A：提交本身失败（拿不到 signature） ============
    if (!sellResult.success) {
      monitor.inc('PositionManager.sellSubmitFail', 1, 'PositionManager');
      this.tradeLogger.recordSellAttempt(pos.positionId, sellResult.error);

      if (pos.dryRun) {
        monitor.recordError('PositionManager', new Error('DRY_RUN sell unexpectedly failed'), {
          mint: pos.mint,
          symbol: pos.symbol,
          error: sellResult.error,
        });
        console.error(
          `[PositionManager] DRY_RUN sell unexpectedly failed for ${pos.mint}; abandoning`,
        );
        this.tradeLogger.closePosition(pos.positionId, {
          closedAt: Date.now(),
          exitPrice: triggerPrice,
          exitSol: 0,
          pnlSol: -pos.entrySol,
          pnlPct: -100,
          exitReason: pos.exitReason + '_FAILED',
          sellSignature: null,
        });
        this.positions.delete(pos.positionId);
        this._removeByMint(pos.mint, pos.positionId);
        monitor.set('PositionManager.openCount', this.positions.size, 'PositionManager');
        return;
      }

      this._scheduleRetryOrStuck(pos, triggerPrice, sellResult.error);
      return;
    }

    // ============ 分支 B：提交成功，但还需等链上确认 ============
    // 此时 ⚠️ 不能立即 closePosition！tx 可能在 mempool 被丢、滑点超限被 reject
    // 标记 sell_confirming 状态，启动后台确认
    this.tradeLogger.markSellPending(pos.positionId, sellResult.signature, pos.exitReason);
    pos._lastSellSignature = sellResult.signature;

    if (pos.dryRun) {
      // DRY_RUN 直接当成功
      this._finalizeSuccess(pos, realExitPrice, realSolOut, sellResult.signature);
      return;
    }

    // 异步确认（不 await，避免阻塞下一笔操作；失败会自己触发 retry）
    this._confirmSellAsync(pos, sellResult.signature, realExitPrice, realSolOut, triggerPrice).catch(
      (err) => {
        monitor.recordError('PositionManager', err, {
          phase: 'confirm_async_crash',
          mint: pos.mint,
          signature: sellResult.signature,
        });
      },
    );
  }

  /**
   * 异步等待 sell tx 落链确认。
   * 三种结果：
   *   1. 链上确认无 err  → fetchTxSwapResult 拉真实 solOut → finalizeSuccess
   *   2. 链上 tx 报错      → scheduleRetry
   *   3. 超时未找到 tx    → scheduleRetry（mempool 丢弃）
   *
   * v3.17.6 修复：SELL 也用链上真实值替代 SDK 估算
   *   - 之前 exitPrice/solOut 是 _attemptSell 里 SDK 报价的 expectedSolOut
   *   - SDK 估算可能偏低 3-10%（不含 priority fee 扣减、池子状态略滞后）
   *   - 实测：DB 记录 -0.012 SOL 亏损，链上真实 +0.091 SOL 盈利
   *   - 修复：落链确认后，调 fetchTxSwapResult 拿真实 realSolDelta，覆盖 SDK 估算
   */
  async _confirmSellAsync(pos, signature, exitPrice, solOut, triggerPrice) {
    const result = await this.executor.confirmTx(signature, { timeoutMs: 15_000 });

    if (!this.positions.has(pos.positionId)) return; // 期间被其他流程关掉

    if (result.confirmed) {
      monitor.inc('PositionManager.sellConfirmed', 1, 'PositionManager');

      // v3.17.6: 拉链上真实 SOL 增量
      let realExitPrice = exitPrice;
      let realSolOut = solOut;
      try {
        const swap = await this.executor.fetchTxSwapResult(signature, pos.mint);
        // SELL 的 realSolDelta 是正数（钱包 SOL 增加）
        if (swap && swap.realSolDelta > 0 && pos.tokenAmount > 0) {
          realSolOut = swap.realSolDelta;
          realExitPrice = realSolOut / pos.tokenAmount;
          monitor.inc('PositionManager.sellReconciled', 1, 'PositionManager');
          const drift = solOut ? ((realSolOut - solOut) / solOut) * 100 : 0;
          console.log(
            `[PositionManager] 🔧 SELL reconciled ${pos.symbol || pos.mint.slice(0, 6)}: ` +
              `SDK est ${(solOut ?? 0).toFixed(4)} → real ${realSolOut.toFixed(4)} SOL (${drift.toFixed(2)}%)`,
          );
        } else {
          // fetchTxSwapResult 失败：保留 SDK 估算（旧行为）
          monitor.inc('PositionManager.sellReconcileFallback', 1, 'PositionManager');
          console.warn(
            `[PositionManager] SELL reconcile fallback to SDK estimate: ${pos.symbol || pos.mint.slice(0, 6)} ` +
              `sig=${signature.slice(0, 8)}.. (fetch returned no realSolDelta)`,
          );
        }
      } catch (err) {
        monitor.recordError('PositionManager', err, {
          phase: 'sell_reconcile_fetch',
          mint: pos.mint,
          signature,
        });
        // 异常时也 fallback 到 SDK 估算
      }

      this._finalizeSuccess(pos, realExitPrice, realSolOut, signature);
      return;
    }

    monitor.inc('PositionManager.sellNotLanded', 1, 'PositionManager');
    const errMsg = `tx ${signature.slice(0, 8)}.. ${result.error || 'not_landed'}`;
    console.warn(
      `[PositionManager] SELL submitted but not confirmed: ${pos.symbol || pos.mint.slice(0, 6)}: ${errMsg}`,
    );

    // v3.17.8: 双保险 — confirmTx 超时(15s)不等于交易失败
    //   实战发现:10 笔 stuck position 链上 SELL 其实都成功了,只是 confirmTx 没等到
    //   原因:网络抖动 / RPC subscribeSignature 错过通知 / tx 实际在 18-30s 后才确认
    //   修复:confirm 失败后再直接拉一次链上 tx,如果 fetchTxSwapResult 成功 → 走 success 路径
    //   不能完全依赖这条路径 — 它可能也失败(tx 真的没落链),所以失败时仍走 retry
    try {
      const swap = await this.executor.fetchTxSwapResult(signature, pos.mint);
      if (swap && swap.realSolDelta > 0 && pos.tokenAmount > 0) {
        const realSolOut = swap.realSolDelta;
        const realExitPrice = realSolOut / pos.tokenAmount;
        monitor.inc('PositionManager.sellRecoveredFromTimeout', 1, 'PositionManager');
        console.log(
          `[PositionManager] ✅ SELL actually landed (recovered from confirm timeout) ` +
            `${pos.symbol || pos.mint.slice(0, 6)}: realSol=${realSolOut.toFixed(4)}`,
        );
        this._finalizeSuccess(pos, realExitPrice, realSolOut, signature);
        return;
      }
    } catch (err) {
      // fetchTxSwapResult 也失败 → 真的没落链或链上 tx 失败,继续 retry 流程
      monitor.recordError('PositionManager', err, {
        phase: 'sell_recovery_fetch',
        mint: pos.mint,
        signature,
      });
    }

    this._scheduleRetryOrStuck(pos, triggerPrice, errMsg);
  }

  _finalizeSuccess(pos, exitPrice, solOut, signature) {
    const exitSol = solOut ?? pos.tokenAmount * exitPrice;

    // v3.17.14: PnL 计算修复
    //   - entrySol: BUY reconcile 后的真实 SOL 出账（已含 buy priority fee + base fee）
    //   - exitSol: SELL reconcile 后的真实 SOL 入账（已含 sell priority fee + base fee）
    //   - 两者都是钱包净变化，所以 PnL = exitSol - entrySol，不需要再扣 fee
    //   - 如果 exitSol 还是 SDK 估算值（reconcile 失败），也直接用，因为 SDK 估算不含 fee
    //     导致 PnL 偏高一点，但比双重扣 fee 准确
    const grossPnl = exitSol - pos.entrySol;
    const pnlSol = grossPnl;
    const pnlPct = (pnlSol / pos.entrySol) * 100;
    const feeSol = ((pos.buyFeeLamports || 0) + (pos.sellFeeLamports || 0)) / 1e9;

    // v3.17.15: 校正 exitReason — 如果实际亏损但 reason 是 TAKE_PROFIT，修正为 TAKE_PROFIT_LOSS
    //   防止价格污染触发假止盈，实际卖出亏损但记录显示"止盈"的误导
    let finalReason = pos.exitReason;
    if (pnlSol < 0 && finalReason === 'TAKE_PROFIT') {
      finalReason = finalReason + '_LOSS';
      console.log(
        `[PositionManager] ⚠️ exitReason corrected: ${pos.exitReason} → ${finalReason} ` +
        `(trigger said profit but actual PnL=${pnlSol.toFixed(4)} SOL / ${pnlPct.toFixed(2)}%)`,
      );
    }

    this.tradeLogger.closePosition(pos.positionId, {
      closedAt: Date.now(),
      exitPrice,
      exitSol,
      pnlSol,
      pnlPct,
      exitReason: finalReason,
      sellSignature: signature,
    });

    this.positions.delete(pos.positionId);
    this._removeByMint(pos.mint, pos.positionId);
    monitor.inc('PositionManager.closed', 1, 'PositionManager');
    monitor.set('PositionManager.openCount', this.positions.size, 'PositionManager');
    if (pnlSol > 0) monitor.inc('PositionManager.winners', 1, 'PositionManager');
    else monitor.inc('PositionManager.losers', 1, 'PositionManager');

    console.log(
      `[PositionManager] 🏁 CLOSED ${pos.symbol || pos.mint.slice(0, 6)} ` +
        `gross=${grossPnl.toFixed(4)} fee=${feeSol.toFixed(4)} net=${pnlSol.toFixed(4)} SOL (${pnlPct.toFixed(2)}%)`,
    );

    this.emit('closed', {
      ...pos,
      exitPrice,
      exitSol,
      pnlSol,
      pnlPct,
      exitReason: finalReason,
      grossPnlSol: grossPnl,
      feeSol,
    });
  }

  _scheduleRetryOrStuck(pos, triggerPrice, errMsg) {
    monitor.inc('PositionManager.sellRetries', 1, 'PositionManager');

    // 重试上限：默认 12 次（SELL_RETRY_DELAYS_MS × 2）。超过标 stuck
    const MAX_RETRIES = SELL_RETRY_DELAYS_MS.length * 2;
    if (pos.sellAttempts >= MAX_RETRIES) {
      monitor.inc('PositionManager.sellStuck', 1, 'PositionManager');
      this.tradeLogger.markStuck(
        pos.positionId,
        `gave up after ${pos.sellAttempts} attempts: ${errMsg}`,
      );
      console.error(
        `[PositionManager] ⚠️ STUCK ${pos.symbol || pos.mint.slice(0, 6)}: ` +
          `${pos.sellAttempts} 次重试均失败 — token 留在钱包中，需人工干预`,
      );
      // 关键：保持 exiting=true 防止 tick/priceUpdate 再次触发 _exit 进入无限循环
      // 也不从 this.positions 删除：保留以便 reconciler 监控、dashboard 显示警告
      pos.exiting = true;
      pos.status = 'stuck';
      return;
    }

    const delayIdx = Math.min(pos.sellAttempts - 1, SELL_RETRY_DELAYS_MS.length - 1);
    const delay = SELL_RETRY_DELAYS_MS[delayIdx] || 30_000;
    const nextRetryAt = Date.now() + delay;

    // 持久化下次重试时间，重启后 reconciler 会按时唤醒
    this.tradeLogger.markSellFailedPendingRetry(
      pos.positionId,
      nextRetryAt,
      errMsg,
      pos.exitReason,
    );

    console.warn(
      `[PositionManager] SELL retry scheduled: ${pos.symbol || pos.mint.slice(0, 6)} ` +
        `(attempt ${pos.sellAttempts}/${MAX_RETRIES}) in ${delay}ms — ${errMsg}`,
    );

    setTimeout(() => {
      if (!this.positions.has(pos.positionId)) return;
      const latestPrice = this.priceTracker.getPrice(pos.mint) || triggerPrice;
      this._attemptSell(pos, latestPrice).catch((err) => {
        monitor.recordError('PositionManager', err, {
          phase: 'sell_retry_crash',
          mint: pos.mint,
        });
      });
    }, delay);
  }

  /**
   * v3.3 重试 reconciler
   * ====================
   * 每 5 秒扫一遍 DB，找出所有 status='sell_pending' 且 next_retry_at <= now 的 position
   * 这覆盖两种场景：
   *   1. 重启后 setTimeout 丢失 → 找回所有过期的 retry
   *   2. confirm_async 失败但 setTimeout 也未触发（edge case）
   *
   * 同时检查 sell_confirming 状态：如果最后一次提交超过 30s 还在 sell_confirming，
   * 主动调一次 confirmTx，没确认就触发重试。
   */
  /**
   * v3.4 主动轮询持仓 token 的 pool state，算出当前实时价格。
   * 修复 TIMEOUT 主导问题：微盘币 15s 内可能没有任何外部 swap → PriceTracker 永远不更新
   * → 永远不触发止盈止损 → 全部强平。
   *
   * 实现：用 Executor 的 onlineSdk 直接拉 pool state，从 reserves 算 mid price。
   * 频率：每 poolPollIntervalMs (默认 500ms)
   * 仅持仓期间轮询（持仓为空时不发 RPC）
   */
  async _pollPoolPrices() {
    if (this.positions.size === 0) return;
    if (this._polling) return; // 防止上一轮还没跑完
    this._polling = true;
    try {
      // 收集所有需要查的 (mint, poolAddress) 组合
      const queries = [];
      for (const pos of this.positions.values()) {
        if (pos.exiting) continue; // 正在卖的不需要再轮询
        const tokenInfo = this.tokenRegistry.getToken(pos.mint);
        if (!tokenInfo?.pool_address) continue;
        queries.push({ mint: pos.mint, poolAddress: tokenInfo.pool_address, decimals: tokenInfo.decimals ?? 6 });
      }
      if (queries.length === 0) return;

      // 并行拉，不阻塞
      await Promise.all(
        queries.map(async (q) => {
          try {
            const price = await this._fetchPoolMidPrice(q.poolAddress, q.decimals);
            if (price && price > 0) {
              this.priceTracker.update(q.mint, price, Date.now(), q.poolAddress);
              monitor.inc('PositionManager.poolPollOk', 1, 'PositionManager');
              // 直接检查退出，不等 priceTracker 事件 — 减少延迟
              const pids = this.byMint.get(q.mint);
              if (pids) {
                for (const pid of pids) {
                  this._checkExit(pid, price);
                }
              }
            }
          } catch (err) {
            monitor.inc('PositionManager.poolPollFail', 1, 'PositionManager');
          }
        }),
      );
    } finally {
      this._polling = false;
    }
  }

  /**
   * 从 pool 的 reserves 算 mid price = quoteReserve / baseReserve（按 decimals 调整）
   * 用 Executor 已加载的 onlineSdk
   */
  async _fetchPoolMidPrice(poolAddress, baseDecimals) {
    if (!this.executor.onlineSdk || !this.executor.keypair) return null;
    const { PublicKey } = require('@solana/web3.js');
    const poolKey = new PublicKey(poolAddress);
    const state = await this.executor.onlineSdk.swapSolanaState(poolKey, this.executor.keypair.publicKey);
    if (!state || !state.poolBaseAmount || !state.poolQuoteAmount) return null;

    // Number 精度对小价格够用（small floats），不用 BigInt 除
    const baseRaw = Number(state.poolBaseAmount.toString());
    const quoteRaw = Number(state.poolQuoteAmount.toString());
    if (baseRaw <= 0 || quoteRaw <= 0) return null;

    // mid_price = (quote / 1e9) / (base / 10^baseDecimals)
    //          = quote * 10^baseDecimals / (base * 1e9)
    const price = (quoteRaw / 1e9) / (baseRaw / Math.pow(10, baseDecimals));
    return price;
  }

  async _reconcileRetries() {
    if (this._reconciling) return; // 防止上一轮还没跑完，新轮就启动
    this._reconciling = true;
    try {
      await this._reconcileRetriesInner();
    } finally {
      this._reconciling = false;
    }
  }

  async _reconcileRetriesInner() {
    const now = Date.now();
    const due = this.tradeLogger.getDuePendingRetries(now);

    for (const row of due) {
      const pos = this.positions.get(row.position_id);
      if (!pos) continue; // 已被删除

      // 跳过 stuck 的（不再自动重试，等人工干预）
      if (row.status === 'stuck' || pos.status === 'stuck') continue;

      // sell_confirming：还在等链上确认；只有 last_retry_at 已经超过 30s 才主动重试
      if (row.status === 'sell_confirming') {
        const lastRetry = row.last_retry_at || 0;
        if (now - lastRetry < 30_000) continue;

        // 已经 30s+ 没动静，主动 confirmTx 一次
        const sig = row.pending_sell_signature || pos._lastSellSignature;
        if (sig) {
          const result = await this.executor.confirmTx(sig, { timeoutMs: 3000, pollIntervalMs: 500 });
          if (result.confirmed) {
            monitor.inc('PositionManager.reconcilerConfirmed', 1, 'PositionManager');

            // v3.17 修复 PnL bug：
            // 之前用 pos.entryPrice 作为 exitPrice 占位 → _finalizeSuccess 里 exitSol
            // 退化为 tokenAmount * entryPrice = entrySol → 净 PnL ≈ -feeSol（误显示亏损）。
            // 现在从链上 fetch 真实 SOL 收入，按真实成交价回写。
            let exitPrice = pos.entryPrice;
            let solOut = null;
            try {
              const swap = await this.executor.fetchTxSwapResult(sig, pos.mint);
              // SELL 的 realSolDelta 是正数（钱包 SOL 增加），需 > 0 才有效
              if (swap && swap.realSolDelta > 0 && pos.tokenAmount > 0) {
                solOut = swap.realSolDelta;
                exitPrice = solOut / pos.tokenAmount;
                // 同时累加 SELL tx 的 base fee（priority fee 已包含在 realSolDelta 里）
                if (swap.fee && !pos._reconcilerSellFeeAccounted) {
                  // realSolDelta 已经扣过 priority fee + base fee；这里不再叠加
                  // （避免双重扣减）
                  pos._reconcilerSellFeeAccounted = true;
                }
                console.log(
                  `[PositionManager] 🔄 reconciler found landed sell: ${pos.symbol || pos.mint.slice(0, 6)}, ` +
                    `solOut=${solOut.toFixed(4)} SOL, exitPrice=${exitPrice.toExponential(4)}`,
                );
              } else {
                console.warn(
                  `[PositionManager] 🔄 reconciler found landed sell: ${pos.symbol || pos.mint.slice(0, 6)}, ` +
                    `但 fetchTxSwapResult 拿不到 realSolDelta — fallback 用 entryPrice 占位（PnL 将不准）`,
                );
              }
            } catch (err) {
              monitor.recordError('PositionManager', err, {
                phase: 'reconciler_fetch_swap',
                mint: pos.mint,
                signature: sig,
              });
            }

            this._finalizeSuccess(pos, exitPrice, solOut, sig);
            continue;
          }
        }
        // 没确认，触发重试
        monitor.inc('PositionManager.reconcilerRetried', 1, 'PositionManager');
      }

      // sell_pending（明确等待重试）：直接触发
      const latestPrice = this.priceTracker.getPrice(pos.mint) || pos.entryPrice;
      console.log(
        `[PositionManager] 🔄 reconciler retrying ${pos.symbol || pos.mint.slice(0, 6)} ` +
          `(status=${row.status}, attempts=${pos.sellAttempts})`,
      );
      // 不 await，让多个 retry 并行（但同一 pos 不会并发，因为 status 字段 + lock）
      this._attemptSell(pos, latestPrice).catch((err) => {
        monitor.recordError('PositionManager', err, {
          phase: 'reconciler_retry',
          mint: pos.mint,
        });
      });
    }
  }
}

module.exports = PositionManager;
