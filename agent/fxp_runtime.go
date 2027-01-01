package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

type fxpProcess struct {
	signature              string
	cmd                    *exec.Cmd
	configPath             string
	spec                   fxpSpec
	wireGuardRefID         string
	wireGuardAdditiveRefID string
	runtimeExecutable      os.FileInfo
	panelCredentialDigest  string
}

const fxpEntryGroupRole = "entry-group"

func normalizeFXPTransportVersion(version string) string {
	version = strings.ToLower(strings.TrimSpace(version))
	if version == "" {
		return "v1"
	}
	// Preserve unsupported versions for validation; never silently run V3/V4
	// plans as V1. Runtime identities must also remain distinct.
	return version
}

func isSharedFXPEntry(spec fxpSpec) bool {
	version := normalizeFXPTransportVersion(spec.TransportVersion)
	return strings.EqualFold(strings.TrimSpace(spec.Role), "entry") &&
		(version == "v1" || version == forwardXWireGuardVersion || version == forwardXUDPOptimizedVersion || version == "v3") &&
		spec.TunnelID > 0 && spec.RuleID > 0 && spec.ListenPort > 0
}

func isFXPEntryGroup(spec fxpSpec) bool {
	version := normalizeFXPTransportVersion(spec.TransportVersion)
	role := strings.ToLower(strings.TrimSpace(spec.Role))
	return (role == fxpEntryGroupRole || role == "reverse-entry-group") &&
		(version == "v1" || version == forwardXWireGuardVersion || version == forwardXUDPOptimizedVersion || version == "v3") &&
		spec.TunnelID > 0
}

func fxpEntryGroupKey(transportVersion string, tunnelID int) string {
	return normalizeFXPTransportVersion(transportVersion) + ":" + strconv.Itoa(tunnelID)
}

func fxpEntryGroupKeyForSpec(spec fxpSpec) string {
	key := fxpEntryGroupKey(spec.TransportVersion, spec.TunnelID)
	if spec.Reverse {
		return "reverse:" + key
	}
	return key
}

// fxpEntryGroupServerID is retained for legacy callers. New code should use
// fxpEntryGroupServerIDForSpec so reverse and forward groups cannot collide.
func fxpEntryGroupServerID(transportVersion string, tunnelID int) string {
	return fxpEntryGroupServerIDForSpec(fxpSpec{TransportVersion: transportVersion, TunnelID: tunnelID})
}

func fxpEntryGroupServerIDForSpec(spec fxpSpec) string {
	role := fxpEntryGroupRole
	if spec.Reverse {
		role = "reverse-entry-group"
	}
	return role + ":" + fxpEntryGroupKeyForSpec(spec)
}

func fxpEntryIdentity(spec fxpSpec) string {
	spec = normalizeFXPSpec(spec)
	return strconv.Itoa(spec.RuleID) + ":" + strconv.Itoa(spec.ListenPort) + ":" + spec.Protocol
}

func fxpEntryMatches(left fxpSpec, right fxpSpec) bool {
	left = normalizeFXPSpec(left)
	right = normalizeFXPSpec(right)
	return isSharedFXPEntry(left) && isSharedFXPEntry(right) &&
		left.TransportVersion == right.TransportVersion &&
		left.TunnelID == right.TunnelID &&
		left.Reverse == right.Reverse &&
		fxpServerSignature(left) == fxpServerSignature(right)
}

func fxpEntryGroupContains(group fxpSpec, entry fxpSpec) bool {
	group = normalizeFXPSpec(group)
	entry = normalizeFXPSpec(entry)
	if !isFXPEntryGroup(group) || !isSharedFXPEntry(entry) || group.TransportVersion != entry.TransportVersion || group.TunnelID != entry.TunnelID || group.Reverse != entry.Reverse {
		return false
	}
	for _, candidate := range group.Entries {
		if fxpEntryMatches(candidate, entry) {
			return true
		}
	}
	return false
}

func fxpRemovalMatchesEntry(request fxpSpec, entry fxpSpec) bool {
	requestedProtocol := strings.TrimSpace(request.Protocol)
	requestedTransportVersion := strings.TrimSpace(request.TransportVersion)
	entry = normalizeFXPSpec(entry)
	if !isSharedFXPEntry(entry) {
		return false
	}
	if role := strings.TrimSpace(request.Role); role != "" && !strings.EqualFold(role, entry.Role) {
		return false
	}
	if request.TunnelID > 0 && request.TunnelID != entry.TunnelID {
		return false
	}
	if requestedTransportVersion != "" && normalizeFXPTransportVersion(requestedTransportVersion) != entry.TransportVersion {
		return false
	}
	if request.RuleID > 0 && request.RuleID != entry.RuleID {
		return false
	}
	if request.ListenPort > 0 && request.ListenPort != entry.ListenPort {
		return false
	}
	return requestedProtocol == "" || runtimeProtocolsOverlap(entry.Protocol, request.Protocol)
}

func buildSharedFXPEntryGroup(entries []fxpSpec, tunnelID int, transportVersion string) (fxpSpec, bool) {
	transportVersion = normalizeFXPTransportVersion(transportVersion)
	compatible := make([]fxpSpec, 0, len(entries))
	for _, entry := range entries {
		entry = normalizeFXPSpec(entry)
		if entry.TunnelID == tunnelID && entry.TransportVersion == transportVersion && isSharedFXPEntry(entry) {
			compatible = append(compatible, entry)
		}
	}
	reverse := len(compatible) > 0 && compatible[0].Reverse
	groupRole := fxpEntryGroupRole
	if reverse {
		groupRole = "reverse-entry-group"
	}
	group := fxpSpec{
		Role:             groupRole,
		Reverse:          reverse,
		TransportVersion: transportVersion,
		TunnelID:         tunnelID,
		Entries:          compatible,
	}
	if reverse {
		group.Key = compatible[0].Key
		group.ReverseListenPort = compatible[0].ReverseListenPort
		group.ReverseConnectHost = compatible[0].ReverseConnectHost
		group.ReverseConnectPort = compatible[0].ReverseConnectPort
	}
	if transportVersion == "v3" && len(compatible) > 0 {
		copyFXPV3Options(&group, compatible[0])
	}
	group = normalizeFXPSpec(group)
	return group, tunnelID > 0 && len(group.Entries) > 0
}

func desiredSharedFXPEntryGroup(current *fxpSpec, removal *fxpSpec) (fxpSpec, bool) {
	tunnelID := 0
	transportVersion := ""
	if current != nil {
		tunnelID = current.TunnelID
		transportVersion = normalizeFXPTransportVersion(current.TransportVersion)
	}
	if tunnelID <= 0 && removal != nil {
		tunnelID = removal.TunnelID
	}
	if removal != nil && strings.TrimSpace(removal.TransportVersion) != "" {
		transportVersion = normalizeFXPTransportVersion(removal.TransportVersion)
	}
	reverse := (current != nil && current.Reverse) || (removal != nil && removal.Reverse)
	if removal != nil && (tunnelID <= 0 || transportVersion == "") {
		for _, persisted := range loadPersistedFXPSpecs() {
			if fxpRemovalMatchesEntry(*removal, persisted) {
				tunnelID = persisted.TunnelID
				transportVersion = persisted.TransportVersion
				break
			}
		}
	}
	if transportVersion == "" {
		transportVersion = "v1"
	}
	entries := make([]fxpSpec, 0)
	for _, persisted := range loadPersistedFXPSpecs() {
		if !isSharedFXPEntry(persisted) {
			continue
		}
		if tunnelID > 0 && persisted.TunnelID != tunnelID {
			continue
		}
		if persisted.TransportVersion != transportVersion {
			continue
		}
		if persisted.Reverse != reverse {
			continue
		}
		if removal != nil && fxpRemovalMatchesEntry(*removal, persisted) {
			if tunnelID <= 0 {
				tunnelID = persisted.TunnelID
			}
			continue
		}
		if current != nil && (persisted.RuleID == current.RuleID || fxpSpecsListenConflict(persisted, *current)) {
			continue
		}
		entries = append(entries, persisted)
	}
	if current != nil {
		entries = append(entries, *current)
	}
	return buildSharedFXPEntryGroup(entries, tunnelID, transportVersion)
}

type sharedFXPEntryEndpoint struct {
	protocol string
	port     int
}

type sharedFXPEntrySlot struct {
	entry  fxpSpec
	active bool
}

type mutableSharedFXPEntryGroup struct {
	tunnelID         int
	transportVersion string
	slots            []sharedFXPEntrySlot
	active           map[int]struct{}
	byRule           map[int][]int
	byListenPort     map[int][]int
	byEndpoint       map[sharedFXPEntryEndpoint][]int
}

func newMutableSharedFXPEntryGroup(tunnelID int, transportVersion string) *mutableSharedFXPEntryGroup {
	return &mutableSharedFXPEntryGroup{
		tunnelID:         tunnelID,
		transportVersion: normalizeFXPTransportVersion(transportVersion),
		active:           map[int]struct{}{},
		byRule:           map[int][]int{},
		byListenPort:     map[int][]int{},
		byEndpoint:       map[sharedFXPEntryEndpoint][]int{},
	}
}

func sharedFXPEntryEndpoints(spec fxpSpec) ([2]sharedFXPEntryEndpoint, int) {
	var endpoints [2]sharedFXPEntryEndpoint
	count := 0
	switch normalizeRuntimeProtocol(spec.Protocol) {
	case "udp":
		if spec.UDPListenPort > 0 {
			endpoints[count] = sharedFXPEntryEndpoint{protocol: "udp", port: spec.UDPListenPort}
			count++
		}
	case "both":
		if spec.ListenPort > 0 {
			endpoints[count] = sharedFXPEntryEndpoint{protocol: "tcp", port: spec.ListenPort}
			count++
		}
		if spec.UDPListenPort > 0 {
			endpoints[count] = sharedFXPEntryEndpoint{protocol: "udp", port: spec.UDPListenPort}
			count++
		}
	default:
		if spec.ListenPort > 0 {
			endpoints[count] = sharedFXPEntryEndpoint{protocol: "tcp", port: spec.ListenPort}
			count++
		}
	}
	return endpoints, count
}

func (group *mutableSharedFXPEntryGroup) add(entry fxpSpec) {
	entry = normalizeFXPSpec(entry)
	if !isSharedFXPEntry(entry) || entry.TunnelID != group.tunnelID || entry.TransportVersion != group.transportVersion {
		return
	}
	endpoints, endpointCount := sharedFXPEntryEndpoints(entry)
	index := len(group.slots)
	group.slots = append(group.slots, sharedFXPEntrySlot{
		entry:  entry,
		active: true,
	})
	group.active[index] = struct{}{}
	group.byRule[entry.RuleID] = append(group.byRule[entry.RuleID], index)
	group.byListenPort[entry.ListenPort] = append(group.byListenPort[entry.ListenPort], index)
	for endpointIndex := 0; endpointIndex < endpointCount; endpointIndex++ {
		endpoint := endpoints[endpointIndex]
		group.byEndpoint[endpoint] = append(group.byEndpoint[endpoint], index)
	}
}

func (group *mutableSharedFXPEntryGroup) removeSlot(index int) {
	if index < 0 || index >= len(group.slots) || !group.slots[index].active {
		return
	}
	group.slots[index].active = false
	delete(group.active, index)
}

