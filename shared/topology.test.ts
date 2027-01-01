import assert from "node:assert/strict";
import test from "node:test";

import {
  isManagedForwardGroupChildRule,
  layoutTopologyGraph,
  markTunnelRelays,
  resolveRulePath,
  ruleDisabledReason,
  ruleSegmentsToGraph,
  tunnelToGraph,
  type TopoGraph,
} from "./topology";

const baseRule = {
  id: 1,
  name: "规则 1",
  hostId: 10,
  sourcePort: 8080,
  protocol: "tcp",
  forwardType: "iptables",
  tunnelId: null,
  tunnelExitPort: null,
  forwardGroupId: null,
  targetIp: "1.2.3.4",
  targetPort: 80,
  gostMode: "direct",
  gostRelayHost: null,
  gostRelayPort: null,
  failoverEnabled: false,
  failoverTargets: null,
  failoverStrategy: "fallback",
};

test("chain topology fans out at the dispatch host and rejoins at the target", () => {
  const graph = ruleSegmentsToGraph(resolveRulePath({
    rule: { ...baseRule, forwardGroupId: 10 },
    group: { id: 10, groupMode: "chain", members: [1,2,3].map(id => ({ id, hostId: id, priority: id, isChainExit: id > 1 })) },
  }));
  const targets = (id: number) => graph.edges.filter(e => e.from === "group-member-" + id).map(e => e.to);
  assert.deepEqual(targets(1), ["group-member-2", "group-member-3"]);
  assert.deepEqual(targets(2), ["target"]);
  assert.deepEqual(targets(3), ["target"]);
});

test("local rule connects the target and labels its measured latency", () => {
  const segments = resolveRulePath({ rule: baseRule, entryHostName: "入口主机", targetLatencyMs: 42 });
  assert.deepEqual(segments.map((segment) => segment.kind), ["entry", "local", "target"]);
  assert.equal(segments[2].label, "1.2.3.4:80");
  const graph = ruleSegmentsToGraph(segments);
  assert.equal(graph.nodes.at(-1)?.label, "1.2.3.4:80");
  assert.equal(graph.edges.at(-1)?.latencyMs, 42);
});

test("local rule with a gost relay records the relay in the sublabel", () => {
  const segments = resolveRulePath({
    rule: { ...baseRule, gostRelayHost: "10.0.0.2", gostRelayPort: 9000 },
  });
  assert.equal(segments[1].kind, "local");
  assert.match(segments[1].sublabel || "", /10\.0\.0\.2:9000/);
});

test("backup destinations branch from the same relay without inheriting the rule sample", () => {
  const graph = ruleSegmentsToGraph(resolveRulePath({
    rule: { ...baseRule, failoverEnabled: true, failoverTargets: [{ targetIp: "2001:db8::2", targetPort: 443 }] },
    targetLatencyMs: 42,
  }));
  assert.equal(graph.nodes.find((node) => node.id === "target-1")?.label, "[2001:db8::2]:443");
  assert.ok(graph.edges.some((edge) => edge.from === "local" && edge.to === "target-1" && edge.dashed));
  assert.ok(graph.edges.every((edge) => edge.latencyMs == null));
});

test("tunnel rule expands visible hops and shares the rule entry", () => {
  const segments = resolveRulePath({
    rule: { ...baseRule, tunnelId: 7 },
    tunnel: {
      id: 7, name: "隧道 A", latestLatencyMs: 33, latestLatencyIsTimeout: false,
      entryHost: { id: 10, name: "入口" }, exitHost: { id: 30, name: "出口" },
      hopHostIds: [10, 20, 30],
      hopHosts: [
        { id: 10, name: "入口" }, { id: 20, name: "中继" }, { id: 30, name: "出口" },
      ],
      connectionDirection: "forward",
    },
  });
  assert.deepEqual(segments.map((segment) => segment.kind), ["entry", "tunnel", "target"]);
  assert.equal(segments[1].label, "隧道 A");
  assert.equal(segments[1].latencyMs, 33);
  const graph = ruleSegmentsToGraph(segments);
  assert.deepEqual(graph.nodes.map((node) => node.id), ["source", "entry", "tunnel-relay-20-1", "tunnel-exit-host-30", "target"]);
  assert.equal(graph.edges.length, 4);
  assert.ok(graph.edges.every((edge) => edge.latencyMs == null));
});

