'use strict';

/**
 * TokenWatchdog (v3.17.13)
 * =========================
 * 定时巡检任务：
 *   1) 监控超时：代币被收录后超过 MAX_WATCH_DURATION_MS，自动移除（有仓先卖再移除）
 *   2) FDV 下限：监控期间 FDV < MIN_FDV_USD，自动移除（数据来自 Birdeye，USD 计价）
 *   3) LP 下限：监控期间池子 SOL 余额 < MIN_LP_SOL，自动移除（数据来自链上 PoolStateCache，SOL 计价）
 *
 * ⚠️ 单位注意：
 *    - FDV 来自 Birdeye，USD 计价
 *    - LP 来自链上池子 quote vault 余额，SOL 计价（比 Birdeye 的 liquidity 字段更准确）
 *    - Pump 新币在 Birdeye 的 liquidity 数据经常为 0 或极低，不可靠
 */

const { config } = require('../config');
const { getMonitor } = require('../monitor/HealthMonitor');
const { fetchTokenFullInfo } = require('../utils/tokenMeta');

const monitor = getMonitor();
monitor.registerModule('TokenWatchdog', { staleMs: 600_000, label: 'Token Watchdog' });

class TokenWatchdog {
  /**
   * @param {object} opts
   * @param {import('../data/TokenRegistry')} opts.tokenRegistry
   * @param {import('./PositionManager')} opts.positionManager
   * @param {import('./PoolStateCache')} [opts.poolStateCache] - 用于读取链上池子 SOL 余额
   * @param {function} opts.onTokenRemoved - 代币被移除后的回调
   */
  constructor({ tokenRegistry, positionManager, poolStateCache, onTokenRemoved }) {
    this.tokenRegistry = tokenRegistry;
    this.positionManager = positionManager;
    this.poolStateCache = poolStateCache;
    this.onTokenRemoved = onTokenRemoved;

    // v3.17.20: 默认值改从 config.strategy 读（config 已设默认 FDV=$20000, LP=5000 SOL,
    //   maxWatch=0）。这样不在 .env 显式设置时也能默认开启 FDV/LP 巡检。
    //   显式 env 变量仍可覆盖（env 优先）。
    this.maxWatchDurationMs = process.env.MAX_WATCH_DURATION_MS != null
      ? parseInt(process.env.MAX_WATCH_DURATION_MS, 10)
      : config.strategy.maxWatchDurationMs;
    this.minFdVUsd = process.env.MIN_FDV_USD != null
      ? parseFloat(process.env.MIN_FDV_USD)
      : config.strategy.minFdVUsd;
    this.minLpSol = process.env.MIN_LP_SOL != null
      ? parseFloat(process.env.MIN_LP_SOL)
      : config.strategy.minLpSol;

    this._pendingExitMints = new Set();
    this._checkInterval = null;

    // v3.17.13: Birdeye 熔断 — 连续失败后跳过调用，避免 _check 卡死
    this._birdeyeConsecutiveFails = 0;
    this._birdeyeCircuitOpen = false;
    this._birdeyeCircuitOpenUntil = 0;

    const features = [];
    if (this.maxWatchDurationMs > 0) features.push(`maxWatch=${this.maxWatchDurationMs / 60000}min`);
    if (this.minFdVUsd > 0) features.push(`minFDV=$${this.minFdVUsd}`);
    if (this.minLpSol > 0) features.push(`minLP=${this.minLpSol} SOL`);
    if (features.length > 0) {
      console.log(`[TokenWatchdog] enabled: ${features.join(', ')}`);
    }
  }

  start() {
    if (this.maxWatchDurationMs <= 0 && this.minFdVUsd <= 0 && this.minLpSol <= 0) return;

    this._checkInterval = setInterval(() => {
      this._check().catch((err) => {
        monitor.recordError('TokenWatchdog', err, { phase: 'check' });
        console.error(`[TokenWatchdog] check error: ${err.message}`);
      });
    }, 15_000);

    // 首次检查延迟 10 秒
    setTimeout(() => {
      this._check().catch((err) => {
        console.error(`[TokenWatchdog] initial check error: ${err.message}`);
      });
    }, 10_000);
  }

  stop() {
    if (this._checkInterval) {
      clearInterval(this._checkInterval);
      this._checkInterval = null;
    }
  }

  /**
   * 从 PoolStateCache 读取池子实际 SOL 余额
   */
  _getPoolQuoteSol(token) {
    if (!this.poolStateCache || !token.pool_address) return null;
    const cached = this.poolStateCache.get(token.pool_address);
    if (!cached || !cached.state) return null;
    const state = cached.state;
    // Pump AMM SDK swapSolanaState 返回 poolQuoteAmount (lamports BN)
    const lamports = state.poolQuoteAmount;
    if (lamports == null) return null;
    // BN or number
    const val = typeof lamports === 'object' && lamports.toNumber ? lamports.toNumber() : Number(lamports);
    return val / 1e9; // lamports → SOL
  }

