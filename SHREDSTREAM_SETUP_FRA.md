# ShredStream.com 法兰克福部署 — 极简清单

> 适用场景: 你已经在 shredstream.com 订阅了 **Frankfurt** region,服务器也在法兰克福
> 时间: 5-10 分钟

---

## ✅ 你应该已经有的

- [x] shredstream.com 账户(已订阅 Frankfurt region)
- [x] 服务器在法兰克福(Hetzner / OVH / Vultr 等)
- [x] dump-sniper v3.17.17 已经在跑(或准备部署)

---

## Step 1: shredstream.com Dashboard

登录 https://www.shredstream.com/zh/dashboard,在你的 Frankfurt stream 设置里:

1. **Server IP**: 填你的**服务器公网 IPv4 地址**(不是私网/内网 IP)
   - 检查方法: 在服务器上跑 `curl ifconfig.me` 拿到的就是
   - ⚠️ 如果填错了,shred 会发到错的地方,你这边收不到任何数据
2. **UDP Port**: 选一个你服务器没被占用的端口,比如 **8001**(默认值就行)
3. 确认 **Status = Active**

---

## Step 2: 服务器系统调优 (一次性)

```bash
# 1. UDP buffer 必须调到 25 MB (默认 256 KB 会丢 shreds)
sudo sysctl -w net.core.rmem_max=26214400
sudo sysctl -w net.core.rmem_default=26214400

# 2. 跨重启持久化
echo 'net.core.rmem_max=26214400'     | sudo tee -a /etc/sysctl.conf
echo 'net.core.rmem_default=26214400' | sudo tee -a /etc/sysctl.conf

# 3. 验证 — 输出应该是 26214400
sysctl net.core.rmem_max net.core.rmem_default
```

---

## Step 3: 防火墙开放 UDP 8001

```bash
# UFW (Ubuntu / Debian 默认)
sudo ufw allow 8001/udp
sudo ufw status

# 如果用 iptables
sudo iptables -A INPUT -p udp --dport 8001 -j ACCEPT
sudo netfilter-persistent save  # 持久化
```

> ⚠️ 如果你的 VPS 商家有「安全组」(Hetzner Cloud Firewall / AWS / GCP / OVH 公共云),
> **还要在控制台再开一次** UDP 8001 入站规则。

---

## Step 4: dump-sniper .env

```bash
cd ~/dump-sniper
vim .env

# 添加(或修改):
SHREDSTREAM_PORT=8001         # 跟 dashboard 一致
SS_PREWARM_MIN_QUOTE_SOL=0.5  # 默认值,适合大多数策略
SS_PREWARM_DEDUP_MS=1000      # 默认值
SS_PREWARM_DEBUG=true         # 上线先开 true 看 prewarm 日志,稳定后改 false
```

---

## Step 5: 重启 dump-sniper

```bash
sudo systemctl restart dump-sniper
journalctl -u dump-sniper -f
```

**成功的话日志应该出现这些行**(按顺序):

```
[TickStream:SS] ShredStream enabled on UDP port 8001
[TickStream:SS] ✓ net.core.rmem_max=25.0 MB (≥ 25 MB required)
[TickStream:SS] bound to UDP 8001
[TickStream:SS] 🔥 prewarm: <symbol> min_quote_out=18.42 SOL slot=348234567 sig=4xQ8..
[main] 🔥 SS pre-warm → refresh pool ABCD.. (<symbol>, min_quote=18.42 SOL)
```

如果第一行没有出现 `✓ net.core.rmem_max=25.0 MB`,sysctl 没生效,回 Step 2 重做。

---

## Step 6: 30 分钟后验证效果

```bash
npm run ss-stats
```

应该看到类似输出:

```
SS_lead_median_ms: 65       # SS 平均比 LaserStream 早 65ms 到
SS_lead_p95_ms: 180         # 95% 的 SS 信号在 180ms 内领先
ssFirstCount: 4732          # SS 比 LS 先到的次数
lsFirstCount: 1203          # LS 比 SS 先到的次数 (法兰克福对法兰克福,SS 应该 70%+ 先到)
```

法兰克福对法兰克福的预期表现:
- **SS_lead_median_ms ≥ 50ms** → 配置正确
- **SS_lead_median_ms < 30ms** → 网络配置有问题,看下面 troubleshooting
- **ssFirstCount / lsFirstCount > 2.0** → 配置正确(SS 70%+ 先到)

---

## Step 7: 端到端延迟对比

