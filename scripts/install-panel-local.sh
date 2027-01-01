#!/bin/bash
set -euo pipefail

ACTION="install"
APP_DIR="${FORWARDX_PANEL_DIR:-/opt/forwardx-panel}"
SERVICE_NAME="${FORWARDX_SERVICE_NAME:-forwardx-panel}"
PORT="${PORT:-9810}"
REPO_SLUG="${FORWARDX_GITHUB_REPO:-poouo/Forwardx}"
PANEL_BUNDLE_PREFIX="${FORWARDX_PANEL_BUNDLE_PREFIX:-forwardx-panel-v}"
PNPM_VERSION="${FORWARDX_PNPM_VERSION:-10.28.1}"
ASSETS_PENDING_EXIT_CODE=12
ENABLE_ADMIN_ACCOUNT="false"
SETUP_LANGUAGE="${FORWARDX_SETUP_LANGUAGE:-}"
GITHUB_ACCELERATOR_URL=""
GITHUB_ACCELERATOR_EXPLICIT="false"
if [ "${FORWARDX_GITHUB_ACCELERATOR_URL+x}" = "x" ]; then
  GITHUB_ACCELERATOR_URL="$FORWARDX_GITHUB_ACCELERATOR_URL"
  GITHUB_ACCELERATOR_EXPLICIT="true"
fi

usage() {
  cat <<EOF
Usage: $0 install|upgrade|uninstall|reset-admin|reset-password [--language zh-CN|en|auto] [--github-accelerator URL] [--enable-account]

Options:
  --language zh-CN|en|auto    Initial setup UI language; manual browser selection takes priority.
  --github-accelerator URL   Prefix GitHub API/raw/release URLs with this HTTP(S) accelerator.
  --enable-account           With reset-admin, enable the selected administrator account.

Environment:
  FORWARDX_SETUP_LANGUAGE          Same as --language; saved for the initial setup wizard.
  FORWARDX_GITHUB_ACCELERATOR_URL   Same as --github-accelerator; an explicit empty value disables it.
EOF
}

parse_args() {
  local action_seen="false"
  local value=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      install|upgrade|update|uninstall|remove|reset-admin|reset-password)
        if [ "$action_seen" = "true" ]; then
          echo "[ERROR] Multiple actions were provided: $1" >&2
          usage >&2
          exit 1
        fi
        ACTION="$1"
        action_seen="true"
        shift
        ;;
      --github-accelerator)
        if [ "$#" -lt 2 ] || [ -z "${2:-}" ]; then
          echo "[ERROR] --github-accelerator requires an HTTP(S) URL" >&2
          usage >&2
          exit 1
        fi
        GITHUB_ACCELERATOR_URL="$2"
        GITHUB_ACCELERATOR_EXPLICIT="true"
        shift 2
        ;;
      --github-accelerator=*)
        value="${1#*=}"
        if [ -z "$value" ]; then
          echo "[ERROR] --github-accelerator requires an HTTP(S) URL" >&2
          usage >&2
          exit 1
        fi
        GITHUB_ACCELERATOR_URL="$value"
        GITHUB_ACCELERATOR_EXPLICIT="true"
        shift
        ;;
      --enable-account)
        ENABLE_ADMIN_ACCOUNT="true"
        shift
        ;;
      --language)
        if [ "$#" -lt 2 ] || [ -z "${2:-}" ]; then
          echo "[ERROR] --language requires zh-CN, en or auto" >&2
          exit 1
        fi
        SETUP_LANGUAGE="$2"
        shift 2
        ;;
      --language=*)
        SETUP_LANGUAGE="${1#*=}"
        if [ -z "$SETUP_LANGUAGE" ]; then
          echo "[ERROR] --language requires zh-CN, en or auto" >&2
          exit 1
        fi
        shift
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        echo "[ERROR] Unknown argument: $1" >&2
        usage >&2
        exit 1
        ;;
    esac
  done
}

parse_args "$@"

validate_setup_language() {
  case "$SETUP_LANGUAGE" in
    ""|zh-CN|en|auto) ;;
    *)
      echo "[ERROR] Invalid setup language: use zh-CN, en or auto" >&2
      exit 1
      ;;
  esac
}

resolve_setup_language() {
  if [ -z "$SETUP_LANGUAGE" ]; then
    SETUP_LANGUAGE="$(get_env_value FORWARDX_SETUP_LANGUAGE || true)"
  fi
  validate_setup_language
}

