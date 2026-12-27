package main

import (
	"container/list"
	"encoding/json"
	"fmt"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const desiredActionFailureRetryInterval = 30 * time.Second
const desiredRuntimeReadyCacheTTL = 2 * time.Second

// Give an SSE/heartbeat burst a short window to coalesce before a structural
// FXP replacement stops a shared listener group. The action is rechecked
// after the window, so only the newest revision reaches the restart path.
const desiredFXPActionQuietPeriod = 200 * time.Millisecond

// Bump this only when an Agent release must rebuild otherwise unchanged local
// runtime configuration. It is intentionally independent from Version so
// ordinary binary upgrades keep their idempotent restart behavior.
const currentDesiredActionApplySchema = 1

// desiredActionRecords 的内存缓存。所有读写直接操作此 map，
// 避免在 rememberDesiredActionResult（每个 worker 完成时调用）的关键路径上
// 做全量磁盘读写。后台 flusher 异步落盘。
var desiredActionRecordsMem = map[string]desiredActionRecord{}
var desiredActionRecordsLoaded bool

// desiredActionRecordsDirty 标记内存缓存已更新、需要落盘。
var desiredActionRecordsDirty atomic.Bool

// desiredActionRecordsRevision is guarded by desiredActionRecordMu. A flush only
// clears the dirty flag when no newer mutation happened while disk I/O ran.
var desiredActionRecordsRevision uint64

// desiredActionFlushCh 用于触发 flusher 尽快落盘（带缓冲，避免阻塞写方）。
var desiredActionFlushCh = make(chan struct{}, 1)
var writeDesiredActionRecordsSnapshot = flushDesiredActionRecordsToDisk

type desiredRuntimeReadyCacheEntry struct {
	value     bool
	checkedAt time.Time
}

var desiredRuntimeReadyMu sync.Mutex
var desiredNginxRuntimeReadyCache = map[string]desiredRuntimeReadyCacheEntry{}
var desiredGostRuntimeReadyCache = map[string]desiredRuntimeReadyCacheEntry{}
var actionSerialMu sync.Mutex
var actionSerialLocks = map[string]*actionSerialLock{}
var desiredActionRecordMu sync.Mutex
var desiredRevisionMu sync.Mutex
var desiredLastReceivedRevision int64
var desiredLastAppliedRevision int64
var desiredLastReceivedHash string
var desiredLastAppliedHash string
var desiredLastAppliedAggregate bool

// rememberDesiredStateReceived accepts only monotonic desired-state
// generations. A heartbeat can race an SSE delivery, so an older response
// must never be allowed to enqueue work after a newer snapshot was received.
// Revision zero is the legacy protocol; once a versioned snapshot has been
// seen, an unversioned snapshot is treated as stale as well.
func rememberDesiredStateReceived(state *desiredState) bool {
	if state == nil {
		return false
	}
	desiredRevisionMu.Lock()
	revision := state.ConfigRevision
	hash := strings.TrimSpace(state.ConfigHash)
	if revision > 0 && desiredLastReceivedRevision > 0 && revision < desiredLastReceivedRevision {
		desiredRevisionMu.Unlock()
		return false
	}
	if revision == 0 && desiredLastReceivedRevision > 0 {
		desiredRevisionMu.Unlock()
		return false
	}
	if revision > desiredLastReceivedRevision || (revision == desiredLastReceivedRevision && hash != "" && hash != desiredLastReceivedHash) {
		desiredLastReceivedRevision = revision
		desiredLastReceivedHash = hash
	}
	desiredRevisionMu.Unlock()
	return true
}

func desiredStateRevisionIsStale(state *desiredState) bool {
	if state == nil {
		return true
	}
	desiredRevisionMu.Lock()
	defer desiredRevisionMu.Unlock()
	if state.ConfigRevision > 0 && desiredLastReceivedRevision > 0 && state.ConfigRevision < desiredLastReceivedRevision {
		return true
	}
	return state.ConfigRevision == 0 && desiredLastReceivedRevision > 0
}

func rememberDesiredActionApplied(a action) {
	if a.ConfigRevision <= 0 {
		return
	}
	desiredRevisionMu.Lock()
	if a.ConfigRevision > desiredLastAppliedRevision || (a.ConfigRevision == desiredLastAppliedRevision && !desiredLastAppliedAggregate) {
		desiredLastAppliedRevision = a.ConfigRevision
		desiredLastAppliedHash = strings.TrimSpace(a.ConfigHash)
		desiredLastAppliedAggregate = false
	}
	desiredRevisionMu.Unlock()
}

func rememberDesiredStateApplied(state *desiredState) {
	if state == nil || state.ConfigRevision < 0 || strings.TrimSpace(state.ConfigHash) == "" {
		return
	}
	desiredRevisionMu.Lock()
	if state.ConfigRevision >= desiredLastAppliedRevision {
		desiredLastAppliedRevision = state.ConfigRevision
		desiredLastAppliedHash = strings.TrimSpace(state.ConfigHash)
		desiredLastAppliedAggregate = true
	}
	desiredRevisionMu.Unlock()
}

func desiredRevisionSnapshot() (int64, int64, string, string) {
	desiredRevisionMu.Lock()
	defer desiredRevisionMu.Unlock()
	return desiredLastReceivedRevision, desiredLastAppliedRevision, desiredLastReceivedHash, desiredLastAppliedHash
}

// sharedGostRuntimeSyncGate 仅用于 gost/gost-tunnel/guard 动作与
// gost-runtime-sync 之间的互斥。nginx 动作不再持有此锁，因此
// gost-runtime-sync 的写锁不再阻塞 nginx worker。
var sharedGostRuntimeSyncGate sync.RWMutex
var sharedNginxRuntimeSyncGate sync.RWMutex

type actionIngressItem struct {
	job  actionJob
	key  string
	node *list.Element
}

const actionIngressCapacity = actionQueueCapacity

// Keep normal heartbeat/SSE bursts off the worker channel. Once this bounded
// buffer also fills, apply backpressure to the existing producer rather than
// dropping actions or spawning an overflow goroutine. Presence reporting runs
// independently. Coalescing removes old nodes, not just their active flags.
type actionIngressBuffer struct {
	mu    sync.Mutex
	space *sync.Cond
	items list.List
	byKey map[string]*actionIngressItem
}

var actionIngress = actionIngressBuffer{byKey: map[string]*actionIngressItem{}}
var actionIngressWakeCh = make(chan struct{}, 1)
var actionWorkerScaleCh = make(chan struct{}, 1)

func (b *actionIngressBuffer) push(job actionJob) (int, *actionJob) {
	key := actionQueueKey(job.action)
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.byKey == nil {
		b.byKey = map[string]*actionIngressItem{}
	}
	if b.space == nil {
		b.space = sync.NewCond(&b.mu)
	}
	for b.items.Len() >= actionIngressCapacity && (key == "" || b.byKey[key] == nil) {
		b.space.Wait()
	}
	var replaced *actionJob
	if key != "" {
		if current := b.byKey[key]; current != nil {
			// A producer may have waited for capacity while a newer action for
			// this key arrived. Do not replace that newer pending generation.
			if compareActionGeneration(job.action, current.job.action) < 0 {
				return b.items.Len(), &job
			}
			b.items.Remove(current.node)
			oldJob := current.job
			replaced = &oldJob
		}
	}
	item := &actionIngressItem{job: job, key: key}
	item.node = b.items.PushBack(item)
	if key != "" {
		b.byKey[key] = item
	}
	return b.items.Len(), replaced
}

func (b *actionIngressBuffer) pop() (*actionJob, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	front := b.items.Front()
	if front == nil {
		return nil, false
	}
	item := b.items.Remove(front).(*actionIngressItem)
	if item.key != "" {
		delete(b.byKey, item.key)
	}
	if b.space != nil {
		b.space.Signal()
	}
	// Detaching from both indexes transfers exclusive ownership to the dispatcher.
	return &item.job, true
}

func (b *actionIngressBuffer) len() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.items.Len()
}

func (b *actionIngressBuffer) reset() []actionJob {
	b.mu.Lock()
	defer b.mu.Unlock()
	pending := make([]actionJob, 0, b.items.Len())
	for node := b.items.Front(); node != nil; node = node.Next() {
		pending = append(pending, node.Value.(*actionIngressItem).job)
	}
	b.items.Init()
	b.byKey = map[string]*actionIngressItem{}
	if b.space != nil {
		b.space.Broadcast()
	}
	return pending
}

type actionSerialLock struct {
	mu   sync.Mutex
	refs int
}

type queuedActionReservation struct {
	issuedAt       int64
	configRevision int64
	forwardType    string
	done           <-chan struct{}
}

func reserveQueuedAction(a action, done <-chan struct{}) (<-chan struct{}, bool) {
	if key := actionQueueKey(a); key != "" && a.IssuedAt > 0 {
		queuedActionMu.Lock()
		existing, exists := queuedActions[key]
		existingAction := action{IssuedAt: existing.issuedAt, ConfigRevision: existing.configRevision}
		if exists && compareActionGeneration(a, existingAction) == 0 {
			queuedActionMu.Unlock()
			logActionDuplicateSkip(a, key)
			// Heartbeat and SSE can carry the same action. Their dependent
			// Guard syncs must both wait for the one queued backend apply.
			return existing.done, false
		}
		if exists && compareActionGeneration(a, existingAction) < 0 {
			queuedActionMu.Unlock()
			return nil, false
		}
		queuedActions[key] = queuedActionReservation{
			issuedAt: a.IssuedAt, configRevision: a.ConfigRevision, forwardType: a.ForwardType, done: done,
		}
		queuedActionMu.Unlock()
	}
	return nil, true
}

func enqueueAction(cfg Config, a action) <-chan struct{} {
	done := make(chan struct{})
	if isOlderAction(a, true) {
		close(done)
		return done
	}
	if existing, reserved := reserveQueuedAction(a, done); !reserved {
		if existing != nil {
			return existing
		}
		close(done)
		return done
	}
	markRuntimeActionQueued()
	enqueueActionJob(actionJob{cfg: cfg, action: a, previousRuntime: captureLocalActionRuntimeSnapshot(a), done: done})
	return done
}

func desiredStateActions(state *desiredState) []action {
	if state == nil {
		return nil
	}
	return state.Actions
}

