#!/usr/bin/env bash
# 趋势判断工作台 · 实盘引擎 VPS 安装脚本（Debian / Ubuntu）
#
# 只安装与准备运行环境，**不会自动启动实盘**：
#   1) 安装 Node 24 / git
#   2) 拉取仓库到 /opt/trend-workbench
#   3) 安装 trade-engine 依赖、创建运行用户与数据目录
#   4) 生成 .env 模板（600 权限）与 systemd 单元
# 填好 .env、跑通 preflight 后，再按手册 systemctl start。
#
# 用法：sudo bash work/trade-engine/deploy/install-vps.sh
set -euo pipefail

REPO_URL="${REPO_URL:-https://github.com/dehual957-lab/trend-workbench.git}"
APP_ROOT="${APP_ROOT:-/opt/trend-workbench}"
SERVICE_USER="${SERVICE_USER:-trader}"
ENGINE_DIR="$APP_ROOT/work/trade-engine"

log() { printf '\033[1;36m[deploy]\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m[deploy] %s\033[0m\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "请用 root 运行：sudo bash $0"
command -v apt-get >/dev/null 2>&1 || die "本脚本只支持 Debian/Ubuntu（需要 apt-get）"

# ── 1. 基础包 + Node 24 ────────────────────────────────────────────────
log "安装基础包"
apt-get update
apt-get install -y ca-certificates curl git tzdata

need_node=1
if command -v node >/dev/null 2>&1; then
  major="$(node -p 'process.versions.node.split(".")[0]')"
  [ "$major" -ge 24 ] && need_node=0
fi
if [ "$need_node" -eq 1 ]; then
  log "安装 Node.js 24（NodeSource）"
  curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
  apt-get install -y nodejs
fi
node -v
node -e 'const [a,b,c]=process.versions.node.split(".").map(Number); if (a<24||(a===24&&(b<14||(b===14&&c<1)))) { console.error("Node 版本需 >= 24.14.1，当前 "+process.versions.node); process.exit(1); }'

# ── 2. 运行用户与代码 ──────────────────────────────────────────────────
id -u "$SERVICE_USER" >/dev/null 2>&1 || useradd --create-home --shell /bin/bash "$SERVICE_USER"

if [ -d "$APP_ROOT/.git" ]; then
  log "更新代码（fast-forward only）"
  runuser -u "$SERVICE_USER" -- git -C "$APP_ROOT" pull --ff-only
else
  log "克隆仓库到 $APP_ROOT"
  if [ -d "$APP_ROOT" ] && [ -n "$(ls -A "$APP_ROOT" 2>/dev/null)" ]; then
    die "$APP_ROOT 存在且非空、但不是 git 仓库，请先人工处理"
  fi
  mkdir -p "$APP_ROOT"
  chown "$SERVICE_USER:$SERVICE_USER" "$APP_ROOT"
  runuser -u "$SERVICE_USER" -- git clone "$REPO_URL" "$APP_ROOT"
fi

# ── 3. 依赖与目录 ─────────────────────────────────────────────────────
# 先把仓库交给运行用户，否则 trader 无法创建 node_modules
chown -R "$SERVICE_USER:$SERVICE_USER" "$APP_ROOT"

log "安装 trade-engine 依赖（含 devDeps，便于在 VPS 复跑测试）"
runuser -u "$SERVICE_USER" -- npm ci --prefix "$ENGINE_DIR"

log "构建看板共享资源（outputs/shared）"
runuser -u "$SERVICE_USER" -- npm ci --prefix "$APP_ROOT/work/chan-market"
runuser -u "$SERVICE_USER" -- npm run build --prefix "$APP_ROOT/work/chan-market"

mkdir -p "$ENGINE_DIR/data" "$ENGINE_DIR/logs"
chown -R "$SERVICE_USER:$SERVICE_USER" "$ENGINE_DIR/data" "$ENGINE_DIR/logs"
chmod 750 "$ENGINE_DIR/data" "$ENGINE_DIR/logs"
install -d -o "$SERVICE_USER" -g "$SERVICE_USER" -m 750 /var/lib/trend-workbench-cache

# ── 4. .env 与 systemd ────────────────────────────────────────────────
if [ ! -f "$ENGINE_DIR/.env" ]; then
  log "生成 .env 模板（请填写密钥后再启动）"
  install -m 600 -o "$SERVICE_USER" -g "$SERVICE_USER" "$ENGINE_DIR/.env.example" "$ENGINE_DIR/.env"
fi

install -m 644 "$ENGINE_DIR/deploy/trade-engine.service" /etc/systemd/system/trade-engine.service
install -m 644 "$APP_ROOT/work/local-workbench/deploy/workbench.service" /etc/systemd/system/workbench.service
systemctl daemon-reload
systemctl enable trade-engine.service workbench.service

if grep -qE '^BINANCE_API_KEY=.+' "$ENGINE_DIR/.env" && grep -qE '^CONFIRM_LIVE_TRADING=I_UNDERSTAND_THE_RISK' "$ENGINE_DIR/.env"; then
  log "systemd 单元已启用，执行以下命令完成上线："
else
  log "systemd 单元已启用，但 .env 尚未就绪。请先填写："
fi
cat <<EOF

  # 1) 编辑 $ENGINE_DIR/.env（TRADE_ENGINE_MODE=LIVE、CONFIRM_LIVE_TRADING、实盘 Key）
  # 2) 确认时钟与实盘只读预检
  cd $ENGINE_DIR
  timedatectl status | grep -i synchron
  runuser -u $SERVICE_USER -- node --experimental-strip-types scripts/preflight-check.ts
  #    必须 PASS / WARN=0 / FAIL=0
  # 3) 启动并查看
  systemctl start trade-engine workbench
  journalctl -u trade-engine -f
  # 看板只监听 127.0.0.1:43128，本机用隧道访问：
  #   ssh -L 43128:127.0.0.1:43128 -N ubuntu@<vps-ip>
  #   然后浏览器打开 http://127.0.0.1:43128

  提示：先把本机 VPS 的公网 IP 加入币安 API Key 白名单，并关闭「允许提现」。
EOF