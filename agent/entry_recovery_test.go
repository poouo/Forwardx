package main

import (
	"fmt"
	"net"
	"os"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestEntryProbeDuringRecovery(t *testing.T) {
	row := map[string]any{"probeType": "entry"}
	rows := []map[string]any{row, {"probeType": "china"}, {"probeType": "rule"}}
	rules, tunnels, groups, services := filterRuntimeProbeResultsAfterActions(runtimeActionEpoch.Load(), true, false, rows, rows, rows, rows)
	if len(rules)+len(tunnels) != 0 || len(groups) != 2 || len(services) != 3 {
		t.Fatal("independent probes lost or dependent probes accepted")
	}
}

func TestEntryLockScope(t *testing.T) {
	a := action{Op: "apply", RuleID: 1, SourcePort: 10001, ForwardType: "realm", Commands: []string{"iptables -F FWX_LIMIT_1_2"}}
	if !canDeferAccessLock(a) {
		t.Fatal("shared access cleanup must not serialize service startup")
	}
	a.PreCommands = a.Commands
	if canDeferAccessLock(a) {
		t.Fatal("chain touched during preparation")
	}
}

func TestEntryLockCoverage(t *testing.T) {
	access := []string{"iptables -F FWX_LIMIT_u1_h2"}
	for _, tool := range []string{"realm", "socat", "gost", "guard", "nginx", "iptables", "nftables", "gost-runtime-sync"} {
		a := action{Op: "apply", RuleID: 45, SourcePort: 11000, ForwardType: tool, Commands: access}
		if tool == "socat" {
			a.Commands = nil
			a.PostCommands = access
		}
		want := tool != "iptables" && tool != "nftables" && tool != "gost-runtime-sync"
		if canDeferAccessLock(a) != want {
			t.Fatalf("unexpected lock scope for %s", tool)
		}
		if want {
			keys := withoutAccessKeys(actionSerialKeys(a))
			if !slices.Contains(keys, "port:11000") || !slices.Contains(keys, "rule:45") || slices.Contains(keys, "access-limit:FWX_LIMIT_u1_h2") {
				t.Fatal(keys)
			}
		}
		a.Commands, a.PostCommands = access, access
		if canDeferAccessLock(a) {
			t.Fatal("multi-phase lock split")
		}
		a.PostCommands = nil
		a.TunnelID = 23
		if canDeferAccessLock(a) {
			t.Fatal("tunnel lock split")
		}
	}
}

func TestEntryServiceResponseOrder(t *testing.T) {
	names := []string{"one", "two", "three"}
	got := parseSystemdActivity(names, []byte("inactive\nactive\nfailed\n"))
	if len(got) != 3 || got["one"] || !got["two"] || got["three"] {
		t.Fatal(got)
	}
	for _, raw := range []string{"active\nfailed\n", "warning\nactive\ninactive\n"} {
		if len(parseSystemdActivity(names, []byte(raw))) != 0 {
			t.Fatal("accepted ambiguous output")
		}
	}
}

func TestEntryBatchServiceChecks(t *testing.T) {
	var names []string
	for i := 0; i < 500; i++ {
		name := fmt.Sprintf("forwardx-test-batch-%d", i)
		names = append(names, name, name)
	}
	defer func() {
		managedServiceActivityMu.Lock()
		defer managedServiceActivityMu.Unlock()
		for _, name := range names {
			delete(managedServiceActivityCache, name)
		}
	}()
	cacheManagedServiceActivity(names[0], true)
	count, calls := 0, 0
	query := func(batch []string) map[string]bool {
		calls++
		count += len(batch)
		if len(batch) > 128 {
			t.Fatal("batch too large")
		}
		result := map[string]bool{}
		for _, name := range batch {
			result[name] = false
		}
		cacheManagedServiceActivity(batch[0], true)
		return result
	}
	primeServiceActivityBatches(names, query)
	primeServiceActivityBatches(names, query)
	if count != 499 || calls != 4 {
		t.Fatalf("services=%d calls=%d", count, calls)
	}
	for _, name := range []string{names[0], names[2]} {
		if active, ok := cachedManagedServiceActivity(name); !ok || !active {
			t.Fatal("overwrote newer activity", name)
		}
	}
}

func TestEntryGuardFamilies(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("Linux socket test")
	}
	v6, err := net.Listen("tcp6", "[::1]:0")
	if err != nil {
		t.Skip("IPv6 unavailable")
	}
	v6.Close()
	for _, bind := range []string{"0.0.0.0", "::"} {
		rule := guardRule{BindAddress: bind}
		tcp, err := net.Listen(protocolGuardNetwork(rule, "tcp"), net.JoinHostPort(bind, "0"))
		if err != nil {
			t.Fatal(err)
		}
		defer tcp.Close()
		udp, err := listenUDPReplyConn(protocolGuardNetwork(rule, "udp"), tcp.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		defer udp.Close()
		for _, host := range []string{"127.0.0.1", "::1"} {
			want := (host == "::1") == (bind == "::")
			remote := net.JoinHostPort(host, fmt.Sprint(tcp.Addr().(*net.TCPAddr).Port))
			c, err := net.DialTimeout("tcp", remote, time.Second)
			if c != nil {
				c.Close()
			}
			if (err == nil) != want {
				t.Fatalf("tcp %s %s err=%v", bind, host, err)
			}
			d, err := net.Dial("udp", remote)
			if err != nil {
				t.Fatal(err)
			}
			d.Write([]byte("hello"))
			udp.SetReadDeadline(time.Now().Add(200 * time.Millisecond))
			n, src, err := udp.ReadFrom(make([]byte, 16))
			if (err == nil) != want {
				t.Fatalf("udp %s %s err=%v", bind, host, err)
			}
			if want {
				if _, err = udp.WriteTo([]byte("reply"), src); err != nil || n != 5 {
					t.Fatal(err)
				}
				d.SetReadDeadline(time.Now().Add(time.Second))
				if _, err = d.Read(make([]byte, 16)); err != nil {
					t.Fatal(err)
				}
			}
			d.Close()
		}
	}
}

func TestEntryLockSimulation(t *testing.T) {
	if os.Getenv("FORWARDX_LOCK_SIMULATION") == "" {
		t.Skip("opt-in timing simulation")
	}
	for _, n := range []int{117, 500, 1000} {
		for _, narrow := range []bool{false, true} {
			started := time.Now()
			var wg sync.WaitGroup
			slots := make(chan struct{}, 4)
			for i := 1; i <= n; i++ {
				slots <- struct{}{}
				wg.Add(1)
				go func(i int) {
					defer wg.Done()
					defer func() { <-slots }()
					a := action{Op: "apply", RuleID: i, SourcePort: 10000 + i, ForwardType: "realm", Commands: []string{"iptables -F FWX_LIMIT_1_2"}}
					keys := actionSerialKeys(a)
					if narrow {
						keys = withoutAccessKeys(keys)
					}
					release := acquireActionSerialLocks(keys)
					defer release()
					time.Sleep(time.Millisecond)
					if narrow {
						unlock := acquireActionSerialLocks(accessLimitActionSerialKeys(a))
						if unlock != nil {
							unlock()
						}
					}
				}(i)
			}
			wg.Wait()
			t.Logf("mock actions=%d narrow=%t elapsed=%v", n, narrow, time.Since(started))
		}
	}
}

func TestEntryKernelAdoptionSnapshot(t *testing.T) {
	s := newKernelForwardSnapshot()
	s.nftLoaded = true
	s.nftTable = "tcp dport 11000 dnat to 192.0.2.1:443\nudp dport 11000 dnat to 192.0.2.1:443\n"
	s.iptablesLoaded["iptables"] = true
	s.iptablesNatRule["iptables"] = "-A PREROUTING -p tcp --dport 11000 -j DNAT --to-destination 192.0.2.9:443\n-A PREROUTING -p tcp --dport 11000 -j DNAT --to-destination 192.0.2.1:443\n"
	s.iptablesLoaded["ip6tables"] = true
	s.iptablesNatRule["ip6tables"] = "-A PREROUTING -p udp --dport 11000 -j DNAT --to-destination [2001:db8::1]:443"
	for _, tc := range []struct {
		tool, proto, ip string
		want            bool
	}{
		{"nftables", "both", "192.0.2.1", true},
		{"nftables", "tcp", "192.0.2.2", false},
		{"iptables", "tcp", "192.0.2.1", true},
		{"iptables", "both", "192.0.2.1", false},
		{"iptables", "udp", "2001:db8::1", true},
		{"iptables", "tcp", "2001:db8::1", false},
	} {
		a := action{ForwardType: tc.tool, SourcePort: 11000, TargetIP: tc.ip, TargetPort: 443, Protocol: tc.proto}
		for _, a.KnownRunning = range []bool{true, false} {
			if desiredActionReadyWithSnapshot(a, s) != tc.want {
				t.Fatalf("unexpected result for %+v", tc)
			}
			a.TargetPort = 444
			if desiredActionReadyWithSnapshot(a, s) {
				t.Fatal("accepted different destination port")
			}
			a.TargetPort = 443
		}
	}
	if len(s.byPort) != 3 {
		t.Fatal("expected separate backend indexes")
	}
}

func TestEntryRuntimeProtocols(t *testing.T) {
	for input, want := range map[string]string{"TCP": "tcp", " udp ": "udp", "both": "both", "TCP + UDP": "both", "udp/tcp": "both", "TCP_AND_UDP": "both", "unknown": "tcp"} {
		if got := normalizeRuntimeProtocol(input); got != want {
			t.Fatalf("%q = %q", input, got)
		}
	}
}

func TestEntryShellConcurrency(t *testing.T) {
	for cores, want := range map[int]int{1: 2, 2: 4, 4: 8, 16: 8} {
		if shellBatchLimit(cores) != want {
			t.Fatalf("incorrect limit on %d cores", cores)
		}
	}
	// A fully occupied queue must not block a no-op action.
	for i := 0; i < cap(shellBatchSlots); i++ {
		shellBatchSlots <- struct{}{}
	}
	defer func() {
		for i := 0; i < cap(shellBatchSlots); i++ {
			<-shellBatchSlots
		}
	}()
	if !runShellBatch([]string{" "}) {
		t.Fatal("empty command batch failed")
	}
}

func BenchmarkEntryKernelAdoption(b *testing.B) {
	for _, n := range []int{117, 500, 1000} {
		var table strings.Builder
		for i := 0; i < n; i++ {
			fmt.Fprintf(&table, "tcp dport %d dnat to 192.0.2.1:443\n", 10000+i)
		}
		for _, name := range []string{"scan", "index"} {
			b.Run(fmt.Sprintf("%s-%d", name, n), func(b *testing.B) {
				for i := 0; i < b.N; i++ {
					s := newKernelForwardSnapshot()
					s.nftLoaded, s.nftTable = true, table.String()
					for port := 10000; port < 10000+n; port++ {
						if name == "index" {
							if !s.kernelRuleApplyPresent("nftables", port, "192.0.2.1", 443, "tcp") {
								b.Fatal(port)
							}
							continue
						}
						found := false
						for _, raw := range strings.Split(s.nftTable, "\n") {
							line := kernelNormalizeLine(raw)
							if strings.Contains(line, "dnat") && kernelLineHasProtoDport(line, "tcp", port) && kernelLineDnatTargetMatches(line, "192.0.2.1", 443) {
								found = true
								break
							}
						}
						if !found {
							b.Fatal(port)
						}
					}
				}
			})
		}
	}
}
