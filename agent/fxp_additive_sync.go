package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strings"
	"sync/atomic"
	"time"
)

func cloneFXPSpecForAdditive(spec fxpSpec) fxpSpec {
	spec.Exits = append([]fxpExitEndpoint(nil), spec.Exits...)
	if spec.Entries != nil {
		entries := make([]fxpSpec, len(spec.Entries))
		for index, entry := range spec.Entries {
			entries[index] = cloneFXPSpecForAdditive(entry)
		}
		spec.Entries = entries
	}
	return spec
}

// Full starts and additive updates must bind the same Agent identity. Runtime
// compares existing entries exactly and uses these fields for authenticated
// reports. Clone first: credentials belong to the runtime config, not the plan.
func withFXPAgentIdentity(spec fxpSpec, cfg Config) fxpSpec {
	spec = cloneFXPSpecForAdditive(spec)
	panelURL, installationID := currentPanelURL(cfg), currentAgentInstallationID()
	bind := func(entry *fxpSpec) {
		entry.PanelURL = panelURL
		entry.Token = cfg.Token
		entry.InstallationID = installationID
	}
	if spec.Role == "entry" {
		bind(&spec)
	} else if isFXPEntryGroup(spec) {
		for index := range spec.Entries {
			bind(&spec.Entries[index])
		}
	}
	return spec
}

// An apply snapshot is not a deletion instruction. Concurrent batch creates
// can be queued with different group snapshots; preserve members already added
// by a sibling batch. Explicit remove/handoff actions retire their own members.
func mergeFXPApplyGroup(current, desired fxpSpec) fxpSpec {
	byID := make(map[int]bool, len(desired.Entries))
	for _, entry := range desired.Entries {
		byID[entry.RuleID] = true
	}
	entries := append([]fxpSpec(nil), desired.Entries...)
	for _, entry := range current.Entries {
		if !byID[entry.RuleID] {
			entries = append(entries, entry)
		}
	}
	group, ok := buildSharedFXPEntryGroup(entries, desired.TunnelID, desired.TransportVersion)
	if !ok {
		return desired
	}
	return group
}

// Queued sibling snapshots and recovery files can still contain a member
// already reassigned to another engine. Never resurrect that listener while
// applying an otherwise unchanged member of the shared process.
func filterFXPApplyGroup(group fxpSpec, resolve func(fxpSpec) (runningRule, bool)) fxpSpec {
	if !isFXPEntryGroup(group) || resolve == nil {
		return group
	}
	entries := make([]fxpSpec, 0, len(group.Entries))
	for _, entry := range group.Entries {
		desired, known := resolve(entry)
		if known && (desired.RuleID != entry.RuleID || desired.TunnelID != entry.TunnelID ||
			(strings.TrimSpace(desired.ForwardType) != "forwardx" && strings.TrimSpace(desired.ForwardType) != "gost") ||
			normalizeRuntimeProtocol(desired.Protocol) != normalizeRuntimeProtocol(entry.Protocol)) {
			continue
		}
		entries = append(entries, entry)
	}
	group.Entries = entries
	return group
}

func filterFXPApplyGroupForDesiredRules(group fxpSpec) fxpSpec {
	return filterFXPApplyGroup(group, func(entry fxpSpec) (runningRule, bool) {
		return desiredRunningRuleForAction(action{
			RuleID: entry.RuleID, SourcePort: entry.ListenPort, Protocol: entry.Protocol,
		})
	})
}

