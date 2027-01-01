package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net"
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/net/icmp"
	"golang.org/x/net/ipv6"
)

const (
	agentStateDir        = "/var/lib/forwardx-agent"
	tcpingRuleBatchSize  = 24
	tcpingProbeBatchSize = 12
	tcpingMaxConcurrency = 32
	tcpingProbeTimeout   = 2 * time.Second
	// TCP connect probes are sampled in a small bounded batch so the UI can
	// report intermittent failures instead of every sample being 1/1.  The
	// probes share one deadline and run concurrently, keeping the existing
	// per-target timeout and avoiding a serial 3x slowdown.
	tcpingTCPProbeCount        = 3
	tcpingWireGuardTimeout     = 8 * time.Second
	tcpingPingProbeCount       = 5
	systemPingConcurrency      = 8
	networkTargetDNSTTL        = 30 * time.Second
	networkTargetDNSFailureTTL = 5 * time.Second
	// Probe targets can be user supplied and may change over time. Keep the
	// positive/negative DNS cache bounded so a long-lived Agent does not retain
	// one entry for every hostname it has ever probed.
	networkTargetDNSCacheMaxEntries = 1024
	activeTrafficReportEvery        = 10 * time.Second
	steadyTrafficReportEvery        = 30 * time.Second
	idleHostTrafficReportEvery      = 5 * time.Minute
)

var (
	tcpingCursorMu           sync.Mutex
	tcpingRuleCursor         int
	tcpingTunnelCursor       int
	tcpingForwardGroupCursor int
	tcpingCollectRunning     int32
	systemPingSlots          = make(chan struct{}, systemPingConcurrency)
	networkTargetDNSMu       sync.Mutex
	networkTargetDNSCache    = map[string]networkTargetDNSCacheEntry{}
	networkTargetDNSCalls    = map[string]*networkTargetDNSCall{}
	lookupNetworkTargetIPs   = net.DefaultResolver.LookupIPAddr
	dialNetworkTimeout       = net.DialTimeout
	trafficPrevMu            sync.Mutex
	trafficPrevCache         = map[string]trafficPrevState{}
	conntrackFlowMu          sync.Mutex
	conntrackFlowsByPort     = map[string]map[string]struct{}{}
	conntrackTotalsByPort    = map[string]uint64{}
	freshProcessConnMu       sync.Mutex
	freshProcessConnRule     = map[string]int{}
	trafficStateDir          = agentStateDir
	lastRuleTrafficReportAt  time.Time
	lastHostTrafficReportAt  time.Time
	activeTrafficReportNanos atomic.Int64
	trafficReportSequence    atomic.Uint64
)

func markFreshProcessConnectionCounter(port int, ruleID int) {
	if port <= 0 || ruleID <= 0 {
		return
	}
	freshProcessConnMu.Lock()
	freshProcessConnRule[strconv.Itoa(port)] = ruleID
	freshProcessConnMu.Unlock()
}

func freshProcessConnectionCounter(port string, ruleID int) bool {
	freshProcessConnMu.Lock()
	defer freshProcessConnMu.Unlock()
	return ruleID > 0 && freshProcessConnRule[port] == ruleID
}

func clearFreshProcessConnectionCounter(port string, ruleID int) {
	freshProcessConnMu.Lock()
	if ruleID <= 0 || freshProcessConnRule[port] == ruleID {
		delete(freshProcessConnRule, port)
	}
	freshProcessConnMu.Unlock()
}

const (
	pendingTrafficReportFile  = "traffic_report.pending"
	trafficReportIdentityFile = "traffic_report.identity"
)

type networkTargetDNSCacheEntry struct {
	addresses []string
	expiresAt time.Time
}

type networkTargetDNSCall struct {
	done      chan struct{}
	addresses []string
}

type localRuleState struct {
	Port        string
	RuleID      int
	TunnelID    int
	ForwardType string
	TargetIP    string
	TargetPort  int
	Protocol    string
}

type trafficCounters struct {
	In          uint64
	Out         uint64
	Connections uint64
}

const (
	trafficConnectionSourceConntrack       = "conntrack-snapshot-v1"
	trafficConnectionSourceProcessNFT      = "process-nft-v1"
	trafficConnectionSourceProcessIptables = "process-iptables-v1"
)

func validTrafficConnectionSource(source string) bool {
	switch source {
	case "", trafficConnectionSourceConntrack, trafficConnectionSourceProcessNFT, trafficConnectionSourceProcessIptables, trafficSourceGostNative, trafficSourceGuardNative:
		return true
	default:
		return false
	}
}

func normalizeTrafficConnectionSource(source string) string {
	if validTrafficConnectionSource(source) && source != "" {
		return source
	}
	return trafficConnectionSourceConntrack
}

func isPersistentProcessConnectionSource(source string) bool {
	return source == trafficConnectionSourceProcessNFT || source == trafficConnectionSourceProcessIptables
}

func shouldCollectRuleTraffic(state localRuleState) bool {
	if state.RuleID <= 0 || parseStatePort(state.Port) <= 0 {
		return false
	}
	return trafficCounterFamilyForForwardType(state.ForwardType) != trafficCounterFamilyNone
}

type trafficCounterFamily uint8

const (
	trafficCounterFamilyNone trafficCounterFamily = iota
	trafficCounterFamilyIptables
	trafficCounterFamilyNativeNFT
	trafficCounterFamilyProcess
)

func trafficCounterFamilyForForwardType(forwardType string) trafficCounterFamily {
	normalized := strings.ToLower(strings.TrimSpace(forwardType))
	if normalized == "forwardx" || strings.HasPrefix(normalized, "forwardx-") || normalized == "gost-tunnel" || strings.HasPrefix(normalized, "gost-tunnel-") {
		return trafficCounterFamilyNone
	}
	if normalized == "nftables" {
		return trafficCounterFamilyNativeNFT
	}
	if normalized == "iptables" {
		return trafficCounterFamilyIptables
	}
	return trafficCounterFamilyProcess
}

func collectableRuleTrafficStates(states []localRuleState) []localRuleState {
	filtered := make([]localRuleState, 0, len(states))
	for _, state := range states {
		if shouldCollectRuleTraffic(state) {
			filtered = append(filtered, state)
		}
	}
	return filtered
}

func collectableRuleTrafficPorts(states []localRuleState) map[string]bool {
	ports := map[string]bool{}
	for _, state := range states {
		if shouldCollectRuleTraffic(state) && state.Port != "" {
			ports[state.Port] = true
		}
	}
	return ports
}

func collectableRuleTrafficProtocols(states []localRuleState) map[string]map[string]bool {
	protocolsByPort := map[string]map[string]bool{}
	for _, state := range states {
		if !shouldCollectRuleTraffic(state) || state.Port == "" {
			continue
		}
		if protocolsByPort[state.Port] == nil {
			protocolsByPort[state.Port] = map[string]bool{}
		}
		for _, protocol := range runtimeProtocols(state.Protocol) {
			protocolsByPort[state.Port][protocol] = true
		}
	}
	return protocolsByPort
}

type trafficSnapshotRequirements struct {
	iptables   bool
	nativeNFT  bool
	processNFT bool
}

func trafficSnapshotRequirementsForStates(states []localRuleState) trafficSnapshotRequirements {
	requirements := trafficSnapshotRequirements{}
	for _, state := range states {
		if !shouldCollectRuleTraffic(state) {
			continue
		}
		switch trafficCounterFamilyForForwardType(state.ForwardType) {
		case trafficCounterFamilyIptables:
			requirements.iptables = true
		case trafficCounterFamilyNativeNFT:
			requirements.nativeNFT = true
		case trafficCounterFamilyProcess:
			requirements.processNFT = true
		}
	}
	return requirements
}

func processTrafficNeedsIptablesFallback(states []localRuleState, nftProcessMarkers map[string]bool) bool {
	for _, state := range states {
		if shouldCollectRuleTraffic(state) && trafficCounterFamilyForForwardType(state.ForwardType) == trafficCounterFamilyProcess && !hasCompleteNftProcessLayout(state, nftProcessMarkers) {
			return true
		}
	}
	return false
}

func hasCompleteNftProcessLayout(state localRuleState, markers map[string]bool) bool {
	if state.Port == "" {
		return false
	}
	for _, protocol := range runtimeProtocols(state.Protocol) {
		if !markers[state.Port+":"+protocol+":in"] || !markers[state.Port+":"+protocol+":out"] {
			return false
		}
	}
	return true
}

func hasCompleteIptablesProcessLayout(state localRuleState, markers map[string]bool) bool {
	if state.Port == "" {
		return false
	}
	for _, protocol := range runtimeProtocols(state.Protocol) {
		if !markers[state.Port+":"+protocol+":in"] || !markers[state.Port+":"+protocol+":out"] {
			return false
		}
	}
	return true
}

func hasCompleteProcessConnectionLayout(state localRuleState, markers map[string]bool) bool {
	if state.Port == "" {
		return false
	}
	for _, protocol := range runtimeProtocols(state.Protocol) {
		if !markers[state.Port+":"+protocol+":conn"] {
			return false
		}
	}
	return true
}

func processConnectionCounterSource(state localRuleState, diagnostics trafficDiagnosticsSnapshot) string {
	if trafficCounterFamilyForForwardType(state.ForwardType) != trafficCounterFamilyProcess {
		return ""
	}
	if hasCompleteNftProcessLayout(state, diagnostics.nftProcessMarkers) {
		if hasCompleteProcessConnectionLayout(state, diagnostics.nftProcessMarkers) {
			return trafficConnectionSourceProcessNFT
		}
		return ""
	}
	if (hasCompleteIptablesProcessLayout(state, diagnostics.iptablesMarkers) &&
		hasCompleteProcessConnectionLayout(state, diagnostics.iptablesMarkers)) ||
		(hasCompleteIptablesProcessLayout(state, diagnostics.ip6tablesMarkers) &&
			hasCompleteProcessConnectionLayout(state, diagnostics.ip6tablesMarkers)) {
		return trafficConnectionSourceProcessIptables
	}
	return ""
}

func processConnectionCounterAvailable(state localRuleState, diagnostics trafficDiagnosticsSnapshot) bool {
	return processConnectionCounterSource(state, diagnostics) != ""
}

func conntrackFallbackTrafficStates(states []localRuleState, diagnostics trafficDiagnosticsSnapshot) []localRuleState {
	fallback := make([]localRuleState, 0, len(states))
	for _, state := range states {
		if trafficCounterFamilyForForwardType(state.ForwardType) == trafficCounterFamilyProcess &&
			processConnectionCounterAvailable(state, diagnostics) {
			continue
		}
		fallback = append(fallback, state)
	}
	return fallback
}

func connectionCounterForTrafficState(state localRuleState, counters trafficCounters, conntrackTotal uint64, diagnostics trafficDiagnosticsSnapshot) (uint64, string) {
	if source := processConnectionCounterSource(state, diagnostics); source != "" {
		return counters.Connections, source
	}
	return conntrackTotal, trafficConnectionSourceConntrack
}

func connectionTotalForTrafficState(state localRuleState, counters trafficCounters, conntrackTotal uint64, diagnostics trafficDiagnosticsSnapshot) uint64 {
	total, _ := connectionCounterForTrafficState(state, counters, conntrackTotal, diagnostics)
	return total
}

func prepareConnectionCounterBaseline(state localRuleState, previous trafficPrevState, total uint64, source string) (uint64, string, uint64) {
	if previous.ruleID == state.RuleID && isNativeTrafficSource(previous.connSource) && previous.connSource != source {
		// A newly repaired kernel counter may overlap the last native window.
		// Its fresh marker must not replay connections already reported natively.
		return total, source, total
	}
	previousTotal := previous.conns
	freshCounterEpoch := isPersistentProcessConnectionSource(source) && freshProcessConnectionCounter(state.Port, state.RuleID)
	if freshCounterEpoch {
		// A freshly installed kernel counter always starts a new epoch. This also
		// covers same-rule rebuilds and backend switches where rule identity alone
		// cannot reveal that the old counter was reset.
		previousTotal = 0
	}
	if trafficCounterFamilyForForwardType(state.ForwardType) == trafficCounterFamilyProcess &&
		isPersistentProcessConnectionSource(previous.connSource) && source == trafficConnectionSourceConntrack {
		// A missing kernel marker is a temporary capability loss, not a new
		// counter epoch. Freeze connections while byte counting and repair continue.
		return previous.conns, previous.connSource, previous.conns
	}
	if previous.ruleID > 0 && previous.ruleID == state.RuleID && previous.connSource != "" && previous.connSource != source &&
		!freshCounterEpoch {
		if previous.connSource == trafficConnectionSourceConntrack && isPersistentProcessConnectionSource(source) {
			// The marker was added after the previous conntrack snapshot, so the
			// new persistent epoch starts at zero and does not replay that snapshot.
			previousTotal = 0
		} else {
			// Persistent backends do not share an epoch. Establish the replacement
			// baseline without replaying an older kernel counter.
			previousTotal = total
		}
	}
	return total, source, previousTotal
}

func shouldCountFreshInitialConnections(initial bool, state localRuleState, source string) bool {
	return initial && isPersistentProcessConnectionSource(source) && freshProcessConnectionCounter(state.Port, state.RuleID)
}

func countersForRuleTrafficState(
	state localRuleState,
	iptablesCounters map[string]trafficCounters,
	nftCounters map[int]trafficCounters,
	nftProcessCounters map[string]trafficCounters,
	nftProcessMarkers map[string]bool,
) trafficCounters {
	switch trafficCounterFamilyForForwardType(state.ForwardType) {
	case trafficCounterFamilyIptables:
		return iptablesCounters[state.Port]
	case trafficCounterFamilyNativeNFT:
		return nftCounters[state.RuleID]
	case trafficCounterFamilyProcess:
		if hasCompleteNftProcessLayout(state, nftProcessMarkers) {
			return nftProcessCounters[state.Port]
		}
		return iptablesCounters[state.Port]
	default:
		return trafficCounters{}
	}
}

func countingLayoutPresentForTrafficState(state localRuleState, diagnostics trafficDiagnosticsSnapshot) bool {
	switch trafficCounterFamilyForForwardType(state.ForwardType) {
	case trafficCounterFamilyIptables:
		target := strings.Trim(strings.TrimSpace(state.TargetIP), "[]")
		if net.ParseIP(target) == nil || state.TargetPort <= 0 {
			return true
		}
		if strings.Contains(target, ":") {
			return diagnostics.ip6tablesMarkers[state.Port]
		}
		return diagnostics.iptablesMarkers[state.Port]
	case trafficCounterFamilyProcess:
		return hasCompleteNftProcessLayout(state, diagnostics.nftProcessMarkers) ||
			hasCompleteIptablesProcessLayout(state, diagnostics.iptablesMarkers) ||
			hasCompleteIptablesProcessLayout(state, diagnostics.ip6tablesMarkers)
	default:
		return true
	}
}

func repairMissingCountingLayouts(states []localRuleState, diagnostics trafficDiagnosticsSnapshot) map[string]bool {
	missing := map[string]bool{}
	for _, state := range states {
		if state.Port == "" {
			continue
		}
		layoutPresent := countingLayoutPresentForTrafficState(state, diagnostics)
		connectionLayoutMissing := trafficCounterFamilyForForwardType(state.ForwardType) == trafficCounterFamilyProcess &&
			layoutPresent && !processConnectionCounterAvailable(state, diagnostics)
		if layoutPresent && !connectionLayoutMissing {
			continue
		}
		if !layoutPresent {
			// Do not advance the byte baseline from an incomplete backend. The
			// repair worker may run after this snapshot; using a fallback zero here
			// would replay existing counters once the layout becomes complete.
			missing[state.Port] = true
		}
		port, err := strconv.Atoi(state.Port)
		if err != nil || port <= 0 {
			continue
		}
		if !invalidateCountingChainState(state.Port) {
			continue
		}
		if connectionLayoutMissing {
			// The repair adds a new zero-based connection counter while retaining
			// byte counters. Remember that epoch change so an old persistent
			// connection baseline cannot suppress the first repaired window.
			markFreshProcessConnectionCounter(port, state.RuleID)
		}
		ensureCountingChainsIfNeeded(runningRule{
			RuleID:      state.RuleID,
			SourcePort:  port,
			TargetIP:    state.TargetIP,
			TargetPort:  state.TargetPort,
			Protocol:    state.Protocol,
			ForwardType: state.ForwardType,
		})
	}
	return missing
}

type trafficDiagnosticsSnapshot struct {
	iptablesMarkers   map[string]bool
	ip6tablesMarkers  map[string]bool
	nftMarkers        map[int]bool
	nftProcessMarkers map[string]bool
}

type trafficPrevState struct {
	ruleID     int
	in         uint64
	out        uint64
	conns      uint64
	connSource string
	byteSource string
	byteEpoch  string
}

type trafficBaselineUpdate struct {
	port  string
	state trafficPrevState
}