  async _check() {
    monitor.beat('TokenWatchdog', 'check');
    const now = Date.now();
    const activeTokens = this.tokenRegistry.listActive();
    let removed = 0;
    let fdvRefreshed = 0;

    for (const token of activeTokens) {
      const reasons = [];

      // 1) 监控超时
      if (this.maxWatchDurationMs > 0 && token.added_at) {
        const watchAge = now - token.added_at;
        if (watchAge >= this.maxWatchDurationMs) {
          reasons.push(`watch_timeout(${Math.round(watchAge / 60000)}min >= ${this.maxWatchDurationMs / 60000}min)`);
        }
      }

      // 2) LP 下限（链上 PoolStateCache，秒级，不依赖 Birdeye）
      //    优先用链上数据，比 Birdeye 快得多且更准确
      const poolSol = this._getPoolQuoteSol(token);
      let latestLp = token.liquidity;
      if (poolSol != null) latestLp = poolSol;

      if (this.minLpSol > 0) {
        if (poolSol != null && poolSol < this.minLpSol) {
          reasons.push(`lp_too_low(${poolSol.toFixed(2)} SOL < ${this.minLpSol} SOL)`);
        }
      }

      // 3) FDV 下限（Birdeye，USD）— 只对有仓位的代币查 FDV，减少 API 调用
      let fdv = token.fdv;
      let birdeyeFailed = false;
      const hasPosition = this.positionManager.hasOpenPosition(token.mint);
      const needFdVCheck = this.minFdVUsd > 0 && (
        // 有仓位：每次都查 FDV
        hasPosition ||
        // 无仓位：FDV 未知或上次查询超过 60 秒才刷新
        (fdv == null || fdv === 0 || (now - (token.updated_at || 0)) > 60_000)
      );

      const birdeyeAvailable = !this._birdeyeCircuitOpen || Date.now() >= this._birdeyeCircuitOpenUntil;

      if (needFdVCheck && birdeyeAvailable) {
        try {
          const freshInfo = await fetchTokenFullInfo(token.mint);
          if (freshInfo._birdeyeError) {
            const bErr = freshInfo._birdeyeError;
            const status = bErr.response?.status;
            if (status === 404) {
              birdeyeFailed = true;
              fdv = 0;
              console.warn(
                `[TokenWatchdog] Birdeye 404 for ${token.symbol || token.mint.slice(0,8)} — token not found, treating as FDV=0`,
              );
            } else if (status === 502 || status === 503) {
              this._birdeyeConsecutiveFails++;
              if (this._birdeyeConsecutiveFails >= 3) {
                this._birdeyeCircuitOpen = true;
                this._birdeyeCircuitOpenUntil = Date.now() + 60_000; // 熔断 1 分钟
                console.warn(
                  `[TokenWatchdog] Birdeye circuit breaker OPEN — ${this._birdeyeConsecutiveFails} consecutive failures, skipping for 1min`,
                );
              }
            }
          } else {
            this._birdeyeConsecutiveFails = 0;
            this._birdeyeCircuitOpen = false;
            if (freshInfo.fdv != null) fdv = freshInfo.fdv;
            if (freshInfo.liquidity != null && freshInfo.liquidity > 0) latestLp = freshInfo.liquidity;
            // 更新缓存
            this.tokenRegistry.stmts.update.run(
              freshInfo.symbol || token.symbol,
              freshInfo.name || token.name,
              freshInfo.decimals ?? token.decimals,
              fdv,
              freshInfo.marketCap ?? token.market_cap,
              latestLp,
              freshInfo.price ?? token.price,
              Date.now(),
              JSON.stringify(freshInfo),
              token.mint,
            );
            const refreshed = this.tokenRegistry.stmts.get.get(token.mint);
            if (refreshed) this.tokenRegistry.cache.set(token.mint, refreshed);
            fdvRefreshed++;
          }
        } catch (err) {
          this._birdeyeConsecutiveFails++;
          if (this._birdeyeConsecutiveFails >= 3 && !this._birdeyeCircuitOpen) {
            this._birdeyeCircuitOpen = true;
            this._birdeyeCircuitOpenUntil = Date.now() + 60_000;
          }
        }
        await new Promise((r) => setTimeout(r, 100)); // 节流 100ms
      }

      // FDV 下限检查
      if (this.minFdVUsd > 0 && birdeyeFailed && fdv === 0) {
        reasons.push(`fdv_too_low($0 < $${this.minFdVUsd}), birdeye_404`);
      } else if (this.minFdVUsd > 0 && fdv != null && fdv > 0 && fdv < this.minFdVUsd) {
        reasons.push(`fdv_too_low($${Math.round(fdv)} < $${this.minFdVUsd})`);
      }

      if (reasons.length === 0) continue;

      const symbol = token.symbol || token.mint.slice(0, 8);
      const reasonStr = reasons.join(', ');

      // 有持仓先触发卖出
      const hasOpenPos = this.positionManager.hasOpenPosition(token.mint);
      if (hasOpenPos && !this._pendingExitMints.has(token.mint)) {
        // v3.17.16: WATCHDOG_EXIT 加保护逻辑
        //   过去 25 笔 WATCHDOG_EXIT 总亏 -4.16 SOL,每笔 -27%~-97%。
        //   根因:Birdeye 数据延迟 30-60s, _check 间隔 15s, 等触发时早跌透。
        //   两条保护：
        //     1) Age grace:刚买入 < WATCHDOG_GRACE_MS(默认 60s)不动手,让 EMERGENCY_STOP 先生效。
        //        emergency_stop 在 -15% 时立即出场,通常比 watchdog 卖在更好的价。
        //     2) 已跌透不卖:当前 PnL < WATCHDOG_MAX_LOSS_PCT(默认 -50%)时,放弃 watchdog 卖,
        //        因为这种情况要么继续跌为 0,要么有强反弹。watchdog 卖在 -50% 是接刀。
        //        让仓位走 EMERGENCY_STOP 或 MAX_HOLD,或者真正的 RUG 信号触发(rugFired 那条)。
        const watchdogGraceMs = parseInt(process.env.WATCHDOG_GRACE_MS || '60000', 10);
        const watchdogMaxLossPct = parseFloat(process.env.WATCHDOG_MAX_LOSS_PCT || '-50');
        const lastPrice = this.positionManager.priceTracker.getPrice(token.mint);
        const pids = this.positionManager.byMint.get(token.mint);

        let triggered = 0;
        if (pids) {
          for (const pid of pids) {
            const position = this.positionManager.positions.get(pid);
            if (!position || position.exiting) continue;
            const posAge = Date.now() - (position.openedAt || 0);
            const curPnlPct = lastPrice && position.entryPrice > 0
              ? ((lastPrice - position.entryPrice) / position.entryPrice) * 100
              : 0;
            if (posAge < watchdogGraceMs) {
              console.log(
                `[TokenWatchdog] ⏸  ${symbol} ${reasonStr} — skip exit (age ${(posAge/1000).toFixed(0)}s < grace ${watchdogGraceMs/1000}s; let EMERGENCY_STOP handle)`,
              );
              continue;
            }
            if (lastPrice && curPnlPct < watchdogMaxLossPct) {
              console.log(
                `[TokenWatchdog] ⏸  ${symbol} ${reasonStr} — skip exit (already at ${curPnlPct.toFixed(1)}%, below ${watchdogMaxLossPct}%; refusing to knife-catch)`,
              );
              monitor.inc('TokenWatchdog.exitSkippedDeepLoss', 1, 'TokenWatchdog');
              continue;
            }
            console.warn(`[TokenWatchdog] 🚨 SELL+REMOVE ${symbol}: ${reasonStr} (pnl=${curPnlPct.toFixed(1)}%, age=${(posAge/1000).toFixed(0)}s)`);
            this.positionManager._exit(position, lastPrice || position.entryPrice, 'WATCHDOG_EXIT');
            triggered++;
          }
        }
        if (triggered > 0) {
          this._pendingExitMints.add(token.mint);
        }
        // 如果所有持仓都被 skip 了,不要 removeToken — 留着让 emergency_stop / 反弹路径处理
        if (triggered === 0 && pids && pids.size > 0) {
          continue;
        }
      }

      console.log(`[TokenWatchdog] 🗑️ REMOVE ${symbol}: ${reasonStr}${hasOpenPos ? ' (position exit triggered)' : ''}`);
      this.tokenRegistry.removeToken(token.mint);
      this._pendingExitMints.delete(token.mint);
      removed++;

      if (this.onTokenRemoved) this.onTokenRemoved();
      monitor.inc('TokenWatchdog.tokensRemoved', 1, 'TokenWatchdog');
    }

    if (removed > 0 || fdvRefreshed > 0) {
      console.log(`[TokenWatchdog] check done: removed=${removed}, fdvRefreshed=${fdvRefreshed}`);
    }
  }
}

module.exports = TokenWatchdog;
