# UPGRADE v3.17.17 — ShredStream Pre-warm + 抗噪 RSI

> 生成时间: 2026-05-19
> 上一版: v3.17.16 (FAST-PATH fix)
> 目标: 进一步降低「砸单→BUY」延迟,并修复 RSI 数据不准导致误过滤的问题

---

## 修复目标

1. **ShredStream 真正用起来** — 之前 v3.17.13 集成了 SS 但默认禁用,即使开启也因为 SS 没有 tx meta 而无法走 DumpDetector 路径。本次实现**SS Pre-warm**:用 SS 提前 50-200ms 启动 pool state RPC,让 LaserStream 触发 BUY 时 cache 必 hit。
2. **解决 1 秒 RSI 极不准的问题** — 重新设计 RSI 算法 + 重新定义 RSI 用法。从「RSI<30 才买」改为「看反弹起点 slope」。

---

## 🚀 P0-1: ShredStream Pre-warm (近似 mempool 监听)

**文件**:`src/core/TickStream.js`, `src/index.js`

### 为什么这条路径之前用不起来

ShredStream 推送的 raw tx 是从网络层抓的 shred(在 tx 落链前),validator 还没执行,**没有 meta**(`preTokenBalances` / `postTokenBalances` 都是 null)。DumpDetector 在 `_parseTx` 第 412 行 `if (preBalances.length === 0) return null` 直接 fail,所以 SS 路径推过来的 tx **全部被 DumpDetector 丢弃**。

这就是为什么 v3.17.13 CHANGES.md 写「需长期观察」—— 集成了但没真正起作用。

### 新方案:解析 instruction data,不依赖 meta

PumpSwap AMM 是 Anchor 程序,sell instruction 有固定 layout:

```
[0..8]   discriminator: [51, 230, 133, 164, 1, 127, 131, 173]
[8..16]  base_amount_in (u64 LE)        — 卖出的代币数量
[16..24] min_quote_amount_out (u64 LE)  — 至少收回的 SOL (lamports)

account index 7 = pool_base_token_account (= tokenRegistry.pool_base_vault)
```

新增 `TickStream._tryEmitPrewarm()`:
1. byte-scan `[51, 230, 133, 164, 1, 127, 131, 173]` 找 sell instruction
2. 读 `min_quote_amount_out`,< 0.5 SOL 的小卖单跳过(节省 RPC)
3. 从 instruction.accountKeyIndexes[7] 拿 `pool_base_token_account`
4. tokenRegistry 反查找到 mint
5. emit `prewarmSignal` 事件

`index.js` 接收 prewarmSignal → `executor.poolStateCache.refreshOne(pool)`,异步刷新 pool state cache。1 秒同 pool dedup 防止重复 RPC。

### 速度收益

```
旧链路:                          新链路 (v3.17.17):
                                                 
SS 推 tx (T+0)                   SS 推 tx (T+0)
   ↓ 没 meta,DumpDetector 丢弃     ↓ 解析 sell instruction (~2ms)
                                  emit prewarmSignal
                                     ↓
                                  executor.poolStateCache.refreshOne()
                                  (RPC ~30-80ms 并发跑)
LaserStream 推 tx (T+50-200ms)   LaserStream 推 tx (T+50-200ms)
   ↓                                 ↓
DumpDetector 解析 (~5ms)         DumpDetector 解析 (~5ms)
   ↓                                 ↓
SignalEngine                     SignalEngine
   ↓                                 ↓
Executor.buy                     Executor.buy
   ↓                                 ↓
读 cache → miss → RPC 80-150ms   读 cache → HIT (SS 已经刷过) → 0ms ✓
   ↓                                 ↓
构造 tx + 提交                   构造 tx + 提交

总耗时:T+250-400ms                 总耗时:T+170-250ms (-80~150ms)
```

**约等于提前 1 个 slot 进入 BUY 通道。**

### 关键设计:SS 不触发买入,只 pre-warm

我没让 SS 信号直接 emit `buyOrder`,因为:
- SS 推过来的 tx 可能是 mempool 里**最终没被 leader 接受**的 tx,直接买入会踩雷
- `min_quote_amount_out` 是用户设的滑点下限,真实 quote 可能差很多,impact 算不准
- 缺 post-execution 价格,无法判断「passImpact」

