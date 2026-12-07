package main

import (
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func usePersistentRuntimeTestDirs(t *testing.T) {
	t.Helper()
	oldRuntimeDir := persistentRuntimeDir
	oldFXPDir := persistentFXPDir
	oldWireGuardDir := persistentWireGuardDir
	oldFailoverDir := persistentFailoverDir
	persistentRuntimeDir = t.TempDir()
	persistentFXPDir = filepath.Join(persistentRuntimeDir, "fxp")
	persistentWireGuardDir = filepath.Join(persistentRuntimeDir, "wireguard")
	persistentFailoverDir = filepath.Join(persistentRuntimeDir, "failover")
	t.Cleanup(func() {
		persistentRuntimeDir = oldRuntimeDir
		persistentFXPDir = oldFXPDir
		persistentWireGuardDir = oldWireGuardDir
		persistentFailoverDir = oldFailoverDir
	})
}

func TestExitedFXPRuntimeRetriesOnlyWhileSnapshotIsCurrent(t *testing.T) {
	usePersistentRuntimeTestDirs(t)
	for _, version := range []string{"v1", "v2", "v3"} {
		t.Run(version, func(t *testing.T) {
			spec := normalizeFXPSpec(fxpSpec{
				Role: "exit", TransportVersion: version, TunnelID: 31,
				ListenPort: 23031, Protocol: "tcp", Key: "runtime-secret",
			})
			if err := persistFXPSpec(spec); err != nil {
				t.Fatal(err)
			}
			attempts := 0
			retryPersistedFXPProcess(Config{}, spec, time.Millisecond, func(_ Config, recovered fxpSpec, _ *actionMessage) bool {
				if fxpServerSignature(recovered) != fxpServerSignature(spec) {
					t.Fatal("recovery changed the runtime configuration")
				}
				attempts++
				return attempts == 2
			})
			if attempts != 2 {
				t.Fatalf("recovery attempts = %d, want 2", attempts)
			}
			removePersistedFXPSpec(spec)
			retryPersistedFXPProcess(Config{}, spec, time.Millisecond, func(Config, fxpSpec, *actionMessage) bool {
				t.Fatal("recovery attempted to start a removed runtime")
				return true
			})
		})
	}
}

func TestFXPFailedLaunchKeepsSnapshotForRecovery(t *testing.T) {
	usePersistentRuntimeTestDirs(t)
	spec := testV1TunnelExitSpec(17, 23017, "tcp")
	if err := persistFXPSpec(spec); err != nil {
		t.Fatal(err)
	}
	restoreFXPTransitionLocked(Config{}, spec, false, nil, nil, nil, true)
	if !persistedFXPRestoreSpecCurrent(spec) {
		t.Fatal("failed launch removed the snapshot needed for the next attempt")
	}
}

func TestFXPV1RestoresListenerAfterProcessKill(t *testing.T) {
	executable := os.Getenv("FORWARDX_TEST_FXP_BINARY")
	if executable == "" {
		t.Skip("set FORWARDX_TEST_FXP_BINARY to run against a real FXP process")
	}
	usePersistentRuntimeTestDirs(t)
	withTestFXPServers(t, map[string]*fxpProcess{})
	previousDir, previousResolver := fxpRuntimeDir, resolveFXPRuntimeExecutable
	fxpRuntimeDir = filepath.ToSlash(t.TempDir())
	resolveFXPRuntimeExecutable = func() (string, error) { return executable, nil }
	t.Cleanup(func() { fxpRuntimeDir, resolveFXPRuntimeExecutable = previousDir, previousResolver })

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := listener.Addr().(*net.TCPAddr).Port
	_ = listener.Close()
	spec := normalizeFXPSpec(fxpSpec{
		Role: "relay", TransportVersion: "v1", TunnelID: 81, ListenHost: "127.0.0.1",
		ListenPort: port, Protocol: "tcp", Key: "local-test-key",
		RelayExitHost: "127.0.0.1", RelayExitPort: 9, RelayKey: "local-test-relay-key",
	})
	id := fxpServerID(spec)
	t.Cleanup(func() {
		removePersistedFXPSpec(spec)
		fxpMu.Lock()
		process := fxpServers[id]
		delete(fxpServers, id)
		fxpMu.Unlock()
		if process != nil {
			_ = process.cmd.Process.Kill()
		}
	})
	message := newActionMessage()
	fxpControlMu.Lock()
	started := startFXPProcessLocked(Config{}, spec, message)
	fxpControlMu.Unlock()
	if !started {
		t.Fatal(message.get())
	}
	fxpMu.Lock()
	old := fxpServers[id].cmd.Process
	fxpMu.Unlock()
	if err := old.Kill(); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(fxpProcessRecoveryInterval + 10*time.Second)
	for time.Now().Before(deadline) {
		fxpMu.Lock()
		current := fxpServers[id]
		fxpMu.Unlock()
		if current != nil && current.cmd.Process.Pid != old.Pid {
			conn, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", port), 200*time.Millisecond)
			if err == nil {
				_ = conn.Close()
				t.Logf("recovered V1 relay with replacement PID %d on TCP port %d", current.cmd.Process.Pid, port)
				return
			}
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatal("V1 relay did not restore its TCP listener")
}

func TestPersistFXPSpecScrubsPanelCredentialsAndSupportsPartialRemoval(t *testing.T) {
	usePersistentRuntimeTestDirs(t)
	spec := fxpSpec{
		Role: "entry", TransportVersion: "v1", TunnelID: 12, RuleID: 34,
		ListenPort: 23001, Protocol: "both", ExitHost: "198.51.100.2",
		ExitPort: 23002, Key: "runtime-secret", PanelURL: "https://panel.example.test",
		Token: "agent-token",
	}
	if err := persistFXPSpec(spec); err != nil {
		t.Fatalf("persist FXP spec: %v", err)
	}
	raw, err := os.ReadFile(persistentFXPPath(spec))
	if err != nil {
		t.Fatalf("read FXP snapshot: %v", err)
	}
	if strings.Contains(string(raw), "panel.example.test") || strings.Contains(string(raw), "agent-token") {
		t.Fatalf("FXP snapshot retained panel credentials: %s", raw)
	}
	loaded := loadPersistedFXPSpecs()
	if len(loaded) != 1 || loaded[0].TunnelID != spec.TunnelID || loaded[0].RuleID != spec.RuleID {
		t.Fatalf("unexpected FXP snapshots: %#v", loaded)
	}
	removePersistedFXPSpec(fxpSpec{Role: "entry", RuleID: spec.RuleID, ListenPort: spec.ListenPort})
	if loaded = loadPersistedFXPSpecs(); len(loaded) != 0 {
		t.Fatalf("partial FXP identity did not remove snapshot: %#v", loaded)
	}
}

func TestPersistedFXPRemovalRespectsProtocolLanes(t *testing.T) {
	usePersistentRuntimeTestDirs(t)
	base := fxpSpec{
		Role: "entry", TransportVersion: "v1", TunnelID: 13,
		ListenPort: 23013, ExitHost: "198.51.100.13", ExitPort: 23014,
		Key: "runtime-secret",
	}
	tcp := base
	tcp.RuleID = 35
	tcp.Protocol = "tcp"
	udp := base
	udp.RuleID = 36
	udp.Protocol = "udp"
	if err := persistFXPSpec(tcp); err != nil {
		t.Fatalf("persist TCP FXP spec: %v", err)
	}
	if err := persistFXPSpec(udp); err != nil {
		t.Fatalf("persist UDP FXP spec: %v", err)
	}
	removePersistedFXPSpec(fxpSpec{ListenPort: base.ListenPort, Protocol: "tcp"})
	loaded := loadPersistedFXPSpecs()
	if len(loaded) != 1 || loaded[0].RuleID != udp.RuleID {
		t.Fatalf("protocol-specific removal touched the wrong lane: %#v", loaded)
	}
}

func TestPersistWireGuardAndFailoverSpecs(t *testing.T) {
	usePersistentRuntimeTestDirs(t)
	wireGuard := wireGuardSpec{
		TunnelID:   18,
		PrivateKey: strings.Repeat("01", 32),
		Address:    "10.77.0.1",
		ListenPort: 51820,
		MTU:        1380,
	}
	if err := persistWireGuardSpec(wireGuard); err != nil {
		t.Fatalf("persist WireGuard spec: %v", err)
	}
	loadedWireGuard := loadPersistedWireGuardSpecs()
	if len(loadedWireGuard) != 1 || loadedWireGuard[0].TunnelID != wireGuard.TunnelID {
		t.Fatalf("unexpected WireGuard snapshots: %#v", loadedWireGuard)
	}
	removePersistedWireGuardSpec(wireGuard.TunnelID)
	if loadedWireGuard = loadPersistedWireGuardSpecs(); len(loadedWireGuard) != 0 {
		t.Fatalf("WireGuard snapshot was not removed: %#v", loadedWireGuard)
	}

	failover := failoverSpec{
		Enabled: true, ListenPort: 24001, BindAddress: "127.0.0.1", Protocol: "tcp",
		Strategy: "fallback", Targets: []failoverTarget{
			{TargetIP: "198.51.100.10", TargetPort: 443},
			{TargetIP: "198.51.100.11", TargetPort: 443},
		},
	}
	if err := persistFailoverSpec(45, 25001, failover); err != nil {
		t.Fatalf("persist failover spec: %v", err)
	}
	loadedFailovers := loadPersistedFailovers()
	if len(loadedFailovers) != 1 || loadedFailovers[0].RuleID != 45 || loadedFailovers[0].SourcePort != 25001 {
		t.Fatalf("unexpected failover snapshots: %#v", loadedFailovers)
	}
	removePersistedFailoverSpec(45, 25001)
	if loadedFailovers = loadPersistedFailovers(); len(loadedFailovers) != 0 {
		t.Fatalf("failover snapshot was not removed: %#v", loadedFailovers)
	}
}

func TestRuntimeStopPreservesSnapshotsUntilExplicitRemoval(t *testing.T) {
	usePersistentRuntimeTestDirs(t)

	fxp := fxpSpec{
		Role: "entry", TransportVersion: "v2", TunnelID: 21, RuleID: 22,
		ListenPort: 23021, Protocol: "both", ExitHost: "edge.example.test",
		ExitPort: 23022, Key: "runtime-secret",
	}
	if err := persistFXPSpec(fxp); err != nil {
		t.Fatalf("persist FXP spec: %v", err)
	}
	stopFXPRuntime(fxp)
	if loaded := loadPersistedFXPSpecs(); len(loaded) != 1 {
		t.Fatalf("runtime-only FXP stop removed snapshot: %#v", loaded)
	}
	_ = stopFXP(fxp, nil, nil)
	if loaded := loadPersistedFXPSpecs(); len(loaded) != 0 {
		t.Fatalf("explicit FXP removal retained snapshot: %#v", loaded)
	}

	failover := failoverSpec{
		Enabled: true, ListenPort: 24021, BindAddress: "127.0.0.1", Protocol: "tcp",
		Strategy: "fallback", Targets: []failoverTarget{
			{TargetIP: "198.51.100.20", TargetPort: 443},
			{TargetIP: "198.51.100.21", TargetPort: 443},
		},
	}
	if err := persistFailoverSpec(23, 25021, failover); err != nil {
		t.Fatalf("persist failover spec: %v", err)
	}
	stopFailoverProxyRuntime(23, 25021)
	if loaded := loadPersistedFailovers(); len(loaded) != 1 {
		t.Fatalf("runtime-only failover stop removed snapshot: %#v", loaded)
	}
	stopFailoverProxy(23, 25021)
	if loaded := loadPersistedFailovers(); len(loaded) != 0 {
		t.Fatalf("explicit failover removal retained snapshot: %#v", loaded)
	}

	wireGuard := wireGuardSpec{
		TunnelID: 24, PrivateKey: strings.Repeat("01", 32), Address: "10.77.0.24",
		ListenPort: 51824, MTU: 1380,
	}
	if err := persistWireGuardSpec(wireGuard); err != nil {
		t.Fatalf("persist WireGuard spec: %v", err)
	}
	stopWireGuardRuntimeOnly(wireGuard.TunnelID)
	if loaded := loadPersistedWireGuardSpecs(); len(loaded) != 1 {
		t.Fatalf("runtime-only WireGuard stop removed snapshot: %#v", loaded)
	}
	stopWireGuardRuntime(wireGuard.TunnelID)
	if loaded := loadPersistedWireGuardSpecs(); len(loaded) != 0 {
		t.Fatalf("explicit WireGuard removal retained snapshot: %#v", loaded)
	}
}

func TestPreparedWireGuardFXPConfigIsNotMigratedAsOriginalPlan(t *testing.T) {
	prepared := fxpSpec{Role: "entry", TransportVersion: "v2", ExitHost: "127.0.0.1"}
	if !fxpSpecLooksPreparedForWireGuard(prepared) {
		t.Fatal("expected loopback V2 endpoint to be recognized as a translated runtime config")
	}
	original := fxpSpec{Role: "entry", TransportVersion: "v2", ExitHost: "edge.example.test"}
	if fxpSpecLooksPreparedForWireGuard(original) {
		t.Fatal("original V2 endpoint was incorrectly treated as translated")
	}
	legacy := fxpSpec{Role: "entry", TransportVersion: "v1", ExitHost: "127.0.0.1"}
	if fxpSpecLooksPreparedForWireGuard(legacy) {
		t.Fatal("V1 config must remain migratable")
	}
}

func TestPersistedRestoreRechecksSnapshotsBeforeStarting(t *testing.T) {
	usePersistentRuntimeTestDirs(t)

	fxp := fxpSpec{
		Role: "entry", TransportVersion: "v1", TunnelID: 31, RuleID: 32,
		ListenPort: 23031, Protocol: "tcp", ExitHost: "198.51.100.31",
		ExitPort: 23032, Key: "runtime-secret",
	}
	if err := persistFXPSpec(fxp); err != nil {
		t.Fatalf("persist FXP spec: %v", err)
	}
	plannedFXP := planPersistedFXPRestoreSpecs(loadPersistedFXPSpecs())
	if len(plannedFXP) != 1 {
		t.Fatalf("unexpected planned FXP snapshots: %#v", plannedFXP)
	}
	fxp = plannedFXP[0]
	called := false
	start := func(Config, fxpSpec, *actionMessage) bool {
		called = true
		return true
	}
	if restored, current := restorePersistedFXPSpecIfCurrent(Config{}, fxp, &actionMessage{}, start); !restored || !current || !called {
		t.Fatalf("current FXP snapshot was not restored: restored=%v current=%v called=%v", restored, current, called)
	}

	called = false
	removePersistedFXPSpec(fxp)
	if restored, current := restorePersistedFXPSpecIfCurrent(Config{}, fxp, &actionMessage{}, start); restored || current || called {
		t.Fatalf("removed FXP snapshot was restored: restored=%v current=%v called=%v", restored, current, called)
	}

	wireGuard := wireGuardSpec{
		TunnelID: 33, PrivateKey: strings.Repeat("02", 32), Address: "10.77.0.33", ListenPort: 51833,
	}
	if err := persistWireGuardSpec(wireGuard); err != nil {
		t.Fatalf("persist WireGuard spec: %v", err)
	}
	if !persistedWireGuardSpecCurrent(wireGuard) {
		t.Fatal("current WireGuard snapshot was not found")
	}
	removePersistedWireGuardSpec(wireGuard.TunnelID)
	if persistedWireGuardSpecCurrent(wireGuard) {
		t.Fatal("removed WireGuard snapshot still looked current")
	}

	failover := persistedFailover{
		RuleID: 34, SourcePort: 25034,
		Spec: failoverSpec{
			Enabled: true, ListenPort: 24034, BindAddress: "127.0.0.1", Protocol: "tcp", Strategy: "fallback",
			Targets: []failoverTarget{{TargetIP: "198.51.100.34", TargetPort: 443}, {TargetIP: "198.51.100.35", TargetPort: 443}},
		},
	}
	if err := persistFailoverSpec(failover.RuleID, failover.SourcePort, failover.Spec); err != nil {
		t.Fatalf("persist failover spec: %v", err)
	}
	if !persistedFailoverSpecCurrent(failover) {
		t.Fatal("current failover snapshot was not found")
	}
	failoverCalled := false
	failoverStart := func(int, int, failoverSpec, *actionMessage) bool {
		failoverCalled = true
		return true
	}
	if restored, current := restorePersistedFailoverIfCurrent(failover, nil, failoverStart); !restored || !current || !failoverCalled {
		t.Fatalf("current failover snapshot was not restored: restored=%v current=%v called=%v", restored, current, failoverCalled)
	}
	removePersistedFailoverSpec(failover.RuleID, failover.SourcePort)
	failoverCalled = false
	if restored, current := restorePersistedFailoverIfCurrent(failover, nil, failoverStart); restored || current || failoverCalled {
		t.Fatalf("removed failover snapshot was restored: restored=%v current=%v called=%v", restored, current, failoverCalled)
	}
	if persistedFailoverSpecCurrent(failover) {
		t.Fatal("removed failover snapshot still looked current")
	}
}
