package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"os/signal"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
)

const windowsServiceName = "ForwardXAgent"

func init() {
	platformAgent = runWindowsAgent
	platformMetrics = windowsMetrics
	platformNetworkBytes = windowsNetwork
	platformUptime = func() int64 { return int64(windows.DurationSinceBoot() / time.Second) }
}

type windowsService struct{ cfg Config }

func (service windowsService) Execute(_ []string, requests <-chan svc.ChangeRequest, status chan<- svc.Status) (bool, uint32) {
	status <- svc.Status{State: svc.StartPending}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan struct{})
	go func() { defer close(done); windowsLoop(ctx, service.cfg) }()
	current := svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptShutdown}
	status <- current
	for request := range requests {
		switch request.Cmd {
		case svc.Interrogate:
			status <- current
		case svc.Stop, svc.Shutdown:
			status <- svc.Status{State: svc.StopPending, WaitHint: 10000}
			cancel()
			select {
			case <-done:
			case <-time.After(8 * time.Second):
			}
			return false, 0
		}
	}
	return false, 0
}

func runWindowsAgent(cfg Config) error {
	if err := windowsEngineJob(); err != nil {
		return fmt.Errorf("Windows tunnel job: %w", err)
	}
	platformAdmit = windowsClients.admit
	platformLocalStates = windowsLocalStates
	platformTrafficSnapshot = windowsTrafficSnapshot
	kernelTrafficUnavailable = func() bool { return true }
	isService, err := svc.IsWindowsService()
	if err != nil {
		return err
	}
	if isService {
		return svc.Run(windowsServiceName, windowsService{cfg})
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt)
	defer cancel()
	windowsLoop(ctx, cfg)
	return nil
}

// A complete, typed snapshot is the only Windows configuration input.
// No command, service unit or plugin from a Linux desired state is executed.
type windowsRule struct {
	guardRule
	Link               *windowsLink `json:"link,omitempty"`
	SourceHash         bool         `json:"sourceHash"`
	bridge             bool
	upstreamIP         string
	upstreamPort       int
	Op                 string `json:"op"`
	IssuedAt           int64  `json:"issuedAt"`
	UserID             int    `json:"userId"`
	ScopeID            int    `json:"scopeId"`
	MaxConnections     int    `json:"maxConnections"`
	MaxIPs             int    `json:"maxIPs"`
	AccountConnections int    `json:"accountConnections"`
	AccountIPs         int    `json:"accountIPs"`
	Running            bool   `json:"running"`
	Unsupported        string `json:"unsupported"`
}
type windowsPlan struct {
	Version    int             `json:"version"`
	Rules      []windowsRule   `json:"rules"`
	Exits      []windowsExit   `json:"exits"`
	Bridges    []guardRule     `json:"bridges"`
	ProbePeers []wireGuardSpec `json:"probePeers"`
}
type windowsQuota struct {
	active    int
	addresses map[string]int
}
type windowsAdmissions struct {
	sync.Mutex
	rules            map[int]windowsRule
	accounts, scopes map[int]*windowsQuota
}

var windowsClients windowsAdmissions