test("tunnel rule hidden from a non-owner renders an unnamed tunnel segment", () => {
  const segments = resolveRulePath({
    rule: { ...baseRule, tunnelId: 7 },
    tunnel: null,
    tunnelHidden: true,
  });
  assert.equal(segments[1].kind, "tunnel-hidden");
  assert.equal(segments[1].label, "隧道");
  assert.doesNotMatch(segments[1].label, /隧道 A/);
  const graph = ruleSegmentsToGraph(segments);
  assert.equal(graph.nodes.some((node) => node.id === "tunnel-hidden"), true);
});

test("chain group expands members in priority order", () => {
  const segments = resolveRulePath({
    rule: { ...baseRule, forwardGroupId: 5 },
    group: {
      id: 5, name: "链路组", groupMode: "chain", activeMemberId: null,
      members: [
        { id: 2, memberType: "host", hostId: 20, priority: 2, isEnabled: true, host: { id: 20, name: "第二跳" } },
        { id: 1, memberType: "host", hostId: 10, priority: 1, isEnabled: true, host: { id: 10, name: "第一跳" } },
        { id: 3, memberType: "host", hostId: 30, priority: 3, isEnabled: false, host: { id: 30, name: "已停用" } },
      ],
    },
  });
  assert.equal(segments[1].kind, "chain");
  assert.deepEqual((segments[1].members || []).map((member) => member.label), ["第一跳", "第二跳"]);
  assert.equal((segments[1].members || []).every((member) => member.isPrimary), true);
});

test("failover group marks only the active member primary, the rest backup", () => {
  const segments = resolveRulePath({
    rule: { ...baseRule, forwardGroupId: 6 },
    group: {
      id: 6, name: "备援组", groupMode: "failover", activeMemberId: 2,
      members: [
        { id: 1, memberType: "host", hostId: 10, priority: 1, isEnabled: true, host: { id: 10, name: "主用" } },
        { id: 2, memberType: "host", hostId: 20, priority: 2, isEnabled: true, host: { id: 20, name: "当前" } },
      ],
    },
  });
  assert.equal(segments[1].kind, "group");
  const members = segments[1].members || [];
  assert.equal(members.find((member) => member.label === "当前")?.isPrimary, true);
  assert.equal(members.find((member) => member.label === "主用")?.isBackup, true);
  const graph = ruleSegmentsToGraph(segments);
  assert.ok(graph.edges.some((edge) => edge.from === "group-6" && edge.to === "group-member-1" && edge.dashed));
  assert.ok(graph.edges.some((edge) => edge.from === "group-member-2" && edge.to === "target" && !edge.dashed));
  assert.equal(graph.nodes.some((node) => node.label === "当前"), true);
});

test("managed child rule detection", () => {
  assert.equal(isManagedForwardGroupChildRule({ forwardGroupRuleId: 9, forwardGroupMemberId: null }), true);
  assert.equal(isManagedForwardGroupChildRule({ forwardGroupRuleId: null, forwardGroupMemberId: 3 }), true);
  assert.equal(isManagedForwardGroupChildRule({ forwardGroupRuleId: null, forwardGroupMemberId: null }), false);
});

test("disabled reasons prefer user, then tunnel, then group, then protocol block", () => {
  assert.equal(ruleDisabledReason({ isEnabled: true }), null);
  assert.equal(ruleDisabledReason({ isEnabled: false }), "规则已停用");
  assert.equal(ruleDisabledReason({ disabledByTunnel: true }), "隧道已停用");
  assert.equal(ruleDisabledReason({ disabledByGroup: true }), "转发组已停用");
  assert.equal(ruleDisabledReason({ disabledByUser: true, disabledByTunnel: true }), "用户已停用");
  assert.equal(ruleDisabledReason({ protocolBlockReason: "协议已禁用" }), "协议已禁用");
});

test("tunnel relay marking: chain all primary, failover first primary rest backup", () => {
  assert.deepEqual(markTunnelRelays([10, 20, 30, 40], "chain").map((mark) => mark.role), ["primary", "primary"]);
  assert.deepEqual(markTunnelRelays([10, 20, 30, 40], "failover").map((mark) => mark.role), ["primary", "backup"]);
  assert.deepEqual(markTunnelRelays([10, 20], "chain"), []);
  assert.deepEqual(markTunnelRelays([10, 20, 30], "failover").map((mark) => mark.hostId), [20]);
});