validate_setup_language

if [ "$ENABLE_ADMIN_ACCOUNT" = "true" ] && [ "$ACTION" != "reset-admin" ] && [ "$ACTION" != "reset-password" ]; then
  echo "[ERROR] --enable-account is only valid with reset-admin" >&2
  exit 1
fi

valid_port() {
  local port="$1"
  [[ "$port" =~ ^[0-9]+$ ]] && [ "$port" -ge 1 ] && [ "$port" -le 65535 ]
}

normalize_version() {
  local raw="${1:-}"
  raw="${raw#v}"
  printf "%s\n" "$raw"
}

get_env_value() {
  local key="$1"
  local file="$APP_DIR/.env"
  if [ ! -f "$file" ]; then
    return 0
  fi
  grep -E "^${key}=" "$file" | tail -1 | sed -E "s/^${key}=//; s/^\"//; s/\"$//"
}

normalize_github_accelerator_url() {
  local value="${1:-}"
  local pattern='^https?://[^/?#[:space:]]+(/[^?#[:space:]]*)?$'
  value="$(printf "%s" "$value" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//; s#/*$##')"
  if [[ ! "$value" =~ $pattern ]]; then
    return 1
  fi
  case "$value" in
    *'$'*|*'`'*|*'\'*|*'"'*) return 1 ;;
  esac
  if [ -z "$value" ]; then
    return 1
  fi
  printf "%s\n" "$value"
}

resolve_github_accelerator() {
  local existing=""
  local normalized=""
  if [ "$GITHUB_ACCELERATOR_EXPLICIT" != "true" ]; then
    existing="$(get_env_value FORWARDX_GITHUB_ACCELERATOR_URL || true)"
    if [ -n "$existing" ]; then
      GITHUB_ACCELERATOR_URL="$existing"
    fi
  fi
  if [ -z "$GITHUB_ACCELERATOR_URL" ]; then
    export FORWARDX_GITHUB_ACCELERATOR_URL=""
    return
  fi
  if ! normalized="$(normalize_github_accelerator_url "$GITHUB_ACCELERATOR_URL")"; then
    echo "[ERROR] Invalid GitHub accelerator URL: $GITHUB_ACCELERATOR_URL" >&2
    echo "[INFO] Use an HTTP(S) base URL, for example: https://mirror.example.com" >&2
    exit 1
  fi
  GITHUB_ACCELERATOR_URL="$normalized"
  export FORWARDX_GITHUB_ACCELERATOR_URL="$GITHUB_ACCELERATOR_URL"
}

