import assert from "node:assert/strict";
import test from "node:test";
import { getTunnelCardRouteSummary, getTunnelExitNames, getTunnelRouteText, tunnelLatencyDetailEntries, tunnelTestIndicatesTimeout } from "./tunnelDisplay";

const sample = (seriesKey: string, latencyMs: number | null = 10, recordedAt = "2026-12-07T15:00:00Z") => ({
  seriesKey, latencyMs, isTimeout: latencyMs === null, recordedAt,
});

test("two entries and three exits display six distinct paths with host names", () => {
  const tunnel = {
    entryHostId: 1, entryHost: { id: 1, name: "入口 A" },
    exitHostId: 5, exitHost: { id: 5, name: "出口 A" },
    entryGroup: { members: [{ hostId: 2, host: { id: 2, name: "入口 B" } }] },
    loadBalanceEnabled: true,
    loadBalanceExits: [
      { seq: 3, hostId: 7, listenPort: 10007, host: { id: 7, name: "出口 C" } },
      { seq: 1, hostId: 8, listenPort: 10008, isEnabled: false },
      { seq: 2, hostId: 6, listenPort: 10006, host: { id: 6, name: "出口 B" } },
    ],
    latestLatencySeries: [
      sample("total"), sample("primary"), sample("exit-2"), sample("exit-3"),
      ...[1, 2].flatMap((entry) => ["primary", "exit-2", "exit-3"].map((branch) => sample(`entry-${entry}-${branch}`))),
      ...[1, 2].flatMap((entry) => [5, 6, 7].map((exit) => sample(`hop-${entry}-${exit}`))),
      sample("hop-2-7", null, "2026-12-07T15:02:00Z"),
    ],
  };
  const details = tunnelLatencyDetailEntries(tunnel);
  assert.deepEqual(details.map((item) => item.label), [
    "入口 A → 出口 A", "入口 A → 出口 B", "入口 A → 出口 C",
    "入口 B → 出口 A", "入口 B → 出口 B", "入口 B → 出口 C",
  ]);
  assert.equal(details[5].isTimeout, true);

  const fallback = tunnelLatencyDetailEntries({
    ...tunnel,
    latestLatencySeries: [sample("primary"), sample("exit-2", null), sample("exit-3"), sample("entry-1-exit-3")],
  });
  assert.deepEqual(fallback.map((item) => item.label), ["入口 A → 出口 C", "出口 A", "出口 B"]);
  assert.equal(fallback[2].isTimeout, true);
});

test("a multi-hop entry total and separately measured segments remain distinct", () => {
  const items = tunnelLatencyDetailEntries({
    entryHostId: 1, exitHostId: 5, hopHostIds: [1, 3, 5],
    hopHosts: [{ id: 1, name: "入口" }, { id: 3, name: "中转" }, { id: 5, name: "出口" }],
    latestLatencySeries: [sample("entry-1-primary", 10), sample("primary", 10), sample("hop-1-3", 4), sample("hop-3-5", 6)],
  });
  assert.deepEqual(items.map((item) => item.label), ["入口 → 出口", "入口 → 中转", "中转 → 出口"]);
});

test("a direct single-entry tunnel uses the newer automatic measurement over an old manual test", () => {
  const items = tunnelLatencyDetailEntries({
    entryHostId: 1, entryHost: { name: "入口" }, exitHostId: 5, exitHost: { name: "出口" },
    latestLatencySeries: [sample("primary", 11, "2026-12-07T15:02:00Z"), sample("hop-1-5", null)],
  });
  assert.deepEqual(items, [{ key: "primary", label: "入口 → 出口", latencyMs: 11, isTimeout: false }]);
});

const hosts = [
  { id: 1, name: "广州 01" },
  { id: 2, name: "香港 07" },
  { id: 3, name: "香港 23" },
  { id: 4, name: "东京 09" },
];

test("card summaries omit full member lists and retain a compact topology", () => {
  const tunnel = { entryHostId: 1, exitHostId: 2, hopHostIds: [1, 2], loadBalanceExits: [{ hostId: 3 }] };
  assert.equal(getTunnelCardRouteSummary(tunnel, hosts, "亚洲入口"), "亚洲入口 → 2 个出口");
  assert.equal(getTunnelCardRouteSummary(tunnel, hosts, "亚洲入口", "香港出口"), "亚洲入口 → 香港出口");
  assert.equal(getTunnelCardRouteSummary({ ...tunnel, hopHostIds: [1, 4, 2] }, hosts), "广州 01 → 1 个中转 → 2 个出口");
  assert.equal(getTunnelCardRouteSummary({ ...tunnel, loadBalanceStrategy: "none" }, hosts), "广州 01 → 香港 07");
});

test("keeps multi-exit names in the route without a redundant mode label", () => {
  const tunnel = {
    entryHostId: 1,
    exitHostId: 2,
    hopHostIds: [1, 2],
    loadBalanceExits: [{ hostId: 3 }],
  };

  assert.deepEqual(getTunnelExitNames(tunnel, hosts), ["香港 07", "香港 23"]);
  assert.equal(getTunnelRouteText(tunnel, hosts), "广州 01 -> 香港 07；出口：香港 07 / 香港 23");
  assert.equal(getTunnelRouteText(tunnel, hosts).includes("多出口"), false);
});

test("uses the exit group name as the route endpoint and keeps member names in the exit summary", () => {
  const tunnel = {
    entryHostId: 1,
    exitHostId: 2,
    hopHostIds: [1, 2],
    loadBalanceExits: [{ hostId: 3 }],
  };

  assert.equal(
    getTunnelRouteText(tunnel, hosts, "18.02"),
    "\u5E7F\u5DDE 01 -> 18.02\uFF1B\u51FA\u53E3\uFF1A\u9999\u6E2F 07 / \u9999\u6E2F 23",
  );
});

test("does not append an exit summary to single-exit tunnels", () => {
  const tunnel = {
    entryHostId: 1,
    exitHostId: 2,
    hopHostIds: [1, 2],
    loadBalanceExits: [],
  };

  assert.equal(getTunnelRouteText(tunnel, hosts), "广州 01 -> 香港 07");
});

test("does not display unused backup exits for the none strategy", () => {
  const tunnel = {
    entryHostId: 1,
    exitHostId: 2,
    hopHostIds: [1, 2],
    loadBalanceStrategy: "none",
    loadBalanceExits: [{ hostId: 3 }],
  };

  assert.deepEqual(getTunnelExitNames(tunnel, hosts), ["香港 07"]);
  assert.equal(getTunnelRouteText(tunnel, hosts, "18.02"), "广州 01 -> 18.02；出口：香港 07");
});

test("renders relay failover candidates as alternatives instead of a serial chain", () => {
  const tunnel = {
    entryHostId: 1,
    exitHostId: 4,
    hopHostIds: [1, 2, 3, 4],
    relayMode: "failover",
    loadBalanceExits: [],
  };

  assert.equal(getTunnelRouteText(tunnel, hosts), "广州 01 -> 中转：香港 07 / 香港 23 -> 东京 09");
});

test("uses the aggregate result when one multi-exit branch fails", () => {
  const details = [
    { success: false, latencyMs: null, message: "primary timeout" },
    { success: true, latencyMs: 105, message: null },
  ];

  assert.equal(tunnelTestIndicatesTimeout({ status: "success", details }), false);
  assert.equal(tunnelTestIndicatesTimeout({ status: "failed", details }), true);
  assert.equal(tunnelTestIndicatesTimeout({ details }), false);
});