func fxpIsAdditiveUpdate(old, next fxpSpec) bool {
	old, next = normalizeFXPSpec(old), normalizeFXPSpec(next)
	if fxpServerID(old) != fxpServerID(next) {
		return false
	}
	if isFXPEntryGroup(old) && isFXPEntryGroup(next) {
		previous, desired := old.Entries, next.Entries
		old.Entries, next.Entries = nil, nil
		if fxpServerSignature(old) != fxpServerSignature(next) || len(desired) <= len(previous) {
			return false
		}
		byID := make(map[int]string, len(desired))
		for _, entry := range desired {
			if _, exists := byID[entry.RuleID]; exists {
				return false
			}
			byID[entry.RuleID] = fxpServerSignature(entry)
		}
		for _, entry := range previous {
			if byID[entry.RuleID] != fxpServerSignature(entry) {
				return false
			}
		}
		return true
	}
	if old.Role == "exit" && next.Role == "exit" {
		previous, desired := old.UDPTargets, next.UDPTargets
		old.UDPTargets, next.UDPTargets = nil, nil
		if fxpServerSignature(old) != fxpServerSignature(next) || len(desired) <= len(previous) {
			return false
		}
		byID := make(map[int]fxpUDPTarget, len(desired))
		for _, target := range desired {
			byID[target.RuleID] = target
		}
		for _, target := range previous {
			if byID[target.RuleID] != target {
				return false
			}
		}
		return true
	}
	return false
}

// fxpIsIncrementalUpdate also permits replacing an existing entry. The FXP
// runtime closes and recreates only that listener, preserving sibling sessions.
func fxpIsIncrementalUpdate(old, next fxpSpec) bool {
	old, next = normalizeFXPSpec(old), normalizeFXPSpec(next)
	if fxpServerID(old) != fxpServerID(next) {
		return false
	}
	if old.Role == "exit" && next.Role == "exit" {
		seen := make(map[int]struct{}, len(next.UDPTargets))
		for _, target := range next.UDPTargets {
			if _, exists := seen[target.RuleID]; exists {
				return false
			}
			seen[target.RuleID] = struct{}{}
		}
		for _, target := range old.UDPTargets {
			if _, exists := seen[target.RuleID]; !exists {
				return false
			}
		}
		old.UDPTargets, next.UDPTargets = nil, nil
		return fxpServerSignature(old) == fxpServerSignature(next)
	}
	if !isFXPEntryGroup(old) || !isFXPEntryGroup(next) {
		return false
	}
	oldBase, nextBase := old, next
	oldBase.Entries, nextBase.Entries = nil, nil
	if fxpServerSignature(oldBase) != fxpServerSignature(nextBase) {
		return false
	}
	seen := make(map[int]struct{}, len(next.Entries))
	for _, entry := range next.Entries {
		if _, exists := seen[entry.RuleID]; exists {
			return false
		}
		seen[entry.RuleID] = struct{}{}
	}
	for _, entry := range old.Entries {
		if _, exists := seen[entry.RuleID]; !exists {
			// Deletions still use the full handoff path so the runtime can
			// retire the listener and its persisted state safely.
			return false
		}
	}
	return true
}

// Readiness of an entire group can differ while a sibling is being edited.
// Marker files can also lag behind a successful apply. Neither makes this
// tracked member an unknown listener that should be handed off and removed.
func sharedFXPEntryCanApplyInPlace(a action, current fxpSpec) bool {
	if a.Fxp == nil || !isSharedFXPEntry(*a.Fxp) || !isFXPEntryGroup(current) {
		return false
	}
	desired := normalizeFXPSpec(*a.Fxp)
	current = normalizeFXPSpec(current)
	if desired.RuleID != a.RuleID || desired.ListenPort != a.SourcePort ||
		current.TunnelID != desired.TunnelID || current.TransportVersion != desired.TransportVersion {
		return false
	}
	for _, entry := range current.Entries {
		if entry.RuleID == desired.RuleID && entry.ListenPort == desired.ListenPort {
			return true
		}
	}
	return false
}

func runningSharedFXPEntryCanApplyInPlace(a action) bool {
	if a.Fxp == nil || !isSharedFXPEntry(*a.Fxp) {
		return false
	}
	fxpMu.Lock()
	process := fxpServers[fxpEntryGroupServerID(a.Fxp.TransportVersion, a.Fxp.TunnelID)]
	canUpdate := process != nil && sharedFXPEntryCanApplyInPlace(a, process.spec)
	fxpMu.Unlock()
	return canUpdate && fxpProcessActive(process)
}

