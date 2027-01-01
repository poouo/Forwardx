#!/bin/bash
set -euo pipefail

# ForwardX Agent GitHub 入口脚本
# install/upgrade: 从面板获取安装脚本并自动执行
# uninstall: 本地清理，不依赖面板

ACTION="${1:-}"
TOKEN="${2:-}"

# Leave these empty unless the caller explicitly overrides them. The panel-side
# installer embeds the saved defaults and applies them when these values are empty.
GITHUB_ACCELERATOR_URL="${GITHUB_ACCELERATOR_URL:-}"
GITHUB_ACCELERATOR_ENABLED="${GITHUB_ACCELERATOR_ENABLED:-}"
case "$GITHUB_ACCELERATOR_ENABLED" in
  1|true|TRUE|yes|YES|on|ON)
    GITHUB_ACCELERATOR_URL="${GITHUB_ACCELERATOR_URL:-https://git.poouo.com}"
    ;;
esac
FORWARDX_AGENT_PANEL_FIRST="${FORWARDX_AGENT_PANEL_FIRST:-}"
FORWARDX_CURL_CONNECT_TIMEOUT="${FORWARDX_CURL_CONNECT_TIMEOUT:-15}"
FORWARDX_CURL_LOW_SPEED_LIMIT="${FORWARDX_CURL_LOW_SPEED_LIMIT:-1024}"
FORWARDX_CURL_LOW_SPEED_TIME="${FORWARDX_CURL_LOW_SPEED_TIME:-60}"

FORWARDX_INSTALL_MIMIC="${FORWARDX_INSTALL_MIMIC:-ask}"
FORWARDX_MIMIC_INSTALLER_URL="${FORWARDX_MIMIC_INSTALLER_URL:-https://raw.githubusercontent.com/poouo/Forwardx/main/scripts/install-mimic.sh}"
FORWARDX_MIMIC_VERSION="${FORWARDX_MIMIC_VERSION:-0.7.1}"
# Keep Realm on the glibc-compatible release by default. Set this explicitly
# to opt into another Realm release, for example 2.9.6.
FORWARDX_REALM_VERSION_EXPLICIT="false"
if [ -n "${FORWARDX_REALM_VERSION:-}" ]; then
  FORWARDX_REALM_VERSION_EXPLICIT="true"
fi
FORWARDX_REALM_VERSION="${FORWARDX_REALM_VERSION:-2.9.4}"
RUN_PANEL_INSTALLER_FAILURE_STAGE=""
SERVICE_NAME="forwardx-agent"
GO_AGENT_BIN="/usr/local/bin/forwardx-agent"
FXP_BIN="/usr/local/bin/forwardx-fxp"
RUNTIME_BIN="/usr/local/bin/forwardx-runtime"
NGINX_BIN="/usr/local/bin/forwardx-nginx"
CONFIG_DIR="/etc/forwardx/agent"
LEGACY_CONFIG_DIR="/etc/forwardx-agent"
LOG_DIR="/var/log/forwardx-agent"
STATE_DIR="/var/lib/forwardx-agent"

