'use strict';

const crypto = require('crypto');
const { config, validateConfig } = require('./config');
const TokenRegistry = require('./data/TokenRegistry');
const TradeLogger = require('./data/TradeLogger');
const TickStream = require('./core/TickStream');
const DumpDetector = require('./core/DumpDetector');
const PriceTracker = require('./core/PriceTracker');
const SignalEngine = require('./core/SignalEngine');
const Executor = require('./core/Executor');
const PositionManager = require('./core/PositionManager');
const DailyReport = require('./reports/DailyReport');
const Server = require('./server/server');
const PoolFinder = require('./utils/poolFinder');
const { getMonitor } = require('./monitor/HealthMonitor');
const AlertChecker = require('./monitor/AlertChecker');
const TokenWatchdog = require('./core/TokenWatchdog');
const CompetitorTracker = require('./core/CompetitorTracker');

const monitor = getMonitor();

async function main() {
  console.log('================================================');
  console.log('🎯 Dump Sniper V3.17.20 starting...');
  console.log(`Mode: ${config.DRY_RUN ? 'DRY_RUN' : '⚠️  LIVE TRADING ⚠️'}`);
  console.log(`Position: ${config.strategy.positionSizeSol} SOL`);
  console.log(`TP: +${config.strategy.takeProfitPct}% (immediate, no confirm)`);
  console.log(`Trailing: arm at +${config.strategy.trailingActivatePct}% / drawdown ${config.strategy.trailingDrawdownPct}% (priority: TP > trailing)`);
  console.log(`Trigger: sell>=${config.strategy.minSellSol} SOL, impact ${config.strategy.minPriceImpactPct}-${config.strategy.maxPriceImpactPct}%`);
  console.log(`Watchdog: FDV>=$${config.strategy.minFdVUsd}, LP>=${config.strategy.minLpSol} SOL (15s check)`);
  console.log(`Emergency stop: ${config.strategy.emergencyStopLossPct}%`);
  console.log(`Max hold: ${config.strategy.maxHoldMs > 0 ? config.strategy.maxHoldMs + 'ms' : 'disabled'}`);
  console.log(`Add-on: disabled (one position per mint)`);
  console.log(`Executor: Pump AMM SDK direct (no Jupiter)`);
  console.log('================================================');

  const errors = validateConfig();
  if (errors.length) {
    console.error('Config errors:');
    errors.forEach((e) => console.error('  - ' + e));
    if (errors.some((e) => e.includes('LaserStream') || e.includes('HELIUS_API_KEY'))) {
      console.error('Critical config missing. Exiting.');
      process.exit(1);
    }
  }

  // ============ 数据层 ============
  const tokenRegistry = new TokenRegistry();
  const tradeLogger = new TradeLogger(tokenRegistry.db);

  // ============ 核心引擎 ============
  const priceTracker = new PriceTracker();
  const dumpDetector = new DumpDetector(tokenRegistry);
  const executor = new Executor();

  // v3.5: PoolStateCache - 后台预热所有监控代币的 Pump pool state
  // BUY 路径不再阻塞 swapSolanaState（80-150ms RPC），从内存读 0ms
  // v3.15: 用 executor.cacheSdk（独立实例，走普通 RPC），不占用 stakedRpc 通道
  if (!config.DRY_RUN && executor.cacheSdk && executor.keypair) {
    const PoolStateCache = require('./core/PoolStateCache');
    const poolStateCache = new PoolStateCache({
      onlineSdk: executor.cacheSdk,  // v3.15: 用 cacheSdk 而不是 onlineSdk
      user: executor.keypair.publicKey,
      getMintList: () => {
        return tokenRegistry.listActive()
          .filter((t) => t.pool_address)
          .map((t) => ({ mint: t.mint, poolAddress: t.pool_address }));
      },
    });
    executor.setPoolStateCache(poolStateCache);
    dumpDetector.setPoolStateCache(poolStateCache);
    poolStateCache.start();
  }

  const positionManager = new PositionManager({
    tradeLogger,
    executor,
    priceTracker,
    tokenRegistry,
  });
  // v3.17.7: tickStream 必须先于 signalEngine 创建（signalEngine 需要它的 latestSlot getter）
  const tickStream = new TickStream();
  // v3.17.11: PositionManager 需要 tickStream.latestSlot 来判断 SLOT_EXIT
  positionManager.tickStream = tickStream;
  // v3.17.12: DumpDetector 查询 sig 的首次来源（SS vs LS）
  dumpDetector._tickStream = tickStream;
  // v3.17.17: SS pre-warm 需要 tokenRegistry 做 base_vault → mint 反查
  tickStream.setTokenRegistry(tokenRegistry);

  // v3.17.17 (revised v2): RsiCalculator
  //   RSI_FILTER 三种模式:
  //     off    — 默认,不建 RSI 实例(强烈推荐先跑这个)
  //     peak   — 兜底模式,只拒绝 5s RSI > 92 的「山顶假砸盘」
  //     slope  — 旧"反弹起点"模式 ⚠️ 跟 sniper 矛盾,不推荐
  const RsiCalculator = require('./core/RsiCalculator');
  const rsiMode = process.env.RSI_FILTER || 'off';
  const rsiCalculator = (rsiMode === 'peak' || rsiMode === 'slope')
    ? new RsiCalculator()
    : null;
  if (rsiCalculator) {
    console.log(`[main] RSI filter enabled, mode=${rsiMode}`);
    if (rsiMode === 'slope') {
      console.warn('[main] ⚠️  RSI_FILTER=slope conflicts with sniper strategy. Consider RSI_FILTER=peak or off.');
    }
    setInterval(() => rsiCalculator.cleanup(), 60_000);
  }

  const signalEngine = new SignalEngine({
    tradeLogger,
    positionManager,
    tickStream,
    dumpDetector,
    rsiCalculator,  // v3.17.17: 可为 null,SignalEngine 内部会跳过 RSI 过滤
  });

  // ============ 报告 ============
  const dailyReport = new DailyReport({ tradeLogger, tokenRegistry });
  dailyReport.start();

  // ============ Competitor Tracker（竞争对手钱包分析） ============
  //   追踪指定钱包在我们监控代币上的买卖，配对成 round-trip 统计盈亏/胜率/持仓时长。
  //   数据复用 DumpDetector 的 swapParsed 事件，零额外 RPC、不影响 BUY 延迟。
  //   地址可在 .env COMPETITOR_WALLETS（逗号分隔）配置；默认内置用户给的两个。
  const competitorWallets = (process.env.COMPETITOR_WALLETS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const defaultCompetitors = [
    'BSHdFzWq6BfXpTx49LcCuvF4FVZakEZTibkKgjBcJqLD',
    '3fZftz6m8d37X5pBhnF4rHhgrG5hW8rsCKgdhtuPBf6u',
  ];
  const competitorTracker = new CompetitorTracker({
    db: tokenRegistry.db,
    addresses: competitorWallets.length > 0 ? competitorWallets : defaultCompetitors,
    dumpDetector,                              // 零成本进场特征（触发砸单上下文）
    poolStateCache: executor.poolStateCache || null, // 买入瞬间池子 SOL 流动性
    fetchTokenInfo: async (mint) => {          // 代币侧特征（FDV/流动性/24h量），异步不阻塞
      try {
        const { fetchTokenFullInfo } = require('./utils/tokenMeta');
        const info = await fetchTokenFullInfo(mint);
        return { fdv: info.fdv, liquidity: info.liquidity, holders: info.holders ?? null, volume24h: info.volume24h };
      } catch (_) { return null; }
    },
    enrichEntry: (process.env.COMPETITOR_ENRICH ?? 'true').toLowerCase() === 'true',
    // 跟卖默认关闭（用户选择"只记录分析"）。看完数据后设 COMPETITOR_FOLLOW_SELL=true 即启用。
    followSell: (process.env.COMPETITOR_FOLLOW_SELL ?? 'false').toLowerCase() === 'true',
    followSellMinWinRate: parseFloat(process.env.COMPETITOR_FOLLOW_SELL_MIN_WINRATE || '60'),
    followSellMinClosed: parseInt(process.env.COMPETITOR_FOLLOW_SELL_MIN_CLOSED || '10', 10),
  });
  dumpDetector.on('swapParsed', (swap) => competitorTracker.handleSwap(swap));

  // 竞争对手卖出 → 可选跟卖（默认 followSell=false，仅记录分析）。
  //   优先级最高：他们一卖，我们若持有同币立即卖（早于 TP/trailing），但仅当 eligible=true
  //   （高胜率 + 足够样本的钱包）且 COMPETITOR_FOLLOW_SELL=true 时才执行。
  competitorTracker.on('competitorSell', (sig) => {
    if (!sig.eligible) return; // 关闭跟卖 或 该钱包未达胜率/样本门槛 → 只记录，不动作
    const pids = positionManager.byMint.get(sig.mint);
    if (!pids || pids.size === 0) return; // 我们没持有这个币
    console.log(
      `[main] 🔁 FOLLOW_SELL ${sig.symbol || sig.mint.slice(0, 6)}: competitor ${sig.wallet.slice(0, 6)}.. ` +
        `(winRate ${sig.walletWinRatePct.toFixed(0)}%, n=${sig.walletClosedCount}) sold → exiting our positions`,
    );
    for (const pid of pids) {
      const pos = positionManager.positions.get(pid);
      if (pos && !pos.exiting) {
        const px = positionManager.priceTracker.getPrice(sig.mint) || pos.entryPrice;
        positionManager._exit(pos, px, 'COMPETITOR_FOLLOW_SELL');
      }
    }
  });

  // ============ 服务器 ============
  const server = new Server({
    tokenRegistry,
    tradeLogger,
    positionManager,
    signalEngine,
    dailyReport,
    competitorTracker,
    onTokenListChanged: () => {
      const mints = tokenRegistry.listActive().map((t) => t.mint);
      tickStream.updateSubscription(mints);
    },
    onTokenAdded: async (token) => {
      // 新增代币 → 后台异步补 pool 信息
      if (config.autoFillPoolsOnStart) {
        fillPoolForToken(tokenRegistry, token.mint).catch((err) => {
          console.warn(`[onTokenAdded] fillPool failed for ${token.symbol || token.mint.slice(0,8)}: ${err.message}`);
        });
      }
    },
  });

  // ============ 启动恢复未平仓持仓 ============
  const restored = positionManager.restoreFromDb();
  if (restored.length > 0) {
    console.log(`[main] restored ${restored.length} open position(s) from db`);
    monitor.inc('main.restoredPositions', restored.length, 'main');
  }

  // ============ Token Watchdog（监控超时 + FDV/LP 自动移除） ============
  const tokenWatchdog = new TokenWatchdog({
    tokenRegistry,
    positionManager,
    poolStateCache: executor.poolStateCache || null,
    onTokenRemoved: () => {
      const mints = tokenRegistry.listActive().map((t) => t.mint);
      tickStream.updateSubscription(mints);
    },
  });
  tokenWatchdog.start();

  // Competitor stats periodic logging + cleanup (tracker created earlier, before Server)
  setInterval(() => competitorTracker.cleanupExpiredLots(), 10 * 60_000);
  setInterval(() => {
    const stats = competitorTracker.getAllStats();
    for (const s of stats) {
      if (s.buyCount === 0 && s.sellCount === 0) continue;
      console.log(
        `[CompetitorTracker] 📊 ${s.wallet.slice(0, 8)}..${s.label ? ` (${s.label})` : ''}: ` +
          `${s.closedCount} round-trips, win ${s.winRatePct.toFixed(0)}%, ` +
          `totalPnL=${s.totalPnlSol >= 0 ? '+' : ''}${s.totalPnlSol.toFixed(3)} SOL, ` +
          `avgPnL=${s.avgPnlPct.toFixed(1)}%, avgHold=${(s.avgHoldMs / 1000).toFixed(0)}s, ` +
          `openLots=${s.openLots}`,
      );
      // 进场阈值反推（对照我们自己的 MIN_SELL_SOL / MIN_PRICE_IMPACT_PCT）
      const e = competitorTracker.getEntryStats(s.wallet);
      if (e && e.n > 0) {
        const f = (x) => (x == null ? '?' : x.toFixed(1));
        console.log(
          `[CompetitorTracker] 🔬 entry(n=${e.n}): trigger sell ${f(e.triggerSellSol.min)}/${f(e.triggerSellSol.avg)}/${f(e.triggerSellSol.max)} SOL (min/avg/max), ` +
            `impact ${f(e.triggerImpactPct.min)}/${f(e.triggerImpactPct.avg)}/${f(e.triggerImpactPct.max)}%, ` +
            `poolLP avg ${f(e.poolLpSol.avg)} SOL, FDV avg $${e.fdvUsd.avg ? Math.round(e.fdvUsd.avg) : '?'}, ` +
            `holders avg ${e.avgHolders ? Math.round(e.avgHolders) : '?'}` +
            ` | our thresholds: MIN_SELL=${config.strategy.minSellSol} MIN_IMPACT=${config.strategy.minPriceImpactPct}%`,
        );
      }
    }
  }, 3600_000);

  // ============ 定期补缺 pool 信息（每 60 秒扫描一次） ============
  // 防止 onTokenAdded 时 PoolFinder 失败导致代币永远没有 pool
  setInterval(() => {
    const missing = tokenRegistry.listActive().filter(t => !t.pool_address);
    if (missing.length === 0) return;
    console.log(`[pool-refill] ${missing.length} token(s) missing pool info, filling...`);
    for (const t of missing) {
      fillPoolForToken(tokenRegistry, t.mint).then(() => {
        const fresh = tokenRegistry.getToken(t.mint);
        if (fresh?.pool_address) {
          console.log(`[pool-refill] ${t.symbol || t.mint.slice(0,8)} pool filled`);
        }
      }).catch(() => {});
    }
  }, 60_000);

  // ============ 健康监控 / 告警 ============
  const alertChecker = new AlertChecker({
    monitor,
    tickStream,
    executor,
    positionManager,
    tokenRegistry,
    config,
  });
  alertChecker.start();

  monitor.on('alert', (alert) => {
    console.error(`[ALERT] [${alert.severity.toUpperCase()}] ${alert.name}: ${alert.message}`);
    server.broadcast({ type: 'alert', alert });
  });
  monitor.on('alertCleared', (alert) => {
    console.log(`[ALERT] cleared: ${alert.name}`);
    server.broadcast({ type: 'alertCleared', alert });
  });

  // ============ 事件连线 ============

  tickStream.on('transaction', (tx) => dumpDetector.handleTransaction(tx));

  // ─────────────────────────────────────────────────────────────────
  // v3.17.17: SS Pre-warm 处理器
  // ─────────────────────────────────────────────────────────────────
  // ShredStream 比 LaserStream 快 50-200ms (实测 ssLeadCounters 已有数据)。
  // SS 解析出 sell instruction 后立即触发 pool state RPC refresh,
  // 等 LaserStream 推完整 tx 触发 BUY 时,Executor 读 cache 几乎一定 hit,
  // 省下 80-150ms 的 RPC 时间 → BUY 提早 1 个 slot 落链。
  //
  // 注意:
  //   - 不触发 buyOrder,只 refresh (SS 来的 tx 无 meta,不能可靠判断 sellSol/impact)
  //   - dedup 1s 内同 pool 不重复 refresh (1 个 pool 1s 内的多笔卖单变化很小)
  // ─────────────────────────────────────────────────────────────────
  const _prewarmDedup = new Map(); // poolAddress → lastRefreshTs
  const PREWARM_DEDUP_MS = parseInt(process.env.SS_PREWARM_DEDUP_MS || '1000', 10);

  tickStream.on('prewarmSignal', (signal) => {
    if (!executor.poolStateCache || !signal.poolAddress) return;
    const now = Date.now();
    const last = _prewarmDedup.get(signal.poolAddress) || 0;
    if (now - last < PREWARM_DEDUP_MS) return;
    _prewarmDedup.set(signal.poolAddress, now);

    // 异步 refresh,不阻塞 SS loop
    executor.poolStateCache.refreshOne(signal.poolAddress).then(() => {
      monitor.inc('main.prewarmHit', 1, 'main');
    }).catch(() => {
      // 静默失败 (cache miss/RPC 暂时不通,后续 5s 轮询也会刷)
      monitor.inc('main.prewarmFail', 1, 'main');
    });

    if (process.env.SS_PREWARM_DEBUG === 'true') {
      console.log(
        `[main] 🔥 SS pre-warm → refresh pool ${signal.poolAddress.slice(0, 6)}.. ` +
        `(${signal.symbol || signal.mint.slice(0, 6)}, min_quote=${signal.minQuoteOutSol.toFixed(2)} SOL)`,
      );
    }
  });

  // 定期清理 prewarmDedup (避免内存泄漏)
  setInterval(() => {
    const now = Date.now();
    for (const [k, ts] of _prewarmDedup) {
      if (now - ts > PREWARM_DEDUP_MS * 5) _prewarmDedup.delete(k);
    }
  }, 30_000);

  dumpDetector.on('priceTick', ({ mint, price, ts, poolAddress, side, solVolume, poolQuoteAfter }) => {
    priceTracker.update(mint, price, ts, poolAddress);
    // v3.17.17: 喂 RSI - 用 feedTrade 带上 volume,RSI 能做 volume-weighted aggregation
    if (rsiCalculator) {
      if (side && solVolume > 0) {
        rsiCalculator.feedTrade(mint, price, solVolume, side.toLowerCase(), ts, poolQuoteAfter);
      } else {
        rsiCalculator.feedTick(mint, price, ts);
      }
    }
  });

  // v3.17.17: 旧 sellAnalyzed → feedTrade 接线已经合并到 priceTick 路径(priceTick 包含所有 swap)
  // 不需要单独的 sellAnalyzed → RSI 监听

  // sellAnalyzed: 只记录"接近触发"的（半阈值），避免写入风暴
  dumpDetector.on('sellAnalyzed', (info) => {
    if (info.passSize && info.passImpact && info.passLiquidity) return; // 已 dumpSignal
    const halfSize = config.strategy.minSellSol * 0.5;
    const halfImpact = config.strategy.minPriceImpactPct * 0.5;
    if (info.sellSol < halfSize || info.priceImpactPct < halfImpact) return;
    // 构造可读的拒绝原因
    const reasons = [];
    if (!info.passSize) reasons.push(`size:${info.sellSol.toFixed(1)}<${config.strategy.minSellSol}`);
    if (!info.passImpact) {
      if (info.priceImpactPct < config.strategy.minPriceImpactPct) {
        reasons.push(`impact:${info.priceImpactPct.toFixed(1)}%<${config.strategy.minPriceImpactPct}%`);
      } else {
        reasons.push(`impact:${info.priceImpactPct.toFixed(1)}%>${config.strategy.maxPriceImpactPct}% (pool dead?)`);
      }
    }
    if (!info.passLiquidity) {
      reasons.push(`liq:${(info.poolQuoteAfter ?? 0).toFixed(0)} SOL<${config.strategy.minPoolQuoteSol}`);
    }
    tradeLogger.logSignal({
      ts: info.ts,
      mint: info.mint,
      symbol: info.symbol,
      kind: 'DUMP_DETECTED',
      sellSol: info.sellSol,
      priceImpactPct: info.priceImpactPct,
      seller: info.seller,
      sellerTx: info.signature,
      notes: `near-miss: ${reasons.join(', ')}`,
      accepted: false,
      rejectReason: reasons.join('; '),
    });
  });

  dumpDetector.on('dumpSignal', (signal) => {
    // v3.17.16: 移除 refreshOne 调用
    //   handleDumpSignal → buyOrder → executor.buy 都在同一 microtask 链完成,
    //   refreshOne 的 RPC(30-100ms)永远追不上当次 BUY,对当前信号无意义。
    //   PoolStateCache 后台滚动刷新(POOL_STATE_REFRESH_MS=5000)已经保证 cache 新鲜。
    //   如果希望砸盘瞬间池子状态更新,把 POOL_STATE_REFRESH_MS 调到 2000-3000。
    signalEngine.handleDumpSignal(signal);
  });

  // v3.17.15: RUG 信号 — 同 slot 5+ 笔卖出、合计 > 5 SOL → 持仓立即卖出
  dumpDetector.on('rugSignal', (rug) => {
    const mint = rug.mint;
    const pids = positionManager.byMint.get(mint);
    if (!pids || pids.size === 0) return; // 无持仓，忽略
    console.log(
      `[RUG] 🚨🚨🚨 RUG PULL on ${rug.symbol || mint.slice(0,6)}: ${rug.sellCount} sells, ${rug.sellSol.toFixed(1)} SOL, ${rug.sellers.length} sellers — forcing exit all positions`,
    );
    for (const pid of pids) {
      const pos = positionManager.positions.get(pid);
      if (pos && !pos.exiting) {
        // v3.17.20 fix: _exit 签名是 (pos, exitPrice, reason)，旧代码误传 (pid, reason)
        const px = positionManager.priceTracker.getPrice(mint) || pos.entryPrice;
        positionManager._exit(pos, px, 'RUG_PULL_EXIT');
      }
    }
  });

  // ============ buyOrder → BUY → register position ============
  signalEngine.on('buyOrder', async (order) => {
    const tokenInfo = tokenRegistry.getToken(order.mint);

    // 用同一个 positionId 贯穿 BUY trade / position 表
    const positionId = crypto.randomUUID();

    // 标记此 mint 正在 buy 中，让后续并发 dumpSignal 看到这个槽位被占
    signalEngine.markBuyInflight(order.mint);

    // v3.17.11: BUY 前记录当前链上 slot，用于 SLOT_EXIT 策略
    executor.setLatestSlot(tickStream.latestSlot || 0);

    let buyResult;
    try {
      buyResult = await executor.buy({
        mint: order.mint,
        symbol: order.symbol,
        sizeSol: order.sizeSol,
        priceAfter: order.priceAfter, // 用于 DRY_RUN 模拟
        baseDecimals: order.baseDecimals ?? tokenInfo?.decimals ?? 6,
        poolAddress: tokenInfo?.pool_address, // Pump SDK 需要 pool address
      });
    } finally {
      signalEngine.markBuyDone(order.mint);
    }

    // v3.17.16: 端到端延迟监控 — 这是「能否紧跟着砸单买入」的核心指标
    //   signalToBuyMs: 从砸盘 tx 时间戳到 BUY 提交的总耗时
    //   inEngineMs: 砸盘 tx 进入 SignalEngine 到 emit buyOrder
    //   buyLatencyMs: executor.buy 内部耗时(读 cache + 构造 + 发送)
    //   理想: signalToBuyMs ≤ 400ms (1 slot), buyLatencyMs ≤ 150ms
    if (order._signalReceivedAt && buyResult.success) {
      const signalToBuyMs = Date.now() - order._signalReceivedAt;
      const fromDumpTsMs = order.ts ? Date.now() - order.ts : null;
      console.log(
        `[main] ⏱  ${order.symbol || order.mint.slice(0, 6)} latency: ` +
        `signal→BUY=${signalToBuyMs}ms` +
        (fromDumpTsMs !== null ? ` dumpTs→BUY=${fromDumpTsMs}ms` : '') +
        ` (buy.latency=${buyResult.latencyMs}ms, state=${buyResult.stateLatencyMs}ms, send=${buyResult.sendLatencyMs}ms)`,
      );
    }

    // 记录 BUY trade（用同一 positionId）
    if (!order.mint) {
      console.error(`[main] BUG: buyOrder with null mint! order=`, JSON.stringify(order).slice(0, 200));
      return;
    }
    tradeLogger.logTrade({
      positionId,
      ts: Date.now(),
      mint: order.mint,
      symbol: order.symbol,
      side: 'BUY',
      solAmount: buyResult.solIn ?? order.sizeSol,
      tokenAmount: buyResult.tokenAmount,
      price: buyResult.price,
      signature: buyResult.signature,
      success: buyResult.success,
      dryRun: config.DRY_RUN,
      reason: order.reason,
      latencyMs: buyResult.latencyMs,
      error: buyResult.error,
    });

    if (!buyResult.success) {
      console.error(
        `[main] BUY failed for ${order.symbol || order.mint.slice(0, 6)}: ${buyResult.error}`,
      );
      return;
    }

    // 用真实成交价初始化 entry_price（关键修复 v1 bug：之前用 trigger 价）
    positionManager.registerOpen({
      positionId,
      mint: order.mint,
      symbol: order.symbol,
      entrySol: buyResult.solIn ?? order.sizeSol,
      entryPrice: buyResult.price,         // 真实成交价
      tokenAmount: buyResult.tokenAmount,  // 真实买到的数量
      dryRun: config.DRY_RUN,
      signature: buyResult.signature,
      buyFeeLamports: buyResult.priorityFeeLamports || 0,  // v3.4: 用于真实 PnL
      buySlot: buyResult.buySlot || 0,  // v3.17.11: BUY 时的链上 slot
      dumpSlot: order.slot || 0,        // v3.17.19: 砸单的 slot,用于算 BUY 落链领先几个 slot
    });

    // 立即同步 PriceTracker，用真实成交价做 entry baseline
    // （避免下一笔 LaserStream tx 推一个旧价格触发假 TP）
    priceTracker.forceSet(order.mint, buyResult.price);

    if (buyResult.signature) signalEngine.registerOurSignature(buyResult.signature);
  });

  positionManager.on('opened', (pos) =>
    server.broadcast({ type: 'positionOpened', position: pos }),
  );
  positionManager.on('closed', (pos) => {
    // v3.17.15: 卖出后设置冷却，防止同一根K线买卖
    signalEngine.lastTriggerTs.set(pos.mint, Date.now());
    server.broadcast({ type: 'positionClosed', position: pos });
  });

  // ============ 启动服务器 ============
  server.start();

  // ============ 启动前补充 pool 信息（异步后台） ============
  if (config.autoFillPoolsOnStart) {
    backgroundFillPools(tokenRegistry).catch((err) =>
      console.error(`[main] backgroundFillPools error: ${err.message}`),
    );
  }

  // ============ 启动数据流 ============
  const initialMints = tokenRegistry.listActive().map((t) => t.mint);
  console.log(`[main] starting LaserStream with ${initialMints.length} initial tokens`);
  await tickStream.start(initialMints);

  // ============ 优雅退出 ============
  const shutdown = async (signal) => {
    console.log(`\n[main] ${signal} received, shutting down gracefully...`);
    try {
      await tickStream.stop();
      positionManager.stop();
      tokenWatchdog.stop();
      alertChecker.stop();
      monitor.stop();
      executor.stop && executor.stop();
      await new Promise((r) => setTimeout(r, 200));
    } catch (err) {
      console.error(`[main] shutdown error: ${err.message}`);
    }
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  process.on('uncaughtException', (err) => {
    monitor.recordError('main', err, { phase: 'uncaughtException' });
    monitor.inc('main.uncaughtExceptions', 1, 'main');
    console.error('[main] uncaughtException:', err);
  });
  process.on('unhandledRejection', (reason) => {
    monitor.recordError('main', reason instanceof Error ? reason : new Error(String(reason)), {
      phase: 'unhandledRejection',
    });
    monitor.inc('main.unhandledRejections', 1, 'main');
    console.error('[main] unhandledRejection:', reason);
  });

  console.log('[main] startup complete');
}

/**
 * 后台扫描所有缺失 pool 信息的代币，逐个补上。
 * 节流：每个 250ms。
 */
async function backgroundFillPools(tokenRegistry) {
  const targets = tokenRegistry
    .listAll()
    .filter((t) => t.is_active && (!t.pool_address || !t.pool_base_vault || !t.pool_quote_vault));

  if (targets.length === 0) return;
  console.log(`[main] auto-fill pool for ${targets.length} tokens (background)`);

  const finder = new PoolFinder({});
  let ok = 0;
  let fail = 0;

  for (const t of targets) {
    try {
      const result = await finder.findPoolForMint(t.mint);
      if (result) {
        tokenRegistry.setPoolInfo(t.mint, result);
        ok += 1;
      } else {
        fail += 1;
      }
    } catch (err) {
      fail += 1;
      console.warn(`[fill-pools] ${t.symbol || t.mint.slice(0, 6)}: ${err.message}`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  console.log(`[main] auto-fill pool done: ${ok} OK, ${fail} failed`);
}

async function fillPoolForToken(tokenRegistry, mint) {
  try {
    const finder = new PoolFinder({});
    const result = await finder.findPoolForMint(mint);
    if (result) {
      tokenRegistry.setPoolInfo(mint, result);
      console.log(
        `[fill-pools] ${mint.slice(0, 6)}: pool=${result.poolAddress.slice(0, 6)}..`,
      );
    }
  } catch (err) {
    console.warn(`[fill-pools] ${mint.slice(0, 6)}: ${err.message}`);
  }
}

main().catch((err) => {
  console.error('[main] fatal error:', err);
  process.exit(1);
});
