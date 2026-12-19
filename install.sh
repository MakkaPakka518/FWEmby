#!/usr/bin/env bash
# FWEmby 一键安装脚本
#   curl -fsSL https://raw.githubusercontent.com/MakkaPakka518/FWEmby/main/install.sh | bash
# 锁定到发布 tag（vX.Y.Z），校验 SHA256SUMS，安装 systemd 低权限服务，写 .env。
# 交互：询问部署端口（默认 6789）与网站管理密码（不是 Emby 账号密码）。
# 非交互：FWEMBY_PORT=6789 FWEMBY_PANEL_PASSWORD=xxx bash install.sh
# 只看计划：bash install.sh --dry-run
# 指定版本：FWEMBY_VERSION=1.0.8 bash install.sh
set -euo pipefail

REPO="MakkaPakka518/FWEmby"
INSTALL_DIR="${FWEMBY_DIR:-/opt/fwemby}"
SERVICE_USER="${FWEMBY_USER:-fwemby}"
TMP=""
cleanup() { [ -n "$TMP" ] && rm -rf "$TMP" || true; }
trap cleanup EXIT
DRY_RUN=0
[ "${1:-}" = "--dry-run" ] && DRY_RUN=1
DEFAULT_PORT=6789

say() { printf '%s\n' "$*"; }
die() { printf '错误: %s\n' "$*" >&2; exit 1; }

has_tty() {
  { true < /dev/tty; } 2>/dev/null
}
ask() {
  local prompt="$1" def="${2:-}" ans=""
  if [ -n "${FWEMBY_NONINTERACTIVE:-}" ] || ! has_tty; then echo "$def"; return; fi
  printf '%s' "$prompt" > /dev/tty
  IFS= read -r ans < /dev/tty || ans=""
  echo "${ans:-$def}"
}
ask_secret() {
  local prompt="$1" ans=""
  if ! has_tty; then echo ""; return; fi
  printf '%s' "$prompt" > /dev/tty
  IFS= read -r -s ans < /dev/tty || ans=""
  printf '\n' > /dev/tty
  echo "$ans"
}

EXISTING_ENV=""
EXISTING_PORT=""
EXISTING_PANEL_PASSWORD=""
if [ -f "$INSTALL_DIR/.env" ]; then
  EXISTING_ENV="$INSTALL_DIR/.env"
  EXISTING_PORT="$(grep -E '^FWEMBY_PORT=' "$EXISTING_ENV" | cut -d= -f2- || true)"
  EXISTING_PANEL_PASSWORD="$(grep -E '^FWEMBY_PANEL_PASSWORD=' "$EXISTING_ENV" | cut -d= -f2- || true)"
fi

PORT="${FWEMBY_PORT:-}"
PANEL_PASSWORD="${FWEMBY_PANEL_PASSWORD:-}"
RELEASE_VERSION="${FWEMBY_VERSION:-}"

if [ -z "$RELEASE_VERSION" ]; then
  command -v curl >/dev/null 2>&1 || die "需要 curl"
  RELEASE_VERSION="$(curl -fsSL "https://raw.githubusercontent.com/$REPO/main/VERSION" 2>/dev/null | tr -d '[:space:]' || true)"
fi
case "$RELEASE_VERSION" in
  [0-9]*.[0-9]*.[0-9]*) ;;
  *) die "无法确定发布版本（VERSION=$RELEASE_VERSION）；可设置 FWEMBY_VERSION=1.0.8 后重试" ;;
esac
RELEASE_TAG="v$RELEASE_VERSION"

if [ -n "$EXISTING_ENV" ] && [ -z "$PORT" ] && [ -z "$PANEL_PASSWORD" ]; then
  say "检测到已有安装 ($INSTALL_DIR)，将升级程序到 $RELEASE_TAG，保留 data/ 与 widgets/ 及原配置。"
  PORT="${EXISTING_PORT:-$DEFAULT_PORT}"
  PANEL_PASSWORD="$EXISTING_PANEL_PASSWORD"
