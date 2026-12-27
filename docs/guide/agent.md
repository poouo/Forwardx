# 安装与维护 Agent

Agent 安装在负责转发的 Linux 主机上。安装后可在面板「主机管理」查看在线状态和检测结果，也可通过 SSH 管理 Agent。

## 首次安装

在面板进入「主机管理 → 添加主机」，复制安装命令并在目标 Linux 主机以 root 执行。安装成功后主机会自动出现在列表中，每台主机使用独立 Token。

如需让 Agent 优先从面板下载二进制文件，请在系统设置中开启「优先连接面板安装 Agent」，再复制安装命令。面板安装包附带当前版本的二进制文件和校验清单时，安装脚本可直接校验这些文件，无需另行访问 GitHub 获取校验值。旧版本或缺少清单时仍需访问发布源。此设置不替代系统软件源。

首次安装需要 Linux 主机、root 权限，以及主机能够访问面板和软件/下载源。Agent 不支持安装在 Windows 上。

安装后在主机列表确认状态为在线。若未上线，先检查面板地址和网络连通性，再查看 Agent 日志：

```bash
fwxm agent status
fwxm agent logs
```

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
