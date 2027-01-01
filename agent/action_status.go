package main

import (
	"fmt"
	"strings"
	"sync"
	"time"
)

const actionStatusBatchSize = 200
const actionStatusFlushInterval = 100 * time.Millisecond
const actionStatusRetryMinDelay = time.Second
const actionStatusRetryMaxDelay = 30 * time.Second

type actionStatusPayload struct {
	Op                  string `json:"op,omitempty"`
	Success             bool   `json:"success"`
	RuleID              int    `json:"ruleId"`
	TunnelID            int    `json:"tunnelId"`
	StatusType          string `json:"statusType,omitempty"`
	SourcePort          int    `json:"sourcePort,omitempty"`
	TargetPort          int    `json:"targetPort,omitempty"`
	IsRunning           bool   `json:"isRunning"`
	Message             string `json:"message,omitempty"`
	ForwardType         string `json:"forwardType,omitempty"`
	Protocol            string `json:"protocol,omitempty"`
	IssuedAt            int64  `json:"issuedAt,omitempty"`
	ConsecutiveFailures int    `json:"consecutiveFailures,omitempty"`
	RetryNotBefore      int64  `json:"retryNotBefore,omitempty"`
}

type actionStatusReport struct {
	key     string
	cfg     Config
	payload actionStatusPayload
}

type queuedActionStatusReport = actionStatusReport

var actionStatusReportsMu sync.Mutex
var actionStatusReports = map[string]actionStatusReport{}
var actionStatusReportOrder []string
var actionStatusLatestIssuedAt = map[string]int64{}
var actionStatusReporterOnce sync.Once
var actionStatusReporterWake = make(chan struct{}, 1)

func actionStatusReportKey(payload actionStatusPayload) string {
	statusType := strings.TrimSpace(payload.StatusType)
	if statusType == "" {
		statusType = "rule"
	}
	if statusType == "runtime" {
		return fmt.Sprintf("runtime:%s", strings.TrimSpace(payload.ForwardType))
	}
	return fmt.Sprintf("%s:%d:%d:%d", statusType, payload.RuleID, payload.TunnelID, payload.SourcePort)
}

func enqueueActionStatusReport(cfg Config, a action, success bool, message string) {
	// A reverse entry group starts its business listeners atomically. There
	// are no separate rule actions to acknowledge their status.
	if a.StatusType == "tunnel" && a.Fxp != nil && a.Fxp.Reverse && a.Fxp.Role == "reverse-entry-group" {
		for _, entry := range a.Fxp.Entries {
			if entry.RuleID <= 0 || entry.ListenPort <= 0 || entry.TunnelID != a.TunnelID {
				continue
			}
			enqueueActionStatusReport(cfg, action{
				Op: a.Op, StatusType: "rule", RuleID: entry.RuleID, TunnelID: a.TunnelID,
				SourcePort: entry.ListenPort, TargetPort: entry.TargetPort, Protocol: entry.Protocol,
				ForwardType: a.ForwardType, IssuedAt: a.IssuedAt, ConfigRevision: a.ConfigRevision,
			}, success, message)
		}
	}
	running := success
	if a.Op == "remove" && a.StatusType != "runtime" {
		// Older panels only understand isRunning. A failed removal cannot
		// confirm the listener stopped, so keep it eligible for cleanup.
		running = !success
	}
	payload := actionStatusPayload{
		Op:          a.Op,
		Success:     success,
		RuleID:      a.RuleID,
		TunnelID:    a.TunnelID,
		StatusType:  strings.TrimSpace(a.StatusType),
		SourcePort:  a.SourcePort,
		TargetPort:  a.TargetPort,
		IsRunning:   running,
		Message:     strings.TrimSpace(message),
		ForwardType: strings.TrimSpace(a.ForwardType),
		Protocol:    strings.TrimSpace(a.Protocol),
		IssuedAt:    a.IssuedAt,
	}
	if payload.StatusType == "" {
		payload.StatusType = "rule"
	}
	if !running && payload.StatusType == "rule" && strings.TrimSpace(a.Op) == "apply" && a.ConfigRevision > 0 {
		// This report is emitted during execution, before the worker persists
		// the result. Read the previous matching result without incrementing it.
		desiredActionRecordMu.Lock()
		ensureDesiredActionRecordsLoadedLocked()
		previous, exists := desiredActionRecordsMem[desiredActionKey(a)]
		payload.ConsecutiveFailures = 1
		if desiredActionRecordMatches(previous, exists, desiredActionSignature(a)) && !previous.Success {
			payload.ConsecutiveFailures = previous.Failures + 1
			if payload.ConsecutiveFailures > 1000000 {
				payload.ConsecutiveFailures = 1000000
			}
		}
		desiredActionRecordMu.Unlock()
		payload.RetryNotBefore = time.Now().Add(desiredActionFailureRetryInterval).UnixMilli()
	}
	key := actionStatusReportKey(payload)
	actionStatusReportsMu.Lock()
	latestIssuedAt := actionStatusLatestIssuedAt[key]
	if latestIssuedAt > 0 && (payload.IssuedAt <= 0 || payload.IssuedAt < latestIssuedAt) {
		actionStatusReportsMu.Unlock()
		return
	}
	if payload.IssuedAt > latestIssuedAt {
		actionStatusLatestIssuedAt[key] = payload.IssuedAt
	}
	if _, exists := actionStatusReports[key]; !exists {
		actionStatusReportOrder = append(actionStatusReportOrder, key)
	}
	actionStatusReports[key] = actionStatusReport{key: key, cfg: cfg, payload: payload}
	pending := len(actionStatusReports)
	actionStatusReportsMu.Unlock()
	if pending >= actionStatusBatchSize {
		wakeActionStatusReporter()
		return
	}
	wakeActionStatusReporter()
}

