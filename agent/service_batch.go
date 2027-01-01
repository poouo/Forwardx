package main

import (
	"strings"
	"sync"
	"time"
)

const (
	managedServiceBatchWindow    = 20 * time.Millisecond
	managedServiceBatchSize      = 128
	managedServiceCommandTimeout = 90 * time.Second
	managedServiceActivityTTL    = 5 * time.Second
)

type managedServiceStartRequest struct {
	name             string
	changed          bool
	signatureMatches bool
	policyOnly       bool
	reloadOnly       bool
	result           chan bool
}

type managedServiceBatchExecutor func([]managedServiceStartRequest) []bool

type managedServiceBatcher struct {
	once     sync.Once
	queue    chan managedServiceStartRequest
	window   time.Duration
	maxBatch int
	execute  managedServiceBatchExecutor
}

var systemdManagedServiceBatcher = newManagedServiceBatcher(
	managedServiceBatchWindow,
	managedServiceBatchSize,
	(&systemdBatchRunner{run: runManagedServiceCommand, active: systemdServicesActive}).execute,
)

func newManagedServiceBatcher(window time.Duration, maxBatch int, execute managedServiceBatchExecutor) *managedServiceBatcher {
	if window <= 0 {
		window = time.Millisecond
	}
	if maxBatch <= 0 {
		maxBatch = 1
	}
	return &managedServiceBatcher{
		window:   window,
		maxBatch: maxBatch,
		execute:  execute,
	}
}

func (b *managedServiceBatcher) submit(name string, changed bool, signatureMatches bool, policyOnly ...bool) bool {
	return b.enqueue(managedServiceStartRequest{
		name: name, changed: changed, signatureMatches: signatureMatches,
		policyOnly: len(policyOnly) > 0 && policyOnly[0],
	})
}

func (b *managedServiceBatcher) enqueue(request managedServiceStartRequest) bool {
	if b == nil || b.execute == nil {
		return false
	}
	b.once.Do(func() {
		b.queue = make(chan managedServiceStartRequest, actionQueueCapacity)
		go b.loop()
	})
	request.result = make(chan bool, 1)
	b.queue <- request
	return <-request.result
}

func (b *managedServiceBatcher) loop() {
	for first := range b.queue {
		batch := []managedServiceStartRequest{first}
		timer := time.NewTimer(b.window)
	collect:
		for len(batch) < b.maxBatch {
			select {
			case request := <-b.queue:
				batch = append(batch, request)
			case <-timer.C:
				break collect
			}
		}
		if !timer.Stop() {
			select {
			case <-timer.C:
			default:
			}
		}
		results := b.execute(batch)
		for index, request := range batch {
			ok := index < len(results) && results[index]
			request.result <- ok
		}
	}
}

type systemdManagedServiceItem struct {
	name       string
	changed    bool
	canSkip    bool
	requestIDs []int
}

// The batcher invokes execute serially. Remember a failed reload even when
// the next write sees the same bytes on disk.
type systemdBatchRunner struct {
	run           func(string, ...string) bool
	active        func([]string) map[string]bool
	reloadPending bool
}

func (b *systemdBatchRunner) execute(requests []managedServiceStartRequest) []bool {
	results := make([]bool, len(requests))
	if len(requests) == 0 {
		return results
	}
	itemsByName := map[string]*systemdManagedServiceItem{}
	items := make([]*systemdManagedServiceItem, 0, len(requests))
	var removals []int
	for index, request := range requests {
		if request.reloadOnly {
			removals = append(removals, index)
			continue
		}
		name := sanitizeServiceName(request.name)
		if name == "" {
			continue
		}
		item := itemsByName[name]
		if item == nil {
			item = &systemdManagedServiceItem{name: name, canSkip: true}
			itemsByName[name] = item
			items = append(items, item)
		}
		item.changed = item.changed || request.changed
		item.canSkip = item.canSkip && (request.policyOnly || (!request.changed && request.signatureMatches))
		item.requestIDs = append(item.requestIDs, index)
	}
	reloadNeeded := b.reloadPending || len(removals) > 0
	for _, item := range items {
		reloadNeeded = reloadNeeded || item.changed
	}
	if reloadNeeded {
		b.reloadPending = !b.run("systemctl", "daemon-reload")
		if b.reloadPending {
			return results
		}
	}

	for _, index := range removals {
		results[index] = true
	}
	if len(items) == 0 {
		return results
	}
	checkNames := make([]string, 0, len(items))
	for _, item := range items {
		if item.canSkip {
			checkNames = append(checkNames, item.name)
		}
	}
	active := b.active(checkNames)
	restartItems := make([]*systemdManagedServiceItem, 0, len(items))
	for _, item := range items {
		if item.canSkip && active[item.name] {
			for _, index := range item.requestIDs {
				results[index] = true
			}
			continue
		}
		restartItems = append(restartItems, item)
	}
	if len(restartItems) == 0 {
		return results
	}

	unitNames := make([]string, 0, len(restartItems))
	for _, item := range restartItems {
		unitNames = append(unitNames, item.name+".service")
	}
	_ = b.run("systemctl", append([]string{"reset-failed"}, unitNames...)...)
	enableOK := b.run("systemctl", append([]string{"enable", "--no-reload"}, unitNames...)...)
	restartOK := enableOK && b.run("systemctl", append([]string{"restart"}, unitNames...)...)
	if restartOK {
		for _, item := range restartItems {
			for _, index := range item.requestIDs {
				results[index] = true
			}
		}
		if len(restartItems) > 1 {
			logf("managed services started batch=%d reload=%v", len(restartItems), reloadNeeded)
		}
		return results
	}

	// A single malformed unit must not hide which other services started. The
	// slower per-service fallback is used only after the normal batch path fails.
	var started map[string]bool
	if enableOK && len(restartItems) > 1 {
		names := make([]string, 0, len(restartItems))
		for _, item := range restartItems {
			names = append(names, item.name)
		}
		started = b.active(names)
	}
	for _, item := range restartItems {
		unit := item.name + ".service"
		ok := started[item.name] || ((enableOK || b.run("systemctl", "enable", "--no-reload", unit)) &&
			b.run("systemctl", "restart", unit))
		for _, index := range item.requestIDs {
			results[index] = ok
		}
	}
	return results
}

