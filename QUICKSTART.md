# 新服务器从零部署 (Ubuntu 22.04 / 24.04)

> 本指南适用于:刚拿到一台空白 VPS,从克隆 GitHub repo 到跑起来的全过程。
> 详细配置参数见 `DEPLOY.md`,本文只覆盖最关键路径。

---

## 0. 服务器选型建议

**必须**:Helius LaserStream 在 `fra` (法兰克福), `tyo` (东京), `ewr` (新泽西) 三个区域,你的 VPS **必须**和某一个 region 在同一数据中心或邻近城市,否则单 LaserStream 推送延迟就 80-300ms。

| 推荐 region | 推荐 VPS 提供商 | 实测 LaserStream 延迟 |
|---|---|---|
| Helius `fra` | Hetzner Falkenstein/Helsinki, OVH Frankfurt | 5-30ms |
| Helius `tyo` | Vultr Tokyo, OVH Singapore | 8-40ms |
| Helius `ewr` | Vultr/DigitalOcean NYC | 6-25ms |

最低规格:**2 vCPU / 4GB RAM / 50GB SSD**,Node.js 22+。

---

## 1. 系统初始化

```bash
# 以 root 登录后,先建一个普通用户
adduser sniper
usermod -aG sudo sniper
su - sniper

# 装基础工具
sudo apt update && sudo apt upgrade -y
sudo apt install -y curl git build-essential python3 sqlite3

# 装 Node.js 22 (LTS)
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
node -v   # 应该 ≥ 22.x
npm -v
```

---

## 2. 克隆仓库 + 装依赖

```bash
cd ~
# 把 dump-sniper push 到你自己的 private GitHub repo,然后:
git clone git@github.com:<your-username>/dump-sniper.git
cd dump-sniper

# 装依赖。better-sqlite3 会编译 native module,大约 1-2 分钟
npm install --production

# 验证关键包
node -e "require('better-sqlite3'); console.log('sqlite OK')"
node -e "require('@triton-one/yellowstone-grpc'); console.log('laserstream OK')"
node -e "require('@pump-fun/pump-swap-sdk'); console.log('pump sdk OK')"
```

如果 better-sqlite3 编译失败,通常是缺 `build-essential` 或 `python3`,装上重试。

---

## 3. 配置 .env

```bash
cp .env.example .env
chmod 600 .env   # 重要 — 含私钥
vim .env
```

**最少必须填**:

```bash
# === Helius (RPC + LaserStream + Sender) ===
HELIUS_API_KEY=xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
HELIUS_RPC_URL=https://mainnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}
# v3.17.x: 多 region LaserStream 同时订阅,取最早到的 tx (race)
HELIUS_LASERSTREAM_ENDPOINTS=fra,tyo,ewr
# Sender 也可以多 region (BUY 提交时三路并发,留最快的)
HELIUS_SENDER_ENDPOINTS=fra,tyo,ewr

# === Birdeye (FDV/LP 数据,token watchdog 用) ===
BIRDEYE_API_KEY=xxxxxxxxxxxxxxxxxx

# === 钱包 (base58 私钥) ===
WALLET_PRIVATE_KEY_BS58=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx

# === 关键!上线前先 DRY_RUN ===
DRY_RUN=true
```

**v3.17.16 新增/变更的关键参数** (其他保持 .env.example 默认即可):

```bash
# v3.17.16 紧急修复关键参数 — 全部保持默认即可
EMERGENCY_STOP_GRACE_MS=30000      # 旧版默认 300000 (5min) → 现在 30s
WATCHDOG_GRACE_MS=60000            # 新参数 — 让 emergency_stop 优先
WATCHDOG_MAX_LOSS_PCT=-50          # 新参数 — 跌透不卖,避免接刀
MAX_SIGNAL_SLOT_GAP=10             # 旧 20 → 现在 10 (~4s)
DUMP_SIGNAL_DEBUG=false            # 上线前先开 true 验证延迟,稳定后关掉

# 性能调优 (可选)
POOL_STATE_REFRESH_MS=3000         # 旧默认 5000,调到 3000 BUY 时几乎肯定 cache hit
```

---

## 4. 数据库初始化

无需手动建表 — TokenRegistry/TradeLogger 启动时自动建表。但要确保目录可写:

```bash
mkdir -p data logs
chmod 755 data logs
```

---

## 5. DRY_RUN 跑 30 分钟验证

```bash
# 前台跑,观察日志
node src/index.js 2>&1 | tee logs/dryrun-$(date +%Y%m%d).log
```

**必须看到的关键日志行**:

```
[main] LaserStream connected: fra
[main] LaserStream connected: tyo
[main] LaserStream connected: ewr
[main] Server listening on http://localhost:3001
[main] Position reconcile: 0 open positions restored
```

