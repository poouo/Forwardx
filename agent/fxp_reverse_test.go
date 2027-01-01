package main

import "testing"

func TestReverseFXPEntryGroupKeepsReverseIdentityAndCredentials(t *testing.T) {
	for _, version := range []string{"v1", "v3", forwardXUDPOptimizedVersion} {
		t.Run(version, func(t *testing.T) {
			group := normalizeFXPSpec(fxpSpec{
				Role: "reverse-entry-group", Reverse: true, TransportVersion: version,
				TunnelID: 42, Key: "test-secret", ReverseConnectHost: "entry.example", ReverseListenPort: 23456,
				Entries: []fxpSpec{{RuleID: 9, ListenPort: 18080, Protocol: "both"}},
			})
			if !isFXPEntryGroup(group) || !group.Reverse || len(group.Entries) != 1 {
				t.Fatalf("invalid normalized reverse group: %#v", group)
			}
			entry := group.Entries[0]
			if !entry.Reverse || entry.Key != "test-secret" || entry.ReverseConnectHost != "entry.example" || entry.ReverseListenPort != 23456 {
				t.Fatalf("reverse credentials/endpoint were not inherited: %#v", entry)
			}
			if fxpServerID(group) == fxpServerID(fxpSpec{Role: "entry-group", TransportVersion: version, TunnelID: 42}) {
				t.Fatal("reverse and normal entry runtimes share an identity")
			}
		})
	}
}

func TestReverseFXPRestore(t *testing.T) {
	usePersistentRuntimeTestDirs(t)
	exit := fxpSpec{Role: "reverse-exit", Reverse: true, TransportVersion: "v1", TunnelID: 42, Key: "test", ReverseConnectHost: "entry.example", ReverseConnectPort: 20120,
		Entries: []fxpSpec{{RuleID: 8, Protocol: "both", TargetIP: "192.0.2.1", TargetPort: 80}}}
	if err := persistFXPSpec(exit); err != nil {
		t.Fatal(err)
	}
	got := planPersistedFXPRestoreSpecs(loadPersistedFXPSpecs())
	if len(got) != 1 || len(got[0].Entries) != 1 || got[0].ReverseConnectPort != 20120 {
		t.Fatal("lost reverse exit after restart")
	}
	prev := fxpServerSignature(got[0])
	got[0].Entries[0].TargetPort = 81
	if prev == fxpServerSignature(got[0]) {
		t.Fatal("stale exit destination would remain active")
	}
	exit.ReverseConnectPort = 0
	if persistFXPSpec(exit) == nil {
		t.Fatal("accepted reverse exit without endpoint")
	}
	group := fxpSpec{Role: "reverse-entry-group", Reverse: true, TransportVersion: "v1", TunnelID: 43, Key: "test", ReverseListenPort: 20120,
		Entries: []fxpSpec{{RuleID: 8, ListenPort: 24001, Protocol: "both"}}}
	restored := planPersistedFXPRestoreSpecs([]fxpSpec{group})
	if len(restored) != 1 || restored[0].ReverseListenPort != 20120 || restored[0].Key != "test" {
		t.Fatal("lost reverse entry after restart")
	}
}

func TestNormalizeReverseFXPExitRetainsOnlyConfiguredTargets(t *testing.T) {
	spec := normalizeFXPSpec(fxpSpec{
		Role: "reverse-exit", Reverse: true, TransportVersion: "v1", TunnelID: 7,
		Entries: []fxpSpec{
			{RuleID: 2, Protocol: "both", TargetIP: " 192.0.2.2 ", TargetPort: 443},
			{RuleID: 3, Protocol: "tcp", TargetIP: "", TargetPort: 443},
			{RuleID: 4, Protocol: "udp", TargetIP: "192.0.2.4", TargetPort: 70000},
		},
	})
	if len(spec.Entries) != 1 {
		t.Fatalf("expected invalid targets to be discarded: %#v", spec.Entries)
	}
	if spec.Entries[0].RuleID != 2 || spec.Entries[0].TargetIP != "192.0.2.2" || spec.Entries[0].TunnelID != 7 {
		t.Fatalf("unexpected allowed reverse target: %#v", spec.Entries[0])
	}
}
