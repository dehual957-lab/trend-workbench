# VPS 部署手册（Debian / Ubuntu）

> 适用：把 `trend-workbench` 仓库部署到一台境外 Linux VPS，24×7 运行微资金实盘引擎。
> 目标系统：Debian 12/13 或 Ubuntu 22.04/24.04，x86_64，Node.js ≥ 24.14.1。
> 关键前提：VPS 能**直连** `fapi.binance.com` 与 `wss://fstream.binance.com`（境外机房通常满足），
> 且其公网 IP 已加入币安 API Key 白名单、Key 已关闭「允许提现」。

---

## 0. 范围说明：整个仓库都部署，但只有引擎常驻

| 组件 | VPS 上的角色 | 说明 |
| --- | --- | --- |
| `work/trade-engine` | **systemd 常驻服务** | 实盘引擎，唯一 24×7 运行的进程 |
| `work/chan-market` | 只作为源码依赖 | 引擎通过 `../../../chan-market/lib/*` 复用缠论分析；这些文件无外部 npm 依赖 |
| `work/local-workbench` | 不运行 | 桌面打包器（Windows/macOS ZIP），VPS 上不需要 |
| 看板页面 | **systemd 常驻 + SSH 隧道访问** | 只在 `127.0.0.1:43131` 监听；页面新增「实盘引擎」面板，只读引擎账本 |

如果你确实想在 VPS 上看看板，推荐 **SSH 隧道**（不改代码、不暴露端口）：

```bash
ssh -L 43127:127.0.0.1:43127 -N user@your-vps
# 本机浏览器打开 http://127.0.0.1:43127
```

---

## 1. 前置检查清单

- [ ] VPS 公网 IP 固定；已加入币安 API Key 的 IP 白名单（**不要**用会漂移的出口）
- [ ] API Key 仅勾选「允许读取 + 允许合约」，关闭「允许提现」「万向划转」
- [ ] 账户已设为 **单向持仓 + 1× 逐仓**（预检会读，不会改）
- [ ] 账户余额按真实净值算仓（`config/ai-live.json` 的 `equitySource` 已是 `EXCHANGE`）
- [ ] 已记录本机旧实例的 DB（如需延续训练账本）：`work/trade-engine/data/trade-engine.sqlite`
- [ ] 本机不再运行实盘守护进程（避免双实例同时下单）

---

## 2. 安装（一键脚本）

```bash
# 以 root 执行
curl -fsSL https://raw.githubusercontent.com/dehual957-lab/trend-workbench/main/work/trade-engine/deploy/install-vps.sh -o /tmp/install-vps.sh
bash /tmp/install-vps.sh
```

脚本做四件事：装 Node 24 → clone 仓库到 `/opt/trend-workbench` → 安装引擎依赖并建 `trader` 用户/数据目录 → 生成 `.env` 模板与 systemd 单元。**不会自动启动实盘**。

也可以手动：

```bash
git clone https://github.com/dehual957-lab/trend-workbench.git /opt/trend-workbench
cd /opt/trend-workbench/work/trade-engine
npm ci
```

---

## 3. 配置 `.env`（600 权限，绝不入库）

```bash
cd /opt/trend-workbench/work/trade-engine
cp -n .env.example .env
chmod 600 .env
chown trader:trader .env
nano .env
```

必须与下面一致或按实际填写：

```dotenv
TRADE_ENGINE_MODE=LIVE
CONFIRM_LIVE_TRADING=I_UNDERSTAND_THE_RISK

BINANCE_API_KEY=<实盘 Key>
BINANCE_API_SECRET=<实盘 Secret>
BINANCE_FUTURES_BASE_URL=https://fapi.binance.com

# WS 活性信号（默认 stream；日本等地区主网行情流会被静默限制，必须用 wsapi）
BINANCE_WS_MODE=wsapi
BINANCE_FUTURES_WS_API_URL=wss://ws-fapi.binance.com/ws-fapi/v1

# DeepSeek 网关（与本机 .env 保持一致；当前生产使用 Anthropic Messages 协议网关）
DEEPSEEK_API_KEY=<key>
DEEPSEEK_BASE_URL=<与本机一致>
DEEPSEEK_MODEL=<与本机一致>

TRADE_ENGINE_CONFIG=./config/ai-live.json
TRADE_ENGINE_DB_PATH=./data/trade-engine.sqlite
TRADE_ENGINE_LOG_DIR=./logs
```

> **不要**设置 `TRADE_ENGINE_RECONCILE_MS` / `TRADE_ENGINE_WS_STALL_MS` / `BINANCE_HTTP_TIMEOUT_MS` /
> `DEEPSEEK_MAX_TOKENS` / `DEEPSEEK_TIMEOUT_MS` 等测试钩子——LIVE 预检会直接判 FAIL。

