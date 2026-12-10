import assert from "node:assert/strict";
import test from "node:test";
import { exitGroupUsesMultipleExits, normalizeExitGroupStrategy } from "../shared/exitStrategy";
import {
  forwardXExitStrategy,
  gostExitSelector,
  planExitGroupTunnelEndpoints,
  selectFallbackTunnelDialExits,
  shouldUseFastTunnelFailover,
  usesFallbackTunnelExits,
} from "./tunnelExitStrategy";

test("normalizes exit-group strategies without enabling unknown values", () => {
  assert.equal(normalizeExitGroupStrategy("fallback"), "fallback");
  assert.equal(normalizeExitGroupStrategy("IP_HASH"), "ip_hash");
  assert.equal(normalizeExitGroupStrategy("unsupported"), "round_robin");
  assert.equal(exitGroupUsesMultipleExits("none"), false);
  assert.equal(exitGroupUsesMultipleExits("random"), true);
});

test("maps shared exit strategies to GOST and ForwardX selectors", () => {
  assert.deepEqual(gostExitSelector("fallback"), {
    strategy: "fifo",
    maxFails: 1,
    failTimeout: "5s",
  });
  assert.equal(gostExitSelector("random").strategy, "random");
  assert.equal(gostExitSelector("ip_hash").strategy, "hash");
  assert.equal(forwardXExitStrategy("none"), "round_robin");
  assert.equal(forwardXExitStrategy("ip_hash"), "ip_hash");
});

test("enables fast dialing for every multi-exit strategy", () => {
  assert.equal(shouldUseFastTunnelFailover(0), false);
  assert.equal(shouldUseFastTunnelFailover(1), false);
  assert.equal(shouldUseFastTunnelFailover(2), true);
  assert.equal(shouldUseFastTunnelFailover(1, true), true);
});

test("fallback keeps endpoint identity and order when a primary goes offline and returns", () => {
  const exits = [
    { hostId: 1, port: 20001, key: "primary" },
    { hostId: 2, port: 20002, key: "backup" },
    { hostId: 3, port: 20003, key: "other" },
  ];
  const online = new Map([[1, false], [2, true]]);
  const select = () => selectFallbackTunnelDialExits(exits, (exit) => exit.hostId, online);
  assert.deepEqual(select(), [exits[1], exits[2]]);
  online.set(2, false);
  assert.equal(select(), exits, "uncertain or entirely offline status must leave an escape path");
  online.set(1, true);
  assert.deepEqual(select(), [exits[0], exits[2]]);
  online.set(2, true);
  assert.deepEqual(select(), exits);
  assert.equal(usesFallbackTunnelExits({ loadBalanceEnabled: "1", loadBalanceStrategy: "fallback" }), true);
  assert.equal(usesFallbackTunnelExits({ loadBalanceEnabled: "0", loadBalanceStrategy: "fallback" }), false);
  assert.equal(usesFallbackTunnelExits({ loadBalanceEnabled: true, loadBalanceStrategy: "latency" }), false);
});

test("reorders exit-group endpoints without changing ports already assigned to a host", () => {
  const endpoints = planExitGroupTunnelEndpoints([
    { hostId: 2, priority: 0, connectHost: "2001:db8::2" },
    { hostId: 1, priority: 1 },
    { hostId: 3, priority: 2, isEnabled: false },
  ], [
    { hostId: 1, listenPort: 21001, mimicPort: 31001 },
    { hostId: 2, listenPort: 21002, mimicPort: 31002 },
    { hostId: 4, listenPort: 21004, mimicPort: 31004 },
  ]);

  assert.deepEqual(endpoints, [
    { hostId: 2, listenPort: 21002, mimicPort: 31002, connectHost: "2001:db8::2" },
    { hostId: 1, listenPort: 21001, mimicPort: 31001, connectHost: null },
  ]);
});

test("leaves a new exit-group member without a port so the repository can allocate one", () => {
  const endpoints = planExitGroupTunnelEndpoints([
    { hostId: 5, priority: 0 },
    { hostId: 2, priority: 1 },
  ], [
    { hostId: 2, listenPort: 22002, mimicPort: 0 },
  ]);

  assert.deepEqual(endpoints, [
    { hostId: 5, listenPort: 0, mimicPort: 0, connectHost: null },
    { hostId: 2, listenPort: 22002, mimicPort: 0, connectHost: null },
  ]);
});

test("treats string database false values as disabled exit members", () => {
  const endpoints = planExitGroupTunnelEndpoints([
    { hostId: 1, priority: 0, isEnabled: "0" as any },
    { hostId: 2, priority: 1, isEnabled: "false" as any },
    { hostId: 3, priority: 2, isEnabled: "1" as any },
  ], []);

  assert.deepEqual(endpoints, [
    { hostId: 3, listenPort: 0, mimicPort: 0, connectHost: null },
  ]);
});