func (group *mutableSharedFXPEntryGroup) removeMatching(request fxpSpec) {
	var candidates []int
	selectedByRule := request.RuleID > 0
	selectedByListenPort := !selectedByRule && request.ListenPort > 0
	switch {
	case selectedByRule:
		candidates = group.byRule[request.RuleID]
	case selectedByListenPort:
		candidates = group.byListenPort[request.ListenPort]
	default:
		for index := range group.active {
			if fxpRemovalMatchesEntry(request, group.slots[index].entry) {
				group.removeSlot(index)
			}
		}
		return
	}

	remaining := candidates[:0]
	for _, index := range candidates {
		if !group.slots[index].active {
			continue
		}
		if fxpRemovalMatchesEntry(request, group.slots[index].entry) {
			group.removeSlot(index)
			continue
		}
		remaining = append(remaining, index)
	}
	if selectedByRule {
		if len(remaining) == 0 {
			delete(group.byRule, request.RuleID)
		} else {
			group.byRule[request.RuleID] = remaining
		}
		return
	}
	if len(remaining) == 0 {
		delete(group.byListenPort, request.ListenPort)
	} else {
		group.byListenPort[request.ListenPort] = remaining
	}
}

func (group *mutableSharedFXPEntryGroup) removeRule(ruleID int) {
	for _, index := range group.byRule[ruleID] {
		group.removeSlot(index)
	}
	delete(group.byRule, ruleID)
}

func (group *mutableSharedFXPEntryGroup) removeListenConflicts(entry fxpSpec) {
	endpoints, endpointCount := sharedFXPEntryEndpoints(entry)
	for endpointIndex := 0; endpointIndex < endpointCount; endpointIndex++ {
		endpoint := endpoints[endpointIndex]
		for _, index := range group.byEndpoint[endpoint] {
			group.removeSlot(index)
		}
		delete(group.byEndpoint, endpoint)
	}
}

func (group *mutableSharedFXPEntryGroup) snapshot() fxpSpec {
	entries := make([]fxpSpec, 0, len(group.active))
	for index := range group.slots {
		if group.slots[index].active {
			entries = append(entries, group.slots[index].entry)
		}
	}
	snapshot, _ := buildSharedFXPEntryGroup(entries, group.tunnelID, group.transportVersion)
	return snapshot
}

type sharedFXPEntryGroupMutation struct {
	actionIndex      int
	key              string
	spec             fxpSpec
	appendEntry      bool
	replaceConflicts bool
}

func sharedFXPEntryGroupMutationForAction(actionIndex int, item action) (sharedFXPEntryGroupMutation, bool) {
	if item.Fxp == nil {
		return sharedFXPEntryGroupMutation{}, false
	}

	op := strings.TrimSpace(item.Op)
	raw := *item.Fxp
	if op == "remove" {
		role := strings.TrimSpace(raw.Role)
		if raw.TunnelID <= 0 || (role != "" && !strings.EqualFold(role, "entry")) {
			return sharedFXPEntryGroupMutation{}, false
		}
		return sharedFXPEntryGroupMutation{
			actionIndex: actionIndex,
			key:         fxpEntryGroupKeyForSpec(raw),
			spec:        raw,
		}, true
	}

	spec := normalizeFXPSpec(raw)
	if !isSharedFXPEntry(spec) {
		return sharedFXPEntryGroupMutation{}, false
	}
	return sharedFXPEntryGroupMutation{
		actionIndex:      actionIndex,
		key:              fxpEntryGroupKeyForSpec(spec),
		spec:             spec,
		appendEntry:      op == "apply",
		replaceConflicts: item.Op == "apply",
	}, true
}

// Staging runs outside fxpControlMu. A queued sibling must not reapply a
// pre-removal group after the old listener and snapshot have been retired.
var fxpRemovalEpoch atomic.Uint64

func attachDesiredSharedFXPEntryGroups(actions []action) {
	epoch := fxpRemovalEpoch.Load()
	mutations := make([]sharedFXPEntryGroupMutation, 0, len(actions))
	groups := map[string]*mutableSharedFXPEntryGroup{}
	for index, item := range actions {
		mutation, ok := sharedFXPEntryGroupMutationForAction(index, item)
		if !ok {
			continue
		}
		mutations = append(mutations, mutation)
		if groups[mutation.key] != nil {
			continue
		}
		transportVersion := normalizeFXPTransportVersion(mutation.spec.TransportVersion)
		groups[mutation.key] = newMutableSharedFXPEntryGroup(mutation.spec.TunnelID, transportVersion)
	}
	if len(mutations) == 0 {
		return
	}

	for _, persisted := range loadPersistedFXPSpecs() {
		if !isSharedFXPEntry(persisted) {
			continue
		}
		if group := groups[fxpEntryGroupKeyForSpec(persisted)]; group != nil {
			group.add(persisted)
		}
	}
	// A desired non-FXP apply supersedes any persisted ForwardX member with the
	// same rule identity. Remove it before attaching the final group to sibling
	// ForwardX actions so those siblings rebuild immediately in this batch.
	for _, item := range actions {
		if strings.TrimSpace(item.Op) != "apply" || item.Fxp != nil || item.RuleID <= 0 {
			continue
		}
		removal := fxpSpec{Role: "entry", RuleID: item.RuleID, TunnelID: item.TunnelID}
		for _, group := range groups {
			group.removeMatching(removal)
		}
	}
	for _, mutation := range mutations {
		group := groups[mutation.key]
		group.removeMatching(mutation.spec)
		if mutation.replaceConflicts {
			group.removeRule(mutation.spec.RuleID)
			group.removeListenConflicts(mutation.spec)
		}
		if mutation.appendEntry {
			group.add(mutation.spec)
		}
	}

	staged := map[string]fxpSpec{}
	for key, group := range groups {
		staged[key] = filterFXPApplyGroupForDesiredRules(group.snapshot())
	}
	for _, mutation := range mutations {
		if mutation.appendEntry || mutation.spec.RuleID <= 0 {
			continue
		}
		group := staged[mutation.key]
		if group.removals == nil {
			group.removals = make(map[int][]fxpSpec)
		}
		group.removals[mutation.spec.RuleID] = append(group.removals[mutation.spec.RuleID], mutation.spec)
		staged[mutation.key] = group
	}
	for _, mutation := range mutations {
		group := staged[mutation.key]
		group.removalEpoch = epoch
		if mutation.appendEntry {
			group.removals = nil
		}
		groupCopy := group
		actions[mutation.actionIndex].FXPEntryGroup = &groupCopy
	}
}

type actionMessage struct {
	mu  sync.Mutex
	msg string
}

func newActionMessage() *actionMessage {
	return &actionMessage{}
}

func (m *actionMessage) set(format string, args ...any) {
	if m == nil {
		return
	}
	msg := fmt.Sprintf(format, args...)
	m.mu.Lock()
	m.msg = msg
	m.mu.Unlock()
	logf("%s", msg)
}

func (m *actionMessage) remember(format string, args ...any) {
	if m == nil {
		return
	}
	msg := fmt.Sprintf(format, args...)
	m.mu.Lock()
	m.msg = msg
	m.mu.Unlock()
}