所以 SS 只做**乐观刷新**(pool state RPC),BUY 决策依然走可靠的 LaserStream + meta 路径。最坏情况:SS 误触发 1 次 RPC = 浪费 30-80ms 带宽和 1 个 RPS 配额,可接受。

### 部署 ShredStream — 极简版

ShredStream **默认禁用** (`SHREDSTREAM_PORT=0`)。要启用需要先有一家 ShredStream 服务商,主流两个选择:

#### 选择 A: shredstream.com (推荐,即开即用)

第三方商业服务,$79/天 / $179/周 / $449/月,**5 分钟接入**。项目 `package.json` 依赖的 `shredstream@^2.0.0` npm 包就是它官方提供的。

1. 注册 https://www.shredstream.com,选 region(跟你 LaserStream 同一地区)
2. dashboard 分配给你一个 UDP 端口(比如 8001)
3. 服务器防火墙开放该端口接收 UDP(从 shredstream.com 发送节点 IP):
   ```bash
   # 具体 IP 看 shredstream.com dashboard
   sudo ufw allow from <SHREDSTREAM_SENDER_IP> to any port 8001 proto udp
   ```
4. `.env` 设 `SHREDSTREAM_PORT=8001`,重启 dump-sniper

#### 选择 B: jito-shredstream-proxy (免费,需要白名单)

Jito 官方开源工具,免费但要先申请白名单(~24h 审批)+ 自己跑 proxy。**前期 ops 成本较高**,适合长期运行降本。

1. 申请 https://jito-foundation.gitbook.io/mev/searcher-resources/shredstream 白名单
2. 编译跑 proxy:
   ```bash
   cd /opt
   git clone https://github.com/jito-foundation/shredstream-proxy.git
   cd shredstream-proxy
   curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
   source $HOME/.cargo/env
   cargo build --release --bin jito-shredstream-proxy

   ./target/release/jito-shredstream-proxy shredstream \
     --block-engine-url https://mainnet.block-engine.jito.wtf \
     --auth-keypair /path/to/your/wallet.json \
     --desired-regions fra,tyo,ewr \
     --dest-ip-ports 127.0.0.1:20000
   ```
3. `.env` 设 `SHREDSTREAM_PORT=20000`

#### 通用配置(两种选择都要做)

```bash
# .env
SHREDSTREAM_PORT=<你的端口>     # A 选 dashboard 给的,B 选 proxy --dest-ip-ports 的
SS_PREWARM_MIN_QUOTE_SOL=0.5    # min_quote_out 阈值,小于此值不 pre-warm
SS_PREWARM_DEDUP_MS=1000        # 同 pool 1s 内不重复 RPC
SS_PREWARM_DEBUG=true           # 上线先开 true 验证,稳定后关
```

#### 验证成功的日志

```
[TickStream:SS] ShredStream enabled on UDP port 8001
[TickStream:SS] bound to UDP 8001
[TickStream:SS] 🔥 prewarm: BONK min_quote_out=18.42 SOL slot=348234567 sig=4xQ8...
[main] 🔥 SS pre-warm → refresh pool ABCD.. (BONK, min_quote=18.42 SOL)
```

24h 后 `npm run ss-stats` 看实测 lead time:
```
SS_lead_median_ms: 95
SS_lead_p95_ms: 217
ssFirstCount / lsFirstCount: 4732 / 1203  (SS 79% 时间比 LS 先到)
```

---

## 🧠 P0-2: 抗噪 RSI + 反弹起点过滤

**文件**:`src/core/RsiCalculator.js`(新增), `src/core/SignalEngine.js`

### 旧版「RSI < 30 才买」的 5 个根本问题

用户反馈:**1 秒 RSI 数据极度不准**。根因不是「RSI 公式不好」,而是 5 层叠加的设计缺陷:

| # | 问题 | 影响 |
|---|---|---|
| 1 | 1 秒采样窗口太短,单点噪音淹没趋势 | 14 秒窗口里 1 笔大 BUY 就让 RSI 假突破 |
| 2 | 1 秒可能 10+ 笔成交,取最后一笔污染计算 | 完全失真,RSI 跳变 30→70→25 |
| 3 | 没成交的秒 = null,RSI 库不知道怎么填 | 冷门时段直接断片 |
| 4 | 池子小时(< 50 SOL)单笔 0.5 SOL 推价 1% | RSI 完全无意义 |
| 5 | 用法错:「RSI<30 才买」叠加砸盘信号 = 漏机会 | 砸盘已经满足「低位」,再叠 RSI 反而过严 |