func syncDesiredState(cfg Config, state *desiredState) []<-chan struct{} {
	if state == nil || agentSuperseded.Load() {
		return nil
	}
	if !rememberDesiredStateReceived(state) {
		received, applied, receivedHash, _ := desiredRevisionSnapshot()
		if shouldLogAgentReport("desired-state-stale-skip", agentReportLogInterval) {
			logf("desired state stale snapshot skipped revision=%d hash=%s latestReceivedRevision=%d latestReceivedHash=%s appliedRevision=%d", state.ConfigRevision, compactLogField(state.ConfigHash, 80), received, compactLogField(receivedHash, 80), applied)
		}
		// Ask the next heartbeat for the current snapshot. This also repairs the
		// case where an older in-flight heartbeat completed after an SSE push.
		wakeHeartbeat()
		return nil
	}
	attachDesiredSharedFXPEntryGroups(state.Actions)
	wireGuardReplacementTunnels := desiredWireGuardReplacementTunnels(state.Actions)
	kernelSnapshot := newKernelForwardSnapshot()
	// Pre-populate the per-port readiness cache once for all gost/nginx actions in this
	// batch. Without this, canAdoptDesiredAction → desiredGostRuntimeReady calls
	// readLocalRuntimeReadiness() once per unique (port, protocol) pair — O(N) expensive
	// syscalls (ss -H -ltnup + systemctl + config parse) for N rules on first restart.
	primeActionServiceActivity(state.Actions)
	primeDesiredRuntimeReadyCacheForActions(state.Actions)
	desiredActionRecordMu.Lock()
	records := readDesiredActionRecordsLocked()
	done := make([]<-chan struct{}, 0, len(state.Actions))
	seen := map[string]bool{}
	pendingJobs := make([]actionJob, 0, len(state.Actions))
	adoptedStatusReports := make([]action, 0)
	retryQueued, retryDeferred, maxFailures := 0, 0, 0
	for _, a := range state.Actions {
		if a.IssuedAt <= 0 {
			a.IssuedAt = state.IssuedAt
		}
		// Record every generation, including actions adopted from an already
		// healthy local runtime. Legacy one-off actions arriving on the same
		// heartbeat must not bypass the revision ordering just because no worker
		// was needed for this desired action.
		isOlderAction(a, true)
		key := desiredActionKey(a)
		if key == "" {
			doneCh := make(chan struct{})
			pendingJobs = append(pendingJobs, actionJob{cfg: cfg, action: a, previousRuntime: captureLocalActionRuntimeSnapshot(a), done: doneCh})
			done = append(done, doneCh)
			continue
		}
		signature := desiredActionSignature(a)
		forceWireGuardReapply := desiredActionNeedsWireGuardReplacementReapply(a, wireGuardReplacementTunnels)
		seen[key] = true
		record, hasRecord := records[key]
		forceSchemaApply := desiredActionRecordForcesApply(record, hasRecord)
		if desiredActionRecordMatches(record, hasRecord, signature) {
			if record.Success {
				if !forceWireGuardReapply && desiredActionRecordConsistent(a, kernelSnapshot) {
					if shouldReportExistingDesiredActionStatus(a) {
						writeState(a)
						adoptedStatusReports = append(adoptedStatusReports, a)
					}
					continue
				}
				delete(records, key)
				if shouldLogAgentReport("desired-state-drift:"+key, agentReportLogInterval) {
					reason := "runtime-drift"
					if forceWireGuardReapply {
						reason = "wireguard-identity-replacement"
					}
					logf("desired state drift detected; reapply queued key=%s reason=%s %s", key, reason, actionLogSummary(a))
				}
			} else if !forceWireGuardReapply && time.Since(time.Unix(record.UpdatedAt, 0)) < desiredActionFailureRetryInterval {
				retryDeferred++
				continue
			}
		}
		if !forceSchemaApply && !forceWireGuardReapply && canAdoptDesiredAction(a, kernelSnapshot) {
			records[key] = newDesiredActionRecord(signature, true)
			rememberDesiredActionApplied(a)
			if shouldReportDesiredAdoptionStatus(a) {
				writeState(a)
				adoptedStatusReports = append(adoptedStatusReports, a)
			}
			continue
		}
		doneCh := make(chan struct{})
		if isOlderAction(a, true) {
			close(doneCh)
			continue
		}
		if existing, reserved := reserveQueuedAction(a, doneCh); !reserved {
			if existing != nil {
				done = append(done, existing)
			}
			continue
		}
		pendingJobs = append(pendingJobs, actionJob{
			cfg:              cfg,
			action:           a,
			previousRuntime:  captureLocalActionRuntimeSnapshot(a),
			done:             doneCh,
			desiredKey:       key,
			desiredSignature: signature,
		})
		if hasRecord && !record.Success && record.Signature == signature {
			retryQueued++
			if record.Failures > maxFailures {
				maxFailures = record.Failures
			}
		}
		done = append(done, doneCh)
	}
	for key := range records {
		if !seen[key] {
			delete(records, key)
		}
	}
	writeDesiredActionRecordsLocked(records)
	desiredActionRecordMu.Unlock()
	if (retryQueued > 0 || retryDeferred > 0) && shouldLogAgentReport("desired-action-retries", 5*time.Minute) {
		logf("desired action retry summary queued=%d cooldownDeferred=%d maxConsecutiveFailures=%d minRetryInterval=%s; unchanged healthy actions retained", retryQueued, retryDeferred, maxFailures, desiredActionFailureRetryInterval)
	}
	pendingJobs = prepareDesiredActionJobs(pendingJobs)
	if len(adoptedStatusReports) > 0 {
		go reportAdoptedDesiredActions(cfg, adoptedStatusReports)
	}
	for _, job := range pendingJobs {
		if isOlderAction(job.action, true) {
			releaseQueuedAction(job.action)
			finishUnqueuedActionJob(job)
			continue
		}
		if job.desiredKey == "" {
			if _, reserved := reserveQueuedAction(job.action, job.done); !reserved {
				finishUnqueuedActionJob(job)
				continue
			}
		}
		markRuntimeActionQueued()
		enqueueActionJob(job)
	}
	rememberDesiredStateAppliedAfterActions(state, done)
	scheduleAccessLimitMaintenance(state.Actions, done)
	return done
}

func desiredWireGuardReplacementTunnels(actions []action) map[int]bool {
	result := map[int]bool{}
	for _, a := range actions {
		if strings.TrimSpace(a.Op) != "apply" || !isWireGuardRuntimeAction(a) || a.TunnelID <= 0 || a.WireGuard == nil {
			continue
		}
		if wireGuardRuntimeIdentityReplacementRequired(a.TunnelID, a.WireGuard) {
			result[a.TunnelID] = true
		}
	}
	return result
}

func desiredActionNeedsWireGuardReplacementReapply(a action, replacementTunnels map[int]bool) bool {
	if len(replacementTunnels) == 0 || strings.TrimSpace(a.Op) != "apply" || a.Fxp == nil {
		return false
	}
	spec := normalizeFXPSpec(*a.Fxp)
	return spec.TransportVersion == forwardXWireGuardVersion && spec.TunnelID > 0 && replacementTunnels[spec.TunnelID]
}

func desiredStateActionRecordsApplied(state *desiredState) bool {
	if state == nil {
		return false
	}
	desiredActionRecordMu.Lock()
	defer desiredActionRecordMu.Unlock()
	records := readDesiredActionRecordsLocked()
	for _, a := range state.Actions {
		key := desiredActionKey(a)
		if key == "" {
			return false
		}
		record, ok := records[key]
		if !record.Success || !desiredActionRecordMatches(record, ok, desiredActionSignature(a)) {
			return false
		}
	}
	return true
}

func desiredActionRecordIsCurrent(a action) bool {
	key := desiredActionKey(a)
	signature := desiredActionSignature(a)
	if key == "" || signature == "" {
		return false
	}
	desiredActionRecordMu.Lock()
	defer desiredActionRecordMu.Unlock()
	records := readDesiredActionRecordsLocked()
	record, ok := records[key]
	return record.Success && desiredActionRecordMatches(record, ok, signature)
}

func rememberDesiredStateAppliedAfterActions(state *desiredState, done []<-chan struct{}) {
	if state == nil {
		return
	}
	snapshot := *state
	snapshot.Actions = append([]action(nil), state.Actions...)
	markApplied := func() {
		if desiredStateActionRecordsApplied(&snapshot) {
			rememberDesiredStateApplied(&snapshot)
		}
	}
	if len(done) == 0 {
		markApplied()
		return
	}
	go func() {
		for _, completed := range done {
			if completed != nil {
				<-completed
			}
		}
		markApplied()
	}()
}

func desiredActionRecordConsistent(a action, kernelSnapshot *kernelForwardSnapshot) bool {
	// A repeated removal can mean the prior ACK was lost or the listener
	// came back after a restart. Run the ownership checks and ACK it again.
	if a.Op == "remove" && a.RuleID > 0 && shouldReportActionStatus(a) {
		return false
	}
	if actionRequiresKernelForwardConsistency(a) {
		if kernelSnapshot == nil {
			kernelSnapshot = newKernelForwardSnapshot()
		}
		return kernelSnapshot.desiredActionConsistent(a)
	}
	if strings.TrimSpace(a.StatusType) == "runtime" {
		if isWireGuardRuntimeAction(a) {
			if a.Op == "remove" {
				return !wireGuardRuntimeReady(a.TunnelID, nil)
			}
			return wireGuardRuntimeReady(a.TunnelID, a.WireGuard)
		}
		return !a.ForceRuntimeSync && runtimeActionReady(a)
	}
	if strings.TrimSpace(a.Op) == "apply" {
		return canAdoptDesiredAction(a, kernelSnapshot)
	}
	return true
}

func reportAdoptedDesiredActions(cfg Config, actions []action) {
	for _, a := range actions {
		reportActionStatus(cfg, a, true, "local runtime already matches desired state")
	}
}

func shouldReportDesiredAdoptionStatus(a action) bool {
	return strings.TrimSpace(a.StatusType) != "runtime" && shouldReportActionStatus(a)
}

func shouldReportExistingDesiredActionStatus(a action) bool {
	return strings.TrimSpace(a.Op) == "apply" &&
		a.ReportStatus != nil &&
		*a.ReportStatus &&
		shouldReportDesiredAdoptionStatus(a)
}

func desiredActionKey(a action) string {
	statusType := strings.TrimSpace(a.StatusType)
	if statusType == "" {
		if a.RuleID > 0 {
			statusType = "rule"
		} else if a.TunnelID > 0 {
			statusType = "tunnel"
		}
	}
	if statusType == "runtime" {
		return "runtime:" + runtimeActionKey(a)
	}
	if statusType == "tunnel" && a.TunnelID > 0 {
		return fmt.Sprintf("tunnel:%d:%d:%s", a.TunnelID, a.SourcePort, a.ForwardType)
	}
	if a.RuleID > 0 {
		return fmt.Sprintf("rule:%d:%d:%d:%s", a.RuleID, a.TunnelID, a.SourcePort, a.ForwardType)
	}
	if a.SourcePort > 0 {
		return fmt.Sprintf("port:%d:%s", a.SourcePort, a.ForwardType)
	}
	return ""
}

func desiredActionSignature(a action) string {
	return actionCommandSignature(a)
}

func desiredActionRecordForcesApply(record desiredActionRecord, exists bool) bool {
	return exists && record.ApplySchema != currentDesiredActionApplySchema
}

func desiredActionRecordMatches(record desiredActionRecord, exists bool, signature string) bool {
	return exists &&
		record.ApplySchema == currentDesiredActionApplySchema &&
		record.Signature == signature
}

func newDesiredActionRecord(signature string, success bool) desiredActionRecord {
	return desiredActionRecord{
		Signature:   signature,
		Success:     success,
		UpdatedAt:   time.Now().Unix(),
		ApplySchema: currentDesiredActionApplySchema,
	}
}

func canAdoptDesiredAction(a action, snapshot *kernelForwardSnapshot) bool {
	if strings.TrimSpace(a.Op) != "apply" {
		return false
	}
	if strings.TrimSpace(a.StatusType) == "runtime" {
		return false
	}
	if a.SourcePort <= 0 {
		return false
	}
	port := fmt.Sprintf("%d", a.SourcePort)
	statusType := strings.TrimSpace(a.StatusType)
	if statusType == "tunnel" || (a.TunnelID > 0 && a.RuleID <= 0) {
		localTunnelID := readTunnelIDByPort(port)
		localForwardType := readTunnelForwardTypeByPort(port)
		return localTunnelID == a.TunnelID && desiredForwardTypeCompatible(localForwardType, a.ForwardType) && desiredActionReadyWithSnapshot(a, snapshot)
	}
	localRuleID := readRuleIDByPort(port)
	localForwardType := readForwardTypeByPort(port)
	localTunnelID := readRuleTunnelIDByPort(port)
	return localRuleID == a.RuleID && (localTunnelID <= 0 || localTunnelID == a.TunnelID) && desiredForwardTypeCompatible(localForwardType, a.ForwardType) && desiredActionReadyWithSnapshot(a, snapshot)
}

func desiredActionLocalRuntimeReady(a action) bool {
	return desiredActionReadyWithSnapshot(a, nil)
}

