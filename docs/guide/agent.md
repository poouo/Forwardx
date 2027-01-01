# 安装与维护 Agent

Agent 安装在负责转发的主机上。安装后可在面板「主机管理」查看在线状态和检测结果。Linux 主机可通过 SSH 管理，Windows 主机请按下方说明安装为系统服务。

## 首次安装

在面板进入「主机管理 → 添加主机」，复制安装命令并在目标 Linux 主机以 root 执行。安装成功后主机会自动出现在列表中，每台主机使用独立 Token。

如需让 Agent 优先从面板下载二进制文件，请在系统设置中开启「优先连接面板安装 Agent」，再复制安装命令。面板安装包附带当前版本的二进制文件和校验清单时，安装脚本可直接校验这些文件，无需另行访问 GitHub 获取校验值。旧版本或缺少清单时仍需访问发布源。此设置不替代系统软件源。

Linux 安装需要 root 权限，主机应能访问面板和软件源。

安装后在主机列表确认状态为在线。若未上线，先检查面板地址和网络连通性，再查看 Agent 日志：

```bash
fwxm agent status
fwxm agent logs
```

## Windows Agent

先更新到支持 Windows 的面板。使用 Windows 10/11 或 Windows Server 2016 及以上的 64 位系统，在 [GitHub Releases](https://github.com/poouo/Forwardx/releases) 选择与面板配套的 Agent。Intel 和 AMD 处理器下载 `forwardx-agent-bundle-windows-amd64.zip`，ARM 设备下载 `forwardx-agent-bundle-windows-arm64.zip`。可对照同一版本的 `SHA256SUMS.windows` 校验压缩包。

### 图形配置

在带桌面的 Windows 上，完整解压 ZIP 到独立目录，双击 `ForwardX.Config.exe`，确认管理员权限。需要 .NET Framework 4.7.2 或更高版本及 Windows PowerShell 5.1。请保留同目录的安装脚本、程序和校验文件。

1. 填写 HTTPS 面板地址。新主机选择「自动发现」，粘贴「主机管理 → 添加主机」中的接入密钥。恢复已有主机时，先停用原 Agent，再选择「使用专属令牌」并从令牌管理复制该主机的令牌。
2. 设置同步间隔（3 至 15 秒）。可选管理代理支持 HTTP、HTTPS、SOCKS5 和 SOCKS5H，需要填写端口。代理用于管理连接和版本检查，不影响业务转发。已有代理留空保留，取消勾选即可清除。
3. 「检测连接」仅测试面板接口可达性，不发送主机令牌。点击「安装并启动」后在面板确认主机上线。再次打开工具可保留或更换身份、修改设置、启停或重启服务、查看日志。重启期间转发会短暂中断。

工具打开时及持续打开期间每 6 小时检查一次 GitHub 稳定版，也可点击「检查更新」。检查按 Agent 版本和当前安装包架构匹配，不向 GitHub 发送面板地址或令牌。发现新版后点击「下载 v…」进入对应发布页，下载并校验 Windows ZIP，**解压到新目录**，关闭原工具，打开新版 `ForwardX.Config.exe` 并点击「用此包更新」。更新会保留本机配置和身份，检查更新不会自动下载或替换程序。

### PowerShell 安装

1. 将 ZIP 解压到单独目录，在该目录打开管理员 PowerShell。先运行 `powershell.exe -NoProfile -File .\install.ps1 -Check` 检查文件和架构。
2. 在「主机管理 → 添加主机」中启用自动发现，选择 HTTPS 面板地址，展开「安装 Windows Agent」，复制命令执行，按提示输入接入密钥。也可以直接运行下方第一条命令，按提示输入地址和密钥。恢复已有主机时，在令牌管理里使用该主机的 Windows 恢复命令，确认接管后输入专属 Agent 令牌。
3. 检查服务和面板在线状态。根据规则在 Windows 防火墙和云安全组放行对应的 TCP 或 UDP 端口。脚本不会自动修改防火墙。若组织限制运行 PowerShell 脚本，请遵循管理员的签名和执行策略。

```powershell
powershell.exe -NoProfile -File .\install.ps1
Get-Service ForwardXAgent
```

### 转发与隧道

在「端口转发组」中选择 GOST 直连。Windows 使用 Agent 内置代理，无需单独安装 GOST。支持 TCP、UDP、双协议、主机监控、Ping / TCPing / URL 探测、流量统计、限速、协议拦截和 TCP PROXY Protocol。账户和规则的连接数、来源 IP 数限制同时生效。Windows 按实际 TCP 连接和 UDP 会话即时计数，同一 IP 只占一个 IP 名额，UDP 会话空闲约两分钟后释放。调低限额只影响新连接。

Windows 和 Linux 可以混合组网，任一系统都可担任入口、中继或出口。请同步更新面板和各节点的 Agent、FXP 及 GOST 运行程序。支持 GOST 的 TCP、TLS、WSS、MTCP、MTLS、MWSS，ForwardX V1，V2 的 WireGuard、ForwardxWG、ForwardX UDP，以及 V3 的 HTTP、WebSocket 和 TLS。ZIP 已包含 `forwardx-runtime.exe` 和 `forwardx-fxp.exe`，升级时请使用完整安装包，保留全部程序。旧版仅支持直连的 Windows Agent 需要升级。

在「隧道管理」按网络环境选择连接方式。

- 「常规连接」支持多跳、中继故障切换、入口组、出口组和多出口负载均衡。每一跳都要能访问下一跳配置的连接地址和端口。
- 「内网穿透」由出口主动连接入口，支持单入口和单出口。请放行入口的回连端口，出口无需开放公网入站端口。反向 V3 使用独立连接，关闭多路复用。
- 含 Windows 节点的线路不能启用 Mimic 或 TCP Fast Open。WireGuard 和 ForwardxWG 仍需放行 UDP 线路端口。入口的业务端口按规则协议放行，本机回环端口无需对外开放。

Windows 暂不支持 Nginx Stream 隧道、独立转发链、Linux 转发工具、出站策略、内核插件、来源分析、流量耗尽关机与面板一键升级。面板短暂失联时保留当前监听，服务重启后需连接面板才能重新获取规则。

服务名为 `ForwardXAgent`，默认开机启动。配置、状态和日志位于 `%ProgramFiles%\ForwardX Agent`。从新版本的解压目录运行 `powershell.exe -NoProfile -File .\install.ps1 -Upgrade`，保留主机身份与配置。运行 `powershell.exe -NoProfile -File .\install.ps1 -Uninstall` 移除服务和程序，保留数据。请妥善保护配置中的令牌。

## 从 GitHub 下载安装包

适合目标主机访问 GitHub 困难的情况。在可访问 GitHub 的机器上打开 [GitHub Releases](https://github.com/poouo/Forwardx/releases)，下载对应架构的安装包并上传到目标 Linux 主机。`uname -m` 显示 `x86_64` 时选 `amd64`，显示 `aarch64` 时选 `arm64`。

以 `amd64` 为例：

```bash
tar -xzf forwardx-agent-bundle-linux-amd64.tar.gz
cd forwardx-agent-bundle-linux-amd64
sudo bash install.sh
```

菜单支持用「添加主机」的自动发现密钥接入、用「Agent 管理」里的主机专属 Token 恢复，以及沿用本机配置升级。新装时按提示输入面板地址和密钥，密钥输入不回显。升级将使用压缩包内的版本，已有规则和注册身份沿用原配置。

包内含 Agent、FXP、ForwardX GOST runtime、Realm、jq 和 `fwxm` 管理脚本。安装会先校验文件和架构，也可以单独运行 `bash install.sh --check`。`SHA256SUMS.agent-bundles` 可用于上传前验证外层压缩包。

安装不从 GitHub 或系统软件仓库下载程序，Agent 注册和运行仍需连接面板。目标机须已有 Bash、curl、iptables 和常规系统工具。nftables、socat、iperf3、Nginx 和 Mimic 等按发行版、内核与实际功能需求另装。

## 可选转发组件

在线安装 Agent 时，可以在从面板复制的完整命令末尾追加参数。保留 `bash -s --` 中的 `--`，将参数放在接入密钥或 Token 后面。

| Nginx（stream）选项 | 效果 |
| --- | --- |
| `--nginx y` 或 `--nginx=y` | 自动尝试安装。 |
| `--nginx n` 或 `--nginx=n` | 跳过安装。 |
| `--nginx ask` 或 `--nginx=ask` | 首次安装时交互询问。这是默认行为，直接回车或没有交互终端时跳过。 |

例如用通用接入命令安装 Nginx，并跳过 Mimic：

```bash
curl -fsSL https://panel.example.com/api/agent/discovery.sh \
  | bash -s -- YOUR_DISCOVERY_KEY --nginx y --mimic n
```

用主机专属 Token 恢复已有主机时，也可以显式跳过 Nginx：

```bash
curl -fsSL https://panel.example.com/api/agent/install.sh \
  | bash -s -- install YOUR_AGENT_TOKEN --nginx=n
```

Mimic 可通过 `--mimic y`、`--mimic n` 或 `--mimic ask` 单独配置。`--nginx` 的优先级高于 `FORWARDX_INSTALL_NGINX` [环境变量](./env-vars.md#agent-安装脚本相关变量)。

使用 GitHub 压缩包安装后，可在 `fwxm agent` 的「转发环境」里补装 Nginx，也可以执行 `fwxm agent tools install nginx`。这条命令也适用于通过在线脚本安装的主机。

## 恢复已有主机

换机或覆盖安装时，在「Agent 管理」找到原主机，使用终端按钮中的专属安装命令。它会沿用原 Token 和主机身份。需要新增一台机器时，请从「添加主机」获取通用安装命令，不要复用其他主机的 Token。

接管和换机不会自动迁移云服务商的 NAT、防火墙或网卡设置。更换机器后请确认这些网络配置仍然适用。

## 通过 SSH 管理

新版安装器提供 `fwxm` 管理命令。登录 Agent 主机后运行：

```bash
fwxm
```

同一台机器同时安装面板和 Agent 时，先选择 Agent；也可以直接运行 `fwxm agent`。没有安装 Agent 时，可以运行安装脚本打开菜单：

```bash
curl -fsSL https://raw.githubusercontent.com/poouo/Forwardx/main/scripts/install-agent.sh | sudo bash
```

无参数运行会进入交互菜单，不会直接开始安装或升级。菜单提供 Agent 安装、状态与日志查看、启动/停止/重启、升级、修复和卸载。

菜单中的「配置面板地址和 Token」用于修改 Agent 本机连接的面板地址及 Token。Token 输入留空时沿用现有值，保存后会重启 Agent。若切换面板，请填写目标面板为该主机提供的 Token。

「代理设置」可以查看当前代理（凭据会隐藏）、设置 HTTP/SOCKS 代理或切回直连。更详细的代理使用方法见[代理配置](./agent-proxy-manager.md)。

「转发环境」可查看 Realm、GOST、iptables、nftables、socat、Nginx 和 Mimic 的检测结果及路径。缺少某个组件时，在该菜单选择安装，或执行：

```bash
fwxm agent tools install
```

随后从列表选择要补装的组件。也可以指定名称，例如 `fwxm agent tools install nginx`。这会单独安装所选工具，不需要重新安装 Agent。检测到工具文件只说明程序存在，不代表规则或转发链路已正常工作。

完整命令列表和菜单说明见 [SSH 管理](./ssh-management.md)。

## 修改单台主机的面板入口

需要让某台主机通过独立域名或端口连接面板时，在「主机管理 → 编辑主机 → 其他配置」开启「Agent 面板连接地址」，填写指向同一面板的 HTTP/HTTPS 地址。

该设置只影响所选主机的 Agent 通信，不会改变用户访问面板或业务转发的地址。反向代理需由管理员配置，并正确支持 Agent API 和持续连接。

如果设置错误导致 Agent 离线，先修正面板中的主机设置，再通过 SSH 修改 `/etc/forwardx/agent/config.json` 中的 `panelUrl`，最后重启 Agent：

```bash
sudo fwxm agent restart
```

## 升级与修复

可在主机管理页面升级，也可以登录 Agent 主机执行：

```bash
fwxm agent upgrade
```

升级会沿用本机保存的面板地址、Token 和代理配置。若只是缺少某个转发工具，请使用上面的「转发环境」安装入口补装。

Agent 无法正常运行时，可运行 `fwxm agent repair` 重新安装当前可用版本并保留配置。升级和修复可能重启 Agent 或转发运行时，已有连接可能短暂中断。

## 卸载

```bash
fwxm agent uninstall
```

卸载前会要求确认，并停止 Agent 管理的转发服务。卸载后如需重新接入，请从面板获取对应的安装命令。

## 常用路径

| 用途 | 路径 |
| --- | --- |
| 面板地址、Token 和代理配置 | `/etc/forwardx/agent/config.json` |
| Agent 日志 | `/var/log/forwardx-agent/agent-go.log` |
| 升级日志 | `/var/log/forwardx-agent/agent-upgrade.log` |
| 管理命令辅助文件 | `/etc/forwardx/manage/` |

配置文件包含 Agent Token 和代理凭据，请勿公开或发送给他人。优先使用 `fwxm agent info` 查看信息，输出会隐藏敏感字段。