func runningFXPCanApplyIncrementally(a action) bool {
	if a.Fxp == nil {
		return false
	}
	if runningSharedFXPEntryCanApplyInPlace(a) {
		return true
	}
	desired := normalizeFXPSpec(*a.Fxp)
	id := fxpServerID(desired)
	fxpMu.Lock()
	process := fxpServers[id]
	canUpdate := process != nil && fxpIsIncrementalUpdate(process.spec, desired)
	fxpMu.Unlock()
	return canUpdate && fxpProcessActive(process)
}

func runningFXPListenerCanPreserve(a action) bool {
	if runningFXPCanApplyIncrementally(a) {
		return true
	}
	if strings.TrimSpace(a.ForwardType) != "forwardx-tunnel" || a.TunnelID <= 0 || !validActionPort(a.SourcePort) {
		return false
	}
	selector := fxpRuntimeSelector{tunnelID: a.TunnelID, listenPort: a.SourcePort, protocol: a.Protocol}
	for _, spec := range runningFXPSpecsForSelectorLocked(selector) {
		role := strings.ToLower(strings.TrimSpace(spec.Role))
		if role == "exit" || role == "relay" {
			return true
		}
	}
	return false
}

func requestFXPAddition(ctx context.Context, path string, payload []byte) error {
	return requestFXPUpdate(ctx, path, "/additive", payload)
}

func requestFXPUpdate(ctx context.Context, path, operation string, payload []byte) error {
	transport := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", path)
	}}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, Timeout: 15 * time.Second}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://unix"+operation, bytes.NewReader(payload))
	if err != nil {
		return err
	}
	request.Header.Set("Content-Type", "application/json")
	response, err := client.Do(request)
	if err != nil {
		return fmt.Errorf("local incremental API unavailable (upgrade FXP runtime if necessary): %w", err)
	}
	defer response.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 4096))
	if response.StatusCode != http.StatusNoContent {
		return fmt.Errorf("local incremental API refused update (HTTP %d)", response.StatusCode)
	}
	return nil
}

// The running process can retire listeners even when the executable on
// disk is temporarily unavailable. Only fall back to rebuilding on an
// unavailable control API, never after a committed removal.
func syncFXPRemoval(existing *fxpProcess, desired fxpSpec) (bool, error) {
	if existing == nil || existing.configPath == "" || desired.Reverse {
		return false, nil
	}
	raw, err := os.ReadFile(existing.configPath)
	var runtime fxpSpec
	if err != nil || json.Unmarshal(raw, &runtime) != nil || runtime.ControlSocket != existing.configPath+".sock" ||
		fxpServerID(runtime) != fxpServerID(desired) {
		return false, nil
	}
	keep := make(map[int]bool, len(desired.Entries))
	for _, entry := range desired.Entries {
		keep[entry.RuleID] = true
	}
	request := fxpSpec{Role: desired.Role, TransportVersion: desired.TransportVersion, TunnelID: desired.TunnelID}
	for _, entry := range existing.spec.Entries {
		if !keep[entry.RuleID] {
			request.Entries = append(request.Entries, fxpSpec{RuleID: entry.RuleID, ListenPort: entry.ListenPort, Protocol: entry.Protocol})
		}
	}
	if len(request.Entries) == 0 {
		return true, nil
	}
	// Retain the actual runtime's injected credentials and WireGuard proxies.
	remaining := runtime.Entries[:0]
	for _, entry := range runtime.Entries {
		if keep[entry.RuleID] {
			remaining = append(remaining, entry)
		}
	}
	if len(remaining) != len(desired.Entries) {
		return false, nil
	}
	runtime.Entries = remaining
	payload, err := json.Marshal(request)
	if err != nil {
		return false, err
	}
	if err := requestFXPUpdate(context.Background(), runtime.ControlSocket, "/remove", payload); err != nil {
		logf("fxp listener removal unavailable tunnel=%d; rebuilding group: %v", desired.TunnelID, err)
		return false, nil
	}
	data, err := json.Marshal(runtime)
	if err == nil {
		err = writeManagedConfigAtomic(existing.configPath, data, 0600)
	}
	if err == nil {
		err = persistFXPSpec(desired)
	}
	if err != nil {
		return true, err
	}
	fxpMu.Lock()
	existing.spec = desired
	existing.signature = fxpServerSignature(desired)
	fxpMu.Unlock()
	invalidateLocalRuntimeReadinessCache()
	return true, nil
}

