package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
)

func TestManagedCleanupGrouping(t *testing.T) {
	a, b := "forwardx-realm-guard-8080", "forwardx-socat-udp-8080"
	legacy := strings.ReplaceAll(legacyCleanupTemplate, "@NAME@", a)
	mixed := legacy + "; echo important"
	nested := managedNginxCleanupShell("8080")
	cmds := groupManagedCleanupCommands([]string{"", legacy, managedServiceCleanupShell(a, b), mixed, nested, managedServiceCleanupShell(b)})
	want := []string{managedServiceCleanupShell(a, b), mixed, nested, managedServiceCleanupShell(b)}
	if !reflect.DeepEqual(cmds, want) {
		t.Fatal("cleanup merging dropped commands or crossed a conditional boundary")
	}
	if standaloneCleanupNames(cleanupPrefix+"'x' ; echo surprise"+cleanupSuffix) != nil {
		t.Fatal("rewrote noncanonical command")
	}
	if got := managedServiceNamesForAction(action{SourcePort: 8080, Protocol: "udp", ForwardType: "socat"}); !reflect.DeepEqual(got, []string{b}) {
		t.Fatal(got)
	}
	if got := managedServiceNamesForAction(action{SourcePort: 8080, Protocol: "udp", ForwardType: "realm"}); !reflect.DeepEqual(got, []string{"forwardx-realm-udp-8080"}) {
		t.Fatal(got)
	}
	count := 0
	for _, cmd := range managedPortCleanupCmds("8080") {
		if names := standaloneCleanupNames(cmd); len(names) > 0 {
			count++
			if len(names) != 7 {
				t.Fatal(names)
			}
		}
	}
	if count != 1 {
		t.Fatalf("got %d cleanup batches", count)
	}
}

func TestManagedCleanupSystemdBatch(t *testing.T) {
	var calls []string
	failed := true
	b := systemdBatchRunner{run: func(name string, args ...string) bool {
		calls = append(calls, strings.Join(args, " "))
		if args[0] == "daemon-reload" && failed {
			failed = false
			return false
		}
		return args[0] != "restart" || len(args) == 2
	}, active: func(names []string) map[string]bool { return map[string]bool{"a": true} }}
	req := []managedServiceStartRequest{{name: "a", changed: true}, {name: "a"}, {name: "b", changed: true}}
	if got := b.execute(req); !reflect.DeepEqual(got, []bool{false, false, false}) {
		t.Fatal(got)
	}
	req[0].changed, req[2].changed = false, false
	if got := b.execute(req); !reflect.DeepEqual(got, []bool{true, true, true}) {
		t.Fatal(got)
	}
	want := []string{"daemon-reload", "daemon-reload", "reset-failed a.service b.service", "enable --no-reload a.service b.service", "restart a.service b.service", "restart b.service"}
	if !reflect.DeepEqual(calls, want) {
		t.Fatal(calls)
	}
	calls = nil
	if !b.execute([]managedServiceStartRequest{{name: "a", signatureMatches: true}})[0] || len(calls) > 0 {
		t.Fatal(calls)
	}
}

func TestManagedCleanupCombinedReload(t *testing.T) {
	var calls []string
	b := systemdBatchRunner{
		run:    func(_ string, args ...string) bool { calls = append(calls, strings.Join(args, " ")); return true },
		active: func([]string) map[string]bool { return nil },
	}
	req := []managedServiceStartRequest{{reloadOnly: true}, {reloadOnly: true}, {name: "a", changed: true}}
	if got := b.execute(req); !reflect.DeepEqual(got, []bool{true, true, true}) {
		t.Fatal(got)
	}
	if want := []string{"daemon-reload", "reset-failed a.service", "enable --no-reload a.service", "restart a.service"}; !reflect.DeepEqual(calls, want) {
		t.Fatal(calls)
	}
	calls = nil
	if got := b.execute(req[:2]); !reflect.DeepEqual(got, []bool{true, true}) || !reflect.DeepEqual(calls, []string{"daemon-reload"}) {
		t.Fatal(got, calls)
	}
}

