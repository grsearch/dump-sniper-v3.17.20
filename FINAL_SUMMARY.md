# 完整变更总览 (v3.17.13 handoff → v3.17.18)

> 整个会话所做工作的最终交付清单。本文档可作为你回头复查、向团队同步、未来 onboarding 新机器的参考。

---

## 🎯 解决了什么核心问题

| 你最初的诉求 | 解决了吗 | 在哪个版本 |
|---|---|---|
| 「**突然改坏了,不紧跟着大砸单买入**」 | ✅ 是 | v3.17.16 (删 500ms 假等待) |
| 「**想做到同 slot 抢入**」 | 🟡 物理极限+1 slot,SS Pre-warm 省 80-150ms | v3.17.17 |
| 「WATCHDOG_EXIT 接刀大亏」 | ✅ 是 | v3.17.16 (grace + max loss) |
| 「RSI 数据不准」 | ✅ 是,但发现 RSI 跟策略本质矛盾,默认关 | v3.17.17 |
| 「需要打包上 GitHub 部署新服务器」 | ✅ 是 | v3.17.16+ (补回缺失的 TokenRegistry/TradeLogger + QUICKSTART) |
| 「shredstream.com 的对接」 | ✅ 是 | v3.17.17 (法兰克福对法兰克福极简部署) |
| 「池子地址漂移导致静默漏信号」 | ✅ 是 | v3.17.18 (verify-pools + PoolFinder on-chain verify) |

---

## 📦 三个版本的具体修复

### v3.17.16 — FAST-PATH 紧急修复

| # | 修复 | 文件 |
|---|---|---|
| 1 | 🔴 **删除 DumpDetector 500ms 强制延迟** — "不紧跟着大砸单买入"的元凶 | `src/core/DumpDetector.js` |
| 2 | 🔴 EMERGENCY_STOP grace 5min → 30s | `src/core/PositionManager.js` |
| 3 | 🔴 WATCHDOG 加 grace + 接刀保护(避免 5/18 那天 -4.16 SOL 的接刀亏) | `src/core/TokenWatchdog.js` |
| 4 | 🆕 端到端延迟日志 `[main] ⏱ XXX latency: signal→BUY=...` | `src/core/SignalEngine.js`, `src/index.js` |
| 5 | 🛠 重建 handoff 包遗漏的 SQLite 持久化层 | `src/data/TokenRegistry.js`, `src/data/TradeLogger.js` (新增) |

**预期效果**: 延迟 800-1300ms → 250-400ms,WATCHDOG_EXIT 笔数 25/天 → ≤5/天

### v3.17.17 — ShredStream Pre-warm + RSI 重新设计

| # | 修复 | 文件 |
|---|---|---|
| 6 | 🆕 SS Pre-warm:解析 sell instruction discriminator,提前 50-200ms 启动 pool state RPC | `src/core/TickStream.js` |
| 7 | 🆕 UDP buffer 自检(25MB),不足时日志 warning | `src/core/TickStream.js` |
| 8 | 🆕 priceTick 携带 volume 信息让 RSI 能做 volume-weighted | `src/core/DumpDetector.js` |
| 9 | 🆕 RsiCalculator 模块(Wilder + 1s/5s 双时间尺度) | `src/core/RsiCalculator.js` (新增) |
| 10 | 🆕 RSI peak 模式(只拦山顶假砸盘,**默认禁用**) | `src/core/SignalEngine.js` |
| ❌ | 撤回 RSI slope 模式(跟 sniper 策略本质矛盾,实战 LIFE/FeliAIM/NEXF 全被误拒) | (保留代码但不推荐) |

**预期效果**: SS 工作时 cache hit rate 85-95%,BUY 时省 80-150ms ≈ 提前 1/4 slot

### v3.17.18 — Pool 地址校验

| # | 修复 | 文件 |
|---|---|---|
| 11 | 🆕 verify-pools 脚本 — 3 项链上校验(owner、base_vault mint、quote_vault mint) | `scripts/verify-pools.js` (新增) |
| 12 | 🔧 PoolFinder 加 RPC owner 验证,防止再次写入错的池子 | `src/utils/poolFinder.js` |
| 13 | 🔧 PoolFinder 拉取的最近交易数 15 → 50,提高选对池子的概率 | `src/utils/poolFinder.js` |

**预期效果**: 修掉「池子错 → 静默漏所有信号」的隐藏故障,可能让原来沉默的代币突然开始有信号

---

## 🚀 新服务器从零部署 — 一行命令总结

