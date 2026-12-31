package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestSysVCleanupOnlyWhenPresent(t *testing.T) {
	dir := t.TempDir()
	for _, d := range []string{"init.d", "rc2.d", "rcS.d"} {
		if err := os.Mkdir(filepath.Join(dir, d), 0700); err != nil {
			t.Fatal(err)
		}
	}
	write := func(path, content string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, path), []byte(content), 0700); err != nil {
			t.Fatal(err)
		}
	}
	write("update-rc.d", "#!/bin/sh\necho \"$@\" >> calls\n")
	script := strings.ReplaceAll(removeSysVLinksShell(shellQuote("forwardx-test")), "/etc/", "./")
	check := func(want string) {
		t.Helper()
		write("calls", "")
		cmd := exec.Command("sh", "-c", script)
		cmd.Dir = dir
		cmd.Env = []string{"PATH=" + dir}
		if err := cmd.Run(); err != nil {
			t.Fatal(err)
		}
		data, err := os.ReadFile(filepath.Join(dir, "calls"))
		if err != nil || string(data) != want {
			t.Fatalf("calls = %q, want %q, err = %v", data, want, err)
		}
	}
	check("")
	write("init.d/forwardx-test", "")
	check("-f forwardx-test remove\n")
	if err := os.Remove(filepath.Join(dir, "init.d/forwardx-test")); err != nil {
		t.Fatal(err)
	}
	for _, link := range []string{"rc2.d/S01forwardx-test", "rcS.d/K99forwardx-test"} {
		if err := os.Symlink("missing", filepath.Join(dir, link)); err != nil {
			t.Fatal(err)
		}
	}
	check("-f forwardx-test remove\n")
}