func (m *actionMessage) get() string {
	if m == nil {
		return ""
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.msg
}

func fxpServerID(spec fxpSpec) string {
	if isFXPEntryGroup(spec) {
		return fxpEntryGroupServerIDForSpec(spec)
	}
	return normalizeFXPTransportVersion(spec.TransportVersion) + ":" + spec.Role + ":" + strconv.Itoa(spec.TunnelID) + ":" + strconv.Itoa(spec.RuleID) + ":" + strconv.Itoa(spec.ListenPort)
}

func normalizeFXPSpec(spec fxpSpec) fxpSpec {
	spec.Role = strings.ToLower(strings.TrimSpace(spec.Role))
	spec.TransportVersion = normalizeFXPTransportVersion(spec.TransportVersion)
	spec.V3Transport = strings.ToLower(strings.TrimSpace(spec.V3Transport))
	if spec.Role == fxpEntryGroupRole || spec.Role == "reverse-entry-group" {
		// Group-level credentials and reverse connection parameters are the
		// source of truth. Carry them into every normalized entry before the
		// entry is validated. Without this, reverse groups lose their key while
		// normalization clears the group fields below.
		groupKey := spec.Key
		groupReverseHost := spec.ReverseConnectHost
		groupReverseListen := spec.ReverseListenPort
		groupReverseConnect := spec.ReverseConnectPort
		entries := make([]fxpSpec, 0, len(spec.Entries))
		byIdentity := map[string]int{}
		for _, entry := range spec.Entries {
			entry.Entries = nil
			entry.Role = "entry"
			entry.Reverse = spec.Reverse || spec.Role == "reverse-entry-group"
			entry.TransportVersion = spec.TransportVersion
			entry.TunnelID = spec.TunnelID
			if entry.Key == "" {
				entry.Key = groupKey
			}
			if entry.ReverseConnectHost == "" {
				entry.ReverseConnectHost = groupReverseHost
			}
			if entry.ReverseListenPort <= 0 {
				entry.ReverseListenPort = groupReverseListen
			}
			if entry.ReverseConnectPort <= 0 {
				entry.ReverseConnectPort = groupReverseConnect
			}
			entry = normalizeFXPSpec(entry)
			if !isSharedFXPEntry(entry) || entry.Key == "" {
				continue
			}
			identity := fxpEntryIdentity(entry)
			if index, exists := byIdentity[identity]; exists {
				entries[index] = entry
				continue
			}
			byIdentity[identity] = len(entries)
			entries = append(entries, entry)
		}
		sort.Slice(entries, func(i, j int) bool {
			if entries[i].RuleID != entries[j].RuleID {
				return entries[i].RuleID < entries[j].RuleID
			}
			if entries[i].ListenPort != entries[j].ListenPort {
				return entries[i].ListenPort < entries[j].ListenPort
			}
			return entries[i].Protocol < entries[j].Protocol
		})
		spec.Entries = entries
		spec.RuleID = 0
		spec.ListenPort = 0
		spec.UDPListenPort = 0
		spec.Protocol = ""
		// Keep group credentials and reverse parameters for persistence and
		// runtime startup. They are inherited by entries above.
		return spec
	}
	reverseExitEntries := spec.Entries
	spec.Entries = nil
	spec.Protocol = normalizeRuntimeProtocol(spec.Protocol)
	spec.ListenHost = strings.TrimSpace(spec.ListenHost)
	spec.ExitHost = strings.TrimSpace(spec.ExitHost)
	switch strings.ToLower(strings.TrimSpace(spec.ExitStrategy)) {
	case "fallback", "random", "ip_hash", "latency":
		spec.ExitStrategy = strings.ToLower(strings.TrimSpace(spec.ExitStrategy))
	default:
		spec.ExitStrategy = "round_robin"
	}
	spec.ExitPeerID = strings.TrimSpace(spec.ExitPeerID)
	spec.TargetIP = strings.TrimSpace(spec.TargetIP)
	spec.RelayExitHost = strings.TrimSpace(spec.RelayExitHost)
	spec.RelayPeerID = strings.TrimSpace(spec.RelayPeerID)
	if spec.UDPListenPort <= 0 {
		spec.UDPListenPort = spec.ListenPort
	}
	if spec.UDPExitPort <= 0 {
		spec.UDPExitPort = spec.ExitPort
	}
	if spec.UDPRelayExitPort <= 0 {
		spec.UDPRelayExitPort = spec.RelayExitPort
	}
	for i := range spec.Exits {
		spec.Exits[i].Host = strings.TrimSpace(spec.Exits[i].Host)
		spec.Exits[i].PeerID = strings.TrimSpace(spec.Exits[i].PeerID)
		if spec.Exits[i].UDPPort <= 0 {
			spec.Exits[i].UDPPort = spec.Exits[i].Port
		}
		if spec.Exits[i].Key == "" {
			spec.Exits[i].Key = spec.Key
		}
	}
	targets := make([]fxpUDPTarget, 0, len(spec.UDPTargets))
	seenTargets := map[int]bool{}
	for _, target := range spec.UDPTargets {
		target.TargetIP = strings.TrimSpace(target.TargetIP)
		if target.RuleID <= 0 || target.TargetIP == "" || target.TargetPort <= 0 || target.TargetPort > 65535 || seenTargets[target.RuleID] {
			continue
		}
		seenTargets[target.RuleID] = true
		targets = append(targets, target)
	}
	sort.Slice(targets, func(i, j int) bool { return targets[i].RuleID < targets[j].RuleID })
	spec.UDPTargets = targets
	if spec.Reverse && strings.EqualFold(spec.Role, "reverse-exit") {
		spec.Entries = make([]fxpSpec, 0, len(reverseExitEntries))
		for _, entry := range reverseExitEntries {
			entry.Entries = nil
			entry.TunnelID = spec.TunnelID
			entry.Protocol = normalizeRuntimeProtocol(entry.Protocol)
			entry.TargetIP = strings.TrimSpace(entry.TargetIP)
			if entry.RuleID <= 0 || entry.TargetIP == "" || entry.TargetPort <= 0 || entry.TargetPort > 65535 {
				continue
			}
			spec.Entries = append(spec.Entries, entry)
		}
	}
	return spec
}

func fxpServerSignature(spec fxpSpec) string {
	spec = normalizeFXPSpec(spec)
	if isFXPEntryGroup(spec) {
		parts := []string{spec.Role, strconv.FormatBool(spec.Reverse), spec.TransportVersion, strconv.Itoa(spec.TunnelID)}
		if spec.TransportVersion == "v3" {
			parts = append(parts, fxpV3OptionsSignature(spec))
		}
		for _, entry := range spec.Entries {
			parts = append(parts, fxpServerSignature(entry))
		}
		return strings.Join(parts, "||")
	}
	parts := []string{
		spec.Role,
		spec.TransportVersion,
		strconv.Itoa(spec.TunnelID),
		strconv.Itoa(spec.RuleID),
		strconv.Itoa(spec.ListenPort),
		strconv.Itoa(spec.UDPListenPort),
		spec.ListenHost,
		spec.Protocol,
		spec.ExitHost,
		strconv.Itoa(spec.ExitPort),
		strconv.Itoa(spec.UDPExitPort),
		spec.ExitPeerID,
		spec.ExitStrategy,
		spec.TargetIP,
		strconv.Itoa(spec.TargetPort),
		spec.Key,
		strconv.FormatInt(spec.LimitIn, 10),
		strconv.FormatInt(spec.LimitOut, 10),
		strconv.Itoa(spec.MaxConnections),
		strconv.Itoa(spec.MaxIPs),
		spec.AccessScope,
		strconv.FormatBool(spec.BlockHTTP),
		strconv.FormatBool(spec.BlockSocks),
		strconv.FormatBool(spec.BlockTLS),
		strconv.FormatBool(spec.ProxyProtocolReceive),
		strconv.FormatBool(spec.ProxyProtocolSend),
		strconv.FormatBool(spec.ProxyProtocolExitReceive),
		strconv.FormatBool(spec.ProxyProtocolExitSend),
		strconv.Itoa(normalizeProxyProtocolVersion(spec.ProxyProtocolVersion)),
		strconv.FormatBool(spec.TCPFastOpen),
		spec.RelayExitHost,
		strconv.Itoa(spec.RelayExitPort),
		strconv.Itoa(spec.UDPRelayExitPort),
		spec.RelayPeerID,
		spec.RelayKey,
		strconv.Itoa(spec.DNSGeneration),
	}
	for _, exit := range spec.Exits {
		parts = append(parts, strings.TrimSpace(exit.Host), strconv.Itoa(exit.Port), strconv.Itoa(exit.UDPPort), strings.TrimSpace(exit.Key), strings.TrimSpace(exit.PeerID))
	}
	for _, target := range spec.UDPTargets {
		parts = append(parts, strconv.Itoa(target.RuleID), strings.TrimSpace(target.TargetIP), strconv.Itoa(target.TargetPort))
	}
	if spec.Reverse {
		parts = append(parts, "reverse", spec.ReverseConnectHost, strconv.Itoa(spec.ReverseConnectPort), strconv.Itoa(spec.ReverseListenPort))
		for _, entry := range spec.Entries {
			parts = append(parts, strconv.Itoa(entry.RuleID), entry.Protocol, entry.TargetIP, strconv.Itoa(entry.TargetPort))
		}
	}
	// Preserve byte-identical V1/V2 signatures to avoid restarting legacy
	// runtimes just because support for a new transport was installed.
	if spec.TransportVersion == "v3" {
		parts = append(parts, fxpV3OptionsSignature(spec))
	}
	return strings.Join(parts, "|")
}

func fxpConfigPath(spec fxpSpec) string {
	if isFXPEntryGroup(spec) || isSharedFXPEntry(spec) {
		prefix := "fxp-entry-group"
		if spec.Reverse {
			prefix = "fxp-reverse-entry-group"
		}
		return fmt.Sprintf("%s/%s-%s-%d.json", fxpRuntimeDir, prefix, normalizeFXPTransportVersion(spec.TransportVersion), spec.TunnelID)
	}
	role := strings.ToLower(strings.TrimSpace(spec.Role))
	return fmt.Sprintf("%s/fxp-%s-%d-%d-%d.json", fxpRuntimeDir, role, spec.TunnelID, spec.RuleID, spec.ListenPort)
}

func fxpProcessActive(process *fxpProcess) bool {
	if process == nil {
		return false
	}
	if process.cmd != nil && process.cmd.Process != nil {
		return true
	}
	if process.configPath != "" {
		return fxpRuntimeProcessExists(process.configPath)
	}
	return false
}

func fxpRuntimePIDs(configPath string) []int {
	configPath = strings.TrimSpace(configPath)
	if configPath == "" {
		return nil
	}
	patterns := []string{
		`[f]orwardx-fxp.*` + regexp.QuoteMeta(configPath),
		`[f]orwardx-fxp.*` + regexp.QuoteMeta(filepath.Base(configPath)),
	}
	seen := map[int]bool{}
	pids := []int{}
	for _, pattern := range patterns {
		out, err := commandOutputWithTimeout(3*time.Second, "pgrep", "-f", pattern)
		if err != nil {
			continue
		}
		for _, line := range strings.Fields(string(out)) {
			pid, err := strconv.Atoi(strings.TrimSpace(line))
			if err != nil || pid <= 0 || pid == os.Getpid() || seen[pid] {
				continue
			}
			seen[pid] = true
			pids = append(pids, pid)
		}
	}
	return pids
}

func fxpRuntimeProcessExists(configPath string) bool {
	return len(fxpRuntimePIDs(configPath)) > 0
}

var resolveFXPRuntimeExecutable = findFXPRuntimeExecutable
var listFXPRuntimePIDs = fxpRuntimePIDs
var fxpPIDUsesExecutable = fxpPIDUsesCurrentExecutable

func findFXPRuntimeExecutable() (string, error) {
	runtimePath, err := exec.LookPath("forwardx-fxp")
	if err == nil && strings.TrimSpace(runtimePath) != "" {
		return runtimePath, nil
	}
	for _, candidate := range []string{"/usr/local/bin/forwardx-fxp", "/opt/forwardx-agent/forwardx-fxp"} {
		if st, statErr := os.Stat(candidate); statErr == nil && !st.IsDir() {
			return candidate, nil
		}
	}
	return "", err
}

func fxpPIDUsesCurrentExecutable(pid int, runtimePath string) bool {
	if pid <= 0 || strings.TrimSpace(runtimePath) == "" {
		return false
	}
	installed, err := os.Stat(runtimePath)
	if err != nil || installed.IsDir() {
		return false
	}
	running, err := os.Stat(fmt.Sprintf("/proc/%d/exe", pid))
	return err == nil && os.SameFile(installed, running)
}

// An FXP process can outlive the Agent that launched it. Reuse it only when it
// still maps the installed runtime binary; package upgrades replace that file
// while the old process continues forwarding with outdated reporting/auth code.
func fxpRuntimeUsesCurrentExecutable(configPath string) bool {
	runtimePath, err := resolveFXPRuntimeExecutable()
	if err != nil || strings.TrimSpace(runtimePath) == "" {
		return false
	}
	pids := listFXPRuntimePIDs(configPath)
	if len(pids) == 0 {
		return false
	}
	for _, pid := range pids {
		if fxpPIDUsesExecutable(pid, runtimePath) {
			continue
		}
		if shouldLogAgentReport("fxp-runtime-executable-drift:"+configPath, agentReportLogInterval) {
			logf("fxp runtime executable drift detected; replacement required config=%s pid=%d runtime=%s", configPath, pid, runtimePath)
		}
		return false
	}
	return true
}

func currentFXPRuntimeExecutableInfo() os.FileInfo {
	runtimePath, err := resolveFXPRuntimeExecutable()
	if err != nil || strings.TrimSpace(runtimePath) == "" {
		return nil
	}
	info, err := os.Stat(runtimePath)
	if err != nil || info.IsDir() {
		return nil
	}
	return info
}

func fxpProcessUsesCurrentExecutable(process *fxpProcess) bool {
	if process == nil {
		return false
	}
	if process.runtimeExecutable != nil {
		installed := currentFXPRuntimeExecutableInfo()
		return installed != nil && os.SameFile(process.runtimeExecutable, installed)
	}
	if process.cmd != nil && process.cmd.Process != nil {
		runtimePath, err := resolveFXPRuntimeExecutable()
		return err == nil && fxpPIDUsesExecutable(process.cmd.Process.Pid, runtimePath)
	}
	return fxpRuntimeUsesCurrentExecutable(process.configPath)
}

func fxpPanelCredentialDigest(panelURL string, token string) string {
	panelURL = normalizePanelURL(panelURL)
	if panelURL == "" || token == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(panelURL + "\x00" + token))
	return hex.EncodeToString(sum[:])
}

func fxpSpecNeedsPanelCredentials(spec fxpSpec) bool {
	spec = normalizeFXPSpec(spec)
	return spec.Role == "entry" || isFXPEntryGroup(spec)
}

func fxpSpecPanelCredentialDigest(spec fxpSpec) (string, bool) {
	spec = normalizeFXPSpec(spec)
	if !fxpSpecNeedsPanelCredentials(spec) {
		return "", true
	}
	if isFXPEntryGroup(spec) {
		digest := ""
		for _, entry := range spec.Entries {
			candidate := agentInstallationBoundCredentialDigest(entry.PanelURL, entry.Token, entry.InstallationID)
			if candidate == "" || (digest != "" && digest != candidate) {
				return "", false
			}
			digest = candidate
		}
		return digest, digest != ""
	}
	digest := agentInstallationBoundCredentialDigest(spec.PanelURL, spec.Token, spec.InstallationID)
	return digest, digest != ""
}

func currentFXPPanelCredentialDigest() (string, bool) {
	panelURL := currentPanelURL(Config{})
	token, _ := runtimeAgentToken.Load().(string)
	if panelURL != "" && token != "" {
		return agentInstallationBoundCredentialDigest(panelURL, token, currentAgentInstallationID()), true
	}
	path := strings.TrimSpace(activeConfigPath)
	if path == "" {
		return "", false
	}
	cfg, err := loadConfig(path)
	if err != nil {
		return "", false
	}
	digest := agentInstallationBoundCredentialDigest(currentPanelURL(cfg), cfg.Token, currentAgentInstallationID())
	return digest, digest != ""
}

func fxpRuntimeUsesPanelCredentialDigest(configPath string, expected string) bool {
	if expected == "" {
		return false
	}
	raw, err := os.ReadFile(configPath)
	if err != nil {
		return false
	}
	var spec fxpSpec
	if json.Unmarshal(raw, &spec) != nil {
		return false
	}
	if !fxpSpecNeedsPanelCredentials(spec) {
		return true
	}
	digest, ok := fxpSpecPanelCredentialDigest(spec)
	return ok && hmac.Equal([]byte(digest), []byte(expected))
}

func fxpRuntimeUsesCurrentPanelCredentials(configPath string) bool {
	expected, known := currentFXPPanelCredentialDigest()
	if !known {
		return true
	}
	return fxpRuntimeUsesPanelCredentialDigest(configPath, expected)
}