func wakeActionStatusReporter() {
	select {
	case actionStatusReporterWake <- struct{}{}:
	default:
	}
}

func takeActionStatusReports(limit int) []actionStatusReport {
	if limit <= 0 {
		return nil
	}
	actionStatusReportsMu.Lock()
	defer actionStatusReportsMu.Unlock()
	if len(actionStatusReportOrder) == 0 {
		return nil
	}
	if limit > len(actionStatusReportOrder) {
		limit = len(actionStatusReportOrder)
	}
	reports := make([]actionStatusReport, 0, limit)
	consumed := 0
	for consumed < len(actionStatusReportOrder) && len(reports) < limit {
		key := actionStatusReportOrder[consumed]
		consumed++
		report, ok := actionStatusReports[key]
		if !ok {
			continue
		}
		delete(actionStatusReports, key)
		reports = append(reports, report)
	}
	actionStatusReportOrder = append([]string(nil), actionStatusReportOrder[consumed:]...)
	return reports
}

func pendingActionStatusReportCount() int {
	actionStatusReportsMu.Lock()
	defer actionStatusReportsMu.Unlock()
	return len(actionStatusReports)
}

func restoreActionStatusReports(reports []actionStatusReport) {
	if len(reports) == 0 {
		return
	}
	actionStatusReportsMu.Lock()
	defer actionStatusReportsMu.Unlock()
	toRestore := make([]string, 0, len(reports))
	for index := len(reports) - 1; index >= 0; index-- {
		report := reports[index]
		latestIssuedAt := actionStatusLatestIssuedAt[report.key]
		if latestIssuedAt > 0 && (report.payload.IssuedAt <= 0 || report.payload.IssuedAt < latestIssuedAt) {
			continue
		}
		if _, newerExists := actionStatusReports[report.key]; newerExists {
			continue
		}
		actionStatusReports[report.key] = report
		toRestore = append(toRestore, report.key)
	}
	for i, j := 0, len(toRestore)-1; i < j; i, j = i+1, j-1 {
		toRestore[i], toRestore[j] = toRestore[j], toRestore[i]
	}
	if len(toRestore) > 0 {
		actionStatusReportOrder = append(toRestore, actionStatusReportOrder...)
	}
}

func requeueActionStatusReports(reports []queuedActionStatusReport) {
	restoreActionStatusReports(reports)
}

func startActionStatusReporter() {
	actionStatusReporterOnce.Do(func() {
		go actionStatusReporterLoop()
	})
}

