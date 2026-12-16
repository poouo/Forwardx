import assert from "node:assert/strict";
import test from "node:test";
import { buildMetaAgentSelfTestPayload, parseSelfTestMeta } from "./agentRouteUtils";
import { checkFamilyBackend, effectiveFamilies, familyTarget } from "./forwardFamily";

test("entry policy takes priority and unsupported backends fail explicitly", () => {
  const policy = effectiveFamilies({ listenFamily: "ipv6" }, { listenFamily: "ipv4", targetFamily: "ipv4" });
  assert.deepEqual(policy, { listenFamily: "ipv6", targetFamily: "ipv4" });
  for (const tool of ["realm", "socat", "gost", "nginx"]) {
    assert.throws(() => checkFamilyBackend(policy, tool, [{ agentVersion: "2.2.219" }]), /2.2.220/);
    checkFamilyBackend(policy, tool, [{ agentVersion: "2.2.220" }]);
  }
  for (const tool of ["nftables", "iptables"]) assert.throws(() => checkFamilyBackend(policy, tool));
});

test("forced target resolution and entry tests never fall back to the other family", async () => {
  assert.equal(await familyTarget("[2001:db8::1]", "ipv6"), "2001:db8::1");
  await assert.rejects(familyTarget("192.0.2.1", "ipv6"), /不匹配/);
  await assert.rejects(familyTarget("::ffff:192.0.2.1", "ipv6"), /不匹配/);
  await assert.rejects(familyTarget("example.test", "ipv6", async () => ["192.0.2.1"]), /AAAA/);
  await assert.rejects(familyTarget("example.test", "ipv4", async () => []), /A 记录/);
  const resolvedTargetIp = await familyTarget("example.test", "ipv6", async () => ["2001:db8::1"]);
  const meta = parseSelfTestMeta(JSON.stringify({
    kind: "forward-group", groupId: 1, runtimeRuleId: 42, sourcePort: 8080,
    targetIp: "example.test", resolvedTargetIp, targetPort: 443,
  }));
  assert.equal(buildMetaAgentSelfTestPayload({ id: 1 }, meta)?.targetIp, "2001:db8::1");
});
