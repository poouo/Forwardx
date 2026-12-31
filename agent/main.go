package main

import (
	"github.com/poouo/Forwardx/shared/protocolguard"

	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"hash/fnv"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"runtime/debug"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

var Version = "2.2.222"
var agentProcessStartedAt = time.Now()
var agentBootID = readAgentBootID()
var runtimeAgentToken atomic.Value
var encryptedResponseReplayMu sync.Mutex
var encryptedResponseReplay = make(map[string]time.Time)
var encryptedResponseClockMu sync.RWMutex
var encryptedResponseClock = make(map[string]time.Duration)

const selfUpgradeLockTimeout = 10 * time.Minute
const encryptedResponseReplayWindow = 5 * time.Minute
const encryptedResponseReplayCacheLimit = 4096
const encryptedResponseClockMaxOffset = 24 * time.Hour
const encryptedResponseClockHeader = "X-ForwardX-Panel-Time"
const iperf3IdleTimeout = 3 * time.Minute
const selfTestIdlePollInterval = 60 * time.Second
const selfTestActivePollInterval = 2 * time.Second
const selfTestActiveWindow = 2 * time.Minute
const publicIPRefreshInterval = time.Minute
const heartbeatStaticReportInterval = 10 * time.Minute
const trafficCollectInterval = 3 * time.Second
const trafficCollectMaxInterval = 30 * time.Second
const countingChainRepairInitialDelay = 2 * time.Second
const countingChainRepairPace = 100 * time.Millisecond
const runtimeActionRefreshInterval = 30 * time.Minute
const agentLogRetention = 72 * time.Hour
const agentLogMaxBytes int64 = 8 * 1024 * 1024
const agentLogTailBytes int64 = 4 * 1024 * 1024
const agentLogMinimumTailBytes int64 = 256 * 1024
const agentLogDirectoryMaxBytes int64 = 64 * 1024 * 1024
const agentLogDirectoryTargetBytes int64 = 48 * 1024 * 1024
const agentLogSizeCheckInterval = 10 * time.Second
const agentLogRetentionCheckInterval = time.Hour
const agentMemoryCacheRetention = 24 * time.Hour
const agentReportLogMaxKeys = 2048
const agentSlowRequestThreshold = 1500 * time.Millisecond
const agentReportLogInterval = 30 * time.Second
const transientAgentCommLogInterval = 5 * time.Minute

// A successful heartbeat is useful when diagnosing a silent Agent, but it
// must not turn the normal heartbeat cadence into a log stream.  Anomalous
// responses use the shorter agentReportLogInterval below.
const agentHeartbeatSummaryLogInterval = 5 * time.Minute
const agentEventStreamReconnectMinDelay = 3 * time.Second
const agentEventStreamReconnectMaxDelay = 30 * time.Second
const agentEventStreamStableResetInterval = 5 * time.Minute
const agentEventStreamInactivityTimeout = 75 * time.Second
const agentEventStreamMaxTokenBytes = 8 * 1024 * 1024
const actionBacklogKeepaliveInterval = 10 * time.Second
const agentPresenceInterval = 5 * time.Second
const agentPresenceMinInterval = 2 * time.Second
const agentPresenceMaxInterval = 5 * time.Second
const agentFullHeartbeatInterval = 5 * time.Minute
const agentIdleHeartbeatIntervalSeconds = 60
const agentInteractiveHeartbeatMaxIntervalSeconds = 3
const agentHeartbeatRetryMinInterval = 5 * time.Second
const agentHeartbeatRetryMaxInterval = 30 * time.Second
const agentHeartbeatRetryLimit = 4
const agentHeartbeatRetryCooldown = time.Minute
const agentMetricsSchedulerResolution = 5 * time.Second
const agentForwardGroupHealthProbeMaxInterval = 30 * time.Second
const actionQueueCapacity = 4096

// 动作 worker 从基础并发起步，积压时自动扩容到上限。空闲 worker 只阻塞等待队列，
// 不消耗 CPU；状态上报由独立批处理器完成，因此 worker 只负责实际转发动作。
var actionWorkerBaseConcurrency = resolveActionWorkerBaseConcurrency()
var actionWorkerConcurrency = resolveActionWorkerMaxConcurrency()
var actionWorkerStartedCount int64

func resolveActionWorkerBaseConcurrency() int {
	cores := runtime.NumCPU()
	workers := cores * 2
	if workers < 8 {
		workers = 8
	}
	if workers > 16 {
		workers = 16
	}
	return workers
}

func resolveActionWorkerMaxConcurrency() int {
	workers := runtime.NumCPU() * 8
	if workers < 16 {
		workers = 16
	}
	if workers > 64 {
		workers = 64
	}
	if workers < actionWorkerBaseConcurrency {
		workers = actionWorkerBaseConcurrency
	}
	return workers
}

const actionQueueBacklogLogThreshold = 50
const actionQueueSlowWaitThreshold = 3 * time.Second
const actionSlowHandleThreshold = 15 * time.Second
const actionShellTimeout = 90 * time.Second
const actionShellSlowThreshold = 5 * time.Second
const shellInlineMaxBytes = 8 * 1024
const protocolGuardUDPIdleTimeout = 2 * time.Minute

// Each UDP session owns a socket, goroutine and maximum-size datagram buffer.
// Bound each rule so a source flood cannot reserve hundreds of megabytes before cleanup.
const protocolGuardUDPMaxSessions = 512

// Protocol guard copies use 32 KiB chunks while UDP packets may be almost
// 64 KiB. Keep the bucket burst large enough for either without allowing an
// unbounded one-time burst when a very high rate is configured.
const protocolGuardRateBurstMin = 64 * 1024
const protocolGuardRateBurstMax = 1024 * 1024
const protocolGuardRateWaitChunk = 16 * 1024

// Protocol-block notifications are advisory: the local Guard already blocks
// the connection. Keep panel reporting bounded when the panel is unavailable
// or a scanner opens many blocked connections at once.
const protocolBlockReportQueueSize = 32
const protocolBlockReportCooldown = 30 * time.Second
const protocolBlockReportStateMaxKeys = 2048
const agentVerboseEnv = "FORWARDX_AGENT_VERBOSE_LOG"

const agentLogDir = "/var/log/forwardx-agent"
const agentLogPath = agentLogDir + "/agent-go.log"
const defaultConfigPath = "/etc/forwardx/agent/config.json"
const legacyConfigPath = "/etc/forwardx-agent/config.json"
const runtimeServiceName = "forwardx-runtime"
const tunnelRuntimeServiceName = "forwardx-tunnel-runtime"
const nginxServiceName = "forwardx-nginx"
const runtimeConfigPath = "/etc/forwardx/runtime/gost.json"
const tunnelRuntimeConfigPath = "/etc/forwardx/runtime/tunnel-gost.json"
const nginxConfigPath = "/etc/forwardx/nginx/nginx.conf"
const mimicConfigDir = "/etc/mimic"
const legacyGostServiceName = "forwardx-gost"
const legacyTunnelServiceName = "forwardx-tunnels"
const legacyGostConfigPath = "/etc/forwardx-gost/config.json"
const legacyTunnelConfigPath = "/etc/forwardx-tunnels/config.json"
const legacyRuntimeConfigPath = "/etc/forwardx-runtime/config.json"
const legacyTunnelRuntimeConfigPath = "/etc/forwardx-tunnel-runtime/config.json"
const desiredStateRecordPath = "/var/lib/forwardx-agent/desired_state_records.json"
const desiredStateVersionPath = "/var/lib/forwardx-agent/desired_state_agent_version"

var upgradeStarted int32
var upgradeStartedAt int64
var fxpMu sync.Mutex
var fxpServers = map[string]*fxpProcess{}
var fxpRuntimeDir = "/run/forwardx-agent"
var fxpControlMu sync.Mutex
var fxpWireGuardRefSequence uint64
var fxpEndpointEventMu sync.Mutex
var fxpEndpointEvents = map[string]fxpEndpointEvent{}
var fxpEndpointLogPattern = regexp.MustCompile(`exit endpoint (unhealthy|recovered|setup) index=[0-9]+ endpoint=([^[:space:]]+)(?: setupMs=([0-9]+))?(?: reason=(.*))?`)

type fxpEndpointEvent struct {
	TunnelID   int    `json:"tunnelId"`
	RuleID     int    `json:"ruleId,omitempty"`
	Role       string `json:"role"`
	Endpoint   string `json:"endpoint"`
	Status     string `json:"status"`
	Message    string `json:"message,omitempty"`
	StartedAt  int64  `json:"startedAt,omitempty"`
	OccurredAt int64  `json:"occurredAt"`
}

func recordFXPEndpointLog(spec fxpSpec, message string) {
	for _, line := range strings.Split(message, "\n") {
		match := fxpEndpointLogPattern.FindStringSubmatch(strings.TrimSpace(line))
		if len(match) < 3 {
			continue
		}
		status := strings.TrimSpace(match[1])
		endpoint := strings.TrimSpace(match[2])
		key := fmt.Sprintf("%s:%d:%d:%s", spec.Role, spec.TunnelID, spec.RuleID, endpoint)
		now := time.Now().UnixMilli()
		fxpEndpointEventMu.Lock()
		previous := fxpEndpointEvents[key]
		startedAt := previous.StartedAt
		if status == "unhealthy" && (previous.Status != "unhealthy" || startedAt <= 0) {
			startedAt = now
		}
		eventMessage := ""
		if status == "setup" && strings.TrimSpace(match[3]) != "" {
			eventMessage = "setupMs=" + strings.TrimSpace(match[3])
		} else if len(match) > 4 {
			eventMessage = compactLogOutput(match[4])
		}
		fxpEndpointEvents[key] = fxpEndpointEvent{
			TunnelID: spec.TunnelID, RuleID: spec.RuleID, Role: spec.Role, Endpoint: endpoint,
			Status: status, Message: eventMessage, StartedAt: startedAt, OccurredAt: now,
		}
		fxpEndpointEventMu.Unlock()
	}
}

func fxpEndpointEventsSnapshot() []fxpEndpointEvent {
	now := time.Now().Add(-30 * time.Minute).UnixMilli()
	fxpEndpointEventMu.Lock()
	defer fxpEndpointEventMu.Unlock()
	result := make([]fxpEndpointEvent, 0, len(fxpEndpointEvents))
	for key, event := range fxpEndpointEvents {
		if event.OccurredAt < now {
			delete(fxpEndpointEvents, key)
			continue
		}
		result = append(result, event)
	}
	return result
}

var protocolGuardMu sync.Mutex
var protocolGuards = map[string]*protocolGuardServer{}
var protocolGuardSyncMu sync.Mutex
var protocolGuardSyncGeneration atomic.Uint64
var protocolGuardSyncWaitMu sync.Mutex
var protocolGuardRateMu sync.Mutex
var protocolGuardRates = map[protocolGuardRateKey]*protocolGuardSharedRateLimiter{}
var failoverControlMu sync.Mutex
var failoverMu sync.Mutex
var failoverProxies = map[string]*failoverProxy{}
var lastTCPingAt time.Time
var tcpingScheduleMu sync.Mutex
var agentMetricsWakeCh = make(chan struct{}, 1)
var agentMetricsForceTCPing atomic.Bool
var agentLogMu sync.Mutex
var agentLogSizePrunedAt time.Time
var agentLogRetentionPrunedAt time.Time
var agentLogMaintenanceOnce sync.Once
var activeConfigPath string
var runtimePanelURL atomic.Value

// Only queue references to the jobs already allocated by actionIngress.
// Keep the full burst capacity without reserving thousands of idle action structs.
var actionQueue = make(chan *actionJob, actionQueueCapacity)
var actionEpochMu sync.Mutex
var latestActionIssuedAt = map[string]int64{}

// latestActionConfigRevision is kept separately so existing tests and legacy
// callers that reset latestActionIssuedAt remain source-compatible.
var latestActionConfigRevision = map[string]int64{}
var desiredRunningRuleMu sync.Mutex
var desiredRunningRulesByPort = map[string]runningRule{}
var desiredRunningRulesByRulePort = map[string]runningRule{}
var iperf3Mu sync.Mutex
var iperf3Server *iperf3Process
var dnsWatchMu sync.Mutex
var dnsWatchSnapshot = map[string][]string{}
var dnsWatchCandidates = map[string]dnsWatchCandidate{}
var dnsWatchRetiredSnapshots = map[string]dnsWatchRetiredSnapshot{}
var pendingDNSChanges []dnsChangeReport
var publicIPMu sync.Mutex
var publicIPv4Cache string
var publicIPv6Cache string
var publicIPCheckedAt time.Time
var publicIPRefreshRunning bool
var publicIPFastRefreshUntil time.Time // Guarded by publicIPMu; bounded post-switch observation.
var lastTrafficCollectAt time.Time
var nextTrafficCollectInterval = trafficCollectInterval
var trafficCollectMu sync.Mutex
var trafficCollectRunning bool
var cpuUsageMu sync.Mutex
var previousCPUTimes cpuTimes
var previousCPUReady bool
var countingChainMu sync.Mutex
var countingChainSignatures = map[string]string{}
var countingChainCheckedAt = map[string]time.Time{}
var countingChainRepairPending = map[string]bool{}
var countingChainRepairCleanup = map[string]bool{}
var countingChainRepairQueue = make(chan *runningRule, actionQueueCapacity)
var countingChainRepairWorkersOnce sync.Once
var runtimeActionMu sync.Mutex
var runtimeActionCache = map[string]runtimeActionState{}
var runtimeProxyLogMu sync.Mutex
var runtimeProxyLogSignatures = map[string]string{}
var dnsWatchHostPattern = regexp.MustCompile(`^[A-Za-z0-9]([A-Za-z0-9\-_.]*[A-Za-z0-9])?$`)
var agentReportLogMu sync.Mutex
var agentReportLogAt = map[string]time.Time{}
var agentMemoryPrunedAt time.Time
var actionPendingCount int64
var runtimeActionEpoch atomic.Uint64
var heartbeatWakeCh = make(chan struct{}, 1)
var heartbeatWakeFromSSE atomic.Bool // SSE 唤醒时置 true；主循环读取后清零
var heartbeatUrgentWakeFromSSE atomic.Bool
var heartbeatForceReconcileWake atomic.Bool
var heartbeatMetricsWake atomic.Bool
var lastMetricsHeartbeatAt atomic.Int64
var presenceNetworkMetricsRequested atomic.Bool
var agentEventStreamConnected atomic.Bool
var agentVerboseLogs = isEnvTruthy(os.Getenv(agentVerboseEnv))
var queuedActionMu sync.Mutex
var queuedActions = map[string]queuedActionReservation{}
var protectedActionPortMu sync.Mutex
var protectedActionPorts = map[string]int{}
var compactAgentReports atomic.Bool
var agentPresenceSupported atomic.Bool
var heartbeatStaticReport heartbeatStaticSnapshot
var mimicEnvironmentMu sync.Mutex
var mimicEnvironmentCached mimicEnvironmentReport
var mimicEnvironmentCheckedAt time.Time
var heartbeatStateMu sync.Mutex
var heartbeatStateCache heartbeatStateSnapshot
var heartbeatStateSignatures = map[string]string{}
var localRuntimeStateMu sync.Mutex
var lastLocalRuntimeStateSignature string
var forceSendLocalRuntimeState = true

// readLocalRuntimeReadiness 的跨心跳缓存。
// TTL 5s：正常心跳间隔 30s，对数据新鲜度无影响；
// 在 SSE 唤醒风暴（churn）期间可消除重复的 ss/systemctl 调用。
const localRuntimeReadinessCacheTTL = 5 * time.Second

var localRuntimeReadinessCacheMu sync.Mutex
var localRuntimeReadinessCacheResult *localRuntimeReadiness
var localRuntimeReadinessCachedAt time.Time
var localRuntimeReadinessCacheInvalid bool

// Closing and replacing this channel broadcasts readiness invalidation to every
// waiter. A buffered single-value channel only wakes one worker and leaves the
// rest waiting for the polling interval.
var managedRuntimeListenReadyMu sync.Mutex
var managedRuntimeListenReadyCh = make(chan struct{})

func managedRuntimeListenReadySignal() <-chan struct{} {
	managedRuntimeListenReadyMu.Lock()
	defer managedRuntimeListenReadyMu.Unlock()
	return managedRuntimeListenReadyCh
}

func broadcastManagedRuntimeListenReady() {
	managedRuntimeListenReadyMu.Lock()
	close(managedRuntimeListenReadyCh)
	managedRuntimeListenReadyCh = make(chan struct{})
	managedRuntimeListenReadyMu.Unlock()
}

type actionJob struct {
	cfg                      Config
	action                   action
	previousRuntime          localActionRuntimeSnapshot
	done                     chan struct{}
	result                   *actionJobResult
	resultOK                 bool
	resultReady              bool
	dependentResultOK        bool
	dependentResultReady     bool
	handoffFinalizedByResult bool
	desiredKey               string
	desiredSignature         string
	enqueuedAt               time.Time
	protectedPort            string
	prerequisites            []<-chan struct{}
	resultPrereqs            []*actionJobResult
	dependentResults         []*actionJobResult
}

type localActionRuntimeSnapshot struct {
	valid        bool
	tunnel       bool
	ruleID       int
	tunnelID     int
	forwardType  string
	protocol     string
	hasProtocol  bool
	handoffState *actionHandoffState
}

type actionHandoffState struct {
	mu                      sync.Mutex
	once                    sync.Once
	commit                  func()
	rollback                func()
	batch                   *actionHandoffBatch
	stoppedSharedServices   []string
	stoppedSharedServiceSet map[string]bool
}

type actionHandoffBatch struct {
	mu              sync.Mutex
	finalizerOnce   sync.Once
	participants    int
	resolved        int
	failed          bool
	cancelled       bool
	cfg             Config
	originals       map[string]fxpSpec
	selectors       []fxpRuntimeSelector
	selectorKeys    map[string]bool
	guardActions    []action
	finalizeForTest func(bool, Config, []fxpSpec, []fxpRuntimeSelector)
}

func newActionHandoffBatch() *actionHandoffBatch {
	return &actionHandoffBatch{
		originals:    map[string]fxpSpec{},
		selectorKeys: map[string]bool{},
	}
}

func (batch *actionHandoffBatch) addParticipant(guards ...action) {
	if batch == nil {
		return
	}
	batch.mu.Lock()
	batch.participants++
	batch.guardActions = append(batch.guardActions, guards...)
	batch.mu.Unlock()
}

func fxpHandoffSelectorKey(selector fxpRuntimeSelector) string {
	return fmt.Sprintf("%s:%d:%d:%d:%s", strings.TrimSpace(selector.role), selector.tunnelID, selector.ruleID, selector.listenPort, normalizeRuntimeProtocol(selector.protocol))
}

func (batch *actionHandoffBatch) registerSelector(selector fxpRuntimeSelector) {
	if batch == nil || !selector.valid() {
		return
	}
	batch.mu.Lock()
	defer batch.mu.Unlock()
	batch.registerSelectorLocked(selector)
}

func (batch *actionHandoffBatch) registerSelectorLocked(selector fxpRuntimeSelector) {
	selectorKey := fxpHandoffSelectorKey(selector)
	if batch.selectorKeys[selectorKey] {
		return
	}
	batch.selectorKeys[selectorKey] = true
	batch.selectors = append(batch.selectors, selector)
}

func (batch *actionHandoffBatch) prepareFXPTransition(cfg Config, originals []fxpSpec, selector fxpRuntimeSelector) bool {
	if batch == nil {
		return false
	}
	batch.mu.Lock()
	defer batch.mu.Unlock()
	batch.cfg = cfg
	batch.registerSelectorLocked(selector)
	for _, original := range originals {
		original = normalizeFXPSpec(original)
		id := fxpServerID(original)
		if _, exists := batch.originals[id]; exists {
			continue
		}
		if err := persistFXPSpec(original); err != nil {
			logf("fxp handoff batch recovery snapshot write failed runtime=%s: %v", id, err)
			return false
		}
		batch.originals[id] = original
	}
	return true
}

func (batch *actionHandoffBatch) resolve(ok bool) {
	if batch == nil {
		return
	}
	batch.mu.Lock()
	if batch.resolved >= batch.participants {
		batch.mu.Unlock()
		return
	}
	batch.resolved++
	if !ok {
		batch.failed = true
	}
	ready := batch.participants > 0 && batch.resolved == batch.participants
	failed := batch.failed
	cfg := batch.cfg
	originals := make([]fxpSpec, 0, len(batch.originals))
	for _, original := range batch.originals {
		originals = append(originals, original)
	}
	sort.Slice(originals, func(i, j int) bool {
		return fxpServerID(originals[i]) < fxpServerID(originals[j])
	})
	selectors := append([]fxpRuntimeSelector(nil), batch.selectors...)
	guardActions := append([]action(nil), batch.guardActions...)
	finalizeForTest := batch.finalizeForTest
	batch.mu.Unlock()
	if !ready {
		return
	}
	batch.finalizerOnce.Do(func() {
		unlock := acquireActionSerialLocks(actionSerialKeysForActions(guardActions))
		if unlock != nil {
			defer unlock()
		}
		for _, guard := range guardActions {
			if !isOlderAction(guard, false) {
				continue
			}
			batch.mu.Lock()
			batch.cancelled = true
			batch.mu.Unlock()
			logf("fxp handoff batch finalization cancelled by newer desired state %s", actionLogSummary(guard))
			return
		}
		if finalizeForTest != nil {
			finalizeForTest(!failed, cfg, originals, selectors)
			return
		}
		if !failed {
			commitFXPHandoffBatchPersistence(originals, selectors)
			return
		}
		fxpControlMu.Lock()
		defer fxpControlMu.Unlock()
		restoreFXPHandoffOriginalsLocked(cfg, originals)
	})
}

func (state *actionHandoffState) attachBatch(batch *actionHandoffBatch) {
	if state == nil || batch == nil {
		return
	}
	state.mu.Lock()
	state.batch = batch
	state.mu.Unlock()
}

func (state *actionHandoffState) handoffBatch() *actionHandoffBatch {
	if state == nil {
		return nil
	}
	state.mu.Lock()
	defer state.mu.Unlock()
	return state.batch
}

func (state *actionHandoffState) setFinalizers(commit, rollback func()) {
	if state == nil {
		return
	}
	state.mu.Lock()
	state.commit = commit
	state.rollback = rollback
	state.mu.Unlock()
}

func (state *actionHandoffState) managesFXPPersistence() bool {
	if state == nil {
		return false
	}
	state.mu.Lock()
	defer state.mu.Unlock()
	return state.batch != nil || state.commit != nil || state.rollback != nil
}

func (state *actionHandoffState) registerStoppedSharedService(name string) bool {
	if state == nil {
		return false
	}
	name = sanitizeServiceName(name)
	if name == "" {
		return false
	}
	state.mu.Lock()
	defer state.mu.Unlock()
	if state.stoppedSharedServiceSet == nil {
		state.stoppedSharedServiceSet = map[string]bool{}
	}
	if state.stoppedSharedServiceSet[name] {
		return false
	}
	state.stoppedSharedServiceSet[name] = true
	state.stoppedSharedServices = append(state.stoppedSharedServices, name)
	return true
}

func (state *actionHandoffState) runCommit() {
	if state == nil {
		return
	}
	state.mu.Lock()
	commit := state.commit
	batch := state.batch
	state.mu.Unlock()
	state.once.Do(func() {
		if batch != nil {
			batch.resolve(true)
			return
		}
		if commit != nil {
			commit()
		}
	})
}

func (state *actionHandoffState) finish() {
	if state == nil {
		return
	}
	state.mu.Lock()
	batch := state.batch
	state.mu.Unlock()
	state.once.Do(func() {
		if batch != nil {
			batch.resolve(true)
		}
	})
}

func (state *actionHandoffState) cancel() {
	if state == nil {
		return
	}
	state.once.Do(func() {})
}

func (state *actionHandoffState) runRollback() {
	if state == nil {
		return
	}
	state.mu.Lock()
	rollback := state.rollback
	batch := state.batch
	stoppedSharedServices := append([]string(nil), state.stoppedSharedServices...)
	state.mu.Unlock()
	state.once.Do(func() {
		if batch != nil {
			batch.resolve(false)
		} else if rollback != nil {
			rollback()
		}
		for _, service := range stoppedSharedServices {
			restartManagedServiceProcessForHandoff(service)
		}
		if len(stoppedSharedServices) > 0 {
			invalidateLocalRuntimeReadinessCache()
			requestLocalRuntimeStateUpload()
		}
	})
}

type actionJobResult struct {
	done            chan struct{}
	once            sync.Once
	ok              atomic.Bool
	finalizerMu     sync.Mutex
	finalizerOnce   sync.Once
	dependentCount  int
	dependentFailed bool
	commitFn        func()
	rollbackFn      func()
}

func newActionJobResult() *actionJobResult {
	return &actionJobResult{done: make(chan struct{})}
}

func (result *actionJobResult) complete(ok bool) {
	if result == nil {
		return
	}
	result.once.Do(func() {
		result.ok.Store(ok)
		close(result.done)
	})
}

func (result *actionJobResult) wait() bool {
	if result == nil {
		return true
	}
	<-result.done
	return result.ok.Load()
}

func (result *actionJobResult) setFinalizers(commit, rollback func()) {
	if result == nil {
		return
	}
	result.finalizerMu.Lock()
	result.commitFn = commit
	result.rollbackFn = rollback
	result.finalizerMu.Unlock()
}

func (result *actionJobResult) addDependent() {
	if result == nil {
		return
	}
	result.finalizerMu.Lock()
	result.dependentCount++
	result.finalizerMu.Unlock()
}

func (result *actionJobResult) hasDependents() bool {
	if result == nil {
		return false
	}
	result.finalizerMu.Lock()
	defer result.finalizerMu.Unlock()
	return result.dependentCount > 0
}

func (result *actionJobResult) resolveDependent(ok bool) {
	if result == nil {
		return
	}
	result.finalizerMu.Lock()
	if result.dependentCount <= 0 {
		result.finalizerMu.Unlock()
		return
	}
	if !ok {
		result.dependentFailed = true
	}
	result.dependentCount--
	ready := result.dependentCount == 0
	failed := result.dependentFailed
	commit := result.commitFn
	rollback := result.rollbackFn
	result.finalizerMu.Unlock()
	if !ready {
		return
	}
	result.finalizerOnce.Do(func() {
		if failed {
			if rollback != nil {
				rollback()
			}
			return
		}
		if commit != nil {
			commit()
		}
	})
}

func (result *actionJobResult) rollback() {
	if result == nil {
		return
	}
	result.finalizerMu.Lock()
	rollback := result.rollbackFn
	result.finalizerMu.Unlock()
	result.finalizerOnce.Do(func() {
		if rollback != nil {
			rollback()
		}
	})
}

type heartbeatStaticSnapshot struct {
	PrimaryIP               string
	IPv4                    string
	IPv6                    string
	DefaultNetworkInterface string
	CPUInfo                 string
	MemoryTotal             uint64
	SwapTotal               uint64
	DiskTotal               uint64
	Version                 string
	ReportedAt              time.Time
	Initialized             bool
}

type mimicEnvironmentReport struct {
	Available    bool   `json:"available"`
	CommandReady bool   `json:"commandReady"`
	ModuleReady  bool   `json:"moduleReady"`
	Version      string `json:"version,omitempty"`
	Status       string `json:"status"`
	Message      string `json:"message,omitempty"`
}

type runtimeActionState struct {
	Signature string
	CheckedAt time.Time
	Success   bool
}

type Config struct {
	PanelURL                  string `json:"panelUrl"`
	Token                     string `json:"token"`
	Interval                  int    `json:"interval"`
	ProxyURL                  string `json:"proxyUrl,omitempty"`
	MigrationFallbackPanelURL string `json:"migrationFallbackPanelUrl,omitempty"`
	PanelMigrationID          string `json:"panelMigrationId,omitempty"`
	PanelMigrationStartedAt   int64  `json:"panelMigrationStartedAt,omitempty"`
}

type envelope struct {
	V   int    `json:"v"`
	IV  string `json:"iv"`
	CT  string `json:"ct"`
	MAC string `json:"mac"`
	TS  int64  `json:"ts"`
}

type panelErrorResp struct {
	Error   string `json:"error"`
	Message string `json:"message"`
	Hint    string `json:"hint"`
}

type agentHTTPStatusError struct {
	StatusCode int
	Status     string
	Detail     string
}

func (e agentHTTPStatusError) Error() string {
	if strings.TrimSpace(e.Detail) == "" {
		return e.Status
	}
	return e.Status + ": " + e.Detail
}

type heartbeatResp struct {
	TrafficShutdownCheck    bool                     `json:"trafficShutdownCheck,omitempty"`
	Actions                 []action                 `json:"actions"`
	DesiredState            *desiredState            `json:"desiredState,omitempty"`
	SelfTests               []selfTest               `json:"selfTests"`
	RunningRules            []runningRule            `json:"runningRules"`
	RuleLatencyProbes       []ruleLatencyProbe       `json:"ruleLatencyProbes"`
	TunnelProbes            []tunnelProbe            `json:"tunnelProbes"`
	ForwardGroupProbes      []forwardGroupProbe      `json:"forwardGroupProbes"`
	HostProbeServices       []hostProbeServiceProbe  `json:"hostProbeServices"`
	GuardRules              []guardRule              `json:"guardRules"`
	DNSWatch                []dnsWatchItem           `json:"dnsWatch"`
	LookingGlassTests       []lookingGlassTask       `json:"lookingGlassTests"`
	Iperf3Tasks             []iperf3Task             `json:"iperf3Tasks"`
	LinkSpeedTasks          []linkSpeedTask          `json:"linkSpeedTasks"`
	StreamUnlockTests       []streamUnlockTask       `json:"streamUnlockTests"`
	IPSwitchTasks           []ipSwitchTask           `json:"ipSwitchTasks"`
	PluginTasks             []pluginAgentTask        `json:"pluginTasks"`
	AgentUpgrade            *agentUpgrade            `json:"agentUpgrade"`
	StateSignatures         map[string]string        `json:"stateSignatures,omitempty"`
	RequestLocalState       bool                     `json:"requestLocalState,omitempty"`
	PanelURL                string                   `json:"panelUrl"`
	ForceTCPing             bool                     `json:"forceTcping"`
	NextInterval            int                      `json:"nextInterval"`
	CompactReports          bool                     `json:"compactReports"`
	PanelMigration          *panelMigrationDirective `json:"panelMigration,omitempty"`
	Presence                bool                     `json:"presence,omitempty"`
	PresenceSupported       bool                     `json:"presenceSupported,omitempty"`
	ReconciliationCoalesced bool                     `json:"reconciliationCoalesced,omitempty"`
	NextPresenceInterval    int                      `json:"nextPresenceInterval,omitempty"`
	MetricsOnly             bool                     `json:"metricsOnly,omitempty"`
	RefreshMetrics          bool                     `json:"refreshMetrics,omitempty"`
	TrafficReportInterval   int                      `json:"trafficReportInterval,omitempty"`
}

type heartbeatResult struct {
	NextInterval            int
	ReconciliationCoalesced bool
	MetricsOnly             bool
}

type panelMigrationDirective struct {
	ID               string `json:"id"`
	State            string `json:"state"`
	TargetPanelURL   string `json:"targetPanelUrl,omitempty"`
	FallbackPanelURL string `json:"fallbackPanelUrl,omitempty"`
	StartedAt        int64  `json:"startedAt,omitempty"`
}

type heartbeatStateSnapshot struct {
	RunningRules       []runningRule
	RuleLatencyProbes  []ruleLatencyProbe
	TunnelProbes       []tunnelProbe
	ForwardGroupProbes []forwardGroupProbe
	HostProbeServices  []hostProbeServiceProbe
	GuardRules         []guardRule
	DNSWatch           []dnsWatchItem
}

type localRuntimeStatePayload struct {
	Rules    []localRuntimeRuleState    `json:"rules,omitempty"`
	Tunnels  []localRuntimeTunnelState  `json:"tunnels,omitempty"`
	Services []localRuntimeServiceState `json:"services,omitempty"`
}

type localRuntimeRuleState struct {
	ListenFamily     string `json:"listenFamily,omitempty"`
	Port             int    `json:"port"`
	RuleID           int    `json:"ruleId"`
	TunnelID         int    `json:"tunnelId,omitempty"`
	ForwardType      string `json:"forwardType"`
	TargetIP         string `json:"targetIp,omitempty"`
	TargetPort       int    `json:"targetPort,omitempty"`
	Protocol         string `json:"protocol,omitempty"`
	TransportVersion string `json:"transportVersion,omitempty"`
	Ready            bool   `json:"ready"`
}

type localRuntimeTunnelState struct {
	Port             int    `json:"port"`
	TunnelID         int    `json:"tunnelId"`
	ForwardType      string `json:"forwardType"`
	TransportVersion string `json:"transportVersion,omitempty"`
	Ready            bool   `json:"ready"`
}

type localRuntimeServiceState struct {
	Name            string `json:"name"`
	Active          bool   `json:"active"`
	HasWork         bool   `json:"hasWork"`
	Status          string `json:"status,omitempty"`
	Message         string `json:"message,omitempty"`
	HooksReady      *bool  `json:"hooksReady,omitempty"`
	ConnectionState string `json:"connectionState,omitempty"`
}

type localRuntimeReadiness struct {
	runtimePorts               map[int]bool
	gostRuntimePorts           map[int]bool
	tunnelRuntimePorts         map[int]bool
	nginxRuntimePorts          map[int]bool
	gostRuntimePortProtocols   map[int]map[string]bool
	tunnelRuntimePortProtocols map[int]map[string]bool
	nginxRuntimePortProtocols  map[int]map[string]bool
	gostRuntimeReady           bool
	tunnelRuntimeReady         bool
	nginxRuntimeReady          bool
	sharedRuntimeReady         bool
	serviceStates              []localRuntimeServiceState
	serviceActiveCache         map[string]bool
	kernelSnapshot             *kernelForwardSnapshot
	listenSnapshot             *runtimeListenSnapshot
}

func heartbeatStateSignaturePayload() map[string]string {
	heartbeatStateMu.Lock()
	defer heartbeatStateMu.Unlock()
	if len(heartbeatStateSignatures) == 0 {
		return nil
	}
	out := make(map[string]string, len(heartbeatStateSignatures))
	for key, value := range heartbeatStateSignatures {
		if strings.TrimSpace(value) != "" {
			out[key] = value
		}
	}
	return out
}

func applyHeartbeatState(resp heartbeatResp) heartbeatStateSnapshot {
	heartbeatStateMu.Lock()
	defer heartbeatStateMu.Unlock()
	hasStateSignature := func(name string) bool {
		return strings.TrimSpace(resp.StateSignatures[name]) != ""
	}
	if resp.RunningRules != nil {
		heartbeatStateCache.RunningRules = append([]runningRule(nil), resp.RunningRules...)
		if !hasStateSignature("runningRules") {
			delete(heartbeatStateSignatures, "runningRules")
		}
	}
	if resp.RuleLatencyProbes != nil {
		heartbeatStateCache.RuleLatencyProbes = append([]ruleLatencyProbe(nil), resp.RuleLatencyProbes...)
		if !hasStateSignature("ruleLatencyProbes") {
			delete(heartbeatStateSignatures, "ruleLatencyProbes")
		}
	}
	if resp.TunnelProbes != nil {
		heartbeatStateCache.TunnelProbes = append([]tunnelProbe(nil), resp.TunnelProbes...)
		if !hasStateSignature("tunnelProbes") {
			delete(heartbeatStateSignatures, "tunnelProbes")
		}
	}
	if resp.ForwardGroupProbes != nil {
		heartbeatStateCache.ForwardGroupProbes = append([]forwardGroupProbe(nil), resp.ForwardGroupProbes...)
		if !hasStateSignature("forwardGroupProbes") {
			delete(heartbeatStateSignatures, "forwardGroupProbes")
		}
	}
	if resp.HostProbeServices != nil {
		heartbeatStateCache.HostProbeServices = append([]hostProbeServiceProbe(nil), resp.HostProbeServices...)
		if !hasStateSignature("hostProbeServices") {
			delete(heartbeatStateSignatures, "hostProbeServices")
		}
	}
	if resp.GuardRules != nil {
		heartbeatStateCache.GuardRules = append([]guardRule(nil), resp.GuardRules...)
		if !hasStateSignature("guardRules") {
			delete(heartbeatStateSignatures, "guardRules")
		}
	}
	if resp.DNSWatch != nil {
		heartbeatStateCache.DNSWatch = append([]dnsWatchItem(nil), resp.DNSWatch...)
		if !hasStateSignature("dnsWatch") {
			delete(heartbeatStateSignatures, "dnsWatch")
		}
	}
	if len(resp.StateSignatures) > 0 {
		for key, value := range resp.StateSignatures {
			if strings.TrimSpace(value) != "" {
				heartbeatStateSignatures[key] = value
			}
		}
	}
	return heartbeatStateSnapshot{
		RunningRules:       append([]runningRule(nil), heartbeatStateCache.RunningRules...),
		RuleLatencyProbes:  append([]ruleLatencyProbe(nil), heartbeatStateCache.RuleLatencyProbes...),
		TunnelProbes:       append([]tunnelProbe(nil), heartbeatStateCache.TunnelProbes...),
		ForwardGroupProbes: append([]forwardGroupProbe(nil), heartbeatStateCache.ForwardGroupProbes...),
		HostProbeServices:  append([]hostProbeServiceProbe(nil), heartbeatStateCache.HostProbeServices...),
		GuardRules:         append([]guardRule(nil), heartbeatStateCache.GuardRules...),
		DNSWatch:           append([]dnsWatchItem(nil), heartbeatStateCache.DNSWatch...),
	}
}

func readLocalRuntimeReadiness() localRuntimeReadiness {
	readiness := localRuntimeReadiness{
		runtimePorts:               map[int]bool{},
		gostRuntimePorts:           map[int]bool{},
		tunnelRuntimePorts:         map[int]bool{},
		nginxRuntimePorts:          map[int]bool{},
		gostRuntimePortProtocols:   map[int]map[string]bool{},
		tunnelRuntimePortProtocols: map[int]map[string]bool{},
		nginxRuntimePortProtocols:  map[int]map[string]bool{},
		gostRuntimeReady:           true,
		tunnelRuntimeReady:         true,
		nginxRuntimeReady:          true,
		sharedRuntimeReady:         true,
		serviceActiveCache:         map[string]bool{},
		kernelSnapshot:             newKernelForwardSnapshot(),
		listenSnapshot:             newRuntimeListenSnapshot(),
	}
	configs := []struct {
		path    string
		service string
		kind    string
	}{
		{runtimeConfigPath, runtimeServiceName, "gost"},
		{tunnelRuntimeConfigPath, tunnelRuntimeServiceName, "tunnel-gost"},
		{nginxConfigPath, nginxServiceName, "nginx"},
	}
	for _, cfg := range configs {
		var listens []runtimeListenConfig
		var ok bool
		if cfg.kind == "nginx" {
			listens, ok = nginxRuntimeListenConfigs(cfg.path)
		} else {
			listens, ok = readGostRuntimeServiceListens(cfg.path)
		}
		hasWork := ok && len(listens) > 0
		if !ok {
			if _, statErr := os.Stat(cfg.path); statErr == nil && shouldLogAgentReport("runtime-config-unreadable:"+cfg.kind, agentReportLogInterval) {
				logf("runtime readiness config unreadable kind=%s service=%s path=%s", cfg.kind, cfg.service, cfg.path)
			}
		} else if len(listens) == 0 && shouldLogAgentReport("runtime-config-empty:"+cfg.kind, 5*time.Minute) {
			// An empty managed config is valid when no rules use this runtime. It is
			// recorded at a low rate because it helps distinguish an idle runtime
			// from a malformed or truncated config during support investigations.
			logf("runtime readiness config empty kind=%s service=%s path=%s", cfg.kind, cfg.service, cfg.path)
		}
		for _, listen := range listens {
			if port := addrPort(listen.Addr); port > 0 {
				readiness.runtimePorts[port] = true
				protocol := normalizeRuntimeProtocol(listen.Protocol)
				switch cfg.kind {
				case "nginx":
					readiness.nginxRuntimePorts[port] = true
					addRuntimePortProtocol(readiness.nginxRuntimePortProtocols, port, protocol)
				case "tunnel-gost":
					readiness.tunnelRuntimePorts[port] = true
					addRuntimePortProtocol(readiness.tunnelRuntimePortProtocols, port, protocol)
				default:
					readiness.gostRuntimePorts[port] = true
					addRuntimePortProtocol(readiness.gostRuntimePortProtocols, port, protocol)
				}
			}
		}
		active := false
		if hasWork {
			active = managedServiceActive(cfg.service)
		}
		readiness.serviceActiveCache[cfg.service] = active
		if hasWork && !active {
			if shouldLogAgentReport("runtime-service-inactive:"+cfg.kind, agentReportLogInterval) {
				logf("runtime readiness service inactive kind=%s service=%s listeners=%d path=%s", cfg.kind, cfg.service, len(listens), cfg.path)
			}
			readiness.sharedRuntimeReady = false
			switch cfg.kind {
			case "nginx":
				readiness.nginxRuntimeReady = false
			case "tunnel-gost":
				readiness.tunnelRuntimeReady = false
			default:
				readiness.gostRuntimeReady = false
			}
		}
		readiness.serviceStates = append(readiness.serviceStates, localRuntimeServiceState{
			Name:    cfg.service,
			Active:  active,
			HasWork: hasWork,
		})
	}
	mimicServices := managedMimicServicesFromLocalConfig()
	restoreUnusedMimicNetworkCompatibility()
	for _, service := range mimicServices {
		report := mimicRuntimeServiceReportFor(service)
		active := report.Active
		readiness.serviceActiveCache[service] = active
		readiness.serviceStates = append(readiness.serviceStates, report)
	}
	return readiness
}

// readLocalRuntimeReadinessCached 返回带 TTL 缓存的 readLocalRuntimeReadiness 结果。
// 相同 TTL 窗口内多次调用（SSE 唤醒风暴、primeDesiredRuntimeReadyCacheForActions）
// 只产生一次 ss/systemctl/config 读取。
// 调用 invalidateLocalRuntimeReadinessCache() 可提前失效（如 action 执行完毕后）。
func readLocalRuntimeReadinessCached() localRuntimeReadiness {
	localRuntimeReadinessCacheMu.Lock()
	defer localRuntimeReadinessCacheMu.Unlock()
	if !localRuntimeReadinessCacheInvalid &&
		localRuntimeReadinessCacheResult != nil &&
		time.Since(localRuntimeReadinessCachedAt) < localRuntimeReadinessCacheTTL {
		return *localRuntimeReadinessCacheResult
	}
	r := readLocalRuntimeReadiness()
	localRuntimeReadinessCacheResult = &r
	localRuntimeReadinessCachedAt = time.Now()
	localRuntimeReadinessCacheInvalid = false
	return r
}

func invalidateLocalRuntimeReadinessCache() {
	localRuntimeReadinessCacheMu.Lock()
	localRuntimeReadinessCacheInvalid = true
	localRuntimeReadinessCacheMu.Unlock()
	desiredRuntimeReadyMu.Lock()
	desiredNginxRuntimeReadyCache = map[string]desiredRuntimeReadyCacheEntry{}
	desiredGostRuntimeReadyCache = map[string]desiredRuntimeReadyCacheEntry{}
	desiredRuntimeReadyMu.Unlock()
	broadcastManagedRuntimeListenReady()
}

func (r *localRuntimeReadiness) managedServiceActiveCached(name string) bool {
	name = sanitizeServiceName(name)
	if name == "" {
		return false
	}
	// Workers share this snapshot. Only mutate the synchronized TTL cache.
	if active, ok := r.serviceActiveCache[name]; ok {
		return active
	}
	return managedServiceActive(name)
}

func addRuntimePortProtocol(ports map[int]map[string]bool, port int, protocol string) {
	if ports == nil || port <= 0 {
		return
	}
	protocol = normalizeRuntimeProtocol(protocol)
	if ports[port] == nil {
		ports[port] = map[string]bool{}
	}
	for _, proto := range runtimeProtocols(protocol) {
		ports[port][proto] = true
	}
}

func runtimePortProtocolConfigured(ports map[int]map[string]bool, port int, protocol string) bool {
	if ports == nil || port <= 0 {
		return false
	}
	configured := ports[port]
	if len(configured) == 0 {
		return false
	}
	for _, proto := range runtimeProtocols(protocol) {
		if !configured[proto] && !configured["both"] {
			return false
		}
	}
	return true
}

func (r *localRuntimeReadiness) gostReadyForPort(port int, protocol string) bool {
	if r == nil || port <= 0 {
		return false
	}
	return r.gostMainReadyForPort(port, protocol) || r.gostTunnelReadyForPort(port, protocol)
}

func (r *localRuntimeReadiness) gostMainReadyForPort(port int, protocol string) bool {
	if r == nil || port <= 0 {
		return false
	}
	// runtimeServiceName ("forwardx-runtime") is the actual binary; Linux ss(8)
	// truncates comm to 15 chars so it appears as "forwardx-runtim" in ss output.
	// Keep "gost" for environments that still run the upstream gost binary directly.
	runtimeNeedles := []string{"gost", "forwardx-runt"}
	return r.gostRuntimeReady &&
		r.gostRuntimePorts[port] &&
		runtimePortProtocolConfigured(r.gostRuntimePortProtocols, port, protocol) &&
		runtimeListenPortReady(r.listenSnapshot, port, protocol, runtimeNeedles)
}

func (r *localRuntimeReadiness) gostTunnelReadyForPort(port int, protocol string) bool {
	if r == nil || port <= 0 {
		return false
	}
	runtimeNeedles := []string{"gost", "forwardx-runt"}
	return r.tunnelRuntimeReady &&
		r.tunnelRuntimePorts[port] &&
		runtimePortProtocolConfigured(r.tunnelRuntimePortProtocols, port, protocol) &&
		runtimeListenPortReady(r.listenSnapshot, port, protocol, runtimeNeedles)
}

// Prefer the runtime family that owns the action. Falling back only when the
// preferred config does not declare the port keeps rolling upgrades compatible,
// while preventing a stale duplicate in the other config from marking a healthy
// TLS listener as failed.
func (r *localRuntimeReadiness) gostReadyForPortInScope(port int, protocol string, scope string) bool {
	if r == nil || port <= 0 {
		return false
	}
	switch strings.TrimSpace(scope) {
	case desiredGostTunnelRuntimeScope:
		if r.tunnelRuntimePorts[port] {
			return r.gostTunnelReadyForPort(port, protocol)
		}
		return r.gostMainReadyForPort(port, protocol)
	default:
		if r.gostRuntimePorts[port] {
			return r.gostMainReadyForPort(port, protocol)
		}
		return r.gostTunnelReadyForPort(port, protocol)
	}
}

func (r *localRuntimeReadiness) nginxReadyForPort(port int, protocol string) bool {
	if r == nil || port <= 0 {
		return false
	}
	return r.nginxRuntimeReady &&
		r.nginxRuntimePorts[port] &&
		runtimePortProtocolConfigured(r.nginxRuntimePortProtocols, port, protocol) &&
		runtimeListenPortReady(r.listenSnapshot, port, protocol, []string{"nginx"})
}

func addrPort(addr string) int {
	text := strings.TrimSpace(addr)
	if text == "" {
		return 0
	}
	if idx := strings.LastIndex(text, "://"); idx >= 0 {
		text = text[idx+3:]
	}
	_, rawPort, err := net.SplitHostPort(text)
	if err != nil {
		idx := strings.LastIndex(text, ":")
		if idx < 0 || idx >= len(text)-1 {
			return 0
		}
		rawPort = text[idx+1:]
	}
	port, err := strconv.Atoi(strings.Trim(strings.TrimSpace(rawPort), "[]"))
	if err != nil || port <= 0 || port > 65535 {
		return 0
	}
	return port
}

func localRuleManagedServiceGroups(forwardType string, port int, protocol string) [][]string {
	if port <= 0 {
		return nil
	}
	portText := strconv.Itoa(port)
	normalizedProtocol := normalizeRuntimeProtocol(protocol)
	switch strings.TrimSpace(forwardType) {
	case "realm":
		alternatives := []string{"forwardx-realm-" + normalizedProtocol + "-" + portText}
		if normalizedProtocol != "udp" {
			alternatives = append(alternatives, "forwardx-realm-"+portText)
		}
		return [][]string{alternatives}
	case "socat":
		if normalizedProtocol == "both" {
			return [][]string{
				{"forwardx-socat-tcp-" + portText},
				{"forwardx-socat-udp-" + portText},
			}
		}
		alternatives := []string{"forwardx-socat-" + normalizedProtocol + "-" + portText}
		if normalizedProtocol != "udp" {
			alternatives = append(alternatives, "forwardx-socat-"+portText)
		}
		return [][]string{alternatives}
	default:
		return nil
	}
}

func managedServiceGroupsActiveCached(readiness *localRuntimeReadiness, groups [][]string) bool {
	if readiness == nil || len(groups) == 0 {
		return false
	}
	for _, alternatives := range groups {
		active := false
		for _, name := range alternatives {
			if readiness.managedServiceActiveCached(name) {
				active = true
				break
			}
		}
		if !active {
			return false
		}
	}
	return true
}

func managedRuleListenProcessNeedles(forwardType string) []string {
	switch strings.TrimSpace(forwardType) {
	case "realm":
		return []string{"realm"}
	case "socat":
		return []string{"socat"}
	default:
		return nil
	}
}

func managedRuleServiceListenReady(forwardType string, port int, protocol string, readiness *localRuntimeReadiness) bool {
	groups := localRuleManagedServiceGroups(forwardType, port, protocol)
	if !managedServiceGroupsActiveCached(readiness, groups) {
		return false
	}
	return runtimeListenPortReady(readiness.listenSnapshot, port, protocol, managedRuleListenProcessNeedles(forwardType))
}

func localRuleStateReady(state localRuleState, readiness *localRuntimeReadiness) bool {
	port := atoi(state.Port)
	if port <= 0 || readiness == nil {
		return false
	}
	forwardType := strings.TrimSpace(state.ForwardType)
	switch forwardType {
	case "guard":
		return protocolGuardRuleStateReady(state, readiness)
	case "realm", "socat":
		return managedRuleServiceListenReady(forwardType, port, state.Protocol, readiness)
	case "iptables":
		return readiness.kernelSnapshot != nil && readiness.kernelSnapshot.localRuleStateReady(state)
	case "nftables":
		return readiness.kernelSnapshot != nil && readiness.kernelSnapshot.localRuleStateReady(state)
	case "gost", "gost-tunnel", "gost-tunnel-exit", "gost-tunnel-hop":
		// Main and tunnel GOST runtimes can briefly share a port during a
		// rolling restart. Do not let a listener owned by the other runtime
		// family make this rule look ready and suppress its recovery action.
		return readiness.gostReadyForPortInScope(
			port,
			gostRuntimeListenProtocol(forwardType, state.Protocol),
			desiredGostRuntimeScope(forwardType),
		)
	case "nginx", "nginx-tunnel", "nginx-tunnel-exit":
		return readiness.nginxReadyForPort(port, state.Protocol)
	case "forwardx":
		return fxpRuntimeReadyForRulePort(state.RuleID, port, state.Protocol, readiness.listenSnapshot)
	default:
		return true
	}
}

func localTunnelStateReady(tunnelID int, port int, forwardType string, readiness *localRuntimeReadiness) bool {
	if tunnelID <= 0 || port <= 0 || readiness == nil {
		return false
	}
	switch strings.TrimSpace(forwardType) {
	case "gost-tunnel":
		return readiness.gostReadyForPortInScope(port, "tcp", desiredGostTunnelRuntimeScope)
	case "nginx-tunnel", "nginx-tunnel-exit":
		return readiness.nginxReadyForPort(port, "tcp")
	case "forwardx-tunnel":
		return fxpRuntimeReadyForTunnelPort(tunnelID, port, readiness.listenSnapshot)
	default:
		return true
	}
}

type kernelPortKey struct {
	protocol string
	port     int
}

type kernelForwardSnapshot struct {
	indexMu                 sync.Mutex
	byPort                  map[string]map[kernelPortKey][]string
	nftLoaded               bool
	nftTable                string
	iptablesLoaded          map[string]bool
	iptablesNatRule         map[string]string
	iptablesMangleLoaded    bool
	iptablesForwardxMarkers map[int]bool
}

func newKernelForwardSnapshot() *kernelForwardSnapshot {
	return &kernelForwardSnapshot{
		iptablesLoaded:          map[string]bool{},
		iptablesNatRule:         map[string]string{},
		iptablesForwardxMarkers: map[int]bool{},
	}
}

func actionRequiresKernelForwardConsistency(a action) bool {
	if a.SourcePort <= 0 || strings.TrimSpace(a.StatusType) == "runtime" || strings.TrimSpace(a.StatusType) == "tunnel" {
		return false
	}
	switch strings.TrimSpace(a.ForwardType) {
	case "iptables", "nftables":
		return true
	default:
		return false
	}
}

func (s *kernelForwardSnapshot) desiredActionConsistent(a action) bool {
	if !actionRequiresKernelForwardConsistency(a) {
		return true
	}
	switch strings.TrimSpace(a.Op) {
	case "apply":
		return s.actionApplyReady(a)
	case "remove":
		return s.actionRemoveDone(a)
	default:
		return true
	}
}

func (s *kernelForwardSnapshot) actionApplyReady(a action) bool {
	if s == nil {
		s = newKernelForwardSnapshot()
	}
	return s.kernelRuleApplyPresent(a.ForwardType, a.SourcePort, a.TargetIP, a.TargetPort, a.Protocol)
}

var accessLimitRejectPattern = regexp.MustCompile(`(?i)(iptables|ip6tables) -A (FWX_LIMIT_[A-Za-z0-9_]+) -p tcp -m connlimit --connlimit-above ([0-9]+) --connlimit-mask ([0-9]+) -j REJECT --reject-with tcp-reset`)
var accessLimitReturnPattern = regexp.MustCompile(`(?i)(iptables|ip6tables) -A (FWX_LIMIT_[A-Za-z0-9_]+) -j RETURN`)
var accessLimitJumpPattern = regexp.MustCompile(`(?i)(iptables|ip6tables) -C (INPUT|FORWARD) -p tcp --dport ([0-9]+) -j (FWX_LIMIT_[A-Za-z0-9_]+)`)
var accessLimitChainPattern = regexp.MustCompile(`\bFWX_LIMIT_[A-Za-z0-9_]+\b`)

type accessLimitRuleExpectation struct {
	binary string
	chain  string
	args   string
}

type accessLimitJumpExpectation struct {
	binary string
	base   string
	port   string
	chain  string
}

const accessLimitMaintenanceInterval = 30 * time.Minute

var (
	accessLimitMaintenanceMu    sync.Mutex
	accessLimitMaintenanceLast  = map[string]time.Time{}
	accessLimitMaintenanceRunMu sync.Mutex
)

func accessLimitCommands(a action) []string {
	commands := make([]string, 0)
	for _, command := range append(append(append([]string{}, a.PreCommands...), a.Commands...), a.PostCommands...) {
		if strings.Contains(command, "FWX_LIMIT_") {
			commands = append(commands, command)
		}
	}
	return commands
}

func accessLimitActionSerialKeys(a action) []string {
	seen := map[string]bool{}
	keys := make([]string, 0)
	for _, command := range accessLimitCommands(a) {
		for _, chain := range accessLimitChainPattern.FindAllString(command, -1) {
			key := "access-limit:" + chain
			if seen[key] {
				continue
			}
			seen[key] = true
			keys = append(keys, key)
		}
	}
	return keys
}

func hasConfiguredAccessLimits(a action) bool {
	for _, command := range accessLimitCommands(a) {
		if strings.Contains(command, "--connlimit-above") {
			return true
		}
	}
	return false
}

func needsAccessLimitMaintenance(a action) bool {
	return len(accessLimitCommands(a)) > 0
}

func claimAccessLimitMaintenance(a action, now time.Time) bool {
	actionKey := desiredActionKey(a)
	if actionKey == "" {
		return false
	}
	key := actionKey + ":" + desiredActionSignature(a)
	accessLimitMaintenanceMu.Lock()
	defer accessLimitMaintenanceMu.Unlock()
	if previous := accessLimitMaintenanceLast[key]; !previous.IsZero() && now.Sub(previous) < accessLimitMaintenanceInterval {
		return false
	}
	accessLimitMaintenanceLast[key] = now
	if len(accessLimitMaintenanceLast) > 4096 {
		cutoff := now.Add(-2 * accessLimitMaintenanceInterval)
		for existingKey, checkedAt := range accessLimitMaintenanceLast {
			if checkedAt.Before(cutoff) {
				delete(accessLimitMaintenanceLast, existingKey)
			}
		}
	}
	return true
}

func maintainAccessLimitAction(
	a action,
	now time.Time,
	ready func(action) bool,
	run func([]string) bool,
) (attempted bool, ok bool) {
	unlock, current := acquireCurrentActionSerialLocks(a)
	if !current {
		return false, true
	}
	if unlock != nil {
		defer unlock()
	}
	if !desiredActionRecordIsCurrent(a) || !claimAccessLimitMaintenance(a, now) || ready(a) {
		return false, true
	}
	commands := accessLimitCommands(a)
	runOK := run(commands)
	return true, runOK && ready(a)
}

func scheduleAccessLimitMaintenance(actions []action, completed []<-chan struct{}) {
	candidates := make([]action, 0)
	for _, a := range actions {
		if strings.TrimSpace(a.Op) == "apply" && needsAccessLimitMaintenance(a) {
			candidates = append(candidates, a)
		}
	}
	if len(candidates) == 0 {
		return
	}
	waits := append([]<-chan struct{}(nil), completed...)
	go func() {
		for _, done := range waits {
			if done != nil {
				<-done
			}
		}
		accessLimitMaintenanceRunMu.Lock()
		defer accessLimitMaintenanceRunMu.Unlock()
		for _, a := range candidates {
			commands := accessLimitCommands(a)
			attempted, ok := maintainAccessLimitAction(a, time.Now(), accessLimitActionReady, runShellBatch)
			if attempted && !ok && shouldLogAgentReport("access-limit-maintenance:"+desiredActionKey(a), accessLimitMaintenanceInterval) {
				logf("optional access limit maintenance incomplete rule=%d tunnel=%d port=%d commands=%d; forwarding runtime remains active", a.RuleID, a.TunnelID, a.SourcePort, len(commands))
			}
		}
	}()
}

// accessLimitActionReady verifies only the auxiliary FWX_LIMIT rules emitted
// by the panel. It intentionally uses -C checks and never flushes or rewrites
// a chain, so existing iptables counters remain intact during recovery.
func accessLimitActionReady(a action) bool {
	commands := strings.Join(append(append(append([]string{}, a.PreCommands...), a.Commands...), a.PostCommands...), "\n")
	if !strings.Contains(commands, "FWX_LIMIT_") {
		return true
	}

	ruleExpectations := map[string]accessLimitRuleExpectation{}
	for _, match := range accessLimitRejectPattern.FindAllStringSubmatch(commands, -1) {
		if len(match) != 5 {
			continue
		}
		expectation := accessLimitRuleExpectation{
			binary: match[1],
			chain:  match[2],
			args:   fmt.Sprintf("-p tcp -m connlimit --connlimit-above %s --connlimit-mask %s -j REJECT --reject-with tcp-reset", match[3], match[4]),
		}
		key := expectation.binary + "|" + expectation.chain + "|" + expectation.args
		ruleExpectations[key] = expectation
	}
	for _, match := range accessLimitReturnPattern.FindAllStringSubmatch(commands, -1) {
		if len(match) != 3 {
			continue
		}
		expectation := accessLimitRuleExpectation{binary: match[1], chain: match[2], args: "-j RETURN"}
		key := expectation.binary + "|" + expectation.chain + "|" + expectation.args
		ruleExpectations[key] = expectation
	}

	jumps := map[string]accessLimitJumpExpectation{}
	for _, match := range accessLimitJumpPattern.FindAllStringSubmatch(commands, -1) {
		if len(match) != 5 {
			continue
		}
		expectation := accessLimitJumpExpectation{binary: match[1], base: match[2], port: match[3], chain: match[4]}
		key := expectation.binary + "|" + expectation.base + "|" + expectation.port + "|" + expectation.chain
		jumps[key] = expectation
	}

	// A cleanup-only action has no expected chain rules and must leave all
	// matching jumps absent. Apply actions, in contrast, expect every emitted
	// reject/RETURN rule and jump to be present.
	for _, expectation := range ruleExpectations {
		if !commandExists(expectation.binary) {
			continue
		}
		if !runShellQuiet(expectation.binary + " -C " + expectation.chain + " " + expectation.args + " 2>/dev/null") {
			return false
		}
	}
	for _, expectation := range jumps {
		if !commandExists(expectation.binary) {
			continue
		}
		command := expectation.binary + " -C " + expectation.base + " -p tcp --dport " + expectation.port + " -j " + expectation.chain + " 2>/dev/null"
		hasJump := runShellQuiet(command)
		if len(ruleExpectations) > 0 {
			if !hasJump {
				return false
			}
		} else if hasJump {
			return false
		}
	}
	return true
}

func (s *kernelForwardSnapshot) actionRemoveDone(a action) bool {
	return !s.kernelRuleResiduePresent(a.ForwardType, a.RuleID, a.SourcePort, a.Protocol)
}

func (s *kernelForwardSnapshot) localRuleStateReady(state localRuleState) bool {
	return s.kernelRuleApplyPresent(state.ForwardType, atoi(state.Port), state.TargetIP, state.TargetPort, state.Protocol)
}

func readLocalRuntimeRuleStates() []localRuleState {
	states := readLocalRuleStates()
	return appendKernelForwardResidueStates(states)
}

type kernelForwardResidueState struct {
	state localRuleState
	tcp   bool
	udp   bool
}

func appendKernelForwardResidueStates(states []localRuleState) []localRuleState {
	existingPorts := map[string]bool{}
	for _, state := range states {
		if strings.TrimSpace(state.Port) != "" {
			existingPorts[state.Port] = true
		}
	}
	residue := newKernelForwardSnapshot().localResidueStates(existingPorts)
	if len(residue) == 0 {
		return states
	}
	return append(states, residue...)
}

func (s *kernelForwardSnapshot) localResidueStates(existingPorts map[string]bool) []localRuleState {
	byPort := map[string]*kernelForwardResidueState{}
	add := func(forwardType string, ruleID int, port int, proto string, targetIP string, targetPort int) {
		if port <= 0 {
			return
		}
		portText := strconv.Itoa(port)
		if existingPorts != nil && existingPorts[portText] {
			return
		}
		item := byPort[portText]
		if item == nil {
			item = &kernelForwardResidueState{
				state: localRuleState{
					Port:        portText,
					RuleID:      ruleID,
					ForwardType: forwardType,
					TargetIP:    targetIP,
					TargetPort:  targetPort,
				},
			}
			byPort[portText] = item
		}
		if item.state.RuleID <= 0 && ruleID > 0 {
			item.state.RuleID = ruleID
		}
		if item.state.TargetIP == "" && targetIP != "" {
			item.state.TargetIP = targetIP
		}
		if item.state.TargetPort <= 0 && targetPort > 0 {
			item.state.TargetPort = targetPort
		}
		switch proto {
		case "udp":
			item.udp = true
		default:
			item.tcp = true
		}
	}
	for _, rawLine := range strings.Split(s.nftTableText(), "\n") {
		line := kernelNormalizeLine(rawLine)
		if line == "" || !strings.Contains(line, "dnat") {
			continue
		}
		proto, port, ok := kernelLineDport(line)
		if !ok {
			continue
		}
		ruleID := kernelLineRuleID(line)
		targetIP, targetPort, _ := kernelLineDnatTarget(line)
		add("nftables", ruleID, port, proto, targetIP, targetPort)
	}
	for _, binary := range iptablesAgentBinaries() {
		for _, rawLine := range strings.Split(s.iptablesNatPreroutingText(binary), "\n") {
			line := kernelNormalizeLine(rawLine)
			if line == "" || !strings.Contains(line, "-j DNAT") {
				continue
			}
			proto, port, ok := kernelLineDport(line)
			if !ok || !s.iptablesForwardxMarkerSeenForPort(port) {
				continue
			}
			targetIP, targetPort, _ := kernelLineDnatTarget(line)
			add("iptables", 0, port, proto, targetIP, targetPort)
		}
	}
	if len(byPort) == 0 {
		return nil
	}
	ports := make([]string, 0, len(byPort))
	for port := range byPort {
		ports = append(ports, port)
	}
	sort.Slice(ports, func(i, j int) bool { return atoi(ports[i]) < atoi(ports[j]) })
	out := make([]localRuleState, 0, len(ports))
	for _, port := range ports {
		item := byPort[port]
		if item.tcp && item.udp {
			item.state.Protocol = "both"
		} else if item.udp {
			item.state.Protocol = "udp"
		} else {
			item.state.Protocol = "tcp"
		}
		out = append(out, item.state)
	}
	return out
}

// Index a read-only snapshot once per backend. Workers verifying a write
// take a fresh snapshot; they never reuse the adoption batch's index.
func (s *kernelForwardSnapshot) dnatIndex(binary string) map[kernelPortKey][]string {
	s.indexMu.Lock()
	defer s.indexMu.Unlock()
	if s.byPort == nil {
		s.byPort = make(map[string]map[kernelPortKey][]string)
	}
	if index, ok := s.byPort[binary]; ok {
		return index
	}
	var table, marker string
	if binary == "nft" {
		table, marker = s.nftTableText(), "dnat"
	} else {
		table, marker = s.iptablesNatPreroutingText(binary), "-j DNAT"
	}
	index := make(map[kernelPortKey][]string)
	for _, raw := range strings.Split(table, "\n") {
		line := kernelNormalizeLine(raw)
		if !strings.Contains(line, marker) {
			continue
		}
		proto, port, ok := kernelLineDport(line)
		if ok {
			k := kernelPortKey{proto, port}
			index[k] = append(index[k], line)
		}
	}
	s.byPort[binary] = index
	return index
}

func (s *kernelForwardSnapshot) kernelRuleApplyPresent(forwardType string, sourcePort int, targetIP string, targetPort int, protocol string) bool {
	if sourcePort <= 0 {
		return false
	}
	var binary string
	switch strings.TrimSpace(forwardType) {
	case "nftables":
		binary = "nft"
	case "iptables":
		binary = iptablesAgentBinaryForTarget(kernelCleanAddress(targetIP))
	default:
		return true
	}
	index := s.dnatIndex(binary)
	for _, proto := range runtimeProtocols(protocol) {
		matched := false
		for _, line := range index[kernelPortKey{proto, sourcePort}] {
			if kernelLineDnatTargetMatches(line, targetIP, targetPort) {
				matched = true
				break
			}
		}
		if !matched {
			return false
		}
	}
	return true
}

func (s *kernelForwardSnapshot) kernelRuleResiduePresent(forwardType string, ruleID int, sourcePort int, protocol string) bool {
	if sourcePort <= 0 {
		return false
	}
	switch strings.TrimSpace(forwardType) {
	case "nftables":
		return s.nftForwardRuleResiduePresent(ruleID, sourcePort, protocol)
	case "iptables":
		return s.iptablesForwardRuleResiduePresent(sourcePort, protocol)
	default:
		return false
	}
}

func (s *kernelForwardSnapshot) nftTableText() string {
	if s == nil {
		return ""
	}
	if s.nftLoaded {
		return s.nftTable
	}
	s.nftLoaded = true
	if !commandExists("nft") {
		return ""
	}
	raw, err := commandOutputWithTimeout(5*time.Second, "nft", "-a", "list", "table", "inet", "forwardx")
	if err != nil {
		return ""
	}
	s.nftTable = string(raw)
	return s.nftTable
}

func (s *kernelForwardSnapshot) iptablesNatPreroutingText(binary string) string {
	if s == nil || strings.TrimSpace(binary) == "" {
		return ""
	}
	if s.iptablesLoaded == nil {
		s.iptablesLoaded = map[string]bool{}
	}
	if s.iptablesNatRule == nil {
		s.iptablesNatRule = map[string]string{}
	}
	if s.iptablesLoaded[binary] {
		return s.iptablesNatRule[binary]
	}
	s.iptablesLoaded[binary] = true
	if binary == "ip6tables" && !commandExists("ip6tables") {
		return ""
	}
	raw, err := commandOutputWithTimeout(5*time.Second, binary, "-t", "nat", "-S", "PREROUTING")
	if err != nil {
		return ""
	}
	s.iptablesNatRule[binary] = string(raw)
	return s.iptablesNatRule[binary]
}

func (s *kernelForwardSnapshot) nftForwardRuleResiduePresent(ruleID int, sourcePort int, protocol string) bool {
	text := s.nftTableText()
	if text == "" {
		return false
	}
	marker := ""
	if ruleID > 0 {
		marker = "fwx-rule-" + strconv.Itoa(ruleID)
	}
	for _, rawLine := range strings.Split(text, "\n") {
		line := kernelNormalizeLine(rawLine)
		if line == "" {
			continue
		}
		if marker != "" && strings.Contains(line, marker) {
			return true
		}
		if strings.Contains(line, "dnat") {
			for _, proto := range runtimeProtocols(protocol) {
				if kernelLineHasProtoDport(line, proto, sourcePort) {
					return true
				}
			}
		}
	}
	return false
}

func (s *kernelForwardSnapshot) iptablesForwardRuleResiduePresent(sourcePort int, protocol string) bool {
	for _, binary := range iptablesAgentBinaries() {
		text := s.iptablesNatPreroutingText(binary)
		for _, rawLine := range strings.Split(text, "\n") {
			line := kernelNormalizeLine(rawLine)
			if line == "" || !strings.Contains(line, "-j DNAT") {
				continue
			}
			for _, proto := range runtimeProtocols(protocol) {
				if kernelLineHasProtoDport(line, proto, sourcePort) {
					return true
				}
			}
		}
	}
	return false
}

func kernelNormalizeLine(line string) string {
	return strings.Join(strings.Fields(line), " ")
}

func kernelCleanAddress(value string) string {
	return strings.ToLower(strings.Trim(strings.TrimSpace(value), "[]"))
}

func kernelLineHasProtoDport(line string, proto string, port int) bool {
	if port <= 0 {
		return false
	}
	lineProto, linePort, ok := kernelLineDport(line)
	return ok && lineProto == strings.TrimSpace(proto) && linePort == port
}

func kernelLineDnatTargetMatches(line string, targetIP string, targetPort int) bool {
	target := kernelCleanAddress(targetIP)
	if target == "" || targetPort <= 0 || net.ParseIP(target) == nil {
		return true
	}
	lineTarget, linePort, ok := kernelLineDnatTarget(strings.ToLower(line))
	if ok == false {
		return false
	}
	return kernelCleanAddress(lineTarget) == target && linePort == targetPort
}

func kernelLineDport(line string) (string, int, bool) {
	for _, proto := range []string{"tcp", "udp"} {
		prefixes := []string{"--dport ", proto + " dport "}
		if !strings.Contains(line, "-p "+proto+" ") && !strings.Contains(line, "meta l4proto "+proto) && !strings.Contains(line, proto+" dport ") {
			continue
		}
		for _, prefix := range prefixes {
			idx := strings.Index(line, prefix)
			if idx < 0 {
				continue
			}
			rest := strings.TrimSpace(line[idx+len(prefix):])
			if rest == "" {
				continue
			}
			fields := strings.Fields(rest)
			if len(fields) == 0 {
				continue
			}
			portText := strings.Trim(fields[0], "[];,")
			port, err := strconv.Atoi(portText)
			if err == nil && port > 0 && port <= 65535 {
				return proto, port, true
			}
		}
	}
	return "", 0, false
}

var kernelRuleIDPattern = regexp.MustCompile(`fwx-rule-([0-9]+)`)

func kernelLineRuleID(line string) int {
	match := kernelRuleIDPattern.FindStringSubmatch(line)
	if len(match) < 2 {
		return 0
	}
	id, _ := strconv.Atoi(match[1])
	return id
}

func kernelLineDnatTarget(line string) (string, int, bool) {
	tail := line
	if idx := strings.Index(tail, "--to-destination "); idx >= 0 {
		tail = tail[idx+len("--to-destination "):]
	} else if idx := strings.Index(tail, " to "); idx >= 0 {
		tail = tail[idx+len(" to "):]
	} else {
		return "", 0, false
	}
	fields := strings.Fields(tail)
	if len(fields) == 0 {
		return "", 0, false
	}
	token := strings.Trim(fields[0], "\"'`;")
	if strings.HasPrefix(token, "[") {
		if end := strings.Index(token, "]"); end > 0 && len(token) > end+2 && token[end+1] == ':' {
			port, err := strconv.Atoi(strings.Trim(token[end+2:], "[];,"))
			if err == nil && port > 0 {
				return strings.Trim(token[1:end], "[]"), port, true
			}
		}
	}
	idx := strings.LastIndex(token, ":")
	if idx <= 0 || idx >= len(token)-1 {
		return strings.Trim(token, "[]"), 0, false
	}
	port, err := strconv.Atoi(strings.Trim(token[idx+1:], "[];,"))
	if err != nil || port <= 0 {
		return strings.Trim(token, "[]"), 0, false
	}
	return strings.Trim(token[:idx], "[]"), port, true
}

var kernelStatMarkerPattern = regexp.MustCompile("fwx-stat-([0-9]+):")

func (s *kernelForwardSnapshot) iptablesForwardxMarkerSeenForPort(port int) bool {
	if s == nil || port <= 0 {
		return false
	}
	if !s.iptablesMangleLoaded {
		s.iptablesMangleLoaded = true
		for _, binary := range iptablesAgentBinaries() {
			if binary == "ip6tables" && !commandExists("ip6tables") {
				continue
			}
			raw, err := commandOutputWithTimeout(5*time.Second, binary, "-t", "mangle", "-S")
			if err != nil {
				continue
			}
			for _, match := range kernelStatMarkerPattern.FindAllStringSubmatch(string(raw), -1) {
				if len(match) < 2 {
					continue
				}
				markerPort, err := strconv.Atoi(match[1])
				if err == nil && markerPort > 0 {
					s.iptablesForwardxMarkers[markerPort] = true
				}
			}
		}
	}
	return s.iptablesForwardxMarkers[port]
}

func readLocalRuntimeStatePayload() localRuntimeStatePayload {
	readiness := readLocalRuntimeReadinessCached()
	ruleStates := readLocalRuntimeRuleStates()
	ruleStates = mergeDesiredDisjointRuleStates(ruleStates, desiredRunningRuleStatesSnapshot())
	var serviceNames []string
	for _, state := range ruleStates {
		for _, group := range localRuleManagedServiceGroups(state.ForwardType, atoi(state.Port), state.Protocol) {
			serviceNames = append(serviceNames, group[0])
		}
	}
	primeServiceActivity(serviceNames)
	activeFXPSpecs := activeFXPSpecsSnapshot()
	activeFXPEntries := flattenFXPEntrySpecs(activeFXPSpecs)
	ruleStates = mergeActiveFXPEntries(ruleStates, activeFXPEntries)
	var persistedFXPEntries []fxpSpec
	persistedFXPLoaded := false
	rules := make([]localRuntimeRuleState, 0, len(ruleStates))
	for _, state := range ruleStates {
		port := atoi(state.Port)
		if port <= 0 {
			continue
		}
		transportVersion := fxpTransportVersionForLocalRule(state, activeFXPEntries)
		if transportVersion == "" && strings.EqualFold(strings.TrimSpace(state.ForwardType), "forwardx") {
			if !persistedFXPLoaded {
				persistedFXPEntries = loadPersistedFXPSpecs()
				persistedFXPLoaded = true
			}
			transportVersion = fxpTransportVersionForLocalRule(state, persistedFXPEntries)
		}
		rules = append(rules, localRuntimeRuleState{
			ListenFamily:     readiness.listenSnapshot.family(port, state.Protocol),
			Port:             port,
			RuleID:           state.RuleID,
			TunnelID:         state.TunnelID,
			ForwardType:      strings.TrimSpace(state.ForwardType),
			TargetIP:         strings.TrimSpace(state.TargetIP),
			TargetPort:       state.TargetPort,
			Protocol:         strings.TrimSpace(state.Protocol),
			TransportVersion: transportVersion,
			Ready:            localRuleStateReady(state, &readiness),
		})
	}
	tunnels := []localRuntimeTunnelState{}
	files, err := os.ReadDir(agentStateDir)
	if err == nil {
		for _, f := range files {
			name := f.Name()
			if !strings.HasPrefix(name, "tunnel_") || !strings.HasSuffix(name, ".id") {
				continue
			}
			port := strings.TrimSuffix(strings.TrimPrefix(name, "tunnel_"), ".id")
			portValue := atoi(port)
			if portValue <= 0 {
				continue
			}
			tunnelID := readTunnelIDByPort(port)
			if tunnelID <= 0 {
				continue
			}
			forwardType := strings.TrimSpace(readTunnelForwardTypeByPort(port))
			transportVersion := fxpTransportVersionForLocalTunnel(tunnelID, portValue, activeFXPSpecs)
			if transportVersion == "" {
				if !persistedFXPLoaded {
					persistedFXPEntries = loadPersistedFXPSpecs()
					persistedFXPLoaded = true
				}
				transportVersion = fxpTransportVersionForLocalTunnel(tunnelID, portValue, persistedFXPEntries)
			}
			tunnels = append(tunnels, localRuntimeTunnelState{
				Port:             portValue,
				TunnelID:         tunnelID,
				ForwardType:      forwardType,
				TransportVersion: transportVersion,
				Ready:            localTunnelStateReady(tunnelID, portValue, forwardType, &readiness),
			})
		}
	}
	sort.Slice(rules, func(i, j int) bool {
		if rules[i].Port == rules[j].Port {
			return rules[i].RuleID < rules[j].RuleID
		}
		return rules[i].Port < rules[j].Port
	})
	sort.Slice(tunnels, func(i, j int) bool {
		if tunnels[i].Port == tunnels[j].Port {
			return tunnels[i].TunnelID < tunnels[j].TunnelID
		}
		return tunnels[i].Port < tunnels[j].Port
	})
	return localRuntimeStatePayload{Rules: rules, Tunnels: tunnels, Services: readiness.serviceStates}
}

// Older Agents erased port files even when the FXP group was left running.
// Report those listeners again so the panel can send targeted orphan cleanup.
func mergeActiveFXPEntries(states []localRuleState, entries []fxpSpec) []localRuleState {
	if len(entries) == 0 {
		return states
	}
	known := make(map[string]bool, len(states))
	for _, state := range states {
		known[runningRuleIDPortKey(state.RuleID, atoi(state.Port))] = true
	}
	for _, entry := range entries {
		key := runningRuleIDPortKey(entry.RuleID, entry.ListenPort)
		if key == "" || known[key] || !isSharedFXPEntry(entry) {
			continue
		}
		known[key] = true
		states = append(states, localRuleState{
			Port: strconv.Itoa(entry.ListenPort), Protocol: entry.Protocol, ForwardType: "forwardx",
			RuleID: entry.RuleID, TunnelID: entry.TunnelID, TargetIP: entry.TargetIP, TargetPort: entry.TargetPort,
		})
	}
	return states
}

func activeFXPSpecsSnapshot() []fxpSpec {
	fxpMu.Lock()
	specs := make([]fxpSpec, 0, len(fxpServers))
	for _, process := range fxpServers {
		if process != nil {
			specs = append(specs, normalizeFXPSpec(process.spec))
		}
	}
	fxpMu.Unlock()
	return specs
}

func flattenFXPEntrySpecs(specs []fxpSpec) []fxpSpec {
	entries := make([]fxpSpec, 0, len(specs))
	for _, spec := range specs {
		spec = normalizeFXPSpec(spec)
		if isFXPEntryGroup(spec) {
			entries = append(entries, spec.Entries...)
			continue
		}
		if isSharedFXPEntry(spec) {
			entries = append(entries, spec)
		}
	}
	return entries
}

func fxpTransportVersionForLocalRule(state localRuleState, entries []fxpSpec) string {
	if !strings.EqualFold(strings.TrimSpace(state.ForwardType), "forwardx") || state.RuleID <= 0 || atoi(state.Port) <= 0 {
		return ""
	}
	version := ""
	for _, entry := range flattenFXPEntrySpecs(entries) {
		entry = normalizeFXPSpec(entry)
		if entry.RuleID != state.RuleID || entry.ListenPort != atoi(state.Port) {
			continue
		}
		if state.TunnelID > 0 && entry.TunnelID != state.TunnelID {
			continue
		}
		if strings.TrimSpace(state.Protocol) != "" && !runtimeProtocolsOverlap(entry.Protocol, state.Protocol) {
			continue
		}
		if version != "" && version != entry.TransportVersion {
			return ""
		}
		version = entry.TransportVersion
	}
	return version
}

func fxpTransportVersionForLocalTunnel(tunnelID int, port int, specs []fxpSpec) string {
	if tunnelID <= 0 || port <= 0 {
		return ""
	}
	version := ""
	for _, raw := range specs {
		raw = normalizeFXPSpec(raw)
		candidates := []fxpSpec{raw}
		if isFXPEntryGroup(raw) {
			candidates = raw.Entries
		}
		for _, candidate := range candidates {
			candidate = normalizeFXPSpec(candidate)
			if candidate.TunnelID != tunnelID || candidate.Role != "relay" && candidate.Role != "exit" {
				continue
			}
			if !fxpSpecUsesListenEndpoint(candidate, port, "both") {
				continue
			}
			if version != "" && version != candidate.TransportVersion {
				return ""
			}
			version = candidate.TransportVersion
		}
	}
	return version
}

func mergeDesiredDisjointRuleStates(ruleStates []localRuleState, desiredStates []localRuleState) []localRuleState {
	seenRuleStates := map[string]bool{}
	reportedProtocolsByPort := map[string][]string{}
	for _, state := range ruleStates {
		key := fmt.Sprintf("%d:%s:%s", state.RuleID, state.Port, normalizeRuntimeProtocol(state.Protocol))
		seenRuleStates[key] = true
		reportedProtocolsByPort[state.Port] = append(reportedProtocolsByPort[state.Port], state.Protocol)
	}
	// The legacy on-disk marker is keyed only by port. Merge the desired rule
	// snapshot only when another disjoint protocol is already recorded on that
	// port, so a completely missing listener cannot be mistaken for desired state.
	for _, state := range desiredStates {
		key := fmt.Sprintf("%d:%s:%s", state.RuleID, state.Port, normalizeRuntimeProtocol(state.Protocol))
		if seenRuleStates[key] {
			continue
		}
		hasDisjointReportedProtocol := false
		for _, reportedProtocol := range reportedProtocolsByPort[state.Port] {
			if !runtimeProtocolsOverlap(reportedProtocol, state.Protocol) {
				hasDisjointReportedProtocol = true
				break
			}
		}
		if !hasDisjointReportedProtocol {
			continue
		}
		seenRuleStates[key] = true
		ruleStates = append(ruleStates, state)
	}
	return ruleStates
}

func localRuntimeStateSignature(state localRuntimeStatePayload) string {
	raw, err := json.Marshal(state)
	if err != nil {
		return ""
	}
	h := fnv.New64a()
	_, _ = h.Write(raw)
	return strconv.FormatUint(h.Sum64(), 16)
}

func localRuntimeStateForHeartbeat() (string, *localRuntimeStatePayload) {
	state := readLocalRuntimeStatePayload()
	signature := localRuntimeStateSignature(state)
	localRuntimeStateMu.Lock()
	sendFull := forceSendLocalRuntimeState || signature != lastLocalRuntimeStateSignature
	if sendFull {
		lastLocalRuntimeStateSignature = signature
		forceSendLocalRuntimeState = false
	}
	localRuntimeStateMu.Unlock()
	if sendFull {
		return signature, &state
	}
	return signature, nil
}

func requestLocalRuntimeStateUpload() {
	localRuntimeStateMu.Lock()
	forceSendLocalRuntimeState = true
	localRuntimeStateMu.Unlock()
	// 运行时状态有变化，丢弃 readiness 缓存以便下次心跳重新采集。
	invalidateLocalRuntimeReadinessCache()
}

type selfTestResp struct {
	SelfTests []selfTest `json:"selfTests"`
}

type action struct {
	deferAccessLock           bool
	TunnelID                  int                 `json:"tunnelId"`
	StatusType                string              `json:"statusType"`
	RuleID                    int                 `json:"ruleId"`
	PluginID                  string              `json:"pluginId,omitempty"`
	IssuedAt                  int64               `json:"issuedAt,omitempty"`
	ConfigRevision            int64               `json:"configRevision,omitempty"`
	ConfigHash                string              `json:"configHash,omitempty"`
	KnownRunning              bool                `json:"knownRunning,omitempty"`
	Op                        string              `json:"op"`
	ForwardType               string              `json:"forwardType"`
	RuntimeBackendForwardType string              `json:"runtimeBackendForwardType,omitempty"`
	SourcePort                int                 `json:"sourcePort"`
	TargetIP                  string              `json:"targetIp"`
	TargetPort                int                 `json:"targetPort"`
	Protocol                  string              `json:"protocol"`
	PreCommands               []string            `json:"preCommands"`
	ServiceName               string              `json:"svcName"`
	ServiceNameExtra          string              `json:"svcNameExtra"`
	Unit                      string              `json:"unit"`
	UnitExtra                 string              `json:"unitExtra"`
	Commands                  []string            `json:"commands"`
	RemovalCommands           []string            `json:"removalCommands,omitempty"`
	RemovalToken              string              `json:"removalToken,omitempty"`
	ManagedConfigs            []managedConfigSpec `json:"managedConfigs,omitempty"`
	RollbackCommands          []string            `json:"rollbackCommands,omitempty"`
	PostCommands              []string            `json:"postCommands"`
	Fxp                       *fxpSpec            `json:"fxp,omitempty"`
	FXPEntryGroup             *fxpSpec            `json:"-"`
	WireGuard                 *wireGuardSpec      `json:"wireGuard,omitempty"`
	Failover                  *failoverSpec       `json:"failover,omitempty"`
	ReportStatus              *bool               `json:"reportStatus,omitempty"`
	FailureMessage            string              `json:"failureMessage,omitempty"`
	ForceRuntimeSync          bool                `json:"forceRuntimeSync,omitempty"`
	RequiresMimicEnvironment  bool                `json:"requiresMimicEnvironment,omitempty"`
	HandoffOnly               bool                `json:"-"`

	PortAccessLimits []portAccessLimitSpec `json:"portAccessLimits,omitempty"`
	IPAccessLimits   []ipAccessLimitSpec   `json:"ipAccessLimits,omitempty"`
	ConnectionLimits []connectionLimitSpec `json:"connectionLimits,omitempty"`
}

type desiredState struct {
	Version        int      `json:"version"`
	IssuedAt       int64    `json:"issuedAt,omitempty"`
	ConfigRevision int64    `json:"configRevision,omitempty"`
	ConfigHash     string   `json:"configHash,omitempty"`
	Actions        []action `json:"actions"`
}

type desiredActionRecord struct {
	Signature   string `json:"signature"`
	Success     bool   `json:"success"`
	UpdatedAt   int64  `json:"updatedAt"`
	ApplySchema int    `json:"applySchema,omitempty"`
	Failures    int    `json:"failures,omitempty"`
}

type runningRule struct {
	RuleID      int                     `json:"ruleId"`
	TunnelID    int                     `json:"tunnelId,omitempty"`
	SourcePort  int                     `json:"sourcePort"`
	TargetIP    string                  `json:"targetIp"`
	TargetPort  int                     `json:"targetPort"`
	Protocol    string                  `json:"protocol"`
	ForwardType string                  `json:"forwardType"`
	Failover    *failoverSpec           `json:"failover,omitempty"`
	GroupHealth *forwardGroupHealthSpec `json:"forwardGroupHealth,omitempty"`
}

type forwardGroupHealthSpec struct {
	GroupID         int `json:"groupId"`
	MemberID        int `json:"memberId"`
	FailoverSeconds int `json:"failoverSeconds"`
	RecoverSeconds  int `json:"recoverSeconds"`
}

type failoverTarget struct {
	TargetIP   string `json:"targetIp"`
	TargetPort int    `json:"targetPort"`
}

type failoverSpec struct {
	Enabled         bool             `json:"enabled"`
	ListenPort      int              `json:"listenPort"`
	BindAddress     string           `json:"bindAddress"`
	Protocol        string           `json:"protocol"`
	Strategy        string           `json:"strategy"`
	Targets         []failoverTarget `json:"targets"`
	FailoverSeconds int              `json:"failoverSeconds"`
	RecoverSeconds  int              `json:"recoverSeconds"`
	AutoFailback    bool             `json:"autoFailback"`
}

type tunnelProbe struct {
	TunnelID        int               `json:"tunnelId"`
	TargetIP        string            `json:"targetIp"`
	TargetPort      int               `json:"targetPort"`
	Protocol        string            `json:"protocol"`
	HopIndex        int               `json:"hopIndex"`
	HopCount        int               `json:"hopCount"`
	SeriesKey       string            `json:"seriesKey"`
	SeriesLabel     string            `json:"seriesLabel"`
	WireGuardPeerID string            `json:"wireGuardPeerId,omitempty"`
	ReverseGost     *reverseGostProbe `json:"reverseGost,omitempty"`
	ProbeKey        string            `json:"probeKey,omitempty"`
	TopologyKey     string            `json:"topologyKey,omitempty"`
}

type ruleLatencyProbe struct {
	RuleID      int                     `json:"ruleId"`
	TunnelID    int                     `json:"tunnelId"`
	TargetIP    string                  `json:"targetIp"`
	TargetPort  int                     `json:"targetPort"`
	Method      string                  `json:"method"`
	ProbeKey    string                  `json:"probeKey,omitempty"`
	TopologyKey string                  `json:"topologyKey,omitempty"`
	GroupHealth *forwardGroupHealthSpec `json:"forwardGroupHealth,omitempty"`
}

type hostProbeServiceProbe struct {
	ServiceID       int    `json:"serviceId"`
	TargetIP        string `json:"targetIp"`
	TargetPort      int    `json:"targetPort"`
	Method          string `json:"method"`
	TargetURL       string `json:"targetUrl"`
	TimeoutSeconds  int    `json:"timeoutSeconds"`
	ExpectedStatus  int    `json:"expectedStatus"`
	IntervalSeconds int    `json:"intervalSeconds"`
}
type forwardGroupProbe struct {
	GroupID         int    `json:"groupId"`
	MemberID        int    `json:"memberId"`
	ProbeType       string `json:"probeType"`
	TargetIP        string `json:"targetIp"`
	TargetPort      int    `json:"targetPort"`
	Method          string `json:"method"`
	HopIndex        int    `json:"hopIndex"`
	HopCount        int    `json:"hopCount"`
	FailoverSeconds int    `json:"failoverSeconds,omitempty"`
	RecoverSeconds  int    `json:"recoverSeconds,omitempty"`
	ProbeKey        string `json:"probeKey,omitempty"`
	TopologyKey     string `json:"topologyKey,omitempty"`
}

type dnsWatchItem struct {
	Host  string `json:"host"`
	Scope string `json:"scope"`
	RefID int    `json:"refId"`
}

type dnsChangeReport struct {
	Host  string   `json:"host"`
	Scope string   `json:"scope,omitempty"`
	RefID int      `json:"refId,omitempty"`
	Old   []string `json:"old,omitempty"`
	New   []string `json:"new,omitempty"`
}

type agentUpgrade struct {
	TargetVersion   string `json:"targetVersion"`
	PanelURL        string `json:"panelUrl"`
	ReleaseVersion  string `json:"releaseVersion"`
	InstallerSHA256 string `json:"installerSha256,omitempty"`
}

type agentEventMessage struct {
	Type string          `json:"type"`
	Data json.RawMessage `json:"data"`
}

type agentRefreshEvent struct {
	Reason          string `json:"reason"`
	Urgent          bool   `json:"urgent"`
	ForceMimicCheck bool   `json:"forceMimicCheck"`
}

// agentDesiredStatePush 是服务端经 SSE 下发的 desiredState 推送载荷，
// 包含运行规则及其延迟探测配置，让 Agent 无需等待下一个心跳即可立即执行。
type agentDesiredStatePush struct {
	DesiredState      *desiredState      `json:"desiredState,omitempty"`
	RunningRules      []runningRule      `json:"runningRules,omitempty"`
	RuleLatencyProbes []ruleLatencyProbe `json:"ruleLatencyProbes,omitempty"`
	GuardRules        []guardRule        `json:"guardRules,omitempty"`
	StateSignatures   map[string]string  `json:"stateSignatures,omitempty"`
}

type desiredStatePushJob struct {
	cfg  Config
	push agentDesiredStatePush
}

// desiredStatePushScheduler serializes reconciliation work and keeps at most
// the newest not-yet-started push. Desired-state events are snapshots, so an
// older pending snapshot must not delay a newer one during a push burst.
type desiredStatePushScheduler struct {
	mu      sync.Mutex
	running bool
	pending *desiredStatePushJob
	process func(Config, agentDesiredStatePush)
}

func newDesiredStatePushScheduler(process func(Config, agentDesiredStatePush)) *desiredStatePushScheduler {
	return &desiredStatePushScheduler{process: process}
}

func (scheduler *desiredStatePushScheduler) schedule(cfg Config, push agentDesiredStatePush) {
	job := desiredStatePushJob{cfg: cfg, push: push}
	scheduler.mu.Lock()
	if scheduler.running {
		scheduler.pending = &job
		scheduler.mu.Unlock()
		if shouldLogAgentReport("desired-state-push-coalesced", agentHeartbeatSummaryLogInterval) {
			actionCount := 0
			if push.DesiredState != nil {
				actionCount = len(push.DesiredState.Actions)
			}
			logf("desired state push coalesced actions=%d runningRules=%d latencyProbes=%d", actionCount, len(push.RunningRules), len(push.RuleLatencyProbes))
		}
		return
	}
	scheduler.running = true
	scheduler.mu.Unlock()
	if shouldLogAgentReport("desired-state-push-queued", agentHeartbeatSummaryLogInterval) {
		actionCount := 0
		if push.DesiredState != nil {
			actionCount = len(push.DesiredState.Actions)
		}
		logf("desired state push accepted actions=%d runningRules=%d latencyProbes=%d", actionCount, len(push.RunningRules), len(push.RuleLatencyProbes))
	}
	go scheduler.run(job)
}

func (scheduler *desiredStatePushScheduler) run(job desiredStatePushJob) {
	for {
		startedAt := time.Now()
		scheduler.process(job.cfg, job.push)
		scheduler.mu.Lock()
		hasPending := scheduler.pending != nil
		scheduler.mu.Unlock()
		if shouldLogAgentReport("desired-state-push-processed", agentHeartbeatSummaryLogInterval) {
			actionCount := 0
			if job.push.DesiredState != nil {
				actionCount = len(job.push.DesiredState.Actions)
			}
			logf("desired state push processed actions=%d duration=%s pending=%v", actionCount, time.Since(startedAt).Round(time.Millisecond), hasPending)
		}
		scheduler.mu.Lock()
		if scheduler.pending == nil {
			scheduler.running = false
			scheduler.mu.Unlock()
			return
		}
		job = *scheduler.pending
		scheduler.pending = nil
		scheduler.mu.Unlock()
	}
}

var agentDesiredStatePushes = newDesiredStatePushScheduler(handleAgentDesiredStatePush)

type migratedPanelError struct {
	PanelURL string
}

func (e migratedPanelError) Error() string {
	return "panel migrated to " + e.PanelURL
}

type selfTest struct {
	TestID               int               `json:"testId"`
	Kind                 string            `json:"kind,omitempty"`
	RuleID               int               `json:"ruleId"`
	ForwardType          string            `json:"forwardType"`
	SourcePort           int               `json:"sourcePort"`
	Protocol             string            `json:"protocol"`
	Method               string            `json:"method"`
	TargetIP             string            `json:"targetIp"`
	TargetPort           int               `json:"targetPort"`
	TunnelID             int               `json:"tunnelId,omitempty"`
	WireGuardPeerID      string            `json:"wireGuardPeerId,omitempty"`
	ReverseGost          *reverseGostProbe `json:"reverseGost,omitempty"`
	runtimeActionsWaited bool
}

type fxpSpec struct {
	// Local staging metadata only, never sent to the runtime or persisted.
	removalEpoch  uint64
	removals      map[int][]fxpSpec
	ControlSocket string `json:"controlSocket,omitempty"`
	Role          string `json:"role"`
	// Reverse marks a ForwardX runtime whose private-side peer dials the
	// public entry. It is kept separate from Role so normal entry-group
	// lifecycle code can still be reused without confusing reverse and forward
	// runtimes that happen to share a tunnel id.
	Reverse                  bool              `json:"reverse,omitempty"`
	TransportVersion         string            `json:"transportVersion,omitempty"`
	V3Transport              string            `json:"v3Transport,omitempty"`
	V3Host                   string            `json:"v3Host,omitempty"`
	V3Path                   string            `json:"v3Path,omitempty"`
	V3UserAgent              string            `json:"v3UserAgent,omitempty"`
	V3ServerName             string            `json:"v3ServerName,omitempty"`
	V3Multiplex              *bool             `json:"v3Multiplex,omitempty"`
	Entries                  []fxpSpec         `json:"entries,omitempty"`
	TunnelID                 int               `json:"tunnelId"`
	RuleID                   int               `json:"ruleId"`
	ListenPort               int               `json:"listenPort"`
	UDPListenPort            int               `json:"udpListenPort,omitempty"`
	ListenHost               string            `json:"listenHost,omitempty"`
	Protocol                 string            `json:"protocol"`
	ExitHost                 string            `json:"exitHost"`
	ExitPort                 int               `json:"exitPort"`
	UDPExitPort              int               `json:"udpExitPort,omitempty"`
	ExitPeerID               string            `json:"exitPeerId,omitempty"`
	Exits                    []fxpExitEndpoint `json:"exits,omitempty"`
	ExitStrategy             string            `json:"exitStrategy,omitempty"`
	TargetIP                 string            `json:"targetIp"`
	TargetPort               int               `json:"targetPort"`
	UDPTargets               []fxpUDPTarget    `json:"udpTargets,omitempty"`
	Key                      string            `json:"key"`
	LimitIn                  int64             `json:"limitIn"`
	LimitOut                 int64             `json:"limitOut"`
	MaxConnections           int               `json:"maxConnections"`
	MaxIPs                   int               `json:"maxIPs"`
	AccessScope              string            `json:"accessScope"`
	BlockHTTP                bool              `json:"blockHttp"`
	BlockSocks               bool              `json:"blockSocks"`
	BlockTLS                 bool              `json:"blockTls"`
	ProxyProtocolReceive     bool              `json:"proxyProtocolReceive"`
	ProxyProtocolSend        bool              `json:"proxyProtocolSend"`
	ProxyProtocolExitReceive bool              `json:"proxyProtocolExitReceive"`
	ProxyProtocolExitSend    bool              `json:"proxyProtocolExitSend"`
	ProxyProtocolVersion     int               `json:"proxyProtocolVersion"`
	TCPFastOpen              bool              `json:"tcpFastOpen"`
	PanelURL                 string            `json:"panelUrl,omitempty"`
	Token                    string            `json:"token,omitempty"`
	InstallationID           string            `json:"installationId,omitempty"`
	RelayExitHost            string            `json:"relayExitHost,omitempty"`
	RelayExitPort            int               `json:"relayExitPort,omitempty"`
	UDPRelayExitPort         int               `json:"udpRelayExitPort,omitempty"`
	RelayPeerID              string            `json:"relayPeerId,omitempty"`
	RelayKey                 string            `json:"relayKey,omitempty"`
	DNSGeneration            int               `json:"dnsGeneration,omitempty"`
	ReverseConnectHost       string            `json:"reverseConnectHost,omitempty"`
	ReverseListenPort        int               `json:"reverseListenPort,omitempty"`
	ReverseConnectPort       int               `json:"reverseConnectPort,omitempty"`
}

type fxpExitEndpoint struct {
	Host    string `json:"host"`
	Port    int    `json:"port"`
	UDPPort int    `json:"udpPort,omitempty"`
	Key     string `json:"key,omitempty"`
	PeerID  string `json:"peerId,omitempty"`
}

type fxpUDPTarget struct {
	RuleID     int    `json:"ruleId"`
	TargetIP   string `json:"targetIp"`
	TargetPort int    `json:"targetPort"`
}

type protocolPolicy = protocolguard.Policy

type guardRule struct {
	RuleID               int            `json:"ruleId"`
	TunnelID             int            `json:"tunnelId"`
	ListenPort           int            `json:"listenPort"`
	BindAddress          string         `json:"bindAddress"`
	TargetIP             string         `json:"targetIp"`
	TargetPort           int            `json:"targetPort"`
	BackendPort          int            `json:"backendPort"`
	BackendForwardType   string         `json:"backendForwardType"`
	Protocol             string         `json:"protocol"`
	Policy               protocolPolicy `json:"policy"`
	ProxyProtocolReceive bool           `json:"proxyProtocolReceive"`
	ProxyProtocolSend    bool           `json:"proxyProtocolSend"`
	ProxyProtocolVersion int            `json:"proxyProtocolVersion"`
	LimitIn              int64          `json:"limitIn"`
	LimitOut             int64          `json:"limitOut"`
	RateLimitScope       string         `json:"rateLimitScope"`
}

func main() {
	// The Agent is idle for long periods between heartbeats. Let the Go GC
	// reclaim startup and control-plane garbage earlier instead of holding a
	// 100% heap-growth target. Explicit operator GOGC settings still win.
	if os.Getenv("GOGC") == "" {
		debug.SetGCPercent(25)
	}
	if len(os.Args) > 1 && os.Args[1] == "--plugin-bbr" {
		if err := runBBRPlugin(os.Args[2:], os.Stdout); err != nil {
			fmt.Fprintln(os.Stderr, "BBR 管理失败："+err.Error())
			os.Exit(1)
		}
		return
	}
	configPath := flag.String("config", defaultConfigPath, "config file")
	onceRegister := flag.Bool("register", false, "register and exit")
	flag.Parse()

	resolvedConfigPath, cfg, err := loadConfigWithFallback(*configPath)
	if err != nil {
		fatal("load config: %v", err)
	}
	if cfg.Interval <= 0 {
		cfg.Interval = 30
	}
	cfg.PanelURL = strings.TrimRight(cfg.PanelURL, "/")
	activeConfigPath = resolvedConfigPath
	if err := initializeAgentInstallation(resolvedConfigPath, cfg.Token); err != nil {
		fatal("load installation identity: %v", err)
	}
	if err := configureAgentManagementProxy(cfg.ProxyURL); err != nil {
		fatal("proxy configuration: %v", err)
	}
	setRuntimePanelURL(cfg.PanelURL)
	runtimeAgentToken.Store(cfg.Token)
	initializePanelMigration(cfg)

	if *onceRegister {
		if err := register(cfg); err != nil {
			fatal("register: %v", err)
		}
		return
	}
	stateLock, err := acquireAgentStateLock(trafficStateDir)
	if err != nil {
		fatal("acquire Agent state lock: %v", err)
	}
	defer stateLock.Close()
	restoreCountingChainStates(agentBootID)

	startAgentLogMaintenance()
	// Register and start the communication/reconciliation loops before restoring
	// persisted runtimes. Runtime restore can involve many FXP listeners and
	// several seconds of readiness checks; keeping it off the startup path lets
	// the panel send the desired state immediately. The action queue and FXP
	// control lock make restore and server-driven reconciliation idempotent when
	// they overlap.
	if err := register(cfg); err != nil {
		// Registration is intentionally non-fatal; the regular heartbeat path
		// will retry communication. Keep the failure visible in the Agent log so
		// an installation that never reaches the panel is diagnosable.
		logAgentCommError("register", err)
	} else if shouldLogAgentReport("register-ok", agentHeartbeatSummaryLogInterval) {
		logf("agent registration succeeded version=%s", Version)
	}
	resetDesiredActionRecordsAfterAgentUpgrade()
	startDesiredActionRecordsFlusher()
	startActionStatusReporter()
	startPluginAgentTaskWorkers(cfg)
	go actionWorker()
	go selfTestPoller(cfg)
	go agentEventStream(cfg)
	// Probe the lightweight presence endpoint immediately.  Waiting for the
	// first full reconciliation response leaves a freshly restarted Agent
	// invisible while rule restoration or a network transition is still in
	// progress.  Older panels answer with 404/405 and heartbeatPresenceRequest
	// disables the probe and wakes the legacy heartbeat path automatically.
	agentPresenceSupported.Store(true)
	go agentPresenceLoop(cfg)
	go agentMetricsScheduler(cfg)
	go agentDNSWatchScheduler()
	go func() {
		if agentSuperseded.Load() {
			return
		}
		restorePersistedForwardXRuntimes(cfg)
		wakeHeartbeat()
	}()
	lastFullHeartbeatAt := time.Time{}
	metricsOnlyMode := false
	for {
		pending := atomic.LoadInt64(&actionPendingCount)
		if agentSuperseded.Load() {
			time.Sleep(time.Minute)
			continue
		}
		fromSSE := heartbeatWakeFromSSE.Swap(false)
		urgentRefresh := heartbeatUrgentWakeFromSSE.Swap(false)
		forceReconcileWake := heartbeatForceReconcileWake.Swap(false)
		metricsWake := heartbeatMetricsWake.Swap(false)
		now := time.Now()
		if pending > 0 {
			if shouldLogAgentReport("heartbeat-pending-continue", agentReportLogInterval) {
				logf("heartbeat continue while actions pending=%d queued=%d workers=%d/%d fromSSE=%v", pending, len(actionQueue), atomic.LoadInt64(&actionWorkerStartedCount), actionWorkerConcurrency, fromSSE)
			}
		}
		// SSE 唤醒 + 有 actions 正在处理：只发轻量 keepalive（不做 readiness 扫描，
		// 仅上报指标并告知面板 Agent 正忙）。完整心跳由定时器或下一次 SSE 唤醒触发。
		useActionBacklogKeepalive := !forceReconcileWake && shouldUseBusyHeartbeat(fromSSE, urgentRefresh, pending, lastFullHeartbeatAt, now)
		useMetricsOnlyHeartbeat := shouldUseMetricsOnlyHeartbeat(metricsOnlyMode || metricsWake, fromSSE, urgentRefresh, forceReconcileWake, pending, lastFullHeartbeatAt, now)
		if useActionBacklogKeepalive || useMetricsOnlyHeartbeat {
			result, err := heartbeatKeepalive(cfg)
			requestSkipped := errors.Is(err, errHeartbeatRequestInFlight)
			if requestSkipped {
				restoreHeartbeatWakeIntent(fromSSE, urgentRefresh, forceReconcileWake)
				if metricsWake {
					heartbeatMetricsWake.Store(true)
				}
			}
			if err != nil && !requestSkipped {
				recordPanelMigrationHeartbeatFailure(cfg, err)
				logAgentCommError("heartbeat-keepalive", err)
			} else {
				if err == nil {
					recordPanelMigrationHeartbeatSuccess()
					lastMetricsHeartbeatAt.Store(time.Now().UnixMilli())
					metricsOnlyMode = result.MetricsOnly
				}
			}
			nextInterval := result.NextInterval
			if requestSkipped {
				nextInterval = int(agentPresenceInterval / time.Second)
			} else if err != nil {
				nextInterval = cfg.Interval
			} else if nextInterval < 2 {
				nextInterval = cfg.Interval
			}
			if nextInterval < 2 {
				nextInterval = 2
			}
			select {
			case <-heartbeatWakeCh:
			case <-time.After(time.Duration(nextInterval) * time.Second):
			}
			continue
		} else {
			forceFullAudit := metricsOnlyMode && !lastFullHeartbeatAt.IsZero() && now.Sub(lastFullHeartbeatAt) >= agentFullHeartbeatInterval
			result, err := heartbeat(cfg, fromSSE || urgentRefresh || forceReconcileWake || forceFullAudit)
			requestSkipped := errors.Is(err, errHeartbeatRequestInFlight)
			if requestSkipped {
				restoreHeartbeatWakeIntent(fromSSE, urgentRefresh, forceReconcileWake || forceFullAudit)
				if metricsWake {
					heartbeatMetricsWake.Store(true)
				}
			}
			if err != nil && !requestSkipped {
				recordPanelMigrationHeartbeatFailure(cfg, err)
				logAgentCommError("heartbeat", err)
			} else {
				if err == nil {
					recordPanelMigrationHeartbeatSuccess()
					lastMetricsHeartbeatAt.Store(time.Now().UnixMilli())
					metricsOnlyMode = result.MetricsOnly
					if !result.ReconciliationCoalesced {
						lastFullHeartbeatAt = time.Now()
					}
				}
			}
			nextInterval := result.NextInterval
			if requestSkipped {
				nextInterval = int(agentPresenceInterval / time.Second)
			} else if err != nil {
				nextInterval = cfg.Interval
			} else if result.ReconciliationCoalesced {
				nextInterval = 5
			} else {
				nextInterval = successfulHeartbeatDelaySeconds(
					nextInterval,
					cfg.Interval,
					agentPresenceSupported.Load(),
					agentEventStreamConnected.Load(),
				)
				nextInterval = jitterSuccessfulHeartbeatDelaySeconds(nextInterval)
			}
			if nextInterval < 2 {
				nextInterval = 2
			}
			select {
			case <-heartbeatWakeCh:
			case <-time.After(time.Duration(nextInterval) * time.Second):
			}
			continue
		}
	}
}

func successfulHeartbeatDelaySeconds(serverInterval int, fallbackInterval int, presenceSupported bool, eventStreamConnected bool) int {
	interval := serverInterval
	if interval <= 0 {
		interval = fallbackInterval
	}
	if presenceSupported {
		// New Agents schedule service and link probes locally. A service probe's
		// short interval must not force an expensive full panel reconciliation.
		// Values up to three seconds are reserved for interactive work and live
		// metrics, while SSE wakes configuration changes immediately.
		if eventStreamConnected && interval > agentInteractiveHeartbeatMaxIntervalSeconds {
			interval = int(agentFullHeartbeatInterval / time.Second)
		} else if !eventStreamConnected && interval > agentIdleHeartbeatIntervalSeconds {
			interval = agentIdleHeartbeatIntervalSeconds
		}
	}
	if interval < 2 {
		interval = 2
	}
	return interval
}

func jitterSuccessfulHeartbeatDelaySeconds(seconds int) int {
	if seconds < 60 {
		return seconds
	}
	base := time.Duration(seconds) * time.Second
	jittered := stableIntervalJitterBelow(base, agentBootID+":full-heartbeat", agentPeriodicJitterPercent)
	return max(2, int(jittered/time.Second))
}

func heartbeatStateSnapshotCopy() heartbeatStateSnapshot {
	heartbeatStateMu.Lock()
	defer heartbeatStateMu.Unlock()
	return heartbeatStateSnapshot{
		RunningRules:       append([]runningRule(nil), heartbeatStateCache.RunningRules...),
		RuleLatencyProbes:  append([]ruleLatencyProbe(nil), heartbeatStateCache.RuleLatencyProbes...),
		TunnelProbes:       append([]tunnelProbe(nil), heartbeatStateCache.TunnelProbes...),
		ForwardGroupProbes: append([]forwardGroupProbe(nil), heartbeatStateCache.ForwardGroupProbes...),
		HostProbeServices:  append([]hostProbeServiceProbe(nil), heartbeatStateCache.HostProbeServices...),
		GuardRules:         append([]guardRule(nil), heartbeatStateCache.GuardRules...),
		DNSWatch:           append([]dnsWatchItem(nil), heartbeatStateCache.DNSWatch...),
	}
}

func nextHeartbeatRetryInterval(previous time.Duration) time.Duration {
	if previous < agentHeartbeatRetryMinInterval {
		return agentHeartbeatRetryMinInterval
	}
	next := previous * 2
	if next > agentHeartbeatRetryMaxInterval {
		return agentHeartbeatRetryMaxInterval
	}
	return next
}

type heartbeatRetryState struct {
	failures int
	delay    time.Duration
	pending  bool
}

func (state *heartbeatRetryState) active() bool {
	return state.pending
}

var errHeartbeatRequestInFlight = errors.New("another heartbeat request is already in flight")
var errHeartbeatRetrySuperseded = errors.New("heartbeat retry canceled by a successful heartbeat")

// A full reconciliation may occupy its HTTP client for up to 60 seconds.
// Presence needs its own single-flight lane so that slow work cannot suppress
// liveness, while the shared success generation still cancels stale retries.
type heartbeatRequestLane uint8

const (
	heartbeatRequestLaneFull heartbeatRequestLane = iota
	heartbeatRequestLanePresence
	heartbeatRequestLaneCount
)

type heartbeatRequestCoordinator struct {
	mu                sync.Mutex
	inFlight          [heartbeatRequestLaneCount]bool
	successGeneration uint64
	successCh         chan struct{}
}

func newHeartbeatRequestCoordinator() *heartbeatRequestCoordinator {
	return &heartbeatRequestCoordinator{successCh: make(chan struct{})}
}

func (coordinator *heartbeatRequestCoordinator) tryStart(lane heartbeatRequestLane) (func(bool), bool) {
	finish, _, ok := coordinator.tryStartTracked(lane)
	return finish, ok
}

func (coordinator *heartbeatRequestCoordinator) tryStartTracked(lane heartbeatRequestLane) (func(bool), uint64, bool) {
	coordinator.mu.Lock()
	defer coordinator.mu.Unlock()
	if coordinator.inFlight[lane] {
		return nil, coordinator.successGeneration, false
	}
	return coordinator.startLocked(lane), coordinator.successGeneration, true
}

func (coordinator *heartbeatRequestCoordinator) tryStartIfGeneration(lane heartbeatRequestLane, expected uint64) (func(bool), error) {
	coordinator.mu.Lock()
	defer coordinator.mu.Unlock()
	if coordinator.successGeneration != expected {
		return nil, errHeartbeatRetrySuperseded
	}
	if coordinator.inFlight[lane] {
		return nil, errHeartbeatRequestInFlight
	}
	return coordinator.startLocked(lane), nil
}

func (coordinator *heartbeatRequestCoordinator) startLocked(lane heartbeatRequestLane) func(bool) {
	coordinator.inFlight[lane] = true
	var once sync.Once
	return func(success bool) {
		once.Do(func() {
			coordinator.mu.Lock()
			coordinator.inFlight[lane] = false
			if success {
				coordinator.successGeneration++
				close(coordinator.successCh)
				coordinator.successCh = make(chan struct{})
			}
			coordinator.mu.Unlock()
		})
	}
}

func (coordinator *heartbeatRequestCoordinator) successSnapshot() (uint64, <-chan struct{}) {
	coordinator.mu.Lock()
	defer coordinator.mu.Unlock()
	return coordinator.successGeneration, coordinator.successCh
}

var heartbeatRequests = newHeartbeatRequestCoordinator()

func (state *heartbeatRetryState) reset() {
	state.failures = 0
	state.delay = 0
	state.pending = false
}

// failure returns the next delay and whether the next request belongs to the
// current retry burst. Four retries plus the initial request bound each burst
// to five attempts; a later scheduled heartbeat starts a fresh burst.
func (state *heartbeatRetryState) failure(err error) (time.Duration, bool) {
	state.pending = true
	if !isRetryableHeartbeatError(err) {
		state.failures = 0
		state.delay = 0
		return agentHeartbeatRetryCooldown, false
	}
	state.failures++
	if state.failures > agentHeartbeatRetryLimit {
		state.failures = 0
		state.delay = 0
		return agentHeartbeatRetryCooldown, false
	}
	state.delay = nextHeartbeatRetryInterval(state.delay)
	return state.delay, true
}

func signalHeartbeatWake() {
	select {
	case heartbeatWakeCh <- struct{}{}:
	default:
	}
}

func restoreHeartbeatWakeIntent(fromSSE bool, urgentRefresh bool, forceReconcile bool) {
	if fromSSE {
		heartbeatWakeFromSSE.Store(true)
	}
	if urgentRefresh {
		heartbeatUrgentWakeFromSSE.Store(true)
	}
	if forceReconcile {
		heartbeatForceReconcileWake.Store(true)
	}
}

func wakeHeartbeat() {
	heartbeatForceReconcileWake.Store(true)
	signalHeartbeatWake()
}

// Presence remains collection-free. It can wake the existing serialized
// metrics lane when SSE is unavailable, without forcing a runtime audit.
func requestMetricsHeartbeat(refresh bool, now time.Time) {
	last := lastMetricsHeartbeatAt.Load()
	if !refresh || (last > 0 && now.UnixMilli()-last < 3000) {
		return
	}
	heartbeatMetricsWake.Store(true)
	signalHeartbeatWake()
}

// wakeHeartbeatFromSSE 由 SSE 推送触发，标记本次唤醒来源为 SSE。
// 主循环据此判断：若 Agent 正忙（actions pending），只发轻量 keepalive，
// 避免在 churn 窗口内重复执行 ss/systemctl/config 全扫描。
func shouldUseBusyHeartbeat(fromSSE bool, urgentRefresh bool, pending int64, lastFullHeartbeatAt time.Time, now time.Time) bool {
	return fromSSE && !urgentRefresh && pending > 0 && !lastFullHeartbeatAt.IsZero() && now.Sub(lastFullHeartbeatAt) < actionBacklogKeepaliveInterval
}

func shouldUseMetricsOnlyHeartbeat(metricsOnly bool, fromSSE bool, urgentRefresh bool, forceReconcileWake bool, pending int64, lastFullHeartbeatAt time.Time, now time.Time) bool {
	return metricsOnly && !fromSSE && !urgentRefresh && !forceReconcileWake && pending == 0 &&
		!lastFullHeartbeatAt.IsZero() && now.Sub(lastFullHeartbeatAt) < agentFullHeartbeatInterval
}

func wakeHeartbeatFromSSE(urgent bool) {
	heartbeatWakeFromSSE.Store(true)
	if urgent {
		heartbeatUrgentWakeFromSSE.Store(true)
	}
	signalHeartbeatWake()
}

func wakeAgentMetricsScheduler() {
	select {
	case agentMetricsWakeCh <- struct{}{}:
	default:
	}
}

func retainForcedTCPingRequest() {
	agentMetricsForceTCPing.Store(true)
	// Pair with finishTCPingCollection so either side wakes after a busy collector releases.
	if atomic.LoadInt32(&tcpingCollectRunning) == 0 && atomic.LoadInt64(&actionPendingCount) == 0 {
		wakeAgentMetricsScheduler()
	}
}

func agentPresenceLoop(cfg Config) {
	delay := scheduledAgentPresenceInterval(0)
	var retries heartbeatRetryState
	retryGeneration := uint64(0)
	for {
		timer := time.NewTimer(delay)
		if retries.active() {
			generation, successCh := heartbeatRequests.successSnapshot()
			if generation != retryGeneration {
				if !timer.Stop() {
					select {
					case <-timer.C:
					default:
					}
				}
				retries.reset()
				delay = scheduledAgentPresenceInterval(0)
				continue
			}
			select {
			case <-timer.C:
			case <-successCh:
				if !timer.Stop() {
					select {
					case <-timer.C:
					default:
					}
				}
				retries.reset()
				delay = scheduledAgentPresenceInterval(0)
				continue
			}
		} else {
			<-timer.C
		}
		if !agentPresenceSupported.Load() {
			delay = scheduledAgentPresenceInterval(0)
			retries.reset()
			continue
		}
		// Keep public address discovery independent from the expensive full
		// heartbeat.  A manual address change can otherwise wait for the next
		// reconciliation cycle before the panel receives the new address and
		// starts the normal recovery path.
		publicIPs()
		retryAttempt := retries.active()
		var nextInterval int
		var attemptGeneration uint64
		var err error
		if retryAttempt {
			nextInterval, attemptGeneration, err = heartbeatPresenceRetry(cfg, retryGeneration)
		} else {
			nextInterval, attemptGeneration, err = heartbeatPresence(cfg)
		}
		if errors.Is(err, errHeartbeatRetrySuperseded) {
			retries.reset()
			delay = scheduledAgentPresenceInterval(0)
			continue
		}
		if errors.Is(err, errHeartbeatRequestInFlight) {
			if retryAttempt {
				delay = agentPresenceMinInterval
			} else {
				delay = scheduledAgentPresenceInterval(0)
			}
			continue
		}
		if err != nil {
			logAgentCommError("presence", err)
			currentGeneration, _ := heartbeatRequests.successSnapshot()
			if currentGeneration != attemptGeneration {
				retries.reset()
				delay = scheduledAgentPresenceInterval(0)
				continue
			}
			var retrying bool
			delay, retrying = retries.failure(err)
			retryGeneration = currentGeneration
			if !retrying && shouldLogAgentReport("presence-retry-paused", agentReportLogInterval) {
				logf("presence retry burst stopped; next scheduled attempt in %s: %v", delay, err)
			}
			continue
		}
		retries.reset()
		delay = scheduledAgentPresenceInterval(nextInterval)
	}
}

func boundedAgentPresenceInterval(serverIntervalSeconds int) time.Duration {
	interval := agentPresenceInterval
	if serverIntervalSeconds > 0 {
		interval = time.Duration(serverIntervalSeconds) * time.Second
	}
	if interval < agentPresenceMinInterval {
		return agentPresenceMinInterval
	}
	if interval > agentPresenceMaxInterval {
		return agentPresenceMaxInterval
	}
	return interval
}

func scheduledAgentPresenceInterval(serverIntervalSeconds int) time.Duration {
	upperBound := boundedAgentPresenceInterval(serverIntervalSeconds)
	delay := stableIntervalJitterBelow(
		upperBound,
		agentBootID+":presence",
		agentPeriodicJitterPercent,
	)
	if delay < agentPresenceMinInterval {
		return agentPresenceMinInterval
	}
	return delay
}

func agentMetricsScheduler(cfg Config) {
	ticker := time.NewTicker(agentMetricsSchedulerResolution)
	defer ticker.Stop()
	for {
		select {
		case <-ticker.C:
			scheduleTrafficCollection(cfg)
			force := agentMetricsForceTCPing.Swap(false)
			if !scheduleAgentTCPing(cfg, force) && force {
				retainForcedTCPingRequest()
			}
		case <-agentMetricsWakeCh:
			force := agentMetricsForceTCPing.Swap(false)
			state := heartbeatStateSnapshotCopy()
			prioritizeTrafficCollectionForRules(len(state.RunningRules))
			scheduleTrafficCollection(cfg)
			if force && !scheduleAgentTCPing(cfg, true) {
				retainForcedTCPingRequest()
			}
		}
	}
}

func scheduleAgentTCPing(cfg Config, force bool) bool {
	if force && atomic.LoadInt64(&actionPendingCount) > 0 {
		retainForcedTCPingRequest()
		force = false
	}
	state := heartbeatStateSnapshotCopy()
	interval := tcpingDueInterval(
		state.HostProbeServices,
		len(state.RunningRules)+len(state.RuleLatencyProbes),
		len(state.TunnelProbes)+len(state.ForwardGroupProbes),
	)
	interval = agentPeriodicInterval(interval, "tcping")
	interval = capForwardGroupHealthProbeInterval(interval, state.ForwardGroupProbes)
	for _, rule := range state.RunningRules {
		interval = capForwardGroupHealthSpecInterval(interval, rule.GroupHealth)
	}
	for _, probe := range state.RuleLatencyProbes {
		interval = capForwardGroupHealthSpecInterval(interval, probe.GroupHealth)
	}
	tcpingScheduleMu.Lock()
	due := lastTCPingAt.IsZero() || time.Since(lastTCPingAt) >= interval
	tcpingScheduleMu.Unlock()
	// A service can become due between global (jittered) TCPing ticks. Do not
	// make it wait another whole cycle just because other probes ran recently.
	servicesOnly := !force && !due
	if servicesOnly && !agentServiceProbeSchedule.due(state.HostProbeServices, time.Now()) {
		return false
	}
	if scheduleTCPingCollectionMode(cfg, state.RuleLatencyProbes, state.TunnelProbes, state.ForwardGroupProbes, state.HostProbeServices, force, servicesOnly) {
		if !servicesOnly {
			tcpingScheduleMu.Lock()
			lastTCPingAt = time.Now()
			tcpingScheduleMu.Unlock()
		}
		return true
	}
	return false
}

func capForwardGroupHealthProbeInterval(interval time.Duration, probes []forwardGroupProbe) time.Duration {
	for _, probe := range probes {
		probeType := strings.ToLower(strings.TrimSpace(probe.ProbeType))
		if probeType != "china" && probeType != "entry" {
			continue
		}
		interval = capForwardGroupHealthSpecInterval(interval, &forwardGroupHealthSpec{
			FailoverSeconds: probe.FailoverSeconds,
			RecoverSeconds:  probe.RecoverSeconds,
		})
	}
	return interval
}

func capForwardGroupHealthSpecInterval(interval time.Duration, health *forwardGroupHealthSpec) time.Duration {
	if health == nil {
		return interval
	}
	windowSeconds := health.FailoverSeconds
	if windowSeconds <= 0 || (health.RecoverSeconds > 0 && health.RecoverSeconds < windowSeconds) {
		windowSeconds = health.RecoverSeconds
	}
	if windowSeconds <= 0 {
		windowSeconds = 60
	}
	probeInterval := time.Duration(windowSeconds) * time.Second / 2
	if probeInterval < 5*time.Second {
		probeInterval = 5 * time.Second
	}
	if probeInterval > agentForwardGroupHealthProbeMaxInterval {
		probeInterval = agentForwardGroupHealthProbeMaxInterval
	}
	if interval > probeInterval {
		return probeInterval
	}
	return interval
}

func register(cfg Config) error {
	if agentSuperseded.Load() {
		return nil
	}
	ipv4, ipv6 := publicIPs()
	ipv4Addresses, ipv6Addresses := publicAddressInventory()
	primaryIP := ipv4
	if primaryIP == "" {
		primaryIP = ipv6
	}
	if primaryIP == "" {
		primaryIP = "unknown"
	}
	payload := map[string]any{
		"token":         cfg.Token,
		"ip":            primaryIP,
		"ipv4":          ipv4,
		"ipv6":          ipv6,
		"osInfo":        osInfo(),
		"cpuInfo":       cpuInfo(),
		"memoryTotal":   memTotal(),
		"agentVersion":  Version,
		"ipv4Addresses": ipv4Addresses,
		"ipv6Addresses": ipv6Addresses,
	}
	var out map[string]any
	if err := post(cfg, "/api/agent/register", payload, &out); err != nil {
		return err
	}
	if !agentSuperseded.Load() {
		agentInstallationRegistered.Store(true)
	}
	return nil
}

// logHeartbeatResponse records the control-plane result without including the
// request payload (which may contain target addresses or other user data).
// Stable heartbeats are sampled; responses that require work are sampled more
// frequently so a stalled reconciliation can be diagnosed promptly.
func logHeartbeatResponse(mode string, resp *heartbeatResp, duration time.Duration) {
	if resp == nil {
		return
	}
	mode = strings.TrimSpace(mode)
	if mode == "" {
		mode = "full"
	}
	desiredActions := 0
	if resp.DesiredState != nil {
		desiredActions = len(resp.DesiredState.Actions)
	}
	anomalous := resp.RequestLocalState
	anomalous = anomalous || resp.ReconciliationCoalesced
	anomalous = anomalous || resp.AgentUpgrade != nil || resp.PanelMigration != nil
	anomalous = anomalous || len(resp.Actions) > 0 || len(resp.SelfTests) > 0
	anomalous = anomalous || len(resp.LookingGlassTests) > 0 || len(resp.Iperf3Tasks) > 0 || len(resp.LinkSpeedTasks) > 0 || len(resp.StreamUnlockTests) > 0 || len(resp.PluginTasks) > 0 || len(resp.IPSwitchTasks) > 0
	interval := agentHeartbeatSummaryLogInterval
	if anomalous {
		interval = agentReportLogInterval
	}
	if !shouldLogAgentReport("heartbeat-response:"+mode, interval) {
		return
	}
	receivedRevision, appliedRevision, _, _ := desiredRevisionSnapshot()
	logf(
		"heartbeat response mode=%s duration=%s actions=%d desiredActions=%d runningRules=%d tunnelProbes=%d "+
			"selfTests=%d interactive=%d/%d/%d next=%ds coalesced=%v requestLocalState=%v "+
			"metricsOnly=%v forceTcping=%v pendingActions=%d queued=%d ingress=%d workers=%d/%d "+
			"revisions=%d/%d eventStream=%v",
		mode,
		duration.Round(time.Millisecond),
		len(resp.Actions),
		desiredActions,
		len(resp.RunningRules),
		len(resp.TunnelProbes),
		len(resp.SelfTests),
		len(resp.LookingGlassTests),
		len(resp.Iperf3Tasks),
		len(resp.PluginTasks),
		resp.NextInterval,
		resp.ReconciliationCoalesced,
		resp.RequestLocalState,
		resp.MetricsOnly,
		resp.ForceTCPing,
		atomic.LoadInt64(&actionPendingCount),
		len(actionQueue),
		actionIngress.len(),
		atomic.LoadInt64(&actionWorkerStartedCount),
		actionWorkerConcurrency,
		receivedRevision,
		appliedRevision,
		agentEventStreamConnected.Load(),
	)
}

func heartbeatStaticChanged(a, b heartbeatStaticSnapshot) bool {
	return a.PrimaryIP != b.PrimaryIP ||
		a.IPv4 != b.IPv4 ||
		a.IPv6 != b.IPv6 ||
		a.DefaultNetworkInterface != b.DefaultNetworkInterface ||
		a.CPUInfo != b.CPUInfo ||
		a.MemoryTotal != b.MemoryTotal ||
		a.SwapTotal != b.SwapTotal ||
		a.DiskTotal != b.DiskTotal ||
		a.Version != b.Version
}

func shouldCommitHeartbeatStaticReport(compactEnabled bool, shouldReportStatic bool, reconciliationCoalesced bool) bool {
	return !reconciliationCoalesced && (!compactEnabled || shouldReportStatic)
}

func defaultNetworkInterface() string {
	if runtime.GOOS != "linux" {
		return ""
	}
	if raw, err := os.ReadFile("/proc/net/route"); err == nil {
		if name := defaultIPv4NetworkInterface(raw); name != "" {
			return name
		}
	}
	if raw, err := os.ReadFile("/proc/net/ipv6_route"); err == nil {
		return defaultIPv6NetworkInterface(raw)
	}
	return ""
}

func mimicEnvironment(force bool) mimicEnvironmentReport {
	mimicEnvironmentMu.Lock()
	defer mimicEnvironmentMu.Unlock()
	if !force && !mimicEnvironmentCheckedAt.IsZero() && time.Since(mimicEnvironmentCheckedAt) < 30*time.Second {
		return mimicEnvironmentCached
	}
	report := inspectMimicEnvironment(runtime.GOOS, commandExists, func() bool {
		_, err := os.Stat("/sys/module/mimic")
		return err == nil
	}, runMimicEnvironmentCommand)
	mimicEnvironmentCached = report
	mimicEnvironmentCheckedAt = time.Now()
	return report
}

func invalidateMimicEnvironmentCache() {
	mimicEnvironmentMu.Lock()
	mimicEnvironmentCached = mimicEnvironmentReport{}
	mimicEnvironmentCheckedAt = time.Time{}
	mimicEnvironmentMu.Unlock()
}

func mimicRuntimeEnvironment() mimicEnvironmentReport {
	report := mimicEnvironment(true)
	if !report.Available {
		return report
	}
	output, err := runMimicEnvironmentCommand("modprobe", "mimic")
	if err != nil {
		report.Available = false
		report.ModuleReady = false
		report.Status = "kernel-module-load-failed"
		report.Message = compactMimicEnvironmentOutput(output, 160)
		if report.Message == "" {
			report.Message = err.Error()
		}
		mimicEnvironmentMu.Lock()
		mimicEnvironmentCached = report
		mimicEnvironmentCheckedAt = time.Now()
		mimicEnvironmentMu.Unlock()
	}
	return report
}

func inspectMimicEnvironment(
	goos string,
	hasCommand func(string) bool,
	moduleLoaded func() bool,
	runCommand func(string, ...string) (string, error),
) mimicEnvironmentReport {
	report := mimicEnvironmentReport{Status: "unknown"}
	if goos != "linux" {
		report.Status = "unsupported-os"
		report.Message = "mimic requires Linux"
		return report
	}
	if !hasCommand("mimic") {
		report.Status = "command-missing"
		report.Message = "mimic command is not installed"
		return report
	}
	report.CommandReady = true
	if output, err := runCommand("mimic", "--version"); err == nil {
		report.Version = compactMimicEnvironmentOutput(output, 64)
	} else {
		report.Status = "command-unusable"
		report.Message = compactMimicEnvironmentOutput(output, 160)
		if report.Message == "" {
			report.Message = err.Error()
		}
		return report
	}
	if moduleLoaded() {
		report.ModuleReady = true
	} else {
		var output string
		var moduleErr error
		switch {
		case hasCommand("modprobe"):
			output, moduleErr = runCommand("modprobe", "-n", "mimic")
		case hasCommand("modinfo"):
			output, moduleErr = runCommand("modinfo", "mimic")
		default:
			report.Status = "module-check-unavailable"
			report.Message = "modprobe and modinfo are unavailable"
			return report
		}
		if moduleErr != nil {
			report.Status = "kernel-module-missing"
			report.Message = compactMimicEnvironmentOutput(output, 160)
			if report.Message == "" {
				report.Message = moduleErr.Error()
			}
			return report
		}
		report.ModuleReady = true
	}
	report.Available = report.CommandReady && report.ModuleReady
	report.Status = "ready"
	return report
}

func runMimicEnvironmentCommand(name string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	output, err := exec.CommandContext(ctx, name, args...).CombinedOutput()
	if ctx.Err() == context.DeadlineExceeded {
		return string(output), fmt.Errorf("%s check timed out", name)
	}
	return string(output), err
}

func compactMimicEnvironmentOutput(value string, limit int) string {
	text := strings.Join(strings.Fields(strings.TrimSpace(value)), " ")
	if limit > 0 && len(text) > limit {
		return text[:limit]
	}
	return text
}

func defaultIPv4NetworkInterface(raw []byte) string {
	lines := strings.Split(string(raw), "\n")
	for _, line := range lines[1:] {
		fields := strings.Fields(line)
		if len(fields) < 4 || fields[1] != "00000000" {
			continue
		}
		flags, err := strconv.ParseUint(fields[3], 16, 64)
		if err != nil || flags&0x1 == 0 {
			continue
		}
		name := strings.TrimSpace(fields[0])
		if validNetworkInterfaceName(name) {
			return name
		}
	}
	return ""
}

func defaultIPv6NetworkInterface(raw []byte) string {
	for _, line := range strings.Split(string(raw), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 10 || strings.Trim(fields[0], "0") != "" {
			continue
		}
		prefixLength, err := strconv.ParseUint(fields[1], 16, 16)
		if err != nil || prefixLength != 0 {
			continue
		}
		flags, err := strconv.ParseUint(fields[len(fields)-2], 16, 64)
		if err != nil || flags&0x1 == 0 {
			continue
		}
		name := strings.TrimSpace(fields[len(fields)-1])
		if validNetworkInterfaceName(name) {
			return name
		}
	}
	return ""
}

func heartbeat(cfg Config, forceReconcile ...bool) (heartbeatResult, error) {
	if agentSuperseded.Load() {
		return heartbeatResult{NextInterval: 300}, nil
	}
	startedAt := time.Now()
	pruneAgentRuntimeData()
	ipv4, ipv6 := publicIPs()
	primaryIP := ipv4
	if primaryIP == "" {
		primaryIP = ipv6
	}
	dnsChanges := takePendingDNSChanges()
	memInfo := readMeminfo()
	memoryTotal := memTotalFrom(memInfo)
	memoryUsed := memUsedFrom(memInfo)
	swapTotal := swapTotalFrom(memInfo)
	swapUsed := swapUsedFrom(memInfo)
	diskUsageValue, diskUsed, diskTotal := diskStats()
	cpuUsageValue := cpuUsage()
	uptimeValue := uptime()
	receivedRevision, appliedRevision, receivedHash, appliedHash := desiredRevisionSnapshot()
	compactEnabled := compactAgentReports.Load()
	currentStatic := heartbeatStaticSnapshot{
		PrimaryIP:               primaryIP,
		IPv4:                    ipv4,
		IPv6:                    ipv6,
		DefaultNetworkInterface: defaultNetworkInterface(),
		CPUInfo:                 cpuInfo(),
		MemoryTotal:             memoryTotal,
		SwapTotal:               swapTotal,
		DiskTotal:               diskTotal,
		Version:                 Version,
	}
	previousStatic := heartbeatStaticReport
	shouldReportStatic := !previousStatic.Initialized ||
		heartbeatStaticChanged(currentStatic, previousStatic) ||
		time.Since(previousStatic.ReportedAt) >= heartbeatStaticReportInterval
	payload := map[string]any{}
	payload["linkSpeedSupported"] = true
	payload["agentBootId"] = agentBootID
	payload["agentBootedAt"] = time.Now().Unix() - uptimeValue
	payload["agentProcessId"] = os.Getpid()
	payload["agentProcessStartedAt"] = agentProcessStartedAt.Unix()
	payload["agentLastReceivedRevision"] = receivedRevision
	payload["agentLastAppliedRevision"] = appliedRevision
	payload["agentLastReceivedHash"] = receivedHash
	payload["agentLastAppliedHash"] = appliedHash
	payload["fxpEndpointEvents"] = fxpEndpointEventsSnapshot()
	if compactEnabled {
		payload["m"] = []any{
			cpuUsageValue,
			usagePercent(memoryUsed, memoryTotal),
			memoryUsed,
			memoryTotal,
			usagePercent(swapUsed, swapTotal),
			swapUsed,
			swapTotal,
			netBytes(0),
			netBytes(1),
			diskUsageValue,
			diskUsed,
			diskTotal,
			uptimeValue,
		}
	} else {
		payload = map[string]any{
			"cpuUsage":     cpuUsageValue,
			"memoryUsage":  usagePercent(memoryUsed, memoryTotal),
			"memoryUsed":   memoryUsed,
			"memoryTotal":  memoryTotal,
			"swapUsage":    usagePercent(swapUsed, swapTotal),
			"swapUsed":     swapUsed,
			"swapTotal":    swapTotal,
			"networkIn":    netBytes(0),
			"networkOut":   netBytes(1),
			"diskUsage":    diskUsageValue,
			"diskUsed":     diskUsed,
			"diskTotal":    diskTotal,
			"uptime":       uptimeValue,
			"cpuInfo":      currentStatic.CPUInfo,
			"agentVersion": Version,
		}
	}
	if len(forceReconcile) > 0 && forceReconcile[0] {
		payload["forceReconcile"] = true
	}
	payload["agentVersion"] = Version
	payload["loadAverage"] = systemLoadAverage()
	payload["connectionStats"] = systemConnectionStats()
	pluginVersions, pluginSyncSignatures := installedPluginInventory()
	forwardTools, forwardToolsCheckedAt := forwardToolInventory()
	payload["forwardTools"] = forwardTools
	payload["ipSwitchSupported"] = true
	payload["ipv4Addresses"], payload["ipv6Addresses"] = publicAddressInventory()
	payload["forwardToolsCheckedAt"] = forwardToolsCheckedAt
	payload["pluginVersions"] = pluginVersions
	payload["pluginSyncSignatures"] = pluginSyncSignatures
	payload["mimicEnvironment"] = mimicEnvironment(false)
	if (!compactEnabled || shouldReportStatic) && primaryIP != "" {
		payload["ip"] = primaryIP
	}
	if (!compactEnabled || shouldReportStatic) && ipv4 != "" {
		payload["ipv4"] = ipv4
	}
	if (!compactEnabled || shouldReportStatic) && ipv6 != "" {
		payload["ipv6"] = ipv6
	}
	if compactEnabled && shouldReportStatic {
		payload["cpuInfo"] = currentStatic.CPUInfo
		payload["agentVersion"] = Version
	}
	if currentStatic.DefaultNetworkInterface != "" {
		payload["defaultNetworkInterface"] = currentStatic.DefaultNetworkInterface
	}
	payload["nginxTargetIssues"] = nginxIssueSnapshot()
	if len(dnsChanges) > 0 {
		payload["dnsChanged"] = dnsChanges
	}
	if signatures := heartbeatStateSignaturePayload(); len(signatures) > 0 {
		payload["stateSignatures"] = signatures
	}
	if signature, localState := localRuntimeStateForHeartbeat(); signature != "" {
		payload["localStateSignature"] = signature
		if localState != nil {
			payload["localState"] = localState
		}
	}
	var resp heartbeatResp
	if err := postHeartbeat(cfg, "/api/agent/heartbeat", payload, &resp); err != nil {
		queuePendingDNSChanges(dnsChanges)
		var migrated migratedPanelError
		if errors.As(err, &migrated) {
			if switchToCommittedPanel(cfg, migrated.PanelURL, "", "old panel redirect") {
				return heartbeatResult{NextInterval: cfg.Interval}, nil
			}
		}
		return heartbeatResult{NextInterval: cfg.Interval}, err
	}
	logHeartbeatResponse("full", &resp, time.Since(startedAt))
	if agentSuperseded.Load() {
		return heartbeatResult{NextInterval: 300}, nil
	}
	compactAgentReports.Store(resp.CompactReports)
	agentPresenceSupported.Store(resp.PresenceSupported)
	if resp.TrafficReportInterval > 0 {
		setActiveTrafficReportIntervalSeconds(resp.TrafficReportInterval)
	}
	preserveDNSChangesAfterHeartbeat(dnsChanges, resp.ReconciliationCoalesced || resp.RequestLocalState)
	if shouldCommitHeartbeatStaticReport(compactEnabled, shouldReportStatic, resp.ReconciliationCoalesced) {
		currentStatic.ReportedAt = time.Now()
		currentStatic.Initialized = true
		heartbeatStaticReport = currentStatic
	}
	if handlePanelMigrationDirective(cfg, resp.PanelMigration) {
		return heartbeatResult{NextInterval: cfg.Interval}, nil
	}
	syncPanelURLFromResponse(resp.PanelURL)
	handleTrafficShutdownCheck(cfg, resp.TrafficShutdownCheck)
	if resp.AgentUpgrade != nil {
		if handleLegacyPanelMigrationUpgrade(cfg, resp.AgentUpgrade) {
			return heartbeatResult{NextInterval: cfg.Interval}, nil
		}
		go selfUpgrade(cfg, resp.AgentUpgrade)
	}
	// Interactive tasks are independent from desired-state reconciliation. Accept
	// them before an early local-state return so a heartbeat response cannot drop
	// a task while the Agent is rebuilding its runtime snapshot.
	for _, task := range resp.LookingGlassTests {
		go handleLookingGlassTask(cfg, task)
	}
	for _, task := range resp.Iperf3Tasks {
		go handleIperf3Task(cfg, task)
	}
	for _, task := range resp.LinkSpeedTasks {
		go handleLinkSpeedTask(cfg, task)
	}
	for _, task := range resp.StreamUnlockTests {
		go handleStreamUnlockTask(cfg, task)
	}
	for _, task := range resp.IPSwitchTasks {
		go handleIPSwitchTask(cfg, task)
	}
	for _, task := range resp.PluginTasks {
		enqueuePluginAgentTask(cfg, task)
	}
	if resp.RequestLocalState {
		requestLocalRuntimeStateUpload()
		next := resp.NextInterval
		if next <= 0 || next > 2 {
			next = 2
		}
		return heartbeatResult{NextInterval: next, ReconciliationCoalesced: resp.ReconciliationCoalesced, MetricsOnly: false}, nil
	}
	if resp.ReconciliationCoalesced {
		return heartbeatResult{NextInterval: resp.NextInterval, ReconciliationCoalesced: true, MetricsOnly: resp.MetricsOnly}, nil
	}
	state := applyHeartbeatState(resp)
	wakeAgentDNSWatchScheduler()
	rememberDesiredRunningRules(state.RunningRules)
	pendingActionPorts := map[string]bool{}
	actionDone := make([]<-chan struct{}, 0, len(resp.Actions)+len(desiredStateActions(resp.DesiredState)))
	for _, a := range desiredStateActions(resp.DesiredState) {
		if a.SourcePort > 0 && shouldReportActionStatus(a) {
			if key := actionProtectedPort(a); key != "" {
				pendingActionPorts[key] = true
			}
		}
	}
	for _, done := range syncDesiredState(cfg, resp.DesiredState) {
		actionDone = append(actionDone, done)
	}
	for _, a := range resp.Actions {
		if a.SourcePort > 0 && shouldReportActionStatus(a) {
			if key := actionProtectedPort(a); key != "" {
				pendingActionPorts[key] = true
			}
		}
		actionDone = append(actionDone, enqueueAction(cfg, a))
	}
	dependentSelfTests := make([]selfTest, 0, len(resp.SelfTests))
	for _, t := range resp.SelfTests {
		if !selfTestDependsOnRuntime(t) {
			enqueueSelfTest(cfg, t)
			continue
		}
		dependentSelfTests = append(dependentSelfTests, t)
	}
	enqueueSelfTestsAfterActions(cfg, dependentSelfTests, actionDone)
	activeActionPorts := snapshotProtectedActionPorts()
	for port := range activeActionPorts {
		pendingActionPorts[port] = true
	}
	syncRunningRuleState(state.RunningRules, pendingActionPorts)
	for _, r := range state.RunningRules {
		if runningRuleStateWriteProtected(r, pendingActionPorts) {
			logVerbosef("running rule state write deferred for pending action rule=%d port=%d protocol=%s", r.RuleID, r.SourcePort, normalizeRuntimeProtocol(r.Protocol))
			continue
		}
		writeRunningRuleState(r)
		ensureCountingChainsIfNeeded(r)
	}
	syncProtocolGuardsAfterActions(cfg, state.GuardRules, actionDone)
	if resp.ForceTCPing {
		agentMetricsForceTCPing.Store(true)
	}
	wakeAgentMetricsScheduler()
	return heartbeatResult{NextInterval: resp.NextInterval, MetricsOnly: resp.MetricsOnly}, nil
}

func heartbeatKeepalive(cfg Config) (heartbeatResult, error) {
	if agentSuperseded.Load() {
		return heartbeatResult{NextInterval: 300}, nil
	}
	startedAt := time.Now()
	ipv4, ipv6 := publicIPs()
	primaryIP := ipv4
	if primaryIP == "" {
		primaryIP = ipv6
	}
	memInfo := readMeminfo()
	memoryTotal := memTotalFrom(memInfo)
	memoryUsed := memUsedFrom(memInfo)
	swapTotal := swapTotalFrom(memInfo)
	swapUsed := swapUsedFrom(memInfo)
	diskUsageValue, diskUsed, diskTotal := diskStats()
	currentStatic := heartbeatStaticSnapshot{
		PrimaryIP:               primaryIP,
		IPv4:                    ipv4,
		IPv6:                    ipv6,
		DefaultNetworkInterface: defaultNetworkInterface(),
		CPUInfo:                 cpuInfo(),
		MemoryTotal:             memoryTotal,
		SwapTotal:               swapTotal,
		DiskTotal:               diskTotal,
		Version:                 Version,
	}
	previousStatic := heartbeatStaticReport
	shouldReportStatic := !previousStatic.Initialized ||
		heartbeatStaticChanged(currentStatic, previousStatic) ||
		time.Since(previousStatic.ReportedAt) >= heartbeatStaticReportInterval
	receivedRevision, appliedRevision, receivedHash, appliedHash := desiredRevisionSnapshot()
	uptimeValue := uptime()
	payload := map[string]any{
		"busy":                      true,
		"pendingActions":            atomic.LoadInt64(&actionPendingCount),
		"agentVersion":              Version,
		"ipSwitchSupported":         true,
		"agentBootId":               agentBootID,
		"agentBootedAt":             time.Now().Unix() - uptimeValue,
		"agentProcessId":            os.Getpid(),
		"agentProcessStartedAt":     agentProcessStartedAt.Unix(),
		"agentLastReceivedRevision": receivedRevision,
		"agentLastAppliedRevision":  appliedRevision,
		"agentLastReceivedHash":     receivedHash,
		"agentLastAppliedHash":      appliedHash,
		"fxpEndpointEvents":         fxpEndpointEventsSnapshot(),
	}
	payload["mimicEnvironment"] = mimicEnvironment(false)
	payload["ipv4Addresses"], payload["ipv6Addresses"] = publicAddressInventory()
	payload["loadAverage"] = systemLoadAverage()
	payload["connectionStats"] = systemConnectionStats()
	if compactAgentReports.Load() {
		payload["m"] = []any{
			cpuUsage(),
			usagePercent(memoryUsed, memoryTotal),
			memoryUsed,
			memoryTotal,
			usagePercent(swapUsed, swapTotal),
			swapUsed,
			swapTotal,
			netBytes(0),
			netBytes(1),
			diskUsageValue,
			diskUsed,
			diskTotal,
			uptime(),
		}
	} else {
		payload["cpuUsage"] = cpuUsage()
		payload["memoryUsage"] = usagePercent(memoryUsed, memoryTotal)
		payload["memoryUsed"] = memoryUsed
		payload["memoryTotal"] = memoryTotal
		payload["swapUsage"] = usagePercent(swapUsed, swapTotal)
		payload["swapUsed"] = swapUsed
		payload["swapTotal"] = swapTotal
		payload["networkIn"] = netBytes(0)
		payload["networkOut"] = netBytes(1)
		payload["diskUsage"] = diskUsageValue
		payload["diskUsed"] = diskUsed
		payload["diskTotal"] = diskTotal
		payload["uptime"] = uptime()
	}
	if shouldReportStatic && primaryIP != "" {
		payload["ip"] = primaryIP
	}
	if shouldReportStatic && ipv4 != "" {
		payload["ipv4"] = ipv4
	}
	if shouldReportStatic && ipv6 != "" {
		payload["ipv6"] = ipv6
	}
	if compactAgentReports.Load() && shouldReportStatic {
		payload["cpuInfo"] = currentStatic.CPUInfo
		payload["agentVersion"] = Version
	}
	if currentStatic.DefaultNetworkInterface != "" {
		payload["defaultNetworkInterface"] = currentStatic.DefaultNetworkInterface
	}
	var resp heartbeatResp
	if err := postHeartbeat(cfg, "/api/agent/heartbeat", payload, &resp); err != nil {
		return heartbeatResult{NextInterval: cfg.Interval}, err
	}
	logHeartbeatResponse("keepalive", &resp, time.Since(startedAt))
	if agentSuperseded.Load() {
		return heartbeatResult{NextInterval: 300}, nil
	}
	compactAgentReports.Store(resp.CompactReports)
	agentPresenceSupported.Store(resp.PresenceSupported)
	if resp.TrafficReportInterval > 0 {
		setActiveTrafficReportIntervalSeconds(resp.TrafficReportInterval)
	}
	if shouldReportStatic {
		currentStatic.ReportedAt = time.Now()
		currentStatic.Initialized = true
		heartbeatStaticReport = currentStatic
	}
	if handlePanelMigrationDirective(cfg, resp.PanelMigration) {
		return heartbeatResult{NextInterval: cfg.Interval}, nil
	}
	syncPanelURLFromResponse(resp.PanelURL)
	handleTrafficShutdownCheck(cfg, resp.TrafficShutdownCheck)
	if resp.RequestLocalState {
		requestLocalRuntimeStateUpload()
	}
	return heartbeatResult{NextInterval: resp.NextInterval, MetricsOnly: resp.MetricsOnly}, nil
}

// heartbeatPresence only proves that the authenticated Agent is alive. It is
// intentionally separate from heartbeatKeepalive: no local readiness probes,
// system scans, plugin inventory or runtime plan is performed here. When a
// viewer requests live rates, only cheap /proc network counters are included.
func heartbeatPresence(cfg Config) (int, uint64, error) {
	return heartbeatPresenceRequest(cfg, nil)
}

func heartbeatPresenceRetry(cfg Config, expectedGeneration uint64) (int, uint64, error) {
	return heartbeatPresenceRequest(cfg, &expectedGeneration)
}

func heartbeatPresenceRequest(cfg Config, expectedGeneration *uint64) (int, uint64, error) {
	if agentSuperseded.Load() {
		return 300, 0, nil
	}
	receivedRevision, appliedRevision, receivedHash, appliedHash := desiredRevisionSnapshot()
	payload := map[string]any{
		"mode":                      "presence",
		"agentBootId":               agentBootID,
		"agentProcessId":            os.Getpid(),
		"agentProcessStartedAt":     agentProcessStartedAt.Unix(),
		"agentLastReceivedRevision": receivedRevision,
		"agentLastAppliedRevision":  appliedRevision,
		"agentLastReceivedHash":     receivedHash,
		"agentLastAppliedHash":      appliedHash,
	}
	if presenceNetworkMetricsRequested.Load() {
		payload["networkSample"] = map[string]any{
			"networkIn": netBytes(0), "networkOut": netBytes(1), "uptime": uptime(),
		}
	}
	var resp heartbeatResp
	// Use the short-lived presence client, but retain the shared clock recovery
	// path so an authentication timestamp error cannot leave presence broken
	// until the next five-minute full heartbeat.
	requestGeneration := uint64(0)
	var err error
	if expectedGeneration == nil {
		requestGeneration, err = postHeartbeatWithClientTracked(agentPresenceHTTPClient, cfg, "/api/agent/presence", payload, &resp)
	} else {
		requestGeneration = *expectedGeneration
		err = postHeartbeatWithClientIfGeneration(agentPresenceHTTPClient, cfg, "/api/agent/presence", payload, &resp, *expectedGeneration)
	}
	if err != nil {
		var statusErr agentHTTPStatusError
		if errors.As(err, &statusErr) && (statusErr.StatusCode == http.StatusBadRequest ||
			statusErr.StatusCode == http.StatusNotFound ||
			statusErr.StatusCode == http.StatusMethodNotAllowed) {
			agentPresenceSupported.Store(false)
			wakeHeartbeat()
			return 0, requestGeneration, nil
		}
		return 0, requestGeneration, err
	}
	if !resp.Presence || !resp.PresenceSupported {
		// A panel older than the presence capability may return a normal
		// heartbeat response. Never discard actions from that response; stop
		// sending presence and let the legacy full-heartbeat path take over.
		agentPresenceSupported.Store(false)
		wakeHeartbeat()
		return 0, requestGeneration, nil
	}
	agentPresenceSupported.Store(true)
	presenceNetworkMetricsRequested.Store(resp.RefreshMetrics)
	requestMetricsHeartbeat(resp.RefreshMetrics, time.Now())
	if handlePanelMigrationDirective(cfg, resp.PanelMigration) {
		return resp.NextPresenceInterval, requestGeneration, nil
	}
	syncPanelURLFromResponse(resp.PanelURL)
	return resp.NextPresenceInterval, requestGeneration, nil
}

func tcpingDueInterval(serviceProbes []hostProbeServiceProbe, ruleCount int, linkProbeCount int) time.Duration {
	workCount := ruleCount + linkProbeCount
	interval := time.Minute
	switch {
	case workCount >= 500:
		interval = 15 * time.Second
	case workCount >= 200:
		interval = 20 * time.Second
	case workCount >= 100:
		interval = 30 * time.Second
	}
	for _, probe := range serviceProbes {
		duration := serviceProbeInterval(probe)
		if duration < interval {
			interval = duration
		}
	}
	return interval
}
func handleLookingGlassTask(cfg Config, task lookingGlassTask) {
	result := runLookingGlassTask(cfg, task)
	if err := post(cfg, "/api/agent/looking-glass-result", map[string]any{"result": result}, &map[string]any{}); err != nil {
		if isTransientAgentCommError(err) {
			logAgentCommError("looking-glass-result", err)
		} else {
			logf("looking glass result report failed task=%s method=%s target=%s: %v", task.TaskID, task.Method, task.ResolvedAddress, err)
		}
	}
}

func reportLookingGlassProgress(cfg Config, result lookingGlassResult) {
	if err := post(cfg, "/api/agent/looking-glass-progress", map[string]any{"result": result}, &map[string]any{}); err != nil {
		if isTransientAgentCommError(err) {
			logAgentCommError("looking-glass-progress", err)
		} else {
			logf("looking glass progress report failed task=%s method=%s target=%s: %v", result.TaskID, result.Method, result.ResolvedAddress, err)
		}
	}
}

func handleIperf3Task(cfg Config, task iperf3Task) {
	result := runIperf3Task(cfg, task)
	if err := post(cfg, "/api/agent/iperf3-result", map[string]any{"result": result}, &map[string]any{}); err != nil {
		if isTransientAgentCommError(err) {
			logAgentCommError("iperf3-result", err)
		} else {
			logf("iperf3 result report failed task=%s op=%s port=%d: %v", task.TaskID, task.Op, task.Port, err)
		}
	}
}

func reportIperf3Result(cfg Config, result iperf3Result) {
	if result.UpdatedAt == "" {
		result.UpdatedAt = time.Now().Format(time.RFC3339Nano)
	}
	if err := post(cfg, "/api/agent/iperf3-result", map[string]any{"result": result}, &map[string]any{}); err != nil {
		if isTransientAgentCommError(err) {
			logAgentCommError("iperf3-status", err)
		} else {
			logf("iperf3 status report failed task=%s op=%s port=%d: %v", result.TaskID, result.Op, result.Port, err)
		}
	}
}

func runIperf3Task(cfg Config, task iperf3Task) iperf3Result {
	port := task.Port
	if port < 0 || port > 65535 {
		return iperf3Result{
			TaskID:    task.TaskID,
			Op:        task.Op,
			Port:      port,
			Status:    "error",
			Output:    "iperf3 端口必须在 1-65535 之间",
			Error:     "invalid iperf3 port",
			UpdatedAt: time.Now().Format(time.RFC3339Nano),
		}
	}
	if task.Op == "stop" {
		output := stopIperf3Server("用户从面板停止 iperf3 服务端")
		return iperf3Result{
			TaskID:    task.TaskID,
			Op:        task.Op,
			Port:      port,
			Status:    "stopped",
			Output:    output,
			UpdatedAt: time.Now().Format(time.RFC3339Nano),
		}
	}
	if port == 0 {
		selectedPort, err := pickAvailableIperf3Port()
		if err != nil {
			message := fmt.Sprintf("Agent 无法自动分配 iperf3 监听端口：%v", err)
			return iperf3Result{
				TaskID:    task.TaskID,
				Op:        task.Op,
				Port:      port,
				Status:    "error",
				Output:    message,
				Error:     message,
				UpdatedAt: time.Now().Format(time.RFC3339Nano),
			}
		}
		port = selectedPort
	}
	if _, err := exec.LookPath("iperf3"); err != nil {
		message := missingNetworkToolMessage("iperf3")
		return iperf3Result{
			TaskID:    task.TaskID,
			Op:        task.Op,
			Port:      port,
			Status:    "error",
			Output:    message,
			Error:     message,
			UpdatedAt: time.Now().Format(time.RFC3339Nano),
		}
	}
	if _, err := exec.LookPath("iperf3"); err != nil {
		message := "Agent 未安装 iperf3，请重新运行安装脚本或手动安装 iperf3"
		return iperf3Result{
			TaskID:    task.TaskID,
			Op:        task.Op,
			Port:      port,
			Status:    "error",
			Output:    message,
			Error:     message,
			UpdatedAt: time.Now().Format(time.RFC3339Nano),
		}
	}
	return startIperf3Server(cfg, task, port)
}

func startIperf3Server(cfg Config, task iperf3Task, port int) iperf3Result {
	iperf3Mu.Lock()
	if iperf3Server != nil {
		iperf3Server.stopLocked("启动新的 iperf3 服务端，已停止旧实例")
	}
	if err := checkIperf3PortAvailable(port); err != nil {
		iperf3Mu.Unlock()
		message := formatIperf3PortError(port, err)
		return iperf3Result{
			TaskID:    task.TaskID,
			Op:        task.Op,
			Port:      port,
			Status:    "error",
			Output:    message,
			Error:     message,
			UpdatedAt: time.Now().Format(time.RFC3339Nano),
		}
	}
	cmd := exec.Command("iperf3", "-s", "-p", strconv.Itoa(port))
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		iperf3Mu.Unlock()
		return iperf3StartError(task, port, err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		iperf3Mu.Unlock()
		return iperf3StartError(task, port, err)
	}
	if err := cmd.Start(); err != nil {
		iperf3Mu.Unlock()
		return iperf3StartError(task, port, err)
	}
	startedAt := time.Now()
	process := &iperf3Process{
		taskID:    task.TaskID,
		port:      port,
		cfg:       cfg,
		cmd:       cmd,
		startedAt: startedAt,
		output:    "iperf3 服务端已启动，等待客户端连接...",
		done:      make(chan struct{}),
	}
	process.lastActivity.Store(startedAt.UnixNano())
	iperf3Server = process
	iperf3Mu.Unlock()

	var wg sync.WaitGroup
	wg.Add(2)
	go process.readPipe(stdout, &wg)
	go process.readPipe(stderr, &wg)
	go process.watchIdleTimeout()
	go func() {
		err := cmd.Wait()
		wg.Wait()
		process.markExited(err)
	}()

	return iperf3Result{
		TaskID:    task.TaskID,
		Op:        "start",
		Port:      port,
		Status:    "running",
		Output:    process.currentOutput(),
		PID:       cmd.Process.Pid,
		StartedAt: startedAt.Format(time.RFC3339Nano),
		UpdatedAt: time.Now().Format(time.RFC3339Nano),
	}
}

func iperf3StartError(task iperf3Task, port int, err error) iperf3Result {
	if errors.Is(err, exec.ErrNotFound) {
		message := missingNetworkToolMessage("iperf3")
		return iperf3Result{
			TaskID:    task.TaskID,
			Op:        task.Op,
			Port:      port,
			Status:    "error",
			Output:    message,
			Error:     message,
			UpdatedAt: time.Now().Format(time.RFC3339Nano),
		}
	}
	message := fmt.Sprintf("iperf3 服务端启动失败：%v", err)
	return iperf3Result{
		TaskID:    task.TaskID,
		Op:        task.Op,
		Port:      port,
		Status:    "error",
		Output:    message,
		Error:     message,
		UpdatedAt: time.Now().Format(time.RFC3339Nano),
	}
}

func checkIperf3PortAvailable(port int) error {
	ln, err := net.Listen("tcp", net.JoinHostPort("", strconv.Itoa(port)))
	if err != nil {
		return err
	}
	return ln.Close()
}

func pickAvailableIperf3Port() (int, error) {
	ln, err := net.Listen("tcp", ":0")
	if err != nil {
		return 0, err
	}
	defer ln.Close()
	addr, ok := ln.Addr().(*net.TCPAddr)
	if !ok || addr.Port <= 0 {
		return 0, fmt.Errorf("无法读取自动分配的端口")
	}
	return addr.Port, nil
}

func formatIperf3PortError(port int, err error) string {
	message := strings.ToLower(err.Error())
	if strings.Contains(message, "address already in use") || strings.Contains(message, "only one usage of each socket address") {
		return fmt.Sprintf("iperf3 监听端口 %d 已被占用，请换一个端口，或在服务器上停止占用该端口的进程后重试。", port)
	}
	return fmt.Sprintf("iperf3 监听端口 %d 不可用：%v", port, err)
}

func stopIperf3Server(reason string) string {
	iperf3Mu.Lock()
	defer iperf3Mu.Unlock()
	if iperf3Server == nil {
		return "iperf3 服务端未在运行"
	}
	output := iperf3Server.stopLocked(reason)
	iperf3Server = nil
	return output
}

func runLookingGlassTask(cfg Config, task lookingGlassTask) lookingGlassResult {
	started := time.Now()
	result := lookingGlassResult{
		TaskID:            task.TaskID,
		Method:            task.Method,
		Target:            task.Target,
		ResolvedAddress:   task.ResolvedAddress,
		ResolvedAddresses: task.ResolvedAddresses,
		StartedAt:         started.Format(time.RFC3339Nano),
	}
	result.Output = fmt.Sprintf("Agent 已开始执行 %s 测试\n目标: %s", task.Method, task.ResolvedAddress)
	reportLookingGlassProgress(cfg, result)
	if task.Method == "tcp" {
		port := task.Port
		if port <= 0 {
			port = 443
		}
		result.Port = port
		result.Output = fmt.Sprintf("正在测试 TCP %s ...", net.JoinHostPort(task.ResolvedAddress, strconv.Itoa(port)))
		result.DurationMs = int(time.Since(started).Milliseconds())
		reportLookingGlassProgress(cfg, result)
		latency, ok := tcpLatency(task.ResolvedAddress, port, 10*time.Second)
		result.DurationMs = int(time.Since(started).Milliseconds())
		if ok {
			code := 0
			result.ExitCode = &code
			result.Output = fmt.Sprintf("TCP %s 连接成功\n耗时: %d ms", net.JoinHostPort(task.ResolvedAddress, strconv.Itoa(port)), latency)
		} else {
			code := 1
			result.ExitCode = &code
			result.Output = fmt.Sprintf("TCP %s 连接失败或超时\n耗时: %d ms", net.JoinHostPort(task.ResolvedAddress, strconv.Itoa(port)), result.DurationMs)
		}
		result.FinishedAt = time.Now().Format(time.RFC3339Nano)
		return result
	}

	command, args, err := lookingGlassCommand(task.Method, task.ResolvedAddress)
	if err != nil {
		code := 1
		result.ExitCode = &code
		result.Error = err.Error()
		result.Output = err.Error()
		result.DurationMs = int(time.Since(started).Milliseconds())
		result.FinishedAt = time.Now().Format(time.RFC3339Nano)
		return result
	}
	if _, err := exec.LookPath(command); err != nil {
		code := 1
		message := missingNetworkToolMessage(command)
		result.ExitCode = &code
		result.Error = message
		result.Output = message
		result.DurationMs = int(time.Since(started).Milliseconds())
		result.FinishedAt = time.Now().Format(time.RFC3339Nano)
		return result
	}
	progress := func(output string, durationMs int) {
		result.Output = output
		result.DurationMs = durationMs
		reportLookingGlassProgress(cfg, result)
	}
	output, exitCode, timedOut := runLookingGlassCommand(command, args, 30*time.Second, progress)
	result.Output = output
	if strings.TrimSpace(result.Output) == "" {
		result.Output = "命令没有返回输出"
	}
	result.ExitCode = exitCode
	result.TimedOut = timedOut
	result.DurationMs = int(time.Since(started).Milliseconds())
	result.FinishedAt = time.Now().Format(time.RFC3339Nano)
	return result
}

func lookingGlassCommand(method string, host string) (string, []string, error) {
	ipv6 := strings.HasSuffix(method, "6")
	switch method {
	case "ping", "ping6":
		return "ping", []string{mapBool(ipv6, "-6", "-4"), "-c", "4", "-W", "3", host}, nil
	case "traceroute", "traceroute6":
		return "traceroute", []string{mapBool(ipv6, "-6", "-4"), "-n", "-m", "20", "-w", "2", host}, nil
	case "mtr", "mtr6":
		return "mtr", []string{mapBool(ipv6, "-6", "-4"), "--report", "--report-cycles", "10", "--no-dns", host}, nil
	default:
		return "", nil, fmt.Errorf("不支持的网络测试方法: %s", method)
	}
}

func missingNetworkToolMessage(tool string) string {
	switch tool {
	case "ping":
		return "Agent 主机缺少 ping 工具，无法执行 Ping 测试。\n请在该 Agent 主机安装后重试：Debian/Ubuntu: apt install iputils-ping；RHEL/CentOS: yum install iputils；Alpine: apk add iputils。"
	case "traceroute":
		return "Agent 主机缺少 traceroute 工具，无法执行 Traceroute 测试。\n请在该 Agent 主机安装后重试：Debian/Ubuntu: apt install traceroute；RHEL/CentOS: yum install traceroute；Alpine: apk add traceroute。"
	case "mtr":
		return "Agent 主机缺少 mtr 工具，无法执行 MTR 测试。\n请在该 Agent 主机安装后重试：Debian/Ubuntu: apt install mtr-tiny；RHEL/CentOS: yum install mtr；Alpine: apk add mtr。"
	case "iperf3":
		return "Agent 主机缺少 iperf3，无法启动 iperf3 服务端测试。\n请在该 Agent 主机安装后重试：Debian/Ubuntu: apt install iperf3；RHEL/CentOS: yum install iperf3；Alpine: apk add iperf3。"
	default:
		return fmt.Sprintf("Agent 主机缺少 %s 工具，无法执行该网络测试。请在该 Agent 主机安装 %s 后重试。", tool, tool)
	}
}

func runLookingGlassCommand(name string, args []string, timeout time.Duration, onProgress func(string, int)) (string, *int, bool) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	started := time.Now()
	cmd := exec.CommandContext(ctx, name, args...)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		code := 1
		return err.Error(), &code, false
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		code := 1
		return err.Error(), &code, false
	}

	var mu sync.Mutex
	var output strings.Builder
	appendLine := func(line string) {
		mu.Lock()
		defer mu.Unlock()
		if output.Len() >= 32000 {
			return
		}
		if output.Len() > 0 {
			output.WriteByte('\n')
		}
		output.WriteString(line)
		if output.Len() > 32000 {
			text := output.String()
			output.Reset()
			output.WriteString(text[:32000])
			output.WriteString("\n... 输出已截断")
		}
	}
	currentOutput := func() string {
		mu.Lock()
		defer mu.Unlock()
		return strings.TrimSpace(output.String())
	}
	report := func(fallback string) {
		text := currentOutput()
		if text == "" {
			text = fallback
		}
		onProgress(text, int(time.Since(started).Milliseconds()))
	}

	if err := cmd.Start(); err != nil {
		code := 1
		if errors.Is(err, exec.ErrNotFound) {
			return missingNetworkToolMessage(name), &code, false
		}
		return fmt.Sprintf("网络测试工具 %s 启动失败：%v", name, err), &code, false
	}

	var wg sync.WaitGroup
	readPipe := func(r io.Reader) {
		defer wg.Done()
		scanner := bufio.NewScanner(r)
		scanner.Buffer(make([]byte, 0, 4096), 1024*1024)
		for scanner.Scan() {
			appendLine(scanner.Text())
			report("命令正在执行，等待输出...")
		}
	}
	wg.Add(2)
	go readPipe(stdout)
	go readPipe(stderr)

	ticker := time.NewTicker(time.Second)
	readDone := make(chan struct{})
	go func() {
		wg.Wait()
		close(readDone)
	}()

	running := true
	for running {
		select {
		case <-ticker.C:
			report(fmt.Sprintf("命令正在执行，已运行 %ds...", int(time.Since(started).Seconds())))
		case <-readDone:
			running = false
		}
	}
	ticker.Stop()
	waitErr := cmd.Wait()

	outputText := currentOutput()
	timedOut := ctx.Err() == context.DeadlineExceeded
	code := 0
	if waitErr != nil {
		code = 1
		if exitErr, ok := waitErr.(*exec.ExitError); ok {
			code = exitErr.ExitCode()
		}
		if strings.TrimSpace(outputText) == "" {
			outputText = waitErr.Error()
		}
	}
	if timedOut && !strings.Contains(outputText, "超时") {
		if outputText != "" {
			outputText += "\n"
		}
		outputText += "命令执行超时"
	}
	report(outputText)
	return strings.TrimSpace(outputText), &code, timedOut
}

func mapBool(ok bool, yes string, no string) string {
	if ok {
		return yes
	}
	return no
}

func prepareAgentEventStreamRetry(cfg Config, err error) bool {
	if agentRequestResponseAuthenticated(err) {
		return false
	}
	attempt, hasAttempt := agentRequestAttemptFromError(err)
	if agentRequestAuthRejected(err) && hasAttempt && attempt.auth.version == "v2" {
		return true
	}
	if !isClockSyncCandidateError(err) {
		return false
	}
	if hasAttempt {
		if attempt.auth.version == "v2" {
			return false
		}
		if !attempt.auth.challengeKnownAtStart && agentAuthChallengeV2Known(currentPanelURL(cfg)) {
			return true
		}
	}
	return false
}

func agentEventStream(cfg Config) {
	delay := agentEventStreamReconnectMinDelay
	for {
		if agentSuperseded.Load() {
			return
		}
		startedAt := time.Now()
		if err := runAgentEventStream(cfg); err != nil {
			logAgentCommError("event-stream", err)
			challengeAuthKnown := prepareAgentEventStreamRetry(cfg, err)
			if challengeAuthKnown {
				delay = agentEventStreamReconnectMinDelay
			}
			time.Sleep(delay)
			if challengeAuthKnown {
				continue
			}
			if time.Since(startedAt) >= agentEventStreamStableResetInterval {
				delay = agentEventStreamReconnectMinDelay
			} else {
				delay *= 2
				if delay > agentEventStreamReconnectMaxDelay {
					delay = agentEventStreamReconnectMaxDelay
				}
			}
			continue
		}
		delay = agentEventStreamReconnectMinDelay
	}
}

func runAgentEventStream(cfg Config) error {
	if err := ensureAgentInstallationRegistered(cfg); err != nil {
		return err
	}
	if agentSuperseded.Load() {
		return nil
	}
	env, err := encrypt(map[string]any{"agentVersion": Version, "installationId": currentAgentInstallationID()}, cfg.Token)
	if err != nil {
		return err
	}
	query, _ := json.Marshal(env)
	streamContext, panelURL, releaseStream := newPanelURLStreamContext(cfg)
	defer releaseStream()
	req, err := http.NewRequestWithContext(streamContext, "GET", panelURL+"/api/stream?e="+url.QueryEscape(string(query)), nil)
	if err != nil {
		return err
	}
	auth, err := newAgentRequestAuthWithBodies(
		req.Context(), agentEventHTTPClient, panelURL, cfg.Token, req.Method, req.URL.Path, nil, query,
	)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "text/event-stream")
	req.Header.Set("Cache-Control", "no-cache")
	req.Header.Set("Authorization", "Bearer "+auth.proof)

	resp, err := agentEventHTTPClient.Do(req)
	if err != nil {
		return wrapAgentRequestAttemptError(err, auth, "", false)
	}
	defer resp.Body.Close()
	observeAgentAuthCapability(panelURL, resp.Header.Get(agentAuthCapabilityHeader))
	streamClockOffset, hasStreamClockOffset := parseEncryptedResponseClockOffsetAt(
		resp.Header.Get(encryptedResponseClockHeader),
		time.Now(),
	)
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		authResult := resp.Header.Get(agentAuthResultHeader)
		responseAuthenticated := strings.EqualFold(strings.TrimSpace(authResult), agentAuthResultAccepted)
		if auth.version == "v2" && !responseAuthenticated && strings.EqualFold(strings.TrimSpace(authResult), agentAuthResultRejected) {
			invalidateAgentAuthChallenges(panelURL, auth.challengeGeneration)
		}
		return wrapAgentRequestAttemptError(
			fmt.Errorf("event stream status: %s: %s", resp.Status, strings.TrimSpace(string(body))),
			auth,
			authResult,
			responseAuthenticated,
		)
	}
	agentEventStreamConnected.Store(true)
	if shouldLogAgentReport("event-stream-connected", agentHeartbeatSummaryLogInterval) {
		logf("event stream connected")
	}
	recordPanelMigrationStreamConnection(true)
	defer func() {
		agentEventStreamConnected.Store(false)
		recordPanelMigrationStreamConnection(false)
	}()
	// A reconnect may have happened after a self-test was queued while the
	// stream was unavailable. Reconcile once so SSE-connected Agents do not
	// wait for the fallback self-test poller.
	wakeHeartbeatFromSSE(true)

	scanner := newAgentEventStreamScanner(resp.Body)
	var inactivityExpired atomic.Bool
	inactivityTimer := time.AfterFunc(agentEventStreamInactivityTimeout, func() {
		inactivityExpired.Store(true)
		_ = resp.Body.Close()
	})
	defer inactivityTimer.Stop()
	var data strings.Builder
	for scanner.Scan() {
		inactivityTimer.Reset(agentEventStreamInactivityTimeout)
		line := scanner.Text()
		if line == "" {
			if data.Len() > 0 {
				var msg agentEventMessage
				serverTimeHeader := ""
				if hasStreamClockOffset && !hasEncryptedResponseClock(panelURL) {
					serverTimeHeader = encryptedResponseClockHeaderAt(streamClockOffset, time.Now())
				}
				if err := decodeEventDataForPanel(data.String(), cfg.Token, panelURL, serverTimeHeader, &msg); err != nil {
					logf("decode agent upgrade event: %v", err)
				} else if msg.Type == "agent-upgrade" {
					var up agentUpgrade
					if err := json.Unmarshal(msg.Data, &up); err != nil {
						logf("decode agent upgrade payload: %v", err)
					} else if handleLegacyPanelMigrationUpgrade(cfg, &up) {
						return io.EOF
					} else {
						if shouldLogAgentReport("event-stream-upgrade", agentReportLogInterval) {
							logf("event stream upgrade requested target=%s release=%s", compactLogField(up.TargetVersion, 128), compactLogField(up.ReleaseVersion, 128))
						}
						go selfUpgrade(cfg, &up)
					}
				} else if msg.Type == "agent-superseded" {
					markAgentSuperseded()
					return nil
				} else if msg.Type == "agent-refresh" {
					var refresh agentRefreshEvent
					if err := json.Unmarshal(msg.Data, &refresh); err != nil {
						logf("decode agent-refresh payload: %v", err)
					} else if refresh.ForceMimicCheck {
						invalidateMimicEnvironmentCache()
						logf("mimic environment cache invalidated reason=%s", compactLogField(refresh.Reason, 160))
					}
					if (refresh.Urgent || refresh.ForceMimicCheck) && shouldLogAgentReport("event-stream-refresh-urgent", agentReportLogInterval) {
						logf("event stream refresh received urgent=%v forceMimicCheck=%v reason=%s", refresh.Urgent, refresh.ForceMimicCheck, compactLogField(refresh.Reason, 160))
					}
					wakeHeartbeatFromSSE(refresh.Urgent)
				} else if msg.Type == "agent-desired-state" {
					var push agentDesiredStatePush
					if err := json.Unmarshal(msg.Data, &push); err != nil {
						logf("decode agent-desired-state payload: %v", err)
					} else {
						if shouldLogAgentReport("event-stream-desired-state", agentHeartbeatSummaryLogInterval) {
							actionCount := 0
							revision := int64(0)
							if push.DesiredState != nil {
								actionCount = len(push.DesiredState.Actions)
								revision = push.DesiredState.ConfigRevision
							}
							logf("event stream desired state received revision=%d actions=%d runningRules=%d latencyProbes=%d", revision, actionCount, len(push.RunningRules), len(push.RuleLatencyProbes))
						}
						agentDesiredStatePushes.schedule(cfg, push)
					}
				} else if msg.Type == "agent-panel-migration" {
					var directive panelMigrationDirective
					if err := json.Unmarshal(msg.Data, &directive); err != nil {
						logf("decode agent-panel-migration payload: %v", err)
					} else if handlePanelMigrationDirective(cfg, &directive) {
						return io.EOF
					}
				} else if msg.Type == "agent-support-bundle" {
					var request supportBundleRequest
					if err := json.Unmarshal(msg.Data, &request); err != nil {
						logf("decode agent-support-bundle payload: %v", err)
					} else {
						accepted := agentSupportBundles.schedule(cfg, request)
						interval := agentHeartbeatSummaryLogInterval
						if !accepted {
							interval = agentReportLogInterval
						}
						if shouldLogAgentReport("event-stream-support-bundle", interval) {
							logf("event stream support bundle received task=%s accepted=%v", compactLogField(request.TaskID, 128), accepted)
						}
					}
				}
			}
			data.Reset()
			continue
		}
		if strings.HasPrefix(line, "data:") {
			if data.Len() > 0 {
				data.WriteByte('\n')
			}
			data.WriteString(strings.TrimSpace(strings.TrimPrefix(line, "data:")))
		}
	}
	if inactivityExpired.Load() {
		return fmt.Errorf("event stream inactive for %s", agentEventStreamInactivityTimeout)
	}
	if err := scanner.Err(); err != nil {
		return err
	}
	return io.EOF
}

func newAgentEventStreamScanner(r io.Reader) *bufio.Scanner {
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 64*1024), agentEventStreamMaxTokenBytes)
	return scanner
}

func decodeEventData(raw string, token string, out any) error {
	return decodeEventDataForPanel(raw, token, "", "", out)
}

func decodeEventDataForPanel(raw string, token string, panelURL string, serverTimeHeader string, out any) error {
	var env envelope
	if err := json.Unmarshal([]byte(raw), &env); err != nil {
		return err
	}
	plain, err := decryptForPanel(env, token, panelURL, serverTimeHeader)
	if err != nil {
		return err
	}
	return json.Unmarshal(plain, out)
}

// handleAgentDesiredStatePush 处理服务端通过 SSE 推送的 desiredState，
// 立即执行 desired state 对账，无需等待下一个心跳周期。
// 与心跳路径的 syncDesiredState 共享同一幂等性机制（签名 + desired_state_records.json），
// 因此即使心跳和 SSE 推送同时触发也不会重复执行。
func handleAgentDesiredStatePush(cfg Config, push agentDesiredStatePush) {
	if agentSuperseded.Load() {
		return
	}
	if push.DesiredState == nil && push.GuardRules == nil && len(push.RunningRules) == 0 && len(push.RuleLatencyProbes) == 0 && len(push.StateSignatures) == 0 {
		return
	}
	if push.DesiredState != nil && desiredStateRevisionIsStale(push.DesiredState) {
		if shouldLogAgentReport("desired-state-push-stale-skip", agentReportLogInterval) {
			logf("stale desired state push ignored before applying runtime snapshot revision=%d hash=%s", push.DesiredState.ConfigRevision, compactLogField(push.DesiredState.ConfigHash, 80))
		}
		wakeHeartbeat()
		return
	}
	// 先应用 running rules，stale-remove 保护依赖这份数据。
	if push.GuardRules != nil || len(push.RunningRules) > 0 || len(push.RuleLatencyProbes) > 0 || len(push.StateSignatures) > 0 {
		partial := heartbeatResp{
			RunningRules:      push.RunningRules,
			RuleLatencyProbes: push.RuleLatencyProbes,
			GuardRules:        push.GuardRules,
			StateSignatures:   push.StateSignatures,
		}
		state := applyHeartbeatState(partial)
		rememberDesiredRunningRules(state.RunningRules)
	}
	done := syncDesiredState(cfg, push.DesiredState)
	// Guards belong to this desired snapshot as much as the backend actions.
	// An upgrade loses their in-process listeners even when persisted backend
	// services survive. Restore them on SSE delivery instead of waiting for a
	// later full heartbeat. An omitted section from an older panel preserves it.
	if push.GuardRules != nil {
		syncProtocolGuardsAfterActions(cfg, push.GuardRules, done)
	}
	// desired state 里可能夹带 apply 动作，这些动作执行完才能准确上报端口 ready，
	// 这里不阻塞等待，让 worker pool 自行处理；后续心跳会确认最终状态。
	// 通知下一次心跳重新采集本地状态（可能由于 worker 还未完成所以暂缓），
	// 同时失效 readiness 缓存，让采集结果反映最新运行时状态。
	requestLocalRuntimeStateUpload()
}

func handleAction(cfg Config, a action) bool {
	return handleActionWithRuntimeGate(cfg, a, nil)
}

func handleActionWithRuntimeGate(cfg Config, a action, releaseRuntimeGate func()) bool {
	return handleActionWithRuntimeSnapshot(cfg, a, releaseRuntimeGate, nil)
}

func handleActionWithRuntimeSnapshot(cfg Config, a action, releaseRuntimeGate func(), previousRuntime *localActionRuntimeSnapshot) bool {
	return handleActionJobWithRuntimeSnapshot(cfg, a, releaseRuntimeGate, previousRuntime, nil)
}

func handleActionJobWithRuntimeSnapshot(cfg Config, a action, releaseRuntimeGate func(), previousRuntime *localActionRuntimeSnapshot, jobResult *actionJobResult) bool {
	if agentSuperseded.Load() {
		return false
	}
	if strings.TrimSpace(a.StatusType) == "runtime" && pluginAgentTaskIDPattern.MatchString(strings.TrimSpace(a.PluginID)) {
		releasePluginLock := acquirePluginAgentTaskLock(pluginAgentTask{PluginID: strings.TrimSpace(a.PluginID), Intent: "write"})
		defer releasePluginLock()
	}
	ok := true
	actionMessage := &actionMessage{}
	skippedStaleRemove := false
	if strings.TrimSpace(a.StatusType) == "runtime" {
		mimicAction := isMimicRuntimeAction(a)
		wireGuardAction := isWireGuardRuntimeAction(a)
		var managedConfigTx *managedConfigTransaction
		runRuntimeShellBatch := func(commands []string, phase string) bool {
			if strings.TrimSpace(a.ForwardType) == "gost-runtime-sync" && phase == "sync" {
				return runGostAdditiveSyncCommands(commands, managedConfigTx, actionMessage)
			}
			if !mimicAction {
				return runShellBatch(commands)
			}
			commandOK, failureOutput := runShellBatchWithOutput(commands)
			if !commandOK && failureOutput != "" {
				actionMessage.set("mimic runtime %s failed: %s", phase, failureOutput)
			}
			return commandOK
		}
		if shouldSkipRuntimeAction(a) {
			if mimicAction && shouldLogAgentReport("mimic-runtime-skip", agentReportLogInterval) {
				logf("mimic runtime sync skipped; cached state healthy diagnostics=%s", mimicRuntimeDiagnostics())
			}
			return true
		}
		if a.ForwardType == "ip-access-limit-sync" {
			err := configureIPAccessLimits(a.IPAccessLimits, false)
			ok = err == nil
			rememberRuntimeActionResult(a, ok)
			if err != nil {
				actionMessage.set("IP限制未生效: %v", err)
				if shouldLogAgentReport("ip-access-limit-sync", agentReportLogInterval) {
					logf("%s", actionMessage.get())
				}
			} else {
				actionMessage.set("IP限制已同步 users=%d; different source IPs share entry-host quota; probation=5s bidirectionalBytes>=512", len(a.IPAccessLimits))
			}
			if a.ReportStatus != nil && *a.ReportStatus {
				reportActionStatus(cfg, a, ok, actionMessage.get())
			}
			return ok
		}
		if a.ForwardType == "connection-limit-sync" {
			err := syncConnectionLimits(a.ConnectionLimits, false)
			ok = err == nil
			rememberRuntimeActionResult(a, ok)
			if err != nil {
				actionMessage.set("%v", err)
				if shouldLogAgentReport("connection-limit-sync", agentReportLogInterval) {
					logf("%v", err)
				}
			} else {
				actionMessage.set("连接数限制已同步 users=%d; TCP/UDP IPv4/IPv6 share entry-host user quota", len(a.ConnectionLimits))
			}
			if a.ReportStatus != nil && *a.ReportStatus {
				reportActionStatus(cfg, a, ok, actionMessage.get())
			}
			return ok
		}
		if a.ForwardType == "port-access-limit-sync" {
			err := syncPortAccessLimits(systemPortLimitFirewall{}, a.PortAccessLimits, false)
			ok = err == nil
			rememberPortLimitHealth(a, ok)
			rememberRuntimeActionResult(a, ok)
			if err != nil {
				actionMessage.set("%v", err)
				if shouldLogAgentReport("port-access-limit-sync", agentReportLogInterval) {
					logf("%v", err)
				}
			} else {
				actionMessage.set("TCP port access limits synchronized users=%d; existing forwarding connections preserved", len(a.PortAccessLimits))
			}
			if a.ReportStatus != nil && *a.ReportStatus {
				reportActionStatus(cfg, a, ok, actionMessage.get())
			}
			return ok
		}
		if wireGuardAction {
			if a.Op == "remove" {
				stopWireGuardRuntime(a.TunnelID)
				ok = true
			} else if a.WireGuard == nil {
				ok = false
				actionMessage.set("wireguard runtime config missing tunnel=%d", a.TunnelID)
			} else if err := applyWireGuardRuntime(*a.WireGuard); err != nil {
				ok = false
				actionMessage.set("wireguard runtime apply failed tunnel=%d: %v", a.TunnelID, err)
			}
			rememberRuntimeActionResult(a, ok)
			invalidateLocalRuntimeReadinessCache()
			return ok
		}
		if mimicAction {
			logf("mimic runtime sync start commands=%d diagnosticsBefore=%s", len(a.Commands), mimicRuntimeDiagnostics())
		} else if a.ForceRuntimeSync {
			logf("runtime reconciliation start forwardType=%s commands=%d", strings.TrimSpace(a.ForwardType), len(a.Commands))
		}
		logVerbosef("action start op=%s statusType=%s rule=%d tunnel=%d forwardType=%s port=%d protocol=%s", a.Op, a.StatusType, a.RuleID, a.TunnelID, a.ForwardType, a.SourcePort, a.Protocol)
		if mimicAction && a.RequiresMimicEnvironment {
			environment := mimicRuntimeEnvironment()
			if !environment.Available {
				ok = false
				actionMessage.set("mimic environment unavailable (%s); install mimic/mimic-dkms manually and retry", environment.Status)
				logf("mimic environment check failed status=%s commandReady=%v moduleReady=%v message=%s", environment.Status, environment.CommandReady, environment.ModuleReady, environment.Message)
			}
		}
		if ok && len(a.PreCommands) > 0 {
			ok = runRuntimeShellBatch(a.PreCommands, "prepare") && ok
		}
		var targetIssues []nginxTargetIssue
		nginxSync := a.ForwardType == "nginx-runtime-sync"
		if ok && nginxSync {
			a.ManagedConfigs, targetIssues = prepareNginxTargets(a.ManagedConfigs)
		}
		if ok && len(a.ManagedConfigs) > 0 {
			var err error
			started := time.Now()
			managedConfigTx, err = applyManagedConfigs(a.ManagedConfigs)
			logActionPhase(a, "runtime-config", started)
			if err != nil {
				ok = false
				actionMessage.set("managed config validation failed: %v", err)
				logf("managed config apply failed forwardType=%s configs=%d error=%v", a.ForwardType, len(a.ManagedConfigs), err)
			}
		}
		if ok {
			if strings.TrimSpace(a.ForwardType) == "gost-runtime-sync" {
				protectGostRuntimeRollback(managedConfigTx)
			}
			started := time.Now()
			ok = runRuntimeShellBatch(append(append([]string{}, a.Commands...), a.PostCommands...), "sync") && ok
			logActionPhase(a, "runtime-sync", started)
		}
		if ok && shouldVerifyManagedRuntimeSync(a) {
			started := time.Now()
			invalidateLocalRuntimeReadinessCache()
			if !waitForManagedRuntimeSyncReady(a, 12*time.Second) {
				ok = false
				actionMessage.set("managed runtime listeners not ready after sync: %s", strings.TrimSpace(a.ForwardType))
				logf("managed runtime sync listener verification failed forwardType=%s configs=%d; rolling back", strings.TrimSpace(a.ForwardType), len(a.ManagedConfigs))
			}
			logActionPhase(a, "runtime-listen", started)
		}
		if ok && mimicAction && len(a.RemovalCommands) > 0 {
			if strings.TrimSpace(a.RemovalToken) == "" {
				ok = false
				actionMessage.set("mimic removal rejected: explicit removal token missing")
				logf("mimic runtime removal rejected commands=%d reason=missing-token", len(a.RemovalCommands))
			} else {
				ok = runRuntimeShellBatch(a.RemovalCommands, "cleanup") && ok
			}
		}
		if !ok && (managedConfigTx != nil || len(a.RollbackCommands) > 0) {
			rollbackOK := true
			if managedConfigTx != nil {
				rollbackOK = managedConfigTx.rollback()
			}
			if len(a.RollbackCommands) > 0 {
				rollbackOK = runShellBatch(a.RollbackCommands) && rollbackOK
			}
			logf("managed config rollback complete forwardType=%s ok=%v configs=%d", a.ForwardType, rollbackOK, len(a.ManagedConfigs))
		} else if ok && managedConfigTx != nil {
			commit := func() {
				managedConfigTx.commit()
				if nginxSync {
					publishNginxIssues(targetIssues)
				}
			}
			if jobResult != nil && jobResult.hasDependents() {
				rollbackCommands := append([]string(nil), a.RollbackCommands...)
				jobResult.setFinalizers(
					commit,
					func() {
						rollbackOK := managedConfigTx.rollback()
						if len(rollbackCommands) > 0 {
							rollbackOK = runShellBatch(rollbackCommands) && rollbackOK
						}
						invalidateLocalRuntimeReadinessCache()
						requestLocalRuntimeStateUpload()
						logf("managed config dependent rollback complete forwardType=%s ok=%v configs=%d", a.ForwardType, rollbackOK, len(a.ManagedConfigs))
					},
				)
			} else {
				commit()
			}
		} else if ok && nginxSync {
			publishNginxIssues(nil)
		}
		logGostRuntimeProxySummary(runtimeConfigPath, runtimeServiceName)
		logGostRuntimeProxySummary(tunnelRuntimeConfigPath, tunnelRuntimeServiceName)
		if mimicAction {
			logf("mimic runtime sync complete ok=%v diagnosticsAfter=%s", ok, mimicRuntimeDiagnostics())
		} else if a.ForceRuntimeSync || !ok || agentVerboseLogs {
			logf("runtime action complete forwardType=%s ok=%v", a.ForwardType, ok)
		}
		rememberRuntimeActionResult(a, ok)
		invalidateLocalRuntimeReadinessCache()
		if a.ReportStatus != nil && *a.ReportStatus {
			if !ok {
				message := strings.TrimSpace(actionMessage.get())
				if message == "" {
					message = strings.TrimSpace(a.FailureMessage)
				}
				if message == "" {
					message = fmt.Sprintf("runtime action failed: %s", strings.TrimSpace(a.ForwardType))
				}
				actionMessage.set("%s", message)
			}
			reportActionStatus(cfg, a, ok, actionMessage.get())
		}
		return ok
	}
	if a.HandoffOnly {
		logf("runtime handoff cleanup start %s", actionLogSummary(a))
		cleanup := cleanupStaleRuntimeBeforeApply(cfg, a, actionMessage, previousRuntime)
		invalidateLocalRuntimeReadinessCache()
		return cleanup.ok
	}
	logVerbosef("action start op=%s statusType=%s rule=%d tunnel=%d forwardType=%s port=%d protocol=%s", a.Op, a.StatusType, a.RuleID, a.TunnelID, a.ForwardType, a.SourcePort, a.Protocol)
	logIPv6ActionDiagnostic(a)
	logActionPortHandoff(a)
	var savedMarker runningRule
	if a.Op == "apply" {
		cleanup := cleanupStaleRuntimeBeforeApply(cfg, a, actionMessage, previousRuntime)
		if !cleanup.ok {
			ok = false
		} else if cleanup.preserveRunningFXP {
			logf("action preserves already-running fxp rule=%d tunnel=%d port=%d; skipping disruptive apply commands", a.RuleID, a.TunnelID, a.SourcePort)
		} else {
			cleanupKernelForwardPortBeforeApply(a)
			repairConfig := usesRealmConfig(a) && !realmConfigMatches(a)
			policyOnly := !repairConfig && realmPolicyOnlyChange(a)
			ok = runShellBatch(a.PreCommands) && ok
			serviceStart := time.Now()
			if a.Unit != "" && a.ServiceName != "" {
				ok = writeUnitAndRestart(a.ServiceName, a.Unit, managedServiceActionSignature(a, a.ServiceName, a.Unit), policyOnly, repairConfig) && ok
			}
			if a.UnitExtra != "" && a.ServiceNameExtra != "" {
				ok = writeUnitAndRestart(a.ServiceNameExtra, a.UnitExtra, managedServiceActionSignature(a, a.ServiceNameExtra, a.UnitExtra), false, false) && ok
			}
			logActionPhase(a, "service", serviceStart)
			ok = runApplyCommands(a, a.Commands) && ok
		}
		if cleanup.ok && a.Fxp != nil {
			fxpOK := startFXP(cfg, *a.Fxp, a.FXPEntryGroup, actionMessage)
			if !fxpOK || agentVerboseLogs {
				logf("action fxp role=%s tunnel=%d rule=%d listen=%d udpListen=%d protocol=%s proxyReceive=%v proxySend=%v ok=%v", a.Fxp.Role, a.Fxp.TunnelID, a.Fxp.RuleID, a.Fxp.ListenPort, a.Fxp.UDPListenPort, a.Fxp.Protocol, a.Fxp.ProxyProtocolReceive, a.Fxp.ProxyProtocolSend, fxpOK)
			}
			ok = fxpOK && ok
		}
		if cleanup.ok && a.Failover != nil && a.Failover.Enabled {
			failoverOK := startFailoverProxy(a.RuleID, a.SourcePort, *a.Failover, actionMessage)
			if !failoverOK || agentVerboseLogs {
				logf("action failover rule=%d listen=%d targets=%d ok=%v", a.RuleID, a.Failover.ListenPort, len(a.Failover.Targets), failoverOK)
			}
			ok = failoverOK && ok
		}
		if cleanup.ok {
			runPostCommands(a, actionMessage)
		}
		if releaseRuntimeGate != nil {
			releaseRuntimeGate()
		}
		listenStart := time.Now()
		if ok && shouldVerifyManagedRuntimeListen(a) && !waitForManagedRuntimeActionListenReady(a, 12*time.Second) {
			ok = false
			message := fmt.Sprintf("managed runtime listener not ready after apply port=%d protocol=%s forwardType=%s", a.SourcePort, normalizeRuntimeProtocol(a.Protocol), strings.TrimSpace(a.ForwardType))
			actionMessage.set(message)
			if shouldLogAgentReport(fmt.Sprintf("managed-runtime-listen-missing:%d:%s:%s", a.SourcePort, normalizeRuntimeProtocol(a.Protocol), a.ForwardType), agentReportLogInterval) {
				logf("%s %s readiness={%s} owner=%s", message, actionLogSummary(a), managedRuntimeActionReadinessDiagnostic(a), listenPortOwnerSummary(a.SourcePort))
			}
			requestLocalRuntimeStateUpload()
		}
		logActionPhase(a, "listen", listenStart)
		if ok && shouldReportActionStatus(a) {
			writeState(a)
		}
	} else {
		if shouldSkipRemoveForReassignedPort(a) {
			ok = true
			skippedStaleRemove = true
		} else {
			if a.Fxp != nil {
				ok = stopFXP(*a.Fxp, a.FXPEntryGroup, actionMessage)
			}
			// Cleanup commands can delete port markers themselves. Leave the
			// original rule intact if the shared process could not be replaced.
			if ok {
				if a.RuleID > 0 && shouldReportActionStatus(a) {
					savedMarker = ruleMarkerBeforeCleanup(a.SourcePort)
				}
				stopFailoverProxy(a.RuleID, a.SourcePort)
				cleanupLocalManagedRuleServices(a)
				for _, name := range managedServiceNamesForAction(a) {
					cleanupManagedService(name)
				}
				ok = runShellBatch(a.Commands)
			}
		}
		if releaseRuntimeGate != nil {
			releaseRuntimeGate()
		}
	}
	if ok && !skippedStaleRemove && actionRequiresKernelForwardConsistency(a) && !newKernelForwardSnapshot().desiredActionConsistent(a) {
		ok = false
		message := fmt.Sprintf("kernel firewall state mismatch after %s", strings.TrimSpace(a.Op))
		actionMessage.set(message)
		if shouldLogAgentReport(fmt.Sprintf("kernel-forward-mismatch:%d:%d:%s:%s", a.RuleID, a.SourcePort, a.ForwardType, a.Op), agentReportLogInterval) {
			logf("%s %s", message, actionLogSummary(a))
		}
		requestLocalRuntimeStateUpload()
	}
	if ok && !skippedStaleRemove {
		cleanupSupersededFXPPersistence(a, previousRuntime)
	}
	if ok && !skippedStaleRemove && a.Op == "apply" {
		if desired, exists := desiredRunningRuleForAction(a); exists && countingRuleModeForForwardType(desired.ForwardType) == countingRuleProcess {
			// Heartbeat reconciliation defers counter work while this action owns
			// the listener. Schedule it as soon as the apply completes so a
			// stable next heartbeat cannot leave the new process path uncounted.
			ensureCountingChainsIfNeeded(desired)
		}
	}

	if !skippedStaleRemove && a.Op == "remove" && shouldReportActionStatus(a) {
		if ok && (savedMarker.RuleID == 0 || savedMarker.RuleID == a.RuleID) {
			removeState(a.SourcePort)
		}
		// Panel shell batches can unlink these files before failing. Restore
		// the prior owner, including a disjoint TCP/UDP sibling on this port.
		if savedMarker.RuleID > 0 && (!ok || savedMarker.RuleID != a.RuleID) &&
			readRuleIDByPort(strconv.Itoa(a.SourcePort)) == 0 {
			writeRunningRuleState(savedMarker)
		}
		if !ok {
			if actionMessage.get() == "" {
				actionMessage.set("remove failed rule=%d tunnel=%d port=%d", a.RuleID, a.TunnelID, a.SourcePort)
			}
			requestLocalRuntimeStateUpload()
		}
	}
	if skippedStaleRemove {
		requestLocalRuntimeStateUpload()
		return ok
	}
	if !shouldReportActionStatus(a) {
		// 即使不上报状态，运行时状态已变，让下次 readiness 重新采集。
		invalidateLocalRuntimeReadinessCache()
		return ok
	}
	reportActionStatus(cfg, a, ok, actionMessage.get())
	invalidateLocalRuntimeReadinessCache()
	return ok
}

func cleanupSupersededFXPPersistence(a action, previousRuntime *localActionRuntimeSnapshot) {
	if !validActionPort(a.SourcePort) || a.Fxp != nil {
		return
	}
	if a.Op == "apply" {
		if previousRuntime != nil && previousRuntime.handoffState.managesFXPPersistence() {
			// The handoff transaction owns the recovery snapshot until every
			// participant has committed or the complete batch has rolled back.
			return
		}
		// A successful non-FXP replacement supersedes any old local FXP
		// snapshot on the same protocol lane. Keep it while this apply is
		// failing so a later Agent restart can still restore the last good
		// runtime.
		fxpControlMu.Lock()
		removePersistedFXPSpec(fxpSpec{ListenPort: a.SourcePort, Protocol: normalizeRuntimeProtocol(a.Protocol)})
		fxpControlMu.Unlock()
		return
	}
	if a.Op == "remove" {
		// Older panel actions may omit the FXP payload on remove. Remove the
		// matching lane by port so such actions cannot resurrect stale FXP.
		fxpControlMu.Lock()
		removePersistedFXPSpec(fxpSpec{ListenPort: a.SourcePort, Protocol: normalizeRuntimeProtocol(a.Protocol)})
		fxpControlMu.Unlock()
	}
}

func shouldVerifyManagedRuntimeListen(a action) bool {
	if strings.TrimSpace(a.Op) != "apply" || strings.TrimSpace(a.StatusType) == "runtime" || a.SourcePort <= 0 {
		return false
	}
	if a.Fxp != nil {
		return false
	}
	switch strings.TrimSpace(a.ForwardType) {
	case "realm", "socat", "gost", "gost-tunnel", "gost-tunnel-exit", "gost-tunnel-hop", "nginx", "nginx-tunnel", "nginx-tunnel-exit":
		return true
	default:
		return false
	}
}

func waitForManagedRuntimeActionListenReady(a action, timeout time.Duration) bool {
	if managedRuntimeActionListenReady(a) {
		return true
	}
	deadline := time.Now().Add(timeout)
	ticker := time.NewTicker(200 * time.Millisecond)
	defer ticker.Stop()
	for {
		remaining := time.Until(deadline)
		if remaining <= 0 {
			return managedRuntimeActionListenReady(a)
		}
		// 优先响应 invalidateLocalRuntimeReadinessCache 发出的信号（另一个 worker
		// 刚完成了影响 runtime 的动作），其次是 200ms 周期 tick，最后是超时。
		signal := managedRuntimeListenReadySignal()
		select {
		case <-signal:
		case <-ticker.C:
		case <-time.After(remaining):
			return managedRuntimeActionListenReady(a)
		}
		if managedRuntimeActionListenReady(a) {
			return true
		}
	}
}

func managedRuntimeActionListenReady(a action) bool {
	switch strings.TrimSpace(a.ForwardType) {
	case "realm", "socat":
		readiness := readLocalRuntimeReadinessCached()
		return managedRuleServiceListenReady(a.ForwardType, a.SourcePort, a.Protocol, &readiness)
	case "nginx", "nginx-tunnel", "nginx-tunnel-exit":
		return desiredNginxRuntimeReady(a.SourcePort, a.Protocol)
	case "gost", "gost-tunnel", "gost-tunnel-exit", "gost-tunnel-hop":
		return desiredGostRuntimeReady(a.SourcePort, a.Protocol, a.ForwardType)
	default:
		return true
	}
}

func managedRuntimeActionReadinessDiagnostic(a action) string {
	port := a.SourcePort
	protocol := gostRuntimeListenProtocol(a.ForwardType, a.Protocol)
	readiness := readLocalRuntimeReadiness()
	configPath := ""
	serviceName := ""
	configured := false
	protocolConfigured := false
	serviceActive := false
	socketReady := false
	ready := false
	scope := ""

	switch strings.TrimSpace(a.ForwardType) {
	case "realm", "socat":
		scope = strings.TrimSpace(a.ForwardType)
		serviceNames := managedRuleProtocolServiceNames(a.ForwardType, port, protocol)
		serviceName = strings.Join(serviceNames, ",")
		configured = len(serviceNames) > 0
		protocolConfigured = configured
		serviceActive = managedServiceGroupsActiveCached(&readiness, localRuleManagedServiceGroups(a.ForwardType, port, protocol))
		socketReady = runtimeListenPortReady(readiness.listenSnapshot, port, protocol, managedRuleListenProcessNeedles(a.ForwardType))
		ready = serviceActive && socketReady
	case "nginx", "nginx-tunnel", "nginx-tunnel-exit":
		scope = "nginx"
		configPath = nginxConfigPath
		serviceName = nginxServiceName
		configured = readiness.nginxRuntimePorts[port]
		protocolConfigured = runtimePortProtocolConfigured(readiness.nginxRuntimePortProtocols, port, protocol)
		serviceActive = readiness.serviceActiveCache[serviceName]
		socketReady = runtimeListenPortReady(readiness.listenSnapshot, port, protocol, []string{"nginx"})
		ready = readiness.nginxReadyForPort(port, protocol)
	default:
		scope = desiredGostRuntimeScope(a.ForwardType)
		useTunnelRuntime := scope == desiredGostTunnelRuntimeScope
		if useTunnelRuntime && !readiness.tunnelRuntimePorts[port] && readiness.gostRuntimePorts[port] {
			useTunnelRuntime = false
		} else if !useTunnelRuntime && !readiness.gostRuntimePorts[port] && readiness.tunnelRuntimePorts[port] {
			useTunnelRuntime = true
		}
		if useTunnelRuntime {
			configPath = tunnelRuntimeConfigPath
			serviceName = tunnelRuntimeServiceName
			configured = readiness.tunnelRuntimePorts[port]
			protocolConfigured = runtimePortProtocolConfigured(readiness.tunnelRuntimePortProtocols, port, protocol)
			socketReady = runtimeListenPortReady(readiness.listenSnapshot, port, protocol, []string{"gost", "forwardx-runt"})
			ready = readiness.gostTunnelReadyForPort(port, protocol)
		} else {
			configPath = runtimeConfigPath
			serviceName = runtimeServiceName
			configured = readiness.gostRuntimePorts[port]
			protocolConfigured = runtimePortProtocolConfigured(readiness.gostRuntimePortProtocols, port, protocol)
			socketReady = runtimeListenPortReady(readiness.listenSnapshot, port, protocol, []string{"gost", "forwardx-runt"})
			ready = readiness.gostMainReadyForPort(port, protocol)
		}
		serviceActive = readiness.serviceActiveCache[serviceName]
	}

	return fmt.Sprintf(
		"scope=%s config=%s listener=%s configured=%v protocolConfigured=%v service=%s active=%v socketReady=%v ready=%v",
		scope,
		configPath,
		managedRuntimeConfigListenSummary(configPath, port),
		configured,
		protocolConfigured,
		serviceName,
		serviceActive,
		socketReady,
		ready,
	)
}

func managedRuntimeConfigListenSummary(path string, port int) string {
	if strings.TrimSpace(path) == "" || port <= 0 {
		return "none"
	}
	var listens []runtimeListenConfig
	var ok bool
	if strings.HasSuffix(path, ".json") {
		listens, ok = readGostRuntimeServiceListens(path)
	} else {
		listens, ok = nginxRuntimeListenConfigs(path)
	}
	if !ok {
		return "unreadable"
	}
	matches := make([]string, 0, 2)
	for _, listen := range listens {
		if addrUsesPort(listen.Addr, port) {
			matches = append(matches, fmt.Sprintf("%s@%s", strings.TrimSpace(listen.Protocol), strings.TrimSpace(listen.Addr)))
		}
	}
	if len(matches) == 0 {
		return "none"
	}
	sort.Strings(matches)
	return strings.Join(matches, ",")
}

func reportActionStatus(cfg Config, a action, success bool, message string) {
	if !shouldReportActionStatus(a) {
		return
	}
	enqueueActionStatusReport(cfg, a, success, message)
}

func shouldSkipRemoveForReassignedPort(a action) bool {
	if a.Op != "remove" || a.RuleID <= 0 || a.SourcePort <= 0 || strings.TrimSpace(a.StatusType) == "tunnel" {
		return false
	}
	if desired, ok := desiredRunningRuleForAction(a); ok && desired.RuleID > 0 {
		if desired.RuleID != a.RuleID {
			logf("skip stale remove for desired reassigned port=%d protocol=%s removeRule=%d desiredRule=%d forwardType=%s", a.SourcePort, normalizeRuntimeProtocol(a.Protocol), a.RuleID, desired.RuleID, a.ForwardType)
			return true
		}
		if desired.TunnelID != a.TunnelID && (desired.TunnelID > 0 || a.TunnelID > 0) {
			logf("skip stale remove for desired tunnel reassigned port=%d protocol=%s rule=%d removeTunnel=%d desiredTunnel=%d forwardType=%s", a.SourcePort, normalizeRuntimeProtocol(a.Protocol), a.RuleID, a.TunnelID, desired.TunnelID, a.ForwardType)
			return true
		}
		if strings.TrimSpace(desired.ForwardType) != "" && strings.TrimSpace(a.ForwardType) != "" && strings.TrimSpace(desired.ForwardType) != strings.TrimSpace(a.ForwardType) {
			logf("skip stale remove for desired type reassigned port=%d protocol=%s rule=%d removeType=%s desiredType=%s", a.SourcePort, normalizeRuntimeProtocol(a.Protocol), a.RuleID, a.ForwardType, desired.ForwardType)
			return true
		}
		if normalizeRuntimeProtocol(desired.Protocol) != normalizeRuntimeProtocol(a.Protocol) {
			logf("skip stale remove for desired protocol reassigned port=%d rule=%d removeProtocol=%s desiredProtocol=%s forwardType=%s", a.SourcePort, a.RuleID, normalizeRuntimeProtocol(a.Protocol), normalizeRuntimeProtocol(desired.Protocol), a.ForwardType)
			return true
		}
	}
	port := strconv.Itoa(a.SourcePort)
	localRuleID := readRuleIDByPort(port)
	localRuleTunnelID := readRuleTunnelIDByPort(port)
	if localRuleID > 0 && localRuleID == a.RuleID && localRuleTunnelID != a.TunnelID && (localRuleTunnelID > 0 || a.TunnelID > 0) {
		logf("skip stale remove for tunnel reassigned port=%d rule=%d removeTunnel=%d currentTunnel=%d forwardType=%s", a.SourcePort, a.RuleID, a.TunnelID, localRuleTunnelID, a.ForwardType)
		return true
	}
	if localRuleID <= 0 || localRuleID == a.RuleID {
		return false
	}
	if _, _, localProtocol, ok := readTargetInfo(port); ok && !runtimeProtocolsOverlap(localProtocol, a.Protocol) {
		return false
	}
	logf("skip stale remove for reassigned port=%d removeRule=%d currentRule=%d forwardType=%s", a.SourcePort, a.RuleID, localRuleID, a.ForwardType)
	return true
}

func rememberDesiredRunningRules(rules []runningRule) {
	next := map[string]runningRule{}
	nextByRulePort := map[string]runningRule{}
	for _, r := range rules {
		if r.RuleID <= 0 || r.SourcePort <= 0 {
			continue
		}
		next[actionPortProtocolKey(r.SourcePort, r.Protocol)] = r
		if key := runningRuleIDPortKey(r.RuleID, r.SourcePort); key != "" {
			nextByRulePort[key] = r
		}
	}
	desiredRunningRuleMu.Lock()
	desiredRunningRulesByPort = next
	desiredRunningRulesByRulePort = nextByRulePort
	desiredRunningRuleMu.Unlock()
}

func desiredRunningRuleStatesSnapshot() []localRuleState {
	desiredRunningRuleMu.Lock()
	defer desiredRunningRuleMu.Unlock()
	states := make([]localRuleState, 0, len(desiredRunningRulesByRulePort))
	for _, rule := range desiredRunningRulesByRulePort {
		if rule.RuleID <= 0 || rule.SourcePort <= 0 {
			continue
		}
		states = append(states, localRuleState{
			Port:        strconv.Itoa(rule.SourcePort),
			RuleID:      rule.RuleID,
			TunnelID:    rule.TunnelID,
			ForwardType: rule.ForwardType,
			TargetIP:    rule.TargetIP,
			TargetPort:  rule.TargetPort,
			Protocol:    normalizeRuntimeProtocol(rule.Protocol),
		})
	}
	return states
}

func desiredRunningRuleForAction(a action) (runningRule, bool) {
	if a.SourcePort <= 0 {
		return runningRule{}, false
	}
	protocol := normalizeRuntimeProtocol(a.Protocol)
	keys := []string{actionPortProtocolKey(a.SourcePort, protocol)}
	if protocol == "both" {
		keys = append(keys, actionPortProtocolKey(a.SourcePort, "tcp"), actionPortProtocolKey(a.SourcePort, "udp"))
	} else {
		keys = append(keys, actionPortProtocolKey(a.SourcePort, "both"))
	}
	desiredRunningRuleMu.Lock()
	defer desiredRunningRuleMu.Unlock()
	for _, key := range keys {
		if key == "" {
			continue
		}
		if r, ok := desiredRunningRulesByPort[key]; ok {
			return r, true
		}
	}
	if key := runningRuleIDPortKey(a.RuleID, a.SourcePort); key != "" {
		if r, ok := desiredRunningRulesByRulePort[key]; ok && runtimeProtocolsOverlap(r.Protocol, a.Protocol) {
			return r, true
		}
	}
	return runningRule{}, false
}

func desiredRunningRuleForStatePort(ruleID int, port int) (runningRule, bool) {
	if ruleID <= 0 || port <= 0 {
		return runningRule{}, false
	}
	desiredRunningRuleMu.Lock()
	defer desiredRunningRuleMu.Unlock()
	if r, ok := desiredRunningRulesByRulePort[runningRuleIDPortKey(ruleID, port)]; ok {
		return r, true
	}
	return runningRule{}, false
}

func cleanupKernelForwardPortBeforeApply(a action) {
	if a.Op != "apply" || a.SourcePort <= 0 {
		return
	}
	port := strconv.Itoa(a.SourcePort)
	localRuleID := readRuleIDByPort(port)
	localForwardType := readForwardTypeByPort(port)
	localTargetIP, localTargetPort, localProtocol, hasLocalTarget := readTargetInfo(port)
	cleanupProtocol := normalizeRuntimeProtocol(a.Protocol)
	if localRuleID == a.RuleID && hasLocalTarget {
		cleanupProtocol = normalizeRuntimeProtocol(localProtocol)
		switch localForwardType {
		case "iptables":
			for _, command := range iptablesAgentTargetCleanupCmds(port, localTargetIP, localTargetPort, cleanupProtocol) {
				_ = runShell(command)
			}
		case "nftables":
			_ = runShell(nftRuleCleanupCmd(localRuleID))
		}
	}
	reassignedRule := a.RuleID > 0 && localRuleID > 0 && localRuleID != a.RuleID
	changedFromKernelForward := reassignedRule && (localForwardType == "iptables" || localForwardType == "nftables")
	if changedFromKernelForward && a.ForwardType != "iptables" {
		for _, binary := range iptablesAgentBinaries() {
			_ = runShell(iptablesAgentDeleteDnatRulesForPort(binary, port, cleanupProtocol))
		}
	}
	if changedFromKernelForward && a.ForwardType != "nftables" {
		_ = runShell(nftPortCleanupCmd(port, cleanupProtocol))
	}
	switch a.ForwardType {
	case "iptables":
		for _, binary := range iptablesAgentBinaries() {
			_ = runShell(iptablesAgentDeleteDnatRulesForPort(binary, port, cleanupProtocol))
		}
	case "nftables":
		_ = runShell(nftPortCleanupCmd(port, cleanupProtocol))
	}
}

func logIPv6ActionDiagnostic(a action) {
	if a.SourcePort <= 0 || a.Op != "apply" {
		return
	}
	target := strings.Trim(strings.TrimSpace(a.TargetIP), "[]")
	targetIPv6 := strings.Contains(target, ":")
	commandText := strings.Join(append(append([]string{}, a.PreCommands...), append(a.Commands, a.PostCommands...)...), "\n")
	usesIP6Tables := strings.Contains(commandText, "ip6tables")
	usesNFT := strings.Contains(commandText, "nft ") || strings.Contains(commandText, "nftables")
	serviceMode := a.Unit != "" || a.UnitExtra != "" || a.Fxp != nil || (a.Failover != nil && a.Failover.Enabled)
	if !targetIPv6 && !usesIP6Tables && !usesNFT && !serviceMode {
		return
	}
	if !shouldLogAgentReport(fmt.Sprintf("ipv6-forward-diag:%d:%d:%s", a.RuleID, a.SourcePort, a.ForwardType), 5*time.Minute) {
		return
	}
	logf(
		"ipv6-forward diag op=%s rule=%d tunnel=%d type=%s port=%d protocol=%s target=%s:%d targetIPv6=%v ip6tablesCmd=%v nftCmd=%v service=%v fxp=%v failover=%v ip6tablesInstalled=%v",
		a.Op,
		a.RuleID,
		a.TunnelID,
		a.ForwardType,
		a.SourcePort,
		a.Protocol,
		target,
		a.TargetPort,
		targetIPv6,
		usesIP6Tables,
		usesNFT,
		serviceMode,
		a.Fxp != nil,
		a.Failover != nil && a.Failover.Enabled,
		commandExists("ip6tables"),
	)
}

func shouldSkipRuntimeAction(a action) bool {
	if a.ForceRuntimeSync {
		return false
	}
	key := runtimeActionKey(a)
	signature := actionCommandSignature(a)
	now := time.Now()
	runtimeActionMu.Lock()
	state := runtimeActionCache[key]
	recentMatch := state.Success && state.Signature == signature && !state.CheckedAt.IsZero() && now.Sub(state.CheckedAt) < runtimeActionRefreshInterval
	runtimeActionMu.Unlock()
	if recentMatch && runtimeActionReady(a) {
		return true
	}
	runtimeActionMu.Lock()
	runtimeActionCache[key] = runtimeActionState{Signature: signature, CheckedAt: now, Success: false}
	runtimeActionMu.Unlock()
	return false
}

func rememberRuntimeActionResult(a action, ok bool) {
	key := runtimeActionKey(a)
	signature := actionCommandSignature(a)
	runtimeActionMu.Lock()
	state := runtimeActionCache[key]
	if state.Signature == signature {
		state.Success = ok
		state.CheckedAt = time.Now()
		runtimeActionCache[key] = state
	}
	runtimeActionMu.Unlock()
}

func isMimicRuntimeAction(a action) bool {
	return strings.TrimSpace(a.ForwardType) == "mimic-runtime-sync"
}

func isWireGuardRuntimeAction(a action) bool {
	return strings.TrimSpace(a.ForwardType) == "forwardx-wireguard"
}

func runtimeActionKey(a action) string {
	key := strings.TrimSpace(a.ForwardType)
	if key == "" {
		key = "runtime"
	}
	if isWireGuardRuntimeAction(a) && a.TunnelID > 0 {
		return key + ":" + strconv.Itoa(a.TunnelID)
	}
	return key
}

func runtimeActionServicesHealthy(a action) bool {
	if a.ForwardType == "connection-limit-sync" {
		return syncConnectionLimits(a.ConnectionLimits, true) == nil
	}
	if a.ForwardType == "port-access-limit-sync" {
		return portAccessLimitsReady(a)
	}
	if a.ForwardType == "ip-access-limit-sync" {
		return configureIPAccessLimits(a.IPAccessLimits, true) == nil
	}
	if isWireGuardRuntimeAction(a) {
		if a.Op == "remove" {
			return !wireGuardRuntimeReady(a.TunnelID, nil)
		}
		return wireGuardRuntimeReady(a.TunnelID, a.WireGuard)
	}
	if isMimicRuntimeAction(a) {
		for _, name := range managedMimicServicesFromLocalConfig() {
			if ok, reason := mimicRuntimeServiceHealth(name); !ok {
				if shouldLogAgentReport("mimic-runtime-unhealthy:"+name, agentReportLogInterval) {
					logf("mimic runtime unhealthy service=%s reason=%s", name, reason)
				}
				return false
			}
		}
		return true
	}
	services := requiredSharedRuntimeServicesFromLocalConfig()
	switch strings.TrimSpace(a.ForwardType) {
	case "nginx-runtime-sync":
		services = requiredNginxRuntimeServicesFromLocalConfig()
	case "gost-runtime-sync":
		services = requiredGostRuntimeServicesFromLocalConfig()
		// Panels before the split runtime protocol included Nginx commands in the
		// gost action. Keep that payload compatible during rolling upgrades.
		if runtimeActionReferencesNginx(a) {
			services = append(services, requiredNginxRuntimeServicesFromLocalConfig()...)
		}
	}
	for _, name := range services {
		if !managedServiceActive(name) {
			if shouldLogAgentReport("runtime-action-service-inactive:"+strings.TrimSpace(a.ForwardType)+":"+name, agentReportLogInterval) {
				logf("runtime action service inactive service=%s forwardType=%s op=%s", name, strings.TrimSpace(a.ForwardType), strings.TrimSpace(a.Op))
			}
			return false
		}
	}
	return true
}

func runtimeActionReady(a action) bool {
	if shouldVerifyManagedRuntimeSync(a) {
		return managedRuntimeSyncReady(a)
	}
	return runtimeActionServicesHealthy(a)
}

func shouldVerifyManagedRuntimeSync(a action) bool {
	if strings.TrimSpace(a.StatusType) != "runtime" || strings.TrimSpace(a.Op) != "apply" || len(a.ManagedConfigs) == 0 {
		return false
	}
	switch strings.TrimSpace(a.ForwardType) {
	case "gost-runtime-sync", "nginx-runtime-sync":
		return true
	default:
		return false
	}
}

func waitForManagedRuntimeSyncReady(a action, timeout time.Duration) bool {
	if managedRuntimeSyncReady(a) {
		return true
	}
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		time.Sleep(300 * time.Millisecond)
		if managedRuntimeSyncReady(a) {
			return true
		}
	}
	return managedRuntimeSyncReady(a)
}

func managedRuntimeSyncReady(a action) bool {
	snapshot := newRuntimeListenSnapshot()
	for _, spec := range a.ManagedConfigs {
		// A rollback can leave healthy old listeners; only adopt the desired content.
		if !managedConfigMatchesDesired(spec) {
			return false
		}
		service := sanitizeServiceName(spec.ServiceName)
		if service == "" {
			continue
		}
		listens, ok := managedConfigRuntimeListens(spec)
		if !ok {
			return false
		}
		if len(listens) == 0 {
			if managedServiceActive(service) {
				return false
			}
			continue
		}
		if !managedServiceActive(service) {
			return false
		}
		needles := []string{"gost", "forwardx-runt"}
		if strings.Contains(strings.ToLower(service), "nginx") || strings.Contains(strings.ToLower(spec.Path), "nginx") {
			needles = []string{"nginx"}
		}
		for _, listen := range listens {
			// GOST reverse registrations bind at the remote end of a chain.
			// The runtime process must be active, but they have no local socket.
			if listen.Protocol == "rtcp" || listen.Protocol == "rudp" {
				continue
			}
			port := addrPort(listen.Addr)
			if port <= 0 || !runtimeListenPortReady(snapshot, port, listen.Protocol, needles) {
				return false
			}
		}
	}
	return true
}

func managedConfigRuntimeListens(spec managedConfigSpec) ([]runtimeListenConfig, bool) {
	path := strings.TrimSpace(spec.Path)
	if strings.HasSuffix(strings.ToLower(path), ".json") {
		return readGostRuntimeServiceListens(path)
	}
	if strings.Contains(strings.ToLower(spec.ServiceName), "nginx") || strings.Contains(strings.ToLower(path), "nginx") {
		return nginxRuntimeListenConfigs(path)
	}
	return nil, true
}

func mimicRuntimeDiagnostics() string {
	services := managedMimicServicesFromLocalConfig()
	if len(services) == 0 {
		return "services=none"
	}
	parts := make([]string, 0, len(services))
	for _, name := range services {
		ok, reason := mimicRuntimeServiceHealth(name)
		parts = append(parts, fmt.Sprintf("%s healthy=%v %s", name, ok, reason))
	}
	return compactLogOutput(strings.Join(parts, " | "))
}

func requiredRuntimeServicesFromLocalConfig() []string {
	services := requiredSharedRuntimeServicesFromLocalConfig()
	services = append(services, managedMimicServicesFromLocalConfig()...)
	return services
}

func requiredSharedRuntimeServicesFromLocalConfig() []string {
	services := requiredGostRuntimeServicesFromLocalConfig()
	services = append(services, requiredNginxRuntimeServicesFromLocalConfig()...)
	return services
}

func requiredGostRuntimeServicesFromLocalConfig() []string {
	services := []string{}
	if gostRuntimeConfigHasServices(runtimeConfigPath) {
		services = append(services, runtimeServiceName)
	}
	if gostRuntimeConfigHasServices(tunnelRuntimeConfigPath) {
		services = append(services, tunnelRuntimeServiceName)
	}
	return services
}

func requiredNginxRuntimeServicesFromLocalConfig() []string {
	if nginxRuntimeConfigHasServers(nginxConfigPath) {
		return []string{nginxServiceName}
	}
	return nil
}

func runtimeActionReferencesNginx(a action) bool {
	for _, command := range append(append([]string{}, a.PreCommands...), append(a.Commands, a.PostCommands...)...) {
		if strings.Contains(command, nginxConfigPath) || strings.Contains(command, nginxServiceName) {
			return true
		}
	}
	return false
}

func managedMimicServicesFromLocalConfig() []string {
	return managedMimicServicesFromConfigDir(mimicConfigDir)
}

func managedMimicServicesFromConfigDir(configDir string) []string {
	entries, err := os.ReadDir(configDir)
	if err != nil {
		return nil
	}
	services := []string{}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".conf") {
			continue
		}
		path := filepath.Join(configDir, entry.Name())
		raw, err := os.ReadFile(path)
		if err != nil || !strings.Contains(string(raw), "# Managed by ForwardX") {
			continue
		}
		iface := strings.TrimSuffix(entry.Name(), ".conf")
		if !validNetworkInterfaceName(iface) {
			continue
		}
		services = append(services, "mimic@"+iface)
	}
	sort.Strings(services)
	return services
}

func mimicRuntimeServiceHealthy(name string) bool {
	ok, _ := mimicRuntimeServiceHealth(name)
	return ok
}

func mimicConnectionState(output string) string {
	text := strings.ToLower(output)
	switch {
	case strings.Contains(text, "established"):
		return "established"
	case strings.Contains(text, "connecting"), strings.Contains(text, "syn sent"), strings.Contains(text, "syn received"):
		return "connecting"
	case strings.Contains(text, "no active connection"), strings.Contains(text, "waiting"):
		return "waiting"
	case strings.Contains(text, "idle"):
		return "idle"
	default:
		return "unknown"
	}
}

func mimicHooksReady(iface string) (bool, string) {
	if !validNetworkInterfaceName(iface) {
		return false, "invalid-interface"
	}
	parts := []string{}
	hasXDP := false
	hasTCEgress := false
	if commandExists("ip") {
		if out, err := commandCombinedOutputWithTimeout(3*time.Second, "ip", "-details", "link", "show", "dev", iface); err == nil && strings.Contains(strings.ToLower(string(out)), "xdp") {
			hasXDP = true
			parts = append(parts, "xdp")
		}
	}
	if commandExists("tc") {
		if out, err := commandCombinedOutputWithTimeout(3*time.Second, "tc", "filter", "show", "dev", iface, "egress"); err == nil && strings.TrimSpace(string(out)) != "" {
			hasTCEgress = true
			parts = append(parts, "tc-egress")
		}
	}
	return hasXDP && hasTCEgress, strings.Join(parts, ",")
}

func mimicRuntimeServiceReportFor(name string) localRuntimeServiceState {
	report := localRuntimeServiceState{Name: name, HasWork: true, Status: "unknown", ConnectionState: "unknown"}
	iface := strings.TrimPrefix(name, "mimic@")
	if validNetworkInterfaceName(iface) {
		hooksReady, hooks := mimicHooksReady(iface)
		report.HooksReady = new(bool)
		*report.HooksReady = hooksReady
		if hooks != "" {
			report.Message = "hooks=" + hooks
		}
	}
	ok, message := mimicRuntimeServiceHealth(name)
	report.Active = ok
	if strings.TrimSpace(message) != "" {
		report.Message = strings.TrimSpace(strings.TrimSpace(report.Message) + " " + compactLogOutput(message))
	}
	if !ok {
		report.Status = "unavailable"
		return report
	}
	report.ConnectionState = mimicConnectionState(message)
	report.Status = report.ConnectionState
	if report.Status == "unknown" {
		report.Status = "active"
	}
	return report
}

func mimicRuntimeServiceHealth(name string) (bool, string) {
	if !strings.HasPrefix(name, "mimic@") {
		return false, "invalid-service-name"
	}
	if !managedServiceActive(name) {
		return false, "service-inactive"
	}
	iface := strings.TrimPrefix(name, "mimic@")
	if !validNetworkInterfaceName(iface) {
		return false, "invalid-interface"
	}
	if !commandExists("mimic") {
		return false, "mimic-command-missing"
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "mimic", "show", iface).CombinedOutput()
	output := compactLogOutput(string(out))
	if ctx.Err() == context.DeadlineExceeded {
		return false, "mimic-show-timeout"
	}
	if err != nil {
		if output == "" {
			output = err.Error()
		}
		return false, "mimic-show-failed " + output
	}
	if output == "" {
		output = "mimic-show-ok"
	}
	hooksReady, hooks := mimicHooksReady(iface)
	if !hooksReady {
		if hooks == "" {
			hooks = "none"
		}
		return false, "mimic-hooks-unavailable hooks=" + hooks
	}
	network := ensureMimicNetworkCompatibility(iface)
	if strings.Contains(network, "ethtool-missing") || strings.Contains(network, "still-on:") || strings.Contains(network, "inspect-failed") || strings.Contains(network, "state-failed:") {
		if shouldLogAgentReport("mimic-network:"+iface, agentReportLogInterval) {
			logf("mimic network compatibility warning interface=%s %s", iface, network)
		}
	}
	return true, strings.TrimSpace(output + " network=" + network)
}

func validNetworkInterfaceName(name string) bool {
	name = strings.TrimSpace(name)
	if name == "" || len(name) > 32 {
		return false
	}
	for _, r := range name {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') ||
			r == '_' || r == '-' || r == '.' || r == ':' || r == '@' {
			continue
		}
		return false
	}
	return true
}

func gostRuntimeConfigHasServices(path string) bool {
	raw, err := os.ReadFile(path)
	if err != nil || len(raw) == 0 {
		return false
	}
	var cfg struct {
		Services []json.RawMessage `json:"services"`
	}
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return false
	}
	return len(cfg.Services) > 0
}

func nginxRuntimeConfigHasServers(path string) bool {
	raw, err := os.ReadFile(path)
	if err != nil || len(raw) == 0 {
		return false
	}
	text := string(raw)
	return strings.Contains(text, "server {") || strings.Contains(text, "server{")
}

func logGostRuntimeProxySummary(path string, label string) {
	b, err := os.ReadFile(path)
	if err != nil {
		return
	}
	var cfg struct {
		Services []struct {
			Name     string         `json:"name"`
			Addr     string         `json:"addr"`
			Metadata map[string]any `json:"metadata"`
			Handler  struct {
				Type     string         `json:"type"`
				Chain    string         `json:"chain"`
				Metadata map[string]any `json:"metadata"`
			} `json:"handler"`
			Listener struct {
				Type string `json:"type"`
			} `json:"listener"`
			Forwarder struct {
				Nodes []struct {
					Name string `json:"name"`
					Addr string `json:"addr"`
				} `json:"nodes"`
			} `json:"forwarder"`
		} `json:"services"`
		Chains []struct {
			Name string `json:"name"`
			Hops []struct {
				Name     string         `json:"name"`
				Metadata map[string]any `json:"metadata"`
				Nodes    []struct {
					Name     string         `json:"name"`
					Addr     string         `json:"addr"`
					Metadata map[string]any `json:"metadata"`
				} `json:"nodes"`
			} `json:"hops"`
		} `json:"chains"`
	}
	if err := json.Unmarshal(b, &cfg); err != nil {
		logf("proxy-debug %s config parse failed path=%s: %v", label, path, err)
		return
	}
	lines := make([]string, 0)
	for _, svc := range cfg.Services {
		receive := hasProxyProtocolMetadata(svc.Metadata)
		send := hasProxyProtocolMetadata(svc.Handler.Metadata)
		targets := make([]string, 0, len(svc.Forwarder.Nodes))
		for _, node := range svc.Forwarder.Nodes {
			targets = append(targets, fmt.Sprintf("%s@%s", emptyDash(node.Name), emptyDash(node.Addr)))
		}
		if len(targets) == 0 {
			targets = append(targets, "-")
		}
		if receive || send || strings.TrimSpace(svc.Handler.Chain) != "" {
			lines = append(lines, fmt.Sprintf(
				"service=%s addr=%s listener=%s handler=%s chain=%s acceptProxy=%v sendProxy=%v targets=%s",
				emptyDash(svc.Name),
				emptyDash(svc.Addr),
				emptyDash(svc.Listener.Type),
				emptyDash(svc.Handler.Type),
				emptyDash(svc.Handler.Chain),
				receive,
				send,
				strings.Join(targets, ","),
			))
		}
	}
	for _, chain := range cfg.Chains {
		for _, hop := range chain.Hops {
			hopSend := hasProxyProtocolMetadata(hop.Metadata)
			nodeSend := false
			targets := make([]string, 0, len(hop.Nodes))
			for _, node := range hop.Nodes {
				if hasProxyProtocolMetadata(node.Metadata) {
					nodeSend = true
				}
				targets = append(targets, fmt.Sprintf("%s@%s", emptyDash(node.Name), emptyDash(node.Addr)))
			}
			if !hopSend && !nodeSend {
				continue
			}
			lines = append(lines, fmt.Sprintf(
				"chain=%s hop=%s sendProxy=%v hopProxy=%v nodeProxy=%v nodes=%s",
				emptyDash(chain.Name),
				emptyDash(hop.Name),
				hopSend || nodeSend,
				hopSend,
				nodeSend,
				strings.Join(targets, ","),
			))
		}
	}
	sort.Strings(lines)
	signature := strings.Join(lines, "\n")
	runtimeProxyLogMu.Lock()
	if runtimeProxyLogSignatures[label] == signature {
		runtimeProxyLogMu.Unlock()
		return
	}
	runtimeProxyLogSignatures[label] = signature
	runtimeProxyLogMu.Unlock()
	if len(lines) == 0 {
		logVerbosef("proxy-debug %s no proxyProtocol entries services=%d chains=%d path=%s", label, len(cfg.Services), len(cfg.Chains), path)
		return
	}
	logVerbosef("proxy-debug %s proxyProtocol summary entries=%d path=%s", label, len(lines), path)
	for _, line := range lines {
		logVerbosef("proxy-debug %s %s", label, line)
	}
}

func hasProxyProtocolMetadata(metadata map[string]any) bool {
	if len(metadata) == 0 {
		return false
	}
	value, ok := metadata["proxyProtocol"]
	if !ok {
		return false
	}
	switch v := value.(type) {
	case bool:
		return v
	case float64:
		return v != 0
	case string:
		text := strings.ToLower(strings.TrimSpace(v))
		return text != "" && text != "0" && text != "false"
	default:
		return value != nil
	}
}

func emptyDash(value string) string {
	value = strings.TrimSpace(value)
	if value == "" {
		return "-"
	}
	return value
}

func actionCommandSignature(a action) string {
	h := fnv.New64a()
	write := func(value string) {
		_, _ = h.Write([]byte(value))
		_, _ = h.Write([]byte{0})
	}
	write(a.Op)
	write(a.StatusType)
	write(a.ForwardType)
	write(strings.TrimSpace(a.RuntimeBackendForwardType))
	write(strconv.Itoa(a.RuleID))
	write(strconv.Itoa(a.TunnelID))
	write(strconv.Itoa(a.SourcePort))
	write(strings.TrimSpace(a.TargetIP))
	write(strconv.Itoa(a.TargetPort))
	write(normalizeRuntimeProtocol(a.Protocol))
	write(a.ServiceName)
	write(a.ServiceNameExtra)
	write(a.Unit)
	write(a.UnitExtra)
	if len(a.PortAccessLimits) > 0 {
		if raw, err := json.Marshal(a.PortAccessLimits); err == nil {
			write(string(raw))
		}
	}
	if len(a.IPAccessLimits) > 0 {
		if raw, err := json.Marshal(a.IPAccessLimits); err == nil {
			write("ip-access-limits:" + string(raw))
		}
	}
	if len(a.ConnectionLimits) > 0 {
		if raw, err := json.Marshal(a.ConnectionLimits); err == nil {
			write("connection-limits:" + string(raw))
		}
	}
	if a.ForceRuntimeSync {
		write("force-runtime-sync")
	}
	for _, cmd := range a.PreCommands {
		write(cmd)
	}
	for _, cmd := range a.Commands {
		write(cmd)
	}
	for _, cmd := range a.RemovalCommands {
		write(cmd)
	}
	write(strings.TrimSpace(a.RemovalToken))
	for _, config := range a.ManagedConfigs {
		if raw, err := json.Marshal(config); err == nil {
			write(string(raw))
		}
	}
	for _, cmd := range a.RollbackCommands {
		write(cmd)
	}
	for _, cmd := range a.PostCommands {
		write(cmd)
	}
	if a.Fxp != nil {
		if raw, err := json.Marshal(a.Fxp); err == nil {
			write(string(raw))
		}
	}
	if a.WireGuard != nil {
		if raw, err := json.Marshal(a.WireGuard); err == nil {
			write(string(raw))
		}
	}
	if a.Failover != nil {
		if raw, err := json.Marshal(a.Failover); err == nil {
			write(string(raw))
		}
	}
	return strconv.FormatUint(h.Sum64(), 16)
}

func logActionPortHandoff(a action) {
	if a.SourcePort <= 0 {
		return
	}
	port := strconv.Itoa(a.SourcePort)
	localRuleID := readRuleIDByPort(port)
	localForwardType := readForwardTypeByPort(port)
	if localRuleID <= 0 && localForwardType == "" {
		return
	}
	if a.Op == "apply" && (localRuleID != a.RuleID || (localForwardType != "" && localForwardType != a.ForwardType)) {
		logf(
			"runtime handoff port=%d oldRule=%d oldForwardType=%s newRule=%d newForwardType=%s tunnel=%d hasFXP=%v commands=%d",
			a.SourcePort,
			localRuleID,
			localForwardType,
			a.RuleID,
			a.ForwardType,
			a.TunnelID,
			a.Fxp != nil,
			len(a.Commands),
		)
	}
	if a.Op == "remove" {
		logf(
			"runtime remove port=%d localRule=%d localForwardType=%s rule=%d forwardType=%s tunnel=%d hasFXP=%v commands=%d",
			a.SourcePort,
			localRuleID,
			localForwardType,
			a.RuleID,
			a.ForwardType,
			a.TunnelID,
			a.Fxp != nil,
			len(a.Commands),
		)
	}
}

type staleRuntimeCleanupResult struct {
	preserveRunningFXP bool
	ok                 bool
}

func sharedRuntimeOwnerTransition(a action, previousRuntime *localActionRuntimeSnapshot) (string, string, bool) {
	if previousRuntime == nil || !previousRuntime.valid {
		return "", "", false
	}
	previousOwner := sharedRuntimeOwnerForForwardType(previousRuntime.forwardType)
	desiredOwner := sharedRuntimeOwnerForAction(a)
	return previousOwner, desiredOwner, previousOwner != "" && previousOwner != desiredOwner
}

func previousSharedRuntimeServiceNames(previousRuntime *localActionRuntimeSnapshot, listenPort int, protocol string) []string {
	if previousRuntime == nil {
		return nil
	}
	previousForwardType := strings.TrimSpace(previousRuntime.forwardType)
	switch sharedRuntimeOwnerForForwardType(previousForwardType) {
	case "nginx-runtime-sync":
		return []string{nginxServiceName}
	case "gost-runtime-sync":
		seen := map[string]bool{}
		services := make([]string, 0, 2)
		appendService := func(name string) {
			name = sanitizeServiceName(name)
			if name == "" || seen[name] {
				return
			}
			seen[name] = true
			services = append(services, name)
		}
		for _, path := range managedGostConfigPathsForListenPortProtocol(listenPort, protocol) {
			if path == nginxConfigPath {
				continue
			}
			appendService(managedGostServiceNameForConfig(path))
		}
		if len(services) > 0 {
			return services
		}

		candidates := []string{runtimeConfigPath, legacyRuntimeConfigPath, legacyGostConfigPath}
		fallback := runtimeServiceName
		if desiredGostRuntimeScope(previousForwardType) == desiredGostTunnelRuntimeScope {
			candidates = []string{tunnelRuntimeConfigPath, legacyTunnelRuntimeConfigPath, legacyTunnelConfigPath}
			fallback = tunnelRuntimeServiceName
		}
		for _, path := range candidates {
			if managedRuntimeConfigUsesPort(path, listenPort) {
				appendService(managedGostServiceNameForConfig(path))
			}
		}
		if len(services) == 0 {
			appendService(fallback)
		}
		return services
	default:
		return nil
	}
}

func stopPreviousSharedRuntimeForHandoff(a action, previousRuntime *localActionRuntimeSnapshot, actionMessage *actionMessage) bool {
	previousOwner, desiredOwner, changed := sharedRuntimeOwnerTransition(a, previousRuntime)
	if !changed {
		return true
	}
	if previousRuntime.handoffState == nil {
		previousRuntime.handoffState = &actionHandoffState{}
	}
	protocol := a.Protocol
	if previousRuntime.hasProtocol {
		protocol = previousRuntime.protocol
	}
	services := previousSharedRuntimeServiceNames(previousRuntime, a.SourcePort, protocol)
	for _, service := range services {
		if !previousRuntime.handoffState.registerStoppedSharedService(service) {
			continue
		}
		logf("shared runtime handoff stopping old service=%s owner=%s desiredOwner=%s port=%d protocol=%s", service, previousOwner, desiredOwner, a.SourcePort, normalizeRuntimeProtocol(protocol))
		if !stopManagedServiceProcessForHandoff(service) {
			actionMessage.set("shared runtime handoff failed stopping %s for port=%d", service, a.SourcePort)
			return false
		}
	}
	invalidateLocalRuntimeReadinessCache()
	oldAction := a
	oldAction.ForwardType = previousRuntime.forwardType
	oldAction.Protocol = protocol
	if !waitForActionListenPortFree(oldAction, 3*time.Second) {
		actionMessage.set("shared runtime handoff port still busy after stopping owner=%s port=%d protocol=%s", previousOwner, a.SourcePort, normalizeRuntimeProtocol(protocol))
		logf("shared runtime handoff port still busy owner=%s desiredOwner=%s port=%d protocol=%s listeners=%s", previousOwner, desiredOwner, a.SourcePort, normalizeRuntimeProtocol(protocol), listenPortOwnerSummary(a.SourcePort))
		return false
	}
	return true
}

func cleanupStaleRuntimeBeforeApply(cfg Config, a action, actionMessage *actionMessage, previousRuntime *localActionRuntimeSnapshot) staleRuntimeCleanupResult {
	if a.Op != "apply" || !validActionPort(a.SourcePort) {
		return staleRuntimeCleanupResult{ok: true}
	}
	if runningFXPListenerCanPreserve(a) {
		return staleRuntimeCleanupResult{ok: true}
	}
	if a.Fxp != nil && fxpMatchesRunning(a.Fxp, a.FXPEntryGroup) {
		return staleRuntimeCleanupResult{preserveRunningFXP: true, ok: true}
	}
	if a.HandoffOnly && !stopPreviousSharedRuntimeForHandoff(a, previousRuntime, actionMessage) {
		return staleRuntimeCleanupResult{}
	}
	port := strconv.Itoa(a.SourcePort)
	previousOwner, _, sharedOwnerChanged := sharedRuntimeOwnerTransition(a, previousRuntime)
	preservePreviousSharedNginx := a.HandoffOnly && sharedOwnerChanged && previousOwner == "nginx-runtime-sync"
	sharedNginxRuntimePort := actionPortOwnedBySharedNginx(a) || preservePreviousSharedNginx
	if a.StatusType == "tunnel" && a.TunnelID > 0 {
		localTunnelID := readTunnelIDByPort(port)
		localForwardType := readTunnelForwardTypeByPort(port)
		if shouldUsePreviousTunnelRuntime(a, localTunnelID, localForwardType, previousRuntime) {
			localTunnelID = previousRuntime.tunnelID
			localForwardType = previousRuntime.forwardType
			logf("tunnel runtime cleanup uses queued owner snapshot port=%d oldTunnel=%d oldForwardType=%s", a.SourcePort, localTunnelID, localForwardType)
		}
		if localTunnelID <= 0 && localForwardType == "" {
			if fxpMatchesRunning(a.Fxp, a.FXPEntryGroup) {
				writeState(a)
				return staleRuntimeCleanupResult{preserveRunningFXP: true, ok: true}
			}
			if actionUsesManagedListener(a) && unknownManagedListenerCleanupNeeded(a.SourcePort, gostRuntimeListenProtocol(a.ForwardType, a.Protocol)) {
				if !cleanupUnknownManagedListener(cfg, port, a.SourcePort, a.ForwardType, gostRuntimeListenProtocol(a.ForwardType, a.Protocol), actionMessage) {
					return staleRuntimeCleanupResult{}
				}
				if !sharedNginxRuntimePort {
					waitForActionListenPortFree(a, 2*time.Second)
				}
			}
			cleanupGostRuntimeIfPortBusy(a.SourcePort, gostRuntimeListenProtocol(a.ForwardType, a.Protocol))
			if !sharedNginxRuntimePort {
				waitForActionListenPortFree(a, 2*time.Second)
			}
			return staleRuntimeCleanupResult{ok: true}
		}
		if localTunnelID == a.TunnelID && (localForwardType == "" || localForwardType == a.ForwardType) {
			if fxpMatchesRunning(a.Fxp, a.FXPEntryGroup) {
				writeState(a)
				return staleRuntimeCleanupResult{preserveRunningFXP: true, ok: true}
			}
			if desiredActionLocalRuntimeReady(a) {
				return staleRuntimeCleanupResult{ok: true}
			}
			if actionUsesManagedListener(a) && unknownManagedListenerCleanupNeeded(a.SourcePort, gostRuntimeListenProtocol(a.ForwardType, a.Protocol)) {
				if !cleanupUnknownManagedListener(cfg, port, a.SourcePort, a.ForwardType, gostRuntimeListenProtocol(a.ForwardType, a.Protocol), actionMessage) {
					return staleRuntimeCleanupResult{}
				}
				if !sharedNginxRuntimePort {
					waitForActionListenPortFree(a, 2*time.Second)
				}
			}
			return staleRuntimeCleanupResult{ok: true}
		}
		logf(
			"tunnel runtime cleanup before apply port=%d oldTunnel=%d oldForwardType=%s newTunnel=%d newForwardType=%s",
			a.SourcePort,
			localTunnelID,
			localForwardType,
			a.TunnelID,
			a.ForwardType,
		)
		if localForwardType == "forwardx-tunnel" && localTunnelID > 0 {
			handoffProtocol := a.Protocol
			var handoffState *actionHandoffState
			if previousRuntime != nil {
				handoffState = previousRuntime.handoffState
				if previousRuntime.hasProtocol {
					handoffProtocol = previousRuntime.protocol
				}
			}
			if !stopStaleForwardXTunnelRuntimeWithRollback(
				cfg,
				localForwardType,
				localTunnelID,
				a.SourcePort,
				handoffProtocol,
				actionMessage,
				handoffState,
			) {
				actionMessage.set("fxp tunnel handoff failed tunnel=%d port=%d protocol=%s", localTunnelID, a.SourcePort, normalizeRuntimeProtocol(handoffProtocol))
				return staleRuntimeCleanupResult{}
			}
		}
		if a.Fxp != nil {
			if !stopFXPByListenEndpoint(a.SourcePort, a.Protocol) {
				actionMessage.set("fxp listen handoff failed port=%d protocol=%s", a.SourcePort, normalizeRuntimeProtocol(a.Protocol))
				return staleRuntimeCleanupResult{}
			}
		}
		for _, cmd := range managedPortCleanupCmdsForApply(port, sharedNginxRuntimePort) {
			_ = runShell(cmd)
		}
		if !sharedNginxRuntimePort {
			waitForActionListenPortFree(a, 2*time.Second)
		}
		removeTunnelStateByPort(port)
		return staleRuntimeCleanupResult{ok: true}
	}
	if a.RuleID <= 0 {
		return staleRuntimeCleanupResult{ok: true}
	}
	localRuleID := readRuleIDByPort(port)
	localForwardType := readForwardTypeByPort(port)
	localRuleTunnelID := readRuleTunnelIDByPort(port)
	_, _, localProtocol, hasLocalProtocol := readTargetInfo(port)
	if shouldUsePreviousRuleRuntime(a, localRuleID, localForwardType, localRuleTunnelID, localProtocol, hasLocalProtocol, previousRuntime) {
		localRuleID = previousRuntime.ruleID
		localForwardType = previousRuntime.forwardType
		localRuleTunnelID = previousRuntime.tunnelID
		localProtocol = previousRuntime.protocol
		hasLocalProtocol = previousRuntime.hasProtocol
		logf("rule runtime cleanup uses queued owner snapshot port=%d oldRule=%d oldTunnel=%d oldForwardType=%s", a.SourcePort, localRuleID, localRuleTunnelID, localForwardType)
	}
	if localRuleID <= 0 && localForwardType == "" {
		if fxpMatchesRunning(a.Fxp, a.FXPEntryGroup) {
			writeState(a)
			if a.Fxp != nil && isSharedFXPEntry(*a.Fxp) {
				// The first action can start every listener in the shared group.
				// Each sibling action must still install its own counters and marker files.
				return staleRuntimeCleanupResult{ok: true}
			}
			return staleRuntimeCleanupResult{preserveRunningFXP: true, ok: true}
		}
		if actionUsesManagedListener(a) && unknownManagedListenerCleanupNeeded(a.SourcePort, gostRuntimeListenProtocol(a.ForwardType, a.Protocol)) {
			if !cleanupUnknownManagedListener(cfg, port, a.SourcePort, a.ForwardType, gostRuntimeListenProtocol(a.ForwardType, a.Protocol), actionMessage) {
				return staleRuntimeCleanupResult{}
			}
			if !sharedNginxRuntimePort {
				waitForActionListenPortFree(a, 2*time.Second)
			}
		}
		cleanupGostRuntimeIfPortBusy(a.SourcePort, gostRuntimeListenProtocol(a.ForwardType, a.Protocol))
		if !sharedNginxRuntimePort {
			waitForActionListenPortFree(a, 2*time.Second)
		}
		return staleRuntimeCleanupResult{ok: true}
	}
	if localRuleID == a.RuleID && (localRuleTunnelID <= 0 || localRuleTunnelID == a.TunnelID) && (localForwardType == "" || localForwardType == a.ForwardType) {
		if fxpMatchesRunning(a.Fxp, a.FXPEntryGroup) {
			writeState(a)
			if a.Fxp != nil && isSharedFXPEntry(*a.Fxp) {
				return staleRuntimeCleanupResult{ok: true}
			}
			return staleRuntimeCleanupResult{preserveRunningFXP: true, ok: true}
		}
		if desiredActionLocalRuntimeReady(a) {
			return staleRuntimeCleanupResult{ok: true}
		}
		if hasLocalProtocol && normalizeRuntimeProtocol(localProtocol) != normalizeRuntimeProtocol(a.Protocol) {
			if cleanupManagedRuleProtocol(localForwardType, a.SourcePort, localProtocol) {
				waitForActionListenPortFree(a, 2*time.Second)
			}
		}
		if actionUsesManagedListener(a) && unknownManagedListenerCleanupNeeded(a.SourcePort, gostRuntimeListenProtocol(a.ForwardType, a.Protocol)) {
			if !cleanupUnknownManagedListener(cfg, port, a.SourcePort, a.ForwardType, gostRuntimeListenProtocol(a.ForwardType, a.Protocol), actionMessage) {
				return staleRuntimeCleanupResult{}
			}
			if !sharedNginxRuntimePort {
				waitForActionListenPortFree(a, 2*time.Second)
			}
		}
		return staleRuntimeCleanupResult{ok: true}
	}
	if localRuleID > 0 && localRuleID != a.RuleID && hasLocalProtocol && !runtimeProtocolsOverlap(localProtocol, a.Protocol) {
		// The legacy marker stores only one rule per numeric port. A valid UDP
		// marker can therefore hide a leaked TCP Realm/Socat service (and vice
		// versa). Clean only the lane needed by this apply; keep the disjoint rule.
		if unknownManagedListenerCleanupNeeded(a.SourcePort, gostRuntimeListenProtocol(a.ForwardType, a.Protocol)) {
			if !cleanupUnknownManagedListener(cfg, port, a.SourcePort, a.ForwardType, gostRuntimeListenProtocol(a.ForwardType, a.Protocol), actionMessage) {
				return staleRuntimeCleanupResult{}
			}
		}
		cleanupGostRuntimeIfPortBusy(a.SourcePort, gostRuntimeListenProtocol(a.ForwardType, a.Protocol))
		if !sharedNginxRuntimePort {
			waitForActionListenPortFree(a, 2*time.Second)
		}
		return staleRuntimeCleanupResult{ok: true}
	}
	logf(
		"runtime cleanup before apply port=%d oldRule=%d oldForwardType=%s newRule=%d newForwardType=%s",
		a.SourcePort,
		localRuleID,
		localForwardType,
		a.RuleID,
		a.ForwardType,
	)
	cleanupProtocol := "both"
	if hasLocalProtocol {
		cleanupProtocol = localProtocol
	}
	var handoffState *actionHandoffState
	if previousRuntime != nil {
		handoffState = previousRuntime.handoffState
	}
	if !stopStaleForwardXRuleRuntimeWithRollback(cfg, localForwardType, localRuleID, localRuleTunnelID, a.SourcePort, cleanupProtocol, actionMessage, handoffState) {
		return staleRuntimeCleanupResult{}
	}
	if a.Fxp != nil {
		if !stopFXPByListenEndpoint(a.SourcePort, a.Protocol) {
			actionMessage.set("fxp listen handoff failed port=%d protocol=%s", a.SourcePort, normalizeRuntimeProtocol(a.Protocol))
			return staleRuntimeCleanupResult{}
		}
	}
	if localRuleID > 0 {
		stopFailoverProxyRuntime(localRuleID, a.SourcePort)
	}
	if localForwardType == "nftables" && localRuleID > 0 {
		_ = runShell(nftRuleCleanupCmd(localRuleID))
	}
	for _, cmd := range managedPortCleanupCmdsForApply(port, sharedNginxRuntimePort) {
		_ = runShell(cmd)
	}
	if !sharedNginxRuntimePort {
		waitForActionListenPortFree(a, 2*time.Second)
	}
	return staleRuntimeCleanupResult{ok: true}
}

func shouldUsePreviousTunnelRuntime(a action, localTunnelID int, localForwardType string, previous *localActionRuntimeSnapshot, targetReadyOverride ...bool) bool {
	if previous == nil || !previous.valid || !previous.tunnel {
		return false
	}
	currentMatches := !tunnelActionNeedsPreRuntimeHandoff(a, localTunnelID, localForwardType)
	previousDiffers := tunnelActionNeedsPreRuntimeHandoff(a, previous.tunnelID, previous.forwardType)
	targetReady := false
	if len(targetReadyOverride) > 0 {
		targetReady = targetReadyOverride[0]
	} else {
		targetReady = desiredActionLocalRuntimeReady(a)
	}
	return currentMatches && previousDiffers && !targetReady
}

func shouldUsePreviousRuleRuntime(a action, localRuleID int, localForwardType string, localTunnelID int, localProtocol string, hasLocalProtocol bool, previous *localActionRuntimeSnapshot, targetReadyOverride ...bool) bool {
	if previous == nil || !previous.valid || previous.tunnel {
		return false
	}
	currentMatches := !ruleActionNeedsPreRuntimeHandoff(a, localRuleID, localForwardType, localTunnelID, localProtocol, hasLocalProtocol)
	previousDiffers := ruleActionNeedsPreRuntimeHandoff(a, previous.ruleID, previous.forwardType, previous.tunnelID, previous.protocol, previous.hasProtocol)
	targetReady := false
	if len(targetReadyOverride) > 0 {
		targetReady = targetReadyOverride[0]
	} else {
		targetReady = desiredActionLocalRuntimeReady(a)
	}
	return currentMatches && previousDiffers && !targetReady
}

func stopStaleForwardXRuleRuntime(cfg Config, localForwardType string, localRuleID int, localTunnelID int, listenPort int, protocol string, actionMessage *actionMessage) bool {
	return stopStaleForwardXRuleRuntimeWithRollback(cfg, localForwardType, localRuleID, localTunnelID, listenPort, protocol, actionMessage, nil)
}

func stopStaleForwardXTunnelRuntimeWithRollback(cfg Config, localForwardType string, localTunnelID int, listenPort int, protocol string, actionMessage *actionMessage, handoffState *actionHandoffState) bool {
	if strings.TrimSpace(localForwardType) != "forwardx-tunnel" || localTunnelID <= 0 || !validActionPort(listenPort) {
		return true
	}
	return handoffFXPBySelectorWithRollback(cfg, fxpRuntimeSelector{
		tunnelID:   localTunnelID,
		listenPort: listenPort,
		protocol:   protocol,
	}, actionMessage, handoffState)
}

func stopStaleForwardXRuleRuntimeWithRollback(cfg Config, localForwardType string, localRuleID int, localTunnelID int, listenPort int, protocol string, actionMessage *actionMessage, handoffState *actionHandoffState) bool {
	if strings.TrimSpace(localForwardType) != "forwardx" || localRuleID <= 0 || listenPort <= 0 {
		return true
	}

	// V1 and V2 entry rules can share one entry-group process. Its runtime ID
	// no longer contains the individual rule ID, so retire the actual listener
	// owner before applying a non-FXP replacement. Keep the persisted snapshot
	// until the replacement succeeds so a failed handoff remains recoverable.
	return handoffFXPBySelectorWithRollback(cfg, fxpRuntimeSelector{
		role:       "entry",
		tunnelID:   localTunnelID,
		ruleID:     localRuleID,
		listenPort: listenPort,
		protocol:   protocol,
	}, actionMessage, handoffState)
}

func actionUsesSharedNginxRuntime(a action) bool {
	switch strings.TrimSpace(a.ForwardType) {
	case "nginx", "nginx-tunnel", "nginx-tunnel-exit":
		return true
	default:
		return false
	}
}

func actionPortOwnedBySharedNginx(a action) bool {
	return actionUsesSharedNginxRuntime(a) && validActionPort(a.SourcePort) && nginxRuntimeConfigUsesPort(nginxConfigPath, a.SourcePort)
}

func managedPortCleanupCmdsForApply(port string, keepSharedNginx bool) []string {
	if keepSharedNginx {
		return managedPortCleanupCmdsWithNginx(port, false)
	}
	return managedPortCleanupCmds(port)
}

func actionUsesManagedListener(a action) bool {
	if a.Fxp != nil {
		return true
	}
	switch a.ForwardType {
	case "realm", "socat", "gost", "nginx", "forwardx", "forwardx-tunnel", "gost-tunnel", "nginx-tunnel":
		return true
	default:
		return false
	}
}

func cleanupUnknownManagedListener(cfg Config, port string, listenPort int, forwardType string, protocol string, actionMessage *actionMessage) bool {
	logf("runtime cleanup unknown local state port=%s protocol=%s newForwardType=%s", port, normalizeRuntimeProtocol(protocol), forwardType)
	if !handoffFXPBySelector(cfg, fxpRuntimeSelector{listenPort: listenPort, protocol: protocol}, actionMessage) {
		return false
	}
	for _, name := range managedListenerServiceNamesForProtocol(listenPort, protocol) {
		cleanupManagedService(name)
		if strings.HasPrefix(name, "forwardx-realm-") {
			_ = runShell("rm -f /etc/forwardx/realm/" + name + ".toml /etc/forwardx/realm/" + name + ".toml.sha256 2>/dev/null || true")
		}
	}
	for _, cmd := range managedListenerCleanupCmdsForProtocol(port, protocol) {
		_ = runShell(cmd)
	}
	return true
}

func managedListenerServiceNamesForProtocol(port int, protocol string) []string {
	if !validActionPort(port) {
		return nil
	}
	portText := strconv.Itoa(port)
	seen := map[string]bool{}
	names := []string{}
	appendName := func(name string) {
		if name == "" || seen[name] {
			return
		}
		seen[name] = true
		names = append(names, name)
	}
	for _, proto := range runtimeProtocols(protocol) {
		if proto == "udp" {
			appendName("forwardx-socat-udp-" + portText)
			appendName("forwardx-realm-udp-" + portText)
			appendName("forwardx-realm-both-" + portText)
			continue
		}
		appendName("forwardx-socat-" + portText)
		appendName("forwardx-socat-tcp-" + portText)
		appendName("forwardx-realm-" + portText)
		appendName("forwardx-realm-tcp-" + portText)
		appendName("forwardx-realm-both-" + portText)
	}
	return names
}

func cleanupGostRuntimeIfPortBusy(port int, protocol string) {
	if !validActionPort(port) {
		return
	}
	for _, proto := range runtimeProtocols(protocol) {
		cleanupGostRuntimeProtocolIfPortBusy(port, proto)
	}
}

func cleanupGostRuntimeProtocolIfPortBusy(port int, protocol string) {
	protocol = normalizeRuntimeProtocol(protocol)
	if !listenPortBusy(protocol, port) {
		return
	}
	handled := false
	for _, configPath := range managedGostConfigPathsForListenPortProtocol(port, protocol) {
		svcName := managedGostServiceNameForConfig(configPath)
		if svcName == "" {
			continue
		}
		if managedRuntimeConfigUsesPortProtocol(configPath, port, protocol) {
			// Only preserve the shared runtime when the process that actually owns
			// this protocol lane uses the matching managed config. Merely seeing the
			// port in a new config is insufficient; a leaked Realm process may own it.
			logf("runtime cleanup keeps shared %s for busy port=%d protocol=%s config=%s", svcName, port, protocol, configPath)
			handled = true
			continue
		}
		serviceCount, ok := managedRuntimeConfigServiceCount(configPath)
		if !ok || serviceCount > 0 {
			logf("runtime cleanup restarting %s for stale gost listener port=%d protocol=%s config=%s", svcName, port, protocol, configPath)
			restartManagedService(svcName)
		} else {
			logf("runtime cleanup stopping %s for stale gost listener port=%d protocol=%s config=%s", svcName, port, protocol, configPath)
			cleanupManagedService(svcName)
		}
		handled = true
	}
	if !handled {
		logf("runtime cleanup found busy port=%d protocol=%s but owner is not a managed shared runtime: %s", port, protocol, listenPortOwnerSummary(port))
	}
}

func sharedManagedRuntimeOwnsPort(configPath string, port int) bool {
	return validActionPort(port) && managedRuntimeConfigUsesPort(configPath, port)
}

func sharedManagedRuntimeOwnsPortProtocol(configPath string, port int, protocol string) bool {
	return validActionPort(port) && managedRuntimeConfigUsesPortProtocol(configPath, port, protocol)
}

func managedRuntimeConfigUsesPort(path string, port int) bool {
	if strings.HasSuffix(path, ".json") {
		return gostRuntimeConfigUsesPort(path, port)
	}
	return nginxRuntimeConfigUsesPort(path, port)
}

func managedRuntimeConfigUsesPortProtocol(path string, port int, protocol string) bool {
	var listens []runtimeListenConfig
	var ok bool
	if strings.HasSuffix(path, ".json") {
		listens, ok = readGostRuntimeServiceListens(path)
	} else {
		listens, ok = nginxRuntimeListenConfigs(path)
	}
	if !ok {
		return false
	}
	protocol = normalizeRuntimeProtocol(protocol)
	for _, listen := range listens {
		if addrUsesPort(listen.Addr, port) && normalizeRuntimeProtocol(listen.Protocol) == protocol {
			return true
		}
	}
	return false
}

func managedRuntimeConfigServiceCount(path string) (int, bool) {
	if strings.HasSuffix(path, ".json") {
		return gostRuntimeConfigServiceCount(path)
	}
	return nginxRuntimeConfigServiceCount(path)
}

func gostRuntimeConfigUsesPort(path string, port int) bool {
	addrs, ok := readGostRuntimeServiceAddrs(path)
	if !ok {
		return false
	}
	for _, addr := range addrs {
		if addrUsesPort(addr, port) {
			return true
		}
	}
	return false
}

func gostRuntimeConfigServiceCount(path string) (int, bool) {
	addrs, ok := readGostRuntimeServiceAddrs(path)
	return len(addrs), ok
}

type runtimeListenConfig struct {
	Addr     string
	Protocol string
}

func readGostRuntimeServiceListens(path string) ([]runtimeListenConfig, bool) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, false
	}
	var cfg struct {
		Services []struct {
			Addr     string `json:"addr"`
			Listener struct {
				Type string `json:"type"`
			} `json:"listener"`
		} `json:"services"`
	}
	if err := json.Unmarshal(b, &cfg); err != nil {
		return nil, false
	}
	listens := make([]runtimeListenConfig, 0, len(cfg.Services))
	for _, svc := range cfg.Services {
		protocol := strings.TrimSpace(svc.Listener.Type)
		if protocol == "" {
			protocol = protocolFromListenAddr(svc.Addr)
		}
		listens = append(listens, runtimeListenConfig{Addr: svc.Addr, Protocol: protocol})
	}
	return listens, true
}

func readGostRuntimeServiceAddrs(path string) ([]string, bool) {
	listens, ok := readGostRuntimeServiceListens(path)
	if !ok {
		return nil, false
	}
	addrs := make([]string, 0, len(listens))
	for _, listen := range listens {
		addrs = append(addrs, listen.Addr)
	}
	return addrs, true
}

func protocolFromListenAddr(addr string) string {
	value := strings.ToLower(strings.TrimSpace(addr))
	switch {
	case strings.HasPrefix(value, "udp://"):
		return "udp"
	case strings.HasPrefix(value, "tcp://"):
		return "tcp"
	default:
		return "tcp"
	}
}

var listenerPIDPattern = regexp.MustCompile("pid=([0-9]+)")
var nginxListenPattern = regexp.MustCompile(`(?m)\blisten\s+([^;]+);`)

func nginxRuntimeListenConfigs(path string) ([]runtimeListenConfig, bool) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, false
	}
	matches := nginxListenPattern.FindAllStringSubmatch(string(b), -1)
	listens := make([]runtimeListenConfig, 0, len(matches))
	for _, match := range matches {
		if len(match) < 2 {
			continue
		}
		fields := strings.Fields(match[1])
		if len(fields) == 0 {
			continue
		}
		protocol := "tcp"
		for _, field := range fields[1:] {
			if strings.EqualFold(strings.TrimSpace(field), "udp") {
				protocol = "udp"
				break
			}
		}
		listens = append(listens, runtimeListenConfig{Addr: fields[0], Protocol: protocol})
	}
	return listens, true
}

func nginxRuntimeListenAddrs(path string) ([]string, bool) {
	listens, ok := nginxRuntimeListenConfigs(path)
	if !ok {
		return nil, false
	}
	addrs := make([]string, 0, len(listens))
	for _, listen := range listens {
		addrs = append(addrs, listen.Addr)
	}
	return addrs, true
}

func nginxRuntimeConfigUsesPort(path string, port int) bool {
	addrs, ok := nginxRuntimeListenAddrs(path)
	if !ok {
		return false
	}
	for _, addr := range addrs {
		if addrUsesPort(addr, port) {
			return true
		}
	}
	return false
}

func nginxRuntimeConfigServiceCount(path string) (int, bool) {
	addrs, ok := nginxRuntimeListenAddrs(path)
	return len(addrs), ok
}

func addrUsesPort(addr string, port int) bool {
	text := strings.TrimSpace(addr)
	if text == "" || port <= 0 {
		return false
	}
	if text == ":"+strconv.Itoa(port) {
		return true
	}
	_, rawPort, err := net.SplitHostPort(text)
	if err != nil {
		return strings.HasSuffix(text, ":"+strconv.Itoa(port))
	}
	value, err := strconv.Atoi(rawPort)
	return err == nil && value == port
}

func managedGostConfigPathsForListenPort(port int) []string {
	paths := map[string]bool{}
	for _, protocol := range []string{"tcp", "udp"} {
		for _, path := range managedGostConfigPathsForListenPortProtocol(port, protocol) {
			paths[path] = true
		}
	}
	result := make([]string, 0, len(paths))
	for path := range paths {
		result = append(result, path)
	}
	sort.Strings(result)
	return result
}

func managedGostConfigPathsForListenPortProtocol(port int, protocol string) []string {
	paths := map[string]bool{}
	for _, pid := range listenPortOwnerPIDsForProtocol(port, protocol) {
		cmdline, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/cmdline")
		if err != nil {
			continue
		}
		cmd := strings.ReplaceAll(string(cmdline), "\x00", " ")
		for _, item := range managedRuntimeConfigs() {
			if strings.Contains(cmd, item.path) {
				paths[item.path] = true
			}
		}
	}
	result := make([]string, 0, len(paths))
	for path := range paths {
		result = append(result, path)
	}
	sort.Strings(result)
	return result
}

func managedGostServiceNameForConfig(path string) string {
	for _, item := range managedRuntimeConfigs() {
		if path == item.path {
			return item.service
		}
	}
	return ""
}

func managedRuntimeConfigs() []struct {
	path    string
	service string
} {
	return []struct {
		path    string
		service string
	}{
		{runtimeConfigPath, runtimeServiceName},
		{tunnelRuntimeConfigPath, tunnelRuntimeServiceName},
		{nginxConfigPath, nginxServiceName},
		{legacyRuntimeConfigPath, runtimeServiceName},
		{legacyTunnelRuntimeConfigPath, tunnelRuntimeServiceName},
		{legacyGostConfigPath, legacyGostServiceName},
		{legacyTunnelConfigPath, legacyTunnelServiceName},
	}
}

func shouldReportActionStatus(a action) bool {
	return a.ReportStatus == nil || *a.ReportStatus
}

func listenPortOwnerPIDs(port int) []int {
	seen := map[int]bool{}
	for _, protocol := range []string{"tcp", "udp"} {
		for _, pid := range listenPortOwnerPIDsForProtocol(port, protocol) {
			seen[pid] = true
		}
	}
	pids := make([]int, 0, len(seen))
	for pid := range seen {
		pids = append(pids, pid)
	}
	sort.Ints(pids)
	return pids
}

func listenPortOwnerPIDsForProtocol(port int, protocol string) []int {
	if port <= 0 {
		return nil
	}
	if _, err := exec.LookPath("ss"); err != nil {
		return nil
	}
	portText := strconv.Itoa(port)
	args := []string{"-H", "-ltnp"}
	if normalizeRuntimeProtocol(protocol) == "udp" {
		args = []string{"-H", "-lunp"}
	}
	out, _ := commandCombinedOutputWithTimeout(3*time.Second, "ss", args...)
	text := filterListenPortLines(string(out), portText)
	if strings.TrimSpace(text) == "" {
		return nil
	}
	seen := map[int]bool{}
	var pids []int
	for _, match := range listenerPIDPattern.FindAllStringSubmatch(text, -1) {
		pid, err := strconv.Atoi(match[1])
		if err != nil || pid <= 0 || seen[pid] {
			continue
		}
		seen[pid] = true
		pids = append(pids, pid)
	}
	sort.Ints(pids)
	return pids
}

type runtimeListenSnapshot struct {
	tcpPorts map[int][]string
	udpPorts map[int][]string
	usable   bool
}

func newRuntimeListenSnapshot() *runtimeListenSnapshot {
	snapshot := &runtimeListenSnapshot{
		tcpPorts: map[int][]string{},
		udpPorts: map[int][]string{},
	}
	if _, err := exec.LookPath("ss"); err == nil {
		if out, err := commandCombinedOutputWithTimeout(3*time.Second, "ss", "-H", "-ltnupe"); err == nil {
			snapshot.parseSSListenOutput(string(out))
		}
	}
	if !snapshot.usable {
		snapshot.parseProcNetListenFiles()
	}
	return snapshot
}

// Only claim a family when the kernel reports an unambiguous wildcard
// listener for every enabled protocol. /proc alone does not expose IPV6_V6ONLY.
func (s *runtimeListenSnapshot) family(port int, protocol string) string {
	if s == nil {
		return ""
	}
	result := ""
	for _, proto := range runtimeProtocols(protocol) {
		lines := s.tcpPorts[port]
		if proto == "udp" {
			lines = s.udpPorts[port]
		}
		current := ""
		for _, line := range lines {
			fields := strings.Fields(line)
			if len(fields) < 5 {
				continue
			}
			host, _, err := net.SplitHostPort(fields[4])
			if err != nil {
				continue
			}
			family := ""
			switch host {
			case "0.0.0.0":
				family = "ipv4"
			case "*", "::":
				if strings.Contains(line, "v6only:0") {
					family = "dual"
				} else if strings.Contains(line, "v6only:1") {
					family = "ipv6"
				}
			}
			if family == "" {
				continue
			}
			if current != "" && current != family {
				current = "dual"
			} else {
				current = family
			}
		}
		if current == "" || (result != "" && current != result) {
			return ""
		}
		result = current
	}
	return result
}

func (s *runtimeListenSnapshot) parseSSListenOutput(text string) {
	for _, line := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 5 {
			continue
		}
		proto := strings.ToLower(strings.TrimSpace(fields[0]))
		if strings.HasPrefix(proto, "tcp") {
			proto = "tcp"
		} else if strings.HasPrefix(proto, "udp") {
			proto = "udp"
		} else {
			continue
		}
		port := addrPort(fields[4])
		if port <= 0 {
			continue
		}
		s.add(proto, port, line)
	}
}

func (s *runtimeListenSnapshot) parseProcNetListenFiles() {
	files := []struct {
		path     string
		protocol string
	}{
		{"/proc/net/tcp", "tcp"},
		{"/proc/net/tcp6", "tcp"},
		{"/proc/net/udp", "udp"},
		{"/proc/net/udp6", "udp"},
	}
	for _, file := range files {
		raw, err := os.ReadFile(file.path)
		if err != nil {
			continue
		}
		for idx, line := range strings.Split(string(raw), "\n") {
			if idx == 0 {
				continue
			}
			fields := strings.Fields(strings.TrimSpace(line))
			if len(fields) < 4 {
				continue
			}
			if file.protocol == "tcp" && strings.ToUpper(fields[3]) != "0A" {
				continue
			}
			port := procNetLocalPort(fields[1])
			if port <= 0 {
				continue
			}
			s.add(file.protocol, port, file.path+":"+fields[1])
		}
	}
}

func procNetLocalPort(value string) int {
	idx := strings.LastIndex(value, ":")
	if idx < 0 || idx >= len(value)-1 {
		return 0
	}
	raw := strings.TrimSpace(value[idx+1:])
	port64, err := strconv.ParseInt(raw, 16, 32)
	if err != nil || port64 <= 0 || port64 > 65535 {
		return 0
	}
	return int(port64)
}

func (s *runtimeListenSnapshot) add(protocol string, port int, line string) {
	if s == nil || port <= 0 {
		return
	}
	protocol = normalizeRuntimeProtocol(protocol)
	if protocol == "udp" {
		s.udpPorts[port] = append(s.udpPorts[port], line)
	} else {
		s.tcpPorts[port] = append(s.tcpPorts[port], line)
	}
	s.usable = true
}

func runtimeListenPortReady(snapshot *runtimeListenSnapshot, port int, protocol string, processNeedles []string) bool {
	if port <= 0 {
		return false
	}
	for _, proto := range runtimeProtocols(protocol) {
		if snapshot != nil && snapshot.usable {
			if !snapshot.protocolPortReady(port, proto, processNeedles) {
				return false
			}
			continue
		}
		if !runtimePortOccupiedByProtocol(port, proto) {
			return false
		}
	}
	return true
}

func (s *runtimeListenSnapshot) protocolPortReady(port int, protocol string, processNeedles []string) bool {
	if s == nil || !s.usable || port <= 0 {
		return false
	}
	var lines []string
	if normalizeRuntimeProtocol(protocol) == "udp" {
		lines = s.udpPorts[port]
	} else {
		lines = s.tcpPorts[port]
	}
	if len(lines) == 0 {
		return false
	}
	needles := normalizeRuntimeProcessNeedles(processNeedles)
	if len(needles) == 0 {
		return true
	}
	ownerSeen := false
	for _, line := range lines {
		lower := strings.ToLower(line)
		if strings.Contains(lower, "users:") || strings.Contains(lower, "pid=") {
			ownerSeen = true
			for _, needle := range needles {
				if strings.Contains(lower, needle) {
					return true
				}
			}
		}
	}
	return !ownerSeen
}

func normalizeRuntimeProcessNeedles(values []string) []string {
	seen := map[string]bool{}
	result := []string{}
	for _, value := range values {
		value = strings.ToLower(strings.TrimSpace(value))
		if value == "" || seen[value] {
			continue
		}
		seen[value] = true
		result = append(result, value)
	}
	return result
}

func runtimePortOccupiedByProtocol(port int, protocol string) bool {
	if port <= 0 {
		return false
	}
	addr := ":" + strconv.Itoa(port)
	if normalizeRuntimeProtocol(protocol) == "udp" {
		conn, err := net.ListenPacket("udp", addr)
		if err != nil {
			return true
		}
		_ = conn.Close()
		return false
	}
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return true
	}
	_ = ln.Close()
	return false
}

func fxpMatchesRunning(spec *fxpSpec, desiredGroups ...*fxpSpec) bool {
	if spec == nil {
		return false
	}
	normalized := normalizeFXPSpec(*spec)
	if isSharedFXPEntry(normalized) {
		id := fxpEntryGroupServerIDForSpec(normalized)
		configPath := fxpConfigPath(normalized)
		var desiredGroup *fxpSpec
		if len(desiredGroups) > 0 && desiredGroups[0] != nil {
			candidate := normalizeFXPSpec(*desiredGroups[0])
			if isFXPEntryGroup(candidate) && candidate.TransportVersion == normalized.TransportVersion && candidate.TunnelID == normalized.TunnelID && fxpEntryGroupContains(candidate, normalized) {
				desiredGroup = &candidate
			}
		}
		matchesDesiredGroup := func(group fxpSpec) bool {
			return desiredGroup == nil || fxpServerSignature(group) == fxpServerSignature(*desiredGroup)
		}
		fxpMu.Lock()
		existing := fxpServers[id]
		existingActive := existing != nil && fxpProcessActive(existing)
		matches := existingActive && fxpEntryGroupContains(existing.spec, normalized) && matchesDesiredGroup(existing.spec)
		if existing != nil && !existingActive {
			delete(fxpServers, id)
		}
		fxpMu.Unlock()
		if matches {
			matches = fxpProcessMatchesCurrentRuntime(existing)
		}
		if !matches {
			raw, err := os.ReadFile(configPath)
			if err == nil && !fxpConfigUsesRemovedTrafficPadding(raw) {
				var group fxpSpec
				if json.Unmarshal(raw, &group) == nil {
					group = normalizeFXPSpec(group)
					if fxpEntryGroupContains(group, normalized) && matchesDesiredGroup(group) &&
						fxpRuntimeUsesCurrentExecutable(configPath) && fxpRuntimeUsesCurrentPanelCredentials(configPath) {
						credentialDigest, _ := fxpSpecPanelCredentialDigest(group)
						fxpMu.Lock()
						fxpServers[id] = &fxpProcess{
							signature:             fxpServerSignature(group),
							configPath:            configPath,
							spec:                  group,
							runtimeExecutable:     currentFXPRuntimeExecutableInfo(),
							panelCredentialDigest: credentialDigest,
						}
						fxpMu.Unlock()
						matches = true
					}
				}
			}
		}
		if matches {
			readiness := readLocalRuntimeReadinessCached()
			matches = fxpRuntimeListenersReady(normalized, readiness.listenSnapshot) &&
				wireGuardFXPProxiesReady(normalized)
		}
		return matches
	}
	id := fxpServerID(normalized)
	signature := fxpServerSignature(normalized)
	configPath := fxpConfigPath(normalized)
	fxpMu.Lock()
	existing := fxpServers[id]
	existingActive := existing != nil && fxpProcessActive(existing)
	matches := existingActive && existing.signature == signature
	if existing != nil && !existingActive {
		delete(fxpServers, id)
	}
	fxpMu.Unlock()
	if matches {
		matches = fxpProcessMatchesCurrentRuntime(existing)
	}
	if !matches {
		matches = adoptExistingFXP(normalized, signature, configPath)
	}
	if matches {
		readiness := readLocalRuntimeReadinessCached()
		matches = fxpRuntimeListenersReady(normalized, readiness.listenSnapshot) &&
			wireGuardFXPProxiesReady(normalized)
	}
	if matches {
		logf("fxp %s already running with matching runtime tunnel=%d rule=%d listen=:%d protocol=%s", normalized.Role, normalized.TunnelID, normalized.RuleID, normalized.ListenPort, normalized.Protocol)
	}
	return matches
}

func waitForActionListenPortFree(a action, timeout time.Duration) bool {
	spec := a.Fxp
	if spec == nil && a.SourcePort > 0 {
		spec = &fxpSpec{ListenPort: a.SourcePort, Protocol: a.Protocol}
	}
	return waitForFXPListenPortFree(spec, a.SourcePort, timeout)
}

func runPostCommands(a action, actionMessage *actionMessage) {
	commands := a.PostCommands
	if len(commands) == 0 {
		return
	}
	if !runApplyCommands(a, commands) {
		if actionMessage != nil {
			actionMessage.remember("non-critical post apply commands failed; forwarding service may still be running")
		}
		logf("post apply commands completed with failures total=%d", len(commands))
	}
}

func writeUnitAndRestart(name, unit string, signature string, policyOnly, forceRestart bool) bool {
	name = sanitizeServiceName(name)
	if name == "" {
		logf("write service: empty service name")
		return false
	}
	unit = hardenManagedSystemdUnit(unit)
	execStart := systemdUnitExecStart(unit)
	if execStart == "" {
		logf("write service %s: missing ExecStart", name)
		return false
	}
	if isSystemdHost() {
		path := "/etc/systemd/system/" + name + ".service"
		changed, err := writeFileIfChanged(path, []byte(unit), 0644)
		if err != nil {
			logf("write systemd unit %s: %v", name, err)
			return false
		}
		signatureMatches := !forceRestart && !changed && managedServiceSignatureMatches(name, signature)
		ok := systemdManagedServiceBatcher.submit(name, changed, signatureMatches, policyOnly)
		cacheManagedServiceActivity(name, ok)
		if ok {
			writeManagedServiceSignature(name, signature)
		}
		return ok
	}
	if commandExists("rc-service") && commandExists("rc-update") {
		path := "/etc/init.d/" + name
		changed, err := writeFileIfChanged(path, []byte(openRCServiceScript(name, execStart)), 0755)
		if err != nil {
			logf("write openrc service %s: %v", name, err)
			return false
		}
		if !forceRestart && !changed && managedServiceSignatureMatches(name, signature) && managedServiceActive(name) {
			logVerbosef("service %s unchanged and active; skip restart", name)
			return true
		}
		_ = runManagedServiceCommand("rc-update", "add", name, "default")
		ok := runManagedServiceCommand("rc-service", name, "restart")
		cacheManagedServiceActivity(name, ok)
		if ok {
			writeManagedServiceSignature(name, signature)
		}
		return ok
	}
	if _, err := os.Stat("/etc/init.d"); err == nil {
		path := "/etc/init.d/" + name
		changed, err := writeFileIfChanged(path, []byte(sysVServiceScript(name, execStart)), 0755)
		if err != nil {
			logf("write sysv service %s: %v", name, err)
			return false
		}
		if !forceRestart && !changed && managedServiceSignatureMatches(name, signature) && managedServiceActive(name) {
			logVerbosef("service %s unchanged and active; skip restart", name)
			return true
		}
		if commandExists("update-rc.d") {
			_ = runManagedServiceCommand("update-rc.d", name, "defaults")
		}
		if commandExists("chkconfig") {
			_ = runManagedServiceCommand("chkconfig", name, "on")
		}
		ok := runManagedServiceCommand("/etc/init.d/"+name, "restart")
		cacheManagedServiceActivity(name, ok)
		if ok {
			writeManagedServiceSignature(name, signature)
		}
		return ok
	}
	logf("write service %s: unsupported init system", name)
	return false
}

func writeFileIfChanged(path string, data []byte, perm os.FileMode) (bool, error) {
	if existing, err := os.ReadFile(path); err == nil && bytes.Equal(existing, data) {
		_ = os.Chmod(path, perm)
		return false, nil
	}
	if err := os.WriteFile(path, data, perm); err != nil {
		return false, err
	}
	return true, nil
}

func managedServiceActionSignature(a action, serviceName string, unit string) string {
	h := sha256.New()
	write := func(value string) {
		_, _ = h.Write([]byte(value))
		_, _ = h.Write([]byte{0})
	}
	write(strings.TrimSpace(serviceName))
	write(unit)
	write(a.Op)
	write(a.StatusType)
	write(a.ForwardType)
	write(strconv.Itoa(a.RuleID))
	write(strconv.Itoa(a.TunnelID))
	write(strconv.Itoa(a.SourcePort))
	write(strings.TrimSpace(a.TargetIP))
	write(strconv.Itoa(a.TargetPort))
	write(normalizeRuntimeProtocol(a.Protocol))
	for _, cmd := range a.PreCommands {
		write(cmd)
	}
	for _, cmd := range a.Commands {
		write(cmd)
	}
	for _, cmd := range a.PostCommands {
		write(cmd)
	}
	if a.Failover != nil {
		if raw, err := json.Marshal(a.Failover); err == nil {
			write(string(raw))
		}
	}
	return "sha256:" + hex.EncodeToString(h.Sum(nil))
}

func managedServiceSignaturePath(name string) string {
	return "/var/lib/forwardx-agent/service_" + name + ".signature"
}

func managedServiceSignatureMatches(name string, signature string) bool {
	signature = strings.TrimSpace(signature)
	if signature == "" {
		return false
	}
	raw, err := os.ReadFile(managedServiceSignaturePath(name))
	return err == nil && strings.TrimSpace(string(raw)) == signature
}

func writeManagedServiceSignature(name string, signature string) {
	signature = strings.TrimSpace(signature)
	if signature == "" {
		return
	}
	_ = os.MkdirAll("/var/lib/forwardx-agent", 0755)
	_ = os.WriteFile(managedServiceSignaturePath(name), []byte(signature+"\n"), 0644)
}

func managedServiceActive(name string) bool {
	name = sanitizeServiceName(name)
	if name == "" {
		return false
	}
	if active, ok := cachedManagedServiceActivity(name); ok {
		return active
	}
	active := false
	if isSystemdHost() {
		_, err := commandCombinedOutputWithTimeout(10*time.Second, "systemctl", "is-active", "--quiet", name+".service")
		active = err == nil
	} else if commandExists("rc-service") {
		_, err := commandCombinedOutputWithTimeout(10*time.Second, "rc-service", name, "status")
		active = err == nil
	} else if _, err := os.Stat("/etc/init.d/" + name); err == nil {
		_, err = commandCombinedOutputWithTimeout(10*time.Second, "/etc/init.d/"+name, "status")
		active = err == nil
	}
	cacheManagedServiceActivity(name, active)
	return active
}

func managedServiceNamesForAction(a action) []string {
	port := a.SourcePort
	if port <= 0 {
		return nil
	}
	if a.ServiceName != "" || a.ServiceNameExtra != "" {
		names := []string{}
		if a.ServiceName != "" {
			names = append(names, a.ServiceName)
		}
		if a.ServiceNameExtra != "" {
			names = append(names, a.ServiceNameExtra)
		}
		return names
	}
	switch a.ForwardType {
	case "realm":
		return []string{"forwardx-realm-" + strconv.Itoa(port)}
	case "socat":
		if normalizeRuntimeProtocol(a.Protocol) == "both" {
			return []string{"forwardx-socat-tcp-" + strconv.Itoa(port), "forwardx-socat-udp-" + strconv.Itoa(port)}
		}
		return []string{"forwardx-socat-" + strconv.Itoa(port)}
	default:
		return nil
	}
}

func managedRuleProtocolServiceNames(forwardType string, port int, protocol string) []string {
	groups := localRuleManagedServiceGroups(forwardType, port, protocol)
	seen := map[string]bool{}
	names := make([]string, 0, 4)
	for _, group := range groups {
		for _, name := range group {
			name = sanitizeServiceName(name)
			if name == "" || seen[name] {
				continue
			}
			seen[name] = true
			names = append(names, name)
		}
	}
	return names
}

func cleanupManagedRuleProtocol(forwardType string, port int, protocol string) bool {
	forwardType = strings.TrimSpace(forwardType)
	if forwardType != "realm" && forwardType != "socat" {
		return false
	}
	names := managedRuleProtocolServiceNames(forwardType, port, protocol)
	for _, name := range names {
		cleanupManagedService(name)
		if forwardType == "realm" {
			_ = runShell("rm -f /etc/forwardx/realm/" + name + ".toml /etc/forwardx/realm/" + name + ".toml.sha256 2>/dev/null || true")
		}
	}
	for _, cmd := range managedListenerCleanupCmdsForProtocol(strconv.Itoa(port), protocol) {
		_ = runShell(cmd)
	}
	return len(names) > 0
}

func cleanupLocalManagedRuleServices(a action) {
	if a.RuleID <= 0 || a.SourcePort <= 0 {
		return
	}
	port := strconv.Itoa(a.SourcePort)
	if readRuleIDByPort(port) != a.RuleID {
		return
	}
	forwardType := readForwardTypeByPort(port)
	_, _, protocol, ok := readTargetInfo(port)
	if !ok {
		protocol = a.Protocol
	}
	cleanupManagedRuleProtocol(forwardType, a.SourcePort, protocol)
}

func cleanupManagedService(name string) {
	name = sanitizeServiceName(name)
	if name == "" {
		return
	}
	_ = runShell(managedServiceCleanupShell(name))
	cacheManagedServiceActivity(name, false)
}

var stopManagedServiceProcessForHandoff = stopManagedServiceProcess
var restartManagedServiceProcessForHandoff = restartManagedService

func stopManagedServiceProcess(name string) bool {
	name = sanitizeServiceName(name)
	if name == "" {
		return false
	}
	ok := runShell(managedServiceStopShell(name))
	if ok {
		cacheManagedServiceActivity(name, false)
	}
	return ok
}

func managedServiceStopShell(name string) string {
	name = sanitizeServiceName(name)
	if name == "" {
		return "true"
	}
	q := shellQuote(name)
	return "if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then systemctl stop " + q + ".service 2>/dev/null || true; " +
		"elif command -v rc-service >/dev/null 2>&1; then rc-service " + q + " stop 2>/dev/null || true; " +
		"elif [ -x /etc/init.d/" + name + " ]; then /etc/init.d/" + name + " stop 2>/dev/null || true; fi"
}

func unknownManagedListenerCleanupNeeded(port int, protocol string) bool {
	if !validActionPort(port) {
		return false
	}
	for _, proto := range runtimeProtocols(protocol) {
		if listenPortBusy(proto, port) {
			return true
		}
	}
	for _, name := range managedListenerServiceNamesForProtocol(port, protocol) {
		paths := []string{
			"/etc/systemd/system/" + name + ".service",
			"/etc/init.d/" + name,
			managedServiceSignaturePath(name),
			"/etc/forwardx/realm/" + name + ".toml",
		}
		for _, path := range paths {
			if _, err := os.Stat(path); err == nil {
				return true
			}
		}
	}
	configs, _ := filepath.Glob(fmt.Sprintf("%s/fxp-*-%d.json", fxpRuntimeDir, port))
	if len(configs) > 0 {
		return true
	}
	groupConfigs, _ := filepath.Glob(fxpRuntimeDir + "/fxp-entry-group-*-*.json")
	for _, path := range groupConfigs {
		raw, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		var group fxpSpec
		if json.Unmarshal(raw, &group) != nil {
			continue
		}
		for _, entry := range normalizeFXPSpec(group).Entries {
			if entry.ListenPort == port || entry.UDPListenPort == port {
				return true
			}
		}
	}
	return false
}

func restartManagedService(name string) {
	name = sanitizeServiceName(name)
	if name == "" {
		return
	}
	q := shellQuote(name)
	ok := runShell("if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then systemctl reset-failed " + q + ".service 2>/dev/null || true; systemctl restart " + q + ".service; elif command -v rc-service >/dev/null 2>&1; then rc-service " + q + " restart; elif [ -x /etc/init.d/" + name + " ]; then /etc/init.d/" + name + " restart; else exit 1; fi")
	cacheManagedServiceActivity(name, ok)
}

func sanitizeServiceName(name string) string {
	name = strings.TrimSpace(name)
	if name == "" || strings.HasPrefix(name, "-") || name == "." || name == ".." {
		return ""
	}
	for _, r := range name {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' || r == '.' || r == '@' {
			continue
		}
		return ""
	}
	return name
}

func commandExists(name string) bool {
	_, err := exec.LookPath(name)
	return err == nil
}

func isSystemdHost() bool {
	if !commandExists("systemctl") {
		return false
	}
	if st, err := os.Stat("/run/systemd/system"); err == nil && st.IsDir() {
		return true
	}
	return false
}

func systemdUnitExecStart(unit string) string {
	for _, line := range strings.Split(unit, "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "ExecStart=") {
			return strings.TrimSpace(strings.TrimPrefix(line, "ExecStart="))
		}
	}
	return ""
}

func hardenManagedSystemdUnit(unit string) string {
	lines := strings.Split(strings.ReplaceAll(unit, "\r\n", "\n"), "\n")
	serviceIndex := -1
	existing := map[string]bool{}
	for i, line := range lines {
		trimmed := strings.TrimSpace(line)
		if strings.EqualFold(trimmed, "[Service]") {
			serviceIndex = i
			continue
		}
		if serviceIndex < 0 || (strings.HasPrefix(trimmed, "[") && strings.HasSuffix(trimmed, "]")) {
			if serviceIndex >= 0 && i > serviceIndex {
				break
			}
			continue
		}
		if key, _, ok := strings.Cut(trimmed, "="); ok {
			existing[strings.ToLower(strings.TrimSpace(key))] = true
		}
	}
	if serviceIndex < 0 {
		return unit
	}
	directives := []string{
		"LimitCORE=0",
		"LogRateLimitIntervalSec=30s",
		"LogRateLimitBurst=200",
	}
	insert := make([]string, 0, len(directives))
	for _, directive := range directives {
		key, _, _ := strings.Cut(directive, "=")
		if !existing[strings.ToLower(key)] {
			insert = append(insert, directive)
		}
	}
	if len(insert) == 0 {
		return strings.Join(lines, "\n")
	}
	result := make([]string, 0, len(lines)+len(insert))
	result = append(result, lines[:serviceIndex+1]...)
	result = append(result, insert...)
	result = append(result, lines[serviceIndex+1:]...)
	return strings.Join(result, "\n")
}

func openRCServiceScript(name, execStart string) string {
	name = sanitizeServiceName(name)
	if name == "" {
		return ""
	}
	return strings.Join([]string{
		"#!/sbin/openrc-run",
		"name=\"" + name + "\"",
		"description=\"ForwardX managed service " + name + "\"",
		"command=\"/bin/sh\"",
		"command_args=\"-lc " + shellQuote("ulimit -c 0 2>/dev/null || true; exec "+execStart) + "\"",
		"command_background=true",
		"pidfile=\"/run/${RC_SVCNAME}.pid\"",
		"output_log=\"/var/log/forwardx-agent/${RC_SVCNAME}.log\"",
		"error_log=\"/var/log/forwardx-agent/${RC_SVCNAME}.log\"",
		"depend() {",
		"  need net",
		"}",
		"",
	}, "\n")
}

func sysVServiceScript(name, execStart string) string {
	name = sanitizeServiceName(name)
	if name == "" {
		return ""
	}
	quotedCmd := shellQuote("ulimit -c 0 2>/dev/null || true; exec " + execStart)
	return strings.Join([]string{
		"#!/bin/sh",
		"### BEGIN INIT INFO",
		"# Provides:          " + name,
		"# Required-Start:    $network",
		"# Required-Stop:     $network",
		"# Default-Start:     2 3 4 5",
		"# Default-Stop:      0 1 6",
		"# Short-Description: ForwardX managed service " + name,
		"### END INIT INFO",
		"PIDFILE=/run/" + name + ".pid",
		"LOGFILE=/var/log/forwardx-agent/" + name + ".log",
		"CMD=" + quotedCmd,
		"start() {",
		"  mkdir -p /run /var/log/forwardx-agent",
		"  if [ -s \"$PIDFILE\" ] && kill -0 \"$(cat \"$PIDFILE\")\" 2>/dev/null; then return 0; fi",
		"  nohup sh -lc \"$CMD\" >> \"$LOGFILE\" 2>&1 &",
		"  echo $! > \"$PIDFILE\"",
		"}",
		"stop() {",
		"  if [ -s \"$PIDFILE\" ]; then kill \"$(cat \"$PIDFILE\")\" 2>/dev/null || true; rm -f \"$PIDFILE\"; fi",
		"}",
		"case \"$1\" in",
		"  start) start ;;",
		"  stop) stop ;;",
		"  restart) stop; sleep 1; start ;;",
		"  status) [ -s \"$PIDFILE\" ] && kill -0 \"$(cat \"$PIDFILE\")\" 2>/dev/null ;;",
		"  *) echo \"Usage: $0 {start|stop|restart|status}\"; exit 1 ;;",
		"esac",
		"",
	}, "\n")
}

// Debian update-rc.d reloads systemd even for missing services. A broken
// runlevel link still needs cleanup after its init script disappears.
func removeSysVLinksShell(quotedName string) string {
	return `if command -v update-rc.d >/dev/null 2>&1; then for entry in /etc/init.d/` + quotedName +
		` /etc/rc?.d/[SK][0-9][0-9]` + quotedName + `; do if [ -e "$entry" ] || [ -L "$entry" ]; then update-rc.d -f ` +
		quotedName + ` remove >/dev/null 2>&1 || true; break; fi; done; fi`
}

func managedServiceCleanupShell(name string) string {
	name = sanitizeServiceName(name)
	if name == "" {
		return ":"
	}
	q := shellQuote(name)
	return "if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then systemctl stop " + q + ".service 2>/dev/null || true; systemctl disable " + q + ".service 2>/dev/null || true; systemd_unit=/etc/systemd/system/" + name + ".service; systemd_removed=0; if [ -e \"$systemd_unit\" ]; then rm -f \"$systemd_unit\"; systemd_removed=1; fi; if [ \"$systemd_removed\" = \"1\" ]; then systemctl daemon-reload 2>/dev/null || true; fi; systemctl reset-failed " + q + ".service 2>/dev/null || true; fi; " +
		"if command -v rc-service >/dev/null 2>&1; then rc-service " + q + " stop 2>/dev/null || true; fi; " +
		"if command -v rc-update >/dev/null 2>&1; then rc-update del " + q + " default 2>/dev/null || true; fi; " +
		"if [ -x /etc/init.d/" + name + " ]; then /etc/init.d/" + name + " stop 2>/dev/null || true; fi; " +
		removeSysVLinksShell(q) + "; " +
		"if command -v chkconfig >/dev/null 2>&1; then chkconfig " + q + " off >/dev/null 2>&1 || true; fi; " +
		"rm -f /etc/init.d/" + name + " /var/lib/forwardx-agent/service_" + name + ".signature /var/log/forwardx-agent/" + name + ".log"
}

func writeState(a action) {
	if a.StatusType == "tunnel" && a.TunnelID > 0 && a.SourcePort > 0 {
		writeTunnelState(a)
		return
	}
	if a.RuleID <= 0 {
		return
	}
	_ = os.MkdirAll("/var/lib/forwardx-agent", 0755)
	port := strconv.Itoa(a.SourcePort)
	resetTrafficStateIfRuleChanged(port, a.RuleID)
	_ = os.WriteFile("/var/lib/forwardx-agent/port_"+port+".rule", []byte(strconv.Itoa(a.RuleID)), 0644)
	_ = os.WriteFile("/var/lib/forwardx-agent/port_"+port+".fwtype", []byte(a.ForwardType), 0644)
	writeRuleTunnelState(port, a.TunnelID)
	if a.TargetIP != "" && a.TargetPort > 0 {
		_ = os.WriteFile("/var/lib/forwardx-agent/target_"+port+".info", []byte(fmt.Sprintf("%s\n%d\n%s\n", a.TargetIP, a.TargetPort, normalizeRuntimeProtocol(a.Protocol))), 0644)
	}
}

func writeTunnelState(a action) {
	_ = os.MkdirAll("/var/lib/forwardx-agent", 0755)
	port := strconv.Itoa(a.SourcePort)
	_ = os.WriteFile("/var/lib/forwardx-agent/tunnel_"+port+".id", []byte(strconv.Itoa(a.TunnelID)), 0644)
	_ = os.WriteFile("/var/lib/forwardx-agent/tunnel_"+port+".fwtype", []byte(a.ForwardType), 0644)
}

func writeRuleTunnelState(port string, tunnelID int) {
	if strings.TrimSpace(port) == "" {
		return
	}
	path := "/var/lib/forwardx-agent/port_" + port + ".tunnel"
	if tunnelID > 0 {
		_ = os.WriteFile(path, []byte(strconv.Itoa(tunnelID)), 0644)
		return
	}
	_ = os.Remove(path)
}

func ruleMarkerBeforeCleanup(port int) runningRule {
	key := strconv.Itoa(port)
	id := readRuleIDByPort(key)
	if id <= 0 {
		return runningRule{}
	}
	ip, target, protocol, _ := readTargetInfo(key)
	return runningRule{RuleID: id, SourcePort: port, TunnelID: readRuleTunnelIDByPort(key),
		ForwardType: readForwardTypeByPort(key), TargetIP: ip, TargetPort: target, Protocol: protocol}
}

func writeRunningRuleState(r runningRule) {
	if r.RuleID <= 0 || r.SourcePort <= 0 {
		return
	}
	_ = os.MkdirAll("/var/lib/forwardx-agent", 0755)
	port := strconv.Itoa(r.SourcePort)
	resetTrafficStateIfRuleChanged(port, r.RuleID)
	_ = os.WriteFile("/var/lib/forwardx-agent/port_"+port+".rule", []byte(strconv.Itoa(r.RuleID)), 0644)
	_ = os.WriteFile("/var/lib/forwardx-agent/port_"+port+".fwtype", []byte(r.ForwardType), 0644)
	writeRuleTunnelState(port, r.TunnelID)
	if r.TargetIP != "" && r.TargetPort > 0 {
		_ = os.WriteFile("/var/lib/forwardx-agent/target_"+port+".info", []byte(fmt.Sprintf("%s\n%d\n%s\n", r.TargetIP, r.TargetPort, normalizeRuntimeProtocol(r.Protocol))), 0644)
	}
}

func runningRuleStateWriteProtected(r runningRule, protectedPorts map[string]bool) bool {
	if r.SourcePort <= 0 {
		return false
	}
	return protectedActionMatchesPort(protectedPorts, strconv.Itoa(r.SourcePort), r.Protocol)
}

func readRuleIDByPort(port string) int {
	b, err := os.ReadFile("/var/lib/forwardx-agent/port_" + port + ".rule")
	if err != nil {
		return 0
	}
	id, _ := strconv.Atoi(strings.TrimSpace(string(b)))
	return id
}

func readForwardTypeByPort(port string) string {
	b, err := os.ReadFile("/var/lib/forwardx-agent/port_" + port + ".fwtype")
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

func readRuleTunnelIDByPort(port string) int {
	b, err := os.ReadFile("/var/lib/forwardx-agent/port_" + port + ".tunnel")
	if err != nil {
		return 0
	}
	id, _ := strconv.Atoi(strings.TrimSpace(string(b)))
	return id
}

func readTunnelIDByPort(port string) int {
	b, err := os.ReadFile("/var/lib/forwardx-agent/tunnel_" + port + ".id")
	if err != nil {
		return 0
	}
	id, _ := strconv.Atoi(strings.TrimSpace(string(b)))
	return id
}

func readTunnelForwardTypeByPort(port string) string {
	b, err := os.ReadFile("/var/lib/forwardx-agent/tunnel_" + port + ".fwtype")
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

func resetTrafficStateIfRuleChanged(port string, nextRuleID int) {
	if port == "" || nextRuleID <= 0 {
		return
	}
	currentRuleID := readRuleIDByPort(port)
	if currentRuleID > 0 && currentRuleID != nextRuleID {
		_ = os.Remove("/var/lib/forwardx-agent/traffic_" + port + ".prev")
		invalidateTrafficPrev(port)
		logf("traffic baseline reset port=%s oldRule=%d newRule=%d", port, currentRuleID, nextRuleID)
	}
}

func syncRunningRuleState(rules []runningRule, protectedPorts map[string]bool) {
	wanted := map[string]bool{}
	wantedFailover := map[string]bool{}
	for _, r := range rules {
		if r.RuleID <= 0 || r.SourcePort <= 0 {
			continue
		}
		wanted[strconv.Itoa(r.SourcePort)] = true
		if r.Failover != nil && r.Failover.Enabled {
			wantedFailover[failoverID(r.RuleID, r.SourcePort)] = true
			port := strconv.Itoa(r.SourcePort)
			if protectedActionMatchesPort(protectedPorts, port, r.Protocol) {
				logVerbosef("failover reconcile deferred for pending action rule=%d port=%d protocol=%s", r.RuleID, r.SourcePort, normalizeRuntimeProtocol(r.Protocol))
			} else {
				startFailoverProxy(r.RuleID, r.SourcePort, *r.Failover, nil)
			}
		}
	}
	failoverMu.Lock()
	staleFailovers := make([]*failoverProxy, 0)
	for id, proxy := range failoverProxies {
		if !wantedFailover[id] {
			staleFailovers = append(staleFailovers, proxy)
		}
	}
	failoverMu.Unlock()
	for _, proxy := range staleFailovers {
		stopFailoverProxy(proxy.ruleID, proxy.sourcePort)
	}
	files, _ := os.ReadDir("/var/lib/forwardx-agent")
	for _, f := range files {
		name := f.Name()
		if !strings.HasPrefix(name, "port_") || !strings.HasSuffix(name, ".rule") {
			continue
		}
		port := strings.TrimSuffix(strings.TrimPrefix(name, "port_"), ".rule")
		if !wanted[port] {
			localRuleID := readRuleIDByPort(port)
			if desired, ok := desiredRunningRuleForStatePort(localRuleID, atoi(port)); ok {
				logf("reconcile skip desired local rule port=%s rule=%d desiredTunnel=%d forwardType=%s", port, localRuleID, desired.TunnelID, desired.ForwardType)
				writeRunningRuleState(desired)
				continue
			}
			_, _, protocol, _ := readTargetInfo(port)
			if protectedActionMatchesPort(protectedPorts, port, protocol) {
				logVerbosef("reconcile skip pending action port=%s protocol=%s", port, normalizeRuntimeProtocol(protocol))
				continue
			}
			reconcileRemovePort(port)
			removeStateByPort(port)
		}
	}
}

func reconcileRemovePort(port string) {
	if port == "" {
		return
	}
	ruleID := readRuleIDByPort(port)
	forwardType := readForwardTypeByPort(port)
	logf("reconcile remove stale local rule port=%s rule=%d forwardType=%s", port, ruleID, forwardType)
	if forwardType == "forwardx" && ruleID > 0 {
		_ = stopFXP(fxpSpec{Role: "entry", RuleID: ruleID, ListenPort: atoi(port), Protocol: "both"}, nil, nil)
	}
	if ruleID > 0 {
		stopFailoverProxy(ruleID, atoi(port))
	}
	if forwardType == "nftables" && ruleID > 0 {
		_ = runShell(nftRuleCleanupCmd(ruleID))
	}
	for _, cmd := range managedPortCleanupCmds(port) {
		_ = runShell(cmd)
	}
}

func removeState(port int) {
	p := strconv.Itoa(port)
	_ = os.Remove("/var/lib/forwardx-agent/port_" + p + ".rule")
	_ = os.Remove("/var/lib/forwardx-agent/port_" + p + ".fwtype")
	_ = os.Remove("/var/lib/forwardx-agent/port_" + p + ".tunnel")
	_ = os.Remove("/var/lib/forwardx-agent/target_" + p + ".info")
	_ = os.Remove("/var/lib/forwardx-agent/traffic_" + p + ".prev")
	invalidateTrafficPrev(p)
	clearFreshProcessConnectionCounter(p, 0)
	removeTunnelStateByPort(p)
	forgetCountingChainState(p)
}

func listenPortBusy(proto string, port int) bool {
	return listenPortBusyAt(proto, "", port)
}

func listenPortBusyAt(proto, host string, port int) bool {
	if port <= 0 {
		return false
	}
	address := net.JoinHostPort(host, strconv.Itoa(port))
	switch proto {
	case "udp":
		conn, err := net.ListenPacket("udp", address)
		if err != nil {
			return true
		}
		_ = conn.Close()
		return false
	default:
		ln, err := net.Listen("tcp", address)
		if err != nil {
			return true
		}
		_ = ln.Close()
		return false
	}
}

func runtimeProtocols(protocol string) []string {
	switch normalizeRuntimeProtocol(protocol) {
	case "udp":
		return []string{"udp"}
	case "both":
		return []string{"tcp", "udp"}
	default:
		return []string{"tcp"}
	}
}

func actionPortProtocolKey(port int, protocol string) string {
	if !validActionPort(port) {
		return ""
	}
	return fmt.Sprintf("%d:%s", port, normalizeRuntimeProtocol(protocol))
}

func runningRuleIDPortKey(ruleID int, port int) string {
	if ruleID <= 0 || !validActionPort(port) {
		return ""
	}
	return fmt.Sprintf("%d:%d", ruleID, port)
}

func protectedActionMatchesPort(protectedPorts map[string]bool, port string, protocol string) bool {
	if len(protectedPorts) == 0 || strings.TrimSpace(port) == "" {
		return false
	}
	if protectedPorts[port] {
		return true
	}
	portNumber := atoi(port)
	if portNumber <= 0 {
		return false
	}
	normalized := normalizeRuntimeProtocol(protocol)
	if protectedPorts[actionPortProtocolKey(portNumber, normalized)] || protectedPorts[actionPortProtocolKey(portNumber, "both")] {
		return true
	}
	if normalized == "both" {
		return protectedPorts[actionPortProtocolKey(portNumber, "tcp")] || protectedPorts[actionPortProtocolKey(portNumber, "udp")]
	}
	return false
}

var runtimeProtocolSeparators = strings.NewReplacer(" ", "", "\t", "", "_", "", "+", "", "-", "", "/", "")

func normalizeRuntimeProtocol(protocol string) string {
	value := strings.ToLower(strings.TrimSpace(protocol))
	switch value {
	case "tcp", "udp", "both":
		return value
	}
	switch runtimeProtocolSeparators.Replace(value) {
	case "tcpudp", "udptcp", "tcpandudp", "udpandtcp":
		return "both"
	default:
		return "tcp"
	}
}

func runtimeProtocolsOverlap(left string, right string) bool {
	leftProtocol := normalizeRuntimeProtocol(left)
	rightProtocol := normalizeRuntimeProtocol(right)
	return leftProtocol == "both" || rightProtocol == "both" || leftProtocol == rightProtocol
}

type lookingGlassTask struct {
	TaskID            string   `json:"taskId"`
	Method            string   `json:"method"`
	Target            string   `json:"target"`
	ResolvedAddress   string   `json:"resolvedAddress"`
	ResolvedAddresses []string `json:"resolvedAddresses"`
	Family            int      `json:"family"`
	Port              int      `json:"port"`
	CreatedAt         string   `json:"createdAt"`
}

type lookingGlassResult struct {
	TaskID            string   `json:"taskId"`
	Method            string   `json:"method"`
	Target            string   `json:"target"`
	Port              int      `json:"port,omitempty"`
	ResolvedAddress   string   `json:"resolvedAddress"`
	ResolvedAddresses []string `json:"resolvedAddresses"`
	Output            string   `json:"output"`
	ExitCode          *int     `json:"exitCode"`
	TimedOut          bool     `json:"timedOut"`
	DurationMs        int      `json:"durationMs"`
	StartedAt         string   `json:"startedAt"`
	FinishedAt        string   `json:"finishedAt"`
	Error             string   `json:"error,omitempty"`
}

type iperf3Task struct {
	TaskID    string `json:"taskId"`
	Op        string `json:"op"`
	Port      int    `json:"port"`
	CreatedAt string `json:"createdAt"`
}

type iperf3Result struct {
	TaskID    string `json:"taskId"`
	Op        string `json:"op"`
	Port      int    `json:"port"`
	Status    string `json:"status"`
	Output    string `json:"output"`
	PID       int    `json:"pid,omitempty"`
	StartedAt string `json:"startedAt,omitempty"`
	UpdatedAt string `json:"updatedAt,omitempty"`
	Error     string `json:"error,omitempty"`
}

type iperf3Process struct {
	taskID       string
	port         int
	cfg          Config
	cmd          *exec.Cmd
	startedAt    time.Time
	outputMu     sync.Mutex
	output       string
	done         chan struct{}
	doneOnce     sync.Once
	lastActivity atomic.Int64
}

func (p *iperf3Process) appendLine(line string) {
	line = strings.TrimSpace(line)
	if line == "" {
		return
	}
	p.lastActivity.Store(time.Now().UnixNano())
	p.outputMu.Lock()
	defer p.outputMu.Unlock()
	if p.output == "" {
		p.output = line
		return
	}
	if len(p.output) > 32000 {
		p.output = p.output[len(p.output)-24000:]
		p.output = "... 输出已截断\n" + p.output
	}
	p.output += "\n" + line
}

func (p *iperf3Process) currentOutput() string {
	p.outputMu.Lock()
	defer p.outputMu.Unlock()
	return strings.TrimSpace(p.output)
}

func (p *iperf3Process) readPipe(r io.Reader, wg *sync.WaitGroup) {
	defer wg.Done()
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 0, 4096), 1024*1024)
	for scanner.Scan() {
		p.appendLine(scanner.Text())
	}
	if err := scanner.Err(); err != nil {
		message := strings.ToLower(err.Error())
		if strings.Contains(message, "file already closed") || strings.Contains(message, "closed pipe") {
			return
		}
		p.appendLine(fmt.Sprintf("读取 iperf3 输出失败：%v", err))
	}
}

func (p *iperf3Process) watchIdleTimeout() {
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ticker.C:
			last := time.Unix(0, p.lastActivity.Load())
			if time.Since(last) < iperf3IdleTimeout {
				continue
			}
			var result *iperf3Result
			iperf3Mu.Lock()
			if iperf3Server == p {
				p.stopLocked("3 分钟无客户端测试，已自动停止 iperf3 服务端")
				iperf3Server = nil
				result = &iperf3Result{
					TaskID:    p.taskID,
					Op:        "stop",
					Port:      p.port,
					Status:    "stopped",
					Output:    p.currentOutput(),
					StartedAt: p.startedAt.Format(time.RFC3339Nano),
				}
			}
			iperf3Mu.Unlock()
			if result != nil {
				reportIperf3Result(p.cfg, *result)
			}
			return
		case <-p.done:
			return
		}
	}
}

func (p *iperf3Process) stopLocked(reason string) string {
	p.appendLine(reason)
	if p.cmd != nil && p.cmd.Process != nil {
		_ = p.cmd.Process.Kill()
	}
	p.doneOnce.Do(func() { close(p.done) })
	return p.currentOutput()
}

func (p *iperf3Process) markExited(err error) {
	status := "stopped"
	errText := ""
	if err != nil && !strings.Contains(err.Error(), "killed") {
		status = "error"
		errText = fmt.Sprintf("iperf3 服务端异常退出：%v", err)
		p.appendLine(errText)
	} else {
		p.appendLine("iperf3 服务端已停止")
	}
	p.doneOnce.Do(func() { close(p.done) })
	var result *iperf3Result
	iperf3Mu.Lock()
	if iperf3Server == p {
		iperf3Server = nil
		result = &iperf3Result{
			TaskID:    p.taskID,
			Op:        "stop",
			Port:      p.port,
			Status:    status,
			Output:    p.currentOutput(),
			StartedAt: p.startedAt.Format(time.RFC3339Nano),
			Error:     errText,
		}
	}
	iperf3Mu.Unlock()
	if result != nil {
		reportIperf3Result(p.cfg, *result)
	}
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

type fxpLogWriter struct {
	message *actionMessage
	spec    fxpSpec
}

func (w fxpLogWriter) Write(p []byte) (int, error) {
	msg := compactLogOutput(string(p))
	if msg != "" {
		logf("fxp runtime: %s", msg)
		recordFXPEndpointLog(w.spec, msg)
		if w.message != nil {
			w.message.remember("fxp runtime: %s", msg)
		}
	}
	return len(p), nil
}

func osInfo() string {
	if b, err := os.ReadFile("/etc/os-release"); err == nil {
		for _, line := range strings.Split(string(b), "\n") {
			if strings.HasPrefix(line, "PRETTY_NAME=") {
				return strings.Trim(strings.TrimPrefix(line, "PRETTY_NAME="), `"`)
			}
		}
	}
	return runtime.GOOS + "/" + runtime.GOARCH
}

func publicIPs() (string, string) {
	publicIPMu.Lock()
	ipv4, ipv6 := publicIPv4Cache, publicIPv6Cache
	stale := publicIPCheckedAt.IsZero() || time.Since(publicIPCheckedAt) >= publicIPRefreshIntervalFor(time.Now(), publicIPFastRefreshUntil)
	if stale && !publicIPRefreshRunning {
		publicIPRefreshRunning = true
		go refreshPublicIPs()
	}
	publicIPMu.Unlock()
	return ipv4, ipv6
}

func refreshPublicIPs() {
	localV4, localV6, localErr := localPublicAddresses()
	ipv4Ch := make(chan string, 1)
	ipv6Ch := make(chan string, 1)
	go func() {
		ipv4Ch <- fetchPublicIP([]string{
			"https://api.ipify.org",
			"https://ipv4.icanhazip.com",
			"https://v4.ident.me",
		})
	}()
	go func() {
		ipv6 := ""
		if len(localV6) > 0 {
			ipv6 = localV6[0]
		}
		if ipv6 == "" {
			ipv6 = fetchPublicIP([]string{
				"https://api6.ipify.org",
				"https://ipv6.icanhazip.com",
				"https://v6.ident.me",
			})
		}
		ipv6Ch <- ipv6
	}()
	ipv4 := <-ipv4Ch
	ipv6 := <-ipv6Ch
	publicIPMu.Lock()
	addressChanged := (ipv4 != "" && publicIPv4Cache != "" && ipv4 != publicIPv4Cache) || (ipv6 != "" && publicIPv6Cache != "" && ipv6 != publicIPv6Cache)
	if ipv4 != "" {
		publicIPv4Cache = ipv4
	}
	if ipv6 != "" {
		publicIPv6Cache = ipv6
	}
	publicIPCheckedAt = time.Now()
	if localErr == nil {
		publicIPv4AddressesCache = canonicalPublicAddresses(append(localV4, publicIPv4Cache), false)
		publicIPv6AddressesCache = canonicalPublicAddresses(append(localV6, publicIPv6Cache), true)
	} else {
		publicIPv4AddressesCache = canonicalPublicAddresses(append(publicIPv4AddressesCache, publicIPv4Cache), false)
		publicIPv6AddressesCache = canonicalPublicAddresses(append(publicIPv6AddressesCache, publicIPv6Cache), true)
	}
	publicIPRefreshRunning = false
	publicIPMu.Unlock()
	if addressChanged {
		logf("[HostAddress] public IP change detected; requesting configuration refresh")
		wakeHeartbeat()
	}
}

func fetchPublicIP(urls []string) string {
	if len(urls) == 0 {
		return ""
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	results := make(chan string, len(urls))
	for _, u := range urls {
		u := u
		go func() {
			req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
			if err != nil {
				results <- ""
				return
			}
			res, err := agentPublicHTTPClient.Do(req)
			if err != nil {
				results <- ""
				return
			}
			body, _ := io.ReadAll(io.LimitReader(res.Body, 128))
			_ = res.Body.Close()
			ip := strings.TrimSpace(string(body))
			if res.StatusCode >= 300 || net.ParseIP(ip) == nil {
				ip = ""
			}
			results <- ip
		}()
	}
	for range urls {
		select {
		case ip := <-results:
			if ip != "" {
				cancel()
				return ip
			}
		case <-ctx.Done():
			return ""
		}
	}
	return ""
}

func localPublicIPv6() string {
	if ip := localPublicIPv6FromIPCommand(); ip != "" {
		return ip
	}
	return localPublicIPv6FromInterfaces()
}

func localPublicIPv6FromIPCommand() string {
	out, err := commandOutputWithTimeout(3*time.Second, "ip", "-o", "-6", "addr", "show", "scope", "global")
	if err != nil {
		return ""
	}
	type candidate struct {
		ip    string
		score int
	}
	candidates := []candidate{}
	for _, line := range strings.Split(string(out), "\n") {
		fields := strings.Fields(line)
		for i, field := range fields {
			if field != "inet6" || i+1 >= len(fields) {
				continue
			}
			ip := publicIPv6Literal(strings.Split(fields[i+1], "/")[0])
			if ip == "" {
				continue
			}
			flags := strings.ToLower(strings.Join(fields[i+2:], " "))
			if strings.Contains(flags, "tentative") || strings.Contains(flags, "dadfailed") {
				continue
			}
			score := 100
			if strings.Contains(flags, "deprecated") {
				score -= 40
			}
			if strings.Contains(flags, "temporary") {
				score -= 20
			}
			candidates = append(candidates, candidate{ip: ip, score: score})
			break
		}
	}
	if len(candidates) == 0 {
		return ""
	}
	sort.SliceStable(candidates, func(i, j int) bool {
		return candidates[i].score > candidates[j].score
	})
	return candidates[0].ip
}

func localPublicIPv6FromInterfaces() string {
	ifaces, err := net.Interfaces()
	if err != nil {
		return ""
	}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			var ip net.IP
			switch value := addr.(type) {
			case *net.IPNet:
				ip = value.IP
			case *net.IPAddr:
				ip = value.IP
			}
			if ip := publicIPv6Literal(ip.String()); ip != "" {
				return ip
			}
		}
	}
	return ""
}

func publicIPv6Literal(value string) string {
	ip := net.ParseIP(strings.Trim(strings.TrimSpace(value), "[]"))
	if ip == nil || ip.To4() != nil || !ip.IsGlobalUnicast() || isUniqueLocalIPv6(ip) {
		return ""
	}
	return ip.String()
}

func isUniqueLocalIPv6(ip net.IP) bool {
	ip = ip.To16()
	return ip != nil && ip[0]&0xfe == 0xfc
}

func readMeminfo() map[string]uint64 {
	out := map[string]uint64{}
	b, _ := os.ReadFile("/proc/meminfo")
	for _, line := range strings.Split(string(b), "\n") {
		fields := strings.Fields(line)
		if len(fields) >= 2 {
			v, _ := strconv.ParseUint(fields[1], 10, 64)
			out[strings.TrimSuffix(fields[0], ":")] = v * 1024
		}
	}
	return out
}

func memTotalFrom(m map[string]uint64) uint64 { return m["MemTotal"] }

func memUsedFrom(m map[string]uint64) uint64 {
	total := m["MemTotal"]
	available := m["MemAvailable"]
	if total <= available {
		return 0
	}
	return total - available
}

func swapTotalFrom(m map[string]uint64) uint64 { return m["SwapTotal"] }

func swapUsedFrom(m map[string]uint64) uint64 {
	total := m["SwapTotal"]
	free := m["SwapFree"]
	if total <= free {
		return 0
	}
	return total - free
}

func usagePercent(used, total uint64) int {
	if total == 0 {
		return 0
	}
	return int(used * 100 / total)
}

func memTotal() uint64 { return memTotalFrom(readMeminfo()) }
func memUsed() uint64 {
	return memUsedFrom(readMeminfo())
}
func memUsagePercent() int {
	return usagePercent(memUsed(), memTotal())
}

func uptime() int64 {
	b, _ := os.ReadFile("/proc/uptime")
	f := strings.Fields(string(b))
	if len(f) == 0 {
		return 0
	}
	v, _ := strconv.ParseFloat(f[0], 64)
	return int64(v)
}

func readAgentBootID() string {
	raw, err := os.ReadFile("/proc/sys/kernel/random/boot_id")
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(raw))
}

func cpuInfo() string {
	model := ""
	cores := runtime.NumCPU()
	if b, err := os.ReadFile("/proc/cpuinfo"); err == nil {
		for _, line := range strings.Split(string(b), "\n") {
			if strings.HasPrefix(line, "model name") {
				parts := strings.SplitN(line, ":", 2)
				if len(parts) == 2 {
					model = strings.TrimSpace(parts[1])
				}
				break
			}
		}
	}
	if model == "" {
		model = "Unknown CPU"
	}
	coreLabel := "Virtual Cores"
	if cores == 1 {
		coreLabel = "Virtual Core"
	}
	if cores > 0 {
		return fmt.Sprintf("%s %d %s", model, cores, coreLabel)
	}
	return model
}

type cpuTimes struct {
	Idle  uint64
	Total uint64
}

func cpuUsage() int {
	current, ok := readCPUTimes()
	if !ok {
		return cpuLoadAveragePercentFallback()
	}
	cpuUsageMu.Lock()
	ready := previousCPUReady
	if !ready {
		previousCPUTimes = current
		previousCPUReady = true
	}
	cpuUsageMu.Unlock()
	if !ready {
		time.Sleep(200 * time.Millisecond)
		if next, ok := readCPUTimes(); ok {
			current = next
		}
	}
	return cpuUsageFromTimes(current)
}

func cpuUsageFromTimes(current cpuTimes) int {
	cpuUsageMu.Lock()
	defer cpuUsageMu.Unlock()
	previous := previousCPUTimes
	previousCPUTimes = current
	previousCPUReady = true
	if current.Total <= previous.Total {
		return 0
	}
	totalDelta := current.Total - previous.Total
	idleDelta := uint64(0)
	if current.Idle > previous.Idle {
		idleDelta = current.Idle - previous.Idle
	}
	if idleDelta >= totalDelta {
		return 0
	}
	busyDelta := totalDelta - idleDelta
	usage := int((busyDelta*100 + totalDelta/2) / totalDelta)
	if usage < 0 {
		return 0
	}
	if usage > 100 {
		return 100
	}
	return usage
}

func readCPUTimes() (cpuTimes, bool) {
	b, err := os.ReadFile("/proc/stat")
	if err != nil {
		return cpuTimes{}, false
	}
	for _, line := range strings.Split(string(b), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 5 || fields[0] != "cpu" {
			continue
		}
		values := make([]uint64, 0, len(fields)-1)
		for _, field := range fields[1:] {
			value, err := strconv.ParseUint(field, 10, 64)
			if err != nil {
				value = 0
			}
			values = append(values, value)
		}
		total := uint64(0)
		for _, value := range values {
			total += value
		}
		idle := values[3]
		if len(values) > 4 {
			idle += values[4]
		}
		if total == 0 {
			return cpuTimes{}, false
		}
		return cpuTimes{Idle: idle, Total: total}, true
	}
	return cpuTimes{}, false
}

func cpuLoadAveragePercentFallback() int {
	b, _ := os.ReadFile("/proc/loadavg")
	f := strings.Fields(string(b))
	if len(f) == 0 {
		return 0
	}
	v, _ := strconv.ParseFloat(f[0], 64)
	cores := runtime.NumCPU()
	if cores <= 0 {
		cores = 1
	}
	usage := int((v/float64(cores))*100 + 0.5)
	if usage < 0 {
		return 0
	}
	if usage > 100 {
		return 100
	}
	return usage
}

func netBytes(idx int) uint64 {
	b, _ := os.ReadFile("/proc/net/dev")
	var total uint64
	for _, line := range strings.Split(string(b), "\n") {
		if !strings.Contains(line, ":") || strings.Contains(line, "lo:") {
			continue
		}
		parts := strings.Fields(strings.ReplaceAll(line, ":", " "))
		if len(parts) > 9 {
			if idx == 0 {
				v, _ := strconv.ParseUint(parts[1], 10, 64)
				total += v
			} else {
				v, _ := strconv.ParseUint(parts[9], 10, 64)
				total += v
			}
		}
	}
	return total
}

func diskStats() (usage int, used uint64, total uint64) {
	out, err := commandOutputWithTimeout(3*time.Second, "sh", "-lc", `df -P -B1 / | awk 'NR==2 {gsub("%","",$5); print $5, $3, $2}'`)
	if err != nil {
		return 0, 0, 0
	}
	fields := strings.Fields(string(out))
	if len(fields) >= 1 {
		usage, _ = strconv.Atoi(fields[0])
	}
	if len(fields) >= 2 {
		used, _ = strconv.ParseUint(fields[1], 10, 64)
	}
	if len(fields) >= 3 {
		total, _ = strconv.ParseUint(fields[2], 10, 64)
	}
	return usage, used, total
}

func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "'\"'\"'") + "'"
}

func shouldLogAgentReport(key string, interval time.Duration) bool {
	now := time.Now()
	agentReportLogMu.Lock()
	defer agentReportLogMu.Unlock()
	pruneTimeMapLocked(agentReportLogAt, now, agentMemoryCacheRetention, agentReportLogMaxKeys)
	last := agentReportLogAt[key]
	if !last.IsZero() && now.Sub(last) < interval {
		return false
	}
	agentReportLogAt[key] = now
	return true
}

func isEnvTruthy(value string) bool {
	switch strings.ToLower(strings.TrimSpace(value)) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}

func logVerbosef(format string, args ...any) {
	if agentVerboseLogs {
		logf(format, args...)
	}
}

func logf(format string, args ...any) {
	message := fmt.Sprintf(format, args...)
	now := time.Now()
	createdAt := now.Format(time.RFC3339)
	line := createdAt + " " + message + "\n"
	fmt.Print(line)
	agentLogMu.Lock()
	defer agentLogMu.Unlock()
	if err := appendAgentDailyLog(agentLogPath, now, line); err != nil {
		reportAgentLogError("write", err)
	}
	pruneAgentLocalLogsLocked()
}

func startAgentLogMaintenance() {
	agentLogMaintenanceOnce.Do(func() {
		pruneAgentLocalLogs()
		go func() {
			ticker := time.NewTicker(agentLogSizeCheckInterval)
			defer ticker.Stop()
			for range ticker.C {
				pruneAgentLocalLogs()
			}
		}()
	})
}

func pruneAgentRuntimeData() {
	pruneAgentLocalLogs()
	pruneAgentMemoryCaches()
}

func pruneAgentLocalLogs() {
	agentLogMu.Lock()
	defer agentLogMu.Unlock()
	pruneAgentLocalLogsLocked()
}

func pruneAgentLocalLogsLocked() {
	now := time.Now()
	checkSizes := agentLogSizePrunedAt.IsZero() || now.Sub(agentLogSizePrunedAt) >= agentLogSizeCheckInterval
	checkRetention := agentLogRetentionPrunedAt.IsZero() || now.Sub(agentLogRetentionPrunedAt) >= agentLogRetentionCheckInterval
	if !checkSizes && !checkRetention {
		return
	}
	if err := rotateAgentLogFile(agentLogPath, now); err != nil {
		reportAgentLogError("rotation", err)
	}
	if checkSizes {
		agentLogSizePrunedAt = now
	}
	if checkRetention {
		agentLogRetentionPrunedAt = now
	}
	pruneLogDirectory(agentLogDir, agentLogPath, now, checkRetention, logPruneLimits{
		fileMaxBytes:    agentLogMaxBytes,
		fileTailBytes:   agentLogTailBytes,
		minimumTail:     agentLogMinimumTailBytes,
		directoryMax:    agentLogDirectoryMaxBytes,
		directoryTarget: agentLogDirectoryTargetBytes,
		retention:       agentLogRetention,
	})
}

type logPruneLimits struct {
	fileMaxBytes    int64
	fileTailBytes   int64
	minimumTail     int64
	directoryMax    int64
	directoryTarget int64
	retention       time.Duration
}

type logFileUsage struct {
	path    string
	size    int64
	modTime time.Time
}

func pruneLogDirectory(dir string, primaryPath string, now time.Time, checkRetention bool, limits logPruneLimits) {
	paths, err := filepath.Glob(filepath.Join(dir, "*.log"))
	if err != nil || len(paths) == 0 {
		paths = []string{primaryPath}
	}
	for _, path := range paths {
		if day, ok := agentLogArchiveDay(primaryPath, path, now.Location()); ok && day.Before(agentLogRetentionStart(now)) {
			if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
				reportAgentLogError("cleanup", err)
			}
			continue
		}
		pruneAgentLocalLogFile(path, now, checkRetention, limits)
	}
	enforceLogDirectoryLimit(paths, primaryPath, limits)
}

func pruneAgentLocalLogFile(path string, now time.Time, checkRetention bool, limits logPruneLimits) {
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() {
		return
	}
	if info.Size() > limits.fileMaxBytes {
		trimLogFileTail(path, limits.fileTailBytes)
	}
	if !checkRetention || limits.retention <= 0 {
		return
	}
	info, err = os.Stat(path)
	if err != nil || !info.Mode().IsRegular() {
		return
	}
	cutoff := now.Add(-limits.retention)
	if filepath.Base(path) == filepath.Base(agentLogPath) {
		cutoff = agentLogRetentionStart(now)
	} else if _, ok := agentLogArchiveDay(agentLogPath, path, now.Location()); ok {
		cutoff = agentLogRetentionStart(now)
	}
	if info.ModTime().Before(cutoff) {
		_ = os.Truncate(path, 0)
		return
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return
	}
	lines := strings.Split(string(raw), "\n")
	retained := make([]string, 0, len(lines))
	changed := false
	for _, line := range lines {
		if strings.TrimSpace(line) == "" {
			continue
		}
		t, ok := parseLogLineTime(line)
		if !ok {
			retained = append(retained, line)
			continue
		}
		if !t.Before(cutoff) {
			retained = append(retained, line)
			continue
		}
		changed = true
	}
	if changed {
		if len(retained) == 0 {
			_ = os.WriteFile(path, nil, 0644)
		} else {
			_ = os.WriteFile(path, []byte(strings.Join(retained, "\n")+"\n"), 0644)
		}
	}
	if info, err := os.Stat(path); err == nil && info.Mode().IsRegular() && info.Size() > limits.fileMaxBytes {
		trimLogFileTail(path, limits.fileTailBytes)
	}
}

func parseLogLineTime(line string) (time.Time, bool) {
	fields := strings.Fields(line)
	if len(fields) == 0 {
		return time.Time{}, false
	}
	if parsed, err := time.Parse(time.RFC3339, fields[0]); err == nil {
		return parsed, true
	}
	if len(fields) >= 2 {
		for _, layout := range []string{"2006/01/02 15:04:05.000000", "2006/01/02 15:04:05"} {
			if parsed, err := time.ParseInLocation(layout, fields[0]+" "+fields[1], time.Local); err == nil {
				return parsed, true
			}
		}
	}
	return time.Time{}, false
}

func enforceLogDirectoryLimit(paths []string, primaryPath string, limits logPruneLimits) {
	if limits.directoryMax <= 0 || limits.directoryTarget <= 0 {
		return
	}
	files := make([]logFileUsage, 0, len(paths))
	var total int64
	for _, path := range paths {
		info, err := os.Stat(path)
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		files = append(files, logFileUsage{path: path, size: info.Size(), modTime: info.ModTime()})
		total += info.Size()
	}
	if total <= limits.directoryMax {
		return
	}

	sort.Slice(files, func(i, j int) bool {
		if files[i].size == files[j].size {
			return files[i].modTime.Before(files[j].modTime)
		}
		return files[i].size > files[j].size
	})
	for i := range files {
		if total <= limits.directoryTarget {
			return
		}
		keep := limits.minimumTail
		if filepath.Clean(files[i].path) == filepath.Clean(primaryPath) && limits.fileTailBytes > keep {
			keep = limits.fileTailBytes
		}
		if keep < 0 || files[i].size <= keep {
			continue
		}
		before := files[i].size
		trimLogFileTail(files[i].path, keep)
		if info, err := os.Stat(files[i].path); err == nil {
			files[i].size = info.Size()
			total -= before - info.Size()
		}
	}
	if total <= limits.directoryTarget {
		return
	}

	// A host with hundreds of noisy per-rule logs can exceed the directory cap
	// even after every file keeps a small tail. Drop the oldest runtime logs first.
	sort.Slice(files, func(i, j int) bool {
		iPrimary := filepath.Clean(files[i].path) == filepath.Clean(primaryPath)
		jPrimary := filepath.Clean(files[j].path) == filepath.Clean(primaryPath)
		if iPrimary != jPrimary {
			return !iPrimary
		}
		return files[i].modTime.Before(files[j].modTime)
	})
	for i := range files {
		if total <= limits.directoryTarget {
			return
		}
		if files[i].size <= 0 {
			continue
		}
		keep := int64(0)
		if filepath.Clean(files[i].path) == filepath.Clean(primaryPath) {
			keep = limits.minimumTail
		}
		before := files[i].size
		if keep > 0 {
			trimLogFileTail(files[i].path, keep)
		} else {
			_ = os.Truncate(files[i].path, 0)
		}
		if info, err := os.Stat(files[i].path); err == nil {
			files[i].size = info.Size()
			total -= before - info.Size()
		}
	}
}

func trimLogFileTail(path string, keepBytes int64) {
	if keepBytes <= 0 || keepBytes > int64(int(keepBytes)) {
		return
	}
	f, err := os.Open(path)
	if err != nil {
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || info.IsDir() || info.Size() <= keepBytes {
		return
	}
	buf := make([]byte, int(keepBytes))
	n, err := f.ReadAt(buf, info.Size()-keepBytes)
	if err != nil && err != io.EOF {
		return
	}
	data := buf[:n]
	if idx := bytes.IndexByte(data, '\n'); idx >= 0 && idx+1 < len(data) {
		data = data[idx+1:]
	}
	_ = os.WriteFile(path, data, 0644)
}

func pruneAgentMemoryCaches() {
	now := time.Now()
	if !agentMemoryPrunedAt.IsZero() && now.Sub(agentMemoryPrunedAt) < time.Hour {
		return
	}
	agentMemoryPrunedAt = now
	agentReportLogMu.Lock()
	pruneTimeMapLocked(agentReportLogAt, now, agentMemoryCacheRetention, agentReportLogMaxKeys)
	agentReportLogMu.Unlock()
	actionEpochMu.Lock()
	pruneIssuedAtMapLocked(latestActionIssuedAt, now, agentMemoryCacheRetention)
	for key := range latestActionConfigRevision {
		if _, exists := latestActionIssuedAt[key]; !exists {
			delete(latestActionConfigRevision, key)
		}
	}
	actionEpochMu.Unlock()
	runtimeActionMu.Lock()
	for key, state := range runtimeActionCache {
		if state.CheckedAt.IsZero() || now.Sub(state.CheckedAt) > agentMemoryCacheRetention {
			delete(runtimeActionCache, key)
		}
	}
	runtimeActionMu.Unlock()
}

func pruneTimeMapLocked(values map[string]time.Time, now time.Time, maxAge time.Duration, maxKeys int) {
	if len(values) == 0 {
		return
	}
	for key, seenAt := range values {
		if seenAt.IsZero() || now.Sub(seenAt) > maxAge {
			delete(values, key)
		}
	}
	if maxKeys <= 0 || len(values) <= maxKeys {
		return
	}
	type entry struct {
		key string
		at  time.Time
	}
	entries := make([]entry, 0, len(values))
	for key, seenAt := range values {
		entries = append(entries, entry{key: key, at: seenAt})
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].at.Before(entries[j].at) })
	for i := 0; i < len(entries)-maxKeys; i++ {
		delete(values, entries[i].key)
	}
}

func pruneIssuedAtMapLocked(values map[string]int64, now time.Time, maxAge time.Duration) {
	for key, issuedAt := range values {
		at := unixMillisOrSecondsTime(issuedAt)
		if at.IsZero() || now.Sub(at) > maxAge {
			delete(values, key)
		}
	}
}

func unixMillisOrSecondsTime(value int64) time.Time {
	if value <= 0 {
		return time.Time{}
	}
	if value > 1_000_000_000_000 {
		return time.UnixMilli(value)
	}
	return time.Unix(value, 0)
}

func fatal(format string, args ...any) {
	logf(format, args...)
	os.Exit(1)
}