func fxpProcessUsesPanelCredentialDigest(process *fxpProcess, expected string) bool {
	if process == nil || !fxpSpecNeedsPanelCredentials(process.spec) {
		return process != nil
	}
	if expected == "" {
		var known bool
		expected, known = currentFXPPanelCredentialDigest()
		if !known {
			return true
		}
	}
	if process.panelCredentialDigest != "" {
		return hmac.Equal([]byte(process.panelCredentialDigest), []byte(expected))
	}
	if strings.TrimSpace(process.configPath) != "" {
		return fxpRuntimeUsesPanelCredentialDigest(process.configPath, expected)
	}
	return false
}

func fxpProcessMatchesCurrentRuntime(process *fxpProcess) bool {
	if process == nil {
		return false
	}
	if fxpRuntimeConfigUsesRemovedTrafficPadding(process.configPath) {
		return false
	}
	return fxpProcessUsesCurrentExecutable(process) && fxpProcessUsesPanelCredentialDigest(process, "")
}

func fxpRuntimeReadyForRulePort(ruleID int, port int, protocol string, listenSnapshot *runtimeListenSnapshot) bool {
	if ruleID <= 0 || port <= 0 {
		return false
	}
	fxpMu.Lock()
	tracked := make([]*fxpProcess, 0, len(fxpServers))
	for _, process := range fxpServers {
		tracked = append(tracked, process)
	}
	fxpMu.Unlock()
	for _, process := range tracked {
		if process == nil || !fxpProcessActive(process) || !fxpProcessMatchesCurrentRuntime(process) {
			continue
		}
		for _, candidate := range fxpRuleReadinessCandidates(process.spec) {
			candidate = normalizeFXPSpec(candidate)
			if candidate.Role != "entry" || candidate.RuleID != ruleID || candidate.ListenPort != port ||
				!runtimeProtocolsOverlap(candidate.Protocol, protocol) {
				continue
			}
			if !fxpRuntimeListenersReady(candidate, listenSnapshot) {
				continue
			}
			if candidate.TransportVersion != forwardXWireGuardVersion || wireGuardFXPProxiesReady(candidate) {
				return true
			}
		}
	}

	pattern := fmt.Sprintf("%s/fxp-*-*-%d-%d.json", fxpRuntimeDir, ruleID, port)
	paths, _ := filepath.Glob(pattern)
	for _, path := range paths {
		raw, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		var spec fxpSpec
		if fxpConfigUsesRemovedTrafficPadding(raw) {
			continue
		}
		if json.Unmarshal(raw, &spec) == nil {
			spec = normalizeFXPSpec(spec)
			if spec.TransportVersion != forwardXWireGuardVersion && runtimeProtocolsOverlap(spec.Protocol, protocol) &&
				fxpRuntimeUsesCurrentExecutable(path) && fxpRuntimeUsesCurrentPanelCredentials(path) && fxpRuntimeListenersReady(spec, listenSnapshot) {
				return true
			}
		}
	}
	groupPaths, _ := filepath.Glob(fxpRuntimeDir + "/fxp-entry-group-*-*.json")
	for _, path := range groupPaths {
		raw, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		var group fxpSpec
		if fxpConfigUsesRemovedTrafficPadding(raw) || json.Unmarshal(raw, &group) != nil {
			continue
		}
		group = normalizeFXPSpec(group)
		if group.TransportVersion == forwardXWireGuardVersion {
			continue
		}
		for _, entry := range group.Entries {
			if entry.RuleID == ruleID && entry.ListenPort == port && runtimeProtocolsOverlap(entry.Protocol, protocol) &&
				fxpRuntimeUsesCurrentExecutable(path) && fxpRuntimeUsesCurrentPanelCredentials(path) && fxpRuntimeListenersReady(entry, listenSnapshot) {
				return true
			}
		}
	}
	return false
}

func fxpRuleReadinessCandidates(spec fxpSpec) []fxpSpec {
	spec = normalizeFXPSpec(spec)
	if isFXPEntryGroup(spec) {
		return spec.Entries
	}
	return []fxpSpec{spec}
}

func fxpRuntimeListenersReady(spec fxpSpec, listenSnapshot *runtimeListenSnapshot) bool {
	if spec.Reverse && strings.EqualFold(spec.Role, "reverse-exit") {
		return fxpRuntimeProcessExists(fxpConfigPath(spec))
	}
	endpoints := fxpListenEndpoints(spec)
	if len(endpoints) == 0 {
		return false
	}
	for lane, port := range endpoints {
		protocol := strings.SplitN(lane, ":", 2)[0]
		if !runtimeListenPortReady(listenSnapshot, port, protocol, []string{"forwardx-fxp"}) {
			return false
		}
	}
	return true
}

func fxpRuntimeReadyForTunnelPort(tunnelID int, port int, listenSnapshot *runtimeListenSnapshot) bool {
	if tunnelID <= 0 || port <= 0 {
		return false
	}
	fxpMu.Lock()
	tracked := make([]*fxpProcess, 0, len(fxpServers))
	for _, process := range fxpServers {
		tracked = append(tracked, process)
	}
	fxpMu.Unlock()
	for _, process := range tracked {
		if process == nil || !fxpProcessActive(process) || !fxpProcessMatchesCurrentRuntime(process) {
			continue
		}
		spec := normalizeFXPSpec(process.spec)
		if isFXPEntryGroup(spec) || spec.TunnelID != tunnelID || !fxpSpecUsesListenEndpoint(spec, port, "both") {
			continue
		}
		if !fxpRuntimeListenersReady(spec, listenSnapshot) {
			continue
		}
		if spec.TransportVersion != forwardXWireGuardVersion || wireGuardFXPProxiesReady(spec) {
			return true
		}
	}

	pattern := fmt.Sprintf("%s/fxp-*-%d-*-%d.json", fxpRuntimeDir, tunnelID, port)
	paths, _ := filepath.Glob(pattern)
	for _, path := range paths {
		raw, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		var spec fxpSpec
		if fxpConfigUsesRemovedTrafficPadding(raw) || json.Unmarshal(raw, &spec) != nil {
			continue
		}
		spec = normalizeFXPSpec(spec)
		if spec.TransportVersion != forwardXWireGuardVersion && fxpRuntimeUsesCurrentExecutable(path) &&
			fxpRuntimeUsesCurrentPanelCredentials(path) && fxpRuntimeListenersReady(spec, listenSnapshot) {
			return true
		}
	}
	return false
}

func killFXPByConfigPath(configPath string) {
	for _, pid := range fxpRuntimePIDs(configPath) {
		if proc, err := os.FindProcess(pid); err == nil {
			_ = proc.Kill()
		}
	}
}

func adoptExistingFXP(spec fxpSpec, signature string, configPath string, expectedCredentialDigests ...string) bool {
	if spec.TransportVersion == forwardXWireGuardVersion {
		return false
	}
	raw, err := os.ReadFile(configPath)
	if err != nil {
		return false
	}
	if fxpConfigUsesRemovedTrafficPadding(raw) {
		logf("fxp runtime uses removed traffic-padding config; forcing rebuild config=%s", configPath)
		return false
	}
	var existing fxpSpec
	if err := json.Unmarshal(raw, &existing); err != nil {
		return false
	}
	existing = normalizeFXPSpec(existing)
	if fxpServerSignature(existing) != signature {
		return false
	}
	if !fxpRuntimeUsesCurrentExecutable(configPath) {
		return false
	}
	credentialDigest, credentialsValid := fxpSpecPanelCredentialDigest(existing)
	expectedCredentialDigest := ""
	if len(expectedCredentialDigests) > 0 {
		expectedCredentialDigest = expectedCredentialDigests[0]
	} else if current, known := currentFXPPanelCredentialDigest(); known {
		expectedCredentialDigest = current
	}
	if fxpSpecNeedsPanelCredentials(existing) && expectedCredentialDigest != "" &&
		(!credentialsValid || !hmac.Equal([]byte(credentialDigest), []byte(expectedCredentialDigest))) {
		return false
	}
	readiness := readLocalRuntimeReadinessCached()
	if !fxpRuntimeListenersReady(spec, readiness.listenSnapshot) {
		return false
	}
	id := fxpServerID(spec)
	fxpMu.Lock()
	fxpServers[id] = &fxpProcess{
		signature:             signature,
		configPath:            configPath,
		spec:                  spec,
		runtimeExecutable:     currentFXPRuntimeExecutableInfo(),
		panelCredentialDigest: credentialDigest,
	}
	fxpMu.Unlock()
	logf("fxp %s adopted existing runtime tunnel=%d rule=%d listen=:%d protocol=%s config=%s", spec.Role, spec.TunnelID, spec.RuleID, spec.ListenPort, spec.Protocol, configPath)
	return true
}

func fxpListenEndpoints(spec fxpSpec) map[string]int {
	spec = normalizeFXPSpec(spec)
	endpoints := map[string]int{}
	if spec.Reverse && strings.EqualFold(spec.Role, "reverse-exit") {
		return endpoints
	}
	if isFXPEntryGroup(spec) {
		for _, entry := range spec.Entries {
			for protocol, port := range fxpListenEndpoints(entry) {
				endpoints[protocol+":"+strconv.Itoa(port)] = port
			}
		}
		return endpoints
	}
	for _, protocol := range runtimeProtocols(spec.Protocol) {
		if protocol == "udp" {
			if spec.UDPListenPort > 0 {
				endpoints[protocol] = spec.UDPListenPort
			}
			continue
		}
		if spec.ListenPort > 0 {
			endpoints[protocol] = spec.ListenPort
		}
	}
	return endpoints
}

func fxpSpecsListenConflict(left fxpSpec, right fxpSpec) bool {
	leftEndpoints := fxpListenEndpoints(left)
	rightEndpoints := fxpListenEndpoints(right)
	for leftLane, leftPort := range leftEndpoints {
		leftProtocol := strings.SplitN(leftLane, ":", 2)[0]
		for rightLane, rightPort := range rightEndpoints {
			rightProtocol := strings.SplitN(rightLane, ":", 2)[0]
			if leftPort > 0 && leftPort == rightPort && leftProtocol == rightProtocol {
				return true
			}
		}
	}
	return false
}

func stopConflictingFXP(spec fxpSpec) {
	for _, conflicting := range stopConflictingFXPRuntime(spec) {
		if !isFXPEntryGroup(spec) || !fxpEntryGroupContains(spec, conflicting) {
			removePersistedFXPSpec(conflicting)
		}
	}
}

// stopConflictingFXPRuntime removes listeners that would block a replacement,
// but leaves their last-known-good snapshots intact until the replacement has
// passed its startup check. A failed apply must remain recoverable after an
// Agent restart.
func stopConflictingFXPRuntime(spec fxpSpec) []fxpSpec {
	spec = normalizeFXPSpec(spec)
	desiredID := fxpServerID(spec)
	conflictingByID := map[string]fxpSpec{}
	addConflict := func(candidate fxpSpec) {
		candidate = normalizeFXPSpec(candidate)
		if candidate.Role == "" || candidate.TunnelID <= 0 || len(fxpListenEndpoints(candidate)) == 0 {
			return
		}
		if fxpServerID(candidate) == desiredID || !fxpSpecsListenConflict(candidate, spec) {
			return
		}
		conflictingByID[fxpServerID(candidate)] = candidate
	}
	fxpMu.Lock()
	for id, process := range fxpServers {
		if id == desiredID || process == nil || !fxpSpecsListenConflict(process.spec, spec) {
			continue
		}
		addConflict(process.spec)
	}
	fxpMu.Unlock()

	paths, _ := filepath.Glob(fxpRuntimeDir + "/fxp-*.json")
	for _, path := range paths {
		raw, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		var existing fxpSpec
		if json.Unmarshal(raw, &existing) != nil {
			continue
		}
		existing = normalizeFXPSpec(existing)
		if fxpServerID(existing) == desiredID || !fxpSpecsListenConflict(existing, spec) {
			continue
		}
		addConflict(existing)
		killFXPByConfigPath(path)
		_ = os.Remove(path)
	}
	for _, existing := range planPersistedFXPRestoreSpecs(loadPersistedFXPSpecs()) {
		if isFXPEntryGroup(spec) && fxpEntryGroupContains(spec, existing) {
			continue
		}
		addConflict(existing)
	}

	conflictingSpecs := make([]fxpSpec, 0, len(conflictingByID))
	for _, conflicting := range conflictingByID {
		conflictingSpecs = append(conflictingSpecs, conflicting)
	}
	sort.Slice(conflictingSpecs, func(i, j int) bool {
		return fxpServerID(conflictingSpecs[i]) < fxpServerID(conflictingSpecs[j])
	})
	for _, conflicting := range conflictingSpecs {
		stopFXPRuntime(conflicting)
	}
	return conflictingSpecs
}