type persistedTrafficBaseline struct {
	Port       string `json:"port"`
	RuleID     int    `json:"ruleId"`
	In         uint64 `json:"in"`
	Out        uint64 `json:"out"`
	Conns      uint64 `json:"conns"`
	ConnSource string `json:"connSource,omitempty"`
	ByteSource string `json:"byteSource,omitempty"`
	ByteEpoch  string `json:"byteEpoch,omitempty"`
}

type pendingTrafficReport struct {
	Payload        map[string]any             `json:"payload"`
	Baselines      []persistedTrafficBaseline `json:"baselines,omitempty"`
	Identity       string                     `json:"identity"`
	HasRuleTraffic bool                       `json:"hasRuleTraffic"`
	HasHostTraffic bool                       `json:"hasHostTraffic"`
	StatCount      int                        `json:"statCount"`
}

type tcpingTask struct {
	Kind            string
	RuleID          int
	TunnelID        int
	GroupID         int
	MemberID        int
	ProbeType       string
	ServiceID       int
	Method          string
	TargetIP        string
	TargetPort      int
	TargetURL       string
	TimeoutSeconds  int
	ExpectedStatus  int
	HopIndex        int
	HopCount        int
	FailoverSeconds int
	RecoverSeconds  int
	SeriesKey       string
	SeriesLabel     string
	WireGuardPeerID string
	ReverseFXP      bool
	ReverseGost     *reverseGostProbe
	SourcePort      int
	ProbeKey        string
	TopologyKey     string
	GroupHealth     *forwardGroupHealthSpec
	// shared lets tasks of one collection round reuse a measurement of the
	// same target. It is set by runTCPingTasks and nil everywhere else.
	shared *probeRoundCache
}

// probeRoundCache measures each distinct target once per collection round.
// Several rules, tunnel hops or group members often point at the same
// address:port; probing it separately for each of them opens a burst of
// short-lived connections that the target sees as dozens of connects and
// closes within the same second, without making the result any more accurate.
type probeRoundCache struct {
	mu      sync.Mutex
	entries map[string]*probeRoundEntry
}

type probeRoundEntry struct {
	once        sync.Once
	measurement probeMeasurement
}

func newProbeRoundCache() *probeRoundCache {
	return &probeRoundCache{entries: map[string]*probeRoundEntry{}}
}

// measure runs probe at most once per key. Concurrent callers of the same key
// wait for the first measurement instead of starting their own. A nil cache
// simply runs the probe.
func (c *probeRoundCache) measure(key string, probe func() probeMeasurement) probeMeasurement {
	if c == nil || key == "" {
		return probe()
	}
	c.mu.Lock()
	entry := c.entries[key]
	if entry == nil {
		entry = &probeRoundEntry{}
		c.entries[key] = entry
	}
	c.mu.Unlock()
	entry.once.Do(func() { entry.measurement = probe() })
	return entry.measurement
}

func probeRoundKey(method, host string, port int) string {
	target := strings.ToLower(strings.TrimSpace(host))
	if target == "" {
		return ""
	}
	return method + "|" + target + "|" + strconv.Itoa(port)
}

type tcpingTaskResult struct {
	Kind    string
	Payload map[string]any
}

// probeMeasurement keeps packet-level information that used to be collapsed
// into a single boolean timeout.  Ping probes send several ICMP packets, so a
// successful sample may still contain packet loss.
type probeMeasurement struct {
	LatencyMs      int
	Reachable      bool
	Detail         string
	ProbeCount     int
	ProbeSuccesses int
}

func compactTrafficStat(stat map[string]any) []any {
	return []any{
		stat["ruleId"],
		stat["bytesIn"],
		stat["bytesOut"],
		stat["connections"],
	}
}

func hostTrafficSnapshot() map[string]any {
	if platformNetworkBytes != nil {
		in, out := platformNetworkBytes()
		return map[string]any{"bytesIn": in, "bytesOut": out}
	}
	return map[string]any{
		"bytesIn":  netBytes(0),
		"bytesOut": netBytes(1),
	}
}

func newTrafficReportID() string {
	nonce := make([]byte, 16)
	if _, err := rand.Read(nonce); err == nil {
		return "agent-" + hex.EncodeToString(nonce)
	}
	// Keep collection available on systems whose entropy source is temporarily
	// unavailable. The process-local sequence prevents same-tick collisions.
	return fmt.Sprintf("agent-%x-%x", time.Now().UnixNano(), trafficReportSequence.Add(1))
}

func trafficReportProducerID(identity string) string {
	return "agent-" + strings.TrimSpace(identity)
}

func pendingTrafficReportPath() string {
	return trafficStateDir + "/" + pendingTrafficReportFile
}

func trafficReportIdentity(cfg Config) string {
	return trafficReportIdentityForPanel(cfg, currentPanelURL(cfg))
}

func trafficReportIdentityForPanel(cfg Config, panelURL string) string {
	panelURL = strings.TrimRight(strings.TrimSpace(panelURL), "/")
	// Authentication and encryption use the exact configured token bytes.
	// Identity ownership must use the same semantics.
	hash := sha256.Sum256([]byte(panelURL + "\x00" + cfg.Token))
	return hex.EncodeToString(hash[:])
}

