#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="$ROOT_DIR/dist/openwrt"
AGENT_OUT="$ROOT_DIR/dist/agent"
VERSION="$(sed -nE 's/.*AGENT_VERSION[[:space:]]*=[[:space:]]*"([^"]+)".*/\1/p' "$ROOT_DIR/shared/versions.ts" | head -n 1)"
PACKAGE_REVISION="${PACKAGE_REVISION:-10}"

if [[ -z "$VERSION" ]]; then
  echo "AGENT_VERSION was not found" >&2
  exit 1
fi
command -v go >/dev/null || { echo "Go 1.24+ is required" >&2; exit 1; }
PYTHON_BIN="${PYTHON_BIN:-python3}"
if ! command -v "$PYTHON_BIN" >/dev/null 2>&1 || ! "$PYTHON_BIN" --version >/dev/null 2>&1; then
  PYTHON_BIN="python"
fi
command -v "$PYTHON_BIN" >/dev/null || { echo "Python 3 is required" >&2; exit 1; }

if [[ ! -f "$AGENT_OUT/forwardx-agent-linux-amd64" || ! -f "$AGENT_OUT/forwardx-agent-linux-arm64" || \
      ! -f "$AGENT_OUT/forwardx-fxp-linux-amd64" || ! -f "$AGENT_OUT/forwardx-fxp-linux-arm64" || \
      ! -f "$AGENT_OUT/forwardx-runtime-linux-amd64" || ! -f "$AGENT_OUT/forwardx-runtime-linux-arm64" ]]; then
  bash "$ROOT_DIR/scripts/build-agent-release.sh"
fi
rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"

for target in amd64 arm64; do
  case "$target" in
    amd64) label=x86_64 ;;
    arm64) label=arm64 ;;
  esac
  work="$(mktemp -d)"
  trap 'rm -rf "$work"' EXIT
  mkdir -p "$work/core/usr/local/bin" "$work/core/etc/init.d" "$work/core/etc/config" "$work/core/etc/forwardx/agent"
  install -m 0755 "$AGENT_OUT/forwardx-agent-linux-$target" "$work/core/usr/local/bin/forwardx-agent"
  install -m 0755 "$AGENT_OUT/forwardx-fxp-linux-$target" "$work/core/usr/local/bin/forwardx-fxp"
  install -m 0755 "$AGENT_OUT/forwardx-runtime-linux-$target" "$work/core/usr/local/bin/forwardx-runtime"
  install -m 0755 "$ROOT_DIR/openwrt/files/etc/init.d/forwardx-agent" "$work/core/etc/init.d/forwardx-agent"
  install -m 0644 "$ROOT_DIR/openwrt/files/etc/config/forwardx" "$work/core/etc/config/forwardx"
  "$PYTHON_BIN" "$ROOT_DIR/scripts/build-openwrt-ipk.py" \
    --name forwardx-agent --version "$VERSION-$PACKAGE_REVISION" --architecture all \
    --root "$work/core" --output "$OUT_DIR/forwardx-agent-openwrt-$label.ipk" \
    --description "ForwardX Agent for OpenWrt $label" \
    --preinst "$ROOT_DIR/scripts/openwrt-preinst.sh" \
    --postinst "$ROOT_DIR/scripts/openwrt-postinst.sh" \
    --conffile /etc/config/forwardx

  mkdir -p "$work/luci/usr/lib/lua/luci/controller" "$work/luci/usr/lib/lua/luci/model/cbi" "$work/luci/usr/lib/lua/luci/view/forwardx"
  install -m 0644 "$ROOT_DIR"/openwrt/files/usr/lib/lua/luci/view/forwardx/*.htm "$work/luci/usr/lib/lua/luci/view/forwardx/"
  install -m 0644 "$ROOT_DIR/openwrt/files/usr/lib/lua/luci/controller/forwardx.lua" "$work/luci/usr/lib/lua/luci/controller/forwardx.lua"
  install -m 0644 "$ROOT_DIR/openwrt/files/usr/lib/lua/luci/model/cbi/forwardx.lua" "$work/luci/usr/lib/lua/luci/model/cbi/forwardx.lua"
  "$PYTHON_BIN" "$ROOT_DIR/scripts/build-openwrt-ipk.py" \
    --name luci-app-forwardx --version "$VERSION-$PACKAGE_REVISION" --architecture all \
    --root "$work/luci" --output "$OUT_DIR/luci-app-forwardx-openwrt-$label.ipk" \
    --depends 'forwardx-agent, luci-base, luci-compat' \
    --description "LuCI configuration for ForwardX Agent" \
    --postinst "$ROOT_DIR/scripts/openwrt-luci-postinst.sh"
  rm -rf "$work"
  trap - EXIT
done

(cd "$OUT_DIR" && sha256sum *.ipk > SHA256SUMS)
echo "OpenWrt packages written to $OUT_DIR"