func TestManagedCleanupLinux(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("requires POSIX shell and Unix symlinks")
	}
	root := t.TempDir()
	mkdir := func(path string) {
		t.Helper()
		if err := os.MkdirAll(root+path, 0755); err != nil {
			t.Fatal(err)
		}
	}
	create := func(path, body string) {
		t.Helper()
		mkdir(filepath.Dir(path))
		if err := os.WriteFile(root+path, []byte(body), 0755); err != nil {
			t.Fatal(err)
		}
	}
	link := func(path string) {
		t.Helper()
		mkdir(filepath.Dir(path))
		if err := os.Symlink("nonexistent", root+path); err != nil {
			t.Fatal(err)
		}
	}
	check := func(path string, exists bool) {
		t.Helper()
		_, err := os.Lstat(root + path)
		if (err == nil) != exists {
			t.Fatalf("%s exists=%v, expected %v", path, err == nil, exists)
		}
	}
	binDir := filepath.Join(root, "stub-bin")
	if err := os.MkdirAll(binDir, 0755); err != nil {
		t.Fatal(err)
	}
	writeStub := func(name, body string) {
		t.Helper()
		path := filepath.Join(binDir, name)
		if err := os.WriteFile(path, []byte("#!/bin/sh\n"+body+"\n"), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(path, 0755); err != nil {
			t.Fatal(err)
		}
	}
	// dash rejects function names such as update-rc.d and rc-service, so use
	// executable stubs on PATH instead of shell functions.
	writeStub("systemctl", `echo systemctl "$@"`)
	writeStub("update-rc.d", "echo update-rc.d")
	writeStub("chkconfig", "echo chkconfig")
	// rc-update is redirected to /dev/null by the cleanup script, so the stub
	// writes to fd 3, which exec 3>&1 below connects to the captured output.
	writeStub("rc-update", `echo rc-update "$@" >&3`)
	run := func(script, extra string, extraStubs ...string) string {
		t.Helper()
		var replacements []string
		for _, p := range []string{"/etc/", "/run/", "/sys/", "/lib/", "/usr/", "/var/"} {
			replacements = append(replacements, p, root+p)
		}
		script = strings.NewReplacer(replacements...).Replace(script)
		for _, name := range extraStubs {
			if name != "rc-service" {
				t.Fatalf("unknown test stub %q", name)
			}
			writeStub(name, `echo rc-service "$@"`)
		}
		cmd := exec.Command("sh", "-c", "set -eu\nexec 3>&1\n"+extra+"\n"+script)
		env := make([]string, 0, len(os.Environ())+1)
		for _, entry := range os.Environ() {
			if !strings.HasPrefix(entry, "PATH=") {
				env = append(env, entry)
			}
		}
		cmd.Env = append(env, "PATH="+binDir+string(os.PathListSeparator)+os.Getenv("PATH"))
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("%v: %s", err, out)
		}
		return string(out)
	}
	mkdir("/run/systemd/system")
	a, b := "forwardx-socat-tcp-8080", "forwardx-realm-8080"
	cleanup := managedServiceCleanupShell(a, b, a)
	if got := run(cleanup, ""); got != "" {
		t.Fatalf("empty cleanup: %s", got)
	}
	unit := "/etc/systemd/system/" + a + ".service"
	linkA := "/etc/systemd/system/multi-user.target.wants/" + a + ".service"
	paths := []string{linkA, "/etc/rc2.d/S01" + a, "/etc/rc.d/rc3.d/K99" + b, "/etc/rc.d/S99" + a, "/etc/init.d/" + b, "/run/systemd/system/foo.requires/" + b + ".service"}
	for _, path := range paths {
		link(path)
	}
	link("/etc/rc2.d/S01" + a + "0")
	create("/etc/rc2.d/K22"+a, "regular file")
	create(unit, "[Service]")
	create("/etc/systemd/system/"+b+".service", "[Service]")
	out := run(cleanup, "")
	if strings.Count(out, "daemon-reload") != 1 || strings.Count(out, "systemctl stop ") != 2 || strings.Count(out, "disable --no-reload") != 1 || strings.Contains(out, "update-rc.d") || strings.Contains(out, "chkconfig") {
		t.Fatal(out)
	}
	for _, path := range paths {
		check(path, false)
	}
	check(unit, false)
	check("/etc/rc2.d/S01"+a+"0", true)
	check("/etc/rc2.d/K22"+a, true)
	if got := run(cleanup, ""); got != "" {
		t.Fatal(got)
	}
	link("/etc/rc5.d/S43" + a)
	if got := run(deferredCleanupShell(cleanup), ""); got != reloadSignal+"\n" {
		t.Fatal(got)
	}
	if got := run(deferredCleanupShell(cleanup), ""); got != "" {
		t.Fatal(got)
	}
	link("/etc/rc5.d/S42" + a)
	link("/etc/rc3.d/K42" + a)
	if got := run(cleanup, ""); got != "systemctl daemon-reload\n" {
		t.Fatal(got)
	}
	create("/var/log/forwardx-agent/"+b+".log", "log")
	if got := run(cleanup, ""); got != "" {
		t.Fatal(got)
	}
	check("/var/log/forwardx-agent/"+b+".log", false)
	mkdir("/sys/fs/cgroup/system.slice/" + a + ".service")
	if got := run(cleanup, ""); !strings.Contains(got, "stop "+a+".service") || strings.Contains(got, "daemon-reload") {
		t.Fatal(got)
	}
	if err := os.Remove(root + "/run/systemd/system/foo.requires"); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(root + "/run/systemd/system"); err != nil {
		t.Fatal(err)
	}
	create("/etc/init.d/"+a, "#!/bin/sh\necho init-stop\n")
	link("/etc/runlevels/default/" + a)
	got := run(cleanup, "", "rc-service")
	if got != "rc-service "+a+" stop\nrc-update del "+a+" default\n" {
		t.Fatal(got)
	}
	check("/etc/runlevels/default/"+a, false)
	check("/etc/init.d/"+a, false)
	create("/etc/init.d/"+a, "#!/bin/sh\necho init-stop\n")
	if got := run(cleanup, "command() { return 1; }"); got != "init-stop\n" {
		t.Fatal(got)
	}
}