func writeTrafficStateFile(path string, data []byte, mode os.FileMode) error {
	if err := ensureTrafficStateDirectoryDurable(trafficStateDir); err != nil {
		return err
	}
	if err := os.MkdirAll(trafficStateDir, 0755); err != nil {
		return err
	}
	file, err := os.CreateTemp(trafficStateDir, ".traffic-state-*")
	if err != nil {
		return err
	}
	tmp := file.Name()
	cleanup := func() {
		_ = file.Close()
		_ = os.Remove(tmp)
	}
	if err := file.Chmod(mode); err != nil {
		cleanup()
		return err
	}
	if _, err := file.Write(data); err != nil {
		cleanup()
		return err
	}
	if err := file.Sync(); err != nil {
		cleanup()
		return err
	}
	if err := file.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := replaceTrafficStateFile(tmp, path, trafficStateDir); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func ensureTrafficReportIdentity(identity string) error {
	if strings.TrimSpace(identity) == "" {
		return fmt.Errorf("traffic report identity is empty")
	}
	if err := ensureTrafficStateDirectoryDurable(trafficStateDir); err != nil {
		return err
	}
	path := trafficStateDir + "/" + trafficReportIdentityFile
	raw, err := os.ReadFile(path)
	if err == nil && strings.TrimSpace(string(raw)) == identity {
		return nil
	}
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	// An absent identity is legacy state with unknown ownership. Clearing its
	// baselines is conservative, but prevents a simultaneous Panel/token change
	// during upgrade from attributing old traffic to the new identity.
	if err == nil || os.IsNotExist(err) {
		if clearErr := clearTrafficBaselinesForIdentityChange(); clearErr != nil {
			return clearErr
		}
	}
	return writeTrafficStateFile(path, []byte(identity+"\n"), 0600)
}

func trafficReportString(payload map[string]any, field string) (string, bool) {
	value, ok := payload[field].(string)
	if !ok || value == "" || value != strings.TrimSpace(value) {
		return "", false
	}
	return value, true
}

func trafficReportSlice(value any) ([]any, bool) {
	switch typed := value.(type) {
	case []any:
		return typed, true
	case [][]any:
		result := make([]any, len(typed))
		for index := range typed {
			result[index] = typed[index]
		}
		return result, true
	case []map[string]any:
		result := make([]any, len(typed))
		for index := range typed {
			result[index] = typed[index]
		}
		return result, true
	default:
		return nil, false
	}
}

func trafficReportInteger(value any) (int, bool) {
	var number int64
	switch typed := value.(type) {
	case int:
		return typed, typed > 0
	case int32:
		number = int64(typed)
	case int64:
		number = typed
	case uint:
		if uint64(typed) > uint64(^uint(0)>>1) {
			return 0, false
		}
		return int(typed), typed > 0
	case uint32:
		number = int64(typed)
	case uint64:
		if typed > uint64(^uint(0)>>1) {
			return 0, false
		}
		return int(typed), typed > 0
	case float64:
		if typed <= 0 || typed != math.Trunc(typed) {
			return 0, false
		}
		parsed, err := strconv.ParseInt(strconv.FormatFloat(typed, 'f', -1, 64), 10, strconv.IntSize)
		return int(parsed), err == nil
	case json.Number:
		parsed, err := strconv.ParseInt(typed.String(), 10, 64)
		if err != nil {
			return 0, false
		}
		number = parsed
	default:
		return 0, false
	}
	if number <= 0 || (strconv.IntSize == 32 && number > math.MaxInt32) {
		return 0, false
	}
	return int(number), true
}

func trafficReportUint(value any) (uint64, bool) {
	switch typed := value.(type) {
	case uint64:
		return typed, true
	case uint:
		return uint64(typed), true
	case uint32:
		return uint64(typed), true
	case int:
		return uint64(typed), typed >= 0
	case int32:
		return uint64(typed), typed >= 0
	case int64:
		return uint64(typed), typed >= 0
	case float64:
		if typed < 0 || typed != math.Trunc(typed) {
			return 0, false
		}
		parsed, err := strconv.ParseUint(strconv.FormatFloat(typed, 'f', -1, 64), 10, 64)
		return parsed, err == nil
	case json.Number:
		parsed, err := strconv.ParseUint(typed.String(), 10, 64)
		return parsed, err == nil
	default:
		return 0, false
	}
}

func validateTrafficReportNumbers(values ...any) bool {
	for _, value := range values {
		if _, ok := trafficReportUint(value); !ok {
			return false
		}
	}
	return true
}

func pendingTrafficPayloadSummary(payload map[string]any) ([]int, bool, error) {
	objectStats, hasObjectStats := payload["stats"]
	compactStats, hasCompactStats := payload["s"]
	if hasObjectStats == hasCompactStats {
		return nil, false, fmt.Errorf("traffic report must contain exactly one stats representation")
	}

	ruleIDs := []int{}
	if hasObjectStats {
		rows, ok := trafficReportSlice(objectStats)
		if !ok {
			return nil, false, fmt.Errorf("traffic report stats is not an array")
		}
		for _, rawRow := range rows {
			row, ok := rawRow.(map[string]any)
			if !ok {
				return nil, false, fmt.Errorf("traffic report stats contains an invalid row")
			}
			ruleID, ok := trafficReportInteger(row["ruleId"])
			if !ok || !validateTrafficReportNumbers(row["bytesIn"], row["bytesOut"], row["connections"]) {
				return nil, false, fmt.Errorf("traffic report stats contains invalid counters")
			}
			ruleIDs = append(ruleIDs, ruleID)
		}
		if _, exists := payload["h"]; exists {
			return nil, false, fmt.Errorf("traffic report mixes compact and object host traffic")
		}
		host, hasHost := payload["hostTraffic"]
		if hasHost {
			values, ok := host.(map[string]any)
			if !ok || !validateTrafficReportNumbers(values["bytesIn"], values["bytesOut"]) {
				return nil, false, fmt.Errorf("traffic report host traffic is invalid")
			}
		}
		return ruleIDs, hasHost, nil
	}

	rows, ok := trafficReportSlice(compactStats)
	if !ok {
		return nil, false, fmt.Errorf("traffic report compact stats is not an array")
	}
	for _, rawRow := range rows {
		row, ok := trafficReportSlice(rawRow)
		if !ok || len(row) != 4 {
			return nil, false, fmt.Errorf("traffic report compact stats contains an invalid row")
		}
		ruleID, ok := trafficReportInteger(row[0])
		if !ok || !validateTrafficReportNumbers(row[1], row[2], row[3]) {
			return nil, false, fmt.Errorf("traffic report compact stats contains invalid counters")
		}
		ruleIDs = append(ruleIDs, ruleID)
	}
	if _, exists := payload["hostTraffic"]; exists {
		return nil, false, fmt.Errorf("traffic report mixes object and compact host traffic")
	}
	host, hasHost := payload["h"]
	if hasHost {
		values, ok := trafficReportSlice(host)
		if !ok || len(values) != 2 || !validateTrafficReportNumbers(values...) {
			return nil, false, fmt.Errorf("traffic report compact host traffic is invalid")
		}
	}
	return ruleIDs, hasHost, nil
}

func validatePendingTrafficReport(report pendingTrafficReport) error {
	identity := report.Identity
	decodedIdentity, err := hex.DecodeString(identity)
	if err != nil || len(decodedIdentity) != sha256.Size || identity != strings.ToLower(identity) {
		return fmt.Errorf("traffic report identity is invalid")
	}
	reportID, ok := trafficReportString(report.Payload, "reportId")
	if !ok || len(reportID) > 128 {
		return fmt.Errorf("traffic report id is invalid")
	}
	producerID, ok := trafficReportString(report.Payload, "reportProducerId")
	if !ok || len(producerID) > 128 || producerID != trafficReportProducerID(identity) {
		return fmt.Errorf("traffic report producer id is invalid")
	}
	ruleIDs, hasHostTraffic, err := pendingTrafficPayloadSummary(report.Payload)
	if err != nil {
		return err
	}
	if report.StatCount != len(ruleIDs) || report.StatCount != len(report.Baselines) {
		return fmt.Errorf("traffic report stats and baselines do not match")
	}
	if report.HasRuleTraffic != (report.StatCount > 0) || report.HasHostTraffic != hasHostTraffic {
		return fmt.Errorf("traffic report content flags do not match payload")
	}
	if report.StatCount == 0 && !report.HasHostTraffic {
		return fmt.Errorf("traffic report has no traffic payload")
	}
	ruleCounts := make(map[int]int, len(ruleIDs))
	for _, ruleID := range ruleIDs {
		ruleCounts[ruleID]++
	}
	ports := make(map[string]struct{}, len(report.Baselines))
	for _, baseline := range report.Baselines {
		portText := strings.TrimSpace(baseline.Port)
		port, err := strconv.Atoi(portText)
		if err != nil || port <= 0 || port > 65535 || strconv.Itoa(port) != portText {
			return fmt.Errorf("traffic report baseline port is invalid")
		}
		if _, duplicate := ports[portText]; duplicate {
			return fmt.Errorf("traffic report contains duplicate baseline port %s", portText)
		}
		ports[portText] = struct{}{}
		if !validTrafficConnectionSource(baseline.ConnSource) {
			return fmt.Errorf("traffic report baseline connection source is invalid")
		}
		if !validTrafficByteIdentity(baseline.ByteSource, baseline.ByteEpoch) {
			return fmt.Errorf("traffic report baseline byte source is invalid")
		}
		if baseline.RuleID <= 0 || ruleCounts[baseline.RuleID] <= 0 {
			return fmt.Errorf("traffic report baseline rule does not match payload")
		}
		ruleCounts[baseline.RuleID]--
	}
	for _, remaining := range ruleCounts {
		if remaining != 0 {
			return fmt.Errorf("traffic report baseline rules do not match payload")
		}
	}
	return nil
}

func persistedTrafficBaselines(updates []trafficBaselineUpdate) []persistedTrafficBaseline {
	baselines := make([]persistedTrafficBaseline, 0, len(updates))
	for _, update := range updates {
		baselines = append(baselines, persistedTrafficBaseline{
			Port: update.port, RuleID: update.state.ruleID,
			In: update.state.in, Out: update.state.out, Conns: update.state.conns,
			ConnSource: update.state.connSource,
			ByteSource: update.state.byteSource, ByteEpoch: update.state.byteEpoch,
		})
	}
	return baselines
}

func pendingTrafficBaselineUpdates(baselines []persistedTrafficBaseline) []trafficBaselineUpdate {
	updates := make([]trafficBaselineUpdate, 0, len(baselines))
	for _, baseline := range baselines {
		if strings.TrimSpace(baseline.Port) == "" || baseline.RuleID <= 0 {
			continue
		}
		updates = append(updates, trafficBaselineUpdate{
			port: baseline.Port,
			state: trafficPrevState{
				ruleID: baseline.RuleID, in: baseline.In, out: baseline.Out, conns: baseline.Conns,
				connSource: normalizeTrafficConnectionSource(baseline.ConnSource),
				byteSource: baseline.ByteSource, byteEpoch: baseline.ByteEpoch,
			},
		})
	}
	return updates
}

func savePendingTrafficReport(report pendingTrafficReport) error {
	if err := validatePendingTrafficReport(report); err != nil {
		return fmt.Errorf("validate pending traffic report: %w", err)
	}
	raw, err := json.Marshal(report)
	if err != nil {
		return err
	}
	return writeTrafficStateFile(pendingTrafficReportPath(), raw, 0600)
}

func clearTrafficBaselinesForIdentityChange() error {
	if err := ensureTrafficStateDirectoryDurable(trafficStateDir); err != nil {
		return err
	}
	files, err := os.ReadDir(trafficStateDir)
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	for _, file := range files {
		name := file.Name()
		if strings.HasPrefix(name, "traffic_") && strings.HasSuffix(name, ".prev") {
			if err := removeTrafficStateFile(trafficStateDir+"/"+name, trafficStateDir); err != nil {
				return err
			}
		}
	}
	if err := removeTrafficStateFile(pendingTrafficReportPath(), trafficStateDir); err != nil {
		return err
	}
	trafficPrevMu.Lock()
	trafficPrevCache = map[string]trafficPrevState{}
	trafficPrevMu.Unlock()
	conntrackFlowMu.Lock()
	conntrackFlowsByPort = map[string]map[string]struct{}{}
	conntrackTotalsByPort = map[string]uint64{}
	conntrackFlowMu.Unlock()
	freshProcessConnMu.Lock()
	freshProcessConnRule = map[string]int{}
	freshProcessConnMu.Unlock()
	lastRuleTrafficReportAt = time.Time{}
	lastHostTrafficReportAt = time.Time{}
	return nil
}

func loadPendingTrafficReport(expectedIdentity string) (pendingTrafficReport, bool, error) {
	if err := ensureTrafficStateDirectoryDurable(trafficStateDir); err != nil {
		return pendingTrafficReport{}, false, err
	}
	raw, err := os.ReadFile(pendingTrafficReportPath())
	if err != nil {
		if os.IsNotExist(err) {
			return pendingTrafficReport{}, false, nil
		}
		return pendingTrafficReport{}, false, err
	}
	var report pendingTrafficReport
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	if err := decoder.Decode(&report); err != nil {
		return pendingTrafficReport{}, false, fmt.Errorf("decode pending traffic report: %w", err)
	}
	var trailing any
	if err := decoder.Decode(&trailing); err != io.EOF {
		if err == nil {
			return pendingTrafficReport{}, false, fmt.Errorf("decode pending traffic report: multiple JSON values")
		}
		return pendingTrafficReport{}, false, fmt.Errorf("decode pending traffic report trailing data: %w", err)
	}
	if err := validatePendingTrafficReport(report); err != nil {
		return pendingTrafficReport{}, false, fmt.Errorf("validate pending traffic report: %w", err)
	}
	if expectedIdentity != "" && report.Identity != expectedIdentity {
		if err := clearTrafficBaselinesForIdentityChange(); err != nil {
			return pendingTrafficReport{}, false, err
		}
		return pendingTrafficReport{}, false, nil
	}
	return report, true, nil
}

func completePendingTrafficReport(report pendingTrafficReport) error {
	if err := ensureTrafficStateDirectoryDurable(trafficStateDir); err != nil {
		return err
	}
	if err := validatePendingTrafficReport(report); err != nil {
		return fmt.Errorf("validate pending traffic report: %w", err)
	}
	updates := pendingTrafficBaselineUpdates(report.Baselines)
	currentUpdates := updates[:0]
	for _, update := range updates {
		// Native Windows listeners have no Linux port_*.rule files. A unique
		// listener epoch keeps a delayed ACK separate from a new port owner.
		if platformLocalStates != nil && update.state.byteSource == trafficSourceGuardNative {
			currentUpdates = append(currentUpdates, update)
			continue
		}
		rawRuleID, err := os.ReadFile(trafficStateDir + "/port_" + update.port + ".rule")
		if err != nil {
			if os.IsNotExist(err) {
				continue
			}
			return fmt.Errorf("read current traffic rule port %s: %w", update.port, err)
		}
		currentRuleID, err := strconv.Atoi(strings.TrimSpace(string(rawRuleID)))
		if err != nil || currentRuleID <= 0 {
			return fmt.Errorf("read current traffic rule port %s: invalid rule id", update.port)
		}
		if currentRuleID == update.state.ruleID {
			currentUpdates = append(currentUpdates, update)
		}
	}
	if err := commitTrafficBaselines(true, currentUpdates); err != nil {
		return err
	}
	if err := removeTrafficStateFile(pendingTrafficReportPath(), trafficStateDir); err != nil {
		return err
	}
	if report.HasRuleTraffic {
		lastRuleTrafficReportAt = time.Now()
	}
	if report.HasHostTraffic {
		lastHostTrafficReportAt = time.Now()
	}
	return nil
}

func shouldReportRuleTraffic(statCount int, now time.Time) bool {
	return statCount > 0 && (lastRuleTrafficReportAt.IsZero() || now.Sub(lastRuleTrafficReportAt) >= currentActiveTrafficReportInterval())
}

func currentActiveTrafficReportInterval() time.Duration {
	return agentPeriodicInterval(configuredActiveTrafficReportInterval(), "traffic")
}

func configuredActiveTrafficReportInterval() time.Duration {
	interval := time.Duration(activeTrafficReportNanos.Load())
	if interval < activeTrafficReportEvery || interval > steadyTrafficReportEvery {
		return activeTrafficReportEvery
	}
	return interval
}

// The panel may relax ordinary traffic accounting to a larger batch window.
// Zero is intentionally ignored so an older panel keeps the conservative
// ten-second default.
func setActiveTrafficReportIntervalSeconds(seconds int) {
	if seconds <= 0 {
		return
	}
	interval := time.Duration(seconds) * time.Second
	if interval < activeTrafficReportEvery {
		interval = activeTrafficReportEvery
	}
	if interval > steadyTrafficReportEvery {
		interval = steadyTrafficReportEvery
	}
	previous := configuredActiveTrafficReportInterval()
	activeTrafficReportNanos.Store(int64(interval))
	if interval < previous {
		trafficCollectMu.Lock()
		if nextTrafficCollectInterval > interval {
			nextTrafficCollectInterval = interval
		}
		trafficCollectMu.Unlock()
		wakeAgentMetricsScheduler()
	}
}

func shouldIncludeHostTraffic(reportingRuleTraffic bool, now time.Time) bool {
	return reportingRuleTraffic || lastHostTrafficReportAt.IsZero() || now.Sub(lastHostTrafficReportAt) >= idleHostTrafficReportEvery
}

func scheduleTrafficCollection(cfg Config) bool {
	now := time.Now()
	trafficCollectMu.Lock()
	if trafficCollectRunning || (!lastTrafficCollectAt.IsZero() && now.Sub(lastTrafficCollectAt) < nextTrafficCollectInterval) {
		trafficCollectMu.Unlock()
		return false
	}
	if atomic.LoadInt64(&actionPendingCount) > 0 {
		trafficCollectMu.Unlock()
		return false
	}
	trafficCollectRunning = true
	lastTrafficCollectAt = now
	trafficCollectMu.Unlock()
	go func() {
		next := collectTraffic(cfg)
		trafficCollectMu.Lock()
		nextTrafficCollectInterval = next
		lastTrafficCollectAt = time.Now()
		trafficCollectRunning = false
		trafficCollectMu.Unlock()
	}()
	return true
}

func prioritizeTrafficCollectionForRules(ruleCount int) {
	if ruleCount <= 0 {
		return
	}
	trafficCollectMu.Lock()
	if nextTrafficCollectInterval >= idleHostTrafficReportEvery {
		lastTrafficCollectAt = time.Time{}
		nextTrafficCollectInterval = trafficCollectInterval
	}
	trafficCollectMu.Unlock()
}

var platformTrafficSnapshot func() ([]localRuleState, map[string]nativeTrafficSample)

func collectTraffic(cfg Config) time.Duration {
	started := time.Now()
	var discoveredStates []localRuleState
	var platformSamples map[string]nativeTrafficSample
	if platformTrafficSnapshot != nil {
		discoveredStates, platformSamples = platformTrafficSnapshot()
	} else {
		discoveredStates = readLocalRuleStates()
	}
	states := collectableRuleTrafficStates(discoveredStates)
	nextInterval := trafficCollectionIntervalForRuleCount(len(states))
	defer func() {
		elapsed := time.Since(started)
		if elapsed >= nextInterval/2 {
			if shouldLogAgentReport("traffic-collect-slow", 5*time.Minute) {
				logf("traffic collect slow rules=%d discovered=%d duration=%s nextInterval=%s", len(states), len(discoveredStates), elapsed.Truncate(time.Millisecond), trafficCollectBackoffInterval(nextInterval, elapsed))
			}
		}
	}()
	stats := []map[string]any{}
	pendingBaselines := make([]trafficBaselineUpdate, 0, len(states))
	watched := len(states)
	reportPanelURL := currentPanelURL(cfg)
	reportIdentity := trafficReportIdentityForPanel(cfg, reportPanelURL)
	if err := ensureTrafficReportIdentity(reportIdentity); err != nil {
		if shouldLogAgentReport("traffic-report-identity-failed", agentReportLogInterval) {
			logf("traffic report identity state failed: %v", err)
		}
		return trafficCollectBackoffInterval(nextInterval, time.Since(started))
	}
	pending, hasPending, err := loadPendingTrafficReport(reportIdentity)
	if err != nil {
		if shouldLogAgentReport("traffic-report-pending-load-failed", agentReportLogInterval) {
			logf("traffic report pending state load failed: %v", err)
		}
		return trafficCollectBackoffInterval(nextInterval, time.Since(started))
	}
	if hasPending {
		response := map[string]any{}
		if err := postToPanelURL(cfg, reportPanelURL, "/api/agent/traffic", pending.Payload, &response); err != nil {
			if isTransientAgentCommError(err) {
				logAgentCommError("traffic-report-retry", err)
			} else if shouldLogAgentReport("traffic-report-retry-failed", agentReportLogInterval) {
				logf("traffic report retry failed stats=%d: %v", pending.StatCount, err)
			}
		} else {
			updateSourceAnalyticsPolicy(response)
			if seconds, ok := response["trafficReportInterval"].(float64); ok {
				setActiveTrafficReportIntervalSeconds(int(seconds))
			}
			if err := completePendingTrafficReport(pending); err != nil {
				if shouldLogAgentReport("traffic-report-complete-failed", agentReportLogInterval) {
					logf("traffic report baseline commit failed stats=%d: %v", pending.StatCount, err)
				}
			} else if shouldLogAgentReport("traffic-report-ok", 5*time.Minute) {
				logf("traffic report retry ok stats=%d hostTraffic=%v", pending.StatCount, pending.HasHostTraffic)
			}
		}
		nextInterval = trafficCollectionIntervalForRuleCount(len(states))
		return trafficCollectBackoffInterval(nextInterval, time.Since(started))
	}
	if len(states) > 0 {
		kernelUnavailable := kernelTrafficUnavailable()
		requirements := trafficSnapshotRequirementsForStates(states)
		iptablesCounters := map[string]trafficCounters{}
		nftCounters := map[int]trafficCounters{}
		nftProcessCounters := map[string]trafficCounters{}
		diagnostics := trafficDiagnosticsSnapshot{
			iptablesMarkers:   map[string]bool{},
			ip6tablesMarkers:  map[string]bool{},
			nftMarkers:        map[int]bool{},
			nftProcessMarkers: map[string]bool{},
		}
		if requirements.nativeNFT && !kernelUnavailable {
			nftCounters, diagnostics.nftMarkers = nftablesCounterSnapshotWithDiagnostics()
		}
		if requirements.processNFT && !kernelUnavailable {
			nftProcessCounters, diagnostics.nftProcessMarkers = nftProcessCounterSnapshotWithDiagnostics()
		}
		if !kernelUnavailable && (requirements.iptables || processTrafficNeedsIptablesFallback(states, diagnostics.nftProcessMarkers)) {
			var iptablesDiagnostics trafficDiagnosticsSnapshot
			iptablesCounters, iptablesDiagnostics = iptablesCounterSnapshotWithDiagnostics()
			diagnostics.iptablesMarkers = iptablesDiagnostics.iptablesMarkers
			diagnostics.ip6tablesMarkers = iptablesDiagnostics.ip6tablesMarkers
		}
		fallbackStates := make([]localRuleState, 0, len(states))
		for _, state := range states {
			if kernelUnavailable || !countingLayoutPresentForTrafficState(state, diagnostics) {
				fallbackStates = append(fallbackStates, state)
			}
		}
		// Shared GOST exits cannot provide per-rule counters. Prefer the entry
		// listener's payload statistics even when kernel packet counters exist;
		// otherwise TCP/IP overhead and local tunnel traffic change the billable
		// amount depending on the host's nftables/iptables environment.
		nativeSamples := platformSamples
		if nativeSamples == nil {
			nativeSamples = gostNativeTrafficSnapshot(states)
			if nativeSamples == nil {
				nativeSamples = map[string]nativeTrafficSample{}
			}
			for port, sample := range guardNativeTrafficSnapshot(fallbackStates) {
				nativeSamples[port] = sample
			}
		}
		kernelStates := make([]localRuleState, 0, len(states))
		for _, state := range states {
			if _, native := nativeSamples[state.Port]; !native {
				kernelStates = append(kernelStates, state)
			}
		}
		connCounts, connTotals := map[string]uint64{}, map[string]uint64{}
		if !kernelUnavailable {
			connCounts, connTotals = conntrackConnectionsSnapshot(conntrackFallbackTrafficStates(kernelStates, diagnostics))
		}
		// Capture the fallback snapshot before queuing a missing connection rule.
		// The new persistent counter starts after this point, so the migration
		// cannot report the same connection from both sources.
		missingCountingLayouts := repairMissingCountingLayouts(kernelStates, diagnostics)
		if len(fallbackStates) > 0 && shouldLogAgentReport("traffic-counter-compatibility", 5*time.Minute) {
			unavailable := 0
			for _, state := range fallbackStates {
				if _, native := nativeSamples[state.Port]; !native {
					unavailable++
				}
			}
			logf("traffic compatibility nativeRules=%d unavailable=%d; native=listener-payload-bytes; unavailable rules require NET_ADMIN/kernel tools or a native-statistics engine (GOST/ForwardX)", len(nativeSamples), unavailable)
		}
		for _, state := range states {
			nativeSample, native := nativeSamples[state.Port]
			if missingCountingLayouts[state.Port] || (kernelUnavailable && !native) {
				continue
			}
			counters := countersForRuleTrafficState(state, iptablesCounters, nftCounters, nftProcessCounters, diagnostics.nftProcessMarkers)
			byteSource, byteEpoch := kernelTrafficByteSource(state, diagnostics), ""
			if native {
				counters, byteSource, byteEpoch = nativeSample.counters, nativeSample.source, nativeSample.epoch
			}
			curConns := connCounts[state.Port]
			previous := readPrevState(state.Port)
			prevConns := previous.conns
			initialBaseline := previous.ruleID <= 0 || previous.ruleID != state.RuleID
			din, dout, newByteBaseline := trafficByteDeltas(previous, state.RuleID, counters, byteSource, byteEpoch)
			connectionTotal, connectionSource := connectionCounterForTrafficState(state, counters, connTotals[state.Port], diagnostics)
			if native {
				connectionTotal, connectionSource = counters.Connections, nativeSample.source
				if newByteBaseline || previous.connSource != connectionSource || connectionTotal < prevConns {
					prevConns = connectionTotal
				}
			} else {
				connectionTotal, connectionSource, prevConns = prepareConnectionCounterBaseline(
					state, previous, connectionTotal, connectionSource,
				)
			}
			dconns := delta(connectionTotal, prevConns)
			countFreshInitialConnections := shouldCountFreshInitialConnections(initialBaseline, state, connectionSource)
			if initialBaseline && !countFreshInitialConnections {
				dconns = 0
			}
			// The Windows listener is owned by this process and starts each new
			// epoch at zero. Include traffic sent before its very first sample.
			if platformLocalStates != nil && native && newByteBaseline && byteSource == trafficSourceGuardNative {
				din, dout, dconns = counters.In, counters.Out, counters.Connections
			}
			nextBaseline := trafficPrevState{
				ruleID: state.RuleID, in: counters.In, out: counters.Out,
				conns: connectionTotal, connSource: connectionSource,
				byteSource: byteSource, byteEpoch: byteEpoch,
			}
			if din > 0 || dout > 0 || dconns > 0 {
				stats = append(stats, map[string]any{"ruleId": state.RuleID, "bytesIn": din, "bytesOut": dout, "connections": dconns})
				pendingBaselines = append(pendingBaselines, trafficBaselineUpdate{port: state.Port, state: nextBaseline})
			} else {
				if err := writePrevState(state.Port, nextBaseline); err != nil && shouldLogAgentReport("traffic-baseline-write-failed", agentReportLogInterval) {
					logf("traffic baseline write failed port=%s rule=%d: %v", state.Port, state.RuleID, err)
				}
			}
			if !native {
				logTrafficCounterDiagnostic(state, counters, din, dout, curConns, nftCounters, diagnostics)
			}
		}
	}
	now := time.Now()
	reportRuleTraffic := shouldReportRuleTraffic(len(stats), now)
	var hostTraffic map[string]any
	if shouldIncludeHostTraffic(reportRuleTraffic, now) {
		hostTraffic = hostTrafficSnapshot()
	}
	var reportBytesIn uint64
	var reportBytesOut uint64
	for _, stat := range stats {
		if value, ok := trafficReportUint(stat["bytesIn"]); ok {
			reportBytesIn += value
		}
		if value, ok := trafficReportUint(stat["bytesOut"]); ok {
			reportBytesOut += value
		}
	}
	payload := map[string]any{"stats": stats}
	if hostTraffic != nil {
		payload["hostTraffic"] = hostTraffic
	}
	if compactAgentReports.Load() {
		compactStats := make([][]any, 0, len(stats))
		for _, stat := range stats {
			compactStats = append(compactStats, compactTrafficStat(stat))
		}
		payload = map[string]any{"s": compactStats}
		if hostTraffic != nil {
			payload["h"] = []any{hostTraffic["bytesIn"], hostTraffic["bytesOut"]}
		}
	}
	if reportRuleTraffic || hostTraffic != nil {
		sourceRows, sourceStatus := collectSourceAnalytics(discoveredStates)
		if sourceAnalyticsEnabled.Load() {
			payload["sourceSamples"] = sourceRows
			payload["sourceStatus"] = sourceStatus
			payload["sourceSampledAt"] = time.Now().Unix()
		}
		payload["reportId"] = newTrafficReportID()
		payload["reportProducerId"] = trafficReportProducerID(reportIdentity)
		pending := pendingTrafficReport{
			Payload: payload, Baselines: persistedTrafficBaselines(pendingBaselines),
			Identity: reportIdentity, HasRuleTraffic: len(stats) > 0,
			HasHostTraffic: hostTraffic != nil, StatCount: len(stats),
		}
		if err := savePendingTrafficReport(pending); err != nil {
			if shouldLogAgentReport("traffic-report-persist-failed", agentReportLogInterval) {
				logf("traffic report pending state failed stats=%d: %v", len(stats), err)
			}
			nextInterval = trafficCollectionIntervalForRuleCount(len(states))
			return trafficCollectBackoffInterval(nextInterval, time.Since(started))
		}
		response := map[string]any{}
		if err := postToPanelURL(cfg, reportPanelURL, "/api/agent/traffic", payload, &response); err != nil {
			if isTransientAgentCommError(err) {
				logAgentCommError("traffic-report", err)
			} else if shouldLogAgentReport("traffic-report-failed", agentReportLogInterval) {
				logf("traffic report failed watched=%d stats=%d: %v", watched, len(stats), err)
			}
		} else {
			updateSourceAnalyticsPolicy(response)
			if seconds, ok := response["trafficReportInterval"].(float64); ok {
				setActiveTrafficReportIntervalSeconds(int(seconds))
			}
			completeErr := completePendingTrafficReport(pending)
			if completeErr != nil {
				if shouldLogAgentReport("traffic-report-complete-failed", agentReportLogInterval) {
					logf("traffic report baseline commit failed stats=%d: %v", pending.StatCount, completeErr)
				}
			} else if shouldLogAgentReport("traffic-report-ok", 5*time.Minute) {
				logf("traffic report ok watched=%d collectable=%d stats=%d bytes=%d/%d hostTraffic=%v", watched, len(states), len(stats), reportBytesIn, reportBytesOut, hostTraffic != nil)
			}
		}
	}
	if len(states) > 0 && len(stats) == 0 && hostTraffic == nil && shouldLogAgentReport("traffic-collect-empty", 5*time.Minute) {
		logf("traffic collect no deltas watched=%d collectable=%d discovered=%d", watched, len(states), len(discoveredStates))
	}
	nextInterval = trafficCollectionIntervalForRuleCount(len(states))
	return trafficCollectBackoffInterval(nextInterval, time.Since(started))
}

func trafficCollectionIntervalForRuleCount(count int) time.Duration {
	interval := trafficCollectIntervalForRuleCount(count)
	if count > 0 {
		if reportInterval := currentActiveTrafficReportInterval(); reportInterval > interval {
			interval = reportInterval
		}
	}
	return interval
}

func trafficCollectIntervalForRuleCount(count int) time.Duration {
	switch {
	case count <= 0:
		return idleHostTrafficReportEvery
	case count >= 500:
		return 15 * time.Second
	case count >= 300:
		return 12 * time.Second
	case count >= 150:
		return 8 * time.Second
	case count >= 50:
		return 5 * time.Second
	default:
		return trafficCollectInterval
	}
}

func trafficCollectBackoffInterval(base time.Duration, elapsed time.Duration) time.Duration {
	if base >= idleHostTrafficReportEvery {
		return base
	}
	next := base
	if elapsed >= 5*time.Second {
		next = base * 3
	} else if elapsed >= 2*time.Second {
		next = base * 2
	}
	if next < trafficCollectInterval {
		next = trafficCollectInterval
	}
	if next > trafficCollectMaxInterval {
		next = trafficCollectMaxInterval
	}
	return next
}

func collectTCPing(cfg Config, ruleProbes []ruleLatencyProbe, probes []tunnelProbe, groupProbes []forwardGroupProbe, serviceProbes []hostProbeServiceProbe, force bool, startActionEpoch uint64, startedWithActionsPending bool, servicesOnly bool) {
	ruleTasks := []tcpingTask{}
	if !servicesOnly && !startedWithActionsPending {
		for _, state := range readLocalRuleStates() {
			if task, ok := buildRuleLatencyProbeTask(state); ok {
				ruleTasks = append(ruleTasks, task)
			}
		}
	}
	for _, probe := range ruleProbes {
		if task, ok := buildExplicitRuleLatencyProbeTask(probe); ok {
			ruleTasks = append(ruleTasks, task)
		}
	}

	tunnelTasks := buildTunnelProbeTasks(probes)

	serviceTasks := []tcpingTask{}
	for _, probe := range serviceProbes {
		if !validServiceProbe(probe) {
			continue
		}
		method := strings.ToLower(strings.TrimSpace(probe.Method))
		if method == "url" {
			serviceTasks = append(serviceTasks, tcpingTask{
				Kind: "service", ServiceID: probe.ServiceID, Method: "url", TargetIP: probe.TargetIP,
				TargetURL: probe.TargetURL, TimeoutSeconds: probe.TimeoutSeconds, ExpectedStatus: probe.ExpectedStatus,
				ProbeKey: urlProbeKey(probe.ServiceID, probe.TargetURL, probe.TimeoutSeconds, probe.ExpectedStatus),
			})
			continue
		}
		if method == "ping" {
			serviceTasks = append(serviceTasks, tcpingTask{
				Kind:      "service",
				ServiceID: probe.ServiceID,
				Method:    method,
				TargetIP:  probe.TargetIP,
				ProbeKey:  fmt.Sprintf("service:%d:%s:ping", probe.ServiceID, strings.ToLower(strings.TrimSpace(probe.TargetIP))),
			})
			continue
		}
		if probe.TargetPort <= 0 {
			continue
		}
		serviceTasks = append(serviceTasks, tcpingTask{
			Kind:       "service",
			ServiceID:  probe.ServiceID,
			Method:     "tcping",
			TargetIP:   probe.TargetIP,
			TargetPort: probe.TargetPort,
			ProbeKey:   fmt.Sprintf("service:%d:%s:%d:tcping", probe.ServiceID, strings.ToLower(strings.TrimSpace(probe.TargetIP)), probe.TargetPort),
		})
	}

	forwardGroupTasks := []tcpingTask{}
	for _, probe := range groupProbes {
		method := strings.ToLower(strings.TrimSpace(probe.Method))
		if probe.GroupID <= 0 || probe.HopCount <= 0 || (method != "self" && probe.TargetIP == "") {
			continue
		}
		if method != "ping" && method != "self" && probe.TargetPort <= 0 {
			continue
		}
		if method != "ping" && method != "self" {
			method = "tcp"
		}
		forwardGroupTasks = append(forwardGroupTasks, tcpingTask{
			Kind:            "forwardGroup",
			GroupID:         probe.GroupID,
			MemberID:        probe.MemberID,
			ProbeType:       probe.ProbeType,
			Method:          method,
			TargetIP:        probe.TargetIP,
			TargetPort:      probe.TargetPort,
			HopIndex:        probe.HopIndex,
			HopCount:        probe.HopCount,
			FailoverSeconds: probe.FailoverSeconds,
			RecoverSeconds:  probe.RecoverSeconds,
			ProbeKey:        probe.ProbeKey,
			TopologyKey:     probe.TopologyKey,
		})
	}

	healthRuleTasks := make([]tcpingTask, 0)
	ordinaryRuleTasks := make([]tcpingTask, 0, len(ruleTasks))
	for _, task := range ruleTasks {
		if task.GroupHealth != nil {
			healthRuleTasks = append(healthRuleTasks, task)
		} else {
			ordinaryRuleTasks = append(ordinaryRuleTasks, task)
		}
	}
	cycleInterval := tcpingDueInterval(serviceProbes, len(ruleTasks), len(tunnelTasks)+len(forwardGroupTasks))
	ruleRounds := tcpingRoundsForWindow(cycleInterval, 3*time.Minute)
	ruleLimit := tcpingDynamicBatchLimit(len(ordinaryRuleTasks), tcpingRuleBatchSize, ruleRounds, 256)
	probeLimit := len(forwardGroupTasks)
	serviceLimit := tcpingDynamicBatchLimit(len(serviceTasks), tcpingProbeBatchSize, 1, 96)
	if force {
		ruleLimit = len(ordinaryRuleTasks)
		serviceLimit = len(serviceTasks)
	}
	selectedServices := agentServiceProbeSchedule.selectTasks(serviceTasks, serviceProbes, serviceLimit, force, time.Now())
	tunnelProbeLimit := len(tunnelTasks)
	tcpingCursorMu.Lock()
	selected := []tcpingTask{}
	selected = append(selected, healthRuleTasks...)
	selected = append(selected, rotateTCPingTasks(ordinaryRuleTasks, &tcpingRuleCursor, ruleLimit)...)
	selected = append(selected, rotateTCPingTasks(tunnelTasks, &tcpingTunnelCursor, tunnelProbeLimit)...)
	selected = append(selected, rotateTCPingTasks(forwardGroupTasks, &tcpingForwardGroupCursor, probeLimit)...)
	selected = append(selected, selectedServices...)
	tcpingCursorMu.Unlock()
	if len(selected) == 0 {
		return
	}

	results, tunnels, forwardGroups, services := runTCPingTasks(selected)
	results, tunnels, forwardGroups, services = filterRuntimeProbeResultsAfterActions(
		startActionEpoch,
		startedWithActionsPending,
		force,
		results,
		tunnels,
		forwardGroups,
		services,
	)
	reportPlan := agentTCPingReportGate.plan(results, tunnels, forwardGroups, services, force, time.Now())
	results = reportPlan.results
	tunnels = reportPlan.tunnels
	forwardGroups = reportPlan.forwardGroups
	services = reportPlan.services
	if len(results) > 0 || len(tunnels) > 0 || len(forwardGroups) > 0 || len(services) > 0 {
		payload := map[string]any{"results": results, "tunnels": tunnels, "forwardGroups": forwardGroups, "services": services, "force": force}
		if err := post(cfg, "/api/agent/tcping", payload, &map[string]any{}); err != nil {
			if isTransientAgentCommError(err) {
				logAgentCommError("tcping-report", err)
			} else if shouldLogAgentReport("tcping-report-failed", agentReportLogInterval) {
				logf("tcping report failed rules=%d tunnels=%d groups=%d services=%d: %v", len(results), len(tunnels), len(forwardGroups), len(services), err)
			}
		} else {
			agentTCPingReportGate.commit(reportPlan)
			if agentVerboseLogs && (len(tunnels) > 0 || len(forwardGroups) > 0 || len(services) > 0) {
				total, timeouts, avgLatency := summarizeTCPingReport(results, tunnels, forwardGroups, services)
				if shouldLogAgentReport("tcping-report-ok", agentReportLogInterval) {
					logf("tcping report ok rules=%d tunnels=%d groups=%d services=%d timeouts=%d/%d avg=%s", len(results), len(tunnels), len(forwardGroups), len(services), timeouts, total, avgLatency)
				}
			}
		}
	}
}

func filterRuntimeProbeResultsAfterActions(startActionEpoch uint64, startedWithActionsPending bool, force bool, results, tunnels, forwardGroups, services []map[string]any) ([]map[string]any, []map[string]any, []map[string]any, []map[string]any) {
	endActionEpoch := runtimeActionEpoch.Load()
	pending := atomic.LoadInt64(&actionPendingCount)
	if !startedWithActionsPending && pending == 0 && endActionEpoch == startActionEpoch {
		return results, tunnels, forwardGroups, services
	}
	discardedRuntimeProbes := len(results) > 0 || len(tunnels) > 0 || len(forwardGroups) > 0
	if discardedRuntimeProbes {
		logVerbosef(
			"tcping runtime results discarded after action change epoch=%d->%d pending=%d rules=%d tunnels=%d groups=%d",
			startActionEpoch,
			endActionEpoch,
			pending,
			len(results),
			len(tunnels),
			len(forwardGroups),
		)
	}
	if force && discardedRuntimeProbes {
		// The scheduler consumed the force bit before this collection started.
		// Keep one retry so the probe is rerun after the new runtime is ready.
		retainForcedTCPingRequest()
	}
	// Entry self-checks and independent China probes do not use rule listeners.
	var independent []map[string]any
	for _, row := range forwardGroups {
		if row["probeType"] == "entry" || row["probeType"] == "china" {
			independent = append(independent, row)
		}
	}
	return nil, nil, independent, services
}

func buildTunnelProbeTasks(probes []tunnelProbe) []tcpingTask {
	tasks := make([]tcpingTask, 0, len(probes))
	for _, probe := range probes {
		if probe.TunnelID <= 0 || strings.TrimSpace(probe.TargetIP) == "" || probe.TargetPort <= 0 {
			continue
		}
		tasks = append(tasks, tcpingTask{
			Kind:            "tunnel",
			TunnelID:        probe.TunnelID,
			TargetIP:        probe.TargetIP,
			TargetPort:      probe.TargetPort,
			Method:          "tcp",
			HopIndex:        probe.HopIndex,
			HopCount:        probe.HopCount,
			SeriesKey:       probe.SeriesKey,
			SeriesLabel:     probe.SeriesLabel,
			WireGuardPeerID: probe.WireGuardPeerID,
			ReverseFXP:      probe.ReverseFXP,
			ReverseGost:     probe.ReverseGost,
			ProbeKey:        probe.ProbeKey,
			TopologyKey:     probe.TopologyKey,
		})
	}
	return tasks
}

func buildRuleLatencyProbeTask(state localRuleState) (tcpingTask, bool) {
	port := parseStatePort(state.Port)
	var groupHealth *forwardGroupHealthSpec
	if desired, ok := desiredRunningRuleForStatePort(state.RuleID, port); ok {
		state.TunnelID = desired.TunnelID
		state.ForwardType = desired.ForwardType
		state.TargetIP = desired.TargetIP
		state.TargetPort = desired.TargetPort
		state.Protocol = desired.Protocol
		groupHealth = desired.GroupHealth
	}
	// Tunnel rules are measured from an explicit exit-host probe supplied by
	// the panel. Probing their final target from an entry or relay host bypasses
	// the tunnel and produces unrelated latency or false timeouts.
	if state.TunnelID > 0 {
		return tcpingTask{}, false
	}
	if state.RuleID <= 0 || port <= 0 || strings.TrimSpace(state.TargetIP) == "" || state.TargetPort <= 0 {
		return tcpingTask{}, false
	}
	method := "tcping"
	if normalizeRuntimeProtocol(state.Protocol) == "udp" {
		method = "ping"
	}
	return tcpingTask{
		Kind:        "rule",
		RuleID:      state.RuleID,
		Method:      method,
		TargetIP:    state.TargetIP,
		TargetPort:  state.TargetPort,
		SourcePort:  port,
		ProbeKey:    fmt.Sprintf("rule:%d:%s:%d:%s", state.RuleID, strings.ToLower(strings.TrimSpace(state.TargetIP)), state.TargetPort, method),
		GroupHealth: groupHealth,
	}, true
}

func buildExplicitRuleLatencyProbeTask(probe ruleLatencyProbe) (tcpingTask, bool) {
	method := strings.ToLower(strings.TrimSpace(probe.Method))
	if method != "ping" {
		method = "tcping"
	}
	if probe.RuleID <= 0 || probe.TunnelID <= 0 || strings.TrimSpace(probe.TargetIP) == "" || probe.TargetPort <= 0 {
		return tcpingTask{}, false
	}
	probeKey := strings.TrimSpace(probe.ProbeKey)
	if probeKey == "" {
		probeKey = fmt.Sprintf("rule:%d:tunnel:%d:%s:%d:%s", probe.RuleID, probe.TunnelID, strings.ToLower(strings.TrimSpace(probe.TargetIP)), probe.TargetPort, method)
	}
	return tcpingTask{
		Kind:        "rule",
		RuleID:      probe.RuleID,
		TunnelID:    probe.TunnelID,
		Method:      method,
		TargetIP:    probe.TargetIP,
		TargetPort:  probe.TargetPort,
		ProbeKey:    probeKey,
		TopologyKey: strings.TrimSpace(probe.TopologyKey),
		GroupHealth: probe.GroupHealth,
	}, true
}

func scheduleTCPingCollection(cfg Config, ruleProbes []ruleLatencyProbe, probes []tunnelProbe, groupProbes []forwardGroupProbe, serviceProbes []hostProbeServiceProbe, force bool) bool {
	return scheduleTCPingCollectionMode(cfg, ruleProbes, probes, groupProbes, serviceProbes, force, false)
}

func scheduleTCPingCollectionMode(cfg Config, ruleProbes []ruleLatencyProbe, probes []tunnelProbe, groupProbes []forwardGroupProbe, serviceProbes []hostProbeServiceProbe, force bool, servicesOnly bool) bool {
	if servicesOnly {
		// A service deadline must not trigger extra rule/tunnel health probes or
		// scan local rule files between ordinary runtime probe cycles.
		ruleProbes, probes, groupProbes = nil, nil, nil
	}
	startActionEpoch := runtimeActionEpoch.Load()
	startedWithActionsPending := atomic.LoadInt64(&actionPendingCount) > 0
	if startedWithActionsPending && (len(ruleProbes) > 0 || len(probes) > 0 || len(groupProbes) > 0) {
		var independent []forwardGroupProbe
		for _, probe := range groupProbes {
			if probe.ProbeType == "entry" || probe.ProbeType == "china" {
				independent = append(independent, probe)
			}
		}
		if len(independent) == 0 && len(serviceProbes) == 0 {
			return false
		}
		if force {
			retainForcedTCPingRequest()
		}
		ruleProbes, probes, groupProbes, force = nil, nil, independent, false
	}
	if !atomic.CompareAndSwapInt32(&tcpingCollectRunning, 0, 1) {
		logVerbosef("tcping collect skip because previous run is still active")
		return false
	}
	ruleProbesCopy := append([]ruleLatencyProbe(nil), ruleProbes...)
	probesCopy := append([]tunnelProbe(nil), probes...)
	groupProbesCopy := append([]forwardGroupProbe(nil), groupProbes...)
	serviceProbesCopy := append([]hostProbeServiceProbe(nil), serviceProbes...)
	go func() {
		started := time.Now()
		defer finishTCPingCollection()
		collectTCPing(cfg, ruleProbesCopy, probesCopy, groupProbesCopy, serviceProbesCopy, force, startActionEpoch, startedWithActionsPending, servicesOnly)
		if elapsed := time.Since(started); elapsed >= 5*time.Second && shouldLogAgentReport("tcping-collect-slow-async", 5*time.Minute) {
			logf("tcping collect slow duration=%s ruleProbes=%d tunnels=%d groups=%d services=%d force=%v", elapsed.Round(time.Millisecond), len(ruleProbesCopy), len(probesCopy), len(groupProbesCopy), len(serviceProbesCopy), force)
		}
	}()
	return true
}

func finishTCPingCollection() {
	atomic.StoreInt32(&tcpingCollectRunning, 0)
	if agentMetricsForceTCPing.Load() && atomic.LoadInt64(&actionPendingCount) == 0 {
		wakeAgentMetricsScheduler()
	}
}

func tcpingDynamicBatchLimit(total, minimum, targetRounds, maximum int) int {
	if total <= 0 {
		return 0
	}
	if targetRounds <= 0 {
		targetRounds = 1
	}
	limit := (total + targetRounds - 1) / targetRounds
	if limit < minimum {
		limit = minimum
	}
	if maximum > 0 && limit > maximum {
		limit = maximum
	}
	if limit > total {
		limit = total
	}
	return limit
}

func tcpingRoundsForWindow(interval time.Duration, window time.Duration) int {
	if interval <= 0 || window <= interval {
		return 1
	}
	return int((window + interval - 1) / interval)
}

func summarizeTCPingReport(results, tunnels, forwardGroups, services []map[string]any) (int, int, string) {
	groups := [][]map[string]any{results, tunnels, forwardGroups, services}
	total := 0
	timeouts := 0
	latencyTotal := 0
	latencyCount := 0
	for _, group := range groups {
		for _, item := range group {
			total++
			if timeout, _ := item["isTimeout"].(bool); timeout {
				timeouts++
			}
			switch value := item["latencyMs"].(type) {
			case int:
				if value > 0 {
					latencyTotal += value
					latencyCount++
				}
			case int64:
				if value > 0 {
					latencyTotal += int(value)
					latencyCount++
				}
			case float64:
				if value > 0 {
					latencyTotal += int(value)
					latencyCount++
				}
			}
		}
	}
	if latencyCount == 0 {
		return total, timeouts, "-"
	}
	return total, timeouts, fmt.Sprintf("%dms", latencyTotal/latencyCount)
}

func readLocalRuleStates() []localRuleState {
	if platformLocalStates != nil {
		return platformLocalStates()
	}
	files, err := os.ReadDir(agentStateDir)
	if err != nil {
		return nil
	}
	states := make([]localRuleState, 0, len(files))
	for _, f := range files {
		name := f.Name()
		if !strings.HasPrefix(name, "port_") || !strings.HasSuffix(name, ".rule") {
			continue
		}
		port := strings.TrimSuffix(strings.TrimPrefix(name, "port_"), ".rule")
		ridBytes, err := os.ReadFile(agentStateDir + "/" + name)
		if err != nil {
			continue
		}
		ruleID, _ := strconv.Atoi(strings.TrimSpace(string(ridBytes)))
		if desired, ok := desiredRunningRuleForStatePort(ruleID, parseStatePort(port)); ok {
			states = append(states, localRuleState{
				Port:        port,
				RuleID:      ruleID,
				TunnelID:    desired.TunnelID,
				ForwardType: desired.ForwardType,
				TargetIP:    desired.TargetIP,
				TargetPort:  desired.TargetPort,
				Protocol:    desired.Protocol,
			})
			continue
		}
		targetIP, targetPort, protocol, _ := readTargetInfo(port)
		states = append(states, localRuleState{
			Port:        port,
			RuleID:      ruleID,
			TunnelID:    readRuleTunnelIDByPort(port),
			ForwardType: readForwardTypeByPort(port),
			TargetIP:    targetIP,
			TargetPort:  targetPort,
			Protocol:    protocol,
		})
	}
	sort.Slice(states, func(i, j int) bool {
		if states[i].RuleID != states[j].RuleID {
			return states[i].RuleID < states[j].RuleID
		}
		return states[i].Port < states[j].Port
	})
	return states
}

func parseStatePort(value string) int {
	port, _ := strconv.Atoi(strings.TrimSpace(value))
	return port
}

func rotateTCPingTasks(tasks []tcpingTask, cursor *int, limit int) []tcpingTask {
	if len(tasks) == 0 || limit <= 0 {
		return nil
	}
	if limit >= len(tasks) {
		*cursor = 0
		return append([]tcpingTask(nil), tasks...)
	}
	start := *cursor % len(tasks)
	if start < 0 {
		start = 0
	}
	selected := make([]tcpingTask, 0, limit)
	for i := 0; i < limit; i++ {
		selected = append(selected, tasks[(start+i)%len(tasks)])
	}
	*cursor = (start + limit) % len(tasks)
	return selected
}

func runTCPingTasks(tasks []tcpingTask) ([]map[string]any, []map[string]any, []map[string]any, []map[string]any) {
	workerCount := tcpingTaskConcurrency(len(tasks))
	out := make(chan tcpingTaskResult, len(tasks))
	shared := newProbeRoundCache()
	jobs := make(chan tcpingTask, workerCount)
	var wg sync.WaitGroup
	for worker := 0; worker < workerCount; worker++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for task := range jobs {
				out <- executeTCPingTask(task)
			}
		}()
	}
	for _, task := range tasks {
		task.shared = shared
		jobs <- task
	}
	close(jobs)
	wg.Wait()
	close(out)
	results := []map[string]any{}
	tunnels := []map[string]any{}
	forwardGroups := []map[string]any{}
	services := []map[string]any{}
	for result := range out {
		if result.Payload == nil {
			continue
		}
		switch result.Kind {
		case "rule":
			results = append(results, result.Payload)
		case "tunnel":
			tunnels = append(tunnels, result.Payload)
		case "forwardGroup":
			forwardGroups = append(forwardGroups, result.Payload)
		case "service":
			services = append(services, result.Payload)
		}
	}
	return results, tunnels, forwardGroups, services
}