func desiredActionReadyWithSnapshot(a action, snapshot *kernelForwardSnapshot) bool {
	if a.KnownRunning {
		return desiredKnownRunningActionReady(a, snapshot)
	}
	checkedService := false
	if strings.TrimSpace(a.ServiceName) != "" {
		checkedService = true
		if !desiredManagedServiceReady(a, a.ServiceName, a.Unit) {
			return false
		}
	}
	if strings.TrimSpace(a.ServiceNameExtra) != "" {
		checkedService = true
		if !desiredManagedServiceReady(a, a.ServiceNameExtra, a.UnitExtra) {
			return false
		}
	}
	if a.Fxp != nil {
		checkedService = true
		if !fxpMatchesRunning(a.Fxp, a.FXPEntryGroup) {
			return false
		}
		if a.ForwardType == "forwardx" || a.ForwardType == "forwardx-tunnel" {
			return true
		}
	}
	if a.Failover != nil && a.Failover.Enabled {
		return false
	}
	forwardType := strings.TrimSpace(a.ForwardType)
	switch forwardType {
	case "realm", "socat":
		readiness := readLocalRuntimeReadinessCached()
		return managedRuleServiceListenReady(forwardType, a.SourcePort, a.Protocol, &readiness)
	case "iptables", "nftables":
		return snapshot.actionApplyReady(a)
	case "nginx", "nginx-tunnel", "nginx-tunnel-exit":
		return desiredNginxRuntimeReady(a.SourcePort, a.Protocol)
	case "forwardx-tunnel":
		// A multi-hop ForwardX first hop is represented by a passive marker;
		// there is intentionally no local FXP listener to probe.
		return true
	case "guard":
		return desiredGuardActionReady(a)
	case "gost", "forwardx", "gost-tunnel", "gost-tunnel-exit", "gost-tunnel-hop":
		return desiredGostRuntimeReady(a.SourcePort, a.Protocol, a.ForwardType)
	}
	return checkedService
}

func desiredGuardActionReady(a action) bool {
	readiness := readLocalRuntimeReadinessCached()
	return protocolGuardRuleStateReady(localRuleState{
		Port:        strconv.Itoa(a.SourcePort),
		RuleID:      a.RuleID,
		ForwardType: "guard",
		Protocol:    a.Protocol,
	}, &readiness)
}

func desiredKnownRunningActionReady(a action, snapshot *kernelForwardSnapshot) bool {
	if !desiredManagedServiceReady(a, a.ServiceName, a.Unit) {
		return false
	}
	if !desiredManagedServiceReady(a, a.ServiceNameExtra, a.UnitExtra) {
		return false
	}
	if a.Fxp != nil && !fxpMatchesRunning(a.Fxp, a.FXPEntryGroup) {
		return false
	}
	if a.Failover != nil && a.Failover.Enabled {
		return false
	}
	if a.Fxp != nil && (a.ForwardType == "forwardx" || a.ForwardType == "forwardx-tunnel") {
		return true
	}
	switch strings.TrimSpace(a.ForwardType) {
	case "realm", "socat":
		readiness := readLocalRuntimeReadinessCached()
		return managedRuleServiceListenReady(a.ForwardType, a.SourcePort, a.Protocol, &readiness)
	case "nginx", "nginx-tunnel", "nginx-tunnel-exit":
		return desiredNginxRuntimeReady(a.SourcePort, a.Protocol)
	case "iptables", "nftables":
		return snapshot.actionApplyReady(a)
	case "forwardx-tunnel":
		return true
	case "guard":
		return desiredGuardActionReady(a)
	case "gost", "forwardx", "gost-tunnel", "gost-tunnel-exit", "gost-tunnel-hop":
		return desiredGostRuntimeReady(a.SourcePort, a.Protocol, a.ForwardType)
	default:
		return true
	}
}

func desiredManagedServiceReady(a action, serviceName string, unit string) bool {
	serviceName = strings.TrimSpace(serviceName)
	if serviceName == "" {
		return true
	}
	if !managedServiceActive(serviceName) {
		if shouldLogAgentReport("desired-service-inactive:"+serviceName, agentReportLogInterval) {
			logf("desired service inactive; reapply needed service=%s %s", serviceName, actionLogSummary(a))
		}
		return false
	}
	if strings.TrimSpace(unit) == "" {
		return true
	}
	if usesRealmConfig(a) && !realmConfigMatches(a) {
		return false
	}
	if isSystemdHost() && (a.ForwardType == "realm" || a.ForwardType == "socat" || a.ForwardType == "guard") {
		raw, err := os.ReadFile("/etc/systemd/system/" + sanitizeServiceName(serviceName) + ".service")
		if err != nil || string(raw) != hardenManagedSystemdUnit(unit) {
			return false
		}
	}
	signature := managedServiceActionSignature(a, serviceName, unit)
	if !managedServiceSignatureMatches(serviceName, signature) {
		if shouldLogAgentReport("desired-service-signature-mismatch:"+serviceName, agentReportLogInterval) {
			logf("desired service signature mismatch; reapply needed service=%s %s", serviceName, actionLogSummary(a))
		}
		return false
	}
	return true
}

func desiredRuntimeServicesHealthy() bool {
	services := requiredRuntimeServicesFromLocalConfig()
	if len(services) == 0 {
		return false
	}
	for _, name := range services {
		if strings.HasPrefix(name, "mimic@") {
			if !mimicRuntimeServiceHealthy(name) {
				return false
			}
			continue
		}
		if !managedServiceActive(name) {
			if shouldLogAgentReport("desired-runtime-service-inactive:"+name, agentReportLogInterval) {
				logf("desired runtime service inactive service=%s", name)
			}
			return false
		}
	}
	return true
}

func desiredNginxRuntimeReady(port int, protocol string) bool {
	return cachedDesiredRuntimeReady(desiredNginxRuntimeReadyCache, port, protocol, func() bool {
		readiness := readLocalRuntimeReadinessCached()
		return port > 0 &&
			readiness.nginxReadyForPort(port, protocol)
	})
}

const (
	desiredGostMainRuntimeScope   = "gost-main"
	desiredGostTunnelRuntimeScope = "gost-tunnel"
)

func desiredGostRuntimeScope(forwardType string) string {
	switch strings.TrimSpace(forwardType) {
	case "gost-tunnel", "gost-tunnel-exit", "gost-tunnel-hop":
		return desiredGostTunnelRuntimeScope
	default:
		return desiredGostMainRuntimeScope
	}
}

func gostRuntimeListenProtocol(forwardType string, protocol string) string {
	switch strings.TrimSpace(forwardType) {
	case "gost-tunnel-exit", "gost-tunnel-hop":
		return "tcp"
	default:
		return normalizeRuntimeProtocol(protocol)
	}
}

func desiredGostRuntimeReady(port int, protocol string, forwardType string) bool {
	if port <= 0 {
		return false
	}
	protocol = gostRuntimeListenProtocol(forwardType, protocol)
	scope := desiredGostRuntimeScope(forwardType)
	return cachedDesiredRuntimeReady(desiredGostRuntimeReadyCache, port, protocol, func() bool {
		readiness := readLocalRuntimeReadinessCached()
		return readiness.gostReadyForPortInScope(port, protocol, scope)
	}, scope)
}

func cachedDesiredRuntimeReady(cache map[string]desiredRuntimeReadyCacheEntry, port int, protocol string, compute func() bool, scopes ...string) bool {
	if port <= 0 {
		return false
	}
	key := desiredRuntimeReadyCacheKey(port, protocol, scopes...)
	now := time.Now()
	desiredRuntimeReadyMu.Lock()
	if entry, ok := cache[key]; ok && now.Sub(entry.checkedAt) <= desiredRuntimeReadyCacheTTL {
		desiredRuntimeReadyMu.Unlock()
		return entry.value
	}
	desiredRuntimeReadyMu.Unlock()
	value := compute()
	desiredRuntimeReadyMu.Lock()
	cache[key] = desiredRuntimeReadyCacheEntry{value: value, checkedAt: now}
	if len(cache) > 2048 {
		for key, entry := range cache {
			if now.Sub(entry.checkedAt) > desiredRuntimeReadyCacheTTL {
				delete(cache, key)
			}
		}
	}
	desiredRuntimeReadyMu.Unlock()
	return value
}

func desiredRuntimeReadyCacheKey(port int, protocol string, scopes ...string) string {
	scope := ""
	if len(scopes) > 0 {
		scope = strings.TrimSpace(scopes[0])
	}
	if scope != "" {
		return fmt.Sprintf("%s:%d:%s", scope, port, normalizeRuntimeProtocol(protocol))
	}
	return fmt.Sprintf("%d:%s", port, normalizeRuntimeProtocol(protocol))
}

// primeDesiredRuntimeReadyCacheForActions computes readLocalRuntimeReadiness() once
// and pre-populates the per-(port,protocol) cache for every gost/nginx action in the
// batch. Without this, a host with N rules would call readLocalRuntimeReadiness() N
// times during the adoption check loop in syncDesiredState, each time running
// ss -H -ltnup + systemctl is-active + config JSON parse — O(N) expensive syscalls
// that add 10-30 seconds for 500+ rules on the first heartbeat after Agent restart.
func primeDesiredRuntimeReadyCacheForActions(actions []action) {
	type portKey struct {
		port  int
		proto string
		ft    string
		scope string
	}
	unique := map[portKey]struct{}{}
	for _, a := range actions {
		if a.SourcePort <= 0 {
			continue
		}
		ft := strings.TrimSpace(a.ForwardType)
		switch ft {
		case "gost", "forwardx", "gost-tunnel", "gost-tunnel-exit", "gost-tunnel-hop", "guard",
			"nginx", "nginx-tunnel", "nginx-tunnel-exit":
			scope := ""
			if ft != "nginx" && ft != "nginx-tunnel" && ft != "nginx-tunnel-exit" {
				scope = desiredGostRuntimeScope(ft)
			}
			unique[portKey{a.SourcePort, gostRuntimeListenProtocol(ft, a.Protocol), ft, scope}] = struct{}{}
		}
	}
	if len(unique) == 0 {
		return
	}
	// Filter to only uncached keys — skip work we already know.
	needCompute := make([]portKey, 0, len(unique))
	desiredRuntimeReadyMu.Lock()
	now := time.Now()
	for pk := range unique {
		key := desiredRuntimeReadyCacheKey(pk.port, pk.proto, pk.scope)
		var cache map[string]desiredRuntimeReadyCacheEntry
		switch pk.ft {
		case "gost", "forwardx", "gost-tunnel", "gost-tunnel-exit", "gost-tunnel-hop", "guard":
			cache = desiredGostRuntimeReadyCache
		default:
			cache = desiredNginxRuntimeReadyCache
		}
		if entry, ok := cache[key]; !ok || now.Sub(entry.checkedAt) > desiredRuntimeReadyCacheTTL {
			needCompute = append(needCompute, pk)
		}
	}
	desiredRuntimeReadyMu.Unlock()
	if len(needCompute) == 0 {
		return
	}

	// Single shared readiness snapshot — one ss + one systemctl call for the whole batch.
	// All compute below is pure in-memory; no IO while holding the cache mutex.
	// 使用跨心跳缓存，避免在快速 SSE 唤醒窗口内重复执行 ss/systemctl。
	readiness := readLocalRuntimeReadinessCached()

	type result struct {
		key   string
		value bool
		cache *map[string]desiredRuntimeReadyCacheEntry
	}
	results := make([]result, 0, len(needCompute))
	for _, pk := range needCompute {
		key := desiredRuntimeReadyCacheKey(pk.port, pk.proto, pk.scope)
		var ready bool
		var target *map[string]desiredRuntimeReadyCacheEntry
		switch pk.ft {
		case "gost", "forwardx", "gost-tunnel", "gost-tunnel-exit", "gost-tunnel-hop", "guard":
			target = &desiredGostRuntimeReadyCache
			ready = readiness.gostReadyForPortInScope(pk.port, pk.proto, pk.scope)
		default: // nginx family
			target = &desiredNginxRuntimeReadyCache
			ready = readiness.nginxReadyForPort(pk.port, pk.proto)
		}
		results = append(results, result{key, ready, target})
	}

	// Write all results in one lock window.
	now = time.Now()
	desiredRuntimeReadyMu.Lock()
	for _, r := range results {
		(*r.cache)[r.key] = desiredRuntimeReadyCacheEntry{value: r.value, checkedAt: now}
	}
	desiredRuntimeReadyMu.Unlock()
}