从本机迁移账本（可选，保留决策历史与已平仓记录）：

```bash
# 在本机执行
scp work/trade-engine/data/trade-engine.sqlite user@your-vps:/opt/trend-workbench/work/trade-engine/data/
ssh user@your-vps 'chown trader:trader /opt/trend-workbench/work/trade-engine/data/trade-engine.sqlite'
```

---

## 4. 时钟与时区

签名与 `recvWindow` 依赖本机时钟，预检门槛是 **WARN >500ms / FAIL >1000ms**。

```bash
timedatectl set-timezone UTC
timedatectl set-ntp true
timedatectl status | grep -Ei 'synchronized|NTP'
# 可选更精确的 chrony：
apt-get install -y chrony && systemctl enable --now chrony && chronyc tracking
```

---

## 4.1 行情 WS 被地区限制时（如日本机房）

现象：`wss://fstream.binance.com` 握手成功、订阅也回 `{"result":null,"id":1}`，但**一帧行情都不推送**；
同一时刻 `fstream.binancefuture.com`（测试网）与 REST 全部正常。这属于主网行情流的地域限制，与代理无关。

此时把 `.env` 切到 WebSocket API 心跳模式：

```dotenv
BINANCE_WS_MODE=wsapi
BINANCE_FUTURES_WS_API_URL=wss://ws-fapi.binance.com/ws-fapi/v1
```

- K 线仍由 REST 在收线 +5s 拉取，分析输入不变；
- 活性信号改为合约 WebSocket API 的 `ping`/`pong`（每 2 秒一次，60 秒无响应仍判断流）；
- 验证：`journalctl -u trade-engine | grep feed` 只出现一次 `WS 已连接`，不再反复重连，且 `engine_health.feed_status=HEALTHY`。

不设置该变量时默认 `stream`，即原来的行情流模式。

## 5. 实盘只读预检（必须 FAIL=0）

```bash
cd /opt/trend-workbench/work/trade-engine
runuser -u trader -- node --experimental-strip-types scripts/preflight-check.ts
```

期望末尾：

```
[preflight] 汇总: PASS=16 WARN=0 FAIL=0
```

任一项 FAIL 都不许启动；常见原因：

| 现象 | 处理 |
| --- | --- |
| `401 Invalid API-key, IP, or permissions` | VPS 公网 IP 不在白名单 / Key 未开合约权限 |
| 时钟 `FAIL` | NTP 未同步，`timedatectl` 或 `chronyc sources` 排查 |
| `杠杆/保证金` FAIL | 在币安后台把该标的设为 1× 逐仓（脚本只读，不会改） |
| `API 提现权限` FAIL | Key 仍有提现权限 |

---

## 6. 启动与开机自启

```bash
systemctl start trade-engine
systemctl status trade-engine --no-pager
journalctl -u trade-engine -f
```

启动好后的正常日志（示例）：

```
[boot] pid=… mode=LIVE base=https://fapi.binance.com
[boot] 交易所时钟偏移 <100ms
[boot] 持仓模式 ONE_WAY（changed=false）
[reconcile] startup 完成 clean=true blocking=0 …
[feed] WS 已连接
[stale-guard] … HEALTHY
```

后续每小时 `:00:05` 触发收线扫描；每 60 秒对账；每 6 小时自动校准时钟。

---

## 6.1 看板服务（systemd + SSH 隧道）

安装脚本会构建 `outputs/shared` 并安装 `workbench.service`：

- 监听 `127.0.0.1:43131`（避开本机桌面看板的 43127）；
- `--keep-alive`：没有浏览器连接也不自动退出，适合常驻；
- `--engine-db <引擎库>`：`/api/engine/status` 只读该库，页面「实盘引擎」面板据此渲染；
- 启动：`systemctl start workbench`，日志：`journalctl -u workbench -f`。

本机访问（SSH 隧道，不暴露公网）：

```bash
ssh -L 43131:127.0.0.1:43131 -N ubuntu@165.154.241.112
# 另开本机浏览器：http://127.0.0.1:43131
```

隧道下浏览器发送的 `Host` 仍是 `127.0.0.1:43131`，与服务的本机校验一致，因此**不需要放宽任何安全限制**。

看板上的「实盘引擎」面板显示：健康状态（行情/对账）、今日与累计盈亏、当前持仓、最近 8 条决策（只读）。

## 6.2 本机隧道自启动（Windows）