func fxpSpecWithoutListenConflicts(existing fxpSpec, desired fxpSpec) (fxpSpec, bool) {
	existing = normalizeFXPSpec(existing)
	desired = normalizeFXPSpec(desired)
	if !isFXPEntryGroup(existing) {
		return fxpSpec{}, false
	}
	remaining := make([]fxpSpec, 0, len(existing.Entries))
	for _, entry := range existing.Entries {
		if !fxpSpecsListenConflict(entry, desired) {
			remaining = append(remaining, entry)
		}
	}
	existing.Entries = remaining
	existing = normalizeFXPSpec(existing)
	return existing, len(existing.Entries) > 0
}

type fxpTransitionRestoreStarter func(Config, fxpSpec, *actionMessage, bool) bool

func restoreFXPTransitionLocked(cfg Config, desired fxpSpec, desiredStarted bool, previousSame *fxpSpec, conflicts []fxpSpec, replacements []fxpSpec, persistenceEnabled bool) {
	restoreFXPTransitionLockedWithStarter(cfg, desired, desiredStarted, previousSame, conflicts, replacements, persistenceEnabled, startFXPProcessLockedWithPersistence)
}

func restoreFXPTransitionLockedWithStarter(cfg Config, desired fxpSpec, desiredStarted bool, previousSame *fxpSpec, conflicts []fxpSpec, replacements []fxpSpec, persistenceEnabled bool, start fxpTransitionRestoreStarter) {
	if desiredStarted {
		stopFXPRuntime(desired)
	}
	for _, replacement := range replacements {
		stopFXPRuntime(replacement)
	}
	// A failed launch before the snapshot write leaves the last-known-good
	// snapshot in place, even if the earlier process has already exited.
	if persistenceEnabled && desiredStarted && previousSame == nil {
		removePersistedFXPSpec(desired)
	}
	if start == nil {
		start = startFXPProcessLockedWithPersistence
	}
	restore := func(spec fxpSpec, reason string) {
		message := newActionMessage()
		if !start(cfg, spec, message, persistenceEnabled) {
			logf("fxp rollback restore failed reason=%s role=%s tunnel=%d rule=%d: %s", reason, spec.Role, spec.TunnelID, spec.RuleID, message.get())
		}
	}
	if previousSame != nil {
		restore(*previousSame, "same-runtime")
	}
	for _, conflict := range conflicts {
		restore(conflict, "listen-conflict")
	}
}

func startFXP(cfg Config, spec fxpSpec, desiredGroup *fxpSpec, actionMessage *actionMessage) bool {
	fxpControlMu.Lock()
	defer fxpControlMu.Unlock()
	return startFXPLocked(cfg, spec, desiredGroup, actionMessage)
}

func fxpApplyGroupLocked(spec fxpSpec, staged *fxpSpec) (fxpSpec, bool) {
	if staged == nil || staged.removalEpoch != fxpRemovalEpoch.Load() {
		// Rebase just this apply on the last committed membership.
		return desiredSharedFXPEntryGroup(&spec, nil)
	}
	group := normalizeFXPSpec(*staged)
	return group, fxpEntryGroupContains(group, spec)
}

func startFXPLocked(cfg Config, spec fxpSpec, desiredGroup *fxpSpec, actionMessage *actionMessage) bool {
	spec = normalizeFXPSpec(spec)
	if isSharedFXPEntry(spec) {
		group, ok := fxpApplyGroupLocked(spec, desiredGroup)
		if !ok {
			actionMessage.set("fxp entry group invalid tunnel=%d rule=%d port=%d", spec.TunnelID, spec.RuleID, spec.ListenPort)
			return false
		}
		fxpMu.Lock()
		current := fxpServers[fxpServerID(group)]
		if current != nil && fxpProcessActive(current) {
			group = mergeFXPApplyGroup(current.spec, group)
		}
		fxpMu.Unlock()
		group = filterFXPApplyGroupForDesiredRules(group)
		if !fxpEntryGroupContains(group, spec) {
			actionMessage.set("fxp entry superseded by desired listener owner tunnel=%d rule=%d port=%d", spec.TunnelID, spec.RuleID, spec.ListenPort)
			return false
		}
		return startFXPProcessLocked(cfg, group, actionMessage)
	}
	return startFXPProcessLocked(cfg, spec, actionMessage)
}

func startFXPProcessLocked(cfg Config, spec fxpSpec, actionMessage *actionMessage) bool {
	return startFXPProcessLockedWithPersistence(cfg, spec, actionMessage, true)
}

func startFXPProcessLockedWithPersistence(cfg Config, spec fxpSpec, actionMessage *actionMessage, persistenceEnabled bool) bool {
	return launchFXPProcessLocked(cfg, spec, actionMessage, fxpLaunchOptions{persist: persistenceEnabled})
}

type fxpLaunchOptions struct {
	persist    bool
	recovering bool
}