# Keep this bootstrap self-contained: curl|bash cannot source adjacent files.
configure_proxy() {
  local explicit=false value="${FORWARDX_AGENT_PROXY:-}" file authority endpoint port
  [ "${FORWARDX_AGENT_PROXY+x}" != x ] || explicit=true
  ACTION='' TOKEN=''
  while [ "$#" -gt 0 ]; do
    case "$1" in
      install|upgrade|update|uninstall|remove|delete|install-tool) [ -z "$ACTION" ] || return 1; ACTION="$1"; shift ;;
      --proxy) [ "$#" -ge 2 ] && [ -n "$2" ] || return 1; value="$2"; explicit=true; shift 2 ;;
      --proxy=*) value="${1#*=}"; explicit=true; shift ;;
      --no-proxy) value=''; explicit=true; shift ;;
      --mimic) [ "$#" -ge 2 ] && [ -n "$2" ] || { echo '[ERROR] --mimic requires y, n or ask.' >&2; return 1; }; FORWARDX_INSTALL_MIMIC="$2"; shift 2 ;;
      --mimic=*) FORWARDX_INSTALL_MIMIC="${1#*=}"; [ -n "$FORWARDX_INSTALL_MIMIC" ] || { echo '[ERROR] --mimic requires y, n or ask.' >&2; return 1; }; shift ;;
      --nginx) [ "$#" -ge 2 ] && [ -n "$2" ] || { echo '[ERROR] --nginx requires y, n or ask.' >&2; return 1; }; FORWARDX_INSTALL_NGINX="$2"; shift 2 ;;
      --nginx=*) FORWARDX_INSTALL_NGINX="${1#*=}"; [ -n "$FORWARDX_INSTALL_NGINX" ] || { echo '[ERROR] --nginx requires y, n or ask.' >&2; return 1; }; shift ;;
      -h|--help) ACTION=help; shift ;;
      --*) echo '[ERROR] Unknown option.' >&2; return 1 ;;
      *) [ -z "$TOKEN" ] || return 1; TOKEN="$1"; shift ;;
    esac
  done
  case "${FORWARDX_INSTALL_MIMIC:-ask}" in
    1|true|TRUE|yes|YES|y|Y|on|ON) FORWARDX_INSTALL_MIMIC=yes ;;
    0|false|FALSE|no|NO|n|N|off|OFF) FORWARDX_INSTALL_MIMIC=no ;;
    ask) FORWARDX_INSTALL_MIMIC=ask ;;
    *) echo '[ERROR] --mimic / FORWARDX_INSTALL_MIMIC must be y, n or ask.' >&2; return 1 ;;
  esac
  export FORWARDX_INSTALL_MIMIC
  case "${FORWARDX_INSTALL_NGINX:-}" in
    '') if [ "$ACTION" = install ]; then FORWARDX_INSTALL_NGINX=ask; else FORWARDX_INSTALL_NGINX=''; fi ;;
    1|true|TRUE|yes|YES|y|Y|on|ON) FORWARDX_INSTALL_NGINX=yes ;;
    0|false|FALSE|no|NO|n|N|off|OFF) FORWARDX_INSTALL_NGINX=no ;;
    ask) ;;
    *) echo '[ERROR] --nginx / FORWARDX_INSTALL_NGINX must be y, n or ask.' >&2; return 1 ;;
  esac
  export FORWARDX_INSTALL_NGINX
  case "$ACTION" in uninstall|remove|delete|help|'') return 0 ;; esac
  if [ "$explicit" = false ]; then
    for file in "$CONFIG_DIR/config.json" "$LEGACY_CONFIG_DIR/config.json"; do
      if [ -f "$file" ]; then
        command -v jq >/dev/null 2>&1 || { echo '[ERROR] jq required to read Agent proxy.' >&2; return 1; }
        value="$(jq -er 'if type == "object" and (.proxyUrl == null or (.proxyUrl | type == "string")) then (.proxyUrl // "") else error("invalid config") end' "$file" 2>/dev/null)" || { echo '[ERROR] Invalid Agent proxy configuration.' >&2; return 1; }
        break
      fi
    done
  fi
  if [ -n "$value" ]; then
    case "$value" in http://*|https://*|socks5://*|socks5h://*) ;; *) echo '[ERROR] Unsupported proxy scheme.' >&2; return 1 ;; esac
    case "$value" in *$'\n'*|*$'\r'*|*$'\t'*|*' '*|*'?'*|*'#'*) echo '[ERROR] Invalid proxy URL.' >&2; return 1 ;; esac
    authority="${value#*://}"; endpoint="${authority##*@}"; port="${endpoint##*:}"
    case "$authority" in */*|'') return 1 ;; esac
    case "$port" in ''|*[!0-9]*) return 1 ;; esac
    [ "${#port}" -le 5 ] && [ "$port" -ge 1 ] && [ "$port" -le 65535 ] && [ "$endpoint" != "$port" ] && [ -n "${endpoint%:*}" ] || return 1
    case "$value" in socks5://*) value="socks5h://${value#socks5://}" ;; esac
  fi
  unset http_proxy https_proxy all_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY no_proxy NO_PROXY
  export FORWARDX_AGENT_PROXY="$value" http_proxy="$value" https_proxy="$value" all_proxy="$value" HTTP_PROXY="$value" HTTPS_PROXY="$value" ALL_PROXY="$value" no_proxy='' NO_PROXY=''
}

show_help() {
  cat <<'EOF'
======================================
  ForwardX Agent 管理工具
======================================

用法:
  安装 Agent:
    curl -fsSL https://raw.githubusercontent.com/poouo/Forwardx/main/scripts/install-agent.sh | \
      PANEL_URL="http://your-panel:9810" bash -s -- install YOUR_TOKEN

  卸载 Agent:
    curl -fsSL https://raw.githubusercontent.com/poouo/Forwardx/main/scripts/install-agent.sh | \
      bash -s -- uninstall

  升级 Agent:
    curl -fsSL https://raw.githubusercontent.com/poouo/Forwardx/main/scripts/install-agent.sh | \
      PANEL_URL="http://your-panel:9810" bash -s -- upgrade [YOUR_TOKEN]

参数:
  install   <TOKEN>  安装 Agent 并注册到面板
  upgrade   [TOKEN]  升级 Agent，默认复用现有配置
  install-tool NAME  仅安装指定转发组件（realm/gost/iptables/nftables/socat/nginx/mimic）
  menu               在 Linux SSH 终端打开 Agent 管理菜单（不带参数同样打开）
  uninstall          完全卸载 Agent 及相关服务
  --proxy URL        安装/运行/升级使用代理，例如 socks5h://127.0.0.1:1080
  --no-proxy         保存为直连；升级默认保留配置中的 proxyUrl
  --mimic y|n|ask    安装时自动安装/跳过 Mimic，ask 表示交互询问（默认）
  --nginx y|n|ask    安装时自动安装/跳过 Nginx (stream)，ask 表示交互询问（默认）

说明:
  安装时分别询问是否安装 Nginx 和 Mimic，回车或无交互终端时跳过。
  支持 --nginx=y、--mimic=y。命令行参数优先于对应的 FORWARDX_INSTALL_NGINX、FORWARDX_INSTALL_MIMIC 环境变量。
  已安装 Agent 可以用 fwxm agent tools install nginx 补装 Nginx。
EOF
}

require_root() {
  if [ "$(id -u)" != "0" ]; then
    echo "[错误] 请使用 root 权限运行"
    exit 1
  fi
}

is_systemd_host() {
  command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]
}

# BEGIN ForwardX service cleanup (agent/service_cleanup.sh)
# POSIX sh. Keep changes pending across calls, then reload once per batch.
fx_reload=0
fwx_cleanup_services() {
  fx_mode=$1
  shift
  fx_systemd=0
  if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then fx_systemd=1; fi
  for fx_name do
    case "$fx_name" in ''|-*|.|..|*[!a-zA-Z0-9_.@-]*) return 1 ;; esac
    fx_unit=$fx_name.service
    fx_script=/etc/init.d/$fx_name
    if [ ! -e "$fx_script" ] && [ ! -L "$fx_script" ]; then fx_script=/etc/rc.d/init.d/$fx_name; fi
    fx_native=0
    fx_template=$fx_unit
    case "$fx_name" in *@*) fx_template=${fx_name%%@*}@.service ;; esac
    for fx_dir in /etc/systemd/system /run/systemd/system /usr/lib/systemd/system /lib/systemd/system; do
      if [ -f "$fx_dir/$fx_unit" ] || [ -f "$fx_dir/$fx_template" ]; then fx_native=1; break; fi
    done
    if [ "$fx_systemd" = 1 ] && { [ "$fx_native" = 1 ] || [ -d "/sys/fs/cgroup/system.slice/$fx_unit" ] || [ -L "/run/systemd/units/invocation:$fx_unit" ] || [ -f "/run/systemd/generator.late/$fx_unit" ]; }; then
      if ! systemctl stop "$fx_unit" 2>/dev/null && systemctl is-active --quiet "$fx_unit" 2>/dev/null; then return 1; fi
      if [ "$fx_mode" = remove ]; then systemctl reset-failed "$fx_unit" 2>/dev/null || true; fi
    elif [ -x "$fx_script" ]; then
      if command -v rc-service >/dev/null 2>&1; then rc-service "$fx_name" stop 2>/dev/null || true
      else "$fx_script" stop 2>/dev/null || true; fi
    fi

    # Disable once, including instances. Old systemctl may leave dangling links.
    fx_disabled=0
    for fx_dir in /etc/systemd/system /run/systemd/system; do
      for fx_link in "$fx_dir"/*.wants/"$fx_unit" "$fx_dir"/*.requires/"$fx_unit" "$fx_dir"/*.upholds/"$fx_unit"; do
        [ -L "$fx_link" ] || continue
        if [ "$fx_systemd" = 1 ] && [ "$fx_native" = 1 ] && [ ! -e "$fx_script" ] && [ ! -L "$fx_script" ] && [ "$fx_disabled" = 0 ]; then
          SYSTEMCTL_SKIP_SYSV=1 systemctl disable --no-reload "$fx_unit" 2>/dev/null || true
          fx_disabled=1
        fi
        if [ -L "$fx_link" ]; then rm -f "$fx_link" || return 1; fi
        fx_reload=1
      done
    done
    for fx_link in /etc/runlevels/*/"$fx_name"; do
      [ -L "$fx_link" ] || continue
      fx_level=${fx_link%/*}
      if [ "$fx_mode" = stop ] && [ "${fx_level##*/}" != default ]; then continue; fi
      if command -v rc-update >/dev/null 2>&1; then rc-update del "$fx_name" "${fx_level##*/}" >/dev/null 2>&1 || true; fi
      if [ -L "$fx_link" ]; then rm -f "$fx_link" || return 1; fi
    done
    [ "$fx_mode" = remove ] || continue

    # Remove only this service's S/K symlinks. update-rc.d and chkconfig can
    # invoke systemctl even on empty removals or recreate disabled K links.
    for fx_link in /etc/rc?.d/[SK][0-9][0-9]"$fx_name" /etc/rc.d/rc?.d/[SK][0-9][0-9]"$fx_name" /etc/rc.d/[SK][0-9][0-9]"$fx_name"; do
      [ -L "$fx_link" ] || continue
      rm -f "$fx_link" || return 1
      fx_reload=1
    done
    for fx_file in "/etc/systemd/system/$fx_unit" "$fx_script"; do
      if [ -f "$fx_file" ] || [ -L "$fx_file" ]; then rm -f "$fx_file" || return 1; fx_reload=1; fi
    done
    for fx_file in "/var/lib/forwardx-agent/service_$fx_name.signature" "/var/log/forwardx-agent/$fx_name.log"; do
      if [ -f "$fx_file" ] || [ -L "$fx_file" ]; then rm -f "$fx_file" || return 1; fi
    done
  done
  return 0
}

