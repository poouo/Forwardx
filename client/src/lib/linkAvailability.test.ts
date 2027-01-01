import assert from "node:assert/strict";
import test from "node:test";
import {
  buildLinkAvailabilityIndex,
  LINK_PROBE_FRESH_MS,
  resolveLinkAvailability,
} from "./linkAvailability";

const now = Date.UTC(2026, 6, 16, 12, 0, 0);

test("dual-stack group availability includes IPv6-only and IPv4-only members", () => {
  for (const groupMode of ["entry", "failover"]) {
    const state = buildLinkAvailabilityIndex({
      hosts: [{ id: 1, isOnline: true, ipv6: "2001:db8::1" }, { id: 2, isOnline: true, ipv4: "192.0.2.2" }],
      groups: [{ id: 70, groupMode, domain: "dual.test", recordType: "BOTH", isEnabled: true, members: [
        { id: 701, hostId: 1, memberType: "host", isEnabled: true },
        { id: 702, hostId: 2, memberType: "host", isEnabled: true },
      ] }],
      tunnels: [], now,
    }).groupAvailabilityById.get(70)!;
    assert.equal(state.available, true);
    assert.deepEqual([...state.usableMemberIds], [701, 702]);
  }
});

test("direct port entry groups remain usable when one entry is offline and honor the dependency switch", () => {
  const hosts = [{ id: 1, isOnline: true }, { id: 2, isOnline: false }];
  const entry = { id: 70, groupMode: "entry", domain: "entry.test", isEnabled: true, members: [] };
  const port = { id: 71, groupMode: "port", entryGroupId: 70, isEnabled: true, members: [
    { id: 711, hostId: 1, memberType: "host", isEnabled: true },
    { id: 712, hostId: 2, memberType: "host", isEnabled: true },
  ] };
  const state = buildLinkAvailabilityIndex({ hosts, groups: [port, entry], tunnels: [], now }).groupAvailabilityById.get(71)!;
  assert.equal(state.status, "degraded");
  assert.equal(state.available, true);
  assert.deepEqual([...state.usableMemberIds], [711]);
  assert.equal(buildLinkAvailabilityIndex({ hosts, groups: [port, { ...entry, isEnabled: false }], tunnels: [], now }).groupAvailabilityById.get(71)?.available, false);
});

test("a fresh successful probe owns availability even when cached host state is offline", () => {
  const state = resolveLinkAvailability({
    label: "隧道",
    enabled: true,
    hostsLoaded: true,
    probe: {
      latestLatencyMs: 42,
      latestLatencyIsTimeout: false,
      latestLatencyAt: now - 30_000,
    },
    requiredNodes: [{ id: 1, available: false }],
  }, now);

  assert.equal(state.status, "available");
  assert.equal(state.source, "probe");
});

test("a fresh timeout owns availability even when every host is online", () => {
  const state = resolveLinkAvailability({
    label: "转发链",
    enabled: true,
    hostsLoaded: true,
    probe: {
      latestLatencyMs: null,
      latestLatencyIsTimeout: true,
      latestLatencyAt: now - 30_000,
    },
    requiredNodes: [{ id: 1, available: true }, { id: 2, available: true }],
  }, now);

  assert.equal(state.status, "unavailable");
  assert.equal(state.source, "probe");
});

test("a stale probe falls back to current host state", () => {
  const state = resolveLinkAvailability({
    label: "隧道",
    enabled: true,
    hostsLoaded: true,
    probe: {
      latestLatencyMs: null,
      latestLatencyIsTimeout: true,
      latestLatencyAt: now - LINK_PROBE_FRESH_MS - 1,
    },
    requiredNodes: [{ id: 1, available: true }, { id: 2, available: true }],
  }, now);

  assert.equal(state.status, "available");
  assert.equal(state.source, "hosts");
});

test("a five minute failure snapshot remains authoritative until the next stable report", () => {
  const state = resolveLinkAvailability({
    label: "隧道",
    enabled: true,
    hostsLoaded: true,
    probe: {
      latestLatencyMs: null,
      latestLatencyIsTimeout: true,
      latestLatencyAt: now - 5 * 60_000,
    },
    requiredNodes: [{ id: 1, available: true }, { id: 2, available: true }],
  }, now);

  assert.equal(state.status, "unavailable");
  assert.equal(state.source, "probe");
});

test("a multi-exit tunnel remains usable when one exit is online", () => {
  const { tunnelAvailabilityById } = buildLinkAvailabilityIndex({
    now,
    hosts: [
      { id: 1, isOnline: true },
      { id: 2, isOnline: true },
      { id: 3, isOnline: false },
    ],
    groups: [],
    tunnels: [{
      id: 10,
      isEnabled: true,
      entryHostId: 1,
      exitHostId: 2,
      hopHostIds: [1, 2],
      loadBalanceEnabled: true,
      loadBalanceExits: [{ hostId: 3, isEnabled: true }],
    }],
  });

  assert.equal(tunnelAvailabilityById.get(10)?.status, "degraded");
  assert.equal(tunnelAvailabilityById.get(10)?.available, true);
});