func tcpingTaskConcurrency(taskCount int) int {
	if taskCount <= 0 {
		return 0
	}
	limit := runtime.NumCPU() * 8
	if limit < 16 {
		limit = 16
	}
	if limit > tcpingMaxConcurrency {
		limit = tcpingMaxConcurrency
	}
	if atomic.LoadInt64(&actionPendingCount) > 0 && limit > 4 {
		limit = 4
	}
	if limit > taskCount {
		limit = taskCount
	}
	return limit
}

func executeTCPingTask(task tcpingTask) tcpingTaskResult {
	return executeTCPingTaskWithWireGuardProbe(task, wireGuardTCPLatencyDetailed)
}

func executeTCPingTaskWithWireGuardProbe(task tcpingTask, wireGuardProbe func(int, string, int, time.Duration) (int, wireGuardProbeStatus)) tcpingTaskResult {
	return executeTCPingTaskWithProbes(task, wireGuardProbe, pingLatencyDetailed)
}

func executeTCPingTaskWithProbes(
	task tcpingTask,
	wireGuardProbe func(int, string, int, time.Duration) (int, wireGuardProbeStatus),
	pingProbe func(string, time.Duration, int) probeMeasurement,
) tcpingTaskResult {
	measurement := probeMeasurement{ProbeCount: 1}
	if task.Kind == "forwardGroup" && task.Method == "self" {
		measurement.Reachable = true
		measurement.ProbeSuccesses = 1
	} else if (task.Kind == "rule" || task.Kind == "forwardGroup" || task.Kind == "service") && task.Method == "ping" {
		if pingProbe != nil {
			measurement = task.shared.measure(probeRoundKey("ping", task.TargetIP, 0), func() probeMeasurement {
				return pingProbe(task.TargetIP, tcpingProbeTimeout, tcpingPingProbeCount)
			})
		}
		if !measurement.Reachable && shouldLogAgentReport("icmp-probe-failed", time.Minute) {
			logf("latency probe failed kind=%s rule=%d method=icmp target=%s replies=%d/%d detail=%q", task.Kind, task.RuleID, task.TargetIP, measurement.ProbeSuccesses, measurement.ProbeCount, measurement.Detail)
		}
	} else if task.Kind == "tunnel" && task.ReverseFXP {
		task.Method = "fxp-reverse"
		measurement = probeReverseFXP(task.TunnelID, task.TargetPort, 5*time.Second)
	} else if task.Kind == "tunnel" && task.ReverseGost != nil {
		task.Method = "gost-reverse"
		measurement = probeReverseGost(task.TargetPort, *task.ReverseGost, 5*time.Second)
	} else if task.Kind == "tunnel" && task.WireGuardPeerID != "" {
		status := wireGuardProbeTimeout
		var latency int
		if wireGuardProbe != nil {
			latency, status = wireGuardProbe(task.TunnelID, task.WireGuardPeerID, task.TargetPort, tcpingWireGuardTimeout)
		}
		if status == wireGuardProbeNotReady {
			return tcpingTaskResult{}
		}
		measurement.LatencyMs = latency
		measurement.Reachable = status == wireGuardProbeSuccess
		if measurement.Reachable {
			measurement.ProbeSuccesses = 1
		}
	} else if task.Kind == "service" && task.Method == "url" {
		measurement = urlConnectionProbe(task.TargetURL, task.TimeoutSeconds, task.ExpectedStatus)
	} else {
		measurement = task.shared.measure(probeRoundKey("tcp", task.TargetIP, task.TargetPort), func() probeMeasurement {
			return tcpLatencyWithProbes(task.TargetIP, task.TargetPort, tcpingProbeTimeout, tcpingTCPProbeCount)
		})
	}
	if measurement.ProbeCount < 1 {
		measurement.ProbeCount = 1
	}
	if measurement.ProbeSuccesses < 0 {
		measurement.ProbeSuccesses = 0
	}
	if measurement.ProbeSuccesses > measurement.ProbeCount {
		measurement.ProbeSuccesses = measurement.ProbeCount
	}
	if measurement.ProbeSuccesses == 0 {
		measurement.Reachable = false
	}
	payload := map[string]any{}
	switch task.Kind {
	case "rule":
		payload["ruleId"] = task.RuleID
		payload["tunnelId"] = task.TunnelID
		payload["sourcePort"] = task.SourcePort
	case "tunnel":
		payload["tunnelId"] = task.TunnelID
		if task.HopCount > 0 {
			payload["hopIndex"] = task.HopIndex
			payload["hopCount"] = task.HopCount
		}
		if task.SeriesKey != "" {
			payload["seriesKey"] = task.SeriesKey
		}
		if task.SeriesLabel != "" {
			payload["seriesLabel"] = task.SeriesLabel
		}
	case "forwardGroup":
		payload["groupId"] = task.GroupID
		if task.MemberID > 0 {
			payload["memberId"] = task.MemberID
		}
		if task.ProbeType != "" {
			payload["probeType"] = task.ProbeType
		}
		payload["method"] = task.Method
		payload["hopIndex"] = task.HopIndex
		payload["hopCount"] = task.HopCount
	case "service":
		payload["serviceId"] = task.ServiceID
		payload["method"] = task.Method
	default:
		return tcpingTaskResult{}
	}
	if task.TargetIP != "" {
		payload["targetIp"] = task.TargetIP
	}
	if task.TargetPort > 0 {
		payload["targetPort"] = task.TargetPort
	}
	if task.Method != "" {
		payload["method"] = task.Method
	}
	if task.ProbeKey != "" {
		payload["probeKey"] = task.ProbeKey
	}
	if task.TopologyKey != "" {
		payload["topologyKey"] = task.TopologyKey
	}
	payload["probeCount"] = measurement.ProbeCount
	payload["probeSuccesses"] = measurement.ProbeSuccesses
	if measurement.Reachable {
		payload["latencyMs"] = measurement.LatencyMs
		payload["isTimeout"] = false
	} else {
		payload["latencyMs"] = 0
		payload["isTimeout"] = true
	}
	applyForwardGroupHealthDecision(task, measurement.Reachable, payload, time.Now())
	return tcpingTaskResult{Kind: task.Kind, Payload: payload}
}