**打开 dashboard** 添加几个测试代币:

```bash
# 在另一终端
curl -X POST http://localhost:3001/api/tokens \
  -H "Content-Type: application/json" \
  -d '{"address":"DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263","symbol":"BONK"}'
```

或者打开浏览器 `http://<server-ip>:3001` 在 UI 里加。

### Step 5b: 🚨 必做 — verify-pools 校验所有池子地址

**这步极其重要**。如果你的代币里有任何一个 `pool_address` 不对(常见原因:fill-pools 当时代币还在 bonding curve),LaserStream 就**完全静默地漏掉**那个代币的所有信号 — 没报错、没日志、看起来在跑。

```bash
# 先只检查不修改
npm run verify-pools

# 看到任何 ❌ WRONG 的代币,运行修复
npm run verify-pools:fix

# 修复完一定要重启服务,否则用的还是旧的内存缓存
sudo systemctl restart dump-sniper
```

**强烈建议加 cron 每天检查**:

```bash
crontab -e
# 加这一行,每天凌晨 6 点检查
0 6 * * *  cd /home/sniper/dump-sniper && /usr/bin/npm run verify-pools >> logs/verify-pools.log 2>&1
```

---

**验证「同 slot 抢入」延迟**(`DUMP_SIGNAL_DEBUG=true` 开启):

```
[DumpDetector] 🚨 dump signal (fast-path): XXX sellSol=18.45 impact=15.2% slot=348234567 sig=...
[main] ⏱  XXX latency: signal→BUY=23ms dumpTs→BUY=412ms (buy.latency=87ms, state=11ms, send=51ms)
```

**理想数字**:
- `signal→BUY` ≤ 50ms (内部 0 延迟)
- `dumpTs→BUY` ≤ 600ms (LaserStream 推送+解析+构造+发送)
- `buy.latency` ≤ 150ms

如果 `dumpTs→BUY > 1000ms`,说明 LaserStream 推送慢,换 region 或者跑 `tracert` 看路由。

---

## 6. 切到 LIVE

```bash
# 在 DRY_RUN 验证一切正常后:
vim .env  # 改 DRY_RUN=false

# 钱包至少充值 0.3 SOL (BUY 3 个 0.05 SOL 仓位 + tip + fee 留余量)
# 如果设了 POSITION_SIZE_SOL=0.1,则 ≥ 1 SOL
```

---

## 7. 用 systemd 守护进程

```bash
sudo cp deploy/dump-sniper.service /etc/systemd/system/
# 编辑里面的 User= 和 WorkingDirectory= 改成你的
sudo vim /etc/systemd/system/dump-sniper.service

sudo systemctl daemon-reload
sudo systemctl enable dump-sniper
sudo systemctl start dump-sniper

# 查日志
journalctl -u dump-sniper -f
# 或者直接 tail 文件
tail -f ~/dump-sniper/logs/*.log
```

---

## 8. logrotate 防止日志爆盘

```bash
sudo cp deploy/logrotate.conf /etc/logrotate.d/dump-sniper
sudo vim /etc/logrotate.d/dump-sniper  # 改路径
```

---

## 9. 防火墙

dashboard 在 3001 端口。**不要直接对公网开放**,通过 SSH tunnel 访问:

```bash
# 在你本地电脑跑:
ssh -L 3001:localhost:3001 sniper@<server-ip>
# 然后浏览器打开 http://localhost:3001
```

或者用 nginx + basic auth 加密保护(看 `DEPLOY.md` 详细方案)。

---

## 10. 升级到下一个版本

```bash
cd ~/dump-sniper
sudo systemctl stop dump-sniper
git fetch && git pull
npm install --production
sudo systemctl start dump-sniper
journalctl -u dump-sniper -f
```

SQLite schema 在启动时自动 `CREATE TABLE IF NOT EXISTS`,但**新增列**需要手动 migrate:

```bash
sqlite3 data/sniper.db
> .schema positions
> ALTER TABLE positions ADD COLUMN new_column_name TEXT;
```

---

## 11. (可选) RSI 过滤 — ⚠️ 默认禁用,且强烈建议保持禁用

v3.17.17 实现的 RSI 模块。**实战分析后发现,RSI 跟 sniper "+1 slot 抢入"策略本质矛盾**:
- 砸盘瞬间 RSI 必然暴跌、slope 必然极负 — 这就是我们想抓的状态
- 任何看 RSI 低位的拒绝逻辑会精确拒掉目标场景
- 真 RUG 的 RSI 跟好砸盘的 RSI 数据特征一样,**RSI 无法区分**

**默认配置就是 `RSI_FILTER=off`,推荐保持不变。**

