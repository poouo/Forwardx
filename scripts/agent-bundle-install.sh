#!/bin/bash
set -euo pipefail

bundle_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"

usage() {
  cat <<'EOF'
ForwardX Agent 本地安装包

  sudo bash install.sh          打开安装菜单
  sudo bash install.sh discover 使用面板的自动发现密钥接入
  sudo bash install.sh install  使用主机专属 Token 安装或恢复
  sudo bash install.sh upgrade  使用本机已有配置升级
  bash install.sh --check       校验文件和目标架构

自动化可通过 PANEL_URL 设置地址，并从标准输入传入一行密钥或 Token。
安装文件从包内读取，注册仍需连接面板。
EOF
}

case "${1:-}" in
  --help|-h) usage; exit 0 ;;
  --check|discover|install|upgrade|'') ;;
  *) usage >&2; exit 1 ;;
esac
if [ "$#" -gt 1 ]; then usage >&2; exit 1; fi

if [ "$(uname -s)" != Linux ]; then echo '[错误] 安装包只支持 Linux。' >&2; exit 1; fi
case "$(uname -m)" in
  x86_64|amd64) arch=amd64 ;;
  aarch64|arm64) arch=arm64 ;;
  *) echo '[错误] 当前 CPU 架构不受支持。' >&2; exit 1 ;;
esac
(cd "$bundle_dir" && sha256sum --quiet -c SHA256SUMS) || {
  echo '[错误] 安装包校验失败，请重新下载并解压。' >&2; exit 1;
}
if [ "$(cat "$bundle_dir/ARCH")" != "$arch" ]; then
  echo "[错误] 安装包架构不匹配，请下载 Linux $arch 版本。" >&2; exit 1
fi
if [ "${1:-}" = --check ]; then echo "[通过] Linux $arch 安装包校验成功。"; exit 0; fi

action="${1:-}"
if [ -z "$action" ]; then
  if [ ! -t 0 ]; then usage >&2; exit 1; fi
  printf '%s\n' '1) 使用自动发现密钥接入' '2) 使用主机专属 Token 安装或恢复' '3) 保留已有配置升级' '0) 退出'
  read -r -p '请选择 [1]: ' choice
  case "$choice" in
    ''|1) action=discover ;;
    2) action=install ;;
    3) action=upgrade ;;
    0) exit 0 ;;
    *) echo '[错误] 无效选项。' >&2; exit 1 ;;
  esac
fi

if [ "$(id -u)" != 0 ]; then echo '[错误] 请使用 root 权限运行。' >&2; exit 1; fi
for tool in curl iptables od; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "[错误] 缺少系统依赖 $tool，请用发行版软件包安装后重试。" >&2; exit 1
  fi
done
export PATH="$PATH:$bundle_dir/tools"
if ! jq --version >/dev/null 2>&1; then
  echo '[错误] jq 无法运行，请将安装包解压到允许执行程序的目录。' >&2; exit 1
fi
unset FORWARDX_AGENT_RELEASE_VERSION
export FORWARDX_INSTALL_MIMIC=no FORWARDX_INSTALL_NGINX=no

if [ "$action" = upgrade ]; then
  if [ ! -f /etc/forwardx/agent/config.json ] && [ ! -f /etc/forwardx-agent/config.json ]; then
    echo '[错误] 未找到已有 Agent 配置，请选择安装。' >&2; exit 1
  fi
  unset PANEL_URL
  exec bash "$bundle_dir/agent-setup.sh" upgrade
fi

if [ -z "${PANEL_URL:-}" ] && [ -t 0 ]; then
  read -r -p '面板地址（http:// 或 https://）: ' PANEL_URL
fi
case "${PANEL_URL:-}" in
  http://?*|https://?*) export PANEL_URL ;;
  *) echo '[错误] 请提供有效的面板地址。' >&2; exit 1 ;;
esac
if [ -t 0 ]; then
  read -rs -p '请输入自动发现密钥或主机专属 Token: ' credential
  printf '\n'
else
  IFS= read -r credential || true
fi
if [ -z "${credential:-}" ]; then echo '[错误] 缺少密钥或 Token。' >&2; exit 1; fi

if [ "$action" = discover ]; then
  export FORWARDX_LOCAL_AGENT_INSTALLER="$bundle_dir/agent-setup.sh"
  exec bash "$bundle_dir/discovery.sh" "$credential"
fi
exec bash "$bundle_dir/agent-setup.sh" install "$credential"