fwx_flush_services() {
  if [ "${fx_reload:-0}" = 1 ] && [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
    systemctl daemon-reload || return 1
  fi
  fx_reload=0
}
# END ForwardX service cleanup

remove_service_by_name() {
  fwx_cleanup_services remove "$1"
}

# Include boot entries whose script or unit has already disappeared.
remove_forwardx_services() {
  for fx_path in /etc/systemd/system/forwardx-*.service /etc/init.d/forwardx-* /etc/rc.d/init.d/forwardx-* \
    /etc/systemd/system/*.{wants,requires,upholds}/forwardx-*.service /run/systemd/system/*.{wants,requires,upholds}/forwardx-*.service \
    /etc/runlevels/*/forwardx-* /etc/rc?.d/[SK][0-9][0-9]forwardx-* /etc/rc.d/rc?.d/[SK][0-9][0-9]forwardx-* /etc/rc.d/[SK][0-9][0-9]forwardx-*; do
    [ -f "$fx_path" ] || [ -L "$fx_path" ] || continue
    fx_svc=${fx_path##*/}
    fx_svc=${fx_svc%.service}
    fx_svc=${fx_svc#[SK][0-9][0-9]}
    case "$fx_svc" in
      forwardx-socat-*|forwardx-realm-*|forwardx-gost-*|forwardx-nginx|forwardx-udp2raw-*|forwardx-runtime|forwardx-tunnel-runtime|forwardx-gost|forwardx-tunnels)
        remove_service_by_name "$fx_svc" || return 1 ;;
    esac
  done
  fwx_flush_services
}
# END ForwardX uninstall helpers

read_existing_config() {
  EXISTING_PANEL_URL=""
  EXISTING_TOKEN=""
  local cfg=""
  if [ -f "$CONFIG_DIR/config.json" ]; then
    cfg="$CONFIG_DIR/config.json"
  elif [ -f "$LEGACY_CONFIG_DIR/config.json" ]; then
    cfg="$LEGACY_CONFIG_DIR/config.json"
  fi
  if [ -n "$cfg" ] && command -v jq >/dev/null 2>&1; then
    EXISTING_PANEL_URL="$(jq -r '.panelUrl // empty' "$cfg" 2>/dev/null || true)"
    EXISTING_TOKEN="$(jq -r '.token // empty' "$cfg" 2>/dev/null || true)"
  fi
}

run_panel_installer() {
  local mode="$1"
  local token="$2"
  local low_speed_time="${3:-$FORWARDX_CURL_LOW_SPEED_TIME}"
  local tmp_script
  RUN_PANEL_INSTALLER_FAILURE_STAGE=""

  if [ -z "${PANEL_URL:-}" ]; then
    echo "[错误] 缺少 PANEL_URL"
    RUN_PANEL_INSTALLER_FAILURE_STAGE="configuration"
    return 1
  fi

  PANEL_URL="${PANEL_URL%/}"
  tmp_script="$(mktemp /tmp/forwardx-install.XXXXXX)"

  local url="${PANEL_URL}/api/agent/install.sh"

  echo "[信息] 正在从面板获取安装脚本: ${PANEL_URL}"
  if ! curl -fsSL \
    --connect-timeout "$FORWARDX_CURL_CONNECT_TIMEOUT" \
    --speed-limit "$FORWARDX_CURL_LOW_SPEED_LIMIT" \
    --speed-time "$low_speed_time" \
    "$url" -o "$tmp_script"; then
    rm -f "$tmp_script"
    RUN_PANEL_INSTALLER_FAILURE_STAGE="download"
    return 1
  fi

  if [ ! -s "$tmp_script" ] || ! bash -n "$tmp_script"; then
    rm -f "$tmp_script"
    RUN_PANEL_INSTALLER_FAILURE_STAGE="validation"
    return 1
  fi

  chmod 700 "$tmp_script"
  local rc=0

  if PANEL_URL="$PANEL_URL" \
    GITHUB_ACCELERATOR_ENABLED="$GITHUB_ACCELERATOR_ENABLED" \
    GITHUB_ACCELERATOR_URL="$GITHUB_ACCELERATOR_URL" \
    FORWARDX_AGENT_PANEL_FIRST="$FORWARDX_AGENT_PANEL_FIRST" \
    FORWARDX_INSTALL_MIMIC="$FORWARDX_INSTALL_MIMIC" \
    FORWARDX_INSTALL_NGINX="$FORWARDX_INSTALL_NGINX" \
    FORWARDX_MIMIC_INSTALLER_URL="$FORWARDX_MIMIC_INSTALLER_URL" \
    FORWARDX_MIMIC_VERSION="$FORWARDX_MIMIC_VERSION" \
    FORWARDX_REALM_VERSION_EXPLICIT="$FORWARDX_REALM_VERSION_EXPLICIT" \
    FORWARDX_REALM_VERSION="$FORWARDX_REALM_VERSION" \
    bash "$tmp_script" "$mode" "$token" </dev/null; then
    rm -f "$tmp_script"
    return 0
  else
    rc=$?
  fi

  rm -f "$tmp_script"
  RUN_PANEL_INSTALLER_FAILURE_STAGE="execute"
  return "$rc"
}

do_install() {
  require_root
  local agent_token="$1"

  if [ -z "$agent_token" ]; then
    echo "[错误] install 需要 Agent Token"
    echo "用法: PANEL_URL=\"http://your-panel:9810\" bash install-agent.sh install YOUR_TOKEN"
    exit 1
  fi

  if [ -z "${PANEL_URL:-}" ]; then
    echo "[错误] 缺少 PANEL_URL"
    echo "用法: PANEL_URL=\"http://your-panel:9810\" bash install-agent.sh install YOUR_TOKEN"
    exit 1
  fi

  echo "======================================"
  echo "  ForwardX Agent 安装程序（GitHub 入口）"
  echo "======================================"
  echo "Panel URL: ${PANEL_URL}"
  echo ""

  echo "[信息] 正在从面板获取安装脚本..."
  if run_panel_installer "install" "$agent_token" 60; then
    return 0
  else
    local rc=$?
    echo ""
    case "$RUN_PANEL_INSTALLER_FAILURE_STAGE" in
      download) echo "[错误] 无法从面板获取安装脚本"; echo "       请检查面板地址和网络连接" ;;
      validation) echo "[错误] 面板返回的 Agent 安装脚本无效，安装已中止" ;;
      *) echo "[错误] Agent 安装脚本执行失败（退出码: $rc）"; echo "       请查看上方具体错误；如果是转发组件失败，可使用 fwxm agent tools install <组件> 重试" ;;
    esac
    exit "$rc"
  fi
}

