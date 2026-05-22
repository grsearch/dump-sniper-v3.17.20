# UPGRADE v3.17.16 — FAST-PATH 紧急修复

> 生成时间: 2026-05-19
> 上一版: v3.17.15 (handoff)
> 紧急程度: 🔴 高 — v3.17.15 引入回归导致「不紧跟着大砸单买入」

---

## 修复目标

用户实战观察到两个核心问题:
1. **「突然改坏了，也不紧跟着大砸单买入了」** — 跟图3 GMGN 截图对照,目标是砸单后 1 slot 内买入,但 v3.17.15 后做不到
2. **WATCHDOG_EXIT 在 5/18 一天吃掉 -4.16 SOL**,几乎抵消所有 TRAILING_STOP + TAKE_PROFIT 的利润

---

## 🔴 P0-1: 删除 DumpDetector 的 500ms 强制延迟（核心回归）

**文件**: `src/core/DumpDetector.js`

**问题**: v3.17.15 的 `_scheduleSingleSignalCheck` 给每一笔合格的砸单都加了 500ms `setTimeout`,意图是"等等看是否有协调出货"。但 500ms = 1.25 slot,直接让所有 BUY 晚 1-2 个 slot,完全毁掉了同 slot 抢入的可能性。

附带的 bug:
- `_scheduleSingleSignalCheck` 签名是 7 个参数,调用方只传 4 个,日志里 `regionLabel` `sigMapSize` `debugInfo` 永远是 `undefined`
- 同一笔 passAll 砸单可能同时被 single 和 AGGREGATED 路径 emit 两次(setTimeout 不会被取消)

**修复**:
```js
if (passAll) {
  // 新: 立即 emit dumpSignal,零延迟
  monitor.inc('DumpDetector.dumpSignals', 1, 'DumpDetector');
  this._emitSingleDumpSignal(parsed, sellSol, priceImpactPct, poolQuoteAfter);
  // 标记 bucket fired=true,避免后续 AGGREGATED 路径二次发射
  this._accumulateSlotSell(parsed, /* alreadyFired */ true);
}
```

`_scheduleSingleSignalCheck` 整个函数被 `_emitSingleDumpSignal` 替换(同步立即发,不再等待)。

协调出货检测改为完全依赖:
- SignalEngine.handleDumpSignal 第 158-168 行的"3+ sellers in same slot"(由 AGGREGATED signal `_sellers` 字段触发)
- SignalEngine 的 `sellerTxDedupMs` / `sellerMintDedupMs` 同 mint 反复触发拦截
- RUG signal(同 slot 5+ 卖出 ≥ 5 SOL → 强制平仓)

**RUG 检测独立**: `_checkRug()` 拆出来成独立方法,即使 `bucket.fired=true` (single 已 fire) 也仍然能检查 RUG。新增 `bucket.rugFired` 防止 rug signal 重复发。

---

## 🔴 P0-2: EMERGENCY_STOP grace 从 5 分钟降到 30 秒

**文件**: `src/core/PositionManager.js`

**问题**: `_checkExit` 里 emergency_stop 有 `EMERGENCY_STOP_GRACE_MS=300000` 的 5 分钟 grace,买入后 5 分钟内即使跌到 -50% 都不触发紧急止损。

这个 grace 的初衷是过滤"刚买入时滑点+自买入推高造成的假亏损 PnL",但:
- stabilization 期(默认 5s)已经用"相对峰值回撤"模式做了同样的保护
- stabilization 结束后 entryPrice 已经是真实成交价,pnlPct 完全可靠
- 5 分钟 grace 跟"反弹就卖"的策略矛盾——反弹窗口通常就 5-30 秒
- 实战 5/18 多个 WATCHDOG_EXIT 仓位在持仓 60-120s 时已经 -40%,emergency 因为 grace 没生效,然后 WATCHDOG 在 -50% 接刀卖