func primeActionServiceActivity(actions []action) {
	var names []string
	for _, a := range actions {
		if a.Op != "apply" || (a.ForwardType != "realm" && a.ForwardType != "socat" && a.ForwardType != "guard") {
			continue
		}
		names = append(names, a.ServiceName, a.ServiceNameExtra)
	}
	primeServiceActivity(names)
}

func primeServiceActivity(names []string) {
	if len(names) < 2 || !isSystemdHost() {
		return
	}
	primeServiceActivityBatches(names, systemdServicesActive)
}

func primeServiceActivityBatches(names []string, query func([]string) map[string]bool) {
	seen := make(map[string]bool, len(names))
	var pending []string
	for _, raw := range names {
		name := sanitizeServiceName(raw)
		if name == "" || seen[name] {
			continue
		}
		seen[name] = true
		if _, ok := cachedManagedServiceActivity(name); !ok {
			pending = append(pending, name)
		}
	}
	for len(pending) > 0 {
		n := min(len(pending), managedServiceBatchSize)
		started := time.Now()
		result := query(pending[:n])
		managedServiceActivityMu.Lock()
		for name, active := range result {
			// A restart may have completed while systemctl was running.
			if managedServiceActivityCache[name].checkedAt.Before(started) {
				managedServiceActivityCache[name] = managedServiceActivityEntry{active: active, checkedAt: started}
			}
		}
		managedServiceActivityMu.Unlock()
		pending = pending[n:]
	}
}

func systemdServicesActive(names []string) map[string]bool {
	if len(names) == 0 {
		return nil
	}
	args := make([]string, 0, len(names)+1)
	args = append(args, "is-active")
	for _, name := range names {
		args = append(args, name+".service")
	}
	// Keep daemon warnings on stderr separate from ordered service states.
	out, _ := commandOutputWithTimeout(10*time.Second, "systemctl", args...)
	return parseSystemdActivity(names, out)
}

func parseSystemdActivity(names []string, out []byte) map[string]bool {
	active := make(map[string]bool, len(names))
	lines := strings.Split(strings.TrimSpace(string(out)), "\n")
	// Never attribute diagnostics or a truncated batch to the next unit.
	if len(lines) != len(names) {
		return nil
	}
	for i, line := range lines {
		switch strings.TrimSpace(line) {
		case "active":
			active[names[i]] = true
		case "inactive", "failed", "activating", "deactivating", "reloading", "unknown", "maintenance":
			active[names[i]] = false
		default:
			return nil
		}
	}
	return active
}

func runManagedServiceCommand(name string, args ...string) bool {
	started := time.Now()
	// No SysV compatibility helper should re-enable a legacy script when
	// starting a native ForwardX unit.
	if name == "systemctl" && len(args) > 0 && args[0] == "enable" && commandExists("env") {
		args = append([]string{"SYSTEMCTL_SKIP_SYSV=1", name}, args...)
		name = "env"
	}
	out, err := commandCombinedOutputWithTimeout(managedServiceCommandTimeout, name, args...)
	elapsed := time.Since(started)
	if err != nil {
		logf("managed service command failed duration=%s command=%s error=%v output=%s", elapsed.Round(time.Millisecond), name+" "+strings.Join(args, " "), err, compactLogOutput(string(out)))
		return false
	}
	if elapsed >= actionShellSlowThreshold {
		logf("managed service command slow duration=%s command=%s", elapsed.Round(time.Millisecond), name+" "+strings.Join(args, " "))
	}
	return true
}

type managedServiceActivityEntry struct {
	active    bool
	checkedAt time.Time
}

var managedServiceActivityMu sync.Mutex
var managedServiceActivityCache = map[string]managedServiceActivityEntry{}

func cacheManagedServiceActivity(name string, active bool) {
	name = sanitizeServiceName(name)
	if name == "" {
		return
	}
	managedServiceActivityMu.Lock()
	managedServiceActivityCache[name] = managedServiceActivityEntry{active: active, checkedAt: time.Now()}
	managedServiceActivityMu.Unlock()
}

func cachedManagedServiceActivity(name string) (bool, bool) {
	name = sanitizeServiceName(name)
	managedServiceActivityMu.Lock()
	entry, ok := managedServiceActivityCache[name]
	if ok && time.Since(entry.checkedAt) >= managedServiceActivityTTL {
		delete(managedServiceActivityCache, name)
		ok = false
	}
	managedServiceActivityMu.Unlock()
	return entry.active, ok
}