func (a *windowsAdmissions) admit(rule guardRule, addr net.Addr) (func(), bool) {
	ip, _, err := net.SplitHostPort(addr.String())
	if err != nil {
		return nil, false
	}
	a.Lock()
	defer a.Unlock()
	r, found := a.rules[rule.RuleID]
	if !found || r.ListenPort != rule.ListenPort {
		return nil, false
	}
	if r.bridge {
		return func() {}, true
	}
	if a.accounts == nil {
		a.accounts = make(map[int]*windowsQuota)
		a.scopes = make(map[int]*windowsQuota)
	}
	account, scope := a.accounts[r.UserID], a.scopes[r.ScopeID]
	full := func(q *windowsQuota, conns, ips int) bool {
		return q != nil && ((conns > 0 && q.active >= conns) || (ips > 0 && q.addresses[ip] == 0 && len(q.addresses) >= ips))
	}
	if full(account, r.AccountConnections, r.AccountIPs) || full(scope, r.MaxConnections, r.MaxIPs) {
		return nil, false
	}
	acquire := func(bucket map[int]*windowsQuota, id int) {
		q := bucket[id]
		if q == nil {
			q = &windowsQuota{addresses: map[string]int{}}
			bucket[id] = q
		}
		q.active++
		q.addresses[ip]++
	}
	acquire(a.accounts, r.UserID)
	acquire(a.scopes, r.ScopeID)
	return func() {
		a.Lock()
		defer a.Unlock()
		release := func(bucket map[int]*windowsQuota, id int) {
			q := bucket[id]
			q.active--
			q.addresses[ip]--
			if q.addresses[ip] == 0 {
				delete(q.addresses, ip)
			}
			if q.active == 0 {
				delete(bucket, id)
			}
		}
		release(a.accounts, r.UserID)
		release(a.scopes, r.ScopeID)
	}, true
}

func windowsLocalStates() []localRuleState {
	protocolGuardMu.Lock()
	defer protocolGuardMu.Unlock()
	states := make([]localRuleState, 0, len(protocolGuards))
	for _, server := range protocolGuards {
		select {
		case <-server.done:
			continue
		default:
		}
		r := server.rule
		if r.TunnelID > 0 && r.BindAddress == "127.0.0.1" {
			continue
		}
		if r.TunnelID > 0 {
			windowsClients.Lock()
			active := windowsClients.rules[r.RuleID]
			windowsClients.Unlock()
			if active.upstreamPort > 0 {
				r.TargetIP, r.TargetPort = active.upstreamIP, active.upstreamPort
			}
		}
		states = append(states, localRuleState{TunnelID: r.TunnelID, Port: strconv.Itoa(r.ListenPort), RuleID: r.RuleID, TargetIP: r.TargetIP, TargetPort: r.TargetPort, Protocol: r.Protocol, ForwardType: "guard"})
	}
	sort.Slice(states, func(i, j int) bool { return states[i].RuleID < states[j].RuleID })
	return states
}

// Report the tail of a short-lived listener even when it is removed or
// replaced between two periodic samples. Each port has one durable baseline,
// so drain older epochs before sampling a replacement on the same port.
type windowsFinalSample struct {
	state  localRuleState
	sample nativeTrafficSample
}

var windowsFinal = struct {
	sync.Mutex
	byPort map[string][]windowsFinalSample
}{byPort: make(map[string][]windowsFinalSample)}

func windowsRetire(s *protocolGuardServer) {
	counts := trafficCounters{In: s.trafficIn.Load(), Out: s.trafficOut.Load(), Connections: s.trafficConns.Load()}
	if counts == (trafficCounters{}) {
		return
	}
	port := strconv.Itoa(s.rule.ListenPort)
	tail := windowsFinalSample{
		state:  localRuleState{Port: port, RuleID: s.rule.RuleID, ForwardType: "guard", Protocol: s.rule.Protocol},
		sample: nativeTrafficSample{source: trafficSourceGuardNative, epoch: s.trafficEpoch, counters: counts},
	}
	windowsFinal.Lock()
	windowsFinal.byPort[port] = append(windowsFinal.byPort[port], tail)
	windowsFinal.Unlock()
}

