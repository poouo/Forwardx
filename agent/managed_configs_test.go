package main

import (
	"encoding/base64"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestManagedConfigRejectsInvalidJSONWithoutReplacingLiveFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "runtime.json")
	if err := os.WriteFile(path, []byte(`{"services":[]}`), 0644); err != nil {
		t.Fatal(err)
	}
	_, err := applyManagedConfigs([]managedConfigSpec{{
		Path: path, Format: "json", ContentBase64: base64.StdEncoding.EncodeToString([]byte(`{"services":`)),
	}})
	if err == nil {
		t.Fatal("expected invalid JSON error")
	}
	raw, _ := os.ReadFile(path)
	if string(raw) != `{"services":[]}` {
		t.Fatalf("live config changed: %s", raw)
	}
}

func TestManagedConfigRollbackRestoresPreviousContent(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "runtime.json")
	if err := os.WriteFile(path, []byte(`{"version":1}`), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path+".sha256", []byte("new-config-hash"), 0644); err != nil {
		t.Fatal(err)
	}
	tx, err := applyManagedConfigs([]managedConfigSpec{{
		Path: path, Format: "json", ContentBase64: base64.StdEncoding.EncodeToString([]byte(`{"version":2}`)),
	}})
	if err != nil {
		t.Fatal(err)
	}
	if !tx.rollback() {
		t.Fatal("rollback failed")
	}
	raw, _ := os.ReadFile(path)
	if string(raw) != `{"version":1}` {
		t.Fatalf("unexpected restored config: %s", raw)
	}
	if _, err := os.Stat(path + ".sha256"); !os.IsNotExist(err) {
		t.Fatalf("rollback must invalidate the applied config hash, stat error=%v", err)
	}
}

func TestRuntimeReadinessRejectsRolledBackDesiredConfig(t *testing.T) {
	path := filepath.Join(t.TempDir(), "runtime.json")
	if err := os.WriteFile(path, []byte(`{"services":[]}`), 0644); err != nil {
		t.Fatal(err)
	}
	spec := managedConfigSpec{Path: path, Format: "json", ContentBase64: base64.StdEncoding.EncodeToString([]byte(`{"services":[],"revision":2}`))}
	a := action{Op: "apply", StatusType: "runtime", ForwardType: "nginx-runtime-sync", ManagedConfigs: []managedConfigSpec{spec}}
	if managedRuntimeSyncReady(a) {
		t.Fatal("healthy previous configuration was adopted as the desired revision")
	}
	tx, err := applyManagedConfigs(a.ManagedConfigs)
	if err != nil {
		t.Fatal(err)
	}
	if !managedRuntimeSyncReady(a) {
		t.Fatal("applied desired configuration was not ready")
	}
	if !tx.rollback() {
		t.Fatal("rollback failed")
	}
	if managedRuntimeSyncReady(a) {
		t.Fatal("rolled-back configuration incorrectly suppressed retry of the desired revision")
	}
}

func TestManagedConfigBatchFailureRestoresEarlierFiles(t *testing.T) {
	dir := t.TempDir()
	certPath := filepath.Join(dir, "server.crt")
	configPath := filepath.Join(dir, "runtime.json")
	if err := os.WriteFile(certPath, []byte("old certificate"), 0644); err != nil {
		t.Fatal(err)
	}
	_, err := applyManagedConfigs([]managedConfigSpec{
		{
			Path: certPath, Format: "text", ContentBase64: base64.StdEncoding.EncodeToString([]byte("new certificate")),
		},
		{
			Path: configPath, Format: "json", ContentBase64: base64.StdEncoding.EncodeToString([]byte(`{"invalid":`)),
		},
	})
	if err == nil {
		t.Fatal("expected batch validation failure")
	}
	raw, readErr := os.ReadFile(certPath)
	if readErr != nil {
		t.Fatal(readErr)
	}
	if string(raw) != "old certificate" {
		t.Fatalf("earlier file was not restored: %s", raw)
	}
}

func TestManagedConfigUsesRequestedFileMode(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows does not expose POSIX permission bits consistently")
	}
	dir := t.TempDir()
	path := filepath.Join(dir, "server.key")
	_, err := applyManagedConfigs([]managedConfigSpec{{
		Path: path, Mode: 0600, Format: "text", ContentBase64: base64.StdEncoding.EncodeToString([]byte("private key")),
	}})
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if actual := info.Mode().Perm(); actual != 0600 {
		t.Fatalf("mode=%#o want=%#o", actual, os.FileMode(0600))
	}
}

func TestManagedConfigRejectsUnsafeFileMode(t *testing.T) {
	_, err := managedConfigFileMode(managedConfigSpec{Path: "/tmp/test", Mode: 01000})
	if err == nil {
		t.Fatal("expected invalid file mode error")
	}
}

func TestManagedConfigNoOpKeepsFileAndRuntimeRollback(t *testing.T) {
	path := filepath.Join(t.TempDir(), "runtime.json")
	spec := managedConfigSpec{Path: path, Format: "json", ContentBase64: base64.StdEncoding.EncodeToString([]byte("{}"))}
	if err := os.WriteFile(path, []byte("{}"), 0644); err != nil {
		t.Fatal(err)
	}
	before, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	spec.Mode = uint32(before.Mode().Perm())
	tx, err := applyManagedConfigs([]managedConfigSpec{spec})
	if err != nil {
		t.Fatal(err)
	}
	if len(tx.backups) != 1 || !tx.backups[0].unchanged {
		t.Fatal("missing no-op transaction")
	}
	called := false
	tx.setRuntimeRestore(path, func() bool { called = true; return true })
	if !tx.rollback() || !called {
		t.Fatal("runtime rollback dropped")
	}
	after, err := os.Stat(path)
	if err != nil || !os.SameFile(before, after) {
		t.Fatal("unchanged file replaced")
	}
	if _, err := os.Stat(path + ".forwardx-last-good"); !os.IsNotExist(err) {
		t.Fatal("previous backup overwritten")
	}
	if runtime.GOOS != "windows" {
		spec.Mode = 0600
		tx, err = applyManagedConfigs([]managedConfigSpec{spec})
		if err != nil {
			t.Fatal(err)
		}
		after, err = os.Stat(path)
		if err != nil || after.Mode().Perm() != 0600 {
			t.Fatal("mode correction skipped")
		}
		if !tx.rollback() {
			t.Fatal("mode rollback failed")
		}
	}
}