func desiredRuntimeConfigUsesPort(port int) bool {
	if port <= 0 {
		return false
	}
	for _, item := range managedRuntimeConfigs() {
		if managedRuntimeConfigUsesPort(item.path, port) {
			return true
		}
	}
	return false
}

func desiredForwardTypeCompatible(local string, desired string) bool {
	local = strings.TrimSpace(local)
	desired = strings.TrimSpace(desired)
	if local == "" || desired == "" {
		return false
	}
	if local == desired {
		return true
	}
	if local == "gost" && (desired == "forwardx" || desired == "nginx-tunnel") {
		return true
	}
	if local == "guard" && desired == "guard" {
		return true
	}
	return false
}

// ensureDesiredActionRecordsLoadedLocked 在持有 desiredActionRecordMu 的情况下
// 从磁盘加载记录到内存缓存（仅首次调用执行 I/O）。
func ensureDesiredActionRecordsLoadedLocked() {
	if desiredActionRecordsLoaded {
		return
	}
	records := map[string]desiredActionRecord{}
	raw, err := os.ReadFile(desiredStateRecordPath)
	if err == nil && len(raw) > 0 {
		_ = json.Unmarshal(raw, &records)
	}
	desiredActionRecordsMem = records
	desiredActionRecordsLoaded = true
}

// readDesiredActionRecordsLocked 返回内存缓存的深拷贝（调用方持有 desiredActionRecordMu）。
func readDesiredActionRecordsLocked() map[string]desiredActionRecord {
	ensureDesiredActionRecordsLoadedLocked()
	out := make(map[string]desiredActionRecord, len(desiredActionRecordsMem))
	for k, v := range desiredActionRecordsMem {
		out[k] = v
	}
	return out
}

// writeDesiredActionRecordsLocked 将 records 写入内存缓存并通知 flusher 落盘
// （调用方持有 desiredActionRecordMu，不做磁盘 I/O）。
func writeDesiredActionRecordsLocked(records map[string]desiredActionRecord) {
	desiredActionRecordsMem = records
	desiredActionRecordsLoaded = true
	markDesiredActionRecordsDirtyLocked()
}

func markDesiredActionRecordsDirtyLocked() {
	desiredActionRecordsRevision++
	desiredActionRecordsDirty.Store(true)
	select {
	case desiredActionFlushCh <- struct{}{}:
	default:
	}
}

// flushDesiredActionRecordsToDisk writes records atomically and returns errors so
// the background flusher can retain the dirty state and retry.
func flushDesiredActionRecordsToDisk(records map[string]desiredActionRecord) error {
	if err := os.MkdirAll("/var/lib/forwardx-agent", 0755); err != nil {
		return err
	}
	raw, err := json.Marshal(records)
	if err != nil {
		return err
	}
	tmpPath := desiredStateRecordPath + ".tmp"
	if err := os.WriteFile(tmpPath, raw, 0644); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, desiredStateRecordPath); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}

const desiredActionFlushDebounce = 250 * time.Millisecond
const desiredActionFlushMaxDelay = 5 * time.Second

func flushDesiredActionRecordsOnce() {
	desiredActionRecordMu.Lock()
	ensureDesiredActionRecordsLoadedLocked()
	if !desiredActionRecordsDirty.Load() {
		desiredActionRecordMu.Unlock()
		return
	}
	revision := desiredActionRecordsRevision
	snapshot := make(map[string]desiredActionRecord, len(desiredActionRecordsMem))
	for key, value := range desiredActionRecordsMem {
		snapshot[key] = value
	}
	desiredActionRecordMu.Unlock()

	err := writeDesiredActionRecordsSnapshot(snapshot)
	desiredActionRecordMu.Lock()
	if err == nil && desiredActionRecordsRevision == revision {
		desiredActionRecordsDirty.Store(false)
	}
	stillDirty := desiredActionRecordsDirty.Load()
	desiredActionRecordMu.Unlock()
	if err != nil && shouldLogAgentReport("desired-state-record-flush", agentReportLogInterval) {
		logf("desired state record flush failed: %v", err)
	}
	if stillDirty {
		select {
		case desiredActionFlushCh <- struct{}{}:
		default:
		}
	}
}

// startDesiredActionRecordsFlusher batches completion bursts into one snapshot
// write. The max-delay ticker also retries failed writes.
func startDesiredActionRecordsFlusher() {
	go func() {
		ticker := time.NewTicker(desiredActionFlushMaxDelay)
		defer ticker.Stop()
		var timer *time.Timer
		var timerCh <-chan time.Time
		resetTimer := func() {
			if timer == nil {
				timer = time.NewTimer(desiredActionFlushDebounce)
			} else {
				if !timer.Stop() {
					select {
					case <-timer.C:
					default:
					}
				}
				timer.Reset(desiredActionFlushDebounce)
			}
			timerCh = timer.C
		}
		for {
			select {
			case <-desiredActionFlushCh:
				resetTimer()
			case <-timerCh:
				timerCh = nil
				flushDesiredActionRecordsOnce()
			case <-ticker.C:
				flushDesiredActionRecordsOnce()
			}
		}
	}()
}

// rememberDesiredActionResult 更新内存缓存中的单条记录（无磁盘 I/O）。
// 后台 flusher 会在 ≤5s 内将变更落盘。
func rememberDesiredActionResult(key string, signature string, ok bool) {
	desiredActionRecordMu.Lock()
	ensureDesiredActionRecordsLoadedLocked()
	record := newDesiredActionRecord(signature, ok)
	previous, exists := desiredActionRecordsMem[key]
	recovered := ok && desiredActionRecordMatches(previous, exists, signature) && !previous.Success
	if !ok {
		record.Failures = 1
		if desiredActionRecordMatches(previous, exists, signature) && !previous.Success {
			record.Failures = previous.Failures + 1
			if record.Failures > 1000000 {
				record.Failures = 1000000
			}
		}
	}
	desiredActionRecordsMem[key] = record
	markDesiredActionRecordsDirtyLocked()
	desiredActionRecordMu.Unlock()
	if recovered && shouldLogAgentReport("desired-action-recovered:"+key, 5*time.Minute) {
		logf("desired action recovered key=%s previousConsecutiveFailures=%d; retry state cleared", key, previous.Failures)
	}
}

func resetDesiredActionRecordsAfterAgentUpgrade() {
	desiredActionRecordMu.Lock()
	defer desiredActionRecordMu.Unlock()
	_ = os.MkdirAll("/var/lib/forwardx-agent", 0755)
	raw, err := os.ReadFile(desiredStateVersionPath)
	previous := strings.TrimSpace(string(raw))
	if previous == "" {
		logf("agent desired state version initialized; preserving local retry records")
	} else if previous != Version {
		ensureDesiredActionRecordsLoadedLocked()
		removedFailures := 0
		for key, record := range desiredActionRecordsMem {
			if record.Success {
				continue
			}
			delete(desiredActionRecordsMem, key)
			removedFailures++
		}
		if removedFailures > 0 {
			markDesiredActionRecordsDirtyLocked()
		}
		logf("agent version changed from %s to %s; preserved successful desired state records and released failed retries=%d", previous, Version, removedFailures)
	}
	if err != nil || previous != Version {
		_ = os.WriteFile(desiredStateVersionPath, []byte(Version+"\n"), 0644)
	}
}

func enqueueActionJob(job actionJob) {
	if job.enqueuedAt.IsZero() {
		job.enqueuedAt = time.Now()
	}
	if job.protectedPort == "" {
		job.protectedPort = protectActionPort(actionProtectedPort(job.action))
	}
	pending := atomic.LoadInt64(&actionPendingCount)
	if pending >= actionQueueBacklogLogThreshold && shouldLogAgentReport("action-queue-backlog", agentReportLogInterval) {
		logf("action queue backlog pendingActions=%d queued=%d ingress=%d capacity=%d next=%s", pending, len(actionQueue), actionIngress.len(), actionQueueCapacity, actionLogSummary(job.action))
	}
	if actionIngress.len() >= actionIngressCapacity && shouldLogAgentReport("action-ingress-capacity", agentReportLogInterval) {
		logf("action ingress at capacity ingress=%d capacity=%d workerQueue=%d; independent new actions wait for space, pending keys still coalesce", actionIngress.len(), actionIngressCapacity, len(actionQueue))
	}
	depth, replaced := actionIngress.push(job)
	if replaced != nil {
		finishActionJob(*replaced)
	}
	select {
	case actionIngressWakeCh <- struct{}{}:
	default:
	}
	select {
	case actionWorkerScaleCh <- struct{}{}:
	default:
	}
	if depth >= actionQueueCapacity && shouldLogAgentReport("action-ingress-backlog", agentReportLogInterval) {
		logf("action ingress backlog pendingActions=%d ingress=%d capacity=%d workerQueue=%d; ingress is bounded with producer backpressure", atomic.LoadInt64(&actionPendingCount), depth, actionIngressCapacity, len(actionQueue))
	}
}

func actionWorker() {
	baseWorkers := actionWorkerBaseConcurrency
	if baseWorkers < 1 {
		baseWorkers = 1
	}
	if baseWorkers > actionWorkerConcurrency {
		baseWorkers = actionWorkerConcurrency
	}
	go actionDispatcherLoop()
	startActionWorkerLoops(baseWorkers)
	go actionWorkerScaler()
}

func actionDispatcherLoop() {
	for {
		job, ok := actionIngress.pop()
		if !ok {
			<-actionIngressWakeCh
			continue
		}
		if isOlderAction(job.action, false) {
			finishActionJob(*job)
			continue
		}
		actionQueue <- job
	}
}

func finishActionJob(job actionJob) {
	finishActionJobOutcome(job, true)
}

func finishUnqueuedActionJob(job actionJob) {
	finishActionJobOutcome(job, false)
}

func finishActionJobOutcome(job actionJob, releasePending bool) {
	finalize := func() {
		ok := resolveFinalActionJobOutcome(job)
		job.result.complete(ok)
		if job.done != nil {
			close(job.done)
		}
		if !releasePending {
			return
		}
		releaseProtectedActionPort(job.protectedPort)
		releaseQueuedAction(job.action)
		if atomic.AddInt64(&actionPendingCount, -1) == 0 {
			if agentMetricsForceTCPing.Load() {
				wakeAgentMetricsScheduler()
			}
			wakeHeartbeat()
		}
	}
	if !job.resultReady && (len(job.prerequisites) > 0 || len(job.resultPrereqs) > 0) {
		go finalize()
		return
	}
	finalize()
}

func resolveFinalActionJobOutcome(job actionJob) bool {
	prerequisitesOK := true
	for _, prerequisite := range job.prerequisites {
		if prerequisite != nil {
			<-prerequisite
		}
	}
	for _, prerequisite := range job.resultPrereqs {
		if !prerequisite.wait() {
			prerequisitesOK = false
		}
	}

	ok := job.resultReady && job.resultOK && prerequisitesOK
	if !job.resultReady && prerequisitesOK && !isOlderAction(job.action, false) &&
		sharedRuntimeOwnsDesiredActionListener(job.action) && desiredActionLocalRuntimeReady(job.action) {
		ok = true
		logf("action completion adopted ready shared runtime %s", actionLogSummary(job.action))
	}

	// Resolve shared-runtime transactions before the old FXP snapshot. On
	// failure this first releases the replacement listener, so restoring FXP
	// cannot race a still-running Nginx or Gost process for the same port.
	for _, prerequisite := range job.resultPrereqs {
		prerequisite.resolveDependent(ok)
	}
	resolveActionJobHandoffResult(job, ok)
	return ok
}