在仓库根目录执行一次：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-tunnel-task.ps1
```

它会注册计划任务 `TrendWorkbenchTunnel`（用户登录时触发、隐藏窗口、无执行时长上限），由
`autostart-tunnel.ps1` 负责长期维持连接：

- SSH 退出后 5 秒重连；
- 每 60 秒请求 `/health`，连续 3 次失败主动断开重建（处理半开连接）；
- 端口被别的服务占用时只记录 `PORT CONFLICT` 并等待，不会误判成「隧道已就绪」；
- 日志：`outputs\shared\logs\tunnel.log`。

端口分配（避免互抢）：

| 用途 | 端口 |
| --- | --- |
| 本机桌面看板 | 43127 |
| 本机引擎本地 API | 43128 |
| VPS 看板（隧道） | 43131 |

运维命令：

```powershell
Get-ScheduledTask TrendWorkbenchTunnel | Select State
Get-ScheduledTaskInfo TrendWorkbenchTunnel
Stop-ScheduledTask  TrendWorkbenchTunnel
Start-ScheduledTask TrendWorkbenchTunnel
Get-Content .\outputs\shared\logs\tunnel.log -Tail 20
```

> 任务在**登录时**触发，不是开机未登录时触发（桌面应用登录后才可用）。

## 7. 上线后验证

```bash
# 健康状态（feed 必须 HEALTHY 才会开新仓）
sqlite3 /opt/trend-workbench/work/trade-engine/data/trade-engine.sqlite \
  "SELECT feed_status,reconcile_status,last_error FROM engine_health WHERE id=1;"

# 持仓与挂单（应为空）
cd /opt/trend-workbench/work/trade-engine
runuser -u trader -- node --experimental-strip-types scripts/testnet-linkup.ts --status
```

若 `feed_status=HALT_NEW_ENTRIES` 且日志反复 `[feed] 连接 …`，说明 WS 收不到帧（与代理环境同因）：
在 VPS 上直连应正常；仍异常时先排查出站 443 与 `wss://fstream.binance.com`。

---

## 8. 日常运维

**日志**（journald，天然轮转）：

```bash
journalctl -u trade-engine --since '1 hour ago'
journalctl -u trade-engine -p warning
```

**数据库备份**（每天一次，保留 14 天）：

```bash
cat >/etc/cron.daily/trade-engine-backup <<'EOF'
#!/bin/sh
set -e
DB=/opt/trend-workbench/work/trade-engine/data/trade-engine.sqlite
OUT=/var/backups/trade-engine
mkdir -p "$OUT"
sqlite3 "$DB" ".backup '$OUT/trade-engine-$(date +%F).sqlite'"
find "$OUT" -name 'trade-engine-*.sqlite' -mtime +14 -delete
EOF
chmod +x /etc/cron.daily/trade-engine-backup
```

**升级**：

```bash
cd /opt/trend-workbench
git pull --ff-only
cd work/trade-engine
runuser -u trader -- npm ci
runuser -u trader -- npx tsc --noEmit
runuser -u trader -- npm run test:unit
systemctl restart trade-engine
```

**停机**：

```bash
systemctl stop trade-engine     # 触发 SIGINT：末次对账 + 撤销兄弟单
```

**紧急全平**（极端情况）：

```bash
cd /opt/trend-workbench/work/trade-engine
runuser -u trader -- node --experimental-strip-types scripts/kill-switch.ts --flatten
```

**防火墙**（引擎只需出站；不要暴露任何入站端口）：

```bash
ufw allow OpenSSH
ufw default deny incoming
ufw enable
```

---

## 9. 回滚

```bash
cd /opt/trend-workbench
git log --oneline -5
git checkout <上一个已知良好提交>
cd work/trade-engine && runuser -u trader -- npm ci
systemctl restart trade-engine
```

数据库回滚：停服 → 用备份覆盖 `data/trade-engine.sqlite` → 启服。

---

## 10. 已知边界

1. 条件单走 `POST /fapi/v1/algoOrder`（币安 2026 起 `/fapi/v1/order` 不再接受 `STOP_MARKET`）。
2. 手续费按 BNB 抵扣，账本按 `BNBUSDT` 标记价折算为 USDT。
3. `equitySource=EXCHANGE`：算仓用交易所实时权益，账户余额变化无需改配置。
4. 看板不公网暴露；远程查看请用 SSH 隧道。
5. 日本等受限地区必须使用 `BINANCE_WS_MODE=wsapi`（见 §4.1），否则引擎会一直 HALT、不会开仓。
6. 本手册与部署脚本不包含任何密钥；`.env` 必须 `600` 且只属于 `trader` 用户。