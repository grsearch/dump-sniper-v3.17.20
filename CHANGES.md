# CHANGES.md — Dump Sniper V3.17 Handoff

> 生成时间: 2026-05-19 19:56 CST  
> 版本: v3.17.13 (package.json)  
> 代码内有未提交的本地修改（+1887/-205 行），涵盖多个版本迭代

---

## 自上次 Git 提交以来的修改（按文件）

### src/config.js (+41 行)
- 新增 `slotExitGap` 配置（slot gap 止盈）
- 新增 v3.17.13 配置项：`maxWatchDurationMs`、`minFdVUsd`、`minLpSol`
- 新增 `allenhark` 完整配置块：gRPC endpoints、Slipstream API key/region/fee speed/max tip
- 所有新字段均从环境变量读取，有合理默认值

### src/core/Executor.js (+366 行)
- **AllenHark Slipstream 集成**：BUY 优先走 Slipstream（leader-proximity routing + broadcast），失败 fallback Helius Sender + staked RPC
- 延迟初始化 + 临时 uncaught exception handler 保护（SDK connect 可能内部抛错）
- 记录 `_latestBuySlot`（BUY 提交时的链上 slot）
- SELL 仍走 staked RPC（不需要抢 slot）

### src/core/TickStream.js (+358 行)
- **ShredStream UDP 数据源**（v3.17.12）：`shredstream` SDK 懒加载，作为额外数据源
- 适配 `@triton-one/yellowstone-grpc` v5 API：必须先 `connect()` 再 `subscribe()`
- 修复 `_closeStream()`：v5 gRPC client 需要 close 底层连接
- 改进 `extractSignature()`：兼容 LaserStream/ShredStream/protobuf 多种签名格式
- 新增 `_sigFirstRegion` Map 追踪每个 sig 首次来源 region

### src/core/PositionManager.js (+511 行)
- **同币多仓支持**（v3.17.13）：`byMint` 从 `mint→positionId` 改为 `mint→Set<positionId>`
- 新增 `_sellQueues` / `_sellInProgress`：同币卖出排队，防止并发卖滑点不够
- 新增 `openPositionCountByMint()`、`_addByMint()`、`_removeByMint()`
- 需要 `tickStream` 引用（读 latestSlot 判断 SLOT_EXIT）
- priceTick update 回调遍历同币所有持仓

### src/core/DumpDetector.js (+515 行)
- **v3 大改版**：新增 CPI 路由检测（Jupiter/OKX/Flash/Trojan 等 bot 通过 CPI 调 Pump AMM）
- 三级解析路径：完整 vault 对 → CPI 回退（base_vault + SOL native）→ 跳过
- **v3.17.13 Rug Pull 检测**：短窗口累计砸盘追踪（10s），同 slot 5+ 笔卖出 → emit `rugSignal`
- 新增 `_recentSells` Map 追踪近期卖出

### src/core/SignalEngine.js (+69 行)
- 新增 `dumpDetector` 引用
- **v3.17.15 协调出货检测**：同 slot 3+ 卖家砸盘 → 拒绝买入
- 移除 `SELLER_SPLIT_DUMP` 逻辑（同卖家多笔大单 = 大砸盘，应买入）
- 清理 `sellerRecentSells` 过期数据
- 改进卖出后冷却（防止同一根K线买卖）

### src/index.js (+75 行)
- 集成 `TokenWatchdog`（v3.17.13：代币监控超时 + FDV/LP 自动移除）
- 定期补缺 pool 信息（每 60s 扫描缺失 pool 的代币）
- `dumpDetector.setPoolStateCache(poolStateCache)`
- `positionManager.tickStream = tickStream`（v3.17.11 SLOT_EXIT）
- `dumpDetector._tickStream = tickStream`（v3.17.12 sig 来源追踪）
- `signalEngine` 构造新增 `dumpDetector` 参数
- **v3.17.15 Rug 信号处理**：收到 rugSignal → 强制卖出同币所有持仓

### src/core/PriceTracker.js (+9 行)
- 小幅修改

### src/monitor/AlertChecker.js (+8 行)
- 小幅修改

### src/server/server.js (+123 行)
- Dashboard 功能增强

### src/utils/tokenMeta.js (+4 行)
- 小幅修改

### package.json
- 新增依赖：`@allenhark/slipstream@^0.3.5`、`shredstream@^2.0.0`
- 版本号更新至 3.17.13

---

## 已修复的 BUG