is_github_url() {
  local url="${1:-}"
  [[ "$url" =~ ^https?://([^/]+\.)?github\.com(/|$) ]] \
    || [[ "$url" =~ ^https?://raw\.githubusercontent\.com(/|$) ]] \
    || [[ "$url" =~ ^https?://([^/]+\.)?githubusercontent\.com(/|$) ]]
}

accelerated_github_url() {
  local url="$1"
  if [[ "$GITHUB_ACCELERATOR_URL" == https://* ]] && is_github_url "$url"; then
    printf "%s/%s\n" "$GITHUB_ACCELERATOR_URL" "$url"
  else
    printf "%s\n" "$url"
  fi
}

release_tag_from_url() {
  local url="$1"
  curl -fsSL --retry 3 --connect-timeout 10 "$url" \
    | sed -nE 's/.*"tag_name"[[:space:]]*:[[:space:]]*"v?([^"]+)".*/\1/p' \
    | head -1 || true
}

download_url_to_file() {
  local url="$1"
  local output="$2"
  local partial="${output}.part"
  local http_code=""
  rm -f "$partial"
  http_code="$(curl -fsSL --proto '=https' --proto-redir '=https' --retry 3 --connect-timeout 10 --write-out "%{http_code}" --output "$partial" "$url" 2>/dev/null || true)"
  if [ "$http_code" = "200" ]; then
    mv -f "$partial" "$output"
  else
    rm -f "$partial"
  fi
  printf "%s\n" "$http_code"
}

download_github_archive() {
  local url="$1"
  local output="$2"
  local digest_version="$3"
  local accelerated=""
  local http_code=""
  local expected="" checksum_status="" checksum_file
  checksum_file="$(mktemp)"
  checksum_status="$(download_url_to_file "$url.sha256" "$checksum_file")"
  if [ "$checksum_status" = "200" ]; then
    expected="$(awk -v name="$(basename "$url")" '$2 == name {print $1}' "$checksum_file")"
  fi
  rm -f "$checksum_file"
  if ! [[ "$expected" =~ ^[[:xdigit:]]{64}$ ]]; then
    # Older releases can still be downloaded directly over HTTPS.
    if [ "$checksum_status" != "404" ] || [ "$(printf '%s\n' 2.3.308 "$digest_version" | sort -V | head -n1)" != "$digest_version" ]; then
      printf 'checksum-%s\n' "$checksum_status"
      return
    fi
    expected=""
  fi
  accelerated="$(accelerated_github_url "$url")"
  if [ -n "$expected" ] && [ "$accelerated" != "$url" ]; then
    echo "[INFO] Trying GitHub accelerator: $accelerated" >&2
    http_code="$(download_url_to_file "$accelerated" "$output")"
    if [ "$http_code" = "200" ] && printf "%s  %s\n" "$expected" "$output" | sha256sum -c >/dev/null 2>&1 && tar -tzf "$output" >/dev/null 2>&1; then
      printf "%s\n" "$http_code"
      return
    fi
    if [ "$http_code" = "200" ]; then
      http_code="invalid-archive"
      rm -f "$output"
    fi
    echo "[WARN] GitHub accelerator request failed (HTTP ${http_code:-unknown}); falling back to GitHub." >&2
  fi
  http_code="$(download_url_to_file "$url" "$output")"
  if [ "$http_code" = "200" ] && [ -n "$expected" ] && ! printf "%s  %s\n" "$expected" "$output" | sha256sum -c >/dev/null 2>&1; then
    rm -f "$output"
    http_code="invalid-checksum"
  fi
  if [ "$http_code" = "200" ] && ! tar -tzf "$output" >/dev/null 2>&1; then
    rm -f "$output"
    http_code="invalid-archive"
  fi
  printf "%s\n" "$http_code"
}

read_install_port() {
  local default_port="${PORT:-9810}"
  local input=""

  if ! valid_port "$default_port"; then
    default_port="9810"
  fi

  if [ ! -r /dev/tty ] || [ ! -w /dev/tty ]; then
    PORT="$default_port"
    echo "[INFO] Non-interactive environment, use default web port: $PORT"
    return
  fi

  while true; do
    printf "Enter web listen port [default %s]: " "$default_port" > /dev/tty
    IFS= read -r input < /dev/tty || input=""
    input="${input//[[:space:]]/}"
    if [ -z "$input" ]; then
      PORT="$default_port"
      return
    fi
    if valid_port "$input"; then
      PORT="$input"
      return
    fi
    echo "[ERROR] Port must be a number in 1-65535, please retry." > /dev/tty
  done
}

json_escape() {
  printf "%s" "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'
}

read_secret() {
  local prompt="$1"
  local value=""
  if [ -r /dev/tty ] && [ -w /dev/tty ]; then
    printf "%s" "$prompt" > /dev/tty
    stty -echo < /dev/tty 2>/dev/null || true
    IFS= read -r value < /dev/tty || value=""
    stty echo < /dev/tty 2>/dev/null || true
    printf "\n" > /dev/tty
  fi
  printf "%s" "$value"
}

read_database_port() {
  local prompt="$1"
  local default_port="$2"
  local value=""
  while true; do
    printf "%s [%s]: " "$prompt" "$default_port" > /dev/tty
    IFS= read -r value < /dev/tty || value=""
    value="${value//[[:space:]]/}"
    [ -z "$value" ] && value="$default_port"
    if valid_port "$value"; then
      printf "%s" "$value"
      return
    fi
    echo "[ERROR] Port must be a number in 1-65535, please retry." > /dev/tty
  done
}

read_database_config() {
  local config_file="$APP_DIR/data/database.json"
  local choice host port user password database ssl
  if [ "$ACTION" != "install" ] || [ -f "$config_file" ]; then
    return
  fi
  if [ ! -r /dev/tty ] || [ ! -w /dev/tty ]; then
    echo "[INFO] Non-interactive environment, database can be selected on first panel visit."
    return
  fi

  echo "Select database type:" > /dev/tty
  echo "  1) SQLite local database (default)" > /dev/tty
  echo "  2) MySQL external database" > /dev/tty
  echo "  3) PostgreSQL external database" > /dev/tty
  printf "Enter choice [1]: " > /dev/tty
  IFS= read -r choice < /dev/tty || choice=""
  choice="${choice//[[:space:]]/}"
  [ -z "$choice" ] && choice="1"
  if [ "$choice" = "1" ]; then
    mkdir -p "$APP_DIR/data"
    cat > "$config_file" <<EOF
{
  "type": "sqlite",
  "setupPending": true,
  "sqlite": {
    "path": "$(json_escape "$APP_DIR/data/forwardx.db")"
  }
}
EOF
    chmod 600 "$config_file" 2>/dev/null || true
    return
  fi
  if [ "$choice" != "2" ] && [ "$choice" != "3" ]; then
    echo "[INFO] Unknown database choice, database can be selected on first panel visit." > /dev/tty
    return
  fi

  if [ "$choice" = "2" ]; then
    printf "MySQL host [127.0.0.1]: " > /dev/tty
    IFS= read -r host < /dev/tty || host=""
    host="${host:-127.0.0.1}"
    port="$(read_database_port "MySQL port" "3306")"
  else
    printf "PostgreSQL host [127.0.0.1]: " > /dev/tty
    IFS= read -r host < /dev/tty || host=""
    host="${host:-127.0.0.1}"
    port="$(read_database_port "PostgreSQL port" "5432")"
  fi
  printf "Database name [forwardx]: " > /dev/tty
  IFS= read -r database < /dev/tty || database=""
  database="${database:-forwardx}"
  printf "Database user [forwardx]: " > /dev/tty
  IFS= read -r user < /dev/tty || user=""
  user="${user:-forwardx}"
  password="$(read_secret "Database password: ")"
  printf "Enable SSL? [y/N]: " > /dev/tty
  IFS= read -r ssl < /dev/tty || ssl=""
  case "$ssl" in y|Y|yes|YES) ssl="true" ;; *) ssl="false" ;; esac

  mkdir -p "$APP_DIR/data"
  if [ "$choice" = "2" ]; then
    cat > "$config_file" <<EOF
{
  "type": "mysql",
  "setupPending": true,
  "mysql": {
    "host": "$(json_escape "$host")",
    "port": $port,
    "user": "$(json_escape "$user")",
    "password": "$(json_escape "$password")",
    "database": "$(json_escape "$database")",
    "ssl": $ssl
  }
}
EOF
  else
    cat > "$config_file" <<EOF
{
  "type": "postgresql",
  "setupPending": true,
  "postgresql": {
    "host": "$(json_escape "$host")",
    "port": $port,
    "user": "$(json_escape "$user")",
    "password": "$(json_escape "$password")",
    "database": "$(json_escape "$database")",
    "ssl": $ssl
  }
}
EOF
  fi
  chmod 600 "$config_file" 2>/dev/null || true
}

resolve_runtime_env() {
  resolve_setup_language
  local existing_port existing_jwt
  existing_port="$(get_env_value PORT || true)"
  existing_jwt="$(get_env_value JWT_SECRET || true)"

  if [ -n "$existing_port" ] && valid_port "$existing_port"; then
    PORT="$existing_port"
  elif ! valid_port "$PORT"; then
    PORT="9810"
  fi

  if [ -z "${JWT_SECRET:-}" ] && [ -n "$existing_jwt" ]; then
    JWT_SECRET="$existing_jwt"
  fi
  resolve_github_accelerator
}

require_root() {
  if [ "$(id -u)" != "0" ]; then
    echo "[ERROR] Please run as root"
    exit 1
  fi
}

shell_quote() {
  printf "'%s'" "$(printf "%s" "$1" | sed "s/'/'\\\\''/g")"
}

is_systemd_host() {
  command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]
}

write_openrc_service() {
  local node_bin="$1"
  cat > "/etc/init.d/$SERVICE_NAME" <<EOF
#!/sbin/openrc-run
name="$SERVICE_NAME"
description="ForwardX Panel"
command="/bin/sh"
# The Node entrypoint loads .env through dotenv/config; do not source it in a shell.
command_args="-lc $(shell_quote "cd \"$APP_DIR\" && exec env DOTENV_CONFIG_PATH=\"$APP_DIR/.env\" DOTENV_CONFIG_OVERRIDE=true \"$node_bin\" dist/index.js")"
command_background=true
pidfile="/run/\${RC_SVCNAME}.pid"
output_log="$APP_DIR/data/panel.log"
error_log="$APP_DIR/data/panel.log"
depend() {
  need net
}
EOF
  chmod 755 "/etc/init.d/$SERVICE_NAME"
}

write_sysv_service() {
  local node_bin="$1"
  cat > "/etc/init.d/$SERVICE_NAME" <<EOF
#!/bin/sh
### BEGIN INIT INFO
# Provides:          $SERVICE_NAME
# Required-Start:    \$network
# Required-Stop:     \$network
# Default-Start:     2 3 4 5
# Default-Stop:      0 1 6
# Short-Description: ForwardX Panel
### END INIT INFO
PIDFILE=/run/$SERVICE_NAME.pid
LOGFILE=$APP_DIR/data/panel.log
# The Node entrypoint loads .env through dotenv/config; do not source it in a shell.
CMD=$(shell_quote "cd \"$APP_DIR\" && exec env DOTENV_CONFIG_PATH=\"$APP_DIR/.env\" DOTENV_CONFIG_OVERRIDE=true \"$node_bin\" dist/index.js")
start() {
  mkdir -p /run "$APP_DIR/data"
  if [ -s "\$PIDFILE" ] && kill -0 "\$(cat "\$PIDFILE")" 2>/dev/null; then return 0; fi
  nohup sh -lc "\$CMD" >> "\$LOGFILE" 2>&1 &
  echo \$! > "\$PIDFILE"
}
stop() {
  if [ -s "\$PIDFILE" ]; then kill "\$(cat "\$PIDFILE")" 2>/dev/null || true; rm -f "\$PIDFILE"; fi
}
case "\$1" in
  start) start ;;
  stop) stop ;;
  restart) stop; sleep 1; start ;;
  status) [ -s "\$PIDFILE" ] && kill -0 "\$(cat "\$PIDFILE")" 2>/dev/null ;;
  *) echo "Usage: \$0 {start|stop|restart|status}"; exit 1 ;;
