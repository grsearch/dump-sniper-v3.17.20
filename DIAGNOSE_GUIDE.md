# 运行时退化诊断指南 (v3.17.19)

> 适用场景:
>   - 系统跑着跑着 slot 延迟越来越大,从 1 → 几百
>   - 改了代码之后突然没信号触发
>
> 这份文档是 `scripts/diagnose.js` 的解读手册。

---

## 第一时间动作 (30 秒内)

```bash
cd ~/dump-sniper
npm run diagnose
```

把完整输出贴给作者(我),我能立刻定位是网络问题、RPC 问题、代码问题还是配置问题。

如果服务还没起 / 不想跑完整诊断:
```bash
npm run diagnose:quick   # 跳过 RPC + TCP ping,只看 dashboard 数据
```

---

## 6 项诊断各自看什么

### 1. Dashboard 健康

```
Heartbeats:
  OK     TickStream                       last beat 2s ago
  STALE  Executor                         last beat 234s ago    ← 危险!
```

- **任何 STALE** 都是问题。最常见 STALE 的模块和原因:
  - `TickStream` STALE → LaserStream 全部 region 断了
  - `PoolStateCache` STALE → Helius RPC 完全不可达
  - `Executor` STALE → 没有任何 BUY/SELL 触发(可能是信号没产生,或者拒绝率 100%)

```
Counter 速率趋势:
  DumpDetector.priceTicks   2400    2350    180     ↓ 92%   ← LaserStream 退化!
  Executor.buyAttempts      85      83      12      ↓ 86%
```

- **priceTicks 速率暴跌** = LaserStream 落后了,这是 slot 退化的直接证据
- **buyAttempts 速率暴跌** + priceTicks 正常 = 信号被某条规则过滤掉了
- **rejectedExpiredSlot 暴涨** = MAX_SIGNAL_SLOT_GAP 太严 或 LaserStream 推送慢导致信号到达时已"过期"

### 2. Helius RPC 延迟

```
getSlot           : median=43ms  max=120ms  OK            ← 正常
getMultipleAccounts: 1247ms  VERY SLOW                    ← 严重!
```

- `getMultipleAccounts > 500ms` = PoolStateCache 不能及时刷新,BUY 时拿到的池子状态是旧的 → 大概率 BUY_CHAIN_FAILED
- 三个 RPC 都慢 = Helius 整体限速或网络问题
- 只有 `getMultipleAccounts` 慢 = 单批账户太多,把 POOL_STATE_REFRESH_MS 调大或减少代币数量

### 3. LaserStream Region TCP Ping

```
  fra      18ms                          ← 优秀
  tyo      280ms                         ← 区域不对应,无效
  ewr      130ms                         ← 跨洋,可以但不理想
```

- 你服务器在法兰克福,**fra 应该 < 30ms**;如果 > 80ms 说明 VPS 不在真正的法兰克福(可能在 Falkenstein 等其他德国节点)
- 多个 region race 时,只用最快的那 1-2 个就好,远的 region 是噪声

### 4. Node.js Event Loop Lag

```
Event loop lag: min=0.05ms median=0.12ms max=2.34ms       ← 正常
```

如果 median > 50ms,主线程有严重阻塞。最可能的原因:
- 同步 SQLite 写入(虽然 WAL 模式应该不阻塞)
- 大量 console.log(`DUMP_SIGNAL_DEBUG=true` 高频日志时)
- JSON.parse / stringify 大对象

### 5. SQLite 写入延迟

```
COUNT(positions) : 8ms (1247 rows)        ← 正常
WAL file size   : 47.3 MB  LARGE          ← 警告
```

- WAL 文件 > 50MB → checkpoint 滞后,需要重启服务清 WAL
- DB 文件 > 500MB → 该归档历史数据了 (`positions` 表 30 天前的可以导出后删除)

### 6. 最近 BUY 的 slot lag 趋势

```
  21:25:51  GAPLAOG     slot=1     trailing
  21:25:58  Glove       slot=0     BUY_CHAIN_FAILED
  21:27:02  Glove       slot=28    RUG_PULL_EXIT   ← slot 飙升起点
  21:29:01  MESSI       slot=125   EMERGENCY_STOP  ← 持续上升
```

- **单调上升** = 网络/RPC 退化(像截图那个例子)
- **阵发性** = 偶尔某个 region 抖动,可以容忍
- **全是 0/1 突然变全是 100+** = 某个 region 完全断了,主用 region 切换了

---

## 针对你当前的两个症状

### 症状 A:运行一段时间后 slot 延迟飙升

诊断顺序:
1. `npm run diagnose` → 看心跳和 counter 速率
2. 如果 `priceTicks` 速率暴跌 → LaserStream 问题,看 Step 3 的 TCP ping
3. 如果 `getMultipleAccounts` 慢 → Helius RPC 问题,联系 Helius
4. 如果都正常但 slot 还在涨 → event loop 阻塞,看 Step 4

