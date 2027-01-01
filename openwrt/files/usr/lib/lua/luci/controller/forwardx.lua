module("luci.controller.forwardx", package.seeall)

local LOG_DIR = "/var/log/forwardx-agent"

local function log_files()
	local files = {}
	local fs = require "nixio.fs"
	local iterator = fs.dir(LOG_DIR)
	if iterator then
		for name in iterator do
			if name:match("^agent%-go%.log$") or name:match("^agent%-go%.%d%d%d%d%-%d%d%-%d%d%.log$") or name == "agent-upgrade.log" then
				local path = LOG_DIR .. "/" .. name
				local stat = fs.lstat(path)
				if stat and stat.type == "reg" then
					table.insert(files, { name = name, path = path, size = stat.size or 0, mtime = stat.mtime or 0 })
				end
			end
		end
	end
	table.sort(files, function(a, b)
		if a.name == "agent-go.log" then return b.name ~= a.name end
		if b.name == "agent-go.log" then return false end
		return a.name > b.name
	end)
	return files
end

local function read_log_tail(path, max_bytes)
	local file = io.open(path, "r")
	if not file then return "" end
	file:seek("end", 0)
	local size = file:seek()
	local start = math.max(0, (size or 0) - max_bytes)
	file:seek("set", start)
	local content = file:read("*a") or ""
	file:close()
	if start > 0 then
		content = "[仅显示文件末尾 " .. tostring(max_bytes) .. " 字节]\n" .. content
	end
	return content
end

function index()
	if not nixio.fs.access("/etc/config/forwardx") then return end
	local root = {"admin", "services", "forwardx"}
	entry(root, alias("admin", "services", "forwardx", "settings"), _("ForwardX Agent"), 70).dependent = false
	entry({"admin", "services", "forwardx", "settings"}, cbi("forwardx"), _("配置"), 1)
	entry({"admin", "services", "forwardx", "logs"}, call("logs"), _("日志"), 2).leaf = true
	entry({"admin", "services", "forwardx", "status"}, call("status")).leaf = true
	entry({"admin", "services", "forwardx", "clear"}, post("clear_logs")).leaf = true
end

local function service_state()
	local value = require("luci.model.uci").cursor():get("forwardx", "main", "enabled")
	local enabled = value == "1" or value == "yes"
	local autostart = require("luci.sys").call("/etc/init.d/forwardx-agent enabled >/dev/null 2>&1") == 0
	local running = require("luci.sys").call("pidof forwardx-agent >/dev/null 2>&1") == 0
	local message = enabled and not running and nixio.fs.readfile("/var/run/forwardx-agent/last-error") or ""
	if message:find("cannot reach panel", 1, true) then
		message = "暂时无法连接面板，正在自动重试注册。请检查面板地址、域名解析、HTTPS 连接及管理代理。"
	elseif message:find("panel rejected the key", 1, true) then
		message = "面板拒绝注册，请确认已开启自动发现并检查密钥。"
	elseif message:find("panel returned HTTP", 1, true) then
		message = "注册失败，面板返回 " .. (message:match("HTTP %d+") or "未知状态码")
	elseif message:find("enrollment failed", 1, true) then
		message = "注册失败，面板未返回有效的 Agent Token。"
	elseif message:find("not started", 1, true) then
		message = "请填写面板地址和对应的连接凭据。"
	elseif message:find("binaries are missing", 1, true) then
		message = "缺少 Agent 程序文件，请检查软件包。"
	elseif message:find("failed to write", 1, true) then
		message = "写入 Agent 配置失败，请检查存储空间和文件权限。"
	end
	if enabled and not autostart then
		message = "开机自启未生效，请重新保存并应用配置。" .. message
	end
	return { enabled = enabled, running = running, autostart = autostart, message = message }
end

function status()
	local http = require "luci.http"
	local state = service_state()
	state.firewall = (nixio.fs.access("/sbin/fw4") or nixio.fs.access("/usr/sbin/fw4")) and "firewall4 / nftables"
		or (nixio.fs.access("/usr/sbin/iptables") or nixio.fs.access("/sbin/iptables")) and "iptables" or "unknown"
	http.header("Cache-Control", "no-store")
	http.prepare_content("application/json")
	http.write_json(state)
end

function clear_logs()
	local ok = true
	for _, item in ipairs(log_files()) do
		if item.name == "agent-go.log" then
			local file = io.open(item.path, "w")
			if file then file:close() else ok = false end
		elseif not nixio.fs.unlink(item.path) then
			ok = false
		end
	end
	local url = require("luci.dispatcher").build_url("admin", "services", "forwardx", "logs")
	require("luci.http").redirect(url .. (ok and "?cleared=1" or "?cleared=0"))
end

function logs()
	local http = require "luci.http"
	http.header("Cache-Control", "no-store")
	require("luci.template").render("forwardx/logs", {
		files = log_files(), read_tail = read_log_tail,
		state = service_state(), cleared = http.formvalue("cleared")
	})
end