// tcpLatencyWithProbes performs a bounded batch of TCP connection attempts
// under one timeout window.  A TCP connect is intentionally used here rather
// than an application request: it preserves the existing health-check
// semantics while exposing partial TCP loss (for example 2/3 successful
// connects) to the panel.  DNS resolution and the dial timeout remain inside
// tcpLatencyResolved, so each attempt follows the same target handling as the
// legacy single-probe path.
func tcpLatencyWithProbes(host string, port int, timeout time.Duration, count int) probeMeasurement {
	// Do not allow a caller/configuration mistake to turn this helper into an
	// unbounded goroutine factory. Runtime TCPing currently requests three
	// attempts; retaining a small hard cap keeps future call sites safe too.
	if count < 1 {
		count = 1
	}
	if count > tcpingTCPProbeCount {
		count = tcpingTCPProbeCount
	}
	if timeout <= 0 {
		timeout = tcpingProbeTimeout
	}
	type result struct {
		latency   int
		reachable bool
	}
	results := make(chan result, count)
	deadline := time.Now().Add(timeout)
	var wg sync.WaitGroup
	for i := 0; i < count; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			remaining := time.Until(deadline)
			if remaining <= 0 {
				results <- result{}
				return
			}
			latency, reachable, _ := tcpLatencyResolved(host, port, remaining)
			results <- result{latency: latency, reachable: reachable}
		}()
	}
	wg.Wait()
	close(results)

	latencyTotal := 0
	successes := 0
	for item := range results {
		if !item.reachable {
			continue
		}
		successes++
		if item.latency > 0 {
			latencyTotal += item.latency
		}
	}
	measurement := probeMeasurement{
		ProbeCount:     count,
		ProbeSuccesses: successes,
		Reachable:      successes > 0,
	}
	if successes > 0 {
		measurement.LatencyMs = latencyTotal / successes
		if measurement.LatencyMs < 1 {
			measurement.LatencyMs = 1
		}
	}
	return measurement
}

func readTargetInfo(port string) (string, int, string, bool) {
	b, err := os.ReadFile("/var/lib/forwardx-agent/target_" + port + ".info")
	if err != nil {
		return "", 0, "tcp", false
	}
	lines := strings.Split(strings.TrimSpace(string(b)), "\n")
	if len(lines) < 2 {
		return "", 0, "tcp", false
	}
	targetIP := strings.TrimSpace(lines[0])
	targetPort, _ := strconv.Atoi(strings.TrimSpace(lines[1]))
	protocol := "tcp"
	if len(lines) >= 3 {
		protocol = normalizeRuntimeProtocol(lines[2])
	}
	return targetIP, targetPort, protocol, targetIP != "" && targetPort > 0
}

