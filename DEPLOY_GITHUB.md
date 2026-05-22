# 部署指南 (GitHub → 服务器全新安装)

本文件是「上传 GitHub 后在服务器重装」的最短路径。详细说明见 `DEPLOY.md`。

## 一、上传到 GitHub

在本地解压后的项目目录里：

```bash
cd dump-sniper
git init
git add .
git commit -m "dump-sniper v3.17.20"
git branch -M main
git remote add origin git@github.com:<你的用户名>/<仓库名>.git
git push -u origin main
```

> `.gitignore` 已经配置好：**不会**上传 `.env`、`node_modules/`、数据库、日志、reports。
> 你的密钥（`WALLET_PRIVATE_KEY_BS58` 等）只存在服务器的 `.env` 里，不进 git。
> 建议仓库设为 **Private**。

## 二、服务器全新安装

```bash
# 1. 拉代码
git clone git@github.com:<你的用户名>/<仓库名>.git
cd dump-sniper

# 2. 一键安装（装依赖 + 配 systemd + logrotate），默认装到 /opt/dump-sniper
sudo bash deploy/install.sh
# 自定义路径/用户：sudo SERVICE_USER=ubuntu bash deploy/install.sh /opt/dump-sniper

# 3. 配置 .env（关键）
sudo -u ubuntu cp /opt/dump-sniper/.env.example /opt/dump-sniper/.env
sudo -u ubuntu vim /opt/dump-sniper/.env
```

`.env` **必填**：
- `HELIUS_API_KEY`、`HELIUS_RPC_URL`、`HELIUS_LASERSTREAM_ENDPOINT(S)`、`HELIUS_LASERSTREAM_TOKEN`
- `BIRDEYE_API_KEY`
- `WALLET_PRIVATE_KEY_BS58`（LIVE 模式才需要）

本版关键默认值（已在 `.env.example` 写好，按需调整）：
- `DRY_RUN=true` ← **先保持 true 跑 24h 验证，再切 LIVE**
- `MIN_SELL_SOL=8` `MIN_PRICE_IMPACT_PCT=15`
- `TAKE_PROFIT_PCT=10`（固定止盈，立即卖）`TRAILING_ACTIVATE_PCT=8` `TRAILING_DRAWDOWN_PCT=3`
- `MIN_FDV_USD=20000` `MIN_LP_SOL=5000`（15s 巡检自动移除）`MAX_WATCH_DURATION_MS=0`（不启用 6h 退出）
- `COMPETITOR_WALLETS=...`（已内置你的两个地址）`COMPETITOR_FOLLOW_SELL=false`（先只记录分析）

```bash
# 4. 启动
sudo systemctl start dump-sniper
sudo systemctl enable dump-sniper        # 开机自启

# 5. 看状态 / 日志
sudo systemctl status dump-sniper
sudo journalctl -u dump-sniper -f

# 6. Dashboard
#   http://<服务器IP>:3001
```

## 三、验证本版改动生效

启动日志应看到（banner）：
```
TP: +10% (immediate, no confirm)
Trailing: arm at +8% / drawdown 3% (priority: TP > trailing)
Watchdog: FDV>=$20000, LP>=5000 SOL (15s check)
Add-on: disabled (one position per mint)
```

竞争对手分析（被追踪钱包在你监控的币上交易时）：
```
[CompetitorTracker] 🟢 BSHdFz.. BUY XXX 22.50 SOL @ ... [trigger: maxSell=.. impact=.. poolLP=..]
[CompetitorTracker] 🔬 entry(n=..): trigger sell ../../.. SOL, impact ../../..%, ...
```
- 进场阈值分析：`GET http://<服务器IP>:3001/api/competitors`
- 单钱包明细：`GET /api/competitors/<wallet>/entry-stats`

## 四、更新（以后改了代码再部署）

```bash
cd /opt/dump-sniper
sudo systemctl stop dump-sniper
sudo -u ubuntu git pull
sudo -u ubuntu npm install --omit=dev    # 如有依赖变化
sudo systemctl start dump-sniper
```
数据库 schema 升级是自动的（`competitor_trades` 等新列用 `ALTER TABLE` 兼容旧库）。

## 五、可选：导入旧数据库

如果想保留旧的监控列表/历史，把旧 `data/sniper.db` 拷到新机器的
`/opt/dump-sniper/data/sniper.db`。本版有两道防签名串保护会自动处理旧库里可能存在的
重复 pool_address（买入前校验 base_mint，不匹配直接跳过）。也可手动跑一次：
```bash
cd /opt/dump-sniper && npm run verify-pools        # 只报告
cd /opt/dump-sniper && npm run verify-pools:fix    # 自动修
```

---

完整改动说明见 `UPGRADE_v3.17.20.md`，详细运维见 `DEPLOY.md`。