跑 1 小时后,在日志里 grep `[main] ⏱` 看延迟分布:

```bash
journalctl -u dump-sniper --since "1 hour ago" | grep '\[main\] ⏱' | tail -100
```

每条形如:
```
[main] ⏱  BONK latency: signal→BUY=23ms dumpTs→BUY=287ms (buy.latency=82ms, state=8ms, send=51ms)
```

**关键指标**: `state=` 这个数字。
- **未开 SS 时**: 通常 `state=80-150ms`(cache miss,RPC 拉)
- **SS 工作正常**: `state=5-15ms`(cache hit ✓)

如果你看到 90% 以上的 BUY 都是 `state ≤ 15ms`,**SS Pre-warm 在干活,降本了 80-150ms**。

---

## 🐛 Troubleshooting

### 没看到任何 `[TickStream:SS]` 日志
- 检查 `.env` 里 `SHREDSTREAM_PORT` 是否设置且 ≥ 1
- 检查 `shredstream` npm 包是否装上: `ls node_modules/shredstream`
- 没装的话: `npm install shredstream`

### `bind failed: EADDRINUSE`
- 8001 端口被别的程序占了。换个端口: `SHREDSTREAM_PORT=8002`,同步改 dashboard 和防火墙

### 看到 `bound to UDP` 但没有 prewarm 日志
- 用 `nc -u -l 8001` 从另一台机器测端口能不能通:
  ```bash
  # 服务器 A (dump-sniper 暂停):
  sudo systemctl stop dump-sniper
  nc -u -l 8001
  # 服务器 B (任何能 ping 通服务器 A 的机器):
  echo "test" | nc -u <服务器A公网IP> 8001
  # 服务器 A 看到 "test" → 端口通,防火墙 OK
  ```
- 检查 dashboard 里 Server IP **就是你 `curl ifconfig.me` 拿到的那个公网 IP**
- 检查 dashboard 显示 **Status = Active**

### `rmem_max` 调不上去
- 某些 VPS(LXC 容器)不允许调 sysctl。这种 VPS **不适合跑 ShredStream**
- 改用 KVM/裸金属的 VPS(Hetzner Cloud / OVH / Vultr 都是 KVM)

### SS_lead_median_ms 很低(< 30ms)
- shredstream.com Frankfurt 节点跟你的 VPS 不在同一数据中心
- shredstream.com 用的 Frankfurt 节点位置 → 让客服告诉你(Discord 或 Telegram)
- Hetzner Falkenstein/Helsinki 不算法兰克福(物理距离 ~100km,延迟 +5-10ms)
- Hetzner FSN1/NBG1 都不是法兰克福。**真正法兰克福**: Hetzner 没有,选 OVH FRA / Vultr FRA / Cherry Servers FRA
- 检查 traceroute: `traceroute <shredstream sender ip>` 应该 ≤ 5 跳, ≤ 5ms

---

## 🎯 性能预期(法兰克福对法兰克福)

| 指标 | 预期值 |
|---|---|
| Network latency (你 ↔ shredstream sender) | < 2ms (同城) |
| SS 比 LaserStream median 领先 | 50-150ms |
| BUY 时 PoolStateCache hit rate | 85-95% |
| BUY `state=` 延迟 (cache hit) | 5-15ms |
| BUY `state=` 延迟 (cache miss, 旧链路) | 80-150ms |
| **总体降本** | **~80-100ms per BUY ≈ 提前 1/4 slot** |

不要期待「同 slot 必中」—— 即使法兰克福对法兰克福,从「leader 把 tx 编进 shred」到「你的 BUY tx 进入下个 leader 接收队列」最少 200-400ms,等于「砸单 +1 slot」是物理极限。

---

## ⚠️ shredstream.com 的成本回收门槛

$79/天 = ~月 $2370 = ~16 SOL/月。

要 SS Pre-warm 值这个钱,你的 dump-sniper 每月得多赚 16+ SOL。

简单算账:
- 每天平均 50 笔 BUY
- SS Pre-warm 每笔节省 80ms ≈ 0.2 slot
- 假设有 30% 的 BUY 因此抓到更好的 entry,平均改善 PnL 0.3% per trade
- 每笔 0.05 SOL 仓位 × 0.3% × 50 笔/天 × 30 天 = 0.225 SOL/月

按这个估算 **不够回本**,需要至少 200+ 笔/天才行。

**建议**: 先用 shredstream.com **试用 3 小时**看实际 lead time 和 cache hit rate,再决定续费。