else
  # 已安装用户只覆盖其中一个配置项时，另一个沿用原 .env，避免被误清空
  if [ -n "$EXISTING_ENV" ]; then
    [ -z "$PORT" ] && PORT="${EXISTING_PORT:-$DEFAULT_PORT}"
    [ -z "$PANEL_PASSWORD" ] && PANEL_PASSWORD="$EXISTING_PANEL_PASSWORD"
  fi
  if [ -z "$PORT" ]; then
    PORT="$(ask "部署端口 [默认 $DEFAULT_PORT，直接回车使用]: " "$DEFAULT_PORT")"
  fi
  case "$PORT" in (*[!0-9]*|'') die "端口必须是数字: $PORT";; esac
  if [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then die "端口超出范围: $PORT"; fi
  if [ -z "$PANEL_PASSWORD" ]; then
    if [ -n "${FWEMBY_NONINTERACTIVE:-}" ] || ! has_tty; then
      die "非交互部署请设置 FWEMBY_PANEL_PASSWORD='你的网站管理密码'"
    fi
    while :; do
      PANEL_PASSWORD="$(ask_secret '网站管理密码（登录面板/网站用，不是 Emby 播放账号密码）: ')"
      if [ -z "$PANEL_PASSWORD" ]; then say "网站管理密码不能为空"; continue; fi
      CONFIRM="$(ask_secret '再输一次确认: ')"
      [ "$PANEL_PASSWORD" = "$CONFIRM" ] && break
      say "两次输入不一致，请重新输入"
    done
  fi
fi
[ -n "$PORT" ] || PORT="$DEFAULT_PORT"

NODE_BIN=""
if command -v node >/dev/null 2>&1; then
  NODE_VER="$(node -p 'process.versions.node' 2>/dev/null || echo 0)"
  NODE_MAJOR="${NODE_VER%%.*}"
  if [ "${NODE_MAJOR:-0}" -ge 18 ]; then NODE_BIN="$(command -v node)"; fi
fi

say ""
say "== FWEmby 安装计划 =="
say "安装目录: $INSTALL_DIR"
say "发布版本: $RELEASE_TAG（校验 SHA256）"
say "部署端口: $PORT"
say "网站管理密码: 已设置（不在此显示）"
say "运行用户: $SERVICE_USER（systemd 低权限运行）"
say "Node: ${NODE_BIN:-未找到 >=18，将自动安装 Node 24 到 $INSTALL_DIR/node}"
say "服务托管: $(command -v systemctl >/dev/null 2>&1 && echo systemd || echo 'nohup（无 systemd）')"
if [ "$DRY_RUN" = 1 ]; then say "(--dry-run: 未做任何修改)"; exit 0; fi

SUDO=""
if [ "$(id -u)" -ne 0 ]; then
  command -v sudo >/dev/null 2>&1 && SUDO="sudo" || die "需要 root 或 sudo 权限"
fi

if [ -z "$NODE_BIN" ]; then
  if [ -f /etc/alpine-release ] && command -v apk >/dev/null 2>&1; then
    $SUDO apk add --no-cache nodejs curl tar >/dev/null
    NODE_BIN="$(command -v node)"
  else
    case "$(uname -m)" in
      x86_64|amd64) ARCH=x64;;
      aarch64|arm64) ARCH=arm64;;
      *) die "不支持的架构: $(uname -m)，请手动安装 Node >=18 后重跑";;
    esac
    NODE_VER="v24.11.0"
    say "下载 Node $NODE_VER ($ARCH)…"
    TMP="$(mktemp -d)"
    curl -fsSL "https://nodejs.org/dist/$NODE_VER/node-$NODE_VER-linux-$ARCH.tar.xz" -o "$TMP/node.tar.xz" \
      || curl -fsSL "https://nodejs.org/dist/$NODE_VER/node-$NODE_VER-linux-$ARCH.tar.gz" -o "$TMP/node.tar.gz" \
      || die "Node 下载失败"
    $SUDO mkdir -p "$INSTALL_DIR/node"
    if [ -f "$TMP/node.tar.xz" ]; then
      $SUDO tar -xJf "$TMP/node.tar.xz" -C "$INSTALL_DIR/node" --strip-components=1
    else
      $SUDO tar -xzf "$TMP/node.tar.gz" -C "$INSTALL_DIR/node" --strip-components=1
    fi
    rm -rf "$TMP"; TMP=""
    NODE_BIN="$INSTALL_DIR/node/bin/node"
  fi
fi
say "Node: $($NODE_BIN --version) ($NODE_BIN)"

$SUDO mkdir -p "$INSTALL_DIR/data" "$INSTALL_DIR/widgets"
[ -n "$TMP" ] || TMP="$(mktemp -d)"
say "下载 FWEmby $RELEASE_TAG…"
curl -fsSL "https://codeload.github.com/$REPO/tar.gz/refs/tags/$RELEASE_TAG" -o "$TMP/src.tar.gz" \
  || die "下载 $RELEASE_TAG 失败，请确认已发布该 tag"