### 症状 B:openclaw 修复后没信号触发

这个症状从 dashboard 看会是:
- `DumpDetector.dumpSignals` counter **几乎不增长**
- `Executor.buyAttempts` 也几乎不增长
- 但 `DumpDetector.priceTicks` 仍然正常(说明 LaserStream 在收数据)

可能原因 + 验证方法:

#### 1. SignalEngine 拒绝率 100%

```bash
sqlite3 data/sniper.db
SELECT reject_reason, COUNT(*) FROM signals 
WHERE accepted=0 AND ts > strftime('%s','now','-1 hour')*1000 
GROUP BY reject_reason ORDER BY 2 DESC;
```

如果某个 reason 占 90%+,就是它把信号全拒了。重点看:
- `EXPIRED_SLOT` 高 = openclaw 的 LaserStream 断连检测把 slot gap 改严了
- `RSI_*` 高 = openclaw 改了 RSI 默认开启,或者阈值改严了
- `COOLDOWN_BUY_BUSY` 高 = BUY 全在 pending,可能 Executor 卡死

#### 2. DumpDetector 阈值被改严

```bash
grep -E "minSellSol|minPriceImpactPct" .env
```

如果 `MIN_SELL_SOL` 被改成 20、`MIN_PRICE_IMPACT_PCT` 改成 25,几乎没砸盘能达到阈值。

#### 3. Stabilization 改坏导致仓位 BUY 后立刻 EMERGENCY 平掉

```bash
sqlite3 data/sniper.db
SELECT exit_reason, AVG((closed_at - opened_at)/1000.0) as avg_hold_s, COUNT(*) 
FROM positions WHERE closed_at IS NOT NULL 
  AND opened_at > strftime('%s','now','-1 hour')*1000
GROUP BY exit_reason;
```

如果 EMERGENCY_STOP 的 `avg_hold_s < 10`,说明 stabilization 期被绕过/改弱,**BUY 后立刻平**。

---

## openclaw 三个修复的具体核查方法

### 修复 1: Stabilization EMERGENCY 改 entryPrice -30%

查代码定位:
```bash
grep -n "EMERGENCY_STOP" src/core/PositionManager.js
grep -n "stabilization" src/core/PositionManager.js
git log -p src/core/PositionManager.js | head -100
```

应该看到原来的 `drawdownFromMax`(用 sampleMax)被替换。验证副作用:
- 看持仓时间分布(上文 SQL)
- 看 EMERGENCY_STOP 数量是否暴增

### 修复 2: LaserStream 断连后 slot gap 动态调整

查代码:
```bash
grep -n "lastTxAt\|MAX_SIGNAL_SLOT_GAP\|slot.*gap" src/core/TickStream.js src/core/SignalEngine.js
```

关键问题:
- 「超过 10s 没收到 tx 自动**加大** slot gap」 — 如果改成"缩小",所有信号都会被拒
- 「断连重连后陈旧信号过滤」— 如果实现是 `if (now - signal.ts > 5000) reject`,**正常信号也会拒**,因为 LaserStream 推送本来就有 100-500ms 延迟,加上脚本处理,正常 ts 跟 now 差距可能 800ms+

验证:
```bash
sqlite3 data/sniper.db
SELECT ts, reject_reason FROM signals 
WHERE accepted=0 AND ts > strftime('%s','now','-30 minutes')*1000
ORDER BY ts DESC LIMIT 30;
```

如果全是 `STALE_TX` 或类似 reason,就是修复 2 改严了。

### 修复 3: LaserStream 频繁断连重连

代码改不出问题,但如果他改了重连逻辑,可能反而让重连更慢。查:
```bash
grep -n "reconnect\|backoff" src/core/TickStream.js
```

---

## 紧急回退方案

如果确认是 openclaw 的修改导致没信号:

```bash
# 1. 看 git log 找到 openclaw 修改前的 commit
cd ~/dump-sniper
git log --oneline | head -20

# 2. 回退到 openclaw 修改前
git checkout <commit-hash-before-openclaw>

# 3. 重启
sudo systemctl restart dump-sniper

# 4. 跑 20 分钟看信号恢复没
npm run diagnose
```

如果不能 git revert(改了代码没提交),把 openclaw 的修改一项一项 comment 掉,逐项回退测试。

---

## 把诊断结果发给我

跑完 `npm run diagnose` 后,把:

1. **完整输出**(连日志一起,文本格式即可)
2. `.env` 文件中的 `MAX_SIGNAL_SLOT_GAP`、`MIN_SELL_SOL`、`MIN_PRICE_IMPACT_PCT`、`EMERGENCY_STOP_LOSS_PCT`、`RSI_FILTER` 几个值
3. 最近 1 小时的拒绝原因分布 SQL 查询结果

发给我,我能立刻定位是什么导致的没信号。
