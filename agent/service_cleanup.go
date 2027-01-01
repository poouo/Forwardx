package main

import (
	_ "embed"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

//go:embed service_cleanup.sh
var serviceCleanupScript string

var cleanupPrefix = "(\n" + strings.TrimSpace(strings.ReplaceAll(serviceCleanupScript, "\r\n", "\n")) + "\nfwx_cleanup_services remove "

const cleanupSuffix = " || exit 1\nfwx_flush_services\n)"

// An absent unit can still have an invocation or a dangling boot link.
func hasManagedServiceResidue(name string) bool {
	unit := name + ".service"
	for _, path := range []string{
		"/etc/systemd/system/" + unit, "/run/systemd/system/" + unit, "/usr/lib/systemd/system/" + unit, "/lib/systemd/system/" + unit,
		"/etc/init.d/" + name, "/etc/rc.d/init.d/" + name, "/run/systemd/generator.late/" + unit,
		"/sys/fs/cgroup/system.slice/" + unit, "/run/systemd/units/invocation:" + unit,
		managedServiceSignaturePath(name), "/etc/forwardx/realm/" + name + ".toml", "/var/log/forwardx-agent/" + name + ".log",
	} {
		if _, err := os.Lstat(path); !os.IsNotExist(err) {
			return true
		}
	}
	for _, pattern := range []string{
		"/etc/systemd/system/*.wants/" + unit, "/run/systemd/system/*.wants/" + unit,
		"/etc/systemd/system/*.requires/" + unit, "/run/systemd/system/*.requires/" + unit,
		"/etc/systemd/system/*.upholds/" + unit, "/run/systemd/system/*.upholds/" + unit,
		"/etc/runlevels/*/" + name, "/etc/rc?.d/[SK][0-9][0-9]" + name, "/etc/rc.d/rc?.d/[SK][0-9][0-9]" + name, "/etc/rc.d/[SK][0-9][0-9]" + name,
	} {
		matches, _ := filepath.Glob(pattern)
		for _, link := range matches {
			if info, err := os.Lstat(link); err == nil && info.Mode()&os.ModeSymlink != 0 {
				return true
			}
		}
	}
	return false
}

func uniqueServiceNames(names []string) []string {
	seen := make(map[string]bool, len(names))
	var result []string
	for _, raw := range names {
		if name := sanitizeServiceName(raw); name != "" && !seen[name] {
			seen[name] = true
			result = append(result, name)
		}
	}
	return result
}

func managedServiceCleanupShell(names ...string) string {
	unique := uniqueServiceNames(names)
	if len(unique) == 0 {
		return ":"
	}
	return cleanupPrefix + "'" + strings.Join(unique, "' '") + "'" + cleanupSuffix
}

// Match only an entire standalone command from older panels. Never drop a
// conditional cleanup (shared Nginx), additional commands or ownership checks.
const legacyCleanupTemplate = `if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then systemctl disable '@NAME@'.service 2>/dev/null || true; systemctl stop '@NAME@'.service 2>/dev/null || true; fi` +
	`; if command -v rc-service >/dev/null 2>&1; then rc-service '@NAME@' stop 2>/dev/null || true; fi` +
	`; if command -v rc-update >/dev/null 2>&1; then rc-update del '@NAME@' default 2>/dev/null || true; fi` +
	`; if [ -x /etc/init.d/@NAME@ ]; then /etc/init.d/@NAME@ stop 2>/dev/null || true; fi` +
	`; systemd_unit=/etc/systemd/system/@NAME@.service; systemd_removed=0` +
	`; if [ -e "$systemd_unit" ]; then rm -f "$systemd_unit"; systemd_removed=1; fi` +
	`; rm -f /etc/init.d/@NAME@ /var/lib/forwardx-agent/service_@NAME@.signature /var/log/forwardx-agent/@NAME@.log 2>/dev/null || true` +
	`; if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then if [ "$systemd_removed" = "1" ]; then systemctl daemon-reload 2>/dev/null || true; fi; systemctl reset-failed '@NAME@'.service 2>/dev/null || true; fi` +
	`; command -v update-rc.d >/dev/null 2>&1 && update-rc.d -f '@NAME@' remove >/dev/null 2>&1 || true` +
	`; command -v chkconfig >/dev/null 2>&1 && chkconfig '@NAME@' off >/dev/null 2>&1 || true`

func standaloneCleanupNames(cmd string) []string {
	if args, ok := strings.CutPrefix(cmd, cleanupPrefix); ok {
		args, ok = strings.CutSuffix(args, cleanupSuffix)
		if !ok || len(args) < 3 || args[0] != '\'' || args[len(args)-1] != '\'' {
			return nil
		}
		names := strings.Split(args[1:len(args)-1], "' '")
		for _, name := range names {
			if name == "" || sanitizeServiceName(name) != name {
				return nil
			}
		}
		return names
	}
	if strings.HasPrefix(cmd, "if command -v systemctl") {
		if _, tail, found := strings.Cut(cmd, "systemd_unit=/etc/systemd/system/"); found {
			name, _, ok := strings.Cut(tail, ".service;")
			if ok && strings.HasPrefix(name, "forwardx-") && sanitizeServiceName(name) == name &&
				cmd == strings.ReplaceAll(legacyCleanupTemplate, "@NAME@", name) {
				return []string{name}
			}
		}
	}
	return nil
}

// For apply batches keep ordering relative to writes, starts and checks.
func groupManagedCleanupCommands(commands []string) []string {
	filtered := make([]string, 0, len(commands))
	var pending []string
	flush := func() {
		if len(pending) > 0 {
			filtered = append(filtered, managedServiceCleanupShell(pending...))
			pending = nil
		}
	}
	for _, cmd := range commands {
		if strings.TrimSpace(cmd) == "" {
			continue
		}
		if names := standaloneCleanupNames(cmd); len(names) > 0 {
			pending = append(pending, names...)
			continue
		}
		flush()
		filtered = append(filtered, cmd)
	}
	flush()
	return filtered
}

// Standalone removals can share a daemon-reload with concurrent removals
// and starts. Nested commands keep their own flush before the next command.
const reloadSignal = "forwardx:units-changed"

func deferredCleanupShell(cmd string) string {
	return strings.TrimSuffix(cmd, "fwx_flush_services\n)") +
		"if [ \"$fx_reload\" = 1 ] && [ \"$fx_systemd\" = 1 ]; then echo " + reloadSignal + "; fi\n)"
}

func cleanupManagedService(names ...string) bool {
	names = uniqueServiceNames(names)
	if len(names) == 0 {
		return true
	}
	if !runShell(managedServiceCleanupShell(names...)) {
		return false
	}
	for _, name := range names {
		cacheManagedServiceActivity(name, false)
	}
	return true
}

// Called only after the port ownership and FXP handoff checks succeed.
func runManagedRemoval(a action) bool {
	names := managedServiceNamesForAction(a)
	port := strconv.Itoa(a.SourcePort)
	var local []string
	protocol := a.Protocol
	if a.RuleID > 0 && a.SourcePort > 0 && readRuleIDByPort(port) == a.RuleID {
		if _, _, p, ok := readTargetInfo(port); ok {
			protocol = p
		}
		local = managedRuleProtocolServiceNames(readForwardTypeByPort(port), a.SourcePort, protocol)
		names = append(names, local...)
	}
	var remaining []string
	for _, cmd := range a.Commands {
		if batch := standaloneCleanupNames(cmd); len(batch) > 0 {
			names = append(names, batch...)
		} else {
			remaining = append(remaining, cmd)
		}
	}
	if !cleanupManagedService(names...) {
		return false
	}
	if len(local) > 0 {
		cleanupManagedListenerFiles(local, port, protocol)
	}
	return runShellBatch(remaining)
}

func cleanupManagedListenerFiles(names []string, port, protocol string) {
	for _, name := range names {
		if strings.HasPrefix(name, "forwardx-realm-") {
			_ = runShell("rm -f /etc/forwardx/realm/" + name + ".toml /etc/forwardx/realm/" + name + ".toml.sha256 2>/dev/null || true")
		}
	}
	for _, cmd := range managedListenerCleanupCmdsForProtocol(port, protocol) {
		_ = runShell(cmd)
	}
}