1. **CPI 路由漏检**：Jupiter/OKX 等 bot 通过 CPI 调 Pump AMM，pool_quote_vault 不在 accountKeys 中，v2 直接跳过 → v3 新增回退路径
2. **v5 gRPC client 连接**：`@triton-one/yellowstone-grpc` v5 必须先 `connect()` 再 `subscribe()`，旧代码只调 `subscribe()` 导致卡住
3. **gRPC 连接泄露**：`_closeStream()` 只清引用不关底层连接 → v3 显式 close
4. **签名提取兼容性**：LaserStream/ShredStream/protobuf 三种格式 → 统一提取逻辑
5. **同币多仓并发卖出滑点**：多个持仓同时卖出，滑点不够全部失败 → 卖出队列串行化
6. **自买入误触发止盈**：v3.17.6 stabilization 期 + 中位数 baseline 已修复（历史）
7. **BUY_CHAIN_FAILED 白烧 fee**：v3.17.9 CU 从 111K 提升到 250K，消除 swap 超限

---

## 新增功能

1. **AllenHark Slipstream 交易中继**：leader-proximity routing，BUY 优先走 Slipstream
2. **ShredStream UDP 数据源**：比 gRPC 更快的交易推送（v3.17.12）
3. **同币多仓**：同一代币可开多个持仓（v3.17.13）
4. **Token Watchdog**：监控超时 + FDV/LP 下限自动移除代币（v3.17.13）
5. **Rug Pull 检测**：同 slot 5+ 笔卖出 / 合计 > 5 SOL → 强制卖出（v3.17.15）
6. **协调出货检测**：同 slot 3+ 卖家 → 拒绝买入（v3.17.15）
7. **定期补缺 pool 信息**：每 60s 自动扫描补充

---

## 当前已知未完成工作

1. **AllenHark gRPC 数据流**：代码已写，但 subscribe 卡住（可能需要不同的 proto/auth 方式），目前禁用
2. **AllenHark Slipstream API Key**：`<REDACTED_SLIPSTREAM_API_KEY>` 报 "API key not found"，需确认是否已激活/充值
3. **ShredStream 稳定性**：新集成，需长期观察
4. **test_slip.js**：Slipstream 连通性测试脚本，API key 和 IP 已脱敏，需填入真实值后测试

---

## 配置/环境变化

### 新增环境变量
| 变量 | 说明 | 默认值 |
|------|------|--------|
| `ALLENHARK_GRPC_ENDPOINTS` | AllenHark gRPC 端点（逗号分隔） | 空（禁用） |
| `ALLENHARK_GRPC_TOKEN` | AllenHark gRPC x-token | 空 |
| `ALLENHARK_SLIPSTREAM_API_KEY` | Slipstream API key (sk_live_*) | 空 |
| `ALLENHARK_SLIPSTREAM_REGION` | 首选 region | 空 |
| `ALLENHARK_SLIPSTREAM_ENABLED` | 是否启用 Slipstream | false |
| `ALLENHARK_SLIPSTREAM_FEE_SPEED` | Fee 速度 SLOW/FAST/ULTRA_FAST | ULTRA_FAST |
| `ALLENHARK_SLIPSTREAM_MAX_TIP_SOL` | 最大 tip (SOL) | 0（不限） |
| `MAX_WATCH_DURATION_MS` | 代币监控超时 (ms) | 0（禁用） |
| `MIN_FDV_USD` | FDV 下限 (USD) | 0（禁用） |
| `MIN_LP_SOL` | LP 下限 (SOL) | 0（禁用） |
| `SLOT_EXIT_GAP` | Slot gap 止盈 | 0（禁用） |
| `SHREDSTREAM_PORT` | ShredStream UDP 端口 | 无（SDK 默认） |

### 新增 npm 依赖
- `@allenhark/slipstream@^0.3.5`
- `shredstream@^2.0.0`

---

## 脱敏说明

此 handoff 包已对以下敏感字段脱敏：

| 文件 | 原始内容 | 替换为 |
|------|----------|--------|
| `test_slip.js:38` | `<REDACTED_SLIPSTREAM_API_KEY>` | `<ALLENHARK_SLIPSTREAM_API_KEY>` |
| `test_slip.js:40` | `<REDACTED_HOST>:<REDACTED_PORT>` | `<ALLENHARK_SLIPSTREAM_HOST>:<PORT>` |

`.env` 文件已排除（包含真实 API keys、私钥），`.env.example` 保留（仅含占位符）。