**修复**:
```js
// 主 emergency_stop
const emergencyGraceMs = parseInt(process.env.EMERGENCY_STOP_GRACE_MS || '30000', 10); // 旧 300000

// stabilization 期内的 emergency: 完全去掉 grace(stabilization 本身就是保护)
if (emergencyEnabled && stabEmergencyDD > 0 && drawdownFromMax >= stabEmergencyDD) {
  // 不再检查 posAge >= grace
}
```

想恢复旧的"硬扛 5 分钟"行为:在 .env 设 `EMERGENCY_STOP_GRACE_MS=300000`。

---

## 🟠 P1-1: TokenWatchdog 加 grace + 接刀保护

**文件**: `src/core/TokenWatchdog.js`

**问题**: 5/18 25 笔 WATCHDOG_EXIT 全亏(平均 -45%,最坏 -97%),根因:
- Birdeye 数据延迟 30-60s, _check 间隔 15s,等检测到 LP 跌穿阈值时实际链上早跌透
- WATCHDOG 直接调 `_exit`,绕过 stabilization、emergency grace
- 比 EMERGENCY_STOP(有 5 分钟 grace,实际不会触发) 反应更快,反而抢着在底部接刀

**修复**: 加两条保护逻辑:

```js
const watchdogGraceMs = parseInt(process.env.WATCHDOG_GRACE_MS || '60000', 10);
const watchdogMaxLossPct = parseFloat(process.env.WATCHDOG_MAX_LOSS_PCT || '-50');

for (const pid of pids) {
  // 1) Age grace: 刚买入 < 60s 不动手,让 EMERGENCY_STOP 优先
  if (posAge < watchdogGraceMs) {
    console.log(`⏸  skip exit (age too young; let EMERGENCY_STOP handle)`);
    continue;
  }
  // 2) 已跌透不卖: 当前 PnL < -50% 时放弃 WATCHDOG 卖
  //    这种情况要么继续跌为 0,要么有强反弹。卖在 -50% 是接刀。
  if (curPnlPct < watchdogMaxLossPct) {
    console.log(`⏸  skip exit (already at ${curPnlPct}%, refusing to knife-catch)`);
    continue;
  }
  // 通过保护 → 真正 watchdog 卖出
  this.positionManager._exit(position, lastPrice, 'WATCHDOG_EXIT');
}
```

如果所有持仓都被 skip,**不调用 `removeToken`**,留着让 emergency_stop / 反弹路径处理。

---

## 🟠 P1-2: 删除 index.js 中无效的 refreshOne

**文件**: `src/index.js`

**问题**:
```js
dumpDetector.on('dumpSignal', (signal) => {
  if (executor.poolStateCache && signal.poolAddress) {
    executor.poolStateCache.refreshOne(signal.poolAddress).catch(() => {});
  }
  signalEngine.handleDumpSignal(signal);  // 同步链路
});
```

`handleDumpSignal` → `buyOrder` → `executor.buy` 都在同一 microtask 链完成(几 ms),`refreshOne` 的 RPC(30-100ms)永远追不上,对当前 BUY 完全无意义。

**修复**: 直接删掉,让 PoolStateCache 后台轮询(POOL_STATE_REFRESH_MS=5000)负责新鲜度。如果想更激进可以把 `POOL_STATE_REFRESH_MS` 降到 2000-3000。

---

## 🟢 P2-1: maxSignalSlotGap 默认从 20 降到 10

**文件**: `src/config.js`

之前 500ms 延迟存在时,20 slot(~8s)余量合理。现在删了延迟后整条链路应该 ≤ 1s = 2.5 slot,10 slot 给 race condition 留余量。

超过 10 slot 的信号确实是 LaserStream 慢 region 重推,买进去往往已经错过反弹。

---

## 🟢 P2-2: 端到端延迟监控

**文件**: `src/core/SignalEngine.js`, `src/index.js`

**新增**: `handleDumpSignal` 记录 `_signalReceivedAt` 时间戳,emit `buyOrder` 时带上,`index.js` 在 BUY 完成后打印:

```
[main] ⏱  XXX latency: signal→BUY=187ms dumpTs→BUY=412ms (buy.latency=82ms, state=12ms, send=58ms)
```