func resolveActionJobHandoffResult(job actionJob, ok bool) {
	state := job.previousRuntime.handoffState
	if state == nil || job.action.HandoffOnly {
		return
	}
	if !ok {
		finalizeActionHandoffState(job.action, state, actionHandoffRollback)
		return
	}
	if job.action.Fxp != nil {
		// A successful FXP apply has already persisted the new generation.
		// Do not rewrite it from the old handoff snapshot.
		finalizeActionHandoffState(job.action, state, actionHandoffFinish)
		return
	}
	finalizeActionHandoffState(job.action, state, actionHandoffCommit)
}

func resolveActionJobPrerequisites(job actionJob, ok bool) {
	resolve := func() {
		for _, prerequisite := range job.resultPrereqs {
			prerequisite.wait()
			prerequisite.resolveDependent(ok)
		}
	}
	if !job.resultReady && len(job.resultPrereqs) > 0 {
		go resolve()
		return
	}
	resolve()
}

func resolveActionJobHandoff(job actionJob, ok bool) {
	state := job.previousRuntime.handoffState
	if state == nil || job.action.HandoffOnly {
		return
	}
	if job.resultReady {
		if ok {
			if job.action.Fxp != nil {
				// A successful FXP apply has already persisted the new generation.
				// Do not rewrite it from the old handoff snapshot.
				finalizeActionHandoffState(job.action, state, actionHandoffFinish)
			} else {
				finalizeActionHandoffState(job.action, state, actionHandoffCommit)
			}
		} else {
			finalizeActionHandoffState(job.action, state, actionHandoffRollback)
		}
		return
	}
	go func() {
		prerequisitesOK := true
		for _, prerequisite := range job.resultPrereqs {
			if !prerequisite.wait() {
				prerequisitesOK = false
			}
		}
		if prerequisitesOK && sharedRuntimeOwnsDesiredActionListener(job.action) && desiredActionLocalRuntimeReady(job.action) {
			finalizeActionHandoffState(job.action, state, actionHandoffCommit)
			return
		}
		finalizeActionHandoffState(job.action, state, actionHandoffRollback)
	}()
}

type actionHandoffFinalization uint8

const (
	actionHandoffCommit actionHandoffFinalization = iota
	actionHandoffFinish
	actionHandoffRollback
)

func finalizeActionHandoffState(guard action, state *actionHandoffState, finalization actionHandoffFinalization) bool {
	if state == nil {
		return false
	}
	if state.handoffBatch() != nil {
		finalizeActionHandoffStateUnlocked(state, finalization)
		return true
	}

	unlock := acquireActionSerialLocks(actionSerialKeys(guard))
	if unlock != nil {
		defer unlock()
	}
	if isOlderAction(guard, false) {
		state.cancel()
		logf("runtime handoff finalization cancelled by newer desired state %s", actionLogSummary(guard))
		return false
	}
	finalizeActionHandoffStateUnlocked(state, finalization)
	return true
}

func finalizeActionHandoffStateUnlocked(state *actionHandoffState, finalization actionHandoffFinalization) {
	switch finalization {
	case actionHandoffCommit:
		state.runCommit()
	case actionHandoffFinish:
		state.finish()
	case actionHandoffRollback:
		state.runRollback()
	}
}

func sharedRuntimeOwnsDesiredActionListener(a action) bool {
	return a.Fxp == nil && sharedRuntimeOwnerForAction(a) != ""
}

func startActionWorkerLoops(count int) {
	for i := 0; i < count; i++ {
		workerID := int(atomic.AddInt64(&actionWorkerStartedCount, 1))
		go actionWorkerLoop(workerID)
	}
}

func actionWorkerScaler() {
	for range actionWorkerScaleCh {
		pending := atomic.LoadInt64(&actionPendingCount)
		started := atomic.LoadInt64(&actionWorkerStartedCount)
		if pending <= started || started >= int64(actionWorkerConcurrency) {
			continue
		}
		target := pending
		if target < int64(actionWorkerBaseConcurrency) {
			target = int64(actionWorkerBaseConcurrency)
		}
		if target > int64(actionWorkerConcurrency) {
			target = int64(actionWorkerConcurrency)
		}
		if add := int(target - started); add > 0 {
			startActionWorkerLoops(add)
			logf("action workers scaled pendingActions=%d workers=%d/%d", pending, target, actionWorkerConcurrency)
		}
	}
}

func actionWorkerLoop(workerID int) {
	for queued := range actionQueue {
		job := *queued
		func() {
			if !job.enqueuedAt.IsZero() {
				waited := time.Since(job.enqueuedAt)
				if waited >= actionQueueSlowWaitThreshold && shouldLogAgentReport("action-queue-wait-slow", agentReportLogInterval) {
					logf("action queue wait slow worker=%d waited=%s pendingActions=%d queued=%d %s", workerID, waited.Round(time.Millisecond), atomic.LoadInt64(&actionPendingCount), len(actionQueue), actionLogSummary(job.action))
				}
			}
			defer func() { finishActionJob(job) }()
			if agentSuperseded.Load() {
				return
			}
			if isOlderAction(job.action, false) {
				return
			}
			if !waitForActionPrerequisites(job) {
				logf("action prerequisite failed; skipping %s", actionLogSummary(job.action))
				return
			}
			if isOlderAction(job.action, false) {
				return
			}
			releaseRuntimeGate := acquireSharedRuntimeSyncGate(job.action)
			if releaseRuntimeGate != nil {
				var releaseOnce sync.Once
				release := releaseRuntimeGate
				releaseRuntimeGate = func() { releaseOnce.Do(release) }
				defer releaseRuntimeGate()
			}
			job.action.deferAccessLock = canDeferAccessLock(job.action)
			unlock, current := acquireCurrentActionSerialLocks(job.action)
			if !current {
				return
			}
			if unlock != nil {
				defer unlock()
			}
			if !waitForDesiredFXPActionQuietPeriod(job.action) {
				return
			}
			started := time.Now()
			ok := handleActionJobWithRuntimeSnapshot(job.cfg, job.action, releaseRuntimeGate, &job.previousRuntime, job.result)
			job.resultOK = ok
			job.resultReady = true
			if ok {
				rememberDesiredActionApplied(job.action)
			}
			elapsed := time.Since(started)
			if elapsed >= actionSlowHandleThreshold && shouldLogAgentReport("action-handle-slow:"+actionDiagnosticKey(job.action), agentReportLogInterval) {
				logf("action handle slow worker=%d duration=%s ok=%v pendingActions=%d queued=%d %s", workerID, elapsed.Round(time.Millisecond), ok, atomic.LoadInt64(&actionPendingCount), len(actionQueue), actionLogSummary(job.action))
			}
			if !ok && !agentSuperseded.Load() && shouldLogAgentReport("action-handle-failed:"+actionDiagnosticKey(job.action), agentReportLogInterval) {
				logf("action handle failed worker=%d duration=%s pendingActions=%d queued=%d %s", workerID, elapsed.Round(time.Millisecond), atomic.LoadInt64(&actionPendingCount), len(actionQueue), actionLogSummary(job.action))
			}
			if job.desiredKey != "" && job.desiredSignature != "" {
				rememberDesiredActionResult(job.desiredKey, job.desiredSignature, ok)
			}
		}()
	}
}

func isSharedRuntimeSyncAction(a action) bool {
	if strings.TrimSpace(a.StatusType) != "runtime" {
		return false
	}
	switch strings.TrimSpace(a.ForwardType) {
	case "gost-runtime-sync", "nginx-runtime-sync", "forwardx-wireguard":
		return true
	default:
		return false
	}
}

// Shared runtime configs own many ports at once. Apply those configs as a short
// batch phase before per-port work, then retain normal parallelism for all ports.
func prepareDesiredActionJobs(jobs []actionJob) []actionJob {
	return prepareDesiredActionJobsWithOwnerResolver(jobs, localForwardTypeForAction)
}

func prepareDesiredActionJobsWithOwnerResolver(jobs []actionJob, resolveOwner func(action) string) []actionJob {
	if len(jobs) < 2 {
		return jobs
	}
	sharedRuntimeJobs := make([]actionJob, 0, 2)
	remainingJobs := make([]actionJob, 0, len(jobs))
	for _, job := range jobs {
		if isSharedRuntimeSyncAction(job.action) {
			if job.result == nil {
				job.result = newActionJobResult()
			}
			sharedRuntimeJobs = append(sharedRuntimeJobs, job)
			continue
		}
		remainingJobs = append(remainingJobs, job)
	}
	if len(sharedRuntimeJobs) == 0 {
		return jobs
	}
	previousForwardTypes := make([]string, len(remainingJobs))
	sharedRuntimeTransitions := map[string]map[string]bool{}
	for remainingIndex := range remainingJobs {
		job := &remainingJobs[remainingIndex]
		previousForwardType := strings.TrimSpace(job.previousRuntime.forwardType)
		if previousForwardType == "" && resolveOwner != nil {
			previousForwardType = resolveOwner(job.action)
		}
		previousForwardTypes[remainingIndex] = previousForwardType
		if !actionJobNeedsPreRuntimeHandoff(*job) {
			continue
		}
		previousOwner := sharedRuntimeOwnerForForwardType(previousForwardType)
		desiredOwner := sharedRuntimeOwnerForAction(job.action)
		if previousOwner == "" || desiredOwner == "" || previousOwner == desiredOwner {
			continue
		}
		if sharedRuntimeTransitions[previousOwner] == nil {
			sharedRuntimeTransitions[previousOwner] = map[string]bool{}
		}
		sharedRuntimeTransitions[previousOwner][desiredOwner] = true
	}
	handoffJobs := make([]actionJob, 0)
	handoffBatches := map[string]*actionHandoffBatch{}
	// Starting any entry member applies the complete shared FXP group. A sibling
	// must therefore wait for the old shared owners of every incoming member,
	// otherwise it can hold the group lock while a handoff waits to free a port.
	groupRuntimeDependencies := map[string]map[int]bool{}
	for index, job := range remainingJobs {
		if job.action.Op != "apply" || job.action.Fxp == nil || !isSharedFXPEntry(*job.action.Fxp) {
			continue
		}
		key := fxpEntryGroupKey(job.action.Fxp.TransportVersion, job.action.Fxp.TunnelID)
		if groupRuntimeDependencies[key] == nil {
			groupRuntimeDependencies[key] = map[int]bool{}
		}
		for runtimeIndex, runtimeJob := range sharedRuntimeJobs {
			if sharedRuntimeActionRequiredBy(runtimeJob.action, job.action, previousForwardTypes[index]) {
				groupRuntimeDependencies[key][runtimeIndex] = true
			}
		}
	}
	for remainingIndex := range remainingJobs {
		job := &remainingJobs[remainingIndex]
		previousForwardType := previousForwardTypes[remainingIndex]
		var groupDependencies map[int]bool
		if job.action.Op == "apply" && job.action.Fxp != nil && isSharedFXPEntry(*job.action.Fxp) {
			groupDependencies = groupRuntimeDependencies[fxpEntryGroupKey(job.action.Fxp.TransportVersion, job.action.Fxp.TunnelID)]
		}
		relevantRuntimeIndexes := make([]int, 0, len(sharedRuntimeJobs))
		for runtimeIndex := range sharedRuntimeJobs {
			if groupDependencies[runtimeIndex] || sharedRuntimeActionRequiredBy(sharedRuntimeJobs[runtimeIndex].action, job.action, previousForwardType) {
				relevantRuntimeIndexes = append(relevantRuntimeIndexes, runtimeIndex)
			}
		}
		if len(relevantRuntimeIndexes) == 0 {
			continue
		}
		for _, runtimeIndex := range relevantRuntimeIndexes {
			runtimeJob := &sharedRuntimeJobs[runtimeIndex]
			if runtimeJob.done != nil {
				job.prerequisites = append(job.prerequisites, runtimeJob.done)
			}
			job.resultPrereqs = append(job.resultPrereqs, runtimeJob.result)
			runtimeJob.result.addDependent()
		}
		if !actionJobNeedsPreRuntimeHandoff(*job) {
			continue
		}
		if batchKey := fxpEntryGroupHandoffBatchKey(*job); batchKey != "" {
			batch := handoffBatches[batchKey]
			if batch == nil {
				batch = newActionHandoffBatch()
				handoffBatches[batchKey] = batch
			}
			batch.addParticipant(job.action)
			protocol := "both"
			if job.previousRuntime.hasProtocol {
				protocol = job.previousRuntime.protocol
			}
			batch.registerSelector(fxpRuntimeSelector{
				role:       "entry",
				tunnelID:   job.previousRuntime.tunnelID,
				ruleID:     job.previousRuntime.ruleID,
				listenPort: job.action.SourcePort,
				protocol:   protocol,
			})
			job.previousRuntime.handoffState.attachBatch(batch)
		}
		result := newActionJobResult()
		handoffAction := job.action
		handoffAction.HandoffOnly = true
		handoffJobs = append(handoffJobs, actionJob{
			cfg:             job.cfg,
			action:          handoffAction,
			previousRuntime: job.previousRuntime,
			done:            make(chan struct{}),
			result:          result,
		})
		for _, runtimeIndex := range relevantRuntimeIndexes {
			sharedRuntimeJobs[runtimeIndex].resultPrereqs = append(sharedRuntimeJobs[runtimeIndex].resultPrereqs, result)
			result.addDependent()
		}
		// A successful shared-runtime phase only makes the target runnable. Keep
		// the old FXP recovery snapshot until the concrete per-port target has
		// either succeeded or independently proven its listener ready.
		handoffGuard := job.action
		handoffState := job.previousRuntime.handoffState
		result.setFinalizers(nil, func() {
			finalizeActionHandoffState(handoffGuard, handoffState, actionHandoffRollback)
		})
	}
	linkOneWaySharedRuntimeTransitions(sharedRuntimeJobs, sharedRuntimeTransitions)
	ordered := make([]actionJob, 0, len(handoffJobs)+len(sharedRuntimeJobs)+len(remainingJobs))
	ordered = append(ordered, handoffJobs...)
	ordered = append(ordered, sharedRuntimeJobs...)
	return append(ordered, remainingJobs...)
}

