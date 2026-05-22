# UPGRADE v3.17.20 — 七项改动 + 竞争对手分析模块

> 重要：本包基于**你自己的 v3.17.20 代码**，不是 openclaw 改过的版本。
> 你服务器上跑的是 openclaw 的分叉版（含 `effectiveMaxSlotGap` 死代码 bug 等），
> 与本包已偏离。**部署时请用 git 处理 merge**，优先采用本包对下列文件的改动。

涉及文件：
- `src/config.js`
- `src/core/SignalEngine.js`
- `src/core/PositionManager.js`
- `src/core/Executor.js`
- `src/core/TokenWatchdog.js`
- `src/core/DumpDetector.js`
- `src/core/CompetitorTracker.js` （新增）
- `src/data/TokenRegistry.js`
- `src/server/server.js`
- `src/index.js`
- `.env.example`

---

## 1. 监控代币 FDV / LP 自动移除（15 秒巡检）

`TokenWatchdog` 本就有 15 秒巡检框架，本次把默认阈值打开：

- `MIN_FDV_USD=20000`（FDV < $20,000 → 立即移除监控；有仓先卖）
- `MIN_LP_SOL=5000`（链上池子 SOL 余额 < 5000 → 立即移除）
- `MAX_WATCH_DURATION_MS=0`（**按你的要求，不启用"6 小时到期退出"**，见第 8 条）

`TokenWatchdog` 现在从 `config.strategy` 读默认值，所以即使 `.env` 没设也默认开启；
显式 env 变量仍可覆盖。LP 用链上 quote vault 余额（比 Birdeye 的 liquidity 字段准），
FDV 用 Birdeye（USD）。

## 2. 跌幅计算检查（图 1-2）

**结论：无需改动。** 本包的跌幅计算本身正确：
- 单笔：`(priceAfter - priceBefore) / priceBefore`（`DumpDetector._parseFullVault`）
- 聚合：第一笔 `priceBefore` → 最后一笔 `priceAfter`（`_checkSlotBucket`）

图 1-2 里"信号丢了"的根因是 openclaw 版本的 `effectiveMaxSlotGap` 在声明前被引用（TDZ
ReferenceError），导致所有 dumpSignal 在 SignalEngine 崩溃。**本包用的是 `maxSlotGap`
直接引用，没有这个变量，不存在该 bug。** merge 时请丢弃 openclaw 的 `effectiveMaxSlotGap`。

## 3. 钱包莫名买币 / dashboard 无记录（图 7-8，签名错误）

两个独立根因，分别修复：

- **图 8（pool_address 串了）**：不同代币共享同一 `pool_address` → 买 A 币时拿到 B 币的
  池子 → 用 B 的 mint 构造交易 → 签名对不上 / 买错币。
  - `Executor.buy`：提交前调用 `_extractBaseMint(swapState)`，校验池子真实
    `base_mint` 是否等于 `order.mint`，不匹配直接中止（返回 `poolMintMismatch`），不再买错。
  - `TokenRegistry.setPoolInfo`：写入前查 `getPoolOwner`，若该 `pool_address` 已被
    另一活跃 mint 占用，拒绝写入并告警（堵住数据层的串池源头）。
- **图 7（BUY 成功但 logTrade 没写）**：本包 `registerOpen` 是**同步**写 DB，且
  `_reconcileBuyAsync` + 60s reconcile watchdog 都会用 `getWalletTokenBalance(mint)`
  做二次校验——钱包有币就保留 position，没币就标 `BUY_CHAIN_FAILED` 并从内存移除。
  这条链路已覆盖"买了但没记录/签名串"的善后，无需再加 pending_buy 预写。

## 4. 移动止盈计算错误（图 5，MILHOUSE bug）

根因确认：`peakPnlPct` 用 `baselinePrice`（稳定期价格，通常低于买入价）算，导致
"相对 baseline 涨 8%"就武装 trailing，但相对真实买入价 `entryPrice` 可能还在亏。
MILHOUSE 实例：买入价 2.777e-6、baseline≈2.5e-6，涨到 2.7e-6（相对 baseline +8%）武装，
但相对买入价仍 -2.8%，再回撤 3% → TRAILING_STOP 在 -10.12% 亏损卖出。

**修复**：`peakPnlPct` 改用 `entryPrice` 为基准，只有真正赚到
`TRAILING_ACTIVATE_PCT%` 才武装 trailing，不会再"亏着卖但写移动止盈"。

## 5. 监控代币的小 bug（图 6）

图 6 描述的 `WalletReconciler` 启动扫描孤儿币 → addToken 把非 Pump 币加回监控列表，
是 **openclaw 版本独有的逻辑，本包没有这个 reconciler**，所以不存在该自动恢复 bug。
本包靠第 1 条的 LP/FDV 巡检处理"LP=0 / FDV 查不到"的币——会被自动移除。
（merge 时若 openclaw 那个 reconciler 还在，建议删掉，或让它跳过非 Pump 币。）

## 6. 止盈策略改造（四个改动）

- **10% 固定止盈**：到 `TAKE_PROFIT_PCT`（默认 10%）**立即卖，不等双确认**。
- **优先级 TP > trailing**：`_checkExit` 里**先检查 TP 再检查 trailing**。
- **策略逻辑**：8% 激活 trailing → 涨到 10% 直接 TP 卖；涨到 8%-10% 之间回撤 3% 则 trailing 卖。
- **关闭加仓**：`SignalEngine` 中，同代币已有持仓或正在买入时，新信号直接拒绝。
- **参数**：`MIN_SELL_SOL=8.0`、`MIN_PRICE_IMPACT_PCT=15.0`。
  - 注：你给的 `MIN_PRICE_IMPACT_PCT=15`（反弹下限）。本包还有独立的 `MAX_PRICE_IMPACT_PCT=30`
    （反弹上限）保持不变。