### 新算法:Volume-Weighted + Wilder + 双时间尺度

`RsiCalculator` 用 4 件套解决:

```javascript
// A) Volume-weighted aggregation
// 1 秒内多笔按 SOL 体积加权平均,大单权重高
sumPriceVolume += price * solVolume;
sumVolume += solVolume;
vwPrice = sumPriceVolume / sumVolume;

// B) Forward-fill 空桶
// 没成交的秒沿用上一秒 VW price,不是 null/0
if (bucket.sumVolume === 0) price = lastVwPrice;

// C) Wilder's smoothing (Anchor RSI 标准)
// α = 1/period (默认 1/14),抗单点跳变
avgGain = (avgGain * (period - 1) + newGain) / period;
avgLoss = (avgLoss * (period - 1) + newLoss) / period;

// D) 双时间尺度
rsi1s: 1 秒桶 RSI    — 用 slope 看「反弹起点」
rsi5s: 5 秒桶 RSI    — 用绝对值看「短期趋势」
```

### 重新设计:从 slope → peak 模式

第一版本想用 RSI slope 做「反弹起点」过滤,**实战验证后发现跟 sniper 策略本质矛盾**:

```
被 slope 模式拒的真实砸盘样本:
  LIFE    20.64 SOL  rsi1s=1.8   slope=-41.3  → 拒 ❌
  FeliAIM  6.10 SOL  rsi1s=19.2  slope=-39.3  → 拒 ❌
  NEXF     6.09 SOL  rsi1s=20.4  slope=-21.1  → 拒 ❌
  NEXF     6.92 SOL  rsi1s=4.3   slope=-6.6   → 拒 ❌
```

**核心问题**: 砸盘瞬间 RSI 必然暴跌、slope 必然极负 — 这就是 sniper 想抓的状态。任何「RSI 低位 / slope 负」的拒绝逻辑都会**精确地把整个目标场景拒掉**,等 slope 转正(3-5 秒后),反弹早已开始。

第二版本(当前)只保留**peak 模式**作为唯一推荐用法:

```javascript
// peak 模式 — 只拦「山顶假砸盘」,绝不影响低位目标场景
if (rsi5s > 92) {
  // 价格刚刚连涨 30+ 秒还没回调
  // 这时来的「砸盘」多半是: 大户测试卖出 / 假突破回调
  // 反弹空间小,接进去容易追高
  reject('RSI_PEAK');
}
// 其他情况一律通过 — 砸盘 + 低位 RSI 是目标场景,不动它
```

### 实测验证

| 场景 | rsi5s | peak 模式决策 | 评价 |
|---|---|---|---|
| LIFE 大砸单 (目标场景) | 0.0 | ✅ PASS | 正确放行 |
| 山顶假砸盘 | 100.0 | ⛔ REJECT_PEAK | 正确拒绝 |
| 普通砸盘 (目标场景) | 0.0 | ✅ PASS | 正确放行 |
| 死亡螺旋 (rug) | (池子已小) | 自动跳过 | 让 WATCHDOG/累计跌幅过滤 |
| 平稳期小砸单 | 0.0 | ✅ PASS | 由 size+impact 决定 |

### 关于 RUG 检测

注意:**peak 模式不拦截真 RUG**。真 RUG(死亡螺旋)的 RSI 也是 0,跟 LIFE 大砸单数据特征完全一样,**RSI 无法区分**。

真正的 RUG 检测靠以下三层(已经在 v3.17.15/16 实现):
1. **WATCHDOG**: `WATCHDOG_GRACE_MS=60000` + `WATCHDOG_MAX_LOSS_PCT=-50` (v3.17.16)
2. **DumpDetector RUG 信号**: 同 slot ≥ 5 卖单且 ≥ 5 SOL → 强制平仓
3. **CUMULATIVE_RUG**: 10 秒内累计跌幅超过 `maxPriceImpactPct` → 拒绝买入

这三层已经够覆盖 RUG 场景,**RSI 不需要也不应该做这件事**。

