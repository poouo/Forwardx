package main

import (
	"context"
	"fmt"
	"hash/fnv"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

func runShell(cmd string) bool {
	ok, _ := runShellWithOutput(cmd)
	return ok
}

func runShellWithOutput(cmd string) (bool, string) {
	deferReload := false
	if strings.HasPrefix(cmd, cleanupPrefix) {
		if names := standaloneCleanupNames(cmd); len(names) > 0 {
			found := false
			for _, name := range names {
				if strings.Contains(name, "@") || hasManagedServiceResidue(name) {
					found = true
					break
				}
			}
			if !found {
				return true, ""
			}
			deferReload = true
			cmd = deferredCleanupShell(cmd)
		}
	}
	if len(cmd) > shellInlineMaxBytes {
		logVerbosef("exec: long shell command bytes=%d via temp script", len(cmd))
	} else {
		logVerbosef("exec: %s", cmd)
	}
	started := time.Now()
	ctx, cancel := context.WithTimeout(context.Background(), actionShellTimeout)
	defer cancel()
	c, cleanup, viaTemp, err := shellCommand(ctx, cmd)
	if err != nil {
		logf("exec failed before start err=%v %s", err, shellCommandLogSummary(cmd))
		return false, compactShellFailureOutput(nil, err, false)
	}
	out, err := c.CombinedOutput()
	cleanup()
	retriedViaTemp := false
	if isArgumentListTooLong(err) && !viaTemp && ctx.Err() != context.DeadlineExceeded {
		logf("exec retry via temp script after argument list too long bytes=%d", len(cmd))
		c, cleanup, _, err = shellCommandTempScript(ctx, cmd)
		if err != nil {
			logf("exec failed before temp retry err=%v %s", err, shellCommandLogSummary(cmd))
			return false, compactShellFailureOutput(nil, err, false)
		}
		retriedViaTemp = true
		viaTemp = true
		out, err = c.CombinedOutput()
		cleanup()
	}
	elapsed := time.Since(started)
	if len(out) > 0 && (err != nil || ctx.Err() == context.DeadlineExceeded || agentVerboseLogs) {
		logf("%s", strings.TrimSpace(string(out)))
	}
	if ctx.Err() == context.DeadlineExceeded {
		logf("exec timeout duration=%s temp=%v retriedTemp=%v outputBytes=%d %s", elapsed.Round(time.Millisecond), viaTemp, retriedViaTemp, len(out), shellCommandLogSummary(cmd))
		return false, compactShellFailureOutput(out, ctx.Err(), true)
	}
	if err != nil {
		logf("exec failed duration=%s temp=%v retriedTemp=%v outputBytes=%d err=%v %s", elapsed.Round(time.Millisecond), viaTemp, retriedViaTemp, len(out), err, shellCommandLogSummary(cmd))
		return false, compactShellFailureOutput(out, err, false)
	}
	if elapsed >= actionShellSlowThreshold {
		logf("exec slow duration=%s temp=%v retriedTemp=%v outputBytes=%d %s", elapsed.Round(time.Millisecond), viaTemp, retriedViaTemp, len(out), shellCommandLogSummary(cmd))
	}
	if deferReload && strings.HasSuffix(strings.TrimSpace(string(out)), reloadSignal) {
		if !systemdManagedServiceBatcher.enqueue(managedServiceStartRequest{reloadOnly: true}) {
			return false, "systemd daemon-reload failed after service cleanup"
		}
	}
	return true, ""
}

func runShellQuiet(cmd string) bool {
	if strings.TrimSpace(cmd) == "" {
		return true
	}
	started := time.Now()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	c, cleanup, viaTemp, err := shellCommand(ctx, cmd)
	if err != nil {
		return false
	}
	err = c.Run()
	cleanup()
	retriedViaTemp := false
	if isArgumentListTooLong(err) && !viaTemp && ctx.Err() != context.DeadlineExceeded {
		c, cleanup, _, err = shellCommandTempScript(ctx, cmd)
		if err != nil {
			return false
		}
		retriedViaTemp = true
		viaTemp = true
		err = c.Run()
		cleanup()
	}
	elapsed := time.Since(started)
	ok := err == nil && ctx.Err() != context.DeadlineExceeded
	if ctx.Err() == context.DeadlineExceeded {
		logf("exec quiet timeout duration=%s temp=%v retriedTemp=%v %s", elapsed.Round(time.Millisecond), viaTemp, retriedViaTemp, shellCommandLogSummary(cmd))
	} else if elapsed >= actionShellSlowThreshold {
		logf("exec quiet slow ok=%v duration=%s temp=%v retriedTemp=%v %s", ok, elapsed.Round(time.Millisecond), viaTemp, retriedViaTemp, shellCommandLogSummary(cmd))
	}
	return ok
}

// Waiting for listeners can use many workers. Bound only the external command
// batches, before their execution timeout starts, to limit process bursts.
var shellBatchSlots = make(chan struct{}, shellBatchLimit(runtime.GOMAXPROCS(0)))

func shellBatchLimit(cores int) int {
	return min(8, max(2, cores*2))
}

func runShellBatch(commands []string) bool {
	ok, _ := runShellBatchWithOutput(commands)
	return ok
}

func runShellBatchWithOutput(commands []string) (bool, string) {
	filtered := groupManagedCleanupCommands(commands)
	if len(filtered) == 0 {
		return true, ""
	}
	start := time.Now()
	shellBatchSlots <- struct{}{}
	defer func() { <-shellBatchSlots }()
	if waited := time.Since(start); waited >= actionQueueSlowWaitThreshold && shouldLogAgentReport("shell-batch-wait", agentReportLogInterval) {
		logf("shell batch wait slow duration=%s slots=%d", waited.Round(time.Millisecond), cap(shellBatchSlots))
	}
	if len(filtered) == 1 {
		return runShellWithOutput(filtered[0])
	}
	var script strings.Builder
	script.WriteString("set +e\n")
	script.WriteString("__forwardx_status=0\n")
	for _, cmd := range filtered {
		script.WriteString("(\n")
		script.WriteString(cmd)
		script.WriteString("\n) || __forwardx_status=1\n")
	}
	script.WriteString("exit $__forwardx_status\n")
	return runShellWithOutput(script.String())
}

func compactShellFailureOutput(out []byte, err error, timedOut bool) string {
	detail := strings.Join(strings.Fields(string(out)), " ")
	if detail == "" {
		switch {
		case timedOut:
			detail = "command timed out"
		case err != nil:
			detail = err.Error()
		}
	}
	const maxRunes = 240
	runes := []rune(detail)
	if len(runes) > maxRunes {
		return "..." + string(runes[len(runes)-(maxRunes-3):])
	}
	return detail
}

func isArgumentListTooLong(err error) bool {
	return err != nil && strings.Contains(strings.ToLower(err.Error()), "argument list too long")
}

func shellCommandLogSummary(cmd string) string {
	h := fnv.New64a()
	_, _ = h.Write([]byte(cmd))
	return fmt.Sprintf("cmdHash=%016x cmdBytes=%d", h.Sum64(), len(cmd))
}

func shellCommand(ctx context.Context, cmd string) (*exec.Cmd, func(), bool, error) {
	if len(cmd) <= shellInlineMaxBytes {
		return exec.CommandContext(ctx, "sh", "-lc", cmd), func() {}, false, nil
	}
	return shellCommandTempScript(ctx, cmd)
}

func shellCommandTempScript(ctx context.Context, cmd string) (*exec.Cmd, func(), bool, error) {
	dir := filepath.Join(os.TempDir(), "forwardx-agent")
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, func() {}, true, err
	}
	file, err := os.CreateTemp(dir, "shell-*.sh")
	if err != nil {
		return nil, func() {}, true, err
	}
	path := file.Name()
	cleanup := func() {
		_ = os.Remove(path)
	}
	if _, err := file.WriteString("#!/bin/sh\n" + cmd + "\n"); err != nil {
		_ = file.Close()
		cleanup()
		return nil, func() {}, true, err
	}
	if err := file.Close(); err != nil {
		cleanup()
		return nil, func() {}, true, err
	}
	if err := os.Chmod(path, 0700); err != nil {
		cleanup()
		return nil, func() {}, true, err
	}
	return exec.CommandContext(ctx, "sh", path), cleanup, true, nil
}