curl -fsSL "https://raw.githubusercontent.com/$REPO/$RELEASE_TAG/SHA256SUMS" -o "$TMP/SHA256SUMS" \
  || die "下载 SHA256SUMS 失败，无法校验"
tar -xzf "$TMP/src.tar.gz" -C "$TMP"
SRC_DIR="$(find "$TMP" -maxdepth 1 -type d -name 'FWEmby-*' | head -1)"
[ -n "$SRC_DIR" ] && [ -f "$SRC_DIR/src/server.js" ] || die "下载包内容异常"
( cd "$SRC_DIR" && sha256sum -c "$TMP/SHA256SUMS" ) || die "发布包 SHA256 校验失败，已中止"
if [ "$(tr -d '[:space:]' < "$SRC_DIR/VERSION")" != "$RELEASE_VERSION" ]; then die "发布包版本与预期不一致"; fi

# 程序文件（data/、widgets/ 不覆盖）
for d in src lib test; do
  $SUDO rm -rf "$INSTALL_DIR/$d"
done
$SUDO cp -R "$SRC_DIR/src" "$SRC_DIR/lib" "$INSTALL_DIR/"
[ -d "$SRC_DIR/test" ] && $SUDO cp -R "$SRC_DIR/test" "$INSTALL_DIR/" || true
for f in package.json VERSION CHANGELOG.md README.md install.sh Dockerfile docker-compose.yml docker-entrypoint.sh; do
  [ -f "$SRC_DIR/$f" ] && $SUDO install -m 644 "$SRC_DIR/$f" "$INSTALL_DIR/$f"
done
rm -rf "$TMP"; TMP=""

# 配置
if [ -z "$EXISTING_ENV" ] || [ -n "${FWEMBY_PORT:-}" ] || [ -n "${FWEMBY_PANEL_PASSWORD:-}" ]; then
  [ -n "$PANEL_PASSWORD" ] || PANEL_PASSWORD="$EXISTING_PANEL_PASSWORD"
  [ -n "$PANEL_PASSWORD" ] || PANEL_PASSWORD="$(head -c 18 /dev/urandom | base64 | tr -d '/+=' | head -c 18)"
  $SUDO tee "$INSTALL_DIR/.env" >/dev/null <<EOF
FWEMBY_PORT=$PORT
FWEMBY_HOST=0.0.0.0
FWEMBY_PANEL_PASSWORD=$PANEL_PASSWORD
FWEMBY_DATA=$INSTALL_DIR/data
EOF
fi
$SUDO chmod 600 "$INSTALL_DIR/.env"

# 低权限用户
if ! id "$SERVICE_USER" >/dev/null 2>&1; then
  if command -v useradd >/dev/null 2>&1; then
    $SUDO useradd --system --home-dir "$INSTALL_DIR" --shell /usr/sbin/nologin "$SERVICE_USER" \
      || $SUDO useradd -r -d "$INSTALL_DIR" -s /usr/sbin/nologin "$SERVICE_USER" \
      || die "创建运行用户失败"
  elif command -v adduser >/dev/null 2>&1; then
    $SUDO adduser -S -D -H -h "$INSTALL_DIR" -s /sbin/nologin "$SERVICE_USER" || die "创建运行用户失败"
  else
    die "系统缺少 useradd/adduser"
  fi
fi
SERVICE_GROUP="$(id -gn "$SERVICE_USER")"
$SUDO chown -R "$SERVICE_USER:$SERVICE_GROUP" "$INSTALL_DIR/data" "$INSTALL_DIR/widgets" "$INSTALL_DIR/.env"
$SUDO chown -R "$SERVICE_USER:$SERVICE_GROUP" "$INSTALL_DIR/src" "$INSTALL_DIR/lib"
[ -d "$INSTALL_DIR/test" ] && $SUDO chown -R "$SERVICE_USER:$SERVICE_GROUP" "$INSTALL_DIR/test" || true
for f in package.json VERSION CHANGELOG.md README.md install.sh Dockerfile docker-compose.yml docker-entrypoint.sh; do
  [ -f "$INSTALL_DIR/$f" ] && $SUDO chown "$SERVICE_USER:$SERVICE_GROUP" "$INSTALL_DIR/$f"