// A one-way shared-runtime owner change must remove the old owner's desired
// config before the new owner starts. For a simultaneous swap in both
// directions, both handoff jobs stop their old processes first, so the runtime
// jobs can synchronize in parallel without introducing a dependency cycle.
func linkOneWaySharedRuntimeTransitions(runtimeJobs []actionJob, transitions map[string]map[string]bool) {
	indexes := map[string]int{}
	for index := range runtimeJobs {
		indexes[strings.TrimSpace(runtimeJobs[index].action.ForwardType)] = index
	}
	for previousOwner, desiredOwners := range transitions {
		previousIndex, previousExists := indexes[previousOwner]
		if !previousExists {
			continue
		}
		for desiredOwner := range desiredOwners {
			desiredIndex, desiredExists := indexes[desiredOwner]
			if !desiredExists || desiredIndex == previousIndex || transitions[desiredOwner][previousOwner] {
				continue
			}
			previousJob := &runtimeJobs[previousIndex]
			desiredJob := &runtimeJobs[desiredIndex]
			if previousJob.done != nil && !actionJobHasDonePrerequisite(*desiredJob, previousJob.done) {
				desiredJob.prerequisites = append(desiredJob.prerequisites, previousJob.done)
			}
			if previousJob.result != nil && !actionJobHasResultPrerequisite(*desiredJob, previousJob.result) {
				desiredJob.resultPrereqs = append(desiredJob.resultPrereqs, previousJob.result)
				previousJob.result.addDependent()
			}
		}
	}
}

func actionJobHasDonePrerequisite(job actionJob, prerequisite <-chan struct{}) bool {
	for _, existing := range job.prerequisites {
		if existing == prerequisite {
			return true
		}
	}
	return false
}

func actionJobHasResultPrerequisite(job actionJob, prerequisite *actionJobResult) bool {
	for _, existing := range job.resultPrereqs {
		if existing == prerequisite {
			return true
		}
	}
	return false
}

func actionJobNeedsPreRuntimeHandoff(job actionJob) bool {
	return actionJobNeedsPreRuntimeHandoffWithListenerProbe(job, func(a action) bool {
		return !desiredActionLocalRuntimeReady(a) && unknownManagedListenerCleanupNeeded(a.SourcePort, a.Protocol)
	})
}

func actionJobNeedsPreRuntimeHandoffWithListenerProbe(job actionJob, needsCleanup func(action) bool) bool {
	a := job.action
	if strings.TrimSpace(a.Op) != "apply" || !actionNeedsSharedRuntimePhase(a) || !validActionPort(a.SourcePort) {
		return false
	}
	// A shared FXP process already owns this member. Its port is expected to be
	// busy, so treating that socket as an unknown listener creates a destructive
	// handoff job which restarts the whole sibling group.
	if runningFXPListenerCanPreserve(a) {
		return false
	}
	if a.Fxp != nil && fxpMatchesRunning(a.Fxp, a.FXPEntryGroup) {
		// The FXP process already owns the requested listener and matches the
		// complete desired config. A busy port here is healthy, not an orphan.
		return false
	}
	// Missing/stale markers must not defer cleanup until after the shared
	// runtime binds its ports. That phase cannot succeed while an orphaned
	// managed Realm/Socat/FXP listener still owns the requested protocol lane.
	if sharedRuntimeOwnsDesiredActionListener(a) && needsCleanup != nil && needsCleanup(a) {
		return true
	}
	previous := job.previousRuntime
	if !previous.valid {
		return actionNeedsPreRuntimeHandoff(a)
	}
	if previous.tunnel {
		return tunnelActionNeedsPreRuntimeHandoff(a, previous.tunnelID, previous.forwardType)
	}
	return ruleActionNeedsPreRuntimeHandoff(
		a,
		previous.ruleID,
		previous.forwardType,
		previous.tunnelID,
		previous.protocol,
		previous.hasProtocol,
	)
}

func fxpEntryGroupHandoffBatchKey(job actionJob) string {
	previous := job.previousRuntime
	if !sharedRuntimeOwnsDesiredActionListener(job.action) || !previous.valid || previous.tunnel ||
		previous.handoffState == nil || strings.TrimSpace(previous.forwardType) != "forwardx" || previous.ruleID <= 0 || previous.tunnelID <= 0 {
		return ""
	}
	return fmt.Sprintf("entry:%d", previous.tunnelID)
}

func localForwardTypeForAction(a action) string {
	snapshot := captureLocalActionRuntimeSnapshot(a)
	forwardType := strings.TrimSpace(snapshot.forwardType)
	if !snapshot.valid || forwardType == "" {
		if sharedRuntimeOwnsDesiredActionListener(a) {
			return activeSharedRuntimeForwardType(a.SourcePort, a.Protocol)
		}
		return forwardType
	}
	if forwardType != strings.TrimSpace(a.ForwardType) || desiredActionLocalRuntimeReady(a) {
		return forwardType
	}
	if owner := activeSharedRuntimeForwardType(a.SourcePort, a.Protocol); owner != "" {
		return owner
	}
	return forwardType
}

func captureLocalActionRuntimeSnapshot(a action) localActionRuntimeSnapshot {
	if !validActionPort(a.SourcePort) || strings.TrimSpace(a.StatusType) == "runtime" {
		return localActionRuntimeSnapshot{}
	}
	port := strconv.Itoa(a.SourcePort)
	if strings.TrimSpace(a.StatusType) == "tunnel" || (a.TunnelID > 0 && a.RuleID <= 0) {
		snapshot := localActionRuntimeSnapshot{
			tunnel:       true,
			tunnelID:     readTunnelIDByPort(port),
			forwardType:  strings.TrimSpace(readTunnelForwardTypeByPort(port)),
			handoffState: &actionHandoffState{},
		}
		snapshot.valid = snapshot.tunnelID > 0 || snapshot.forwardType != ""
		return recoverMissingLocalActionRuntimeSnapshot(a, snapshot)
	}
	_, _, protocol, hasProtocol := readTargetInfo(port)
	snapshot := localActionRuntimeSnapshot{
		ruleID:       readRuleIDByPort(port),
		tunnelID:     readRuleTunnelIDByPort(port),
		forwardType:  strings.TrimSpace(readForwardTypeByPort(port)),
		protocol:     protocol,
		hasProtocol:  hasProtocol,
		handoffState: &actionHandoffState{},
	}
	snapshot.valid = snapshot.ruleID > 0 || snapshot.forwardType != ""
	return recoverMissingLocalActionRuntimeSnapshot(a, snapshot)
}

// Persistent FXP runtimes can survive an Agent restart after their lightweight
// per-port marker files were removed. Recover the real listener owner so a
// shared GOST/Nginx runtime cannot start before the old FXP process is handed
// off transactionally.
func recoverMissingLocalActionRuntimeSnapshot(a action, snapshot localActionRuntimeSnapshot) localActionRuntimeSnapshot {
	if localActionRuntimeSnapshotComplete(snapshot) && actionNeedsRunningFXPOwnerCheck(a) && !hasRunningTrackedFXPForAction(a) {
		return snapshot
	}
	return recoverMissingLocalActionRuntimeSnapshotWithResolver(a, snapshot, captureRunningFXPActionRuntimeSnapshot)
}

func recoverMissingLocalActionRuntimeSnapshotWithResolver(
	a action,
	snapshot localActionRuntimeSnapshot,
	resolve func(action) localActionRuntimeSnapshot,
) localActionRuntimeSnapshot {
	if localActionRuntimeSnapshotComplete(snapshot) && !actionNeedsRunningFXPOwnerCheck(a) {
		return snapshot
	}
	if resolve == nil {
		return snapshot
	}
	recovered := resolve(a)
	if !recovered.valid {
		return snapshot
	}
	logf(
		"local runtime snapshot recovered from running FXP port=%d oldRule=%d oldTunnel=%d oldForwardType=%s protocol=%s",
		a.SourcePort,
		recovered.ruleID,
		recovered.tunnelID,
		recovered.forwardType,
		recovered.protocol,
	)
	return recovered
}

func localActionRuntimeSnapshotComplete(snapshot localActionRuntimeSnapshot) bool {
	identityComplete := snapshot.ruleID > 0
	if snapshot.tunnel {
		identityComplete = snapshot.tunnelID > 0
	}
	return snapshot.valid && identityComplete && strings.TrimSpace(snapshot.forwardType) != ""
}

func actionNeedsRunningFXPOwnerCheck(a action) bool {
	return strings.TrimSpace(a.Op) == "apply" && sharedRuntimeOwnsDesiredActionListener(a)
}

func hasRunningTrackedFXPForAction(a action) bool {
	if !validActionPort(a.SourcePort) {
		return false
	}
	selector := fxpRuntimeSelector{listenPort: a.SourcePort, protocol: a.Protocol}
	tracked := make([]*fxpProcess, 0)
	fxpMu.Lock()
	for _, process := range fxpServers {
		if process != nil && selector.matches(process.spec) {
			tracked = append(tracked, process)
		}
	}
	fxpMu.Unlock()
	for _, process := range tracked {
		if fxpProcessActive(process) {
			return true
		}
	}
	return false
}

func captureRunningFXPActionRuntimeSnapshot(a action) localActionRuntimeSnapshot {
	if !validActionPort(a.SourcePort) || strings.TrimSpace(a.StatusType) == "runtime" {
		return localActionRuntimeSnapshot{}
	}
	selector := fxpRuntimeSelector{
		listenPort: a.SourcePort,
		protocol:   a.Protocol,
	}
	fxpControlMu.Lock()
	specs := runningFXPSpecsForSelectorLocked(selector)
	fxpControlMu.Unlock()
	return localActionRuntimeSnapshotFromFXPSpecs(a, selector, specs)
}