func actionStatusReporterLoop() {
	retryDelay := actionStatusRetryMinDelay
	var backlogSince time.Time
	var backlogPeak int
	var backlogFailures int
	for {
		<-actionStatusReporterWake
		time.Sleep(actionStatusFlushInterval)
		for {
			reports := takeActionStatusReports(actionStatusBatchSize)
			if len(reports) == 0 {
				break
			}
			if err := sendActionStatusReports(reports); err != nil {
				restoreActionStatusReports(reports)
				pending := pendingActionStatusReportCount()
				if backlogSince.IsZero() {
					backlogSince = time.Now()
				}
				if pending > backlogPeak {
					backlogPeak = pending
				}
				backlogFailures++
				if shouldLogAgentReport("action-status-batch-failed", agentReportLogInterval) {
					logf("action status batch failed count=%d pending=%d backlogAge=%s backlogPeak=%d consecutiveFailures=%d retry=%s: %v", len(reports), pending, time.Since(backlogSince).Round(time.Millisecond), backlogPeak, backlogFailures, retryDelay, err)
				}
				time.Sleep(retryDelay)
				if retryDelay < actionStatusRetryMaxDelay {
					retryDelay *= 2
					if retryDelay > actionStatusRetryMaxDelay {
						retryDelay = actionStatusRetryMaxDelay
					}
				}
				wakeActionStatusReporter()
				break
			}
			retryDelay = actionStatusRetryMinDelay
			pending := pendingActionStatusReportCount()
			if !backlogSince.IsZero() {
				if pending > backlogPeak {
					backlogPeak = pending
				}
				if pending == 0 {
					age := time.Since(backlogSince).Round(time.Millisecond)
					if shouldLogAgentReport("action-status-backlog-recovered", agentReportLogInterval) {
						logf("action status backlog recovered age=%s peak=%d failures=%d", age, backlogPeak, backlogFailures)
					}
					backlogSince = time.Time{}
					backlogPeak = 0
					backlogFailures = 0
				} else if shouldLogAgentReport("action-status-backlog-progress", agentReportLogInterval) {
					logf("action status backlog continues pending=%d age=%s peak=%d failures=%d", pending, time.Since(backlogSince).Round(time.Millisecond), backlogPeak, backlogFailures)
				}
			}
			if agentVerboseLogs {
				logf("action status batch reported count=%d pending=%d", len(reports), pending)
			}
		}
	}
}

func sendActionStatusReports(reports []queuedActionStatusReport) error {
	if len(reports) == 0 {
		return nil
	}
	type reportGroup struct {
		cfg     Config
		reports []queuedActionStatusReport
	}
	groupsByKey := map[string]*reportGroup{}
	groupOrder := make([]string, 0, 2)
	for _, report := range reports {
		key := strings.TrimSpace(report.cfg.PanelURL) + "\x00" + report.cfg.Token
		group := groupsByKey[key]
		if group == nil {
			group = &reportGroup{cfg: report.cfg}
			groupsByKey[key] = group
			groupOrder = append(groupOrder, key)
		}
		group.reports = append(group.reports, report)
	}
	for _, key := range groupOrder {
		group := groupsByKey[key]
		statuses := make([]actionStatusPayload, 0, len(group.reports))
		for _, report := range group.reports {
			statuses = append(statuses, report.payload)
		}
		var out map[string]any
		err := post(group.cfg, "/api/agent/rule-status-batch", map[string]any{"statuses": statuses}, &out)
		if err == nil {
			continue
		}
		if !actionStatusBatchUnsupported(err) {
			return err
		}
		if shouldLogAgentReport("action-status-batch-fallback", agentReportLogInterval) {
			logf("action status batch unsupported; falling back to single reports count=%d", len(group.reports))
		}
		for index, report := range group.reports {
			var singleOut map[string]any
			if singleErr := post(report.cfg, "/api/agent/rule-status", report.payload, &singleOut); singleErr != nil {
				if shouldLogAgentReport("action-status-batch-fallback-failed", agentReportLogInterval) {
					logf("action status single-report fallback failed sent=%d remaining=%d: %v", index, len(group.reports)-index, singleErr)
				}
				return singleErr
			}
		}
		if shouldLogAgentReport("action-status-batch-fallback-ok", agentReportLogInterval) {
			logf("action status single-report fallback completed count=%d", len(group.reports))
		}
	}
	return nil
}

func actionStatusBatchUnsupported(err error) bool {
	if err == nil {
		return false
	}
	message := strings.ToLower(err.Error())
	return strings.Contains(message, "404") ||
		strings.Contains(message, "405") ||
		strings.Contains(message, "not found") ||
		strings.Contains(message, "invalid encrypted request")
}