func tcpLatency(ip string, port int, timeout time.Duration) (int, bool) {
	latency, ok, _ := tcpLatencyResolved(ip, port, timeout)
	return latency, ok
}

func tcpLatencyResolved(host string, port int, timeout time.Duration) (int, bool, string) {
	target := normalizeNetworkTargetHost(host)
	if target == "" || port <= 0 {
		return 0, false, ""
	}
	if timeout <= 0 {
		timeout = 3 * time.Second
	}
	deadline := time.Now().Add(timeout)
	targets := []string{target}
	if net.ParseIP(target) == nil {
		resolved := resolveNetworkTargetIPs(target, time.Until(deadline))
		if len(resolved) == 0 {
			return 0, false, ""
		}
		targets = resolved
	}
	for _, dialHost := range targets {
		remaining := time.Until(deadline)
		if remaining <= 0 {
			break
		}
		start := time.Now()
		conn, err := dialNetworkTimeout("tcp", net.JoinHostPort(dialHost, strconv.Itoa(port)), remaining)
		if err != nil {
			continue
		}
		_ = conn.Close()
		latency := int(time.Since(start).Milliseconds())
		if latency < 1 {
			latency = 1
		}
		return latency, true, dialHost
	}
	return 0, false, ""
}

func resolveNetworkTargetIPs(host string, timeout time.Duration) []string {
	host = strings.ToLower(strings.TrimSpace(host))
	if host == "" {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	now := time.Now()
	networkTargetDNSMu.Lock()
	if cached, ok := networkTargetDNSCache[host]; ok && now.Before(cached.expiresAt) {
		addresses := append([]string(nil), cached.addresses...)
		networkTargetDNSMu.Unlock()
		return addresses
	}
	// Expired entries are normally replaced below. Remove this one first so a
	// hostname that repeatedly fails resolution does not retain stale address
	// slices while the lookup is in flight.
	if _, ok := networkTargetDNSCache[host]; ok {
		delete(networkTargetDNSCache, host)
	}
	if call := networkTargetDNSCalls[host]; call != nil {
		done := call.done
		networkTargetDNSMu.Unlock()
		select {
		case <-done:
			return append([]string(nil), call.addresses...)
		case <-ctx.Done():
			return nil
		}
	}
	call := &networkTargetDNSCall{done: make(chan struct{})}
	networkTargetDNSCalls[host] = call
	networkTargetDNSMu.Unlock()

	addrs, err := lookupNetworkTargetIPs(ctx, host)
	if err != nil {
		addrs = nil
	}
	seen := map[string]bool{}
	targets := make([]string, 0, len(addrs))
	for _, addr := range addrs {
		value := strings.TrimSpace(addr.String())
		if value == "" || seen[value] {
			continue
		}
		seen[value] = true
		targets = append(targets, value)
	}
	ttl := networkTargetDNSTTL
	if len(targets) == 0 {
		ttl = networkTargetDNSFailureTTL
	}
	networkTargetDNSMu.Lock()
	call.addresses = append([]string(nil), targets...)
	networkTargetDNSCache[host] = networkTargetDNSCacheEntry{
		addresses: append([]string(nil), targets...),
		expiresAt: time.Now().Add(ttl),
	}
	pruneNetworkTargetDNSCacheLocked(time.Now(), host)
	delete(networkTargetDNSCalls, host)
	close(call.done)
	networkTargetDNSMu.Unlock()
	return targets
}

// pruneNetworkTargetDNSCacheLocked drops expired entries and then evicts
// arbitrary cached targets until the cache is within its hard bound. Cache
// eviction does not affect an in-flight lookup or its current caller.
// The caller must hold networkTargetDNSMu.
func pruneNetworkTargetDNSCacheLocked(now time.Time, protectedKeys ...string) {
	protected := func(key string) bool {
		for _, candidate := range protectedKeys {
			if key == candidate {
				return true
			}
		}
		return false
	}
	for key, entry := range networkTargetDNSCache {
		if !entry.expiresAt.After(now) && !protected(key) {
			delete(networkTargetDNSCache, key)
		}
	}
	for key := range networkTargetDNSCache {
		if len(networkTargetDNSCache) <= networkTargetDNSCacheMaxEntries {
			break
		}
		if protected(key) {
			continue
		}
		delete(networkTargetDNSCache, key)
	}
}

func pingLatency(host string, timeout time.Duration) (int, bool, string) {
	return pingLatencyWithCount(host, timeout, 1)
}

func normalizeNetworkTargetHost(host string) string {
	target := strings.TrimSpace(strings.ReplaceAll(host, "：", ":"))
	if target == "" {
		return ""
	}
	lower := strings.ToLower(target)
	for _, prefix := range []string{"tcp://", "udp://"} {
		if strings.HasPrefix(lower, prefix) {
			target = strings.TrimSpace(target[len(prefix):])
			lower = strings.ToLower(target)
			break
		}
	}
	if parsedHost, _, err := net.SplitHostPort(target); err == nil {
		return strings.TrimSpace(parsedHost)
	}
	if strings.HasPrefix(target, "[") {
		if end := strings.Index(target, "]"); end > 0 {
			return strings.TrimSpace(target[1:end])
		}
	}
	return target
}

func pingFamilyArg(host string) string {
	ip := net.ParseIP(normalizeNetworkTargetHost(host))
	if ip == nil {
		return ""
	}
	if ip.To4() != nil {
		return "-4"
	}
	return "-6"
}

func pingLatencyWithCount(host string, timeout time.Duration, count int) (int, bool, string) {
	result := pingLatencyDetailed(host, timeout, count)
	return result.LatencyMs, result.Reachable, result.Detail
}

// pingLatencyDetailed is the packet-count preserving variant used by runtime
// telemetry.  The legacy pingLatencyWithCount API intentionally remains a
// three-value wrapper because self-tests and older call sites use it.
func pingLatencyDetailed(host string, timeout time.Duration, count int) probeMeasurement {
	target := normalizeNetworkTargetHost(host)
	if target == "" {
		return probeMeasurement{ProbeCount: maxProbeCount(count), Detail: "目标为空"}
	}
	if count < 1 {
		count = 1
	}
	if latency, ok, detail, sent, successes, err := nativePingLatencyDetailed(target, timeout, count); err == nil {
		return probeMeasurement{
			LatencyMs: latency, Reachable: ok, Detail: detail,
			ProbeCount: normalizeProbeCount(sent, count), ProbeSuccesses: clampProbeSuccesses(successes, sent, ok),
		}
	} else if shouldLogAgentReport("native-ping-fallback", 5*time.Minute) {
		logf("native ping unavailable target=%s: %v; falling back to system ping", target, err)
	}
	start := time.Now()
	ctxTimeout := timeout + time.Second
	if count > 1 {
		ctxTimeout = timeout*time.Duration(count) + 2*time.Second
	}
	ctx, cancel := context.WithTimeout(context.Background(), ctxTimeout)
	defer cancel()
	select {
	case systemPingSlots <- struct{}{}:
		defer func() { <-systemPingSlots }()
	case <-ctx.Done():
		return probeMeasurement{ProbeCount: count, Detail: "system ping queue timeout"}
	}
	timeoutSeconds := int(timeout.Seconds())
	if timeoutSeconds < 1 {
		timeoutSeconds = 1
	}
	familyArg := pingFamilyArg(target)
	args := []string{}
	if familyArg != "" {
		args = append(args, familyArg)
	}
	args = append(args, "-c", strconv.Itoa(count), "-W", strconv.Itoa(timeoutSeconds), target)
	if runtime.GOOS == "windows" {
		args = []string{}
		if familyArg != "" {
			args = append(args, familyArg)
		}
		args = append(args, "-n", strconv.Itoa(count), "-w", strconv.Itoa(int(timeout.Milliseconds())), target)
	}
	pingCommand := exec.CommandContext(ctx, "ping", args...)
	// Keep Unix ping output deterministic regardless of the Agent host locale.
	// Windows does not honor these variables consistently, so its localized
	// summary/reply formats are handled by the parser below as well.
	if runtime.GOOS != "windows" {
		env := os.Environ()
		filteredEnv := make([]string, 0, len(env)+3)
		for _, entry := range env {
			name := entry
			if separator := strings.IndexByte(name, '='); separator >= 0 {
				name = name[:separator]
			}
			switch name {
			case "LC_ALL", "LANG", "LANGUAGE":
				continue
			}
			filteredEnv = append(filteredEnv, entry)
		}
		pingCommand.Env = append(filteredEnv, "LC_ALL=C", "LANG=C", "LANGUAGE=C")
	}
	output, err := pingCommand.CombinedOutput()
	elapsed := int(time.Since(start).Milliseconds())
	if elapsed < 1 {
		elapsed = 1
	}
	text := string(output)
	sent, successes := parsePingProbeCounts(text, count)
	if parsed := parsePingLatencyMs(text); parsed > 0 {
		// A few ping implementations print an average/reply latency but omit
		// the packet summary. Preserve the historical reachable result instead
		// of turning that valid output into a synthetic 0/N loss sample; the
		// reply-line parser above still provides exact counts when available.
		if successes <= 0 {
			successes = 1
		}
		return probeMeasurement{
			LatencyMs: parsed, Reachable: true, ProbeCount: normalizeProbeCount(sent, count),
			ProbeSuccesses: clampProbeSuccesses(successes, sent, true),
		}
	}
	// A command can reach the client deadline after printing one or more
	// replies (for example when the final packet is lost).  Parse the output
	// before treating the deadline as a total failure so partial packet loss is
	// not discarded.  Only return the generic timeout when no reply was
	// observed at all.
	partialLatency := 0
	if successes > 0 {
		partialLatency = elapsed
	}
	if ctx.Err() == context.DeadlineExceeded {
		return probeMeasurement{
			LatencyMs:      partialLatency,
			Reachable:      successes > 0,
			ProbeCount:     normalizeProbeCount(sent, count),
			ProbeSuccesses: clampProbeSuccesses(successes, sent, false),
			Detail:         "timeout",
		}
	}
	if err != nil {
		detail := strings.TrimSpace(text)
		if detail == "" {
			detail = err.Error()
		}
		return probeMeasurement{
			LatencyMs:      partialLatency,
			Reachable:      successes > 0,
			ProbeCount:     normalizeProbeCount(sent, count),
			ProbeSuccesses: clampProbeSuccesses(successes, sent, false),
			Detail:         detail,
		}
	}
	if successes <= 0 {
		return probeMeasurement{ProbeCount: normalizeProbeCount(sent, count), Detail: "no ping replies"}
	}
	return probeMeasurement{
		LatencyMs: elapsed, Reachable: true, ProbeCount: normalizeProbeCount(sent, count),
		ProbeSuccesses: clampProbeSuccesses(successes, sent, true),
	}
}

func maxProbeCount(value int) int {
	if value < 1 {
		return 1
	}
	if value > 1024 {
		return 1024
	}
	return value
}

func normalizeProbeCount(sent, fallback int) int {
	if sent <= 0 {
		sent = fallback
	}
	return maxProbeCount(sent)
}

func clampProbeSuccesses(successes, count int, reachable bool) int {
	if successes <= 0 && reachable {
		successes = 1
	}
	if successes < 0 {
		successes = 0
	}
	if count < 1 {
		count = 1
	}
	if successes > count {
		successes = count
	}
	return successes
}

func nativePingLatencyWithCount(target string, timeout time.Duration, count int) (int, bool, string, error) {
	latency, ok, detail, _, _, err := nativePingLatencyDetailed(target, timeout, count)
	return latency, ok, detail, err
}

func nativePingLatencyDetailed(target string, timeout time.Duration, count int) (int, bool, string, int, int, error) {
	if count < 1 {
		count = 1
	}
	if runtime.GOOS == "windows" {
		return 0, false, "", count, 0, fmt.Errorf("native ping unsupported on windows")
	}
	if timeout <= 0 {
		timeout = tcpingProbeTimeout
	}
	deadline := time.Now().Add(timeout)
	targets := []string{target}
	if net.ParseIP(target) == nil {
		resolved := resolveNetworkTargetIPs(target, timeout)
		if len(resolved) == 0 {
			return 0, false, "resolve failed", count, 0, nil
		}
		targets = resolved
	}
	return nativePingTargetsDetailed(targets, deadline, count, nativePingIPDetailed)
}

// A DNS name may have many A/AAAA answers. Bound both work and wall time;
// serial per-address timeouts used to outlive the panel's self-test lease.
// Keep both families represented, including when an IPv4-only path is blocked.
func nativePingTargetsDetailed(targets []string, deadline time.Time, count int, probe func(net.IP, time.Duration, int) (int, bool, error, int, int)) (int, bool, string, int, int, error) {
	var v4, v6 []net.IP
	seen := map[string]bool{}
	for _, target := range targets {
		ip := net.ParseIP(target)
		if ip == nil || seen[ip.String()] {
			continue
		}
		seen[ip.String()] = true
		if ip.To4() != nil {
			v4 = append(v4, ip)
		} else {
			v6 = append(v6, ip)
		}
	}
	var ips []net.IP
	for len(ips) < 8 && (len(v4) > 0 || len(v6) > 0) {
		if len(v4) > 0 {
			ips = append(ips, v4[0])
			v4 = v4[1:]
		}
		if len(v6) > 0 && len(ips) < 8 {
			ips = append(ips, v6[0])
			v6 = v6[1:]
		}
	}
	type result struct {
		latency, sent, successes int
		ok                       bool
		err                      error
	}
	results := make([]result, len(ips))
	jobs := make(chan int, len(ips))
	for i := range ips {
		jobs <- i
	}
	close(jobs)
	var workers sync.WaitGroup
	for worker := 0; worker < len(ips); worker++ {
		workers.Add(1)
		go func() {
			defer workers.Done()
			for i := range jobs {
				remaining := time.Until(deadline)
				if remaining <= 0 {
					continue
				}
				r := &results[i]
				r.latency, r.ok, r.err, r.sent, r.successes = probe(ips[i], remaining, count)
			}
		}()
	}
	workers.Wait()
	var lastErr error
	// Keep the best partial result as a fallback, but continue trying every
	// resolved address.  A hostname can resolve to an unreachable IPv4 first
	// and a healthy address second; returning the first zero-success sample
	// would regress the old "try all addresses" behavior.
	partialLatency := 0
	partialSent := 0
	partialSuccesses := 0
	partialDetail := ""
	for i, r := range results {
		value := ips[i].String()
		latency, ok, err, sent, successes := r.latency, r.ok, r.err, r.sent, r.successes
		if err != nil {
			lastErr = err
			continue
		}
		if ok {
			return latency, true, value, sent, successes, nil
		}
		// Preserve a partial result even when every packet timed out.  This is
		// useful for distinguishing a complete loss from a resolver failure,
		// while still allowing another resolved address to succeed.
		if sent > 0 {
			if successes > partialSuccesses || (successes == partialSuccesses && sent > partialSent) {
				partialLatency = latency
				partialSent = sent
				partialSuccesses = successes
				partialDetail = value
			}
		}
	}
	if partialSent > 0 {
		return partialLatency, false, partialDetail, partialSent, partialSuccesses, nil
	}
	if lastErr != nil {
		return 0, false, "", count, 0, lastErr
	}
	return 0, false, "timeout", count, 0, nil
}

func nativePingIP(ip net.IP, timeout time.Duration, count int) (int, bool, error) {
	latency, ok, err, _, _ := nativePingIPDetailed(ip, timeout, count)
	return latency, ok, err
}

func nativePingIPDetailed(ip net.IP, timeout time.Duration, count int) (int, bool, error, int, int) {
	return nativePingIPWithPacketConn(ip, timeout, count, net.ListenPacket)
}

func nativePingIPWithPacketConn(ip net.IP, timeout time.Duration, count int, listen func(string, string) (net.PacketConn, error)) (int, bool, error, int, int) {
	if ip == nil {
		return 0, false, fmt.Errorf("invalid ping address"), 0, 0
	}
	ipv4 := ip.To4()
	network, bind, replyType := "ip4:icmp", "0.0.0.0", byte(0)
	if ipv4 == nil {
		network, bind, replyType = "ip6:ipv6-icmp", "::", 129
	} else {
		ip = ipv4
	}
	conn, err := listen(network, bind)
	if err != nil {
		return 0, false, err, 0, 0
	}
	defer conn.Close()
	if err := conn.SetDeadline(time.Now().Add(timeout)); err != nil {
		return 0, false, err, 0, 0
	}
	id := os.Getpid() & 0xffff
	baseSeq := int(time.Now().UnixNano()) & 0xffff
	sentAt := map[int]time.Time{}
	packets := map[int][]byte{}
	for i := 0; i < count; i++ {
		seq := (baseSeq + i) & 0xffff
		packet := buildICMPEchoRequest(8, id, seq)
		if ipv4 == nil {
			// Raw ICMPv6 sockets compute the pseudo-header checksum in the OS.
			packet, err = (&icmp.Message{Type: ipv6.ICMPTypeEchoRequest, Body: &icmp.Echo{ID: id, Seq: seq, Data: packet[8:]}}).Marshal(nil)
			if err != nil {
				return 0, false, err, len(sentAt), 0
			}
		}
		sentAt[seq] = time.Now()
		packets[seq] = packet
		if _, err := conn.WriteTo(packet, &net.IPAddr{IP: ip}); err != nil {
			return 0, false, err, len(sentAt), 0
		}
	}
	buf := make([]byte, 1500)
	totalLatency := 0
	successes := 0
	for {
		n, addr, err := conn.ReadFrom(buf)
		if err != nil {
			break
		}
		if ipAddr, ok := addr.(*net.IPAddr); ok && !ipAddr.IP.Equal(ip) {
			continue
		}
		msg := buf[:n]
		if ipv4 != nil {
			msg = stripIPv4Header(msg)
		}
		if len(msg) < 8 || msg[0] != replyType || msg[1] != 0 {
			continue
		}
		if int(binary.BigEndian.Uint16(msg[4:6])) != id {
			continue
		}
		seq := int(binary.BigEndian.Uint16(msg[6:8]))
		started, ok := sentAt[seq]
		if !ok {
			continue
		}
		// Raw sockets also receive other probes from this process. Match the
		// echoed payload, not just the small shared PID/sequence number space.
		if !bytes.Equal(msg[8:], packets[seq][8:]) {
			continue
		}
		delete(sentAt, seq)
		latency := int(time.Since(started).Milliseconds())
		if latency < 1 {
			latency = 1
		}
		totalLatency += latency
		successes++
		if successes >= count {
			break
		}
	}
	if successes == 0 {
		return 0, false, nil, count, 0
	}
	latency := totalLatency / successes
	if latency < 1 {
		// Millisecond precision cannot represent a local/very fast reply as
		// zero: the panel treats a non-positive latency as an invalid sample.
		latency = 1
	}
	return latency, true, nil, count, successes
}

func buildICMPEchoRequest(typ byte, id int, seq int) []byte {
	payload := make([]byte, 24)
	payload[0] = typ
	binary.BigEndian.PutUint16(payload[4:6], uint16(id))
	binary.BigEndian.PutUint16(payload[6:8], uint16(seq))
	binary.BigEndian.PutUint64(payload[8:16], uint64(time.Now().UnixNano()))
	copy(payload[16:], []byte("forwardx"))
	checksum := icmpChecksum(payload)
	binary.BigEndian.PutUint16(payload[2:4], checksum)
	return payload
}

func stripIPv4Header(packet []byte) []byte {
	if len(packet) < 20 || packet[0]>>4 != 4 {
		return packet
	}
	headerLen := int(packet[0]&0x0f) * 4
	if headerLen < 20 || len(packet) < headerLen+8 {
		return packet
	}
	return packet[headerLen:]
}

func icmpChecksum(data []byte) uint16 {
	sum := uint32(0)
	for i := 0; i+1 < len(data); i += 2 {
		sum += uint32(binary.BigEndian.Uint16(data[i : i+2]))
	}
	if len(data)%2 == 1 {
		sum += uint32(data[len(data)-1]) << 8
	}
	for sum>>16 != 0 {
		sum = (sum & 0xffff) + (sum >> 16)
	}
	return ^uint16(sum)
}

func parsePingLatencyMs(output string) int {
	summaryPatterns := []*regexp.Regexp{
		regexp.MustCompile(`(?i)(?:rtt|round-trip)[^=]*=\s*[0-9]+(?:\.[0-9]+)?/([0-9]+(?:\.[0-9]+)?)`),
		regexp.MustCompile(`(?i)Average\s*=\s*([0-9]+(?:\.[0-9]+)?)\s*ms`),
		regexp.MustCompile(`(?:平均|平均值)[^=：:]*[=：:]\s*([0-9]+(?:\.[0-9]+)?)\s*(?:毫秒|ms)`),
		regexp.MustCompile(`(?i)avg[/=]\s*([0-9]+(?:\.[0-9]+)?)`),
	}
	for _, pattern := range summaryPatterns {
		matches := pattern.FindStringSubmatch(output)
		if len(matches) >= 2 {
			if latency := roundPositiveLatency(matches[1]); latency > 0 {
				return latency
			}
		}
	}
	// Windows commonly prints local replies as "time<1ms" (and Chinese
	// installations as "时间<1ms"). Treat that as the smallest representable
	// latency instead of dropping an otherwise successful reply.
	if regexp.MustCompile(`(?i)(?:time|时间)\s*<\s*1\s*(?:ms|毫秒)`).MatchString(output) {
		return 1
	}
	timePattern := regexp.MustCompile(`(?i)(?:time|时间)[=<]\s*([0-9]+(?:\.[0-9]+)?)\s*(?:ms|毫秒)`)
	timeMatches := timePattern.FindAllStringSubmatch(output, -1)
	if len(timeMatches) > 0 {
		total := 0
		count := 0
		for _, match := range timeMatches {
			if len(match) < 2 {
				continue
			}
			if latency := roundPositiveLatency(match[1]); latency > 0 {
				total += latency
				count++
			}
		}
		if count > 0 {
			return total / count
		}
	}
	patterns := []*regexp.Regexp{
		regexp.MustCompile(`(?i)(?:time|时间)[=<]\s*([0-9]+(?:\.[0-9]+)?)\s*(?:ms|毫秒)`),
	}
	for _, pattern := range patterns {
		matches := pattern.FindStringSubmatch(output)
		if len(matches) < 2 {
			continue
		}
		if latency := roundPositiveLatency(matches[1]); latency > 0 {
			return latency
		}
	}
	return 0
}

// parsePingProbeCounts extracts packet totals from common iputils and Windows
// ping summaries.  A missing summary is treated as an unknown count by the
// caller, which then safely falls back to the requested probe count.
func parsePingProbeCounts(output string, fallback int) (int, int) {
	count := maxProbeCount(fallback)
	text := strings.TrimSpace(output)
	patterns := []*regexp.Regexp{
		regexp.MustCompile(`(?i)(\d+)\s+packets?\s+transmitted,\s*(\d+)\s+(?:packets?\s+)?received`),
		regexp.MustCompile(`(?i)packets?:\s*sent\s*=\s*(\d+),\s*received\s*=\s*(\d+)`),
		regexp.MustCompile(`(?i)packets?\s*[:：]\s*sent\s*[=:：]\s*(\d+)\s*[,，]\s*received\s*[=:：]\s*(\d+)`),
		regexp.MustCompile(`(?:数据包|数据包数)\s*[:：]?\s*(?:已发送|发送)\s*[=:：]\s*(\d+).*?(?:已接收|接收)\s*[=:：]\s*(\d+)`),
		regexp.MustCompile(`(?i)(\d+)\s*(?:个)?(?:数据包|packets?).*?(\d+)\s*(?:个)?(?:已接收|received)`),
	}
	for _, pattern := range patterns {
		matches := pattern.FindStringSubmatch(text)
		if len(matches) < 3 {
			continue
		}
		sent, sentErr := strconv.Atoi(matches[1])
		received, receivedErr := strconv.Atoi(matches[2])
		if sentErr != nil || receivedErr != nil || sent < 1 || received < 0 {
			continue
		}
		return maxProbeCount(sent), minInt(received, sent)
	}
	// Some BusyBox builds and localized Windows ping versions omit the final
	// packet summary but still print one line per reply. Count those reply
	// lines so a valid latency is not incorrectly classified as a total loss.
	replyLines := regexp.MustCompile(`(?im)(?:\btime|时间)\s*(?:[=<]\s*[0-9]+(?:\.[0-9]+)?|<\s*1)\s*(?:ms|毫秒)`).FindAllStringIndex(text, -1)
	if len(replyLines) > 0 {
		return count, minInt(len(replyLines), count)
	}
	return count, 0
}

func roundPositiveLatency(value string) int {
	latencyValue, err := strconv.ParseFloat(value, 64)
	if err != nil || latencyValue <= 0 {
		return 0
	}
	latency := int(latencyValue + 0.5)
	if latency < 1 {
		latency = 1
	}
	return latency
}

func iptablesCounterSnapshot() map[string]trafficCounters {
	counters, _ := iptablesCounterSnapshotWithDiagnostics()
	return counters
}

func iptablesCounterSnapshotWithDiagnostics() (map[string]trafficCounters, trafficDiagnosticsSnapshot) {
	chainCounters := map[string]map[string]uint64{}
	diagnostics := trafficDiagnosticsSnapshot{
		iptablesMarkers:  map[string]bool{},
		ip6tablesMarkers: map[string]bool{},
		nftMarkers:       map[int]bool{},
	}
	parseIptablesCounterSnapshot("iptables", chainCounters, diagnostics.iptablesMarkers)
	parseIptablesCounterSnapshot("ip6tables", chainCounters, diagnostics.ip6tablesMarkers)

	out := map[string]trafficCounters{}
	for marker, byChain := range chainCounters {
		parts := strings.SplitN(marker, ":", 2)
		if len(parts) != 2 {
			continue
		}
		port, direction := parts[0], parts[1]
		maxBytes := uint64(0)
		for _, value := range byChain {
			if value > maxBytes {
				maxBytes = value
			}
		}
		counters := out[port]
		if direction == "in" {
			counters.In = maxBytes
		} else if direction == "out" {
			counters.Out = maxBytes
		} else {
			counters.Connections = maxBytes
		}
		out[port] = counters
	}
	return out, diagnostics
}

func parseIptablesCounterSnapshot(binary string, chainCounters map[string]map[string]uint64, markers map[string]bool) {
	raw, err := commandOutputWithTimeout(5*time.Second, binary, "-t", "mangle", "-nvxL")
	if err != nil {
		return
	}
	markerPattern := regexp.MustCompile(`fwx-stat-([0-9]+):(in|out|conn)`)
	currentChain := ""
	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		if strings.HasPrefix(line, "Chain ") {
			fields := strings.Fields(line)
			if len(fields) >= 2 {
				currentChain = fields[1]
			}
			continue
		}
		match := markerPattern.FindStringSubmatch(line)
		if len(match) < 3 || currentChain == "" {
			continue
		}
		port, direction := match[1], match[2]
		markers[port] = true
		if protocol := nftProcessCounterProtocol(line); protocol != "" {
			markers[port+":"+protocol+":"+direction] = true
		}
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		counterField := 1
		if direction == "conn" {
			counterField = 0
		}
		counterValue, err := strconv.ParseUint(fields[counterField], 10, 64)
		if err != nil {
			continue
		}
		marker := port + ":" + direction
		if chainCounters[marker] == nil {
			chainCounters[marker] = map[string]uint64{}
		}
		chainCounters[marker][currentChain] += counterValue
	}
}