func localActionRuntimeSnapshotFromFXPSpecs(a action, selector fxpRuntimeSelector, specs []fxpSpec) localActionRuntimeSnapshot {
	tunnelAction := strings.TrimSpace(a.StatusType) == "tunnel" || (a.TunnelID > 0 && a.RuleID <= 0)
	if tunnelAction {
		for _, candidate := range specs {
			candidate = normalizeFXPSpec(candidate)
			if candidate.Role != "exit" && candidate.Role != "relay" {
				continue
			}
			if !selector.matches(candidate) {
				continue
			}
			return localActionRuntimeSnapshot{
				valid:        true,
				tunnel:       true,
				tunnelID:     candidate.TunnelID,
				forwardType:  "forwardx-tunnel",
				protocol:     candidate.Protocol,
				hasProtocol:  true,
				handoffState: &actionHandoffState{},
			}
		}
		return localActionRuntimeSnapshot{}
	}
	if a.RuleID <= 0 {
		return localActionRuntimeSnapshot{}
	}
	entries := make([]fxpSpec, 0)
	for _, candidate := range specs {
		candidate = normalizeFXPSpec(candidate)
		if isFXPEntryGroup(candidate) {
			entries = append(entries, candidate.Entries...)
			continue
		}
		if candidate.Role == "entry" {
			entries = append(entries, candidate)
		}
	}
	var selected *fxpSpec
	selectedScore := -1
	for index := range entries {
		entry := normalizeFXPSpec(entries[index])
		if entry.Role != "entry" || !selector.matches(entry) {
			continue
		}
		score := 0
		if entry.RuleID == a.RuleID {
			score += 4
		}
		if a.TunnelID > 0 && entry.TunnelID == a.TunnelID {
			score += 2
		}
		if normalizeRuntimeProtocol(entry.Protocol) == normalizeRuntimeProtocol(a.Protocol) {
			score++
		}
		if selected == nil || score > selectedScore {
			entryCopy := entry
			selected = &entryCopy
			selectedScore = score
		}
	}
	if selected == nil || selected.RuleID <= 0 || selected.TunnelID <= 0 {
		return localActionRuntimeSnapshot{}
	}
	return localActionRuntimeSnapshot{
		valid:        true,
		ruleID:       selected.RuleID,
		tunnelID:     selected.TunnelID,
		forwardType:  "forwardx",
		protocol:     selected.Protocol,
		hasProtocol:  true,
		handoffState: &actionHandoffState{},
	}
}

func activeSharedRuntimeForwardType(port int, protocol string) string {
	if !validActionPort(port) {
		return ""
	}
	for _, path := range managedGostConfigPathsForListenPortProtocol(port, protocol) {
		if path == nginxConfigPath {
			return "nginx"
		}
		return "gost"
	}
	if managedRuntimeConfigUsesPort(nginxConfigPath, port) {
		return "nginx"
	}
	for _, path := range []string{runtimeConfigPath, tunnelRuntimeConfigPath, legacyRuntimeConfigPath, legacyTunnelRuntimeConfigPath, legacyGostConfigPath, legacyTunnelConfigPath} {
		if managedRuntimeConfigUsesPort(path, port) {
			return "gost"
		}
	}
	return ""
}

func sharedRuntimeOwnerForForwardType(forwardType string) string {
	switch strings.TrimSpace(forwardType) {
	case "nginx", "nginx-tunnel", "nginx-tunnel-exit":
		return "nginx-runtime-sync"
	case "gost", "gost-tunnel", "gost-tunnel-exit", "gost-tunnel-hop":
		return "gost-runtime-sync"
	default:
		return ""
	}
}

func sharedRuntimeOwnerForAction(a action) string {
	if strings.TrimSpace(a.ForwardType) == "guard" {
		return sharedRuntimeOwnerForForwardType(a.RuntimeBackendForwardType)
	}
	return sharedRuntimeOwnerForForwardType(a.ForwardType)
}

func sharedRuntimeActionRequiredBy(runtimeAction action, dependent action, previousForwardType string) bool {
	if !isSharedRuntimeSyncAction(runtimeAction) || strings.TrimSpace(dependent.StatusType) == "runtime" {
		return false
	}
	runtimeType := strings.TrimSpace(runtimeAction.ForwardType)
	if runtimeType == sharedRuntimeOwnerForAction(dependent) ||
		runtimeType == sharedRuntimeOwnerForForwardType(previousForwardType) {
		return true
	}
	if runtimeType == "forwardx-wireguard" {
		if dependent.Fxp == nil {
			return false
		}
		spec := normalizeFXPSpec(*dependent.Fxp)
		return spec.TransportVersion == forwardXWireGuardVersion &&
			spec.TunnelID > 0 && spec.TunnelID == runtimeAction.TunnelID
	}
	return false
}

func actionNeedsPreRuntimeHandoff(a action) bool {
	if strings.TrimSpace(a.Op) != "apply" || !actionNeedsSharedRuntimePhase(a) || !validActionPort(a.SourcePort) {
		return false
	}
	port := strconv.Itoa(a.SourcePort)
	if strings.TrimSpace(a.StatusType) == "tunnel" || (a.TunnelID > 0 && a.RuleID <= 0) {
		localTunnelID := readTunnelIDByPort(port)
		localForwardType := strings.TrimSpace(readTunnelForwardTypeByPort(port))
		return tunnelActionNeedsPreRuntimeHandoff(a, localTunnelID, localForwardType)
	}
	if a.RuleID <= 0 {
		return false
	}
	localRuleID := readRuleIDByPort(port)
	localForwardType := strings.TrimSpace(readForwardTypeByPort(port))
	localTunnelID := readRuleTunnelIDByPort(port)
	_, _, localProtocol, hasLocalProtocol := readTargetInfo(port)
	return ruleActionNeedsPreRuntimeHandoff(a, localRuleID, localForwardType, localTunnelID, localProtocol, hasLocalProtocol)
}

func tunnelActionNeedsPreRuntimeHandoff(a action, localTunnelID int, localForwardType string) bool {
	return localTunnelID > 0 && (localTunnelID != a.TunnelID ||
		(strings.TrimSpace(localForwardType) != "" && strings.TrimSpace(localForwardType) != strings.TrimSpace(a.ForwardType)))
}

func ruleActionNeedsPreRuntimeHandoff(a action, localRuleID int, localForwardType string, localTunnelID int, localProtocol string, hasLocalProtocol bool) bool {
	return localRuleID > 0 && (localRuleID != a.RuleID ||
		(strings.TrimSpace(localForwardType) != "" && strings.TrimSpace(localForwardType) != strings.TrimSpace(a.ForwardType)) ||
		(localTunnelID != a.TunnelID && (localTunnelID > 0 || a.TunnelID > 0)) ||
		(hasLocalProtocol && normalizeRuntimeProtocol(localProtocol) != normalizeRuntimeProtocol(a.Protocol)))
}

func actionNeedsSharedRuntimePhase(a action) bool {
	if strings.TrimSpace(a.StatusType) == "runtime" || !validActionPort(a.SourcePort) {
		return false
	}
	if a.Fxp != nil {
		return true
	}
	switch strings.TrimSpace(a.ForwardType) {
	case "realm", "socat", "gost", "nginx", "forwardx", "forwardx-tunnel",
		"gost-tunnel", "gost-tunnel-exit", "gost-tunnel-hop",
		"nginx-tunnel", "nginx-tunnel-exit", "guard":
		return true
	default:
		return false
	}
}

func waitForActionPrerequisites(job actionJob) bool {
	if len(job.prerequisites) == 0 && len(job.resultPrereqs) == 0 {
		return true
	}
	startedAt := time.Now()
	for _, prerequisite := range job.prerequisites {
		if prerequisite != nil {
			<-prerequisite
		}
	}
	ok := true
	for _, result := range job.resultPrereqs {
		if !result.wait() {
			ok = false
		}
	}
	if waited := time.Since(startedAt); waited >= actionQueueSlowWaitThreshold && shouldLogAgentReport("action-runtime-prerequisite-wait", agentReportLogInterval) {
		logf("action runtime prerequisite wait duration=%s %s", waited.Round(time.Millisecond), actionLogSummary(job.action))
	}
	return ok
}

func acquireSharedRuntimeSyncGate(a action) func() {
	statusType := strings.TrimSpace(a.StatusType)
	forwardType := strings.TrimSpace(a.ForwardType)
	if statusType == "runtime" && forwardType == "gost-runtime-sync" {
		// 独占写锁：等待所有 gost/guard worker 完成后同步共享配置。
		// 新增监听走局部更新，只有非增量修改或进程恢复才需要重启服务。
		sharedGostRuntimeSyncGate.Lock()
		return sharedGostRuntimeSyncGate.Unlock
	}
	if statusType == "runtime" && forwardType == "nginx-runtime-sync" {
		sharedNginxRuntimeSyncGate.Lock()
		return sharedNginxRuntimeSyncGate.Unlock
	}
	if statusType == "runtime" {
		return nil
	}
	switch sharedRuntimeOwnerForAction(a) {
	case "gost-runtime-sync":
		// 共享读锁：与同类 worker 并发，但阻塞 gost-runtime-sync 写锁。
		sharedGostRuntimeSyncGate.RLock()
		return sharedGostRuntimeSyncGate.RUnlock
	case "nginx-runtime-sync":
		sharedNginxRuntimeSyncGate.RLock()
		return sharedNginxRuntimeSyncGate.RUnlock
	default:
		// nginx / iptables / nftables 等不参与 gost 运行时同步门，无需持锁。
		return nil
	}
}

func actionSerialKeys(a action) []string {
	statusType := strings.TrimSpace(a.StatusType)
	if statusType == "runtime" {
		return []string{"runtime:" + runtimeActionKey(a)}
	}
	keys := make([]string, 0, 3)
	if a.RuleID > 0 {
		keys = append(keys, fmt.Sprintf("rule:%d", a.RuleID))
	} else if a.TunnelID > 0 {
		keys = append(keys, fmt.Sprintf("tunnel:%d", a.TunnelID))
	}
	if validActionPort(a.SourcePort) {
		keys = append(keys, fmt.Sprintf("port:%d", a.SourcePort))
	}
	if a.Fxp != nil && isSharedFXPEntry(*a.Fxp) {
		keys = append(keys, fmt.Sprintf("fxp-entry-group:%d", a.Fxp.TunnelID))
	}
	keys = append(keys, accessLimitActionSerialKeys(a)...)
	sort.Strings(keys)
	return keys
}

func actionSerialKeysForActions(actions []action) []string {
	keys := make([]string, 0, len(actions)*2)
	for _, a := range actions {
		keys = append(keys, actionSerialKeys(a)...)
	}
	return keys
}

// Recheck staleness while holding the action's serial locks. A newer desired
// state can arrive after a worker's queue checks but before it obtains these
// locks; without this check the older action could run last and overwrite it.
func acquireCurrentActionSerialLocks(a action) (func(), bool) {
	keys := actionSerialKeys(a)
	if a.deferAccessLock {
		keys = withoutAccessKeys(keys)
	}
	unlock := acquireActionSerialLocks(keys)
	if isOlderAction(a, false) {
		if unlock != nil {
			unlock()
		}
		return nil, false
	}
	return unlock, true
}

func waitForDesiredFXPActionQuietPeriod(a action) bool {
	if a.Fxp == nil || a.ConfigRevision <= 0 || strings.TrimSpace(a.Op) != "apply" {
		return true
	}
	timer := time.NewTimer(desiredFXPActionQuietPeriod)
	defer timer.Stop()
	<-timer.C
	return !isOlderAction(a, false)
}

func isAccessKey(k string) bool { return strings.HasPrefix(k, "access-limit:") }
func withoutAccessKeys(keys []string) []string {
	out := keys[:0]
	for _, k := range keys {
		if !isAccessKey(k) {
			out = append(out, k)
		}
	}
	return out
}
func hasAccessCommands(commands []string) bool {
	for _, cmd := range commands {
		if strings.Contains(cmd, "FWX_LIMIT_") {
			return true
		}
	}
	return false
}