func launchFXPProcessLocked(cfg Config, spec fxpSpec, actionMessage *actionMessage, options fxpLaunchOptions) bool {
	spec = normalizeFXPSpec(spec)
	if err := validateFXPTransport(spec); err != nil {
		actionMessage.set("fxp transport config rejected version=%s: %v", spec.TransportVersion, err)
		return false
	}
	if (!isFXPEntryGroup(spec) && (spec.Key == "" || (spec.ListenPort <= 0 && !(spec.Reverse && strings.EqualFold(spec.Role, "reverse-exit"))))) || (isFXPEntryGroup(spec) && (len(spec.Entries) == 0 || (spec.Reverse && (spec.ReverseListenPort <= 0 || spec.Key == "")))) {
		actionMessage.set("fxp invalid config role=%s tunnel=%d rule=%d port=%d", spec.Role, spec.TunnelID, spec.RuleID, spec.ListenPort)
		return false
	}
	runtimePath, err := resolveFXPRuntimeExecutable()
	if err != nil || runtimePath == "" {
		actionMessage.set("fxp runtime missing: install /usr/local/bin/forwardx-fxp to use custom encrypted tunnels")
		return false
	}
	originalSpec := spec
	runtimeExecutable := currentFXPRuntimeExecutableInfo()
	expectedCredentialDigest := agentInstallationBoundCredentialDigest(currentPanelURL(cfg), cfg.Token, currentAgentInstallationID())

	id := fxpServerID(spec)
	wireGuardRefID := id
	if spec.TransportVersion == forwardXWireGuardVersion {
		wireGuardRefID = fmt.Sprintf("%s#%d", id, atomic.AddUint64(&fxpWireGuardRefSequence, 1))
	}
	signature := fxpServerSignature(spec)
	configPath := fxpConfigPath(spec)
	var previousSame *fxpSpec
	fxpMu.Lock()
	existing := fxpServers[id]
	existingActive := existing != nil && fxpProcessActive(existing)
	existingMatches := existingActive && existing.signature == signature
	if existingActive {
		copy := existing.spec
		previousSame = &copy
	}
	fxpMu.Unlock()
	if options.recovering && existingActive {
		return true // A newer apply or recovery already owns this runtime.
	}
	if existingMatches {
		existingMatches = fxpProcessUsesCurrentExecutable(existing) &&
			fxpProcessUsesPanelCredentialDigest(existing, expectedCredentialDigest)
	}
	if existingMatches {
		readiness := readLocalRuntimeReadinessCached()
		existingMatches = fxpRuntimeListenersReady(spec, readiness.listenSnapshot) &&
			wireGuardFXPProxiesReady(spec)
	}
	if existingMatches {
		logf("fxp %s already running tunnel=%d rule=%d listen=:%d protocol=%s", spec.Role, spec.TunnelID, spec.RuleID, spec.ListenPort, spec.Protocol)
		// A tracked process can outlive its persistent snapshot (for example
		// after a handoff or a partial state-directory cleanup). Refresh the
		// last-known-good plan while reusing the healthy listener so the next
		// Agent restart can restore it without disrupting traffic now.
		if options.persist {
			if err := persistFXPSpec(originalSpec); err != nil {
				logf("fxp persistent snapshot refresh failed tunnel=%d rule=%d port=%d: %v", originalSpec.TunnelID, originalSpec.RuleID, originalSpec.ListenPort, err)
			}
		}
		return true
	}
	additiveRecovery := existingActive && isFXPEntryGroup(spec) && existing.signature == signature &&
		fxpProcessUsesCurrentExecutable(existing) && fxpProcessUsesPanelCredentialDigest(existing, expectedCredentialDigest)
	if existingActive && (fxpIsIncrementalUpdate(existing.spec, originalSpec) || additiveRecovery) {
		// An unavailable/old control API must fail this addition, not restart
		// the process carrying established sibling connections.
		return syncFXPAdditive(cfg, existing, originalSpec, options.persist, actionMessage)
	}
	if existingActive && existing.signature == signature {
		logf("fxp dependency or listener drift detected; rebuilding role=%s version=%s tunnel=%d rule=%d", spec.Role, spec.TransportVersion, spec.TunnelID, spec.RuleID)
	}
	if adoptExistingFXP(spec, signature, configPath, expectedCredentialDigest) {
		if options.persist {
			if err := persistFXPSpec(originalSpec); err != nil {
				logf("fxp persistent snapshot refresh failed tunnel=%d rule=%d port=%d: %v", originalSpec.TunnelID, originalSpec.RuleID, originalSpec.ListenPort, err)
				return false
			}
		}
		return true
	}
	// The persistent snapshot belongs to the desired runtime and must survive
	// this in-process replacement. Explicit remove paths call stopFXP instead.
	var conflictingSpecs []fxpSpec
	if !options.recovering {
		stopFXPRuntime(spec)
		conflictingSpecs = stopConflictingFXPRuntime(spec)
	}
	transitionCommitted := false
	desiredStarted := false
	replacementSpecs := make([]fxpSpec, 0, len(conflictingSpecs))
	defer func() {
		if !transitionCommitted {
			restoreFXPTransitionLocked(cfg, originalSpec, desiredStarted, previousSame, conflictingSpecs, replacementSpecs, options.persist)
		}
	}()
	// When mimic is enabled, UDPListenPort (mimicPort) differs from ListenPort (TCP port).
	// fxpPortCleanupCmds matches by config filename which always ends in ListenPort, so
	// using it with mimicPort would never match. Kill the UDP port occupant directly via ss.
	if !options.recovering && spec.UDPListenPort > 0 && spec.UDPListenPort != spec.ListenPort {
		port := strconv.Itoa(spec.UDPListenPort)
		_ = runShell("for pid in $(ss -Hlnup 'sport = :" + port + "' 2>/dev/null | " +
			"awk '{match($0,/pid=([0-9]+)/,a); if(a[1]!=\"\" && a[1]!=\"$$\" && a[1]!=\"$PPID\") print a[1]}' | sort -u || true); " +
			"do kill \"$pid\" 2>/dev/null || true; done")
	}
	if ready, lane, owner := waitForFXPListenEndpointsFree(spec); !ready {
		if options.recovering {
			actionMessage.set("fxp recovery listener busy lane=%s owner=%s", lane, owner)
			return false
		}
		staleConfigPaths := []string{configPath}
		for _, conflicting := range conflictingSpecs {
			staleConfigPaths = append(staleConfigPaths, fxpConfigPath(conflicting))
		}
		for _, staleConfigPath := range staleConfigPaths {
			killFXPByConfigPath(staleConfigPath)
		}
		logf("fxp replacement forced stale runtime exit role=%s tunnel=%d rule=%d lane=%s owner=%s", spec.Role, spec.TunnelID, spec.RuleID, lane, owner)
		if forcedReady, forcedLane, forcedOwner := waitForFXPListenEndpointsFree(spec); !forcedReady {
			actionMessage.set("fxp listen port still busy role=%s tunnel=%d rule=%d lane=%s owner=%s", spec.Role, spec.TunnelID, spec.RuleID, forcedLane, forcedOwner)
			return false
		}
	}
	if spec.TransportVersion == forwardXWireGuardVersion {
		prepared, err := prepareFXPWireGuard(spec, wireGuardRefID)
		if err != nil {
			actionMessage.set("fxp wireguard prepare failed role=%s tunnel=%d rule=%d: %v", spec.Role, spec.TunnelID, spec.RuleID, err)
			return false
		}
		spec = prepared
	}
	releaseWireGuardRef := func() {
		if originalSpec.TransportVersion == forwardXWireGuardVersion {
			releaseWireGuardRuntimeRef(originalSpec.TunnelID, wireGuardRefID)
		}
	}

	if err := os.MkdirAll(fxpRuntimeDir, 0700); err != nil {
		releaseWireGuardRef()
		actionMessage.set("fxp create runtime dir failed: %v", err)
		return false
	}
	spec = withFXPAgentIdentity(spec, cfg)
	if (isFXPEntryGroup(spec) && !spec.Reverse) || (spec.Role == "exit" && !spec.Reverse) {
		spec.ControlSocket = configPath + ".sock"
	}
	logf(
		"proxy-debug fxp config role=%s tunnel=%d rule=%d listen=%d udpListen=%d protocol=%s exitStrategy=%s proxyReceive=%v proxySend=%v proxyExitReceive=%v proxyExitSend=%v tcpFastOpen=%v exit=%s:%d udpExit=%d relayNext=%s:%d udpRelayNext=%d target=%s:%d udpTargets=%d",
		spec.Role,
		spec.TunnelID,
		spec.RuleID,
		spec.ListenPort,
		spec.UDPListenPort,
		spec.Protocol,
		spec.ExitStrategy,
		spec.ProxyProtocolReceive,
		spec.ProxyProtocolSend,
		spec.ProxyProtocolExitReceive,
		spec.ProxyProtocolExitSend,
		spec.TCPFastOpen,
		spec.ExitHost,
		spec.ExitPort,
		spec.UDPExitPort,
		spec.RelayExitHost,
		spec.RelayExitPort,
		spec.UDPRelayExitPort,
		spec.TargetIP,
		spec.TargetPort,
		len(spec.UDPTargets),
	)
	cfgBytes, err := json.Marshal(spec)
	if err != nil {
		releaseWireGuardRef()
		actionMessage.set("fxp marshal config failed: %v", err)
		return false
	}
	if err := os.WriteFile(configPath, cfgBytes, 0600); err != nil {
		releaseWireGuardRef()
		actionMessage.set("fxp write config failed: %v", err)
		return false
	}
	cmd := exec.Command(runtimePath, "-config", configPath)
	cmd.Stdout = fxpLogWriter{message: actionMessage, spec: originalSpec}
	cmd.Stderr = fxpLogWriter{message: actionMessage, spec: originalSpec}
	detachProbe := func() {}
	if spec.Role == "reverse-entry-group" {
		detachProbe = attachReverseProbe(cmd, spec.TunnelID, spec.ReverseListenPort)
	}
	if err := cmd.Start(); err != nil {
		detachProbe()
		releaseWireGuardRef()
		_ = os.Remove(configPath)
		actionMessage.set("fxp runtime start failed: %v", err)
		return false
	}

	exited := make(chan error, 1)
	go func() {
		defer detachProbe()
		exited <- cmd.Wait()
	}()
	select {
	case err := <-exited:
		releaseWireGuardRef()
		_ = os.Remove(configPath)
		if err != nil {
			actionMessage.set("fxp runtime exited immediately: %v", err)
		} else {
			actionMessage.set("fxp runtime exited immediately")
		}
		if owner := listenPortOwnerSummary(spec.ListenPort); owner != "" {
			logf("fxp listen port owner role=%s tunnel=%d rule=%d listen=:%d owner=%s", spec.Role, spec.TunnelID, spec.RuleID, spec.ListenPort, owner)
		}
		return false
	case <-time.After(300 * time.Millisecond):
	}
	if (isFXPEntryGroup(originalSpec) || options.recovering) && !waitForFXPListenEndpointsReady(spec, 3*time.Second) {
		_ = cmd.Process.Kill()
		releaseWireGuardRef()
		_ = os.Remove(configPath)
		actionMessage.set("fxp listeners not ready role=%s tunnel=%d rule=%d", originalSpec.Role, originalSpec.TunnelID, originalSpec.RuleID)
		return false
	}

	if options.persist {
		if err := persistFXPSpec(originalSpec); err != nil {
			logf("fxp persistent snapshot write failed tunnel=%d rule=%d port=%d: %v", originalSpec.TunnelID, originalSpec.RuleID, originalSpec.ListenPort, err)
			_ = cmd.Process.Kill()
			releaseWireGuardRef()
			_ = os.Remove(configPath)
			actionMessage.set("fxp persistent snapshot write failed tunnel=%d", originalSpec.TunnelID)
			return false
		}
	}

	processState := &fxpProcess{
		signature:             signature,
		cmd:                   cmd,
		configPath:            configPath,
		spec:                  originalSpec,
		wireGuardRefID:        wireGuardRefID,
		runtimeExecutable:     runtimeExecutable,
		panelCredentialDigest: expectedCredentialDigest,
	}
	fxpMu.Lock()
	fxpServers[id] = processState
	fxpMu.Unlock()
	desiredStarted = true
	go func() {
		err := <-exited
		fxpMu.Lock()
		unexpectedExit := fxpServers[id] == processState
		if unexpectedExit {
			delete(fxpServers, id)
		}
		exitedSpec := processState.spec
		additiveRefID := processState.wireGuardAdditiveRefID
		fxpMu.Unlock()
		if err != nil {
			logf("fxp runtime exited tunnel=%d rule=%d: %v", spec.TunnelID, spec.RuleID, err)
		}
		releaseWireGuardRef()
		if additiveRefID != "" {
			releaseWireGuardRuntimeRef(originalSpec.TunnelID, additiveRefID)
		}
		if unexpectedExit {
			requestLocalRuntimeStateUpload()
			wakeHeartbeat()
			recoverExitedFXPProcess(cfg, exitedSpec)
		}
	}()
	for _, conflicting := range conflictingSpecs {
		replacement, hasRemaining := fxpSpecWithoutListenConflicts(conflicting, originalSpec)
		if !hasRemaining {
			continue
		}
		message := newActionMessage()
		if !startFXPProcessLockedWithPersistence(cfg, replacement, message, options.persist) {
			actionMessage.set("fxp conflicting entry group rebuild failed tunnel=%d: %s", replacement.TunnelID, message.get())
			return false
		}
		replacementSpecs = append(replacementSpecs, replacement)
	}
	if options.persist {
		for _, conflicting := range conflictingSpecs {
			if _, hasRemaining := fxpSpecWithoutListenConflicts(conflicting, originalSpec); !hasRemaining {
				removePersistedFXPSpec(conflicting)
			}
		}
	}
	transitionCommitted = true
	logf("fxp %s started tunnel=%d rule=%d listen=:%d protocol=%s runtime=%s", spec.Role, spec.TunnelID, spec.RuleID, spec.ListenPort, spec.Protocol, runtimePath)
	return true
}

func stopFXP(spec fxpSpec, desiredGroup *fxpSpec, actionMessage *actionMessage) bool {
	fxpControlMu.Lock()
	defer fxpControlMu.Unlock()
	return stopFXPLocked(spec, desiredGroup, actionMessage)
}

// Removal can run after a concurrent addition, or without a usable snapshot.
// Retire only explicitly removed members of the live group, in a single
// rebuild for a batch. Preserve the current group options and sibling edits.
func liveFXPRemovalPlan(current, request fxpSpec, staged *fxpSpec) fxpSpec {
	remaining := make([]fxpSpec, 0, len(current.Entries))
	for _, entry := range current.Entries {
		remove := fxpRemovalMatchesEntry(request, entry)
		if !remove && staged != nil && staged.removalEpoch == fxpRemovalEpoch.Load() {
			for _, other := range staged.removals[entry.RuleID] {
				if fxpRemovalMatchesEntry(other, entry) {
					remove = true
					break
				}
			}
		}
		if !remove {
			remaining = append(remaining, entry)
		}
	}
	current.Entries = remaining
	return current
}

func stopFXPLocked(spec fxpSpec, desiredGroup *fxpSpec, actionMessage *actionMessage) bool {
	requestedTransportVersion := strings.TrimSpace(spec.TransportVersion)
	spec = normalizeFXPSpec(spec)
	if requestedTransportVersion == "" {
		spec.TransportVersion = ""
	}
	if isSharedFXPEntry(spec) || (strings.EqualFold(spec.Role, "entry") && spec.RuleID > 0 && spec.ListenPort > 0) {
		var group fxpSpec
		groupKnown := false
		if desiredGroup != nil {
			group = normalizeFXPSpec(*desiredGroup)
			groupKnown = isFXPEntryGroup(group) &&
				desiredGroup.removalEpoch == fxpRemovalEpoch.Load() &&
				(spec.TunnelID <= 0 || group.TunnelID == spec.TunnelID) &&
				(strings.TrimSpace(spec.TransportVersion) == "" || group.TransportVersion == spec.TransportVersion)
		}
		var current *fxpProcess
		if spec.TunnelID > 0 && spec.TransportVersion != "" {
			fxpMu.Lock()
			current = fxpServers[fxpEntryGroupServerIDForSpec(spec)]
			if current == nil && !spec.Reverse {
				reverse := spec
				reverse.Reverse = true
				if candidate := fxpServers[fxpEntryGroupServerIDForSpec(reverse)]; candidate != nil {
					spec.Reverse = true
					current = candidate
				}
			}
			if current != nil {
				group = liveFXPRemovalPlan(current.spec, spec, desiredGroup)
				groupKnown = true
			}
			fxpMu.Unlock()
		}
		hasRemaining := groupKnown && len(group.Entries) > 0
		if !groupKnown {
			group, hasRemaining = desiredSharedFXPEntryGroup(nil, &spec)
		}
		tunnelID := spec.TunnelID
		if tunnelID <= 0 {
			tunnelID = group.TunnelID
		}
		selector := fxpRuntimeSelector{role: "entry", tunnelID: tunnelID, ruleID: spec.RuleID, listenPort: spec.ListenPort, protocol: spec.Protocol}
		if hasRemaining && selector.matches(group) {
			actionMessage.set("fxp removal plan still includes rule=%d port=%d", spec.RuleID, spec.ListenPort)
			return false
		}
		group.removals = nil
		if hasRemaining {
			handled, err := syncFXPRemoval(current, group)
			if err != nil {
				actionMessage.set("fxp removal commit failed tunnel=%d rule=%d: %v", tunnelID, spec.RuleID, err)
				return false
			}
			if !handled {
				cfg, _ := loadConfig(activeConfigPath)
				if !startFXPProcessLocked(cfg, group, actionMessage) {
					logf("fxp entry group rebuild failed after removal tunnel=%d rule=%d port=%d: %s", group.TunnelID, spec.RuleID, spec.ListenPort, actionMessage.get())
					return false
				}
			}
		} else if tunnelID > 0 {
			transportVersion := spec.TransportVersion
			if group.TransportVersion != "" {
				transportVersion = group.TransportVersion
			}
			owner := fxpSpec{Role: fxpEntryGroupRole, Reverse: spec.Reverse, TransportVersion: transportVersion, TunnelID: tunnelID}
			if !stopFXPSpecsLocked([]fxpSpec{owner}, selector) {
				actionMessage.set("fxp entry group stop failed tunnel=%d rule=%d port=%d", tunnelID, spec.RuleID, spec.ListenPort)
				return false
			}
			spec.TransportVersion = transportVersion
			if isFXPEntryGroup(group) {
				removePersistedFXPSpec(group)
			}
			removePersistedFXPSpec(spec)
			for _, stored := range loadPersistedFXPSpecs() {
				if fxpRemovalMatchesEntry(spec, stored) {
					actionMessage.set("fxp entry snapshot removal failed tunnel=%d rule=%d", tunnelID, spec.RuleID)
					return false
				}
			}
		}
		fxpRemovalEpoch.Add(1)
		if !waitForFXPSelectorEndpointFree(selector, 2*time.Second) {
			actionMessage.set("fxp listener still busy after remove tunnel=%d rule=%d port=%d", tunnelID, spec.RuleID, spec.ListenPort)
			return false
		}
		return true
	}
	stopFXPRuntime(spec)
	removePersistedFXPSpec(spec)
	return true
}