esac
EOF
  chmod 755 "/etc/init.d/$SERVICE_NAME"
}

write_service() {
  local node_bin
  node_bin="$(command -v node)"
  mkdir -p "$APP_DIR/data"
  if is_systemd_host; then
    local unit="/etc/systemd/system/$SERVICE_NAME.service" staged
    staged=$(mktemp "$unit.XXXXXX") || return 1
    cat > "$staged" <<EOF
[Unit]
Description=ForwardX Panel
After=network.target

[Service]
Type=simple
WorkingDirectory=$APP_DIR
EnvironmentFile=$APP_DIR/.env
ExecStart=$node_bin dist/index.js
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
    if [ -f "$unit" ] && cmp -s "$staged" "$unit"; then
      rm -f "$staged"
    else
      chmod 644 "$staged" && mv -f "$staged" "$unit" || { rm -f "$staged"; return 1; }
      systemctl daemon-reload || return 1
    fi
    SYSTEMCTL_SKIP_SYSV=1 systemctl enable --no-reload "$SERVICE_NAME"
  elif command -v rc-service >/dev/null 2>&1 && command -v rc-update >/dev/null 2>&1; then
    write_openrc_service "$node_bin"
    [ -e "/etc/runlevels/default/$SERVICE_NAME" ] || rc-update add "$SERVICE_NAME" default >/dev/null 2>&1 || true
  elif [ -d /etc/init.d ]; then
    write_sysv_service "$node_bin"
    if command -v update-rc.d >/dev/null 2>&1; then update-rc.d "$SERVICE_NAME" defaults >/dev/null 2>&1 || true
    elif command -v chkconfig >/dev/null 2>&1; then chkconfig "$SERVICE_NAME" on >/dev/null 2>&1 || true; fi
  else
    echo "[ERROR] Unsupported init system, please install systemd/OpenRC/SysV init support"
    exit 1
  fi
}