这是判断「能否同 slot 抢入」的核心指标。理想:
- `signal→BUY` ≤ 100ms
- `dumpTs→BUY` ≤ 400ms (1 slot)
- `buy.latency` ≤ 150ms

如果 `signal→BUY` 远大于 100ms 说明 SignalEngine/Executor 有阻塞;
如果 `dumpTs→BUY` 远大于 400ms 说明 LaserStream 推送慢(换 region 或加 region race)。

---

## 📋 必须设置的环境变量

升级到 v3.17.16 后**强制检查**这些参数:

| 变量 | v3.17.15 默认 | v3.17.16 默认 | 建议 |
|---|---|---|---|
| `EMERGENCY_STOP_GRACE_MS` | 300000 (5分钟) | **30000 (30秒)** | 保持新默认 |
| `WATCHDOG_GRACE_MS` | (不存在,直接 0) | **60000 (60秒)** | 保持新默认 |
| `WATCHDOG_MAX_LOSS_PCT` | (不存在,直接卖) | **-50%** | 保持新默认 |
| `MAX_SIGNAL_SLOT_GAP` | 20 | **10** | 保持新默认 |
| `COORDINATED_DUMP_CHECK_MS` | 500 | **(已废弃)** | 可以从 .env 删掉 |
| `DUMP_SIGNAL_DEBUG` | (不存在) | **false** | 上线前先开 `true` 验证 |
| `POOL_STATE_REFRESH_MS` | 5000 | 5000 | **建议降到 2000-3000** |

---

## ✅ 升级后验证步骤

1. **DRY_RUN 跑 30 分钟**,在日志中找:
   ```
   [main] ⏱  ... latency: signal→BUY=XXXms dumpTs→BUY=YYYms
   ```
   - 90% 的 `signal→BUY` 应该 ≤ 50ms (内部完全无延迟)
   - 90% 的 `dumpTs→BUY` 应该 ≤ 800ms (取决于 LaserStream 推送+构造+发送)

2. **检查日志中不再有**:
   ```
   [DumpDetector] ⏳ held for coordination: ...  (旧版 500ms 等待的标志)
   source=undefined slot=...                       (旧版 undefined 参数 bug)
   ```

3. **切到 LIVE 跑 24h 后**,运行:
   ```
   npm run analyze
   ```
   - WATCHDOG_EXIT 笔数应该从 25 笔/天显著下降(预期 ≤ 5 笔/天)
   - EMERGENCY_STOP 笔数会上升(从 6 笔/天到可能 15-25 笔/天),但每笔损失会小很多(从 -15% 到 -18% 区间,而不是 -50%)
   - TRAILING_STOP 笔数应该保持或略增(单笔 BUY 更早进入,反弹窗口更长)

---

## ⚠️ 已知未解决的事项

1. **「同 slot 必中」物理上做不到**: Helius LaserStream + Sender 这条链路最优 200-400ms,即「砸单 +1 slot」是物理极限。要做到「同 slot」需要:
   - 自建 staked validator + mempool 监听
   - 或 Jito ShredStream (代码里已经依赖 `shredstream@^2.0.0`,但 CHANGES.md 说"需长期观察",还没稳定)
   - 或 AllenHark Slipstream(handoff 说 API key 报 "API key not found",需先充值激活)

2. **RSI 过滤已经从代码里消失**: 5/18 报告里大量 `RSI=47.0 > 30 (not oversold)` 拒绝原因,但当前代码无 RSI 实现。这可能就是用户说的「突然改坏了」的另一面 — 之前的 RSI 在挡住一些假反弹。**如果要恢复,请告知,我可以重新实现 14-period RSI 在 SignalEngine 里做超买/超卖过滤**。

3. **PoolStateCache 后台轮询带宽**: 70 token × 5s refresh ≈ 14 RPS,Helius Business 50 RPS 还有空间。如果想把 BUY 时几乎肯定 cache hit,降到 2000ms (35 RPS) 是安全的。
