package main

import (
	"context"
	"encoding/base64"
	"net"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

const nginxWatchScope = "nginx-upstream"

type nginxTargetIssue struct {
	RuleID int    `json:"ruleId"`
	Target string `json:"target"`
	Port   int    `json:"port"`
	Reason string `json:"reason"`
	Entry  bool   `json:"entry,omitempty"`
}

// Protected by dnsWatchMu, replaced in full after each nginx reconciliation.
var nginxWatchNames []dnsWatchItem
var nginxIssues []nginxTargetIssue

func withNginxDNSWatches(items []dnsWatchItem) []dnsWatchItem {
	dnsWatchMu.Lock()
	defer dnsWatchMu.Unlock()
	return append(slices.Clone(items), nginxWatchNames...)
}

func nginxIssueSnapshot() []nginxTargetIssue {
	dnsWatchMu.Lock()
	defer dnsWatchMu.Unlock()
	return append([]nginxTargetIssue{}, nginxIssues...)
}

func publishNginxIssues(next []nginxTargetIssue) {
	dnsWatchMu.Lock()
	changed := !slices.Equal(nginxIssues, next)
	nginxIssues = next
	dnsWatchMu.Unlock()
	if changed {
		for _, issue := range next {
			logf("Nginx upstream rule=%d target=%s:%d reason=%s", issue.RuleID, issue.Target, issue.Port, issue.Reason)
		}
		wakeHeartbeat()
	}
}

type nginxDNSResult struct {
	ips    []string
	reason string
}

// Keep the exact upstream/server structure and failover directives emitted by
// ForwardX. Never rewrite listen, TLS, probe, or arbitrary user config lines.
var nginxUpstreamName = regexp.MustCompile("^  upstream fwx_(rule|tentry|texit_[0-9]+)_([0-9]+)(?:_[0-9]+)?_(?:tcp|udp) [{]$")
var nginxNumericHost = regexp.MustCompile("^[0-9.]+$")

type nginxEndpointLine struct {
	line, ruleID, port int
	entry              bool
	host, params       string
}

func nginxEndpoints(lines []string) ([]nginxEndpointLine, map[string]string) {
	var endpoints []nginxEndpointLine
	names := map[string]string{}
	var ruleID int
	var entry bool
	for i, line := range lines {
		if line == "  }" {
			ruleID = 0
			continue
		}
		if strings.HasPrefix(line, "  upstream ") {
			ruleID = 0
			if m := nginxUpstreamName.FindStringSubmatch(line); m != nil {
				ruleID, _ = strconv.Atoi(m[2])
				entry = m[1] == "tentry"
			}
			continue
		}
		if ruleID == 0 || !strings.HasPrefix(line, "    server ") {
			continue
		}
		addr, params, ok := strings.Cut(strings.TrimPrefix(line, "    server "), " ")
		if !ok || !strings.HasPrefix(params, "max_fails=") {
			continue
		}
		host, p, err := net.SplitHostPort(addr)
		if err != nil || net.ParseIP(host) != nil {
			continue
		}
		port, _ := strconv.Atoi(p)
		host = strings.ToLower(host)
		endpoints = append(endpoints, nginxEndpointLine{i, ruleID, port, entry, host, params})
		if normalizeDNSWatchHost(host) != "" && !nginxNumericHost.MatchString(host) {
			names[host] = host
		}
	}
	return endpoints, names
}

func nginxAnswers(names map[string]string, now time.Time, lookup func(string) []string) map[string]nginxDNSResult {
	missing := map[string]string{}
	watches := make([]dnsWatchItem, 0, len(names))
	dnsWatchMu.Lock()
	for name := range names {
		watches = append(watches, dnsWatchItem{Host: name, Scope: nginxWatchScope})
		_, failed := dnsWatchFailures[name]
		if len(dnsWatchSnapshot[name]) == 0 && !failed {
			missing[name] = name
		}
	}
	dnsWatchMu.Unlock()
	// Seed the first configuration without waiting for the next scheduled scan.
	initial := lookupWatchBatch(missing, lookup)
	dnsWatchMu.Lock()
	defer dnsWatchMu.Unlock()
	nginxWatchNames = watches
	results := make(map[string]nginxDNSResult, len(names))
	for name := range names {
		ips := dnsWatchSnapshot[name]
		at, failed := dnsWatchFailures[name]
		if len(ips) == 0 && !failed {
			ips = initial[name]
			if len(ips) > 0 {
				dnsWatchSnapshot[name] = ips
			} else {
				at, failed = now, true
				dnsWatchFailures[name] = now
			}
		}
		result := nginxDNSResult{ips: ips}
		if failed {
			if len(ips) > 0 && !at.IsZero() && now.Sub(at) < nginxDNSGrace {
				result.reason = "cached"
			} else {
				result = nginxDNSResult{reason: "dns"}
			}
		}
		results[name] = result
	}
	return results
}

func renderNginxTargets(data string, now time.Time, lookup func(string) []string) (string, []nginxTargetIssue) {
	lines := strings.Split(data, "\n")
	endpoints, names := nginxEndpoints(lines)
	answers := nginxAnswers(names, now, lookup)
	seen := map[nginxTargetIssue]bool{}
	var issues []nginxTargetIssue
	for _, ep := range endpoints {
		answer, ok := answers[ep.host]
		if !ok {
			answer.reason = "invalid"
		}
		if answer.reason != "" {
			issue := nginxTargetIssue{ep.ruleID, ep.host, ep.port, answer.reason, ep.entry}
			if !seen[issue] && len(issues) < 512 {
				issues = append(issues, issue)
				seen[issue] = true
			}
		}
		var servers []string
		for _, ip := range answer.ips {
			if net.ParseIP(ip) != nil {
				servers = append(servers, "    server "+net.JoinHostPort(ip, strconv.Itoa(ep.port))+" "+ep.params)
			}
		}
		if len(servers) == 0 {
			// Never dial a substitute destination. Keep a disabled peer so the
			// shared listener and unrelated rules can still pass nginx -t.
			down := "    server 127.0.0.1:1 down;"
			if strings.HasSuffix(ep.params, " backup;") {
				down = "    server 127.0.0.1:1 backup down;"
			}
			servers = append(servers, down)
		}
		lines[ep.line] = strings.Join(servers, "\n")
	}
	return strings.Join(lines, "\n"), issues
}

func prepareNginxTargets(specs []managedConfigSpec) ([]managedConfigSpec, []nginxTargetIssue) {
	for i, spec := range specs {
		if spec.Path != nginxConfigPath {
			continue
		}
		data, err := base64.StdEncoding.DecodeString(spec.ContentBase64)
		if err != nil {
			// The transaction reports invalid payloads.
			return specs, nil
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		rendered, issues := renderNginxTargets(string(data), time.Now(), func(host string) []string {
			return lookupDNSWatchIPsContext(ctx, host)
		})
		wakeAgentDNSWatchScheduler()
		result := slices.Clone(specs)
		result[i].ContentBase64 = base64.StdEncoding.EncodeToString([]byte(rendered))
		return result, issues
	}
	dnsWatchMu.Lock()
	nginxWatchNames = nil
	dnsWatchMu.Unlock()
	wakeAgentDNSWatchScheduler()
	return specs, nil
}