// Defer a single access phase only. Keep full serialization for mixed phases,
// runtime sync, tunnels and kernel forwarding.
func canDeferAccessLock(a action) bool {
	switch a.ForwardType {
	case "realm", "socat", "gost", "guard", "nginx":
	default:
		return false
	}
	return a.Op == "apply" && a.RuleID > 0 && validActionPort(a.SourcePort) &&
		a.StatusType != "runtime" && !a.HandoffOnly && a.TunnelID == 0 && a.Fxp == nil &&
		len(a.RollbackCommands) == 0 && !hasAccessCommands(a.PreCommands) &&
		hasAccessCommands(a.Commands) != hasAccessCommands(a.PostCommands) &&
		len(accessLimitActionSerialKeys(a)) > 0
}

func logActionPhase(a action, phase string, start time.Time) {
	if elapsed := time.Since(start); elapsed >= time.Second || agentVerboseLogs {
		logf("action phase=%s type=%s rule=%d port=%d duration=%s", phase, a.ForwardType, a.RuleID, a.SourcePort, elapsed.Round(time.Millisecond))
	}
}

func runApplyCommands(a action, commands []string) bool {
	if a.deferAccessLock && hasAccessCommands(commands) {
		start := time.Now()
		unlock := acquireActionSerialLocks(accessLimitActionSerialKeys(a))
		if unlock != nil {
			defer unlock()
		}
		logActionPhase(a, "access-wait", start)
		if isOlderAction(a, false) {
			return false
		}
	}
	return runShellBatch(commands)
}

func acquireActionSerialLocks(keys []string) func() {
	if len(keys) == 0 {
		return nil
	}
	normalizedKeys := make([]string, 0, len(keys))
	for _, key := range keys {
		key = strings.TrimSpace(key)
		if key != "" {
			normalizedKeys = append(normalizedKeys, key)
		}
	}
	// Workers may acquire chain locks inside a port lock. Maintenance and batch paths must use the same order.
	sort.Slice(normalizedKeys, func(i, j int) bool {
		a, b := normalizedKeys[i], normalizedKeys[j]
		if isAccessKey(a) != isAccessKey(b) {
			return !isAccessKey(a)
		}
		return a < b
	})
	uniqueKeys := normalizedKeys[:0]
	for _, key := range normalizedKeys {
		if len(uniqueKeys) == 0 || uniqueKeys[len(uniqueKeys)-1] != key {
			uniqueKeys = append(uniqueKeys, key)
		}
	}
	if len(uniqueKeys) == 0 {
		return nil
	}
	unlocks := make([]func(), 0, len(uniqueKeys))
	for _, key := range uniqueKeys {
		unlocks = append(unlocks, acquireActionSerialLock(key))
	}
	return func() {
		for index := len(unlocks) - 1; index >= 0; index-- {
			unlocks[index]()
		}
	}
}

func acquireActionSerialLock(key string) func() {
	key = strings.TrimSpace(key)
	if key == "" {
		return nil
	}
	actionSerialMu.Lock()
	lock := actionSerialLocks[key]
	if lock == nil {
		lock = &actionSerialLock{}
		actionSerialLocks[key] = lock
	}
	lock.refs++
	actionSerialMu.Unlock()

	startedAt := time.Now()
	lock.mu.Lock()
	if waited := time.Since(startedAt); waited >= actionQueueSlowWaitThreshold && shouldLogAgentReport("action-serial-wait:"+key, agentReportLogInterval) {
		logf("action serial wait slow key=%s waited=%s", key, waited.Round(time.Millisecond))
	}
	return func() {
		lock.mu.Unlock()
		actionSerialMu.Lock()
		lock.refs--
		if lock.refs <= 0 {
			delete(actionSerialLocks, key)
		}
		actionSerialMu.Unlock()
	}
}

func actionProtectedPort(a action) string {
	if !validActionPort(a.SourcePort) || strings.TrimSpace(a.StatusType) == "runtime" {
		return ""
	}
	return actionPortProtocolKey(a.SourcePort, a.Protocol)
}

func validActionPort(port int) bool {
	return port > 0 && port <= 65535
}

func protectActionPort(port string) string {
	port = strings.TrimSpace(port)
	if port == "" {
		return ""
	}
	protectedActionPortMu.Lock()
	protectedActionPorts[port]++
	protectedActionPortMu.Unlock()
	return port
}

func releaseProtectedActionPort(port string) {
	port = strings.TrimSpace(port)
	if port == "" {
		return
	}
	protectedActionPortMu.Lock()
	count := protectedActionPorts[port]
	if count <= 1 {
		delete(protectedActionPorts, port)
	} else {
		protectedActionPorts[port] = count - 1
	}
	protectedActionPortMu.Unlock()
}

func snapshotProtectedActionPorts() map[string]bool {
	protectedActionPortMu.Lock()
	defer protectedActionPortMu.Unlock()
	if len(protectedActionPorts) == 0 {
		return nil
	}
	ports := make(map[string]bool, len(protectedActionPorts))
	for port := range protectedActionPorts {
		ports[port] = true
	}
	return ports
}

func markRuntimeActionQueued() {
	// Publish pending first so a collector cannot observe a new epoch while
	// still seeing an idle queue. The epoch catches actions that finish before
	// an in-flight probe completes.
	atomic.AddInt64(&actionPendingCount, 1)
	runtimeActionEpoch.Add(1)
}

func waitForActionBatch(done []<-chan struct{}, timeout time.Duration) bool {
	if len(done) == 0 {
		return true
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	completed := 0
	for _, ch := range done {
		if ch == nil {
			continue
		}
		select {
		case <-ch:
			completed++
		case <-timer.C:
			logf("selftest action wait timeout completed=%d total=%d timeout=%s", completed, len(done), timeout)
			return false
		}
	}
	return true
}

func logActionDuplicateSkip(a action, key string) {
	pending := atomic.LoadInt64(&actionPendingCount)
	if agentVerboseLogs {
		logf("action queue duplicate skip key=%s pendingActions=%d %s", key, pending, actionLogSummary(a))
		return
	}
	if pending >= actionQueueBacklogLogThreshold && shouldLogAgentReport("action-queue-duplicate:"+key, agentReportLogInterval) {
		logf("action queue duplicate skip key=%s pendingActions=%d queued=%d %s", key, pending, len(actionQueue), actionLogSummary(a))
	}
}

func actionLogSummary(a action) string {
	return fmt.Sprintf(
		"op=%s statusType=%s rule=%d tunnel=%d port=%d forwardType=%s protocol=%s issuedAt=%d",
		strings.TrimSpace(a.Op),
		strings.TrimSpace(a.StatusType),
		a.RuleID,
		a.TunnelID,
		a.SourcePort,
		strings.TrimSpace(a.ForwardType),
		strings.TrimSpace(a.Protocol),
		a.IssuedAt,
	)
}

func actionDiagnosticKey(a action) string {
	key := actionQueueKey(a)
	if key != "" {
		return key
	}
	statusType := strings.TrimSpace(a.StatusType)
	if statusType == "" {
		statusType = "unknown"
	}
	return fmt.Sprintf("%s:%s:%d:%d:%d", statusType, strings.TrimSpace(a.Op), a.RuleID, a.TunnelID, a.SourcePort)
}

// compareActionGeneration orders desired actions by panel revision first and
// falls back to IssuedAt for legacy or same-revision messages. A versioned
// action always supersedes an unversioned action, even when the latter has a
// later wall-clock timestamp.
func compareActionGeneration(a, b action) int {
	if a.ConfigRevision > 0 || b.ConfigRevision > 0 {
		if a.ConfigRevision <= 0 {
			return -1
		}
		if b.ConfigRevision <= 0 {
			return 1
		}
		if a.ConfigRevision < b.ConfigRevision {
			return -1
		}
		if a.ConfigRevision > b.ConfigRevision {
			return 1
		}
	}
	if a.IssuedAt < b.IssuedAt {
		return -1
	}
	if a.IssuedAt > b.IssuedAt {
		return 1
	}
	return 0
}

func actionStaleKeys(a action) []string {
	keys := []string{}
	isRemove := strings.TrimSpace(a.Op) == "remove"
	statusType := strings.TrimSpace(a.StatusType)
	if statusType == "" {
		if a.RuleID > 0 {
			statusType = "rule"
		} else if a.TunnelID > 0 {
			statusType = "tunnel"
		}
	}
	if statusType == "runtime" {
		return []string{"runtime:" + runtimeActionKey(a)}
	}
	if statusType == "tunnel" && a.TunnelID > 0 {
		keys = append(keys, fmt.Sprintf("tunnel:%d:%d", a.TunnelID, a.SourcePort))
		if !isRemove {
			// A host can have only one listener for a tunnel. Make a newer apply
			// supersede queued apply work for the old port. Cleanup for that old
			// identity must still run after the replacement has been accepted.
			keys = append(keys, fmt.Sprintf("tunnel:%d", a.TunnelID))
		}
	}
	if a.RuleID > 0 {
		keys = append(keys, fmt.Sprintf("rule:%d:%d:%d", a.RuleID, a.TunnelID, a.SourcePort))
		keys = append(keys, fmt.Sprintf("rule:%d:%d", a.RuleID, a.SourcePort))
		if !isRemove {
			// New apply work supersedes prior assignments for the rule. Remove work
			// remains scoped to its old port so edits cannot strand that listener.
			keys = append(keys, fmt.Sprintf("rule:%d", a.RuleID))
		}
	}
	if validActionPort(a.SourcePort) {
		for _, protocol := range runtimeProtocols(a.Protocol) {
			keys = append(keys, fmt.Sprintf("port:%d:%s", a.SourcePort, protocol))
		}
	}
	return keys
}

func isOlderAction(a action, remember bool) bool {
	if a.IssuedAt <= 0 {
		return false
	}
	keys := actionStaleKeys(a)
	if len(keys) == 0 {
		return false
	}
	actionEpochMu.Lock()
	var latest action
	latestSet := false
	for _, key := range keys {
		ts, exists := latestActionIssuedAt[key]
		if !exists {
			delete(latestActionConfigRevision, key)
			continue
		}
		candidate := action{IssuedAt: ts, ConfigRevision: latestActionConfigRevision[key]}
		if !latestSet || compareActionGeneration(candidate, latest) > 0 {
			latest = candidate
			latestSet = true
		}
	}
	if remember {
		for _, key := range keys {
			existing := action{IssuedAt: latestActionIssuedAt[key], ConfigRevision: latestActionConfigRevision[key]}
			if _, exists := latestActionIssuedAt[key]; !exists || compareActionGeneration(a, existing) > 0 {
				latestActionIssuedAt[key] = a.IssuedAt
				latestActionConfigRevision[key] = a.ConfigRevision
			}
		}
		if !latestSet || compareActionGeneration(a, latest) > 0 {
			latest = a
			latestSet = true
		}
	}
	actionEpochMu.Unlock()
	if latestSet && compareActionGeneration(a, latest) < 0 {
		if shouldLogAgentReport("action-stale-drop", agentReportLogInterval) {
			logf("action stale drop op=%s statusType=%s rule=%d tunnel=%d port=%d issuedAt=%d revision=%d latestIssuedAt=%d latestRevision=%d", a.Op, a.StatusType, a.RuleID, a.TunnelID, a.SourcePort, a.IssuedAt, a.ConfigRevision, latest.IssuedAt, latest.ConfigRevision)
		}
		return true
	}
	return false
}

func actionQueueKey(a action) string {
	keys := actionStaleKeys(a)
	if len(keys) == 0 {
		return ""
	}
	key := strings.Join(keys, "|")
	if a.HandoffOnly {
		return "handoff:" + key
	}
	return key
}

func releaseQueuedAction(a action) {
	key := actionQueueKey(a)
	if key == "" || a.IssuedAt <= 0 {
		return
	}
	queuedActionMu.Lock()
	if current := queuedActions[key]; current.issuedAt == a.IssuedAt && current.configRevision == a.ConfigRevision {
		delete(queuedActions, key)
	}
	queuedActionMu.Unlock()
}
