package main

import (
	"encoding/base64"
	"slices"
	"strings"
	"testing"
	"time"
)

const nginxTargetFixture = `stream {
  upstream fwx_rule_7_tcp {
    server svc.lan:443 max_fails=2 fail_timeout=10s;
  }
  upstream fwx_texit_6_510_31370_udp {
    server SVC.lan:50580 max_fails=2 fail_timeout=10s;
  }
  upstream fwx_tentry_8_tcp {
    server 192.0.2.1:8000 max_fails=2 fail_timeout=10s;
    server svc.lan:8000 max_fails=2 fail_timeout=10s backup;
  }
}`

func TestNginxSharedTargetsFollowConfirmedDNS(t *testing.T) {
	resetDNSWatchTestState()
	defer resetDNSWatchTestState()
	now := time.Unix(1000, 0)
	var calls int
	first := func(name string) []string {
		calls++
		return []string{"192.0.2.2", "2001:db8::1"}
	}
	cfg, issues := renderNginxTargets(nginxTargetFixture, now, first)
	if len(issues) > 0 || calls != 1 || !strings.Contains(cfg, "server [2001:db8::1]:8000 max_fails=2 fail_timeout=10s backup;") || strings.Contains(cfg, ".lan:") {
		t.Fatalf("unexpected seed (%d) %v: %s", calls, issues, cfg)
	}
	newIPs := func(string) []string { return []string{"192.0.2.3"} }
	for _, secs := range []int{0, 2, 10} {
		at := now.Add(time.Duration(secs) * time.Second)
		updateDNSWatchWithLookupAt([]dnsWatchItem{{Host: "svc.lan", Scope: nginxWatchScope}}, newIPs, at)
		reports := takePendingDNSChanges()
		got, issues := renderNginxTargets(nginxTargetFixture, at, first)
		if len(issues) > 0 || calls != 1 {
			t.Fatalf("unexpected new lookup: %d %v", calls, issues)
		}
		if secs < 10 {
			if got != cfg || len(reports) != 0 {
				t.Fatal("switched before confirmation")
			}
		} else if len(reports) != 1 || reports[0].Scope != nginxWatchScope || strings.Count(got, "192.0.2.3:") != 3 || strings.Contains(got, "192.0.2.2:") {
			t.Fatalf("change not applied: %v %s", reports, got)
		}
	}
}

func TestNginxTargetGraceIsolationAndRecovery(t *testing.T) {
	resetDNSWatchTestState()
	defer resetDNSWatchTestState()
	now := time.Unix(1000, 0)
	lookup := func(string) []string { return []string{"192.0.2.10"} }
	missing := func(string) []string { return nil }
	original, _ := renderNginxTargets(nginxTargetFixture, now, lookup)
	check := func(after time.Duration, resolve func(string) []string, reason string, report bool) {
		t.Helper()
		at := now.Add(after)
		updateDNSWatchWithLookupAt(nil, resolve, at)
		if got := takePendingDNSChanges(); (len(got) > 0) != report {
			t.Fatalf("unexpected report at %s: %+v", after, got)
		}
		result, issues := renderNginxTargets(nginxTargetFixture, at, missing)
		if !strings.Contains(result, "192.0.2.1:8000") {
			t.Fatal("healthy peer lost")
		}
		if reason == "" {
			if len(issues) > 0 || !strings.Contains(result, "192.0.2.11:50580") {
				t.Fatalf("not restored %v %s", issues, result)
			}
			return
		}
		if len(issues) != 3 || issues[1].RuleID != 510 || issues[1].Reason != reason || !issues[2].Entry {
			t.Fatalf("bad issues: %+v", issues)
		}
		if reason == "cached" && result != original {
			t.Fatal("temporary failure dropped good IP")
		}
		if reason == "dns" && (strings.Count(result, " down;") != 3 || !strings.Contains(result, " backup down;")) {
			t.Fatalf("expired peer still active %s", result)
		}
	}
	check(0, missing, "cached", true)
	check(time.Minute, missing, "cached", false)
	check(nginxDNSGrace, missing, "dns", true)
	check(nginxDNSGrace+time.Minute, missing, "dns", false)
	changed := func(string) []string { return []string{"192.0.2.11"} }
	check(nginxDNSGrace+2*time.Minute, changed, "dns", false)
	check(nginxDNSGrace+2*time.Minute+2*time.Second, changed, "dns", false)
	check(nginxDNSGrace+2*time.Minute+10*time.Second, changed, "", true)
}

func TestNginxFirstLookupFailureAndInvalidLegacyAddress(t *testing.T) {
	resetDNSWatchTestState()
	defer resetDNSWatchTestState()
	now := time.Unix(1000, 0)
	raw := strings.Replace(nginxTargetFixture, "192.0.2.1:", "144.22.215.671:", 1)
	out, issues := renderNginxTargets(raw, now, func(name string) []string {
		if name != "svc.lan" {
			t.Errorf("looked up invalid IP %q", name)
		}
		return nil
	})
	if strings.Count(out, " down;") != 4 || len(issues) != 4 || issues[2].Reason != "invalid" {
		t.Fatalf("expected disabled targets: %s %+v", out, issues)
	}
	updateDNSWatchWithLookupAt(nil, func(string) []string { return []string{"192.0.2.4"} }, now.Add(time.Second))
	if len(takePendingDNSChanges()) != 1 {
		t.Fatal("recovery did not trigger sync")
	}
	specs := []managedConfigSpec{{Path: "/tmp/other", ContentBase64: "other"}, {Path: nginxConfigPath, ContentBase64: base64.StdEncoding.EncodeToString([]byte(nginxTargetFixture))}}
	before := slices.Clone(specs)
	prepared, issues := prepareNginxTargets(specs)
	if len(issues) != 0 || !slices.Equal(specs, before) || prepared[0] != before[0] || prepared[1] == before[1] {
		t.Fatal("expected isolated rendered copy")
	}
	prepareNginxTargets(nil)
	if len(withNginxDNSWatches(nil)) != 0 {
		t.Fatal("deleted upstream still watched")
	}
}

func TestNginxRecoveryWithSameIPClearsWarningWithoutChangingConfig(t *testing.T) {
	resetDNSWatchTestState()
	defer resetDNSWatchTestState()
	now := time.Unix(1000, 0)
	answer := func(string) []string { return []string{"192.0.2.5"} }
	initial, _ := renderNginxTargets(nginxTargetFixture, now, answer)
	updateDNSWatchWithLookupAt(nil, func(string) []string { return nil }, now)
	takePendingDNSChanges()
	updateDNSWatchWithLookupAt(nil, answer, now.Add(time.Minute))
	if len(takePendingDNSChanges()) != 1 {
		t.Fatal("missing recovery event")
	}
	current, issues := renderNginxTargets(nginxTargetFixture, now.Add(time.Minute), answer)
	if current != initial || len(issues) != 0 {
		t.Fatalf("unexpected config change or warning: %v", issues)
	}
	updateDNSWatchWithLookupAt(nil, answer, now.Add(2*time.Minute))
	if len(takePendingDNSChanges()) != 0 {
		t.Fatal("stable DNS triggered sync")
	}
}