func listenPortOwnerSummary(port int) string {
	if port <= 0 {
		return ""
	}
	portText := strconv.Itoa(port)
	type probe struct {
		name       string
		args       []string
		filterPort bool
	}
	probes := []probe{
		{name: "ss", args: []string{"-ltnup"}, filterPort: true},
		{name: "lsof", args: []string{"-nP", "-iTCP:" + portText, "-sTCP:LISTEN"}},
		{name: "lsof", args: []string{"-nP", "-iUDP:" + portText}},
		{name: "fuser", args: []string{"-v", "-n", "tcp", portText}},
		{name: "fuser", args: []string{"-v", "-n", "udp", portText}},
	}
	for _, p := range probes {
		if _, err := exec.LookPath(p.name); err != nil {
			continue
		}
		out, _ := commandCombinedOutputWithTimeout(3*time.Second, p.name, p.args...)
		text := strings.TrimSpace(string(out))
		if p.filterPort {
			text = filterListenPortLines(text, portText)
		}
		if text == "" {
			continue
		}
		return compactLogOutput(p.name + " " + strings.Join(p.args, " ") + ": " + text)
	}
	return ""
}

func filterListenPortLines(text, portText string) string {
	if strings.TrimSpace(text) == "" {
		return ""
	}
	lines := strings.Split(text, "\n")
	matched := []string{}
	for _, line := range lines {
		line = strings.TrimSpace(line)
		if listenPortLineMatches(line, portText) {
			matched = append(matched, line)
		}
	}
	return strings.Join(matched, "\n")
}

func listenPortLineMatches(line, portText string) bool {
	needle := ":" + portText
	offset := 0
	for {
		idx := strings.Index(line[offset:], needle)
		if idx < 0 {
			return false
		}
		end := offset + idx + len(needle)
		if end >= len(line) || line[end] < '0' || line[end] > '9' {
			return true
		}
		offset = end
	}
}

func compactLogOutput(text string) string {
	lines := strings.Split(strings.ReplaceAll(strings.TrimSpace(text), "\r\n", "\n"), "\n")
	parts := []string{}
	for _, line := range lines {
		line = strings.Join(strings.Fields(line), " ")
		if line != "" {
			parts = append(parts, line)
		}
	}
	compact := strings.Join(parts, " | ")
	if len(compact) > 900 {
		return compact[:900] + "..."
	}
	return compact
}

// compactLogField keeps control-plane values on one log line. Values are
// normally generated by the panel, but stripping newlines also protects the
// local diagnostic file if a malformed value is ever returned.
func compactLogField(value string, limit int) string {
	cleaned := strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return ' '
		}
		return r
	}, value)
	compact := strings.Join(strings.Fields(strings.TrimSpace(cleaned)), " ")
	if compact == "" {
		return "-"
	}
	if limit > 0 && len(compact) > limit {
		return compact[:limit] + "..."
	}
	return compact
}