### 启用方式

```bash
# 默认 off — 强烈推荐先跑这个,纯 size+impact 策略
RSI_FILTER=off

# 想试 peak 兜底模式:
RSI_FILTER=peak
RSI_PEAK_MAX=92       # 5s RSI > 92 拒绝(山顶假砸盘)
RSI_DEBUG=true        # 上线先开,看每次拒绝合不合理
```

### 预期效果

- **off (推荐)**: 行为完全跟 v3.17.16 一致,纯 size + impact 决定信号
- **peak**: 大概率拒绝 1-5% 的信号(山顶假砸盘场景),日均影响极小但能挡掉一些「价格还在涨时来的小卖单」造成的假突破回调追高

⚠️ **不要用 slope 模式** — 实战验证它会精确拒绝你想抓的目标场景。

---

## 📋 .env 新增参数清单

```bash
# === ShredStream Pre-warm ===
SHREDSTREAM_PORT=0                # 默认 0=禁用;启用设端口 (8001)
SS_PREWARM_MIN_QUOTE_SOL=0.5      # 阈值,过滤小卖单避免无效 RPC
SS_PREWARM_DEDUP_MS=1000          # 同 pool 1s 内不重复 refresh
SS_PREWARM_DEBUG=false            # 上线先开 true 看 pre-warm 日志

# === RSI 过滤 ===
RSI_FILTER=off                    # off (推荐) / peak / slope (不推荐)
RSI_MIN_POOL_SOL=50               # 池子流动性下限,< 此值跳过 RSI
RSI_PEAK_MAX=92                   # peak 模式: 5s RSI 上限
RSI_DEBUG=false                   # 调试 RSI 决策
```

---

## ✅ 升级后验证步骤

### Step 1: 不开 SS/RSI,先验证 v3.17.17 没有破坏 v3.17.16

```bash
git pull
npm install --production
npm start
# 看日志确认延迟跟 v3.17.16 一样
# [main] ⏱  XXX latency: signal→BUY=23ms dumpTs→BUY=412ms
```

### Step 2: (可选) 启用 RSI peak 兜底模式,DRY_RUN 跑 24h

```bash
echo "RSI_FILTER=peak" >> .env
echo "RSI_PEAK_MAX=92" >> .env
echo "RSI_DEBUG=true"  >> .env
echo "DRY_RUN=true"    >> .env
npm start
```

24h 后查 reports/YYYY-MM-DD.md 的拒绝原因分布,**预期 `RSI_PEAK` 占总拒绝的 1-5%**(山顶假砸盘的频率)。

如果 `RSI_PEAK` 占比 > 10%,说明你监控的代币里有不少长时间连涨型,把阈值放宽到 95。

**不要切到 slope 模式** — 那个模式跟 sniper 矛盾,实战拒掉了 LIFE/FeliAIM/NEXF 这种好砸盘。

### Step 3: ShredStream(可选,需要订阅 shredstream.com 或 Jito 白名单)

按上文 5 步部署后启动 dump-sniper,看日志:

```
[TickStream:SS] bound to UDP 20000
[TickStream:SS] 🔥 prewarm: ... (每秒应该有 1-10 条,取决于监控代币活跃度)
```

跑 1 小时后 `npm run ss-stats` 看 lead time。

---

## ⚠️ 已知限制 / 未来工作

1. **SS 仍然不能做到「真同 slot 抢入」**: 物理极限决定 SS 最多领先 200-300ms = 半个 slot。要真做到「同 block 下一笔」,需要自跑 staked validator 监听 mempool。

2. **RSI 反弹起点可能滞后**: slope 需要 3 秒窗口才能算,极快反弹(2 秒内 V 型)的话 slope 可能还来不及上拐就涨完了。这种场景的解法是 `RSI_1S_SLOPE_MIN=-15` 放宽,允许「还在跌但没跌太狠」的信号通过。

3. **PumpSwap AMM IDL 升级可能让 discriminator 变化**: `[51, 230, 133, 164, 1, 127, 131, 173]` 是 sha256("global:sell")[0..8],只要 instruction 名不改就不会变。Pump 团队历史上没改过这个名字,但**这是个潜在风险点**,如果未来突然 SS prewarm 不工作了,先检查 discriminator 是否变了。