test("a shared tunnel uses the server summary without exposing endpoint hosts", () => {
  const { tunnelAvailabilityById } = buildLinkAvailabilityIndex({
    now,
    hosts: [],
    groups: [],
    tunnels: [{
      id: 12,
      isEnabled: true,
      entryHostId: 1,
      exitHostId: 2,
      availability: {
        status: "available",
        available: true,
        source: "hosts",
        message: "隧道包含的主机均在线",
      },
    }],
  });

  assert.equal(tunnelAvailabilityById.get(12)?.status, "available");
  assert.equal(tunnelAvailabilityById.get(12)?.source, "hosts");
});

test("an exit group using no strategy follows only its first enabled member", () => {
  const { groupAvailabilityById, tunnelAvailabilityById } = buildLinkAvailabilityIndex({
    now,
    hosts: [
      { id: 1, isOnline: true },
      { id: 2, isOnline: false },
      { id: 3, isOnline: true },
    ],
    groups: [{
      id: 20,
      groupMode: "exit",
      exitStrategy: "none",
      isEnabled: true,
      members: [
        { id: 201, memberType: "host", hostId: 2, priority: 0, isEnabled: true },
        { id: 202, memberType: "host", hostId: 3, priority: 1, isEnabled: true },
      ],
    }],
    tunnels: [{
      id: 21,
      isEnabled: true,
      entryHostId: 1,
      exitHostId: 2,
      exitGroupId: 20,
      hopHostIds: [1, 2],
      loadBalanceEnabled: true,
      loadBalanceStrategy: "none",
      loadBalanceExits: [{ hostId: 3, isEnabled: true }],
    }],
  });

  assert.equal(groupAvailabilityById.get(20)?.available, false);
  assert.equal(tunnelAvailabilityById.get(21)?.available, false);
});

test("a relay failover tunnel only requires one relay host when probes are stale", () => {
  const { tunnelAvailabilityById } = buildLinkAvailabilityIndex({
    now,
    hosts: [
      { id: 1, isOnline: true },
      { id: 2, isOnline: false },
      { id: 3, isOnline: true },
      { id: 4, isOnline: true },
    ],
    groups: [],
    tunnels: [{
      id: 11,
      isEnabled: true,
      entryHostId: 1,
      exitHostId: 4,
      hopHostIds: [1, 2, 3, 4],
      relayMode: "failover",
    }],
  });

  assert.equal(tunnelAvailabilityById.get(11)?.status, "degraded");
  assert.equal(tunnelAvailabilityById.get(11)?.available, true);
});

test("a port forward without an independent probe follows its host", () => {
  const groups = [{
    id: 20,
    groupMode: "port",
    isEnabled: true,
    members: [{ id: 201, memberType: "host", hostId: 7, isEnabled: true }],
  }];
  const offline = buildLinkAvailabilityIndex({ hosts: [{ id: 7, isOnline: false }], groups, tunnels: [], now });
  const online = buildLinkAvailabilityIndex({ hosts: [{ id: 7, isOnline: true }], groups, tunnels: [], now });

  assert.equal(offline.groupAvailabilityById.get(20)?.status, "unavailable");
  assert.equal(online.groupAvailabilityById.get(20)?.status, "available");
});

test("a shared group uses the server summary without exposing hidden members", () => {
  const { groupAvailabilityById } = buildLinkAvailabilityIndex({
    hosts: [],
    groups: [{
      id: 22,
      groupMode: "port",
      isEnabled: true,
      members: [],
      availability: {
        status: "available",
        available: true,
        source: "hosts",
        message: "端口转发包含的主机均在线",
      },
    }],
    tunnels: [],
    now,
  });

  assert.equal(groupAvailabilityById.get(22)?.status, "available");
});

test("a chain needs its relay and any one online exit from its enabled group", () => {
  const member = (id: number) => ({ id, hostId: id, memberType: "host", isEnabled: true, isChainExit: id >= 3 });
  const chain = { id: 20, groupMode: "chain", isEnabled: true, exitGroupId: 21, members: [1,2,3,4].map(member) };
  const available = (online: number[], isEnabled = true) => buildLinkAvailabilityIndex({
    hosts: [1,2,3,4].map(id => ({ id, isOnline: online.includes(id) })),
    groups: [chain, { id: 21, groupMode: "exit", isEnabled, members: [3,4].map(member) }],
    tunnels: [], now,
  }).groupAvailabilityById.get(20)?.available;
  assert.equal(available([1,2,4]), true);
  assert.equal(available([1,3,4]), false);
  assert.equal(available([1,2]), false);
  assert.equal(available([1,2,3,4], false), false);
});

