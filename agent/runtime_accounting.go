package main

import (
	"fmt"
	"net"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

func nftRuleCleanupCmd(ruleID int) string {
	id := strconv.Itoa(ruleID)
	comment := "fwx-rule-" + id
	return "if nft list table inet forwardx >/dev/null 2>&1; then for c in prerouting postrouting forward traffic_prerouting traffic_postrouting traffic_forward; do for h in $(nft -a list chain inet forwardx \"$c\" 2>/dev/null | awk -v marker=\"" + comment + "\" '$0 ~ marker {print $NF}'); do nft delete rule inet forwardx \"$c\" handle \"$h\" 2>/dev/null; true; done; done; nft flush chain inet forwardx in_" + id + " 2>/dev/null; true; nft delete chain inet forwardx in_" + id + " 2>/dev/null; true; nft flush chain inet forwardx out_" + id + " 2>/dev/null; true; nft delete chain inet forwardx out_" + id + " 2>/dev/null; true; fi; true"
}

func nftPortCleanupCmd(port string, protocol string) string {
	protos := []string{"tcp", "udp"}
	if protocol == "tcp" || protocol == "udp" {
		protos = []string{protocol}
	}
	parts := make([]string, 0, len(protos))
	for _, proto := range protos {
		awk := fmt.Sprintf(`awk '/ %s dport %s( |$)/ && / dnat / {print $NF}'`, proto, port)
		parts = append(parts, fmt.Sprintf(`if nft list chain inet forwardx prerouting >/dev/null 2>&1; then for h in $(nft -a list chain inet forwardx prerouting 2>/dev/null | %s); do nft delete rule inet forwardx prerouting handle "$h" 2>/dev/null; true; done; fi`, awk))
	}
	return strings.Join(parts, "; ") + "; true"
}

func iptablesAgentBinaries() []string {
	return []string{"iptables", "ip6tables"}
}

func iptablesAgentAddress(value string) string {
	text := strings.TrimSpace(value)
	text = strings.TrimPrefix(strings.TrimSuffix(text, "]"), "[")
	return text
}

func iptablesAgentBinaryForTarget(targetIP string) string {
	if strings.Contains(iptablesAgentAddress(targetIP), ":") {
		return "ip6tables"
	}
	return "iptables"
}

func iptablesAgentIsIPAddress(value string) bool {
	return net.ParseIP(iptablesAgentAddress(value)) != nil
}

func iptablesAgentCountingForwardTargetRule(proto, port, target, targetPort string, inbound bool) string {
	match := fmt.Sprintf("-s %s --sport %s", target, targetPort)
	if inbound {
		match = fmt.Sprintf("-d %s --dport %s", target, targetPort)
	}
	return fmt.Sprintf("FORWARD -p %s -m conntrack --ctorigdstport %s %s", proto, port, match)
}

func iptablesAgentCommand(binary string, args string, optional bool) string {
	if binary == "ip6tables" {
		if optional {
			return "if command -v ip6tables >/dev/null 2>&1; then ip6tables " + args + "; fi; true"
		}
		return "if command -v ip6tables >/dev/null 2>&1; then ip6tables " + args + "; else exit 1; fi"
	}
	cmd := "iptables " + args
	if optional {
		return cmd + "; true"
	}
	return cmd
}

func iptablesAgentEnsure(binary string, table string, rule string) string {
	tableArg := ""
	if table != "" {
		tableArg = "-t " + table + " "
	}
	cmd := "if " + binary + " " + tableArg + "-C " + rule + " 2>/dev/null; then :; else " + binary + " " + tableArg + "-A " + rule + "; fi"
	if binary == "ip6tables" {
		return "if command -v ip6tables >/dev/null 2>&1; then " + cmd + "; fi"
	}
	return cmd
}

func iptablesAgentDelete(binary string, table string, rule string) string {
	tableArg := ""
	if table != "" {
		tableArg = "-t " + table + " "
	}
	cmd := "while " + binary + " " + tableArg + "-C " + rule + " 2>/dev/null; do if " + binary + " " + tableArg + "-D " + rule + " 2>/dev/null; then :; else break; fi; done"
	if binary == "ip6tables" {
		return "if command -v ip6tables >/dev/null 2>&1; then " + cmd + "; fi; true"
	}
	return cmd + "; true"
}

func iptablesAgentDeleteByComment(binary string, table string, marker string) string {
	tableArg := ""
	if table != "" {
		tableArg = "-t " + table + " "
	}
	cmd := fmt.Sprintf(`%s %s-S 2>/dev/null | awk -v marker=%s '/^-A / {chain=$2; position[chain]++; if (index($0, marker)) {count++; chains[count]=chain; numbers[count]=position[chain]}} END {for (i=count; i>=1; i--) print chains[i], numbers[i]}' | while read -r chain number; do [ -n "$chain" ] && [ -n "$number" ] && %s %s-D "$chain" "$number" 2>/dev/null || true; done`, binary, tableArg, shellQuote(marker), binary, tableArg)
	if binary == "ip6tables" {
		return "if command -v ip6tables >/dev/null 2>&1; then " + cmd + "; fi; true"
	}
	return cmd + "; true"
}

func iptablesAgentDeleteCountingRules(binary string, port string) string {
	marker := "fwx-stat-" + port + ":"
	inChain := "FWX_IN_" + port
	outChain := "FWX_OUT_" + port
	cmd := fmt.Sprintf(`%s -t mangle -S 2>/dev/null | awk -v marker=%s -v in_chain=%s -v out_chain=%s '/^-A / {chain=$2; position[chain]++; matched=index($0, marker)>0; if (!matched) for (i=1; i<=NF; i++) if ($i==in_chain || $i==out_chain) {matched=1; break} if (matched) {count++; chains[count]=chain; numbers[count]=position[chain]}} END {for (i=count; i>=1; i--) print chains[i], numbers[i]}' | while read -r chain number; do [ -n "$chain" ] && [ -n "$number" ] && %s -t mangle -D "$chain" "$number" 2>/dev/null || true; done`, binary, shellQuote(marker), shellQuote(inChain), shellQuote(outChain), binary)
	if binary == "ip6tables" {
		return "if command -v ip6tables >/dev/null 2>&1; then " + cmd + "; fi; true"
	}
	return cmd + "; true"
}

func iptablesAgentFlush(binary string, table string, chain string) string {
	return iptablesAgentCommand(binary, "-t "+table+" -F "+chain+" 2>/dev/null", true)
}

func iptablesAgentDeleteChain(binary string, table string, chain string) string {
	return iptablesAgentCommand(binary, "-t "+table+" -X "+chain+" 2>/dev/null", true)
}

func iptablesAgentDnatTarget(targetIP string, targetPort int) string {
	host := iptablesAgentAddress(targetIP)
	port := strconv.Itoa(targetPort)
	if strings.Contains(host, ":") {
		return "[" + host + "]:" + port
	}
	return host + ":" + port
}

func iptablesAgentDeleteDnatRulesForPort(binary string, port string, protocol string) string {
	protos := []string{"tcp", "udp"}
	if protocol == "tcp" || protocol == "udp" {
		protos = []string{protocol}
	}
	parts := make([]string, 0, len(protos))
	for _, proto := range protos {
		awk := fmt.Sprintf(`awk '/^-A PREROUTING / && / -p %s / && /--dport %s( |$)/ && / -j DNAT / {sub(/^-A/, "-D"); print}'`, proto, port)
		parts = append(parts, fmt.Sprintf(`while rule=$(%s -t nat -S PREROUTING 2>/dev/null | %s | head -n 1) && [ -n "$rule" ]; do %s -t nat $rule 2>/dev/null || break; done`, binary, awk, binary))
	}
	cmd := strings.Join(parts, "; ")
	if binary == "ip6tables" {
		return "if command -v ip6tables >/dev/null 2>&1; then " + cmd + "; fi; true"
	}
	return cmd + "; true"
}

func iptablesAgentTargetCleanupCmds(port string, targetIP string, targetPort int, protocol string) []string {
	if strings.TrimSpace(port) == "" || !iptablesAgentIsIPAddress(targetIP) || targetPort <= 0 {
		return nil
	}
	target := iptablesAgentAddress(targetIP)
	targetPortText := strconv.Itoa(targetPort)
	binary := iptablesAgentBinaryForTarget(target)
	dnatTarget := iptablesAgentDnatTarget(target, targetPort)
	inMarker := "fwx-stat-" + port + ":in"
	outMarker := "fwx-stat-" + port + ":out"
	commands := []string{}
	for _, proto := range runtimeProtocols(protocol) {
		stateMatch := ""
		if proto == "tcp" {
			stateMatch = "-m state --state ESTABLISHED,RELATED "
		}
		rules := []struct {
			table string
			rule  string
		}{
			{"nat", fmt.Sprintf(`PREROUTING -p %s --dport %s -j DNAT --to-destination %s`, proto, port, dnatTarget)},
			{"nat", fmt.Sprintf(`POSTROUTING -p %s -d %s --dport %s -j MASQUERADE`, proto, target, targetPortText)},
			{"", fmt.Sprintf(`FORWARD -p %s -d %s --dport %s -j ACCEPT`, proto, target, targetPortText)},
			{"", fmt.Sprintf(`FORWARD -p %s -s %s --sport %s %s-j ACCEPT`, proto, target, targetPortText, stateMatch)},
			{"mangle", fmt.Sprintf(`FORWARD -p %s -d %s --dport %s -m comment --comment %q`, proto, target, targetPortText, inMarker)},
			{"mangle", fmt.Sprintf(`OUTPUT -p %s -d %s --dport %s -m comment --comment %q`, proto, target, targetPortText, inMarker)},
			{"mangle", fmt.Sprintf(`POSTROUTING -p %s -d %s --dport %s -m comment --comment %q`, proto, target, targetPortText, inMarker)},
			{"mangle", fmt.Sprintf(`PREROUTING -p %s -s %s --sport %s -m comment --comment %q`, proto, target, targetPortText, outMarker)},
			{"mangle", fmt.Sprintf(`INPUT -p %s -s %s --sport %s -m comment --comment %q`, proto, target, targetPortText, outMarker)},
			{"mangle", fmt.Sprintf(`FORWARD -p %s -s %s --sport %s -m comment --comment %q`, proto, target, targetPortText, outMarker)},
			{"mangle", fmt.Sprintf(`FORWARD -p %s -d %s --dport %s -j FWX_IN_%s`, proto, target, targetPortText, port)},
			{"mangle", fmt.Sprintf(`FORWARD -p %s -s %s --sport %s -j FWX_OUT_%s`, proto, target, targetPortText, port)},
		}
		for _, item := range rules {
			commands = append(commands, iptablesAgentDelete(binary, item.table, item.rule))
		}
	}
	return commands
}

func managedPortCleanupCmds(port string) []string {
	return managedPortCleanupCmdsWithNginx(port, true)
}

func managedPortCleanupCmdsWithNginx(port string, cleanupNginx bool) []string {
	inMarker := "fwx-stat-" + port + ":in"
	outMarker := "fwx-stat-" + port + ":out"
	cmds := append(managedListenerCleanupCmds(port),
		managedServiceCleanupShell("forwardx-socat-"+port),
		managedServiceCleanupShell("forwardx-socat-tcp-"+port),
		managedServiceCleanupShell("forwardx-socat-udp-"+port),
		managedServiceCleanupShell("forwardx-realm-"+port),
		managedServiceCleanupShell("forwardx-realm-tcp-"+port),
		managedServiceCleanupShell("forwardx-realm-udp-"+port),
		managedServiceCleanupShell("forwardx-realm-both-"+port),
		"rm -f /etc/forwardx/realm/forwardx-realm-"+port+".toml /etc/forwardx/realm/forwardx-realm-"+port+".toml.sha256 /etc/forwardx/realm/forwardx-realm-tcp-"+port+".toml /etc/forwardx/realm/forwardx-realm-tcp-"+port+".toml.sha256 /etc/forwardx/realm/forwardx-realm-udp-"+port+".toml /etc/forwardx/realm/forwardx-realm-udp-"+port+".toml.sha256 /etc/forwardx/realm/forwardx-realm-both-"+port+".toml /etc/forwardx/realm/forwardx-realm-both-"+port+".toml.sha256 2>/dev/null || true",
	)
	if cleanupNginx {
		cmds = append(cmds, managedNginxCleanupShell(port))
	}
	cmds = append(cmds, nftPortCleanupCmd(port, "both"), nftProcessCountingCleanupCmd(port))
	for _, binary := range iptablesAgentBinaries() {
		cmds = append(cmds,
			iptablesAgentDeleteByComment(binary, "mangle", inMarker),
			iptablesAgentDeleteByComment(binary, "mangle", outMarker),
		)
		cmds = append(cmds, iptablesAgentDeleteDnatRulesForPort(binary, port, "both"))
		directRules := []string{
			fmt.Sprintf(`PREROUTING -p tcp --dport %s -m comment --comment %q`, port, inMarker),
			fmt.Sprintf(`PREROUTING -p udp --dport %s -m comment --comment %q`, port, inMarker),
			fmt.Sprintf(`INPUT -p tcp --dport %s -m comment --comment %q`, port, inMarker),
			fmt.Sprintf(`INPUT -p udp --dport %s -m comment --comment %q`, port, inMarker),
			fmt.Sprintf(`POSTROUTING -p tcp --sport %s -m comment --comment %q`, port, outMarker),
			fmt.Sprintf(`POSTROUTING -p udp --sport %s -m comment --comment %q`, port, outMarker),
			fmt.Sprintf(`OUTPUT -p tcp --sport %s -m comment --comment %q`, port, outMarker),
			fmt.Sprintf(`OUTPUT -p udp --sport %s -m comment --comment %q`, port, outMarker),
		}
		for _, rule := range directRules {
			cmds = append(cmds, iptablesAgentDelete(binary, "mangle", rule))
		}
		legacyRules := []string{
			fmt.Sprintf(`PREROUTING -p tcp --dport %s -j FWX_IN_%s`, port, port),
			fmt.Sprintf(`PREROUTING -p udp --dport %s -j FWX_IN_%s`, port, port),
			fmt.Sprintf(`POSTROUTING -p tcp --sport %s -j FWX_OUT_%s`, port, port),
			fmt.Sprintf(`POSTROUTING -p udp --sport %s -j FWX_OUT_%s`, port, port),
			fmt.Sprintf(`INPUT -p tcp --dport %s -j FWX_IN_%s`, port, port),
			fmt.Sprintf(`INPUT -p udp --dport %s -j FWX_IN_%s`, port, port),
			fmt.Sprintf(`OUTPUT -p tcp --sport %s -j FWX_OUT_%s`, port, port),
			fmt.Sprintf(`OUTPUT -p udp --sport %s -j FWX_OUT_%s`, port, port),
			fmt.Sprintf(`FORWARD -p tcp -j FWX_IN_%s`, port),
			fmt.Sprintf(`FORWARD -p udp -j FWX_IN_%s`, port),
			fmt.Sprintf(`FORWARD -p tcp -j FWX_OUT_%s`, port),
			fmt.Sprintf(`FORWARD -p udp -j FWX_OUT_%s`, port),
		}
		for _, rule := range legacyRules {
			cmds = append(cmds, iptablesAgentDelete(binary, "mangle", rule))
		}
		cmds = append(cmds,
			iptablesAgentFlush(binary, "mangle", "FWX_IN_"+port),
			iptablesAgentDeleteChain(binary, "mangle", "FWX_IN_"+port),
			iptablesAgentFlush(binary, "mangle", "FWX_OUT_"+port),
			iptablesAgentDeleteChain(binary, "mangle", "FWX_OUT_"+port),
		)
	}
	cmds = append(cmds, "rm -f /var/lib/forwardx-agent/traffic_"+port+".prev /var/lib/forwardx-agent/port_"+port+".rule /var/lib/forwardx-agent/port_"+port+".fwtype /var/lib/forwardx-agent/port_"+port+".tunnel /var/lib/forwardx-agent/target_"+port+".info 2>/dev/null || true")
	if targetIP, targetPort, protocol, ok := readTargetInfo(port); ok {
		cmds = append(iptablesAgentTargetCleanupCmds(port, targetIP, targetPort, protocol), cmds...)
	}
	return cmds
}

func managedListenerCleanupCmds(port string) []string {
	cmds := append([]string{}, fxpPortCleanupCmds(port)...)
	cmds = append(cmds, managedListenerCleanupCmdsForProtocol(port, "both")...)
	return cmds
}

func managedListenerCleanupCmdsForProtocol(port string, protocol string) []string {
	protocol = normalizeRuntimeProtocol(protocol)
	cmds := []string{}
	seen := map[string]bool{}
	appendKill := func(pattern string) {
		if pattern == "" || seen[pattern] {
			return
		}
		seen[pattern] = true
		cmds = append(cmds, "for pid in $(pgrep -f '"+pattern+"' 2>/dev/null || true); do if [ \"$pid\" = \"$$\" ] || [ \"$pid\" = \"$PPID\" ]; then continue; fi; kill \"$pid\" 2>/dev/null || true; done")
	}
	for _, proto := range runtimeProtocols(protocol) {
		if proto == "udp" {
			appendKill("[s]ocat .*UDP.*LISTEN:" + port)
			appendKill("[r]ealm .*forwardx-realm-udp-" + port + "[.]toml")
			appendKill("[r]ealm .*forwardx-realm-both-" + port + "[.]toml")
			appendKill("[f]orwardx-udp2raw .*:" + port)
			continue
		}
		appendKill("[s]ocat .*TCP.*LISTEN:" + port)
		appendKill("[r]ealm .*forwardx-realm-" + port + "[.]toml")
		appendKill("[r]ealm .*forwardx-realm-tcp-" + port + "[.]toml")
		appendKill("[r]ealm .*forwardx-realm-both-" + port + "[.]toml")
	}
	return cmds
}

func managedNginxCleanupShell(port string) string {
	return "if [ -f /etc/forwardx/nginx/nginx.conf ] && grep -Eq \"listen .*:" + port + "( |;)|listen \\\\[::\\\\]:" + port + "( |;)|listen 0.0.0.0:" + port + "( |;)\" /etc/forwardx/nginx/nginx.conf 2>/dev/null; then listen_count=$(grep -E '^[[:space:]]*listen[[:space:]]+' /etc/forwardx/nginx/nginx.conf 2>/dev/null | wc -l | tr -d ' '); if [ \"${listen_count:-0}\" -le 1 ]; then " + managedServiceCleanupShell("forwardx-nginx") + "; else echo \"[nginx] keep shared forwardx-nginx while replacing port " + port + "\"; fi; fi"
}

func fxpPortCleanupCmds(port string) []string {
	return []string{
		"for pid in $(pgrep -f '[f]orwardx-fxp.*fxp-.*-" + port + "\\.json' 2>/dev/null || true); do if [ \"$pid\" = \"$$\" ] || [ \"$pid\" = \"$PPID\" ]; then continue; fi; kill \"$pid\" 2>/dev/null || true; done",
		"rm -f /run/forwardx-agent/fxp-*-" + port + ".json 2>/dev/null || true",
	}
}

func removeStateByPort(port string) {
	_ = os.Remove("/var/lib/forwardx-agent/port_" + port + ".rule")
	_ = os.Remove("/var/lib/forwardx-agent/port_" + port + ".fwtype")
	_ = os.Remove("/var/lib/forwardx-agent/port_" + port + ".tunnel")
	_ = os.Remove("/var/lib/forwardx-agent/target_" + port + ".info")
	_ = os.Remove("/var/lib/forwardx-agent/traffic_" + port + ".prev")
	invalidateTrafficPrev(port)
	clearFreshProcessConnectionCounter(port, 0)
	removeTunnelStateByPort(port)
	forgetCountingChainState(port)
}

func removeTunnelStateByPort(port string) {
	_ = os.Remove("/var/lib/forwardx-agent/tunnel_" + port + ".id")
	_ = os.Remove("/var/lib/forwardx-agent/tunnel_" + port + ".fwtype")
}

func atoi(s string) int {
	v, _ := strconv.Atoi(strings.TrimSpace(s))
	return v
}

const nftProcessTrafficTable = "forwardx_traffic"

func nftProcessCountingCleanupCmd(port string) string {
	marker := "fwx-stat-" + port + ":"
	return fmt.Sprintf(`if command -v nft >/dev/null 2>&1 && nft list table inet %s >/dev/null 2>&1; then for c in input output forward; do for h in $(nft -a list chain inet %s "$c" 2>/dev/null | awk -v marker=%s 'index($0, marker) {print $NF}'); do nft delete rule inet %s "$c" handle "$h" 2>/dev/null || true; done; done; fi; true`, nftProcessTrafficTable, nftProcessTrafficTable, shellQuote(marker), nftProcessTrafficTable)
}

func nftProcessCountingCmds(port int, protocol string) []string {
	p := strconv.Itoa(port)
	commands := []string{
		"nft add table inet " + nftProcessTrafficTable + " 2>/dev/null || true",
		"nft add chain inet " + nftProcessTrafficTable + " input '{ type filter hook input priority mangle; policy accept; }' 2>/dev/null || true",
		"nft add chain inet " + nftProcessTrafficTable + " output '{ type filter hook output priority mangle; policy accept; }' 2>/dev/null || true",
	}
	for _, proto := range runtimeProtocols(protocol) {
		inComment := shellQuote(`"fwx-stat-` + p + `:in"`)
		outComment := shellQuote(`"fwx-stat-` + p + `:out"`)
		connectionComment := shellQuote(`"fwx-stat-` + p + `:conn"`)
		commands = append(commands,
			fmt.Sprintf(`nft add rule inet %s input meta l4proto %s %s dport %s counter comment %s 2>/dev/null || nft add rule inet %s input meta l4proto %s %s dport %s comment %s counter`, nftProcessTrafficTable, proto, proto, p, inComment, nftProcessTrafficTable, proto, proto, p, inComment),
			fmt.Sprintf(`nft add rule inet %s output meta l4proto %s %s sport %s counter comment %s 2>/dev/null || nft add rule inet %s output meta l4proto %s %s sport %s comment %s counter`, nftProcessTrafficTable, proto, proto, p, outComment, nftProcessTrafficTable, proto, proto, p, outComment),
			fmt.Sprintf(`nft add rule inet %s input meta l4proto %s %s dport %s ct state new ct status != confirmed counter comment %s`, nftProcessTrafficTable, proto, proto, p, connectionComment),
		)
	}
	return commands
}

func nftProcessCountingEnsureCmds(port int, protocol string) []string {
	p := strconv.Itoa(port)
	commands := []string{
		"nft add table inet " + nftProcessTrafficTable + " 2>/dev/null || true",
		"nft add chain inet " + nftProcessTrafficTable + " input '{ type filter hook input priority mangle; policy accept; }' 2>/dev/null || true",
		"nft add chain inet " + nftProcessTrafficTable + " output '{ type filter hook output priority mangle; policy accept; }' 2>/dev/null || true",
	}
	for _, proto := range runtimeProtocols(protocol) {
		inMarker := "fwx-stat-" + p + ":in"
		outMarker := "fwx-stat-" + p + ":out"
		connectionMarker := "fwx-stat-" + p + ":conn"
		inMatch := proto + " dport " + p
		outMatch := proto + " sport " + p
		inAdd := fmt.Sprintf("nft add rule inet %s input meta l4proto %s %s dport %s counter comment %s 2>/dev/null || nft add rule inet %s input meta l4proto %s %s dport %s comment %s counter", nftProcessTrafficTable, proto, proto, p, shellQuote(`"`+inMarker+`"`), nftProcessTrafficTable, proto, proto, p, shellQuote(`"`+inMarker+`"`))
		outAdd := fmt.Sprintf("nft add rule inet %s output meta l4proto %s %s sport %s counter comment %s 2>/dev/null || nft add rule inet %s output meta l4proto %s %s sport %s comment %s counter", nftProcessTrafficTable, proto, proto, p, shellQuote(`"`+outMarker+`"`), nftProcessTrafficTable, proto, proto, p, shellQuote(`"`+outMarker+`"`))
		connectionAdd := fmt.Sprintf("nft add rule inet %s input meta l4proto %s %s dport %s ct state new ct status != confirmed counter comment %s", nftProcessTrafficTable, proto, proto, p, shellQuote(`"`+connectionMarker+`"`))
		commands = append(commands,
			fmt.Sprintf("if nft list chain inet %s input 2>/dev/null | grep -F %s | grep -F %s >/dev/null 2>&1; then :; else %s; fi", nftProcessTrafficTable, shellQuote(inMarker), shellQuote(inMatch), inAdd),
			fmt.Sprintf("if nft list chain inet %s output 2>/dev/null | grep -F %s | grep -F %s >/dev/null 2>&1; then :; else %s; fi", nftProcessTrafficTable, shellQuote(outMarker), shellQuote(outMatch), outAdd),
			fmt.Sprintf("if %s; then :; else %s; fi", nftProcessConnectionRuleCheckCmd(port, proto), connectionAdd),
		)
	}
	return commands
}

func nftProcessConnectionRuleCheckCmd(port int, protocol string) string {
	p := strconv.Itoa(port)
	marker := "fwx-stat-" + p + ":conn"
	inMatch := protocol + " dport " + p
	return fmt.Sprintf(
		"nft list chain inet %s input 2>/dev/null | grep -F %s | grep -F %s | grep -F %s | grep -F %s >/dev/null 2>&1",
		nftProcessTrafficTable, shellQuote(marker), shellQuote(inMatch), shellQuote("ct state new"), shellQuote("ct status != confirmed"),
	)
}

func nftProcessConnectionLayoutPresent(port int, protocol string) bool {
	if port <= 0 {
		return false
	}
	for _, proto := range runtimeProtocols(protocol) {
		if !runShellQuiet(nftProcessConnectionRuleCheckCmd(port, proto)) {
			return false
		}
	}
	return true
}

func iptablesProcessConnectionRule(port int, protocol string) string {
	marker := "fwx-stat-" + strconv.Itoa(port) + ":conn"
	return fmt.Sprintf(`INPUT -p %s --dport %d -m conntrack --ctstate NEW ! --ctstatus CONFIRMED -m comment --comment %q`, protocol, port, marker)
}

func iptablesProcessConnectionLayoutPresent(port int, protocol string) bool {
	if port <= 0 {
		return false
	}
	for _, binary := range iptablesAgentBinaries() {
		if !runShellQuiet("command -v " + binary + " >/dev/null 2>&1") {
			continue
		}
		complete := true
		for _, proto := range runtimeProtocols(protocol) {
			if !runShellQuiet(binary + " -t mangle -C " + iptablesProcessConnectionRule(port, proto) + " 2>/dev/null") {
				complete = false
				break
			}
		}
		if complete {
			return true
		}
	}
	return false
}

func iptablesProcessCountingCmds(port int, protocol string) []string {
	if port <= 0 {
		return nil
	}
	p := strconv.Itoa(port)
	inMarker := "fwx-stat-" + p + ":in"
	outMarker := "fwx-stat-" + p + ":out"
	commands := []string{}
	for _, binary := range iptablesAgentBinaries() {
		for _, proto := range runtimeProtocols(protocol) {
			commands = append(commands,
				iptablesAgentEnsure(binary, "mangle", fmt.Sprintf(`INPUT -p %s --dport %s -m comment --comment %q`, proto, p, inMarker)),
				iptablesAgentEnsure(binary, "mangle", fmt.Sprintf(`OUTPUT -p %s --sport %s -m comment --comment %q`, proto, p, outMarker)),
				iptablesAgentEnsure(binary, "mangle", iptablesProcessConnectionRule(port, proto)),
			)
		}
	}
	return commands
}

type countingRuleMode string

const (
	countingRuleNone      countingRuleMode = "none"
	countingRuleKernel    countingRuleMode = "kernel"
	countingRuleProcess   countingRuleMode = "process"
	countingLayoutVersion                  = "v2"
)

func countingRuleModeForForwardType(forwardType string) countingRuleMode {
	normalized := strings.ToLower(strings.TrimSpace(forwardType))
	if normalized == "nftables" || normalized == "forwardx" || strings.HasPrefix(normalized, "forwardx-") {
		return countingRuleNone
	}
	if normalized == "iptables" {
		return countingRuleKernel
	}
	return countingRuleProcess
}

func countingRuleInstallCmds(rule runningRule) []string {
	if rule.SourcePort <= 0 {
		return nil
	}
	p := strconv.Itoa(rule.SourcePort)
	inMarker := "fwx-stat-" + p + ":in"
	outMarker := "fwx-stat-" + p + ":out"
	mode := countingRuleModeForForwardType(rule.ForwardType)
	commands := []string{}
	if mode == countingRuleProcess {
		return nftProcessCountingCmds(rule.SourcePort, rule.Protocol)
	}
	if mode != countingRuleKernel {
		return commands
	}
	target := iptablesAgentAddress(rule.TargetIP)
	if !iptablesAgentIsIPAddress(target) || rule.TargetPort <= 0 {
		return commands
	}
	targetPort := strconv.Itoa(rule.TargetPort)
	binary := iptablesAgentBinaryForTarget(target)
	for _, proto := range runtimeProtocols(rule.Protocol) {
		inRule := iptablesAgentCountingForwardTargetRule(proto, p, target, targetPort, true) + fmt.Sprintf(` -m comment --comment %q`, inMarker)
		outRule := iptablesAgentCountingForwardTargetRule(proto, p, target, targetPort, false) + fmt.Sprintf(` -m comment --comment %q`, outMarker)
		commands = append(commands,
			iptablesAgentEnsure(binary, "mangle", inRule),
			iptablesAgentEnsure(binary, "mangle", outRule),
		)
	}
	return commands
}

func countingRuleCleanupCmds(port int) []string {
	if port <= 0 {
		return nil
	}
	p := strconv.Itoa(port)
	commands := []string{nftProcessCountingCleanupCmd(p)}
	for _, binary := range iptablesAgentBinaries() {
		commands = append(commands,
			iptablesAgentDeleteCountingRules(binary, p),
			iptablesAgentFlush(binary, "mangle", "FWX_IN_"+p),
			iptablesAgentDeleteChain(binary, "mangle", "FWX_IN_"+p),
			iptablesAgentFlush(binary, "mangle", "FWX_OUT_"+p),
			iptablesAgentDeleteChain(binary, "mangle", "FWX_OUT_"+p),
		)
	}
	return commands
}

func ensureCountingChains(rule runningRule) bool {
	return ensureCountingChainsWithCleanup(rule, true)
}

func ensureCountingChainsWithCleanup(rule runningRule, cleanup bool) bool {
	if rule.SourcePort <= 0 {
		return true
	}
	p := strconv.Itoa(rule.SourcePort)
	mode := countingRuleModeForForwardType(rule.ForwardType)
	if mode != countingRuleNone && kernelTrafficUnavailable() {
		return false
	}
	if mode == countingRuleKernel {
		target := iptablesAgentAddress(rule.TargetIP)
		if !iptablesAgentIsIPAddress(target) || rule.TargetPort <= 0 {
			if shouldLogAgentReport("traffic-counting-unresolved:"+p, 5*time.Minute) {
				logf("traffic counting repair deferred port=%s target=%s:%d type=%s reason=target-unresolved", p, rule.TargetIP, rule.TargetPort, rule.ForwardType)
			}
			return false
		}
	}
	if !cleanup {
		return ensureCountingChainsNonDestructive(rule, mode)
	}

	cleanupOK := runShellBatch(countingRuleCleanupCmds(rule.SourcePort))
	installOK := false
	backend := string(mode)
	if cleanupOK {
		switch mode {
		case countingRuleNone:
			installOK = true
		case countingRuleKernel:
			backend = iptablesAgentBinaryForTarget(rule.TargetIP)
			installOK = runShellQuiet("command -v "+backend+" >/dev/null 2>&1") && runShellBatch(countingRuleInstallCmds(rule))
		case countingRuleProcess:
			if runShellQuiet("command -v nft >/dev/null 2>&1") && runShellBatch(nftProcessCountingCmds(rule.SourcePort, rule.Protocol)) {
				backend = "nft"
				installOK = true
			} else {
				// Remove a partially installed nft layout before selecting the
				// iptables listener hooks as the sole authoritative backend.
				fallbackCleanupOK := runShellBatch(countingRuleCleanupCmds(rule.SourcePort))
				backend = "iptables"
				installOK = fallbackCleanupOK && runShellQuiet("command -v iptables >/dev/null 2>&1") && runShellBatch(iptablesProcessCountingCmds(rule.SourcePort, rule.Protocol))
			}
		}
	}
	ok := cleanupOK && installOK
	if ok && cleanup && mode == countingRuleProcess {
		markFreshProcessConnectionCounter(rule.SourcePort, rule.RuleID)
	}
	if !ok && shouldLogAgentReport("traffic-counting-repair:"+p, 5*time.Minute) {
		logf("traffic counting repair failed port=%s target=%s:%d protocol=%s type=%s mode=%s backend=%s cleanup=%v install=%v", p, rule.TargetIP, rule.TargetPort, rule.Protocol, rule.ForwardType, mode, backend, cleanupOK, installOK)
	}
	return ok
}

// ensureCountingChainsNonDestructive repairs missing rules without flushing
// existing chains. This preserves counters when only the Agent process was
// restarted and the firewall layout is still present.
func ensureCountingChainsNonDestructive(rule runningRule, mode countingRuleMode) bool {
	if mode == countingRuleNone {
		return true
	}
	if mode == countingRuleKernel {
		target := iptablesAgentAddress(rule.TargetIP)
		binary := iptablesAgentBinaryForTarget(target)
		return runShellQuiet("command -v "+binary+" >/dev/null 2>&1") && runShellBatch(countingRuleInstallCmds(rule))
	}
	nftAvailable := runShellQuiet("command -v nft >/dev/null 2>&1")
	nftConnectionLayoutPresent := nftAvailable && nftProcessConnectionLayoutPresent(rule.SourcePort, rule.Protocol)
	if nftAvailable && runShellBatch(nftProcessCountingEnsureCmds(rule.SourcePort, rule.Protocol)) {
		if nftConnectionLayoutPresent {
			clearFreshProcessConnectionCounter(strconv.Itoa(rule.SourcePort), rule.RuleID)
		} else {
			markFreshProcessConnectionCounter(rule.SourcePort, rule.RuleID)
		}
		return true
	}
	iptablesConnectionLayoutPresent := iptablesProcessConnectionLayoutPresent(rule.SourcePort, rule.Protocol)
	ok := runShellQuiet("command -v iptables >/dev/null 2>&1") && runShellBatch(iptablesProcessCountingCmds(rule.SourcePort, rule.Protocol))
	if ok {
		if iptablesConnectionLayoutPresent {
			clearFreshProcessConnectionCounter(strconv.Itoa(rule.SourcePort), rule.RuleID)
		} else {
			markFreshProcessConnectionCounter(rule.SourcePort, rule.RuleID)
		}
	}
	return ok
}

func ensureCountingChainsIfNeeded(r runningRule) {
	if r.SourcePort <= 0 {
		return
	}
	if countingRuleModeForForwardType(r.ForwardType) != countingRuleNone && kernelTrafficUnavailable() {
		if shouldLogAgentReport("traffic-counting-no-net-admin", 5*time.Minute) {
			logf("traffic kernel counting unavailable reason=CAP_NET_ADMIN-not-in-bounding-set; GOST/ForwardX can use native traffic counters; other engines need host permissions")
		}
		return
	}
	signature := countingChainRuleSignature(r)
	key := strconv.Itoa(r.SourcePort)
	countingChainMu.Lock()
	lastSig := countingChainSignatures[key]
	lastChecked := countingChainCheckedAt[key]
	if (lastSig == signature && !lastChecked.IsZero()) || countingChainRepairPending[key] {
		countingChainMu.Unlock()
		return
	}
	countingChainSignatures[key] = signature
	if lastSig != signature {
		countingChainCheckedAt[key] = time.Time{}
	}
	countingChainRepairCleanup[key] = lastSig != signature
	countingChainRepairPending[key] = true
	countingChainMu.Unlock()
	countingChainRepairWorkersOnce.Do(startCountingChainRepairWorkers)
	queued := r
	select {
	case countingChainRepairQueue <- &queued:
	default:
		countingChainMu.Lock()
		delete(countingChainRepairPending, key)
		delete(countingChainRepairCleanup, key)
		countingChainCheckedAt[key] = time.Time{}
		countingChainMu.Unlock()
		if shouldLogAgentReport("traffic-counting-queue-full", agentReportLogInterval) {
			logf("traffic counting repair queue full pending=%d", len(countingChainRepairQueue))
		}
	}
}

func startCountingChainRepairWorkers() {
	go countingChainRepairWorker()
}

func countingChainRepairWorker() {
	for queued := range countingChainRepairQueue {
		rule := *queued
		for atomic.LoadInt64(&actionPendingCount) > 0 || time.Since(agentProcessStartedAt) < countingChainRepairInitialDelay {
			time.Sleep(250 * time.Millisecond)
		}
		cleanup := true
		key := strconv.Itoa(rule.SourcePort)
		countingChainMu.Lock()
		if value, exists := countingChainRepairCleanup[key]; exists {
			cleanup = value
		}
		countingChainMu.Unlock()
		ok := true
		current, exists := desiredRunningRuleForStatePort(rule.RuleID, rule.SourcePort)
		if exists && countingChainRuleSignature(current) == countingChainRuleSignature(rule) {
			ok = ensureCountingChainsWithCleanup(rule, cleanup)
		} else {
			ok = false
		}
		finishCountingChainRepair(rule, ok)
		time.Sleep(countingChainRepairPace)
	}
}

func countingChainRuleSignature(rule runningRule) string {
	forwardType := strings.ToLower(strings.TrimSpace(rule.ForwardType))
	prefix := fmt.Sprintf("%s|%d|%s|%s", countingLayoutVersion, rule.SourcePort, forwardType, normalizeRuntimeProtocol(rule.Protocol))
	if countingRuleModeForForwardType(forwardType) != countingRuleKernel {
		return prefix
	}
	return fmt.Sprintf("%s|%s|%d", prefix, strings.TrimSpace(rule.TargetIP), rule.TargetPort)
}