func syncFXPAdditive(cfg Config, existing *fxpProcess, desired fxpSpec, persistenceEnabled bool, message *actionMessage) bool {
	// Read the actual config to retain the existing control address. Older
	// binaries ignore the new JSON property and run normally, but cannot hot-add.
	data, err := os.ReadFile(existing.configPath)
	var previous fxpSpec
	if err != nil || json.Unmarshal(data, &previous) != nil || previous.ControlSocket != existing.configPath+".sock" {
		message.set("fxp incremental update unavailable tunnel=%d; upgrade runtime; existing connections preserved", desired.TunnelID)
		return false
	}
	prepared := cloneFXPSpecForAdditive(desired)
	refID := ""
	if desired.TransportVersion == forwardXWireGuardVersion {
		refID = fmt.Sprintf("%s#add-%d", fxpServerID(desired), atomic.AddUint64(&fxpWireGuardRefSequence, 1))
		prepared, err = prepareFXPWireGuard(desired, refID)
		if err != nil {
			message.set("fxp incremental V2 preparation failed tunnel=%d: %v; existing connections preserved", desired.TunnelID, err)
			return false
		}
	}
	prepared.ControlSocket = previous.ControlSocket
	prepared = withFXPAgentIdentity(prepared, cfg)
	payload, err := json.Marshal(prepared)
	if err != nil {
		if refID != "" {
			releaseWireGuardRuntimeRef(desired.TunnelID, refID)
		}
		message.set("fxp incremental config encoding failed tunnel=%d", desired.TunnelID)
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	err = requestFXPAddition(ctx, prepared.ControlSocket, payload)
	if refID != "" {
		// A lost response can conceal a committed update. Keep its proxies alive.
		// The full desired group owns all old/new endpoints, so a later retry can
		// replace this one reference without accumulating references per batch.
		fxpMu.Lock()
		oldRef := existing.wireGuardAdditiveRefID
		active := fxpServers[fxpServerID(desired)] == existing && fxpProcessActive(existing)
		if active {
			existing.wireGuardAdditiveRefID = refID
		}
		fxpMu.Unlock()
		if !active {
			releaseWireGuardRuntimeRef(desired.TunnelID, refID)
			if err == nil {
				err = fmt.Errorf("runtime exited during incremental update")
			}
		}
		if active && oldRef != "" {
			releaseWireGuardRuntimeRef(desired.TunnelID, oldRef)
		}
	}
	if err == nil {
		err = writeManagedConfigAtomic(existing.configPath, payload, 0600)
	}
	if err == nil && persistenceEnabled {
		err = persistFXPSpec(desired)
	}
	if err != nil {
		message.set("fxp incremental update failed tunnel=%d: %v; refusing shared restart", desired.TunnelID, err)
		return false
	}
	fxpMu.Lock()
	existing.spec = desired
	existing.signature = fxpServerSignature(desired)
	fxpMu.Unlock()
	invalidateLocalRuntimeReadinessCache()
	logf("fxp additive sync role=%s version=%s tunnel=%d entries=%d udpTargets=%d; existing connections preserved", desired.Role, desired.TransportVersion, desired.TunnelID, len(desired.Entries), len(desired.UDPTargets))
	return true
}