> 双确认相关字段（`TP_CONFIRM_COUNT` 等）保留但固定止盈路径已不使用。

## 7. 竞争对手分析模块（新增，v3.17.20 增强）

**思路评估：可行。** 进场速度你已经够快（50% 同 slot / 晚 1 slot），跟买没意义——
价值在**逆向他们的进场过滤规律**和**跟单卖出**。新增 `src/core/CompetitorTracker.js`：

数据来源复用 `DumpDetector` 的 `swapParsed` 事件，**零额外 RPC、不影响 BUY 延迟**。
只在被追踪钱包交易**我们也监控的代币**时记录——正好是重叠场景。

### 进场特征分析（反推他们的买入阈值）
每笔竞争对手买入都快照：
- **触发砸单上下文（零成本，来自解析流）**：触发买入的最近 10s 窗口内**单笔最大砸单
  SOL**、其**跌幅 %**、累计砸单 SOL、砸单笔数、**他们 BUY 落后砸单几个 slot**。
- **池子流动性（链上缓存）**：买入瞬间池子 SOL。
- **代币侧特征（异步 RPC，每笔买入查一次，不阻塞）**：FDV、流动性、持有人数、24h 量。

跑一段时间后看 `GET /api/competitors`（或每小时日志的 `entry` 行）：会给出他们买入对应的
触发砸单 SOL / impact / 池子 LP / FDV / 持有人的 **min/avg/max 分布**，直接对照你的
`MIN_SELL_SOL=8` / `MIN_PRICE_IMPACT_PCT=15`，看出"他们门槛比你高还是低、还看不看 FDV/持有人"。

### 卖出策略分析 + 跟单（按你的选择：先只记录分析）
- FIFO 把 BUY->SELL 配对成 round-trip，算盈亏 / 胜率 / **持仓时长分布**
  （直接指导 `MAX_HOLD_MS` / trailing 调参）。
- **跟卖默认关闭**（`COMPETITOR_FOLLOW_SELL=false`，仅记录分析）。代码已把跟卖逻辑和你选的
  **最高优先级**（他们一卖立即卖，早于 TP/trailing）写好并预留：看完数据确认靠谱后设
  `COMPETITOR_FOLLOW_SELL=true` 即启用，**无需改代码**。
- 跟卖安全闸：只对**胜率 >= `COMPETITOR_FOLLOW_SELL_MIN_WINRATE`（默认 60%）且已配对样本
  >= `COMPETITOR_FOLLOW_SELL_MIN_CLOSED`（默认 10）**的钱包生效。退出 reason 记为
  `COMPETITOR_FOLLOW_SELL`。
  > 注意跟卖会比他们晚 1-2 slot，价格已被砸下去一点；建议先用记录数据 A/B 对比
  > "跟卖 vs 你自己的 TP/trailing" 再决定开启。

内置你给的两个地址，支持多地址，dashboard 可动态增删。持久化到
`competitor_trades` / `competitor_addresses`，重启恢复未配对买入。

**API：**
- `GET /api/competitors` — 所有钱包统计 + 进场特征分布
- `GET /api/competitors/:wallet/entry-stats` — 单钱包进场阈值分析
- `GET /api/competitors/:wallet/trades?limit=50` — 单钱包明细
- `POST /api/competitors {address,label}` / `DELETE /api/competitors/:wallet`

**配置：** `COMPETITOR_WALLETS`、`COMPETITOR_ENRICH`、`COMPETITOR_FOLLOW_SELL`(+ 门槛)。

### 局限
- **覆盖率**：只看我们监控的币，是子集而非全账户真实盈亏——但对"他在我们也盯的币上怎么做"最相关。
- **成交价精度**：由池子 vault 余额变化推算，统计趋势可靠，单笔精确价不保证。
- **配对**：同钱包同币多买分批卖用 FIFO；多数 sniper 一次买一次卖光，足够。

## 8. 参考另一个 claude 账户的改进 —— 但去掉"6 小时到期退出"

已参考其改进点（FDV/LP 巡检、签名校验、止盈策略等，见 1-7）。
其方案里的"监控 6 小时到期退出"**按你的要求不启用**：`MAX_WATCH_DURATION_MS=0`（禁用）。

---

## 部署步骤

1. 在服务器上 `git stash` 或新建分支，把本包文件覆盖进去，用 git diff 逐文件 review merge。
   重点丢弃 openclaw 的 `effectiveMaxSlotGap` 死代码。
2. 对照 `.env.example` 更新 `.env`（新增 `MIN_FDV_USD` / `MIN_LP_SOL` / `COMPETITOR_WALLETS`，
   确认 `MAX_WATCH_DURATION_MS=0`、`TAKE_PROFIT_PCT=10`、`MIN_SELL_SOL=8`、
   `MIN_PRICE_IMPACT_PCT=15`）。
3. `competitor_*` 表首次启动自动建。
4. 建议先 `DRY_RUN=true` 跑一段，观察日志里 `[CompetitorTracker]` 与 `TRAILING_ARMED`/
   `TAKE_PROFIT` 的行为是否符合预期，再切 LIVE。
