import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { batchServiceRemovalCommands, buildManagedPortCleanupCmds, removeManagedServicesCmd, stopManagedServiceCmd } from "./agentActionCommands";
import { generateInstallScript } from "./agentInstallScripts";
import { agentServiceCleanupScript } from "./managementAssets";

const bash = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "bash";
const canRun = spawnSync(bash, ["--version"]).status === 0;
const source = (path: string) => readFileSync(path, "utf8").replace(/\r\n/g, "\n");

function checkShell(input: string, syntaxOnly = false) {
  const cwd = mkdtempSync(join(tmpdir(), "forwardx-service-"));
  try {
    const result = spawnSync(bash, ["--noprofile", "--norc", ...(syntaxOnly ? ["-n"] : [])], { cwd, input, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function simulate(cmd: string, setup = "", verify = "") {
  // Explicitly relocate all managed paths, including the state directories.
  const isolated = cmd.replace(/(?<![\w/])\/(?:etc|run|sys|usr|lib|var)\//g, (prefix) => "." + prefix);
  return checkShell(`set -eu
exec 3>&1
systemctl() { echo "systemctl $*" >&3; }
rc-service() { echo "rc-service $*" >&3; }
rc-update() { echo "rc-update $*" >&3; }
update-rc.d() { echo "update-rc.d $*" >&3; }
chkconfig() { echo "chkconfig $*" >&3; }
mkdir -p etc/systemd/system run/systemd/system etc/init.d
${setup}
${isolated}
${verify}
`);
}

test("panel, offline installers and embedded Agent use the same cleanup logic", () => {
  const canonical = source("agent/service_cleanup.sh").trimEnd();
  assert.equal(agentServiceCleanupScript(), canonical);
  for (const path of ["scripts/install-agent.sh", "scripts/install-panel-local.sh"]) {
    assert.ok(source(path).includes(canonical), path);
  }
  assert.ok(generateInstallScript("https://example.org").includes(agentServiceCleanupScript(true)));
  for (const name of ["", "--all", ".", "..", "unit;echo", "foo/bar", "foo*"]) {
    assert.throws(() => removeManagedServicesCmd(name));
  }
});

test("generated commands and standalone installers are valid Bash", { skip: !canRun }, () => {
  checkShell(generateInstallScript("https://example.org"), true);
  for (const path of ["scripts/install-agent.sh", "scripts/install-mimic.sh", "scripts/install-panel-local.sh",
    "plugins/china-region-whitelist/forwardx-agent-run.sh", "plugins/china-region-whitelist/tools/firewall_lib.sh", "plugins/china-region-whitelist/tools/forwardx_firewall.sh"]) {
    checkShell(source(path), true);
  }
});

test("rule, guard and legacy removal share a script without folding conditional commands", () => {
  const first = removeManagedServicesCmd("forwardx-socat-tcp-80");
  const guard = removeManagedServicesCmd("forwardx-socat-guard-80", "forwardx-socat-tcp-80");
  const nested = "if true; then " + first + "; fi";
  const extra = guard + "; echo status";
  assert.deepEqual(batchServiceRemovalCommands(["before", first, "kill", guard, nested, extra]), [
    "before", removeManagedServicesCmd("forwardx-socat-tcp-80", "forwardx-socat-guard-80"), "kill", nested, extra,
  ]);
});

test("empty TCP, UDP and combined cleanup never call any init tools", { skip: !canRun }, () => {
  for (const protocol of ["tcp", "udp", "both"]) {
    const scripts = buildManagedPortCleanupCmds(34567, protocol).filter(cmd => cmd.includes("fwx_cleanup_services remove"));
    assert.equal(scripts.length, 1);
    assert.equal(simulate(scripts[0]), "");
  }
});

test("managed port cleanup removes each unit once and preserves the other protocol", { skip: !canRun }, () => {
  const cleanup = removeManagedServicesCmd("forwardx-socat-tcp-80", "forwardx-realm-tcp-80", "forwardx-socat-tcp-80");
  const calls = simulate(cleanup + "\n" + cleanup,
    "touch etc/systemd/system/forwardx-{socat-tcp,realm-tcp,socat-udp}-80.service",
    "test -f etc/systemd/system/forwardx-socat-udp-80.service");
  assert.equal(calls.split("\n").filter(line => line.startsWith("systemctl stop ")).length, 2);
  assert.equal(calls.split("\n").filter(line => line === "systemctl daemon-reload").length, 1);
  assert.doesNotMatch(calls, /rc-service|update-rc|chkconfig|disable|udp/);
});

test("Mimic stop respects template units and removes only its own drop-in", { skip: !canRun }, () => {
  const dir = "/etc/systemd/system/mimic@eth0.service.d";
  const cmd = stopManagedServiceCmd("mimic@eth0", dir + "/forwardx-bpf.conf");
  const setup = `mkdir -p .${dir}; touch etc/systemd/system/mimic@.service .${dir}/{other,forwardx-bpf}.conf`;
  const calls = simulate(cmd, setup, `test -f etc/systemd/system/mimic@.service && test -f .${dir}/other.conf && test ! -f .${dir}/forwardx-bpf.conf`);
  assert.equal(calls, "systemctl stop mimic@eth0.service\nsystemctl daemon-reload");
  assert.equal(simulate(cmd), "");
});

test("installer batches the Agent and multiple helpers without touching the panel", { skip: !canRun }, () => {
  const cmd = agentServiceCleanupScript(true) + "\nremove_service_by_name forwardx-agent\nremove_forwardx_services";
  const calls = simulate(cmd, "touch etc/systemd/system/forwardx-{agent,runtime,socat-tcp-80,panel}.service",
    "test -f etc/systemd/system/forwardx-panel.service");
  assert.equal(calls.match(/systemctl stop /g)?.length, 3);
  assert.equal(calls.match(/daemon-reload/g)?.length, 1);
  assert.equal(simulate(cmd), "");
});

function shellFunction(script: string, name: string) {
  const start = script.indexOf(name + "() {");
  const end = script.indexOf("\n}", start);
  assert.ok(start >= 0 && end > start, name);
  return script.slice(start, end + 2);
}

test("reinstalling identical Agent and panel units does not reload systemd", { skip: !canRun }, () => {
  for (const [script, name] of [
    [generateInstallScript("https://example.org"), "write_agent_service"],
    [source("scripts/install-panel-local.sh"), "write_service"],
  ]) {
    const setup = "is_systemd_host() { return 0; }\nSERVICE_NAME=forwardx-fixture GO_AGENT_BIN=agent CONFIG_DIR=. APP_DIR=.";
    const calls = simulate(shellFunction(script, name) + "\n" + name + "\n" + name, setup);
    assert.equal(calls.match(/systemctl daemon-reload/g)?.length, 1);
    assert.doesNotMatch(calls, /systemctl enable (?!--no-reload)/);
  }
});

test("whitelist service callbacks cannot stop or re-install their own unit", { skip: !canRun }, () => {
  const runner = source("plugins/china-region-whitelist/forwardx-agent-run.sh");
  const library = source("plugins/china-region-whitelist/tools/forwardx_firewall.sh");
  assert.match(library, /ExecStart=.* apply-runtime\\nExecStop=.* clear-runtime/);
  const script = [
    shellFunction(runner, "apply_config"), shellFunction(runner, "clear_rules"),
    "cn_require_root() { :; }", "cn_source_config() { :; }", "cn_require_commands() { :; }",
    "render_config_commands() { :; }", "cn_run_rendered_commands() { :; }",
    "cn_render_best_effort_clear_commands() { :; }",
    "cn_install_systemd_service() { echo installed; }", "cn_disable_systemd_service() { echo disabled; }",
    "apply_config runtime", "clear_rules runtime", "SERVICE_RESULT=success clear_rules",
    "apply_config", "SERVICE_RESULT='' clear_rules",
  ].join("\n");
  const calls = checkShell("set -eu\n" + script);
  assert.equal(calls.match(/^installed$/gm)?.length, 1);
  assert.equal(calls.match(/^disabled$/gm)?.length, 1);
});
