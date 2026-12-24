# OpenWrt 上的 ForwardX Agent

此目录提供 OpenWrt 服务脚本和 LuCI 中文配置页面。当前只支持 **x86_64**
和 **ARM64/aarch64**，不支持 ARMv7、MIPS 或 32 位平台。

软件包不会清空或替换 OpenWrt 防火墙。Agent 使用路由器已有的防火墙工具。
OpenWrt 24.x 通常使用 firewall4/nftables；安装了 iptables 兼容命令的系统也可供
Agent 使用。软件包不会自动安装或切换防火墙后端。

## 构建软件包

在安装 Go 1.24+ 和 Python 3 的构建环境运行：

```sh
bash scripts/build-openwrt-packages.sh
```

生成文件位于 `dist/openwrt/`。每个平台各有一个 Agent 二进制包和 LuCI 配置包，
使用 `opkg install` 安装对应架构的两个 `.ipk` 文件，分别是 Agent 服务包和 LuCI 界面包。

OpenWrt 插件不会通过面板一键升级。发现新版本时请下载匹配架构的新版 `forwardx-agent` 和 `luci-app-forwardx` IPK，并在路由器上自行安装升级。

安装后 Agent 默认关闭。进入 **LuCI → 服务 → ForwardX Agent → 配置**，填写面板地址。
新安装选择「密钥」，面板会为该设备分配专属 Agent Token。恢复原主机时选「Agent Token」，
在面板的 Agent 管理中复制对应主机的 Token。管理代理留空时直连面板。
切换面板域名时也要更新插件的面板地址，服务启动时会从 `/etc/config/forwardx` 重新生成 Agent 配置。

顶部的 **日志** 标签可查看启动错误、当前日志和最近的按日归档日志，也可以刷新或清空日志。
每个文件最多展示末尾 128 KiB。清空日志不会消除仍然存在的启动错误。
日志路径为 `/var/log/forwardx-agent/agent-go.log`，保留周期、单文件大小和目录大小
沿用常规 Agent 的策略，默认保留最近 3 天并自动轮转清理。

LuCI 软件包安装时只清理 LuCI 自身生成的菜单和 Lua 缓存，使新菜单可以显示，
不会重启网络、防火墙、ubus 或 uhttpd。

服务由 `procd` 管理。Agent 二进制安装在 `/usr/local/bin`，与现有 Agent 运行时路径一致。