done
$SUDO chown "$SERVICE_USER:$SERVICE_GROUP" "$INSTALL_DIR"

# 首次初始化配置（生成 config.json 与 admin 账号）
if [ ! -f "$INSTALL_DIR/data/config.json" ]; then
  say "初始化配置…"
  ( cd "$INSTALL_DIR" && set -a && . ./.env && set +a && \
    if [ "$(id -u)" -eq 0 ] && command -v runuser >/dev/null 2>&1; then
      runuser -u "$SERVICE_USER" -- "$NODE_BIN" src/init.js >/dev/null
    else
      "$NODE_BIN" src/init.js >/dev/null
    fi ) || say "警告: 初始化脚本未成功，首次打开面板可能没有账号"
  $SUDO chown -R "$SERVICE_USER:$SERVICE_GROUP" "$INSTALL_DIR/data"
fi

# 服务
if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  $SUDO tee /etc/systemd/system/fwemby.service >/dev/null <<EOF
[Unit]
Description=FWEmby (Forward modules exposed as Emby)
After=network-online.target
Wants=network-online.target

[Service]
User=$SERVICE_USER
Group=$SERVICE_GROUP
WorkingDirectory=$INSTALL_DIR
EnvironmentFile=$INSTALL_DIR/.env
ExecStart=$NODE_BIN $INSTALL_DIR/src/server.js
Restart=always
RestartSec=3
KillMode=process
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=$INSTALL_DIR

[Install]
WantedBy=multi-user.target
EOF
  $SUDO systemctl daemon-reload
  $SUDO systemctl enable fwemby >/dev/null 2>&1 || true
  $SUDO systemctl restart fwemby
else
  if [ -f "$INSTALL_DIR/data/server.pid" ] && kill -0 "$(cat "$INSTALL_DIR/data/server.pid")" 2>/dev/null; then
    kill "$(cat "$INSTALL_DIR/data/server.pid")" || true; sleep 1
  fi
  if [ "$(id -u)" -eq 0 ] && command -v runuser >/dev/null 2>&1; then
    ( cd "$INSTALL_DIR" && runuser -u "$SERVICE_USER" -- sh -c 'set -a; . ./.env; set +a; nohup "$1" src/server.js >> data/fwemby.log 2>&1 & echo $! > data/server.pid' sh "$NODE_BIN" )
  else
    ( cd "$INSTALL_DIR" && set -a && . ./.env && set +a && \
      nohup "$NODE_BIN" src/server.js >> "$INSTALL_DIR/data/fwemby.log" 2>&1 & echo $! > "$INSTALL_DIR/data/server.pid" )
  fi
  say "无 systemd，已用 nohup 启动（日志 $INSTALL_DIR/data/fwemby.log）"
fi

# 防火墙（尽力而为）
if command -v ufw >/dev/null 2>&1 && $SUDO ufw status 2>/dev/null | grep -qi 'Status: active'; then
  $SUDO ufw allow "$PORT/tcp" >/dev/null 2>&1 && say "ufw 已放行 $PORT/tcp" || true
elif command -v firewall-cmd >/dev/null 2>&1 && $SUDO firewall-cmd --state >/dev/null 2>&1; then
  $SUDO firewall-cmd --permanent --add-port="$PORT/tcp" >/dev/null 2>&1 && \
    $SUDO firewall-cmd --reload >/dev/null 2>&1 && say "firewalld 已放行 $PORT/tcp" || true
fi

sleep 2
if curl -fsS -m 5 "http://127.0.0.1:$PORT/System/Info/Public" >/dev/null 2>&1; then
  say "服务自检通过 ✓"
else
  say "警告: 本机自检未通过，看日志: journalctl -u fwemby -n 50（或 $INSTALL_DIR/data/fwemby.log）"
fi

IP="$(curl -fsS -m 4 https://api.ipify.org 2>/dev/null || hostname -I 2>/dev/null | awk '{print $1}' || echo '你的VPSIP')"
say ""
say "== 安装完成（v$RELEASE_VERSION）=="
say "面板: http://$IP:$PORT/panel  （用刚才设置的网站管理密码登录）"
say "Emby: http://$IP:$PORT  （Infuse/VidHub/SenPlayer/Rex 里添加，账号在面板里创建）"
say "首次默认账号 admin/admin，请进面板改掉或另建一个。"
say "公网部署强烈建议套 HTTPS 反向代理（Caddy/Nginx）。"