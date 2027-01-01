package main

import (
	"context"
	"net"
	"strconv"
	"strings"
	"testing"
	"time"
)

// A peer can receive the panel update before its remote exit has bound UDP.
// The initial keepalive then hits a closed port. No manual restart should be needed.
func TestWindowsWireGuardEntryBeforeExit(t *testing.T) {
	entrySecret, entryPub := testWireGuardKeyPair(t)
	exitSecret, exitPub := testWireGuardKeyPair(t)
	wirePort := testUDPPort(t)
	entry, err := newWireGuardRuntime(wireGuardSpec{
		TunnelID: 907, PrivateKey: entrySecret, PublicKey: entryPub, Address: "100.100.7.1",
		Peers: []wireGuardPeerSpec{{ID: "2", PublicKey: exitPub, Address: "100.100.7.2",
			EndpointHost: "127.0.0.1", EndpointPort: wirePort, PersistentKeepalive: 25}},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer entry.close()
	time.Sleep(350 * time.Millisecond)
	exit, err := newWireGuardRuntime(wireGuardSpec{
		TunnelID: 907, PrivateKey: exitSecret, PublicKey: exitPub, Address: "100.100.7.2", ListenPort: wirePort,
		Peers: []wireGuardPeerSpec{{ID: "1", PublicKey: entryPub, Address: "100.100.7.1"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer exit.close()
	listener, err := exit.netstack.listenTCP(12345)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	ctx, cancel := context.WithTimeout(context.Background(), wireGuardProxyDialTimeout)
	defer cancel()
	client, err := entry.dialPeerTCP(ctx, "2", 12345)
	if err != nil {
		t.Fatal(err)
	}
	client.Close()
}

func TestWindowsQuotaAdmission(t *testing.T) {
	limits := &windowsAdmissions{rules: map[int]windowsRule{}}
	for id := 1; id <= 3; id++ {
		limits.rules[id] = windowsRule{guardRule: guardRule{RuleID: id, ListenPort: 10000 + id},
			UserID: 4, ScopeID: id, MaxConnections: 2, MaxIPs: 1, AccountConnections: 3, AccountIPs: 2}
	}
	enter := func(id int, ip string, want bool) func() {
		t.Helper()
		release, ok := limits.admit(limits.rules[id].guardRule, &net.TCPAddr{IP: net.ParseIP(ip), Port: 1000})
		if ok != want {
			t.Fatalf("rule %d address %s: got %v, want %v", id, ip, ok, want)
		}
		return release
	}
	first := enter(1, "192.0.2.1", true)
	enter(1, "192.0.2.2", false)
	second := enter(1, "192.0.2.1", true)
	enter(1, "192.0.2.1", false)
	third := enter(2, "192.0.2.2", true)
	enter(3, "192.0.2.1", false)
	first()
	enter(3, "2001:db8::3", false)
	second()
	enter(3, "2001:db8::3", true)()
	third()
	if len(limits.accounts) != 0 || len(limits.scopes) != 0 {
		t.Fatal("leaked idle quotas")
	}
}

func TestWindowsReconcile(t *testing.T) {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	port := ln.Addr().(*net.TCPAddr).Port
	rule := windowsRule{guardRule: guardRule{RuleID: 875, ListenPort: port, BindAddress: "127.0.0.1", TargetIP: "127.0.0.1", TargetPort: 1, Protocol: "tcp"}, Op: "apply", UserID: 1, ScopeID: 875}
	plan := windowsPlan{Version: 1, Rules: []windowsRule{rule}}
	var success, failed int
	report := func(_ action, ok bool, _ string) {
		if ok {
			success++
		} else {
			failed++
		}
	}
	empty := windowsPlan{Version: 1, Rules: []windowsRule{}}
	defer windowsApply(Config{}, empty, report)
	apply := func(snapshot windowsPlan) {
		t.Helper()
		if err := windowsApply(Config{}, snapshot, report); err != nil {
			t.Fatal(err)
		}
	}
	apply(plan)
	if failed != 1 || len(windowsLocalStates()) != 0 {
		t.Fatal("occupied port reported as ready")
	}
	ln.Close()
	apply(plan)
	current := func() *protocolGuardServer {
		protocolGuardMu.Lock()
		defer protocolGuardMu.Unlock()
		return protocolGuards[guardID(rule.guardRule)]
	}
	before := current()
	if before == nil || success != 1 || len(windowsLocalStates()) != 1 {
		t.Fatal("port recovery failed")
	}
	plan.Rules[0].Running = true
	plan.Rules[0].MaxConnections = 1
	plan.Rules[0].LimitIn = 1000
	apply(plan)
	if before != current() || success != 1 {
		t.Fatal("limit change restarted the listener")
	}
	tunnelRule := rule
	tunnelRule.TunnelID = 9
	for _, bad := range []windowsPlan{
		{Version: 1}, {Version: 2, Rules: []windowsRule{}}, {Version: 1, Rules: []windowsRule{rule, rule}},
		// Missing tunnel credentials must never turn an entry into a direct proxy.
		{Version: 2, Rules: []windowsRule{tunnelRule}, Exits: []windowsExit{}, Bridges: []guardRule{}},
		{Version: 2, Rules: []windowsRule{}, Exits: []windowsExit{{TunnelID: 9, Op: "apply", SourcePort: port}}, Bridges: []guardRule{}},
	} {
		if windowsApply(Config{}, bad, report) == nil || current() != before {
			t.Fatal("invalid snapshot replaced active state")
		}
	}
	before.close()
	apply(plan)
	if current() == nil || current() == before {
		t.Fatal("failed listener was not recreated")
	}
	apply(empty)
	if current() != nil {
		t.Fatal("stale listener preserved")
	}
	conn, err := net.DialTimeout("tcp4", "127.0.0.1:"+strconv.Itoa(port), time.Second)
	if err == nil {
		conn.Close()
		t.Fatal("listener still active")
	}
}

func TestWindowsMetrics(t *testing.T) {
	old := activeConfigPath
	activeConfigPath = t.TempDir() + "\\config.json"
	defer func() { activeConfigPath = old }()
	stats := windowsMetrics()
	if !strings.Contains(strings.ToLower(stats["osInfo"].(string)), "windows") || stats["memoryTotal"].(uint64) == 0 || stats["diskTotal"].(uint64) == 0 {
		t.Fatal("missing Windows metrics", stats)
	}
}