```bash
# 1. 拿代码
git clone git@github.com:<你的账号>/dump-sniper.git
cd dump-sniper

# 2. 装依赖
npm install --production

# 3. 配置
cp .env.example .env
chmod 600 .env
vim .env
# 必填: HELIUS_API_KEY, HELIUS_RPC_URL, WALLET_PRIVATE_KEY_BS58, BIRDEYE_API_KEY
# 必填: DRY_RUN=true (先跑测试再切 LIVE)

# 4. 调 UDP buffer (ShredStream 需要)
sudo sysctl -w net.core.rmem_max=26214400
sudo sysctl -w net.core.rmem_default=26214400
echo 'net.core.rmem_max=26214400'     | sudo tee -a /etc/sysctl.conf
echo 'net.core.rmem_default=26214400' | sudo tee -a /etc/sysctl.conf

# 5. systemd
sudo cp deploy/dump-sniper.service /etc/systemd/system/
sudo vim /etc/systemd/system/dump-sniper.service   # 改 User= WorkingDirectory=
sudo systemctl daemon-reload
sudo systemctl enable --now dump-sniper

# 6. 加监控代币
curl -X POST http://localhost:3001/api/tokens \
  -H "Content-Type: application/json" \
  -d '{"address":"DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263","symbol":"BONK"}'

# 7. 🚨 必做 — 校验所有池子地址
npm run verify-pools
# 看到 ❌ WRONG 的:
npm run verify-pools:fix
sudo systemctl restart dump-sniper

# 8. cron 每天自动校验
crontab -e
# 加: 0 6 * * *  cd ~/dump-sniper && /usr/bin/npm run verify-pools >> logs/verify-pools.log 2>&1

# 9. (可选) shredstream.com 法兰克福对法兰克福
# 详见 SHREDSTREAM_SETUP_FRA.md
```

---

## 📊 验证升级是否真的有效 — 6 项指标

部署 v3.17.18 跑 24 小时后,跑 `npm run analyze` 看这 6 项:

### 1. 「不紧跟着大砸单」是否修好
日志 grep `[main] ⏱`,看 `dumpTs→BUY` 中位数:
- ❌ > 1000ms — v3.17.16 没生效,检查代码版本
- 🟡 600-1000ms — 在工作但偏慢,可能是 LaserStream region 选错
- ✅ ≤ 600ms — 正常
- ✅✅ ≤ 400ms — SS Pre-warm 也在工作

### 2. WATCHDOG_EXIT 是否大幅减少
`npm run analyze` 看每日报告,WATCHDOG_EXIT 行:
- ❌ 还是 20+/天 — v3.17.16 没生效
- 🟡 5-15/天 — 部分生效,看每笔 PnL 是否还是 -50% 量级
- ✅ ≤ 5/天 — 修好了

### 3. EMERGENCY_STOP 是否在工作
- ❌ < 5/天 — 没生效或 30s grace 还是太长
- ✅ 10-30/天 — 在工作(替代了原来的 WATCHDOG_EXIT)
- ⚠️ > 50/天 — 阈值可能太严,看每笔损失百分比

### 4. 池子地址校验通过率
```bash
npm run verify-pools
```
看 ❌ WRONG 数量:
- 0 — 完美
- 1-5 — 正常,跑 `verify-pools:fix` 后重启
- 10+ — 之前漏信号严重,修完后会发现监控覆盖率大涨

### 5. 总 PnL 是否转正
5/18 那天数据 -3.62 SOL/天。修完后预期:
- ✅ +0.5 ~ +2 SOL/天 (砸盘信号准,反弹策略稳定)
- ⚠️ ±0.5 SOL/天 — 还在调,看 RSI 是否开了 slope 等错误模式
- ❌ < -1 SOL/天 — 可能砸盘信号根本不工作,检查 verify-pools 和日志

### 6. SS Pre-warm hit rate (如果开了 SHREDSTREAM)
`npm run ss-stats`:
- `SS_lead_median_ms ≥ 50ms` + `ssFirstCount/lsFirstCount > 2.0` — 配置对
- 否则:region 配错,看 SHREDSTREAM_SETUP_FRA.md 排查

---

## 🛡️ 安全清单

部署前/部署后,务必逐项检查:

- [ ] `.env` 文件权限 600 `chmod 600 .env`
- [ ] `.gitignore` 包含 `.env`、`*.db`、`logs/`、`reports/*.md`
- [ ] dashboard 端口 3001 **不暴露公网**,用 SSH tunnel
- [ ] SSH 用 key 不用密码,禁用 root 登录
- [ ] 服务器装 fail2ban
- [ ] **已 revoke 之前在 CHANGES.md 泄漏的两个 AllenHark sk_live keys**
- [ ] 钱包余额限制在「愿意完全损失」的范围(memecoin 任何时候可能 rug)
- [ ] daily reports 备份到异地

---

## ⏭️ 等数据后才能决定的下一步

按优先级:

