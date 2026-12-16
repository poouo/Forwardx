package main

import (
	"bytes"
	"encoding/base64"
	"os"
	"regexp"
	"strings"
)

// Only generated cleanup commands for obsolete helper units are eligible.
// Keep cleanup for orphaned processes (including units deleted on disk).
var obsoleteService = regexp.MustCompile("systemd_unit=/etc/systemd/system/(forwardx-(?:realm|socat)-(?:guard-(?:tcp-|udp-)?|)[0-9]+)\\.service;")

func obsoleteServiceAbsent(command string) bool {
	if !strings.Contains(command, "systemd_unit=") || !strings.HasPrefix(command, "if command -v systemctl") {
		return false
	}
	match := obsoleteService.FindStringSubmatch(command)
	if len(match) != 2 {
		return false
	}
	name := match[1]
	for _, path := range []string{"/etc/systemd/system/" + name + ".service", "/run/systemd/system/" + name + ".service", "/usr/lib/systemd/system/" + name + ".service", "/etc/init.d/" + name, "/sys/fs/cgroup/system.slice/" + name + ".service", "/run/systemd/units/invocation:" + name + ".service", managedServiceSignaturePath(name), "/etc/forwardx/realm/" + name + ".toml"} {
		if _, err := os.Lstat(path); !os.IsNotExist(err) {
			return false
		}
	}
	return true
}

func usesRealmConfig(a action) bool {
	return a.ForwardType == "realm" || (a.ForwardType == "guard" && strings.HasPrefix(a.ServiceName, "forwardx-realm-guard-"))
}

func realmConfigMatches(a action) bool {
	path := "/etc/forwardx/realm/" + sanitizeServiceName(a.ServiceName) + ".toml"
	for _, cmd := range a.PreCommands {
		encoded, ok := strings.CutPrefix(cmd, "printf '%s' '")
		if !ok {
			continue
		}
		encoded, ok = strings.CutSuffix(encoded, "' | base64 -d > '"+path+"'")
		if !ok {
			continue
		}
		desired, err := base64.StdEncoding.DecodeString(encoded)
		if err != nil {
			return false
		}
		actual, err := os.ReadFile(path)
		return err == nil && bytes.Equal(actual, desired)
	}
	return false
}

func realmPolicyOnlyChange(a action) bool {
	if a.ForwardType != "realm" || a.ServiceName == "" || a.Failover != nil || !isSystemdHost() {
		return false
	}
	old, err := os.ReadFile("/etc/systemd/system/" + sanitizeServiceName(a.ServiceName) + ".service")
	if err != nil || string(old) == hardenManagedSystemdUnit(a.Unit) {
		return false
	}
	// Reconstruct the previously signed raw unit. Never infer equivalence from
	// ExecStart alone: the signature includes all commands and rule identity.
	prior := strings.Replace(a.Unit, "StartLimitIntervalSec=0\n", "StartLimitIntervalSec=60\nStartLimitBurst=5\n", 1)
	prior = strings.Replace(prior, "RestartSec=15s\n", "RestartSec=5\n", 1)
	if string(old) != hardenManagedSystemdUnit(prior) || !managedServiceSignatureMatches(a.ServiceName, managedServiceActionSignature(a, a.ServiceName, prior)) || !realmConfigMatches(a) {
		return false
	}
	state := readLocalRuntimeReadinessCached()
	return managedRuleServiceListenReady(a.ForwardType, a.SourcePort, a.Protocol, &state)
}