test("forward-chain availability is independent from referenced rule runtime fields", () => {
  const groups = [{
    id: 30,
    groupMode: "chain",
    isEnabled: true,
    runtimeStatus: "degraded",
    runtimeRunningRuleCount: 0,
    runtimeExpectedRuleCount: 100,
    members: [
      { id: 301, memberType: "host", hostId: 1, isEnabled: true },
      { id: 302, memberType: "host", hostId: 2, isEnabled: true },
    ],
  }];
  const { groupAvailabilityById } = buildLinkAvailabilityIndex({
    hosts: [{ id: 1, isOnline: true }, { id: 2, isOnline: true }],
    groups,
    tunnels: [],
    now,
  });

  assert.equal(groupAvailabilityById.get(30)?.status, "available");
});

test("a missing endpoint group makes the saved tunnel configuration unavailable", () => {
  const { tunnelAvailabilityById } = buildLinkAvailabilityIndex({
    hosts: [{ id: 1, isOnline: true }, { id: 2, isOnline: true }],
    groups: [],
    tunnels: [{
      id: 40,
      isEnabled: true,
      entryGroupId: 999,
      entryHostId: 1,
      exitHostId: 2,
      hopHostIds: [1, 2],
      latestLatencyMs: 20,
      latestLatencyIsTimeout: false,
      latestLatencyAt: now - 10_000,
    }],
    now,
  });

  const state = tunnelAvailabilityById.get(40);
  assert.equal(state?.status, "unavailable");
  assert.equal(state?.source, "config");
  assert.equal(state?.message, "关联入口组不存在");
});

test("a missing entry group makes a saved forward chain unavailable", () => {
  const { groupAvailabilityById } = buildLinkAvailabilityIndex({
    hosts: [{ id: 1, isOnline: true }],
    groups: [{
      id: 50,
      groupMode: "chain",
      entryGroupId: 999,
      isEnabled: true,
      members: [{ id: 501, memberType: "host", hostId: 1, isEnabled: true }],
    }],
    tunnels: [],
    now,
  });

  const state = groupAvailabilityById.get(50);
  assert.equal(state?.status, "unavailable");
  assert.equal(state?.source, "config");
  assert.equal(state?.message, "关联入口组不存在");
});

test("china health filtering never marks an unhealthy online member as usable", () => {
  const { groupAvailabilityById } = buildLinkAvailabilityIndex({
    hosts: [
      { id: 1, isOnline: true, ipv4: "192.0.2.1" },
      { id: 2, isOnline: true, ipv4: "192.0.2.2" },
    ],
    groups: [{
      id: 60,
      groupMode: "entry",
      domain: "entry.example.com",
      recordType: "A",
      chinaHealthCheckEnabled: true,
      isEnabled: true,
      members: [
        { id: 601, hostId: 1, isEnabled: true, chinaHealthStatus: "healthy" },
        { id: 602, hostId: 2, isEnabled: true, chinaHealthStatus: "unhealthy" },
      ],
    }],
    tunnels: [],
    now,
  });

  const state = groupAvailabilityById.get(60);
  assert.equal(state?.status, "available");
  assert.deepEqual([...state!.usableMemberIds], [601]);
});

test("an entry group without China health checks follows isOnline and ignores stale health fields", () => {
  const { groupAvailabilityById } = buildLinkAvailabilityIndex({
    hosts: [
      { id: 1, isOnline: false, ipv4: "192.0.2.1" },
      { id: 2, isOnline: true, ipv4: "192.0.2.2" },
    ],
    groups: [{
      id: 61,
      groupMode: "entry",
      domain: "entry.example.com",
      recordType: "A",
      chinaHealthCheckEnabled: false,
      isEnabled: true,
      members: [
        { id: 611, hostId: 1, isEnabled: true, chinaHealthStatus: "healthy" },
        { id: 612, hostId: 2, isEnabled: true, chinaHealthStatus: "unknown" },
      ],
    }],
    tunnels: [],
    now,
  });

  const state = groupAvailabilityById.get(61);
  assert.equal(state?.status, "degraded");
  assert.deepEqual([...state!.usableMemberIds], [612]);
});

test("an entry group's healthy probe result wins over a stale offline host flag", () => {
  const { groupAvailabilityById } = buildLinkAvailabilityIndex({
    hosts: [
      { id: 1, isOnline: false, ipv4: "192.0.2.1" },
      { id: 2, isOnline: true, ipv4: "192.0.2.2" },
    ],
    groups: [{
      id: 62,
      groupMode: "entry",
      domain: "entry.example.com",
      recordType: "A",
      chinaHealthCheckEnabled: true,
      isEnabled: true,
      members: [
        { id: 621, hostId: 1, isEnabled: true, chinaHealthStatus: "healthy" },
        { id: 622, hostId: 2, isEnabled: true, chinaHealthStatus: "unhealthy" },
      ],
    }],
    tunnels: [],
    now,
  });

  const state = groupAvailabilityById.get(62);
  assert.equal(state?.status, "available");
  assert.deepEqual([...state!.usableMemberIds], [621]);
});