### 🔴 P0 — 必做(现在)
- 在 GitHub 推 v3.17.18 (.env 已 gitignore,API keys 已脱敏)
- 新服务器部署 + DRY_RUN 24h
- 跑 `npm run verify-pools` 看池子状态

### 🟡 P1 — 看数据决定(24h 后)
- **如果 verify-pools 修了不少 ❌**: 等 24h 再 verify 一次,确认池子地址稳定(没有又被代币迁移搞乱)
- **如果 Jupiter 路由 SER-NOTIN 还很多**: 我做 `_parseInnerCpiFallback` 解析深层 CPI
- **如果 SS Pre-warm 没生效**: 帮你做 SS shred 解码的 traceroute 排查脚本
- **如果总 PnL 还是负的但 WATCHDOG_EXIT 已经降下来**: 可能是 size/impact 阈值需要调,做一个「砸盘信号事后分析」脚本(对每个 BUY 看后续 30s 价格走势,看什么阈值组合 PnL 最优)

### 🟢 P2 — 长期演进(1-2 周后)
- ❓ 池子余额监听架构(替代 tx 监听,真正所有路由的所有砸盘都能抓)— 需要先评估 Helius 的账户订阅成本
- ❓ Jito ShredStream 自建 proxy(替代 shredstream.com $79/天,如果 BUY 频率 > 200/天值)
- ❓ Multi-region BUY 提交(目前 Sender 多 region race,但实际有效用了几个 region 没验证)

### ❄️ P3 — 不建议做
- ❌ 恢复 RSI slope 模式 — 已验证跟策略本质矛盾
- ❌ "同 slot 必中"目标 — 物理上需要自跑 staked validator,投入产出比不合理
- ❌ 接入更多 DEX(Raydium/Meteora 等)— 当前 Pump AMM 已经覆盖目标市场

---

## 📁 文件交付清单

所有文件都在 `dump-sniper-v3.17.18-full.zip` (272 KB):

```
dump-sniper/
├── README.md                       ← 项目说明
├── QUICKSTART.md                   ← 部署清单
├── UPGRADE_v3.17.16.md             ← FAST-PATH 修复说明
├── UPGRADE_v3.17.17.md             ← SS + RSI 说明
├── UPGRADE_v3.17.18.md             ← Pool 校验说明
├── SHREDSTREAM_SETUP_FRA.md        ← 法兰克福 SS 部署清单
├── CHANGES.md                      ← 历史变更(已脱敏)
├── DEPLOY.md                       ← 详细部署
├── .env.example                    ← 配置模板(含 v3.17.16/17/18 所有参数)
├── .gitignore                      ← 已加强,防 secret 上 GitHub
├── package.json                    ← 含 verify-pools / verify-pools:fix
├── deploy/                         ← systemd / logrotate
├── data/.gitkeep                   ← SQLite DB 目录
├── logs/.gitkeep                   ← 日志目录
├── reports/.gitkeep                ← 报告目录
├── docs/legacy/                    ← 历史 UPGRADE 文档归档
├── scripts/
│   ├── analyze.js
│   ├── fill-pools.js
│   ├── verify-pools.js             ← 🆕 v3.17.18 新增
│   ├── health.js / strategy-analyze.js / ... (其他)
└── src/
    ├── index.js                    ← 主入口
    ├── config.js
    ├── core/
    │   ├── DumpDetector.js         ← v3.17.16/17 修改
    │   ├── Executor.js
    │   ├── PoolStateCache.js
    │   ├── PositionManager.js      ← v3.17.16 修改
    │   ├── PriceTracker.js
    │   ├── RsiCalculator.js        ← 🆕 v3.17.17 新增
    │   ├── SignalEngine.js         ← v3.17.16/17 修改
    │   ├── TickStream.js           ← v3.17.17 修改(SS + UDP check)
    │   └── TokenWatchdog.js        ← v3.17.16 修改
    ├── data/
    │   ├── TokenRegistry.js        ← 🆕 v3.17.16 重建
    │   └── TradeLogger.js          ← 🆕 v3.17.16 重建
    ├── monitor/HealthMonitor.js / AlertChecker.js
    ├── reports/DailyReport.js
    ├── server/server.js
    └── utils/
        ├── poolFinder.js           ← v3.17.18 修改
        ├── priorityFee.js / tokenMeta.js / ...
```

---

## 🤝 我能继续帮你做的事

跑完 24h 数据,把以下任何一项的实际数字发我,我帮你下一步:

1. `npm run verify-pools` 的输出
2. `npm run analyze` 的最近一天总览
3. `[main] ⏱` 日志的 10-20 条样本
4. `npm run ss-stats`(如果开了 SS)
5. 哪个具体场景遗漏了 / 不符合预期

不发也没问题,你按 QUICKSTART 步骤跑,有问题随时回来问。