func stopFXPRuntime(spec fxpSpec) {
	spec = normalizeFXPSpec(spec)
	if isSharedFXPEntry(spec) {
		spec = fxpSpec{Role: fxpEntryGroupRole, TransportVersion: spec.TransportVersion, TunnelID: spec.TunnelID}
	}
	id := fxpServerID(spec)
	fxpMu.Lock()
	s := fxpServers[id]
	if s != nil {
		delete(fxpServers, id)
	}
	fxpMu.Unlock()
	if s == nil {
		configPath := fxpConfigPath(spec)
		killFXPByConfigPath(configPath)
		_ = os.Remove(configPath)
		return
	}
	if s.cmd != nil && s.cmd.Process != nil {
		_ = s.cmd.Process.Signal(os.Interrupt)
		process := s.cmd.Process
		go func() {
			timer := time.NewTimer(6 * time.Second)
			defer timer.Stop()
			<-timer.C
			if process.Signal(syscall.Signal(0)) == nil {
				logf("fxp graceful shutdown timeout; force kill tunnel=%d rule=%d port=%d", s.spec.TunnelID, s.spec.RuleID, s.spec.ListenPort)
				_ = process.Kill()
			}
		}()
	} else if s.configPath != "" {
		killFXPByConfigPath(s.configPath)
	}
	if s.configPath != "" {
		_ = os.Remove(s.configPath)
	}
}

func stopFXPByTunnelTransport(tunnelID int, transportVersion string) {
	for _, spec := range fxpSpecsByTunnelTransport(tunnelID, transportVersion) {
		stopFXPRuntime(spec)
	}
}

func fxpSpecsByTunnelTransport(tunnelID int, transportVersion string) []fxpSpec {
	transportVersion = strings.ToLower(strings.TrimSpace(transportVersion))
	fxpMu.Lock()
	specs := make([]fxpSpec, 0)
	for _, process := range fxpServers {
		if process == nil || process.spec.TunnelID != tunnelID || process.spec.TransportVersion != transportVersion {
			continue
		}
		specs = append(specs, process.spec)
	}
	fxpMu.Unlock()
	sort.Slice(specs, func(i, j int) bool {
		return fxpServerID(specs[i]) < fxpServerID(specs[j])
	})
	return specs
}

type fxpRuntimeSelector struct {
	role       string
	tunnelID   int
	ruleID     int
	listenPort int
	protocol   string
}

func (selector fxpRuntimeSelector) valid() bool {
	return selector.listenPort > 0 && selector.listenPort <= 65535
}

func (selector fxpRuntimeSelector) matches(spec fxpSpec) bool {
	if !selector.valid() {
		return false
	}
	spec = normalizeFXPSpec(spec)
	if selector.tunnelID > 0 && spec.TunnelID != selector.tunnelID {
		return false
	}
	if isFXPEntryGroup(spec) {
		for _, entry := range spec.Entries {
			if selector.matches(entry) {
				return true
			}
		}
		return false
	}
	if role := strings.ToLower(strings.TrimSpace(selector.role)); role != "" && spec.Role != role {
		return false
	}
	if selector.ruleID > 0 && spec.RuleID != selector.ruleID {
		return false
	}
	return fxpSpecUsesListenEndpoint(spec, selector.listenPort, selector.protocol)
}

func fxpSpecUsesListenEndpoint(spec fxpSpec, listenPort int, protocol string) bool {
	if listenPort <= 0 {
		return false
	}
	wanted := map[string]bool{}
	for _, lane := range runtimeProtocols(protocol) {
		wanted[lane] = true
	}
	for lane, port := range fxpListenEndpoints(spec) {
		laneProtocol := strings.SplitN(lane, ":", 2)[0]
		if port == listenPort && wanted[laneProtocol] {
			return true
		}
	}
	return false
}

func stopFXPByPort(tunnelID int, listenPort int, protocol string) bool {
	if tunnelID <= 0 {
		return true
	}
	return stopFXPBySelector(fxpRuntimeSelector{tunnelID: tunnelID, listenPort: listenPort, protocol: protocol})
}

func stopFXPByListenEndpoint(listenPort int, protocol string) bool {
	return stopFXPBySelector(fxpRuntimeSelector{listenPort: listenPort, protocol: protocol})
}

func stopFXPByListenPort(listenPort int) bool {
	return stopFXPByListenEndpoint(listenPort, "both")
}

func stopFXPBySelector(selector fxpRuntimeSelector) bool {
	if !selector.valid() {
		return true
	}
	fxpControlMu.Lock()
	defer fxpControlMu.Unlock()
	return stopFXPSpecsLocked(fxpSpecsForSelectorLocked(selector), selector)
}

func handoffFXPBySelector(cfg Config, selector fxpRuntimeSelector, statusMessage *actionMessage) bool {
	return handoffFXPBySelectorWithRollback(cfg, selector, statusMessage, nil)
}

func handoffFXPBySelectorWithRollback(cfg Config, selector fxpRuntimeSelector, statusMessage *actionMessage, handoffState *actionHandoffState) bool {
	if !selector.valid() {
		return true
	}
	fxpControlMu.Lock()
	defer fxpControlMu.Unlock()

	specs := fxpSpecsForSelectorLocked(selector)
	originals := append([]fxpSpec(nil), specs...)
	transactional := handoffState != nil && len(originals) > 0
	batch := handoffState.handoffBatch()
	if batch != nil && !batch.prepareFXPTransition(cfg, originals, selector) {
		statusMessage.set("fxp handoff batch recovery snapshot failed port=%d protocol=%s", selector.listenPort, normalizeRuntimeProtocol(selector.protocol))
		return false
	}
	if batch == nil && transactional && !persistFXPHandoffRecoverySnapshot(originals) {
		statusMessage.set("fxp handoff recovery snapshot failed port=%d protocol=%s", selector.listenPort, normalizeRuntimeProtocol(selector.protocol))
		return false
	}
	start := func(spec fxpSpec, message *actionMessage) bool {
		return startFXPProcessLockedWithPersistence(cfg, spec, message, !transactional)
	}
	stop := func(spec fxpSpec) bool {
		return stopFXPSpecsLocked([]fxpSpec{spec}, selector)
	}
	if !transitionFXPSelectorLocked(selector, specs, start, stop, statusMessage) {
		return false
	}
	if !transactional || batch != nil {
		return true
	}

	handoffState.setFinalizers(
		func() { commitFXPHandoffPersistence(originals, selector) },
		func() { restoreFXPHandoffOriginalsForHandoff(cfg, originals) },
	)
	return true
}

func persistFXPHandoffRecoverySnapshot(originals []fxpSpec) bool {
	ok := true
	for _, original := range originals {
		if err := persistFXPSpec(original); err != nil {
			ok = false
			logf("fxp handoff recovery snapshot write failed runtime=%s: %v", fxpServerID(original), err)
		}
	}
	return ok
}

func commitFXPHandoffPersistence(originals []fxpSpec, selector fxpRuntimeSelector) {
	fxpControlMu.Lock()
	defer fxpControlMu.Unlock()
	for _, original := range originals {
		original = normalizeFXPSpec(original)
		if isFXPEntryGroup(original) {
			replacement, removed := fxpEntryGroupWithoutSelector(original, selector)
			if !removed {
				continue
			}
			if len(replacement.Entries) > 0 {
				if err := persistFXPSpec(replacement); err != nil {
					logf("fxp handoff persistence commit failed runtime=%s: %v", fxpServerID(original), err)
				}
				continue
			}
		}
		removePersistedFXPSpec(original)
	}
}

func commitFXPHandoffBatchPersistence(originals []fxpSpec, selectors []fxpRuntimeSelector) {
	fxpControlMu.Lock()
	defer fxpControlMu.Unlock()
	for _, original := range originals {
		original = normalizeFXPSpec(original)
		if isFXPEntryGroup(original) {
			replacement := original
			removed := false
			for _, selector := range selectors {
				var matched bool
				replacement, matched = fxpEntryGroupWithoutSelector(replacement, selector)
				removed = removed || matched
			}
			if !removed {
				continue
			}
			if len(replacement.Entries) > 0 {
				if err := persistFXPSpec(replacement); err != nil {
					logf("fxp handoff batch persistence commit failed runtime=%s: %v", fxpServerID(original), err)
				}
				continue
			}
			removePersistedFXPSpec(original)
			continue
		}
		for _, selector := range selectors {
			if selector.matches(original) {
				removePersistedFXPSpec(original)
				break
			}
		}
	}
	// A selector can have no live original when the Agent adopted an orphaned
	// runtime incompletely or only a stale recovery snapshot remains. Commit
	// against the persisted entries too, so a successful handoff cannot revive
	// that old listener after restart.
	for _, persisted := range loadPersistedFXPSpecs() {
		for _, selector := range selectors {
			if selector.matches(persisted) {
				removePersistedFXPSpec(persisted)
				break
			}
		}
	}
}

func restoreFXPHandoffOriginalsLocked(cfg Config, originals []fxpSpec) {
	for _, original := range originals {
		message := newActionMessage()
		if !startFXPProcessLocked(cfg, original, message) {
			logf("fxp handoff batch rollback failed runtime=%s: %s", fxpServerID(original), message.get())
		}
	}
}

func restoreFXPHandoffOriginals(cfg Config, originals []fxpSpec) {
	fxpControlMu.Lock()
	defer fxpControlMu.Unlock()
	restoreFXPHandoffOriginalsLocked(cfg, originals)
}

var restoreFXPHandoffOriginalsForHandoff = restoreFXPHandoffOriginals

type fxpHandoffStartFunc func(fxpSpec, *actionMessage) bool
type fxpHandoffStopFunc func(fxpSpec) bool