// Called only by the serialized traffic collector. Copy queued samples before
// reading disk, without holding a lock needed by the heartbeat.
func windowsTrafficSnapshot() ([]localRuleState, map[string]nativeTrafficSample) {
	active := windowsLocalStates()
	samples := guardNativeTrafficSnapshot(active)
	windowsFinal.Lock()
	queues := make(map[string][]windowsFinalSample, len(windowsFinal.byPort))
	for port, queue := range windowsFinal.byPort {
		queues[port] = queue
	}
	windowsFinal.Unlock()
	states := make([]localRuleState, 0, len(active)+len(queues))
	pending := make(map[string]bool)
	for port, queue := range queues {
		head := queue[0]
		prev := readPrevState(port)
		counts := head.sample.counters
		if prev.ruleID == head.state.RuleID && prev.byteEpoch == head.sample.epoch && prev.in == counts.In && prev.out == counts.Out && prev.conns == counts.Connections {
			windowsFinal.Lock()
			if len(windowsFinal.byPort[port]) == 1 {
				delete(windowsFinal.byPort, port)
			} else {
				windowsFinal.byPort[port] = windowsFinal.byPort[port][1:]
			}
			windowsFinal.Unlock()
			if len(queue) == 1 {
				continue
			}
			head = queue[1]
		}
		pending[port] = true
		states = append(states, head.state)
		samples[port] = head.sample
	}
	for _, state := range active {
		if !pending[state.Port] {
			if _, ok := samples[state.Port]; ok {
				states = append(states, state)
			}
		}
	}
	return states, samples
}

func windowsApply(cfg Config, plan windowsPlan, report func(action, bool, string)) error {
	if (plan.Version != 1 && plan.Version != 2 && plan.Version != 3) || plan.Rules == nil || (plan.Version >= 2 && (plan.Exits == nil || plan.Bridges == nil)) {
		return errors.New("unsupported Windows runtime snapshot")
	}
	desired := make(map[int]windowsRule)
	seen := make(map[int]bool)
	for _, r := range plan.Rules {
		if r.RuleID <= 0 || seen[r.RuleID] || (r.Op != "remove" && r.Op != "apply") {
			return errors.New("invalid or duplicate Windows rule")
		}
		seen[r.RuleID] = true
		if r.Op == "remove" || r.Unsupported != "" {
			continue
		}
		if r.ListenPort < 1 || r.ListenPort > 65535 || r.TargetPort < 1 || r.TargetPort > 65535 || r.TargetIP == "" || r.UserID <= 0 || r.ScopeID <= 0 ||
			(r.Protocol != "tcp" && r.Protocol != "udp" && r.Protocol != "both") || r.MaxConnections < 0 || r.MaxIPs < 0 || r.AccountConnections < 0 || r.AccountIPs < 0 {
			return fmt.Errorf("invalid Windows rule %d", r.RuleID)
		}
	}
	for _, bridge := range plan.Bridges {
		if seen[bridge.RuleID] || bridge.RuleID <= 0 || bridge.TunnelID <= 0 || bridge.BindAddress != "127.0.0.1" || bridge.ListenPort < 1 || bridge.ListenPort > 65535 || bridge.TargetIP == "" || bridge.TargetPort < 1 || bridge.TargetPort > 65535 {
			return errors.New("invalid tunnel bridge")
		}
		seen[bridge.RuleID] = true
	}
	plan.Rules = append([]windowsRule{}, plan.Rules...)
	failed := make(map[int]string)
	if err := reconcileWindowsTunnels(&plan, failed); err != nil {
		return err
	}
	for _, bridge := range plan.Bridges {
		if c := windowsChildren[bridge.TunnelID]; c != nil && c.exit.TunnelID == bridge.TunnelID {
			plan.Rules = append(plan.Rules, windowsRule{guardRule: bridge, Op: "apply", bridge: true, Running: true})
		}
	}
	for _, r := range plan.Rules {
		if r.Op == "apply" && r.Unsupported == "" {
			desired[r.RuleID] = r
		}
	}
	windowsClients.Lock()
	previous := windowsClients.rules
	windowsClients.rules = desired
	windowsClients.Unlock()
	// Close stale listeners first so a port can move between two rules in a single update.
	protocolGuardMu.Lock()
	existing := make(map[string]*protocolGuardServer, len(protocolGuards))
	for id, s := range protocolGuards {
		existing[id] = s
	}
	protocolGuardMu.Unlock()
	for id, s := range existing {
		next, keep := desired[s.rule.RuleID]
		select {
		case <-s.done:
			keep = false
		default:
		}
		old := previous[s.rule.RuleID]
		if !keep || old.UserID != next.UserID || old.ScopeID != next.ScopeID || guardRoutingSignature(next.guardRule) != guardRoutingSignature(s.rule) {
			stopProtocolGuard(id)
			// The panel explicitly ignores traffic for disabled/deleted rules.
			// Preserve the previous epoch only for a still-owned active rule.
			if current, active := desired[s.rule.RuleID]; active && !old.bridge && current.UserID == old.UserID {
				windowsRetire(s)
			}
			delete(existing, id)
		}
	}
	for _, r := range plan.Rules {
		a := action{TunnelID: r.TunnelID, RuleID: r.RuleID, Op: r.Op, IssuedAt: r.IssuedAt, StatusType: "rule", ForwardType: "guard", SourcePort: r.ListenPort, TargetPort: r.TargetPort, Protocol: r.Protocol}
		if r.upstreamPort > 0 {
			a.TargetPort = r.upstreamPort
		}
		// Only the entry reports rule status. An exit's local bridge is
		// part of the tunnel and must be ready before we mark it running.
		if r.bridge {
			if protocolGuardTargetsOwnListener(r.guardRule) {
				failed[r.TunnelID] = "Windows: tunnel bridge targets its own listener"
			} else if existing[guardID(r.guardRule)] == nil {
				if err := openProtocolGuard(cfg, r.guardRule); err != nil {
					failed[r.TunnelID] = err.Error()
				}
			}
			continue
		}
		switch {
		case r.Op == "remove":
			if r.Running {
				report(a, true, "")
			}
		case r.Unsupported != "":
			report(a, false, r.Unsupported)
		case protocolGuardTargetsOwnListener(r.guardRule):
			report(a, false, "Windows: forwarding target is the listener")
		default:
			if s := existing[guardID(r.guardRule)]; s != nil {
				s.updateRateLimits(r.guardRule)
				if !r.Running {
					report(a, true, "")
				}
			} else if err := openProtocolGuard(cfg, r.guardRule); err != nil {
				report(a, false, err.Error())
			} else {
				report(a, true, "")
			}
		}
	}
	for _, x := range plan.Exits {
		a := action{TunnelID: x.TunnelID, StatusType: "tunnel", SourcePort: x.SourcePort, TargetPort: x.SourcePort, ForwardType: x.ForwardType, Op: x.Op, IssuedAt: x.IssuedAt, Protocol: "tcp"}
		msg := x.Unsupported
		if msg == "" {
			msg = failed[x.TunnelID]
		}
		if msg != "" {
			if child := windowsChildren[x.TunnelID]; child != nil {
				child.stop(x.TunnelID)
				delete(windowsChildren, x.TunnelID)
			}
		}
		if msg != "" || x.Running != (x.Op == "apply") {
			report(a, msg == "", msg)
		}
	}
	return nil
}

