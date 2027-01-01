local m = Map("forwardx", translate("ForwardX Agent 设置"))
local s = m:section(NamedSection, "main", "forwardx", translate("面板连接设置"))
s.addremove = false

local enabled = s:option(Flag, "enabled", translate("启用 Agent"))
enabled.default = 0
enabled.rmempty = false
enabled.description = translate("启用后立即启动，并在设备重启后自动运行。")

local panel = s:option(Value, "panel_url", translate("面板地址"))
panel.placeholder = "https://panel.example.com"
panel.rmempty = false
function panel.validate(self, value)
	value = tostring(value or "")
	if value:match("^https?://[^%s/]+[^%s]*$") then
		return (value:gsub("/+$", ""))
	end
	return nil, translate("请输入有效的 HTTP 或 HTTPS 面板地址。")
end

local mode = s:option(ListValue, "connection_mode", translate("连接方式"))
mode:value("key", translate("密钥"))
mode:value("token", translate("Agent Token"))
mode.default = "key"
mode.rmempty = false
mode.description = translate("新安装选择接入密钥，恢复已连接的主机选择该主机的 Agent Token。")

local enrollment_key = s:option(Value, "enrollment_key", translate("密钥"))
enrollment_key.password = true
enrollment_key.rmempty = true
enrollment_key:depends("connection_mode", "key")
enrollment_key.description = translate("用于新机器首次注册。它只负责换取 Agent Token，不会用于心跳通信。")
function enrollment_key.validate(self, value)
	value = tostring(value or "")
	if value:match("^[a-fA-F0-9][a-fA-F0-9]+$") and #value == 64 then
		return value:lower()
	end
	return nil, translate("请输入 64 位十六进制接入密钥。")
end

local token = s:option(Value, "token", translate("Agent Token"))
token.password = true
token.rmempty = true
token:depends("connection_mode", "token")
token.description = translate("用于恢复已连接过的主机。请使用 Agent 管理中该主机的专属 Token。")
function token.validate(self, value)
	value = tostring(value or "")
	if value:match("^[a-fA-F0-9][a-fA-F0-9]+$") and #value == 64 then
		return value:lower()
	end
	return nil, translate("请输入 64 位十六进制 Agent Token。")
end

local interval = s:option(Value, "interval", translate("心跳间隔（秒）"))
interval.datatype = "uinteger"
interval.default = 30
interval.placeholder = "30"
interval.description = translate("小于 5 秒或无效时会使用默认值 30 秒。")

local proxy = s:option(Value, "proxy_url", translate("管理代理"))
proxy.placeholder = translate("留空时直连面板")
proxy.rmempty = true
proxy.description = translate("可选。留空时直连面板，支持 HTTP、HTTPS 或 SOCKS5 代理。")

local status = s:option(DummyValue, "_status", translate("服务状态"))
status.template = "forwardx/status"

function m.on_after_commit(self)
	local sys = require "luci.sys"
	sys.call("chmod 600 /etc/config/forwardx")
	local value = self.uci:get("forwardx", "main", "enabled")
	if value == "1" or value == "yes" then
		sys.call("/etc/init.d/forwardx-agent enable >/dev/null 2>&1")
		sys.call("/etc/init.d/forwardx-agent restart >/dev/null 2>&1")
	else
		sys.call("/etc/init.d/forwardx-agent disable >/dev/null 2>&1")
		sys.call("/etc/init.d/forwardx-agent stop >/dev/null 2>&1")
	end
end

return m
