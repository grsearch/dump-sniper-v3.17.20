# UPGRADE v3.17.18 — Pool 地址校验 + PoolFinder 链上验证

> 生成时间: 2026-05-20
> 上一版: v3.17.17 (SS pre-warm + RSI 重新设计)
> 触发: 实战发现 `fill-pools` 把代币的 bonding curve 地址填进了 tokenRegistry,
>        导致 LaserStream 订阅错池子,**静默漏所有信号**(没报错、没日志、看起来在跑)

---

## 🚨 v3.17.18 解决的核心问题

### 问题: pool 地址漂移导致的静默漏信号

Pump.fun 代币的生命周期:
1. **bonding curve 阶段** — 用 Pump bonding curve program (`6EF8rr...`)
2. **毕业** → 迁移到 **Pump AMM** (`pAMMBay6...`)

如果 `fill-pools.js` 在代币毕业前或迁移期跑过,tokenRegistry 里的 `pool_address` / `pool_base_vault` / `pool_quote_vault` 可能指向:
- bonding curve 时期的账户
- 早期 Pump AMM 池(代币又迁移过)
- 完全无关的账户(Helius Enhanced API 历史数据错位)

**后果**:
- LaserStream 按错的 vault 过滤 tx → DumpDetector 永远收不到该代币的成交
- **整个流程静默失败,没有任何日志/报错**
- 你以为系统在监控这个代币,实际上完全没在听

### 实战发现路径

用户 (波哥) 发现 ser 这个币长期没信号:
1. 手动查 ser 的真实 Pump AMM 池子地址 vs tokenRegistry 里的地址 → **不一样**
2. ser 的 tokenRegistry 填的是旧的 bonding curve 池子
3. 推测: **其他长期监控的毕业币可能都有类似问题**

这就是为什么这版要做。

---

## ✅ v3.17.18 修复内容

### 1. 新增 `scripts/verify-pools.js`

对每个代币做 3 项链上校验:

```javascript
// a) pool_address 必须是 Pump AMM PDA
const pa = await getAccountInfo(pool_address);
if (pa.owner !== PUMP_AMM_PROGRAM) → broken

// b) pool_base_vault 必须是 SPL Token Account,mint 字段 == 代币 mint
const bv = await getAccountInfo(pool_base_vault);
if (bv.data.parsed.info.mint !== mint) → broken

// c) pool_quote_vault 必须是 SPL Token Account,mint 字段 == WSOL
const qv = await getAccountInfo(pool_quote_vault);
if (qv.data.parsed.info.mint !== WSOL) → broken
```

输出示例:

```
[verify-pools] checking 47 tokens (mode: REPORT ONLY)

[verify-pools] fetching 141 accounts via RPC...
  ✅ BONK         OK
  ❌ ser          WRONG — pool_address owner=6EF8rr.. ≠ Pump AMM
  🟡 NEWCOIN      STILL ON BONDING CURVE — owner=6EF8rr..(BondingCurve)
  ✅ WIF          OK
  ⏳ FRESH        no pool info (not graduated yet?) — skip
  ❌ LIFE         WRONG — pool_base_vault mint=A1B2C3.. ≠ token mint X9Y8Z7..
  ...

──────────────────────────────────────────
Total: 47
  ✅ OK:                     38
  ⏳ no pool (not graduated): 3
  🟡 still on bonding curve:  4
  ❌ WRONG pool address:      2
──────────────────────────────────────────

⚠️  Found 6 tokens with broken pool info.
    Re-run with --fix to attempt repair.
    Tokens still on bonding curve will be skipped (not graduated yet).
```

### 2. `PoolFinder` 增强 — 链上 owner 验证

`fill-pools.js` 用的 PoolFinder 之前只看 Helius Enhanced API 的历史交易,可能选错池子。新增二次验证:

```javascript
// 选出候选池后,RPC getAccountInfo 确认:
//   - pool_address.owner == Pump AMM program
//   - pool_base_vault 是 SPL Token Account 且 mint 字段 == 代币 mint
// 通不过验证就返回 null,而不是返回错的池子
```

同时把 PoolFinder 拉取的最近交易数从 15 → 50,降低毕业初期混合 bonding curve / Pump AMM 数据时选错池子的概率。

### 3. 新增 npm scripts

```bash
npm run verify-pools         # 只检查,不修改
npm run verify-pools:fix     # 检查并自动修复错的
```

---

## 📋 升级后必须做的事

### Step 1: 升级到 v3.17.18

```bash
cd ~/dump-sniper
git pull
npm install --production
```

### Step 2: 检查所有代币的池子地址

```bash
npm run verify-pools
```

**这一步非常重要**。如果输出里有 ❌ WRONG 的代币,说明你之前一直在漏信号。

### Step 3: 修复

```bash
npm run verify-pools:fix
```

修复完后**必须重启 dump-sniper**(否则用的还是旧的 tokenRegistry cache):

```bash
sudo systemctl restart dump-sniper
journalctl -u dump-sniper -f
```

### Step 4: 加入定时检查(强烈推荐)

代币池子地址可能在你不知道的时候变化(代币又一次迁移、Helius 数据漂移等)。建议每天凌晨自动检查:

```bash
crontab -e

# 加这一行,每天凌晨 6 点检查(只 report,不自动修)
0 6 * * *  cd /home/sniper/dump-sniper && /usr/bin/npm run verify-pools >> logs/verify-pools.log 2>&1
```

如果 cron 邮件提醒看到 ❌ WRONG,手动跑 `npm run verify-pools:fix` 并重启。

---

## 🔬 跟之前各版本的对比

| 版本 | 主要修复 |
|---|---|
| v3.17.13 (handoff) | 实战出问题的基线 |
| v3.17.16 | 删 DumpDetector 500ms 强制延迟、EMERGENCY_STOP 5min→30s、WATCHDOG 接刀保护、重建丢失的 TokenRegistry/TradeLogger |
| v3.17.17 | SS pre-warm (提前 1 slot)、RSI 重新设计 (peak 模式,off 默认) |
| **v3.17.18** | **Pool 地址校验(防静默漏信号)、PoolFinder 链上验证** |

---

## ⚠️ 注意事项

1. **跑 `npm run verify-pools` 会消耗 RPC 配额**: 每个代币要 1-3 次 `getMultipleAccounts` 调用,50 个代币约 150 次 RPC。Helius Business 50 RPS 限额下能秒完。

2. **`--fix` 不能 100% 修好**:
   - 代币还在 bonding curve(没毕业)→ 跳过,无法修
   - PoolFinder 在 Helius Enhanced API 找不到 Pump AMM 历史交易 → 报错,继续等代币有 Pump AMM 成交后再试
   - 代币在 Pump AMM **之外**的 DEX(Raydium/Meteora 等)→ 当前 PoolFinder 不支持,需要扩展

3. **修复后必须重启**: tokenRegistry 在内存 cache 里,SQLite 改了但进程不重新读。

4. **bonding curve 阶段的代币不监控**: 这是设计 — dump-sniper 是为 Pump AMM 设计的,bonding curve 阶段的曲线机制不同,砸盘检测逻辑不适用。等代币毕业了再 verify-pools 修一下。
