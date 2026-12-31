import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildCountingChainCmds,
  buildCountingCleanupCmds,
  buildIptablesForwardCmds,
  buildIptablesTransitionCleanupCmds,
  buildKernelForwardTransitionCleanupCmds,
  buildManagedPortCleanupCmds,
  buildNftCleanupCmds,
  buildNftForwardCmds,
  buildNftTransitionCleanupCmds,
  removeManagedServiceCmd,
  restartMimicServiceIfConfigChangedCmd,
  gostRuntimeApiConfig,
  syncGostServiceIfConfigChangedCmd,
  writeGostRuntimeServiceCmd,
} from "./agentActionCommands";

test("shell command builders reject unsafe targets even outside rule-schema paths", () => {
  for (const targetIp of ["1.2.3.4'; id #", "$(id)", "`id`", "a;reboot", "a\nb", "a b", "-x", "a\\b", 'a"b']) {
    const rule = { id: 42, sourcePort: 22022, targetIp, targetPort: 443, protocol: "tcp" };
    for (const build of [buildNftCleanupCmds, buildNftForwardCmds, buildIptablesForwardCmds, buildKernelForwardTransitionCleanupCmds]) {
      assert.throws(() => build(rule), /Invalid forwarding target address/);
    }
  }
  for (const targetIp of ["203.0.113.10", "2001:db8::1", "::1", "[2001:db8::1]", "target.example", "some_host.example"]) {
    const rule = { id: 42, sourcePort: 22022, targetIp, targetPort: 443, protocol: "both" };
    assert.ok(buildNftCleanupCmds(rule).length);
    assert.ok(buildIptablesForwardCmds(rule).length);
  }
});

test("GOST incremental sync uses root-only Unix APIs with legacy restart fallback", () => {
  for (const [service, path] of [
    ["forwardx-runtime", "/etc/forwardx/runtime/gost.json"],
    ["forwardx-tunnel-runtime", "/etc/forwardx/runtime/tunnel-gost.json"],
  ]) {
    assert.deepEqual(gostRuntimeApiConfig(service), { addr: `unix:///run/forwardx-agent/gost-api/${service}.sock` });
    const command = syncGostServiceIfConfigChangedCmd(service, path);
    assert.ok(command.startsWith(`# forwardx-gost-additive-sync ${service} ${path}\n`));
    assert.match(command, /systemctl restart/);
    assert.match(command, /config unchanged/);
    assert.doesNotMatch(command, /127\.0\.0\.1|0\.0\.0\.0|curl/);
  }
  assert.throws(() => gostRuntimeApiConfig("other"));
  assert.throws(() => syncGostServiceIfConfigChangedCmd("forwardx-runtime", "/tmp/config"));
});