test("layered layout assigns columns by layer and draws edges between nodes", () => {
  const graph: TopoGraph = {
    nodes: [
      { id: "a", kind: "source", layer: 0, label: "来源", status: "unknown" },
      { id: "b", kind: "host", layer: 1, label: "入口", status: "ok" },
      { id: "c", kind: "host", layer: 1, label: "备用", status: "ok" },
      { id: "d", kind: "target", layer: 2, label: "目标", status: "unknown" },
    ],
    edges: [
      { id: "e1", from: "a", to: "b", status: "ok" },
      { id: "e2", from: "b", to: "d", status: "ok" },
      { id: "e3", from: "a", to: "missing", status: "ok" },
    ],
  };
  const laidOut = layoutTopologyGraph(graph);
  const a = laidOut.nodes.find((node) => node.id === "a")!;
  const b = laidOut.nodes.find((node) => node.id === "b")!;
  const c = laidOut.nodes.find((node) => node.id === "c")!;
  assert.equal(a.x, 0);
  assert.ok(b.x > a.x && c.x === b.x && c.y > b.y);
  assert.equal(laidOut.edges.length, 2);
  assert.match(laidOut.edges[0].path, /^M /);
  const vertical = layoutTopologyGraph(graph, { direction: "vertical" });
  assert.ok(vertical.height > vertical.width || vertical.nodes.find((node) => node.id === "d")!.y > 0);
});

test("a direct tunnel displays its measured latency on the connected hosts' edge", () => {
  const graph = tunnelToGraph({
    tunnel: { id: 1, entryHost: { id: 10 }, exitHost: { id: 20 }, latestLatencyMs: 21.5 },
  });
  assert.equal(graph.edges.find((edge) => edge.from === "host-10" && edge.to === "exit-host-20")?.latencyMs, 21.5);
});

test("tunnel graph marks failover relays primary/backup and chain relays all primary", () => {
  const base = {
    id: 7, name: "隧道", relayMode: "failover", connectionDirection: "forward",
    entryHost: { id: 10, name: "入口", isOnline: true },
    exitHost: { id: 40, name: "出口", isOnline: true },
    hopHostIds: [10, 20, 30, 40],
    hopHosts: [
      { id: 10, name: "入口" }, { id: 20, name: "中继 1" }, { id: 30, name: "中继 2" }, { id: 40, name: "出口" },
    ],
    latestLatencyMs: 12,
  };
  const failover = tunnelToGraph({ tunnel: base });
  const relays = failover.nodes.filter((node) => node.kind === "relay");
  assert.deepEqual(relays.map((node) => node.isBackup), [false, true]);
  assert.equal(relays[0].layer, relays[1].layer);
  assert.ok(relays.every((relay) => failover.edges.some((edge) => edge.from === "host-10" && edge.to === relay.id)));
  assert.ok(relays.every((relay) => failover.edges.some((edge) => edge.to === "exit-host-40" && edge.from === relay.id)));
  assert.equal(failover.edges.some((edge) => edge.dashed && edge.to.startsWith("relay-")), true);
  const chain = tunnelToGraph({ tunnel: { ...base, relayMode: "chain" } });
  assert.deepEqual(chain.nodes.filter((node) => node.kind === "relay").map((node) => node.isBackup), [false, false]);
});

test("tunnel graph fans out load-balance exits", () => {
  const graph = tunnelToGraph({
    tunnel: {
      id: 8, name: "隧道", relayMode: "chain",
      entryHost: { id: 10, name: "入口" },
      hopHostIds: [10, 40],
      hopHosts: [{ id: 10, name: "入口" }, { id: 40, name: "出口" }],
      loadBalanceExits: [
        { id: 1, hostId: 40, host: { id: 40, name: "出口 1" }, listenPort: 9001 },
        { id: 2, hostId: 50, host: { id: 50, name: "出口 2" }, listenPort: 9002 },
      ],
      latestLatencyMs: null,
    },
  });
  assert.equal(graph.nodes.filter((node) => node.role === "出口").length, 2);
  assert.deepEqual(graph.exitIds, ["exit-40-1", "exit-50-2"]);
});