restart_service() {
  if is_systemd_host; then
    systemctl restart "$SERVICE_NAME"
  elif command -v rc-service >/dev/null 2>&1; then
    rc-service "$SERVICE_NAME" restart
  elif [ -x "/etc/init.d/$SERVICE_NAME" ]; then
    "/etc/init.d/$SERVICE_NAME" restart
  else
    echo "[ERROR] Service manager not found for $SERVICE_NAME"
    exit 1
  fi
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

remove_service() {
  fwx_cleanup_services remove "$SERVICE_NAME" && fwx_flush_services
}

confirm_yes() {
  local prompt="$1"
  local answer=""

  if [ -r /dev/tty ] && [ -w /dev/tty ]; then
    printf "%s" "$prompt" > /dev/tty
    IFS= read -r answer < /dev/tty || answer=""
  else
    echo "[INFO] Non-interactive environment, defaulting to N: $prompt"
  fi

  case "$answer" in
    y|Y|yes|YES) return 0 ;;
    *) return 1 ;;
  esac
}

latest_release_version() {
  local api_url="${FORWARDX_GITHUB_API_URL:-https://api.github.com/repos/${REPO_SLUG}/releases/latest}"
  local accelerated_url=""
  local tag=""
  accelerated_url="$(accelerated_github_url "$api_url")"
  if [ "$accelerated_url" != "$api_url" ]; then
    tag="$(release_tag_from_url "$accelerated_url")"
    if [ -n "$tag" ]; then
      printf "%s\n" "$tag"
      return
    fi
    echo "[WARN] GitHub accelerator version check failed; falling back to GitHub." >&2
  fi
  tag="$(release_tag_from_url "$api_url")"

  if [ -z "$tag" ]; then
    echo "[ERROR] Failed to resolve latest release version from GitHub API: $api_url"
    return 1
  fi
  printf "%s\n" "$tag"
}