test("both GOST systemd services prepare their own socket before every start and keep retrying", () => {
  for (const [service, configPath] of [
    ["forwardx-runtime", "/etc/forwardx/runtime/gost.json"],
    ["forwardx-tunnel-runtime", "/etc/forwardx/runtime/tunnel-gost.json"],
  ]) {
    const binary = "/usr/local/bin/forwardx-runtime";
    const command = writeGostRuntimeServiceCmd(service, binary, configPath);
    const encodedUnit = command.match(/printf '%s' '([^']+)' \| base64 -d > "\$unit_tmp"/)?.[1];
    assert.ok(encodedUnit);
    const unit = Buffer.from(encodedUnit, "base64").toString("utf8");
    const socket = new URL(gostRuntimeApiConfig(service).addr).pathname;
    assert.ok(unit.includes(`ExecStartPre=/bin/sh -ec 'mkdir -m 700 -p /run/forwardx-agent/gost-api && chmod 700 /run/forwardx-agent/gost-api && rm -f ${socket}'\nExecStart=${binary} -C ${configPath}\n`));
    assert.deepEqual(unit.match(/\/run\/forwardx-agent\/gost-api\/[^'\s]+\.sock/g), [socket]);
    assert.match(unit, /^StartLimitIntervalSec=0$/m);
    assert.match(unit, /^Restart=always\nRestartSec=15s$/m);
    assert.ok(command.includes(`systemctl reset-failed '${service}'.service`));
  }
});

test("nft rule comments keep nft string quotes after shell parsing", () => {
  const commands = buildNftForwardCmds({
    id: 42,
    sourcePort: 22222,
    targetIp: "203.0.113.10",
    targetPort: 443,
    protocol: "both",
  }).join("\n");

  assert.match(commands, /comment '\"fwx-rule-42-in\"'/);
  assert.match(commands, /comment '\"fwx-rule-42-out\"'/);
  assert.match(commands, /comment '\"fwx-rule-42\"'/);
  assert.doesNotMatch(commands, /comment \"fwx-rule-42-(?:in|out)\"/);
  assert.doesNotMatch(commands, /fwx-rule-42:(?:in|out)/);
});

test("process runtime actions leave counter reconciliation to the Agent", () => {
  for (const forwardType of ["gost", "realm", "socat", "nginx", "guard"]) {
    assert.deepEqual(
      buildCountingChainCmds(22022, "target.example", 443, "both", forwardType),
      [],
      `${forwardType} action unexpectedly rebuilt shared counters`,
    );
  }
});

test("port-only counter cleanup retains IPv4, IPv6 and historical chain cleanup", () => {
  const commands = buildCountingCleanupCmds(22022).join("\n");
  for (const binary of ["iptables", "ip6tables"]) {
    assert.ok(commands.includes(`${binary} -t mangle -S`));
    for (const direction of ["IN", "OUT"]) {
      assert.ok(commands.includes(`${binary} -t mangle -F FWX_${direction}_22022`));
      assert.ok(commands.includes(`${binary} -t mangle -X FWX_${direction}_22022`));
    }
  }
  assert.match(commands, /fwx-stat-22022:/);
  assert.match(commands, /for c in input output forward; do/);
});

test("managed port cleanup keeps protocol isolation after removing unused target arguments", () => {
  for (const protocol of ["tcp", "udp"]) {
    const commands = buildManagedPortCleanupCmds(22022, protocol).join("\n");
    assert.ok(commands.includes(`forwardx-realm-${protocol}-22022`));
    assert.ok(commands.includes(`forwardx-socat-${protocol}-22022`));
    assert.match(commands, /fwx-stat-22022:/);
    const other = protocol === "tcp" ? "udp" : "tcp";
    assert.ok(!commands.includes(`forwardx-socat-${other}-22022`));
    assert.doesNotMatch(commands, /forwardx-realm-22022/);
  }
  const commands = buildManagedPortCleanupCmds(22022).join("\n");
  assert.match(commands, /forwardx-realm-22022/);
  assert.match(commands, /forwardx-socat-tcp-22022/);
  assert.match(commands, /forwardx-socat-udp-22022/);
});

test("iptables forwarding gets only conntrack-scoped DNAT counters", () => {
  const commands = buildCountingChainCmds(22022, "203.0.113.10", 443, "both", "iptables").join("\n");

  // DNAT rewrites the destination before the forward hook, so the forward
  // counters match the target endpoint while conntrack keeps the listener
  // identity available after the rewrite.
  assert.match(commands, /FORWARD -p tcp -m conntrack --ctorigdstport 22022 -d 203\.0\.113\.10 --dport 443/);
  assert.match(commands, /FORWARD -p tcp -m conntrack --ctorigdstport 22022 -s 203\.0\.113\.10 --sport 443/);
  assert.match(commands, /FORWARD -p udp -m conntrack --ctorigdstport 22022 -d 203\.0\.113\.10 --dport 443/);
  assert.doesNotMatch(commands, /-A (?:PREROUTING|INPUT|OUTPUT|POSTROUTING) .*fwx-stat-22022/);
  assert.doesNotMatch(commands, /nft add rule inet forwardx_traffic/);
  // The cleanup pass must sweep the forward chain too, or stale counters leak.
  assert.match(commands, /for c in input output forward; do/);
});

test("native nft counters count every packet in forward, isolated by original listener port", () => {
  const commands = buildNftForwardCmds({
    id: 42,
    sourcePort: 22022,
    targetIp: "203.0.113.10",
    targetPort: 443,
    protocol: "tcp",
  }).join("\n");

  assert.match(commands, /forward meta l4proto tcp ip daddr 203\.0\.113\.10 tcp dport 443 ct original proto-dst 22022 counter accept comment '\"fwx-rule-42-in\"'/);
  assert.match(commands, /forward meta l4proto tcp ip daddr 203\.0\.113\.10 tcp dport 443 ct original proto-dst 22022 comment '\"fwx-rule-42-in\"' counter accept/);
  assert.match(commands, /forward meta l4proto tcp ip saddr 203\.0\.113\.10 tcp sport 443 ct original proto-dst 22022 ct state established,related counter accept comment '\"fwx-rule-42-out\"'/);
  assert.match(commands, /forward meta l4proto tcp ip saddr 203\.0\.113\.10 tcp sport 443 ct original proto-dst 22022 ct state established,related comment '\"fwx-rule-42-out\"' counter accept/);
  assert.match(commands, /forward meta l4proto tcp ip daddr 203\.0\.113\.10 tcp dport 443 ct original proto-dst 22022 accept comment '\"fwx-rule-42\"'/);
  assert.doesNotMatch(commands, /forward meta l4proto tcp ip saddr 203\.0\.113\.10 tcp sport 443 ct state established,related counter accept comment/);
  // A successful NAT rule must never prevent the upload counter being added;
  // NAT sees only the first packet, so its counters cannot represent usage.
  const actions = buildNftForwardCmds({ id: 42, sourcePort: 22022, targetIp: "203.0.113.10", targetPort: 443, protocol: "both" });
  for (const proto of ["tcp", "udp"]) {
    assert.ok(actions.some(action => action.startsWith(`nft add rule inet forwardx forward meta l4proto ${proto} ip daddr 203.0.113.10 ${proto} dport 443 ct original proto-dst 22022 counter accept`)));
  }
  assert.doesNotMatch(commands, /prerouting[^\n]*counter/);
});

test("nft forwarding has compatibility fallbacks for selector and masquerade failures", () => {
  const commands = buildNftForwardCmds({
    id: 42,
    sourcePort: 22022,
    targetIp: "203.0.113.10",
    targetPort: 443,
    protocol: "tcp",
  }).join("\n");

  assert.match(commands, /forward selector failed, fallback=fwx-rule-42/);
  assert.match(commands, /forward meta l4proto tcp ip daddr 203\.0\.113\.10 tcp dport 443 accept comment/);
  assert.match(commands, /forward meta l4proto tcp ip saddr 203\.0\.113\.10 tcp sport 443 ct state established,related accept comment/);
  assert.match(commands, /rule failed, fallback=fwx-rule-42-masquerade-tcp/);
  assert.match(commands, /postrouting meta l4proto tcp ip daddr 203\.0\.113\.10 tcp dport 443 masquerade comment/);
  assert.match(commands, /forwarding chains are unavailable/);
});

test("kernel transition cleanup removes both nftables and iptables state", () => {
  const commands = buildKernelForwardTransitionCleanupCmds({
    id: 42,
    sourcePort: 22022,
    targetIp: "203.0.113.10",
    targetPort: 443,
    protocol: "both",
  }).join("\n");

  // A process-backed replacement must clean a previous kernel backend even
  // when the Agent's per-port owner marker is missing or stale.
  assert.match(commands, /iptables -t nat -S PREROUTING/);
  assert.match(commands, /nft list table inet forwardx/);
  assert.match(commands, /fwx-rule-42/);
  // Transition cleanup must not remove the state marker before the new action
  // has successfully written its owner.
  assert.doesNotMatch(commands, /rm -f .*port_22022\.rule/);
});

test("native backend transitions clean only the opposite backend", () => {
  const rule = {
    id: 42,
    sourcePort: 22022,
    targetIp: "203.0.113.10",
    targetPort: 443,
    protocol: "tcp",
  };
  const nftCleanup = buildNftTransitionCleanupCmds(rule).join("\n");
  const iptablesCleanup = buildIptablesTransitionCleanupCmds(rule).join("\n");

  assert.match(nftCleanup, /nft list table inet forwardx/);
  assert.doesNotMatch(nftCleanup, /iptables -t nat/);
  assert.match(iptablesCleanup, /iptables -t nat/);
  assert.doesNotMatch(iptablesCleanup, /nft list table inet forwardx/);
});

test("nft cleanup without a rule id avoids synthetic chains", () => {
  const commands = buildNftCleanupCmds({
    id: 0,
    sourcePort: 22022,
    targetIp: "203.0.113.10",
    targetPort: 443,
    protocol: "tcp",
  }).join("\n");

  assert.doesNotMatch(commands, /forwardx in_0|forwardx out_0/);
  assert.match(commands, /port='22022'/);
});

test("process counters do not attribute shared target traffic to every listener", () => {
  const commands = buildCountingChainCmds(22022, "203.0.113.10", 443, "tcp", "gost").join("\n");

  // Listener hooks account realm/socat/gost/nginx proxy traffic. Target-only
  // local hooks cannot identify which proxy instance opened the connection,
  // so only the conntrack-qualified FORWARD rules remain for kernel DNAT.
  assert.equal(commands, "");
});

test("forward-hook counters isolate listeners that share one DNAT target", () => {
  const first = buildCountingChainCmds(22022, "203.0.113.10", 443, "tcp", "iptables").join("\n");
  const second = buildCountingChainCmds(22023, "203.0.113.10", 443, "tcp", "iptables").join("\n");

  assert.match(first, /--ctorigdstport 22022 -d 203\.0\.113\.10 --dport 443/);
  assert.match(second, /--ctorigdstport 22023 -d 203\.0\.113\.10 --dport 443/);
  assert.doesNotMatch(first, /--ctorigdstport 22023/);
  assert.doesNotMatch(second, /--ctorigdstport 22022/);
});

test("iptables counters use ip6tables for IPv6 targets", () => {
  const commands = buildCountingChainCmds(22022, "2001:db8::10", 443, "tcp", "iptables").join("\n");

  assert.match(commands, /ip6tables .*--ctorigdstport 22022 -d 2001:db8::10 --dport 443/);
  assert.match(commands, /ip6tables .*--ctorigdstport 22022 -s 2001:db8::10 --sport 443/);
  assert.doesNotMatch(commands, /nft add rule inet forwardx_traffic/);
});

test("iptables additions are skipped when the target is not a resolved IP", () => {
  const commands = buildCountingChainCmds(22022, "", 0, "both", "iptables").join("\n");

  assert.match(commands, /fwx-stat-22022:/);
  assert.doesNotMatch(commands, /-A FORWARD/);
});

test("self-reported and native nft modes only clean legacy fwx-stat rules", () => {
  for (const forwardType of ["forwardx", "forwardx-v1", "nftables"]) {
    const commands = buildCountingChainCmds(22022, "203.0.113.10", 443, "tcp", forwardType).join("\n");
    assert.match(commands, /fwx-stat-22022:/);
    assert.match(commands, /position\[chain\]\+\+/);
    assert.match(commands, /for \(i=count; i>=1; i--\)/);
    assert.match(commands, /-D "\$chain" "\$number"/);
    assert.doesNotMatch(commands, /\bxargs\b/);
    assert.doesNotMatch(commands, /-A FORWARD/);
    assert.doesNotMatch(commands, /nft add rule inet forwardx_traffic/);
  }
});

test("Mimic service reconciliation cleans stale hooks and has an skb fallback", () => {
  const commands = restartMimicServiceIfConfigChangedCmd("mimic@eth0", "/etc/mimic/eth0.conf", "eth0");

  assert.match(commands, /xdp_mode = /);
  assert.match(commands, /forwardx-xdp-mode/);
  assert.match(commands, /xdpdrv off/);
  assert.match(commands, /\/run\/mimic\/\*_\"\$mimic_ifindex\"\.lock/);
  assert.match(commands, /\$mimic_xdp_mode XDP\/TC hooks were not ready; retrying with \$mimic_fallback_mode mode/);
  assert.match(commands, /if \[ "\$mimic_xdp_mode" = "native" \]; then mimic_fallback_mode=skb; else mimic_fallback_mode=native; fi/);
  assert.match(commands, /mimic_existing_xdp_mode/);
  assert.match(commands, /forwardx-bpf\.conf/);
  assert.match(commands, /CAP_BPF/);
  assert.match(commands, /mimic_dropin_changed/);
  assert.match(commands, /\$\{mimic_force_restart:-0\}/);
  assert.match(commands, /if \[ "\$mimic_needs_start" = "1" \]; then\s+mimic_cleanup_runtime/);
  assert.match(commands, /virtio\|virtio_net\|veth\|tap\|tun\|\*\) mimic_xdp_mode=skb/);
  assert.match(commands, /mimic_start_service\(\)/);
  assert.match(commands, /mimic_start_output="\$\(mimic_start_service 2>&1\)"/);
  assert.match(commands, /service is active but XDP\/TC hooks were not detected/);
  assert.doesNotMatch(commands, /\/sys\/class\/net\/'eth0'\//);
  assert.doesNotMatch(commands, /systemctl disable 'mimic@eth0'/);
});

test("managed cleanup skips absent SysV services but cleans scripts and dangling links once", () => {
  const root = mkdtempSync(join(tmpdir(), "forwardx-sysv-"));
  try {
    for (const dir of ["init.d", "rc2.d", "rcS.d"]) mkdirSync(join(root, dir));
    writeFileSync(join(root, "update-rc.d"), '#!/bin/sh\necho "$@" >> calls\n', { mode: 0o700 });
    writeFileSync(join(root, "calls"), "");
    const script = removeManagedServiceCmd("forwardx-test").replaceAll("/etc/", "./").replaceAll("/var/", "./var/");
    const run = () => execFileSync("/bin/sh", ["-c", script], { cwd: root, env: { PATH: root } });
    run();
    assert.equal(readFileSync(join(root, "calls"), "utf8"), "");
    writeFileSync(join(root, "init.d/forwardx-test"), "");
    run();
    rmSync(join(root, "init.d/forwardx-test"), { force: true });
    symlinkSync("missing", join(root, "rc2.d/S01forwardx-test"));
    symlinkSync("missing", join(root, "rcS.d/K99forwardx-test"));
    run();
    assert.equal(readFileSync(join(root, "calls"), "utf8"), "-f forwardx-test remove\n".repeat(2));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
