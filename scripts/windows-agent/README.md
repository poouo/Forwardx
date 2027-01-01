# Windows Agent

在 Windows 10/11 或 Windows Server 2016 及以上的 64 位系统上使用。Intel 和 AMD 选择 amd64，ARM 设备选择 arm64。请使用与面板配套的版本。

## 图形配置

在带桌面的 Windows 上，完整解压 ZIP 到独立目录，双击 `ForwardX.Config.exe`，确认管理员权限。需要 .NET Framework 4.7.2 或更高版本及 Windows PowerShell 5.1。请保留同目录的安装脚本、程序和校验文件。

1. 填写 HTTPS 面板地址。新主机选择「自动发现」，粘贴「主机管理 → 添加主机」中的接入密钥。恢复已有主机时，先停用原 Agent，再选择「使用专属令牌」并从令牌管理复制该主机的令牌。
2. 设置同步间隔（3 至 15 秒）。可选管理代理支持 HTTP、HTTPS、SOCKS5 和 SOCKS5H，需要填写端口。代理用于管理连接和版本检查，不影响业务转发。已有代理留空保留，取消勾选即可清除。
3. 「检测连接」仅测试面板接口可达性，不发送主机令牌。点击「安装并启动」后在面板确认主机上线。再次打开工具可保留或更换身份、修改设置、启停或重启服务、查看日志。重启期间转发会短暂中断。

工具打开时及持续打开期间每 6 小时检查一次 GitHub 稳定版，也可点击「检查更新」。检查按 Agent 版本和当前安装包架构匹配，不向 GitHub 发送面板地址或令牌。发现新版后点击「下载 v…」进入对应发布页，下载并校验 Windows ZIP，**解压到新目录**，关闭原工具，打开新版 `ForwardX.Config.exe` 并点击「用此包更新」。更新会保留本机配置和身份，检查更新不会自动下载或替换程序。

## PowerShell 安装

完整解压 ZIP，在解压目录打开管理员 PowerShell。

1. 执行 `powershell.exe -NoProfile -File .\install.ps1 -Check` 检查程序是否完整、架构是否可用。
2. 在面板「添加主机」中打开自动发现，复制 Windows 命令执行。也可运行 `powershell.exe -NoProfile -File .\install.ps1`，按提示输入 HTTPS 面板地址和接入密钥。恢复已有主机时使用专属命令（带 `-Recover`），确认接管后按提示输入 Agent 令牌。
3. 使用 `Get-Service ForwardXAgent` 查看服务。检查面板上线状态，按需在 Windows 防火墙和云安全组放行实际监听端口。安装程序不会修改防火墙。配置和日志位于 `%ProgramFiles%\ForwardX Agent`，请保护好配置和密钥。

从新版 ZIP 解压目录执行 `powershell.exe -NoProfile -File .\install.ps1 -Upgrade` 保留配置和身份升级。执行 `powershell.exe -NoProfile -File .\install.ps1 -Uninstall` 卸载服务并保留数据。若系统限制运行脚本，请先核对 GitHub Release 的 SHA256SUMS.windows，并遵循所在组织的脚本签名策略。

## 转发与隧道

在面板的端口转发组选择 GOST 直连，Windows 使用 Agent 内置的 TCP/UDP 代理，不需要额外下载 GOST。支持主机资源上报、Ping/TCPing/URL 探测、流量统计、限速、来源 IP 数和连接数限制、协议拦截及 TCP PROXY Protocol。Windows 按实际 TCP 连接和 UDP 会话立即计算来源 IP，UDP 空闲会话约两分钟后释放。限额减少只限制新连接。

Windows 和 Linux 可以混合组网，任一系统都可担任入口、中继或出口。请同步更新面板和各节点的 Agent、FXP 及 GOST 运行程序。支持 GOST 的 TCP、TLS、WSS、MTCP、MTLS、MWSS，ForwardX V1，V2 的 WireGuard、ForwardxWG、ForwardX UDP，以及 V3 的 HTTP、WebSocket 和 TLS。ZIP 已包含 `forwardx-runtime.exe` 和 `forwardx-fxp.exe`，升级时请使用完整安装包，保留全部程序。旧版仅支持直连的 Windows Agent 需要升级。

在「隧道管理」按网络环境选择连接方式。

- 「常规连接」支持多跳、中继故障切换、入口组、出口组和多出口负载均衡。每一跳都要能访问下一跳配置的连接地址和端口。
- 「内网穿透」由出口主动连接入口，支持单入口和单出口。请放行入口的回连端口，出口无需开放公网入站端口。反向 V3 使用独立连接，关闭多路复用。
- 含 Windows 节点的线路不能启用 Mimic 或 TCP Fast Open。WireGuard 和 ForwardxWG 仍需放行 UDP 线路端口。入口的业务端口按规则协议放行，本机回环端口无需对外开放。

Windows 暂不支持 Nginx Stream 隧道、独立转发链、Linux 转发工具、出站策略、内核插件、来源分析、流量耗尽关机与面板一键升级。面板短暂失联时保留当前监听，服务重启后需连接面板才能重新获取规则。