do_upgrade() {
  require_root
  local override_token="$1"

  read_existing_config
  PANEL_URL="${PANEL_URL:-${EXISTING_PANEL_URL:-}}"
  local agent_token="${override_token:-${EXISTING_TOKEN:-}}"

  if [ -z "${PANEL_URL:-}" ]; then
    echo "[错误] 未找到 PANEL_URL"
    echo "用法: PANEL_URL=\"http://your-panel:9810\" bash install-agent.sh upgrade [YOUR_TOKEN]"
    exit 1
  fi

  echo "======================================"
  echo "  ForwardX Agent 升级程序"
  echo "======================================"
  echo "Panel URL: ${PANEL_URL}"
  echo ""

  echo "[信息] 正在从面板获取最新安装脚本..."
  if run_panel_installer "upgrade" "$agent_token" 60; then
    return 0
  else
    local rc=$?
    echo ""
    case "$RUN_PANEL_INSTALLER_FAILURE_STAGE" in
      download) echo "[错误] 升级失败：无法从面板获取安装脚本"; echo "       请检查面板地址和网络连接" ;;
      validation) echo "[错误] 升级失败：面板返回的 Agent 安装脚本无效" ;;
      *) echo "[错误] Agent 升级脚本执行失败（退出码: $rc）"; echo "       请查看上方具体错误；如果是转发组件失败，可使用 fwxm agent tools install <组件> 重试" ;;
    esac
    exit "$rc"
  fi
}