func nftablesCounterSnapshot() map[int]trafficCounters {
	counters, _ := nftablesCounterSnapshotWithDiagnostics()
	return counters
}

func nftablesCounterSnapshotWithDiagnostics() (map[int]trafficCounters, map[int]bool) {
	out := map[int]trafficCounters{}
	markers := map[int]bool{}
	raw, err := commandOutputWithTimeout(5*time.Second, "nft", "-a", "list", "table", "inet", "forwardx")
	if err != nil {
		return out, markers
	}
	commentPattern := regexp.MustCompile(`fwx-rule-([0-9]+)(?::|-)(in|out)`)
	chainPattern := regexp.MustCompile(`^chain\s+(in|out)_([0-9]+)\s+\{`)
	currentLegacyDirection := ""
	currentLegacyRuleID := 0
	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		if match := chainPattern.FindStringSubmatch(line); len(match) >= 3 {
			currentLegacyDirection = match[1]
			currentLegacyRuleID, _ = strconv.Atoi(match[2])
			if currentLegacyRuleID > 0 {
				markers[currentLegacyRuleID] = true
			}
			continue
		}
		if strings.HasPrefix(line, "chain ") {
			currentLegacyDirection = ""
			currentLegacyRuleID = 0
		}
		commentMatch := commentPattern.FindStringSubmatch(line)
		if len(commentMatch) >= 3 {
			ruleID, _ := strconv.Atoi(commentMatch[1])
			if ruleID > 0 {
				markers[ruleID] = true
			}
		}
		bytesValue, ok := nftCounterBytes(line)
		if !ok {
			continue
		}
		if len(commentMatch) >= 3 {
			ruleID, _ := strconv.Atoi(commentMatch[1])
			counters := out[ruleID]
			if commentMatch[2] == "in" {
				counters.In += bytesValue
			} else {
				counters.Out += bytesValue
			}
			out[ruleID] = counters
			continue
		}
		if currentLegacyRuleID > 0 && currentLegacyDirection != "" {
			counters := out[currentLegacyRuleID]
			if currentLegacyDirection == "in" {
				counters.In += bytesValue
			} else {
				counters.Out += bytesValue
			}
			out[currentLegacyRuleID] = counters
		}
	}
	return out, markers
}

func nftProcessCounterSnapshotWithDiagnostics() (map[string]trafficCounters, map[string]bool) {
	out := map[string]trafficCounters{}
	markers := map[string]bool{}
	raw, err := commandOutputWithTimeout(5*time.Second, "nft", "-a", "list", "table", "inet", nftProcessTrafficTable)
	if err != nil {
		return out, markers
	}
	return parseNftProcessCounterSnapshot(string(raw))
}

func parseNftProcessCounterSnapshot(raw string) (map[string]trafficCounters, map[string]bool) {
	out := map[string]trafficCounters{}
	markers := map[string]bool{}
	markerDirections := map[string]uint8{}
	markerPattern := regexp.MustCompile(`fwx-stat-([0-9]+):(in|out|conn)`)
	currentChain := ""
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "chain ") {
			fields := strings.Fields(line)
			currentChain = ""
			if len(fields) >= 2 {
				currentChain = fields[1]
			}
			continue
		}
		match := markerPattern.FindStringSubmatch(line)
		if len(match) < 3 {
			continue
		}
		port, direction := match[1], match[2]
		if ((direction == "in" || direction == "conn") && currentChain != "input") || (direction == "out" && currentChain != "output") {
			continue
		}
		if direction == "conn" && (!strings.Contains(line, "ct state new") || !strings.Contains(line, "ct status != confirmed")) {
			// A broad NEW rule also sees retransmits and unreplied UDP packets.
			// Ignore it so the repair path installs the exact first-packet rule.
			continue
		}
		protocol := nftProcessCounterProtocol(line)
		if protocol == "" {
			continue
		}
		markers[port+":"+protocol+":"+direction] = true
		if direction == "in" {
			markerDirections[port] |= 1
		} else if direction == "out" {
			markerDirections[port] |= 2
		} else {
			markerDirections[port] |= 4
		}
		counters := out[port]
		if direction == "conn" {
			packetsValue, ok := nftCounterPackets(line)
			if !ok {
				continue
			}
			counters.Connections += packetsValue
		} else if direction == "in" {
			bytesValue, ok := nftCounterBytes(line)
			if !ok {
				continue
			}
			counters.In += bytesValue
		} else {
			bytesValue, ok := nftCounterBytes(line)
			if !ok {
				continue
			}
			counters.Out += bytesValue
		}
		out[port] = counters
	}
	for port, directions := range markerDirections {
		markers[port] = directions == 7
	}
	return out, markers
}

func nftProcessCounterProtocol(line string) string {
	for _, field := range strings.Fields(line) {
		if field == "tcp" || field == "udp" {
			return field
		}
	}
	return ""
}

func nftCounterBytes(line string) (uint64, bool) {
	return nftCounterValue(line, "bytes")
}

func nftCounterPackets(line string) (uint64, bool) {
	return nftCounterValue(line, "packets")
}

func nftCounterValue(line string, name string) (uint64, bool) {
	fields := strings.Fields(line)
	for i := 0; i+1 < len(fields); i++ {
		if fields[i] != name {
			continue
		}
		value, err := strconv.ParseUint(fields[i+1], 10, 64)
		if err == nil {
			return value, true
		}
	}
	return 0, false
}

