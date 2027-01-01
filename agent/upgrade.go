package main

import (
	"encoding/hex"
	"fmt"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"
)

const selfUpgradeLockDir = "/var/lock/forwardx-agent-upgrade"

// SSE and heartbeats can deliver the same request. The launcher exits before
// the installer, so only debounce launches here. The installer owns the lock
// until it finishes, even when that takes longer than the retry interval.
type upgradeGate struct {
	mu         sync.Mutex
	lastLaunch time.Time
}

var selfUpgradeGate upgradeGate

func (g *upgradeGate) tryStart(now time.Time, lockDir string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	if !g.lastLaunch.IsZero() && now.Sub(g.lastLaunch) < time.Minute {
		return false
	}
	if _, err := os.Stat(lockDir); err == nil {
		return false
	}
	g.lastLaunch = now
	return true
}

func selfUpgrade(cfg Config, up *agentUpgrade) {
	if isLegacyPanelMigrationUpgrade(up) {
		handleLegacyPanelMigrationUpgrade(cfg, up)
		return
	}
	panel := strings.TrimRight(up.PanelURL, "/")
	if panel == "" {
		panel = currentPanelURL(cfg)
	}
	parsedPanel, err := url.Parse(panel)
	hash := strings.TrimSpace(up.InstallerSHA256)
	checksum, hashErr := hex.DecodeString(hash)
	if err != nil || parsedPanel.Hostname() == "" || (parsedPanel.Scheme != "https" && parsedPanel.Scheme != "http") || (hash != "" && (hashErr != nil || len(checksum) != 32)) || (hash == "" && parsedPanel.Scheme != "https") {
		logf("self-upgrade rejected: use an authenticated installer checksum or an HTTPS panel")
		return
	}
	installPath := "/api/agent/install.sh"
	protocols := "=https"
	verifyInstaller := ""
	if hash != "" {
		installPath += "?mode=upgrade"
		protocols = "=http,https"
		verifyInstaller = fmt.Sprintf(`if ! printf '%%s  %%s\n' %s "$tmp" | sha256sum -c >/dev/null 2>&1; then upgrade_log checksum-failed; exit 1; fi; `, shellQuote(hash))
	}
	if !selfUpgradeGate.tryStart(time.Now(), selfUpgradeLockDir) {
		return
	}
	releaseVersion := strings.TrimSpace(up.ReleaseVersion)
	installEnv := fmt.Sprintf("PANEL_URL=%s", shellQuote(panel))
	if releaseVersion != "" {
		installEnv += fmt.Sprintf(" FORWARDX_AGENT_RELEASE_VERSION=%s", shellQuote(releaseVersion))
	}
	// Download and syntax-check the installer before execution. The installer
	// reads the existing token from config.json, so it never needs to appear in
	// argv or shell history. A filesystem lock also covers duplicate upgrade
	// requests delivered to separate agent processes.
	installURL := shellQuote(panel + installPath)
	// The installer runs asynchronously after the launcher exits. Keep a small
	// stage record in the normal Agent log and the installer output in a
	// separate file, so failures remain diagnosable even when systemd-run is
	// used (its journal is not normally included in Agent support bundles).
	upgradeTarget := shellQuote(strings.TrimSpace(up.TargetVersion))
	upgradeRelease := shellQuote(releaseVersion)
	upgradeLogPath := shellQuote(agentLogDir + "/agent-upgrade.log")
	upgradeCmd := fmt.Sprintf(`sleep 1; upgrade_log(){ stage="$1"; shift; printf '%%s self-upgrade stage=%%s target=%%s release=%%s %%s\n' "$(date -u +%%Y-%%m-%%dT%%H:%%M:%%SZ)" "$stage" %s %s "$*" >> %s 2>/dev/null || true; }; lock=%s; if ! mkdir -p /var/lock || ! mkdir "$lock" 2>/dev/null; then upgrade_log lock-skipped; exit 0; fi; tmp=""; cleanup(){ [ -z "$tmp" ] || rm -f "$tmp"; rmdir "$lock" 2>/dev/null || true; }; trap cleanup EXIT; upgrade_log lock-acquired; tmp=$(mktemp /tmp/forwardx-agent-upgrade.XXXXXX) || { upgrade_log temp-file-failed; exit 1; }; if ! curl -fsSL --proto %s --proto-redir '=https' --connect-timeout 15 --max-time 90 --speed-limit 1024 --speed-time 60 %s -o "$tmp"; then upgrade_log download-failed; exit 1; fi; upgrade_log download-ok; %sif ! bash -n "$tmp"; then upgrade_log syntax-check-failed; exit 1; fi; upgrade_log syntax-check-ok; env %s bash "$tmp" upgrade >> %s 2>&1; status=$?; upgrade_log installer-finished exit=$status; exit $status`, upgradeTarget, upgradeRelease, upgradeLogPath, shellQuote(selfUpgradeLockDir), shellQuote(protocols), installURL, verifyInstaller, installEnv, upgradeLogPath)
	// systemd-run does not inherit the Agent's environment. Read the protected
	// config inside the new task; never put proxy credentials in its command line.
	upgradeCmd = agentUpgradeProxySetup(activeConfigPath) + upgradeCmd
	cmd := fmt.Sprintf(`if command -v systemd-run >/dev/null 2>&1; then systemd-run --unit=forwardx-agent-upgrade --collect /bin/sh -lc %s; else nohup sh -lc %s >>/var/log/forwardx-agent/agent-upgrade.log 2>&1 < /dev/null & fi`, shellQuote(upgradeCmd), shellQuote(upgradeCmd))
	logf("self-upgrade requested target=%s release=%s", up.TargetVersion, releaseVersion)
	if !runShell(cmd) {
		logf("self-upgrade launcher failed; can retry on a later heartbeat target=%s release=%s", up.TargetVersion, releaseVersion)
	}
}

func isLegacyPanelMigrationUpgrade(up *agentUpgrade) bool {
	return up != nil && strings.TrimSpace(up.TargetVersion) == "9999.0.0" && normalizePanelURL(up.PanelURL) != ""
}

func handleLegacyPanelMigrationUpgrade(cfg Config, up *agentUpgrade) bool {
	if !isLegacyPanelMigrationUpgrade(up) {
		return false
	}
	target := normalizePanelURL(up.PanelURL)
	return handlePanelMigrationDirective(cfg, &panelMigrationDirective{
		ID:               "legacy-panel-switch:" + target,
		State:            "preparing",
		TargetPanelURL:   target,
		FallbackPanelURL: currentPanelURL(cfg),
		StartedAt:        time.Now().Unix(),
	})
}