如果一定要开,只用 `peak` 模式 — 它**只拦截山顶假砸盘**(rsi5s > 92),不影响低位目标场景:

```bash
vim .env
RSI_FILTER=peak      # 兜底模式
RSI_PEAK_MAX=92      # 5s RSI 上限
RSI_DEBUG=true       # 上线先开,看拒绝日志
```

**不要用 `RSI_FILTER=slope`**(旧版「反弹起点」逻辑) — 实战验证它把 LIFE/FeliAIM/NEXF 这种好砸盘全拒了。

---

## 12. (可选) 启用 ShredStream Pre-warm — 提前 1 slot 抢入

v3.17.17 新增。两种 ShredStream 服务商可选:

### 选项 A: shredstream.com (推荐,即开即用)

如果你已经在用 shredstream.com,这是最简单的方式。**项目的 `shredstream@^2.0.0` npm 包就是它官方提供的**,所以**不需要装额外的 proxy**。

```bash
# 1. 在 shredstream.com 选 region (跟你 LaserStream 同区) → 拿到 UDP 端口
# 2. 服务器防火墙开端口:
sudo ufw allow from <SHREDSTREAM_SENDER_IP> to any port <PORT> proto udp
# 3. dump-sniper .env:
echo "SHREDSTREAM_PORT=<PORT>" >> .env
echo "SS_PREWARM_DEBUG=true" >> .env
# 4. 重启
sudo systemctl restart dump-sniper
journalctl -u dump-sniper -f
```

### 选项 B: jito-shredstream-proxy (免费但麻烦)

```bash
# 1. 申请 Jito 白名单 (~24h 审批)
# 2. 装并跑 proxy
cd /opt
sudo git clone https://github.com/jito-foundation/shredstream-proxy.git
cd shredstream-proxy
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
source $HOME/.cargo/env
cargo build --release --bin jito-shredstream-proxy

./target/release/jito-shredstream-proxy shredstream \
  --block-engine-url https://mainnet.block-engine.jito.wtf \
  --auth-keypair /path/to/your/wallet.json \
  --desired-regions fra,tyo,ewr \
  --dest-ip-ports 127.0.0.1:20000

# 3. dump-sniper .env
echo "SHREDSTREAM_PORT=20000" >> .env
```

### 验证(两种选项一样)

成功时日志应该出现:
```
[TickStream:SS] ShredStream enabled on UDP port 8001
[TickStream:SS] 🔥 prewarm: BONK min_quote_out=18.42 SOL slot=348234567 sig=4xQ8...
[main] 🔥 SS pre-warm → refresh pool ABCD.. (BONK, min_quote=18.42 SOL)
```

跑 1 小时后:`npm run ss-stats` 看 SS lead time。预期:P50 ~ 50-150ms,P95 ~ 200-400ms。

---

## 常见问题

### Q1: better-sqlite3 安装失败 "node-gyp: command not found"

```bash
sudo apt install -y build-essential python3
npm rebuild better-sqlite3
```

### Q2: LaserStream 连接失败 "Channel credentials must be a ChannelCredentials object"

`HELIUS_API_KEY` 没填,或者 key 拼错。检查:

```bash
grep HELIUS_API_KEY .env
```

### Q3: 启动时报 "Cannot find module './data/TokenRegistry'"

v3.17.13 之前的 handoff 包确实缺这个文件。本包(v3.17.16)已经重建,如果还报这个错说明你 git pull 失败,确认 `src/data/TokenRegistry.js` 和 `src/data/TradeLogger.js` 都存在。

### Q4: 启动后没有任何砸单触发

1. 确认有添加代币:`curl http://localhost:3001/api/tokens`
2. 确认代币的 `pool_address` 字段不为空(没填的话 `npm run fill-pools` 补)
3. 确认 LaserStream 实际推 tx:在日志找 `[TickStream] tx received` (如果根本没有,说明订阅有问题)

### Q5: 想看历史的统计

```bash
npm run analyze        # 综合分析
npm run strategy       # 策略指标 (TP/trailing/emergency 各自贡献)
npm run latency        # 延迟分析 (signal→BUY 等)
npm run health         # 健康检查
```

报告会按日生成在 `reports/YYYY-MM-DD.md`。

---

## 安全清单

- [ ] `.env` 权限 600,且 `.gitignore` 已包含 `.env`
- [ ] 钱包私钥**只放在 `.env`**,不在任何代码文件
- [ ] dashboard 不暴露到公网(用 SSH tunnel 或 nginx + auth)
- [ ] 服务器开启 fail2ban,SSH 用 key 而非密码
- [ ] 钱包余额不超过你愿意完全损失的金额(memecoin 任何时候可能 rug)
- [ ] 重要的 daily report 备份到异地(rsync 到另一台服务器)