do_install_tool() {
  require_root
  local tool="$1"
  case "$tool" in realm|gost|iptables|nftables|socat|nginx|mimic) ;; *) echo '[错误] 不支持的转发组件'; return 1 ;; esac
  read_existing_config
  PANEL_URL="${PANEL_URL:-${EXISTING_PANEL_URL:-}}"
  [ -n "$PANEL_URL" ] || { echo '[错误] 未找到面板地址，请先安装 Agent 或设置 PANEL_URL'; return 1; }
  if ! run_panel_installer install-tool "$tool"; then
    echo '[错误] 组件安装失败，请检查上方日志；面板须支持 install-tool 命令。不会回退为 Agent 重装。' >&2
    return 1
  fi
}

do_uninstall() {
  require_root
  echo "======================================"
  echo "  ForwardX Agent 卸载程序（本地）"
  echo "======================================"

  remove_service_by_name "$SERVICE_NAME"
  remove_forwardx_services

  if command -v nft >/dev/null 2>&1; then
    nft delete table inet forwardx_connection_limits 2>/dev/null || true
  fi

  # Remove only distinct-IP admission owned by ForwardX, after stopping its
  # observer. Leave NAT, other applications' sets and unrelated chains alone.
  for bin in iptables ip6tables; do
    command -v "$bin" >/dev/null 2>&1 || continue
    for base in PREROUTING OUTPUT; do
      "$bin" -t mangle -S "$base" 2>/dev/null | grep -E -- '-j FWX_ID_[0-9a-f]{20}$' | sed 's/^-A/-D/' | while read -r rule; do
        "$bin" -w 5 -t mangle $rule 2>/dev/null || true
      done || true
    done
    chains=$("$bin" -t mangle -S 2>/dev/null | sed -nE 's/^-N (FWX_I[DU]_[0-9a-f]{20})$/\1/p') || true
    for chain in $chains; do "$bin" -w 5 -t mangle -F "$chain" 2>/dev/null || true; done
    for chain in $chains; do "$bin" -w 5 -t mangle -X "$chain" 2>/dev/null || true; done
  done
  if command -v ipset >/dev/null 2>&1; then
    for set in $(ipset list -name 2>/dev/null | grep -E '^FWX_I[AB]_[0-9a-f]{20}(_T)?$'); do ipset destroy "$set" 2>/dev/null || true; done
  fi

  for pid in $(pgrep -f "[/]usr/local/bin/forwardx-fxp" 2>/dev/null || true); do
    if [ "$pid" = "$$" ] || [ "$pid" = "$PPID" ]; then continue; fi
    kill "$pid" 2>/dev/null || true
  done
  for pid in $(pgrep -f "[/]usr/local/bin/forwardx-runtime" 2>/dev/null || true); do
    if [ "$pid" = "$$" ] || [ "$pid" = "$PPID" ]; then continue; fi
    kill "$pid" 2>/dev/null || true
  done
  for pid in $(pgrep -f "[/]usr/local/bin/forwardx-nginx" 2>/dev/null || true); do
    if [ "$pid" = "$$" ] || [ "$pid" = "$PPID" ]; then continue; fi
    kill "$pid" 2>/dev/null || true
  done
  for pid in $(pgrep -f "[/]usr/local/bin/forwardx-udp2raw" 2>/dev/null || true); do
    if [ "$pid" = "$$" ] || [ "$pid" = "$PPID" ]; then continue; fi
    kill "$pid" 2>/dev/null || true
  done
  for pid in $(pgrep -f "[r]ealm -l" 2>/dev/null || true); do
    if [ "$pid" = "$$" ] || [ "$pid" = "$PPID" ]; then continue; fi
    kill "$pid" 2>/dev/null || true
  done
  for pid in $(pgrep -f "[s]ocat.*LISTEN" 2>/dev/null || true); do
    if [ "$pid" = "$$" ] || [ "$pid" = "$PPID" ]; then continue; fi
    kill "$pid" 2>/dev/null || true
  done

  rm -f "$GO_AGENT_BIN" "$FXP_BIN" "$RUNTIME_BIN" "$NGINX_BIN" /usr/local/bin/forwardx-udp2raw
  rm -rf "$CONFIG_DIR" "$LEGACY_CONFIG_DIR" "$LOG_DIR" "$STATE_DIR" /etc/forwardx/runtime /etc/forwardx/realm /etc/forwardx-runtime /etc/forwardx-tunnel-runtime /etc/forwardx-gost /etc/forwardx-tunnels /etc/forwardx/nginx

  echo "[完成] Agent 已卸载"
}

