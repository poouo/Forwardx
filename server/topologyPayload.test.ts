import assert from "node:assert/strict";
import test from "node:test";
import { buildRuleTopologyPayload, buildTunnelTopologyPayload, canViewRuleTopology } from "./topologyPayload";

const admin = { id: 1, role: "admin" };
const owner = { id: 2, role: "user" };
const stranger = { id: 3, role: "user" };
const ownRule = { id: 1, userId: 2, forwardGroupRuleId: null, forwardGroupMemberId: null, tunnelId: null };
const scope = { hostIds: new Set([11]), tunnelIds: new Set([7]), groupIds: new Set([10]) };
const defaults = { scope, tunnel: null, group: null };

test("rule topology matches ownership and hides managed group children", () => {
  assert.equal(canViewRuleTopology(owner, ownRule), true);
  assert.equal(canViewRuleTopology(stranger, ownRule), false);
  assert.equal(canViewRuleTopology(admin, ownRule), true);
  const childRule = { ...ownRule, forwardGroupRuleId: 1 };
  assert.equal(canViewRuleTopology(owner, childRule), false);
  assert.equal(canViewRuleTopology(admin, childRule), true);
  assert.equal(buildRuleTopologyPayload({ ...defaults, user: stranger, rule: ownRule }), null);
  assert.equal(buildRuleTopologyPayload({ ...defaults, user: owner, rule: ownRule, scope: null }), null);
});

test("topology projections include only rendered fields and permitted endpoints", () => {
  const rule = { ...ownRule, tunnelId: 7, name: "My rule", accountData: "rule-private" };
  const tunnel = {
    id: 7, name: "Permitted tunnel", secret: "tunnel-private", reverseKeyPem: "reverse-private",
    entryHostId: 11, entryHost: { id: 11, name: "Visible entry", agentToken: "host-private" },
    exitHostId: 12, exitHost: { id: 12, name: "Private exit" },
    hopHostIds: [11, 12], hopHosts: [{ id: 11, name: "Visible entry" }, { id: 12, name: "Private exit" }],
  };
  const group = { id: 10, name: "Permitted group", members: [
    { id: 1, memberType: "host", hostId: 11, host: tunnel.entryHost },
    { id: 2, memberType: "host", hostId: 12, host: tunnel.exitHost },
  ] };
  const payload = buildRuleTopologyPayload({ user: owner, rule, tunnel, group, scope, summary: { latestLatencyMs: 12, latestLatencyIsTimeout: false, latestLatencyAt: null, bytesIn: 5, bytesOut: 20 } });
  assert.equal(payload?.summary?.latencyMs, 12);
  assert.deepEqual(payload?.group?.members.map((member: { id: number }) => member.id), [1]);
  assert.equal(buildRuleTopologyPayload({ user: owner, rule, tunnel, group: { ...group, id: 99 }, scope })?.group, null);
  const visible = buildTunnelTopologyPayload(tunnel, scope);
  assert.equal(visible.name, "Permitted tunnel");
  assert.equal(visible.pathLimited, true);
  assert.equal(visible.exitHost, null);
  assert.equal(JSON.stringify(payload).includes("Private exit"), false);
  assert.equal(JSON.stringify(payload).includes("-private"), false);
  assert.deepEqual(buildRuleTopologyPayload({ ...defaults, user: owner, rule })?.tunnel, { hidden: true });
});

test("topology keeps the main exit beside enabled extra exits", () => {
  const timeline = buildTunnelTopologyPayload({
    id: 9, loadBalanceEnabled: true, listenPort: 18000, exitHost: { id: 11, name: "Main exit" },
    loadBalanceExits: [
      { id: 22, hostId: 12, listenPort: 18001, isEnabled: true },
      { id: 23, hostId: 13, listenPort: 18002, isEnabled: false },
    ],
  }, null);
  assert.deepEqual(timeline.loadBalanceExits.map(({ hostId }: { hostId: number }) => hostId), [11, 12]);
});