func transitionFXPSelectorLocked(selector fxpRuntimeSelector, specs []fxpSpec, start fxpHandoffStartFunc, stop fxpHandoffStopFunc, statusMessage *actionMessage) bool {
	if !selector.valid() || len(specs) == 0 {
		return true
	}
	if start == nil || stop == nil {
		statusMessage.set("fxp handoff operations unavailable port=%d protocol=%s", selector.listenPort, normalizeRuntimeProtocol(selector.protocol))
		return false
	}

	transitioned := make([]fxpSpec, 0, len(specs))
	rollback := func() {
		for index := len(transitioned) - 1; index >= 0; index-- {
			message := newActionMessage()
			if !start(transitioned[index], message) {
				logf("fxp handoff rollback failed runtime=%s: %s", fxpServerID(transitioned[index]), message.get())
			}
		}
	}

	for _, current := range specs {
		current = normalizeFXPSpec(current)
		if isFXPEntryGroup(current) {
			replacement, removed := fxpEntryGroupWithoutSelector(current, selector)
			if !removed {
				continue
			}
			if len(replacement.Entries) > 0 {
				if !start(replacement, statusMessage) {
					message := newActionMessage()
					if !start(current, message) {
						logf("fxp handoff current-group rollback failed runtime=%s: %s", fxpServerID(current), message.get())
					}
					rollback()
					return false
				}
				transitioned = append(transitioned, current)
				continue
			}
		}

		// Standalone runtimes and entry groups with no remaining members can be
		// stopped outright. Persistence is deliberately retained until the target
		// apply succeeds, so the last member remains restart-recoverable.
		transitioned = append(transitioned, current)
		if !stop(current) {
			rollback()
			statusMessage.set("fxp handoff stop failed runtime=%s port=%d protocol=%s", fxpServerID(current), selector.listenPort, normalizeRuntimeProtocol(selector.protocol))
			return false
		}
	}
	return true
}

func fxpEntryGroupWithoutSelector(group fxpSpec, selector fxpRuntimeSelector) (fxpSpec, bool) {
	group = normalizeFXPSpec(group)
	if !isFXPEntryGroup(group) || !selector.valid() {
		return group, false
	}
	remaining := make([]fxpSpec, 0, len(group.Entries))
	removed := false
	for _, entry := range group.Entries {
		if selector.matches(entry) {
			removed = true
			continue
		}
		remaining = append(remaining, entry)
	}
	group.Entries = remaining
	return normalizeFXPSpec(group), removed
}

func fxpSpecsForSelectorLocked(selector fxpRuntimeSelector) []fxpSpec {
	return fxpSpecsForSelectorLockedWithLiveFilter(selector, nil)
}

func runningFXPSpecsForSelectorLocked(selector fxpRuntimeSelector) []fxpSpec {
	return fxpSpecsForSelectorLockedWithLiveFilter(selector, fxpProcessActive)
}

func fxpSpecsForSelectorLockedWithLiveFilter(selector fxpRuntimeSelector, liveFilter func(*fxpProcess) bool) []fxpSpec {
	if !selector.valid() {
		return nil
	}

	tracked := make([]*fxpProcess, 0)
	fxpMu.Lock()
	for _, process := range fxpServers {
		tracked = append(tracked, process)
	}
	fxpMu.Unlock()

	liveSpecs := make([]fxpSpec, 0, len(tracked))
	for _, process := range tracked {
		if process == nil || !selector.matches(process.spec) || (liveFilter != nil && !liveFilter(process)) {
			continue
		}
		liveSpecs = append(liveSpecs, process.spec)
	}

	runtimeSpecs := make([]fxpSpec, 0)
	paths, _ := filepath.Glob(fxpRuntimeDir + "/fxp-*.json")
	for _, path := range paths {
		if !fxpRuntimeProcessExists(path) {
			continue
		}
		raw, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		var spec fxpSpec
		if json.Unmarshal(raw, &spec) == nil {
			runtimeSpecs = append(runtimeSpecs, spec)
		}
	}

	// Persistence is only a discovery fallback for a verified orphan process
	// whose runtime JSON was removed. A stale snapshot must not restart an old
	// group or block a new listener during handoff.
	persistedCandidates := fxpSpecsMatchingSelector(
		selector,
		planPersistedFXPRestoreSpecs(loadPersistedFXPSpecs()),
	)
	persistedSpecs := fxpSpecsWithRunningProcess(
		persistedCandidates,
		fxpRuntimeProcessExists,
	)
	return fxpSpecsMatchingSelector(selector, liveSpecs, runtimeSpecs, persistedSpecs)
}

func fxpSpecsWithRunningProcess(specs []fxpSpec, processExists func(string) bool) []fxpSpec {
	if len(specs) == 0 || processExists == nil {
		return nil
	}
	running := make([]fxpSpec, 0, len(specs))
	for _, spec := range specs {
		if processExists(fxpConfigPath(spec)) {
			running = append(running, spec)
		}
	}
	return running
}

func stopFXPSpecsLocked(specs []fxpSpec, selector fxpRuntimeSelector) bool {
	configPaths := make([]string, 0, len(specs))
	trackedProcesses := trackedFXPOSProcesses(specs)
	hadRuntime := len(trackedProcesses) > 0
	for _, spec := range specs {
		configPath := fxpConfigPath(spec)
		configPaths = append(configPaths, configPath)
		hadRuntime = hadRuntime || fxpRuntimeProcessExists(configPath)
		stopFXPRuntime(spec)
	}
	if len(specs) == 0 {
		return true
	}
	if waitForFXPProcessesExit(configPaths, trackedProcesses, 2*time.Second) {
		return !hadRuntime || waitForFXPSelectorEndpointFree(selector, 2*time.Second)
	}

	// A graceful FXP shutdown normally completes immediately. Do not let a
	// stuck process survive until the generic six-second watchdog: the
	// replacement runtime must only start after the old process has exited.
	for _, configPath := range configPaths {
		killFXPByConfigPath(configPath)
	}
	for _, process := range trackedProcesses {
		_ = process.Kill()
	}
	if waitForFXPProcessesExit(configPaths, trackedProcesses, 2*time.Second) {
		return !hadRuntime || waitForFXPSelectorEndpointFree(selector, 2*time.Second)
	}
	logf("fxp handoff process still running port=%d protocol=%s owner=%s", selector.listenPort, normalizeRuntimeProtocol(selector.protocol), listenPortOwnerSummary(selector.listenPort))
	return false
}

func waitForFXPSelectorEndpointFree(selector fxpRuntimeSelector, timeout time.Duration) bool {
	if !selector.valid() {
		return true
	}
	spec := fxpSpec{
		ListenPort:    selector.listenPort,
		UDPListenPort: selector.listenPort,
		Protocol:      selector.protocol,
	}
	if waitForFXPListenPortFree(&spec, selector.listenPort, timeout) {
		return true
	}
	logf("fxp handoff endpoint still busy port=%d protocol=%s owner=%s", selector.listenPort, normalizeRuntimeProtocol(selector.protocol), listenPortOwnerSummary(selector.listenPort))
	return false
}

func trackedFXPOSProcesses(specs []fxpSpec) []*os.Process {
	if len(specs) == 0 {
		return nil
	}
	seen := map[int]bool{}
	processes := make([]*os.Process, 0, len(specs))
	fxpMu.Lock()
	for _, spec := range specs {
		tracked := fxpServers[fxpServerID(spec)]
		if tracked == nil || tracked.cmd == nil || tracked.cmd.Process == nil {
			continue
		}
		process := tracked.cmd.Process
		if process.Pid <= 0 || seen[process.Pid] {
			continue
		}
		seen[process.Pid] = true
		processes = append(processes, process)
	}
	fxpMu.Unlock()
	return processes
}

func waitForFXPProcessesExit(configPaths []string, trackedProcesses []*os.Process, timeout time.Duration) bool {
	if len(configPaths) == 0 && len(trackedProcesses) == 0 {
		return true
	}
	if timeout <= 0 {
		timeout = time.Millisecond
	}
	deadline := time.Now().Add(timeout)
	for {
		running := false
		for _, process := range trackedProcesses {
			if process != nil && process.Signal(syscall.Signal(0)) == nil {
				running = true
				break
			}
		}
		for _, configPath := range configPaths {
			if running {
				break
			}
			if fxpRuntimeProcessExists(configPath) {
				running = true
				break
			}
		}
		if !running {
			return true
		}
		if !time.Now().Before(deadline) {
			return false
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func fxpSpecsMatchingSelector(selector fxpRuntimeSelector, sources ...[]fxpSpec) []fxpSpec {
	if !selector.valid() {
		return nil
	}
	byID := map[string]fxpSpec{}
	for _, source := range sources {
		for _, spec := range source {
			spec = normalizeFXPSpec(spec)
			id := fxpServerID(spec)
			if _, exists := byID[id]; exists {
				continue
			}
			byID[id] = spec
		}
	}
	specs := make([]fxpSpec, 0)
	for _, spec := range byID {
		if selector.matches(spec) {
			// Keep the complete original spec so a V2 process releases its
			// WireGuard reference correctly when it exits.
			specs = append(specs, spec)
		}
	}
	sort.Slice(specs, func(i, j int) bool {
		return fxpServerID(specs[i]) < fxpServerID(specs[j])
	})
	return specs
}

func fxpSpecsUsingListenPort(listenPort int, sources ...[]fxpSpec) []fxpSpec {
	return fxpSpecsMatchingSelector(fxpRuntimeSelector{listenPort: listenPort, protocol: "both"}, sources...)
}

func fxpPortReleaseTimeout(owner string) time.Duration {
	if strings.Contains(strings.ToLower(owner), "forwardx-nginx") {
		return 15 * time.Second
	}
	return 3 * time.Second
}

func waitForFXPListenEndpointsFree(spec fxpSpec) (bool, string, string) {
	endpoints := fxpListenEndpoints(spec)
	lanes := make([]string, 0, len(endpoints))
	for lane := range endpoints {
		lanes = append(lanes, lane)
	}
	sort.Strings(lanes)
	deadline := time.Now().Add(3 * time.Second)
	for _, lane := range lanes {
		port := endpoints[lane]
		protocol := strings.SplitN(lane, ":", 2)[0]
		owner := ""
		if listenPortBusy(protocol, port) {
			owner = listenPortOwnerSummary(port)
		}
		if timeout := fxpPortReleaseTimeout(owner); timeout > 3*time.Second {
			candidate := time.Now().Add(timeout)
			if candidate.After(deadline) {
				deadline = candidate
			}
		}
		remaining := time.Until(deadline)
		if remaining <= 0 {
			remaining = time.Millisecond
		}
		laneSpec := fxpSpec{ListenPort: port, UDPListenPort: port, Protocol: protocol}
		if !waitForFXPListenPortFree(&laneSpec, port, remaining) {
			return false, protocol + ":" + strconv.Itoa(port), listenPortOwnerSummary(port)
		}
	}
	return true, "", ""
}

func waitForFXPListenEndpointsReady(spec fxpSpec, timeout time.Duration) bool {
	type endpoint struct {
		protocol string
		host     string
		port     int
	}
	var endpoints []endpoint
	for _, candidate := range fxpRuleReadinessCandidates(spec) {
		for protocol, port := range fxpListenEndpoints(candidate) {
			endpoints = append(endpoints, endpoint{protocol: protocol, host: candidate.ListenHost, port: port})
		}
	}
	deadline := time.Now().Add(timeout)
	for {
		ready := len(endpoints) > 0
		for _, listener := range endpoints {
			if !listenPortBusyAt(listener.protocol, listener.host, listener.port) {
				ready = false
				break
			}
		}
		if ready {
			return true
		}
		if !time.Now().Before(deadline) {
			return false
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func waitForFXPListenPortFree(spec *fxpSpec, listenPort int, timeout time.Duration) bool {
	if spec == nil || listenPort <= 0 {
		return true
	}
	normalized := normalizeFXPSpec(*spec)
	protos := runtimeProtocols(normalized.Protocol)
	if len(protos) == 0 {
		protos = []string{"tcp"}
	}
	deadline := time.Now().Add(timeout)
	for {
		busy := false
		checked := map[string]bool{}
		for _, proto := range protos {
			port := listenPort
			if proto == "udp" {
				port = normalized.UDPListenPort
			} else if normalized.ListenPort > 0 {
				port = normalized.ListenPort
			}
			key := proto + ":" + strconv.Itoa(port)
			if checked[key] {
				continue
			}
			checked[key] = true
			if listenPortBusy(proto, port) {
				busy = true
				break
			}
		}
		if !busy {
			return true
		}
		if !time.Now().Before(deadline) {
			return false
		}
		time.Sleep(100 * time.Millisecond)
	}
}