if [ "$#" -eq 0 ] || [ "$ACTION" = menu ]; then
  [ "$#" -le 1 ] || { show_help; exit 1; }
  require_root
  if ! { exec 3<>/dev/tty; } 2>/dev/null; then
    echo '[错误] 请在交互式 Linux SSH 终端打开 Agent 菜单。' >&2
    exit 1
  fi
  exec 3>&-
  script_dir="$(dirname -- "${BASH_SOURCE[0]:-}")"
  if [ -r "$script_dir/agent-proxy.sh" ] && [ -r "$script_dir/forwardx-manage.sh" ] && [ -r "$script_dir/install-agent.sh" ]; then
    FORWARDX_MANAGE_DIR="$script_dir" bash "$script_dir/forwardx-manage.sh" agent
  else
    menu_dir="$(mktemp -d /tmp/forwardx-agent-menu.XXXXXX)"
    trap 'rm -f -- "$menu_dir/agent-proxy.sh" "$menu_dir/forwardx-manage.sh" "$menu_dir/install-agent.sh"; rmdir -- "$menu_dir"' EXIT
    for asset in agent-proxy.sh forwardx-manage.sh install-agent.sh; do
      curl -fsSL --connect-timeout "$FORWARDX_CURL_CONNECT_TIMEOUT" --max-time 60 \
        "https://raw.githubusercontent.com/poouo/Forwardx/main/scripts/$asset" -o "$menu_dir/$asset"
      [ -s "$menu_dir/$asset" ] && bash -n "$menu_dir/$asset" || exit 1
    done
    FORWARDX_MANAGE_DIR="$menu_dir" bash "$menu_dir/forwardx-manage.sh" agent
  fi
  exit
fi

configure_proxy "$@" || { echo '[ERROR] Invalid installation options or proxy configuration; cancelled.' >&2; exit 1; }
case "$ACTION" in
  help) show_help; exit 0 ;;
  install)
    do_install "$TOKEN"
    ;;
  upgrade|update)
    do_upgrade "$TOKEN"
    ;;
  install-tool)
    do_install_tool "$TOKEN"
    ;;
  uninstall|remove|delete)
    do_uninstall
    ;;
  *)
    show_help
    if [ -n "$ACTION" ]; then
      echo ""
      echo "[信息] 未知操作: $ACTION"
    fi
    exit 1
    ;;
esac

exit 0