func logTrafficCounterDiagnostic(state localRuleState, counters trafficCounters, din uint64, dout uint64, connections uint64, nftCounters map[int]trafficCounters, diagnostics trafficDiagnosticsSnapshot) {
	if state.RuleID <= 0 || state.Port == "" {
		return
	}
	key := "traffic-diag:" + strconv.Itoa(state.RuleID) + ":" + state.Port
	if !shouldLogAgentReport(key, 5*time.Minute) {
		return
	}
	target := strings.Trim(strings.TrimSpace(state.TargetIP), "[]")
	targetIPv6 := strings.Contains(target, ":")
	iptablesMarker := diagnostics.iptablesMarkers[state.Port]
	ip6tablesMarker := diagnostics.ip6tablesMarkers[state.Port]
	nftMarker := false
	forwardType := strings.ToLower(strings.TrimSpace(state.ForwardType))
	if forwardType == "nftables" {
		nftMarker = diagnostics.nftMarkers[state.RuleID]
	}
	nftProcessMarker := diagnostics.nftProcessMarkers[state.Port]
	_, nftCounter := nftCounters[state.RuleID]
	if counters.In == 0 && counters.Out == 0 && connections > 0 {
		logf("traffic diag missing counters rule=%d port=%s type=%s target=%s:%d targetIPv6=%v counters=0/0 delta=%d/%d conns=%d iptablesMarker=%v ip6tablesMarker=%v nftMarker=%v nftProcessMarker=%v nftCounter=%v hint=traffic-is-flowing-but-counter-rule-did-not-match", state.RuleID, state.Port, state.ForwardType, target, state.TargetPort, targetIPv6, din, dout, connections, iptablesMarker, ip6tablesMarker, nftMarker, nftProcessMarker, nftCounter)
		return
	}
	if agentVerboseLogs && counters.In == 0 && counters.Out == 0 && connections == 0 {
		logf("traffic diag rule=%d port=%s type=%s target=%s:%d targetIPv6=%v counters=0/0 delta=0/0 conns=0 iptablesMarker=%v ip6tablesMarker=%v nftMarker=%v nftProcessMarker=%v nftCounter=%v", state.RuleID, state.Port, state.ForwardType, target, state.TargetPort, targetIPv6, iptablesMarker, ip6tablesMarker, nftMarker, nftProcessMarker, nftCounter)
		return
	}
	if agentVerboseLogs && (din > 0 || dout > 0 || connections > 0 || targetIPv6 || forwardType == "nftables" || forwardType == "iptables") {
		logf("traffic diag rule=%d port=%s type=%s target=%s:%d targetIPv6=%v counters=%d/%d delta=%d/%d conns=%d iptablesMarker=%v ip6tablesMarker=%v nftMarker=%v nftProcessMarker=%v nftCounter=%v", state.RuleID, state.Port, state.ForwardType, target, state.TargetPort, targetIPv6, counters.In, counters.Out, din, dout, connections, iptablesMarker, ip6tablesMarker, nftMarker, nftProcessMarker, nftCounter)
	}
}

func conntrackConnectionsSnapshot(states []localRuleState) (map[string]uint64, map[string]uint64) {
	active := map[string]uint64{}
	totals := map[string]uint64{}
	protocolsByPort := collectableRuleTrafficProtocols(states)
	if len(protocolsByPort) == 0 {
		conntrackFlowMu.Lock()
		conntrackFlowsByPort = map[string]map[string]struct{}{}
		conntrackTotalsByPort = map[string]uint64{}
		conntrackFlowMu.Unlock()
		return active, totals
	}
	baselines := make(map[string]uint64, len(protocolsByPort))
	for port := range protocolsByPort {
		_, _, _, baselines[port] = readPrev(port)
	}
	current, err := readConntrackFlows("/proc/net/nf_conntrack", protocolsByPort)
	if err != nil {
		current, err = readConntrackFlows("/proc/net/ip_conntrack", protocolsByPort)
		if err != nil {
			conntrackFlowMu.Lock()
			for port := range protocolsByPort {
				total, ok := conntrackTotalsByPort[port]
				if !ok {
					total = baselines[port]
					conntrackTotalsByPort[port] = total
				}
				totals[port] = total
			}
			pruneConntrackState(protocolsByPort)
			conntrackFlowMu.Unlock()
			return active, totals
		}
	}
	conntrackFlowMu.Lock()
	active, totals = updateConntrackConnectionTotals(conntrackFlowsByPort, current, conntrackTotalsByPort, baselines, protocolsByPort)
	conntrackFlowsByPort = current
	conntrackTotalsByPort = totals
	conntrackFlowMu.Unlock()
	return active, totals
}

func updateConntrackConnectionTotals(previous, current map[string]map[string]struct{}, existingTotals, baselines map[string]uint64, protocolsByPort map[string]map[string]bool) (map[string]uint64, map[string]uint64) {
	active := make(map[string]uint64, len(protocolsByPort))
	totals := make(map[string]uint64, len(protocolsByPort))
	for port := range protocolsByPort {
		flows := current[port]
		active[port] = uint64(len(flows))
		total, totalInitialized := existingTotals[port]
		if !totalInitialized {
			total = baselines[port]
		}
		previousFlows, initialized := previous[port]
		if initialized {
			for flow := range flows {
				if _, existed := previousFlows[flow]; !existed {
					total++
				}
			}
		}
		totals[port] = total
	}
	return active, totals
}

func pruneConntrackState(protocolsByPort map[string]map[string]bool) {
	for port := range conntrackFlowsByPort {
		if _, keep := protocolsByPort[port]; !keep {
			delete(conntrackFlowsByPort, port)
		}
	}
	for port := range conntrackTotalsByPort {
		if _, keep := protocolsByPort[port]; !keep {
			delete(conntrackTotalsByPort, port)
		}
	}
}

func readConntrackFlows(path string, protocolsByPort map[string]map[string]bool) (map[string]map[string]struct{}, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	return scanConntrackFlows(file, protocolsByPort)
}

// scanConntrackFlows uses the original tuple only. A NAT entry also
// contains a reply tuple; treating every dport in the line as a listener can
// attribute one connection to an unrelated rule whose source port happens to
// match the translated target port.
func scanConntrackFlows(reader io.Reader, protocolsByPort map[string]map[string]bool) (map[string]map[string]struct{}, error) {
	out := make(map[string]map[string]struct{}, len(protocolsByPort))
	for port := range protocolsByPort {
		out[port] = map[string]struct{}{}
	}
	// Only retain matching flow keys. Reading the entire host table and splitting
	// it into lines can require multiple copies of a multi-megabyte snapshot.
	scanner := bufio.NewScanner(reader)
	for scanner.Scan() {
		protocol, sourceIP, targetIP, sourcePort, targetPort, ok := conntrackOriginalTuple(scanner.Text())
		if !ok || !protocolsByPort[targetPort][protocol] {
			continue
		}
		flow := strings.Join([]string{protocol, sourceIP, targetIP, sourcePort, targetPort}, "|")
		out[targetPort][flow] = struct{}{}
	}
	if err := scanner.Err(); err != nil {
		// Never replace the previous counters with a partial snapshot.
		return nil, err
	}
	return out, nil
}

func conntrackOriginalTuple(line string) (protocol, sourceIP, targetIP, sourcePort, targetPort string, ok bool) {
	// /proc uses ASCII whitespace. Stop at the original dport without
	// building a field slice for the reply tuple and counters on every row.
	const whitespace = " \t\r\n\v\f"
	for line != "" {
		line = strings.TrimLeft(line, whitespace)
		field := line
		if i := strings.IndexAny(line, whitespace); i >= 0 {
			field, line = line[:i], line[i:]
		} else {
			line = ""
		}
		if protocol == "" && (field == "tcp" || field == "udp") {
			protocol = field
			continue
		}
		if sourceIP == "" && strings.HasPrefix(field, "src=") {
			sourceIP = strings.TrimPrefix(field, "src=")
			continue
		}
		if sourceIP != "" && targetIP == "" && strings.HasPrefix(field, "dst=") {
			targetIP = strings.TrimPrefix(field, "dst=")
			continue
		}
		if targetIP != "" && sourcePort == "" && strings.HasPrefix(field, "sport=") {
			sourcePort = strings.TrimPrefix(field, "sport=")
			continue
		}
		if sourcePort != "" && strings.HasPrefix(field, "dport=") {
			targetPort = strings.TrimPrefix(field, "dport=")
			break
		}
	}
	ok = protocol != "" && sourceIP != "" && targetIP != "" && sourcePort != "" && targetPort != ""
	return
}

func conntrackConnections(port string) uint64 {
	cmd := fmt.Sprintf(`awk -v p="dport=%s" 'index($0,p" ")>0 {c++} END{print c+0}' /proc/net/nf_conntrack 2>/dev/null`, port)
	out, err := commandOutputWithTimeout(5*time.Second, "sh", "-lc", cmd)
	if err != nil {
		return 0
	}
	v, _ := strconv.ParseUint(strings.TrimSpace(string(out)), 10, 64)
	return v
}

func iptablesBytes(port string, direction string) uint64 {
	counters := iptablesCounterSnapshot()[port]
	if direction == "out" {
		if counters.Out > 0 {
			return counters.Out
		}
	} else if counters.In > 0 {
		return counters.In
	}
	legacyChain := "FWX_IN_" + port
	if direction == "out" {
		legacyChain = "FWX_OUT_" + port
	}
	return iptablesLegacyBytes(legacyChain)
}

func iptablesLegacyBytes(chain string) uint64 {
	parentChains := []string{"PREROUTING", "INPUT", "FORWARD", "OUTPUT", "POSTROUTING"}
	byChain := map[string]uint64{}
	for _, binary := range []string{"iptables", "ip6tables"} {
		for _, parent := range parentChains {
			raw, err := commandOutputWithTimeout(5*time.Second, binary, "-t", "mangle", "-nvxL", parent)
			if err != nil {
				continue
			}
			for _, line := range strings.Split(string(raw), "\n") {
				if !strings.Contains(line, chain) {
					continue
				}
				fields := strings.Fields(line)
				if len(fields) < 2 {
					continue
				}
				value, err := strconv.ParseUint(fields[1], 10, 64)
				if err != nil {
					continue
				}
				byChain[parent] += value
			}
		}
	}
	maxBytes := uint64(0)
	for _, value := range byChain {
		if value > maxBytes {
			maxBytes = value
		}
	}
	return maxBytes
}

func nftablesBytes(ruleID int, port string) (uint64, uint64) {
	in := nftablesRuleBytes("traffic_forward", ruleID, "in")
	out := nftablesRuleBytes("traffic_forward", ruleID, "out")
	if in == 0 {
		in = nftablesRuleBytes("traffic_prerouting", ruleID, "in")
	}
	if out == 0 {
		out = nftablesRuleBytes("traffic_postrouting", ruleID, "out")
	}
	// Older generated nftables rules stored counters in per-rule chains.
	if in == 0 {
		in = nftablesChainBytes("in_" + strconv.Itoa(ruleID))
	}
	if out == 0 {
		out = nftablesChainBytes("out_" + strconv.Itoa(ruleID))
	}
	return in, out
}

func nftablesRuleBytes(chain string, ruleID int, direction string) uint64 {
	colonMarker := fmt.Sprintf("fwx-rule-%d:%s", ruleID, direction)
	dashMarker := fmt.Sprintf("fwx-rule-%d-%s", ruleID, direction)
	cmd := fmt.Sprintf(`nft -a list chain inet forwardx %s 2>/dev/null | awk -v colon=%s -v dash=%s '(index($0, colon) || index($0, dash)) && /counter packets/ {for(i=1;i<=NF;i++) if($i=="bytes") {s+=$(i+1)}} END{print s+0}'`, shellQuote(chain), shellQuote(colonMarker), shellQuote(dashMarker))
	out, err := commandOutputWithTimeout(5*time.Second, "sh", "-lc", cmd)
	if err != nil {
		return 0
	}
	v, _ := strconv.ParseUint(strings.TrimSpace(string(out)), 10, 64)
	return v
}

func nftablesChainBytes(chain string) uint64 {
	cmd := fmt.Sprintf(`nft -a list chain inet forwardx %s 2>/dev/null | awk '/counter packets/ {for(i=1;i<=NF;i++) if($i=="bytes") {s+=$(i+1)}} END{print s+0}'`, shellQuote(chain))
	out, err := commandOutputWithTimeout(5*time.Second, "sh", "-lc", cmd)
	if err != nil {
		return 0
	}
	v, _ := strconv.ParseUint(strings.TrimSpace(string(out)), 10, 64)
	return v
}

func readPrevState(port string) trafficPrevState {
	trafficPrevMu.Lock()
	if cached, ok := trafficPrevCache[port]; ok {
		trafficPrevMu.Unlock()
		return cached
	}
	trafficPrevMu.Unlock()
	raw, err := os.ReadFile(trafficStateDir + "/traffic_" + port + ".prev")
	if err != nil {
		state := trafficPrevState{}
		cacheTrafficPrev(port, state)
		return state
	}
	lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
	if len(lines) < 2 {
		state := trafficPrevState{}
		cacheTrafficPrev(port, state)
		return state
	}
	// 7-line format: ruleID, in, out, conns, connSource, byteSource, byteEpoch.
	// Older 4/5-line baselines remain valid (implicit kernel byte source).
	if len(lines) >= 4 {
		rid, _ := strconv.Atoi(strings.TrimSpace(lines[0]))
		prevIn, _ := strconv.ParseUint(strings.TrimSpace(lines[1]), 10, 64)
		prevOut, _ := strconv.ParseUint(strings.TrimSpace(lines[2]), 10, 64)
		prevConns, _ := strconv.ParseUint(strings.TrimSpace(lines[3]), 10, 64)
		connSource := trafficConnectionSourceConntrack
		if len(lines) >= 5 && validTrafficConnectionSource(strings.TrimSpace(lines[4])) {
			connSource = normalizeTrafficConnectionSource(strings.TrimSpace(lines[4]))
		}
		state := trafficPrevState{ruleID: rid, in: prevIn, out: prevOut, conns: prevConns, connSource: connSource}
		if len(lines) >= 6 {
			state.byteSource = strings.TrimSpace(lines[5])
		}
		if len(lines) >= 7 {
			state.byteEpoch = strings.TrimSpace(lines[6])
		}
		cacheTrafficPrev(port, state)
		return state
	}
	// 3-line legacy format: ruleID, in, out (no conns)
	if len(lines) >= 3 {
		rid, _ := strconv.Atoi(strings.TrimSpace(lines[0]))
		prevIn, _ := strconv.ParseUint(strings.TrimSpace(lines[1]), 10, 64)
		prevOut, _ := strconv.ParseUint(strings.TrimSpace(lines[2]), 10, 64)
		state := trafficPrevState{ruleID: rid, in: prevIn, out: prevOut, connSource: trafficConnectionSourceConntrack}
		cacheTrafficPrev(port, state)
		return state
	}
	// 2-line legacy format: in, out (no ruleID, no conns)
	prevIn, _ := strconv.ParseUint(strings.TrimSpace(lines[0]), 10, 64)
	prevOut, _ := strconv.ParseUint(strings.TrimSpace(lines[1]), 10, 64)
	state := trafficPrevState{in: prevIn, out: prevOut, connSource: trafficConnectionSourceConntrack}
	cacheTrafficPrev(port, state)
	return state
}

func readPrev(port string) (int, uint64, uint64, uint64) {
	state := readPrevState(port)
	return state.ruleID, state.in, state.out, state.conns
}

func writePrev(port string, ruleID int, in, out, conns uint64) {
	_ = writePrevState(port, trafficPrevState{
		ruleID: ruleID, in: in, out: out, conns: conns,
		connSource: trafficConnectionSourceConntrack,
	})
}

func writePrevState(port string, next trafficPrevState) error {
	next.connSource = normalizeTrafficConnectionSource(next.connSource)
	trafficPrevMu.Lock()
	previous, exists := trafficPrevCache[port]
	trafficPrevMu.Unlock()
	if exists && previous == next {
		if isPersistentProcessConnectionSource(next.connSource) {
			clearFreshProcessConnectionCounter(port, next.ruleID)
		}
		return nil
	}
	path := trafficStateDir + "/traffic_" + port + ".prev"
	data := []byte(fmt.Sprintf("%d\n%d\n%d\n%d\n%s\n%s\n%s\n", next.ruleID, next.in, next.out, next.conns, next.connSource, next.byteSource, next.byteEpoch))
	if err := writeTrafficStateFile(path, data, 0644); err != nil {
		return err
	}
	cacheTrafficPrev(port, next)
	if isPersistentProcessConnectionSource(next.connSource) {
		clearFreshProcessConnectionCounter(port, next.ruleID)
	}
	return nil
}

func commitTrafficBaselines(reportSucceeded bool, updates []trafficBaselineUpdate) error {
	if !reportSucceeded {
		return nil
	}
	for _, update := range updates {
		if err := writePrevState(update.port, update.state); err != nil {
			return fmt.Errorf("persist traffic baseline port %s: %w", update.port, err)
		}
	}
	return nil
}

func cacheTrafficPrev(port string, state trafficPrevState) {
	trafficPrevMu.Lock()
	trafficPrevCache[port] = state
	trafficPrevMu.Unlock()
}

func invalidateTrafficPrev(port string) {
	trafficPrevMu.Lock()
	delete(trafficPrevCache, port)
	trafficPrevMu.Unlock()
}

func delta(cur, prev uint64) uint64 {
	if cur >= prev {
		return cur - prev
	}
	return cur
}