func windowsHeartbeat(cfg Config) error {
	if err := ensureAgentInstallationRegistered(cfg); err != nil {
		return err
	}
	payload := windowsMetrics()
	payload["agentPlatform"] = "windows"
	payload["windowsRuntimeVersion"] = 3
	payload["agentVersion"] = Version
	payload["agentProcessId"] = os.Getpid()
	payload["agentProcessStartedAt"] = agentProcessStartedAt.Unix()
	payload["agentBootId"] = agentBootID
	payload["agentBootedAt"] = time.Now().Add(-windows.DurationSinceBoot()).Unix()
	payload["linkSpeedSupported"] = true
	payload["forwardTools"] = map[string]bool{"gost": true, "nginx": false, "iptables": false, "nftables": false, "realm": false, "socat": false}
	payload["forwardToolsCheckedAt"] = time.Now().UnixMilli()
	payload["ipv4Addresses"], payload["ipv6Addresses"] = publicAddressInventory()
	v4, v6 := publicIPs()
	if v4 != "" {
		payload["ipv4"] = v4
		payload["ip"] = v4
	}
	if v6 != "" {
		payload["ipv6"] = v6
	}
	local := make([]localRuntimeRuleState, 0)
	for _, s := range windowsLocalStates() {
		local = append(local, localRuntimeRuleState{TunnelID: s.TunnelID, Port: parseStatePort(s.Port), RuleID: s.RuleID, ForwardType: "guard", TargetIP: s.TargetIP, TargetPort: s.TargetPort, Protocol: s.Protocol, Ready: true})
	}
	payload["localState"] = map[string]any{"rules": local, "tunnels": windowsExits(), "services": []any{}}
	var resp struct {
		heartbeatResp
		WindowsRuntime *windowsPlan `json:"windowsRuntime"`
	}
	if err := postHeartbeat(cfg, "/api/agent/heartbeat", payload, &resp); err != nil {
		return err
	}
	if agentSuperseded.Load() || resp.ReconciliationCoalesced {
		return nil
	}
	if handlePanelMigrationDirective(cfg, resp.PanelMigration) {
		return nil
	}
	syncPanelURLFromResponse(resp.PanelURL)
	if resp.WindowsRuntime == nil {
		return errors.New("panel does not support Windows runtime v1; upgrade panel")
	}
	if err := windowsApply(cfg, *resp.WindowsRuntime, func(a action, ok bool, msg string) {
		if !ok {
			logf("Windows rule %d tunnel %d: %s", a.RuleID, a.TunnelID, msg)
		}
		enqueueActionStatusReport(cfg, a, ok, msg)
	}); err != nil {
		return err
	}
	for i := range resp.TunnelProbes {
		probe := &resp.TunnelProbes[i]
		if probe.ReverseGost != nil && probe.ReverseGost.CAFile != "" {
			probe.ReverseGost.CAFile, _ = windowsReverseFiles(probe.TunnelID)
		}
	}
	for i := range resp.SelfTests {
		test := &resp.SelfTests[i]
		if test.ReverseGost != nil && test.ReverseGost.CAFile != "" {
			test.ReverseGost.CAFile, _ = windowsReverseFiles(test.TunnelID)
		}
	}
	applyHeartbeatState(resp.heartbeatResp)
	for _, task := range resp.SelfTests {
		enqueueSelfTest(cfg, task)
	}
	for _, task := range resp.LinkSpeedTasks {
		go handleLinkSpeedTask(cfg, task)
	}
	for _, task := range resp.StreamUnlockTests {
		go handleStreamUnlockTask(cfg, task)
	}
	if resp.ForceTCPing {
		agentMetricsForceTCPing.Store(true)
	}
	if resp.TrafficReportInterval > 0 {
		setActiveTrafficReportIntervalSeconds(resp.TrafficReportInterval)
	}
	wakeAgentMetricsScheduler()
	return nil
}

func windowsLoop(ctx context.Context, cfg Config) {
	agentBootID = windowsBootID()
	startAgentLogMaintenance()
	startActionStatusReporter()
	agentPresenceSupported.Store(true)
	go agentPresenceLoop(cfg)
	go agentMetricsScheduler(cfg)
	go agentEventStream(cfg)
	defer func() {
		_ = windowsApply(cfg, windowsPlan{Version: 1, Rules: []windowsRule{}}, func(action, bool, string) {})
	}()
	delay := time.Duration(cfg.Interval) * time.Second
	if delay < 3*time.Second || delay > 15*time.Second {
		delay = 10 * time.Second
	}
	logf("Windows Agent %s started", strings.TrimSpace(Version))
	for ctx.Err() == nil {
		if !agentSuperseded.Load() {
			if err := windowsHeartbeat(cfg); err != nil {
				logAgentCommError("windows-heartbeat", err)
				recordPanelMigrationHeartbeatFailure(cfg, err)
			} else {
				recordPanelMigrationHeartbeatSuccess()
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-heartbeatWakeCh:
		case <-time.After(delay):
		}
	}
}