resolve_release_version() {
  local requested="${FORWARDX_TARGET_VERSION:-}"
  local normalized=""

  if [ -n "$requested" ]; then
    normalized="$(normalize_version "$requested")"
  else
    normalized="$(latest_release_version)"
  fi

  if [[ ! "$normalized" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "[ERROR] Invalid release version: ${normalized:-<empty>}"
    return 1
  fi
  printf "%s\n" "$normalized"
}

panel_bundle_url() {
  local version="$1"
  local filename="${PANEL_BUNDLE_PREFIX}${version}.tar.gz"
  printf "https://github.com/%s/releases/download/v%s/%s\n" "$REPO_SLUG" "$version" "$filename"
}

node_major_version() {
  if ! command -v node >/dev/null 2>&1; then
    echo "0"
    return
  fi
  node -p "Number(process.versions.node.split('.')[0] || 0)" 2>/dev/null || echo "0"
}

has_local_base_deps() {
  command -v curl >/dev/null 2>&1 \
    && command -v tar >/dev/null 2>&1 \
    && command -v openssl >/dev/null 2>&1 \
    && { command -v xz >/dev/null 2>&1 || command -v unxz >/dev/null 2>&1; }
}

ensure_node_runtime() {
  local major="0"
  major="$(node_major_version)"
  if [ "$major" -ge 22 ]; then
    return
  fi

  echo "[INFO] Installing Node.js 22+ ..."
  if command -v apt-get >/dev/null 2>&1; then
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
    apt-get install -y -qq nodejs >/dev/null
  elif command -v dnf >/dev/null 2>&1; then
    curl -fsSL https://rpm.nodesource.com/setup_22.x | bash -
    dnf install -y -q nodejs
  elif command -v yum >/dev/null 2>&1; then
    curl -fsSL https://rpm.nodesource.com/setup_22.x | bash -
    yum install -y -q nodejs
  elif command -v zypper >/dev/null 2>&1; then
    zypper -n install nodejs22 npm22 || zypper -n install nodejs npm
  elif command -v apk >/dev/null 2>&1; then
    apk add --no-cache nodejs npm
  elif command -v pacman >/dev/null 2>&1; then
    pacman -Sy --noconfirm nodejs npm
  else
    echo "[ERROR] Unsupported package manager, please install Node.js 22+ manually"
    exit 1
  fi

  major="$(node_major_version)"
  if [ "$major" -lt 22 ]; then
    echo "[ERROR] Node.js 22+ is required, current major version is $major"
    exit 1
  fi
}

install_deps() {
  if has_local_base_deps; then
    echo "[INFO] Runtime base dependencies are already installed, skip package manager update."
  elif command -v apt-get >/dev/null 2>&1; then
    apt-get update -qq
    apt-get install -y -qq curl ca-certificates tar xz-utils openssl >/dev/null
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y -q curl ca-certificates tar xz openssl
  elif command -v yum >/dev/null 2>&1; then
    yum install -y -q curl ca-certificates tar xz openssl
  elif command -v zypper >/dev/null 2>&1; then
    zypper -n install curl ca-certificates tar xz openssl
  elif command -v apk >/dev/null 2>&1; then
    apk add --no-cache curl ca-certificates tar xz openssl
  elif command -v pacman >/dev/null 2>&1; then
    pacman -Sy --noconfirm curl ca-certificates tar xz openssl
  fi

  ensure_node_runtime

  if command -v corepack >/dev/null 2>&1; then
    corepack enable >/dev/null 2>&1 || true
    corepack prepare "pnpm@${PNPM_VERSION}" --activate >/dev/null 2>&1 || npm install -g "pnpm@${PNPM_VERSION}"
  else
    npm install -g "pnpm@${PNPM_VERSION}"
  fi
}

download_panel_bundle() {
  local version="$1"
  local tmp_dir url archive http_code
  tmp_dir="$(mktemp -d)"
  archive="$tmp_dir/panel.tar.gz"
  url="$(panel_bundle_url "$version")"

  echo "[INFO] Downloading panel bundle: $url"
  http_code="$(download_github_archive "$url" "$archive" "$version")"
  if [ "$PANEL_BUNDLE_PREFIX" = "forwardx-lite-v" ] && [ -z "${FORWARDX_PANEL_BUNDLE_PREFIX:-}" ] &&
      { [ "$http_code" = "404" ] || [ "$http_code" = "checksum-404" ]; }; then
    # Older releases only have the compatibility archive.
    PANEL_BUNDLE_PREFIX="forwardx-panel-v"
    url="$(panel_bundle_url "$version")"
    http_code="$(download_github_archive "$url" "$archive" "$version")"
  fi
  if [ "$http_code" = "404" ]; then
    rm -rf "$tmp_dir"
    echo "[INFO] Panel bundle for v$version is not available yet."
    echo "[INFO] GitHub Actions may still be building or uploading release assets. Please retry later."
    exit "$ASSETS_PENDING_EXIT_CODE"
  fi
  if [ "$http_code" != "200" ]; then
    rm -rf "$tmp_dir"
    if [ "$http_code" = "invalid-archive" ]; then
      echo "[ERROR] Downloaded panel bundle is not a valid tar.gz archive"
    else
      echo "[ERROR] Failed to download panel bundle from GitHub release (HTTP ${http_code:-unknown})"
    fi
    exit 1
  fi

  mkdir -p "$APP_DIR"
  rm -rf "$APP_DIR/dist" "$APP_DIR/client" "$APP_DIR/drizzle" "$APP_DIR/plugins" "$APP_DIR/scripts"
  rm -f "$APP_DIR/package.json" "$APP_DIR/pnpm-lock.yaml" "$APP_DIR/pnpm-workspace.yaml"

  if ! tar -xzf "$archive" -C "$APP_DIR"; then
    rm -rf "$tmp_dir"
    echo "[ERROR] Failed to extract panel bundle"
    exit 1
  fi
  rm -rf "$tmp_dir"
}

install_runtime_dependencies() {
  cd "$APP_DIR"
  rm -rf node_modules
  if [ -f pnpm-lock.yaml ]; then
    pnpm install --prod --frozen-lockfile
  else
    npm install --omit=dev
  fi
}

write_env() {
  local jwt_secret="${JWT_SECRET:-}"
  if [ -z "$jwt_secret" ]; then
    if ! jwt_secret="$(openssl rand -hex 32 2>/dev/null)" || [[ ! "$jwt_secret" =~ ^[0-9a-fA-F]{64}$ ]]; then
      echo "[ERROR] Unable to generate a cryptographically secure JWT secret; existing configuration was not changed." >&2
      return 1
    fi
  fi
  mkdir -p "$APP_DIR/data"
  (umask 077
  : >> "$APP_DIR/.env"
  chmod 600 "$APP_DIR/.env"
  cat > "$APP_DIR/.env" <<EOF
NODE_ENV=production
PORT=$PORT
DATABASE_CONFIG_PATH=$APP_DIR/data/database.json
SQLITE_PATH=$APP_DIR/data/forwardx.db
MYSQL_CONFIG_PATH=$APP_DIR/data/mysql.json
JWT_SECRET=$jwt_secret
FORWARDX_PORT_CONFIG_PATH=$APP_DIR/.env
FORWARDX_PORT_MANAGEMENT=local
FORWARDX_GITHUB_ACCELERATOR_URL="$GITHUB_ACCELERATOR_URL"
FORWARDX_SETUP_LANGUAGE=$SETUP_LANGUAGE
FORWARDX_UPGRADE_COMMAND="/bin/bash $APP_DIR/scripts/install-panel-local.sh upgrade"
EOF
  )
}

register_management_command() {
  local assets="$APP_DIR/dist/management"
  if [ -s "$assets/install-management.sh" ]; then
    source "$assets/install-management.sh"
    install_panel_management local "$assets" || echo '[WARN] fwxm setup failed; panel remains available.' >&2
  else echo '[WARN] Management assets unavailable in this release.' >&2; fi
}

install_panel() {
  local release_version
  require_root
  resolve_runtime_env
  if [ -z "${FORWARDX_PANEL_BUNDLE_PREFIX:-}" ] && [ ! -e "$APP_DIR/dist" ] &&
      [ ! -e "$APP_DIR/data" ] && [ ! -e "$APP_DIR/.env" ]; then
    PANEL_BUNDLE_PREFIX="forwardx-lite-v"
  fi
  read_install_port
  install_deps
  release_version="$(resolve_release_version)"
  download_panel_bundle "$release_version"
  install_runtime_dependencies
  write_env
  read_database_config
  write_service
  restart_service
  register_management_command
  echo "[DONE] ForwardX panel started (release v$release_version): http://SERVER_IP:$PORT"
}

upgrade_panel() {
  local release_version
  require_root
  resolve_runtime_env
  install_deps
  release_version="$(resolve_release_version)"
  download_panel_bundle "$release_version"
  install_runtime_dependencies
  write_env
  write_service
  restart_service
  register_management_command
  echo "[DONE] ForwardX panel upgraded to release v$release_version and restarted"
}

uninstall_panel() {
  require_root
  if ! confirm_yes "Confirm uninstall ForwardX local panel and remove service files? [y/N] "; then
    echo "[INFO] Uninstall cancelled"
    return
  fi
  remove_service

  if confirm_yes "Remove panel directory $APP_DIR ? [y/N] "; then
    rm -rf "$APP_DIR"
    echo "[DONE] Removed $APP_DIR"
  else
    echo "[DONE] Service uninstalled, kept $APP_DIR"
  fi
}

reset_admin_password() {
  require_root
  local node_bin password confirmation selector status
  node_bin="$(command -v node || true)"
  if [ -z "$node_bin" ]; then
    echo "[ERROR] Node.js is not installed on this host."
    return 1
  fi
  if [ ! -f "$APP_DIR/dist/reset-admin-password.js" ]; then
    echo "[ERROR] Password reset CLI is missing from $APP_DIR. Upgrade the panel first."
    return 1
  fi
  if [ ! -f "$APP_DIR/.env" ]; then
    echo "[ERROR] Panel environment file not found: $APP_DIR/.env"
    return 1
  fi
  if [ ! -r /dev/tty ] || [ ! -w /dev/tty ]; then
    echo "[ERROR] reset-admin requires an interactive SSH terminal."
    return 1
  fi

  echo "[WARN] This revokes all existing administrator sessions. Back up the database first."
  printf "Administrator username or email (blank if only one): " > /dev/tty
  IFS= read -r selector < /dev/tty || selector=""
  password="$(read_secret "New administrator password: ")"
  confirmation="$(read_secret "Confirm administrator password: ")"
  if [ "$password" != "$confirmation" ]; then
    echo "[ERROR] Password confirmation does not match."
    unset password confirmation selector
    return 1
  fi

  set +e
  (
    cd "$APP_DIR" || exit 1
    cli_args=(--stdin)
    if [ "$ENABLE_ADMIN_ACCOUNT" = "true" ]; then cli_args+=(--enable-account); fi
    printf '%s\n%s\n%s\n' "$selector" "$password" "$confirmation" \
      | env DOTENV_CONFIG_PATH="$APP_DIR/.env" DOTENV_CONFIG_OVERRIDE=true \
        "$node_bin" dist/reset-admin-password.js "${cli_args[@]}"
  )
  status=$?
  set -e
  unset password confirmation selector
  return "$status"
}

case "$ACTION" in
  install) install_panel ;;
  upgrade|update) upgrade_panel ;;
  uninstall|remove) uninstall_panel ;;
  reset-admin|reset-password) reset_admin_password ;;
  *)
    usage
    exit 1
    ;;
esac
