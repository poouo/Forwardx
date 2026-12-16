import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseHostPortAllowlist } from "../shared/hostPortAllowlist";
import { flushJsonLogWrites } from "./logFileStore";
import {
  combineHostPortPolicyWithRange,
  combinePortPolicies,
  isPortAllowedByPolicy,
  pickAvailablePort,
  portPolicyFrom,
  type PortPolicy,
} from "./portPolicy";

test("custom port ranges stay compact and join the main range and single ports", () => {
  const parsed = parseHostPortAllowlist("10050, 1000 - 10030, 10020-10030, 10050");
  assert.equal(parsed.invalid, false);
  assert.equal(parsed.normalized, "1000-10030,10050");
  assert.equal(parsed.portCount, 9032);
  assert.equal(parseHostPortAllowlist("81,80").normalized, "80,81");
  const policy = portPolicyFrom({ portRangeStart: 37900, portRangeEnd: 37999, portAllowlist: parsed.normalized });
  assert.deepEqual(policy.ranges, [{ start: 1000, end: 10030 }]);
  assert.deepEqual(policy.allowlist, [10050]);
  for (const port of [1000, 10030, 10050, 37900, 37999]) assert.equal(isPortAllowedByPolicy(port, policy), true);
  for (const port of [999, 10031, 10049, 38000]) assert.equal(isPortAllowedByPolicy(port, policy), false);

  const selected = combinePortPolicies(policy, portPolicyFrom({ portRangeStart: 10029, portRangeEnd: 10035 }));
  assert.equal(pickAvailablePort(selected, new Set([10029]), { start: 20000, end: 30000 }), 10030);
});

test("custom port validation rejects malformed, descending and out-of-bounds intervals", () => {
  for (const value of ["1000-", "2000-1000", "80,,443", "-1", "0-10", "65535-65536", "1.5", "0x50", "80，443"]) {
    assert.equal(parseHostPortAllowlist(value).invalid, true, value);
  }
  assert.equal(parseHostPortAllowlist("1-65535").portCount, 65535);
  assert.equal(parseHostPortAllowlist("  ").invalid, false);
});

test("host create and update save mixed custom ports and reject invalid changes", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "forwardx-host-ports-"));
  process.env.DATABASE_TYPE = "sqlite";
  process.env.SQLITE_PATH = path.join(directory, "test.db");
  process.env.DATABASE_CONFIG_PATH = path.join(directory, "database.json");
  process.env.FORWARDX_LOG_DIR = path.join(directory, "logs");
  const runtime = await import("./dbRuntime");
  try {
    await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.SQLITE_PATH } });
    await (await import("./dbSchema")).ensureDatabaseSchema();
    await runtime.insertAndGetId("users", { id: 1, username: "admin", password: "unused", role: "admin" });
    const { hostsRouter } = await import("./routers/hosts");
    const admin = hostsRouter.createCaller({
      user: { id: 1, role: "admin", username: "admin" }, req: { headers: {}, socket: {} }, res: {}, authSession: null,
    } as any);

    const { id } = await admin.create({ name: "host-ports", ip: "127.0.0.1", portAllowlist: "10050, 1000-10030" });
    assert.equal((await admin.getById({ id }))?.portAllowlist, "1000-10030,10050");
    await assert.rejects(admin.update({ id, portAllowlist: "10050,10030-1000" }), { code: "BAD_REQUEST" });
    assert.equal((await admin.getById({ id }))?.portAllowlist, "1000-10030,10050");
    await admin.update({ id, portAllowlist: "10000-20000,22000" });
    assert.equal((await admin.getById({ id }))?.portAllowlist, "10000-20000,22000");
    await admin.update({ id, portAllowlist: "" });
    assert.equal((await admin.getById({ id }))?.portAllowlist, null);
  } finally {
    await runtime.closeDatabase();
    await flushJsonLogWrites();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("an identical preferred host range keeps extra allowlist ports", () => {
  const host = {
    portRangeStart: 22600,
    portRangeEnd: 22600,
    portAllowlist: "23001",
  };
  const effective = combineHostPortPolicyWithRange(host, 22600, 22600);

  assert.equal(isPortAllowedByPolicy(22600, effective), true);
  assert.equal(isPortAllowedByPolicy(23001, effective), true);
  assert.equal(isPortAllowedByPolicy(23002, effective), false);
});

test("a narrower preferred range still restricts host extra ports", () => {
  const host = {
    portRangeStart: 22600,
    portRangeEnd: 22699,
    portAllowlist: "23001",
  };
  const effective = combineHostPortPolicyWithRange(host, 22600, 22650);

  assert.equal(isPortAllowedByPolicy(22650, effective), true);
  assert.equal(isPortAllowedByPolicy(22651, effective), false);
  assert.equal(isPortAllowedByPolicy(23001, effective), false);
});

test("disjoint subscription port ranges do not authorize the gap", () => {
  const plan = portPolicyFrom({
    portRanges: [
      { start: 10000, end: 10002 },
      { start: 10010, end: 10012 },
    ],
  });

  assert.equal(isPortAllowedByPolicy(10000, plan), true);
  assert.equal(isPortAllowedByPolicy(10011, plan), true);
  assert.equal(isPortAllowedByPolicy(10006, plan), false);

  const host = portPolicyFrom({ portRangeStart: 10001, portRangeEnd: 10011 });
  const effective = combinePortPolicies(host, plan);
  assert.equal(isPortAllowedByPolicy(10001, effective), true);
  assert.equal(isPortAllowedByPolicy(10006, effective), false);
  assert.equal(isPortAllowedByPolicy(10010, effective), true);

  const selected = pickAvailablePort(effective, new Set([10001, 10010]), { start: 10000, end: 10020 });
  assert.ok(selected === 10002 || selected === 10011 || selected === 10012);
});

test("combining policies preserves sparse ports across the full port domain", () => {
  const sparsePorts = Array.from({ length: 32768 }, (_, index) => index * 2 + 1);
  const sparse = portPolicyFrom({ portAllowlist: sparsePorts.join(",") });
  const fullRange = portPolicyFrom({ portRangeStart: 1, portRangeEnd: 65535 });
  const effective = combinePortPolicies(fullRange, sparse);

  assert.equal(effective.allowlist.length, sparsePorts.length);
  for (let port = 1; port <= 65535; port += 1) {
    assert.equal(isPortAllowedByPolicy(port, effective), port % 2 === 1, `unexpected policy result for ${port}`);
  }
});

test("combining policies keeps disjoint intersections compact", () => {
  const left = portPolicyFrom({
    portRanges: [
      { start: 1000, end: 2000 },
      { start: 10000, end: 20000 },
    ],
  });
  const right = portPolicyFrom({
    portRanges: [
      { start: 1500, end: 2500 },
      { start: 15000, end: 25000 },
    ],
  });

  const effective = combinePortPolicies(left, right);
  assert.deepEqual(effective, {
    rangeStart: 15000,
    rangeEnd: 20000,
    allowlist: [],
    ranges: [{ start: 1500, end: 2000 }],
  });
});

test("manually constructed unsorted policies retain lookup semantics", () => {
  const policy = {
    rangeStart: null,
    rangeEnd: null,
    allowlist: [6000, 1000],
    ranges: [
      { start: 9000, end: 9010 },
      { start: 2000, end: 2010 },
    ],
  };

  assert.equal(isPortAllowedByPolicy(1000, policy), true);
  assert.equal(isPortAllowedByPolicy(2005, policy), true);
  assert.equal(isPortAllowedByPolicy(5000, policy), false);
});

test("deny-all remains absorbing when policies are combined", () => {
  const denyAll = {
    rangeStart: 1000,
    rangeEnd: 2000,
    allowlist: [3000],
    denyAll: true,
  };
  const effective = combinePortPolicies(portPolicyFrom(null), denyAll);

  assert.equal(effective.denyAll, true);
  assert.equal(isPortAllowedByPolicy(1500, effective), false);
  assert.equal(isPortAllowedByPolicy(3000, effective), false);
});

test("interval intersection matches direct policy evaluation", () => {
  const policies: PortPolicy[] = [
    {
      rangeStart: -10,
      rangeEnd: 5000.5,
      allowlist: [65000, 12345],
      ranges: [{ start: 30000, end: 40000 }],
    },
    {
      rangeStart: 2500.25,
      rangeEnd: 35000.75,
      allowlist: [65000],
      ranges: [{ start: 12000, end: 13000 }, { start: 4500, end: 5500 }],
    },
    {
      rangeStart: null,
      rangeEnd: null,
      allowlist: [65000, 12345],
      ranges: [{ start: 1000, end: 32000 }],
    },
  ];
  const directAllows = (port: number, policy: PortPolicy) => !policy.denyAll && (
    (policy.rangeStart !== null && policy.rangeEnd !== null && port >= policy.rangeStart && port <= policy.rangeEnd)
    || (policy.ranges || []).some((range) => port >= range.start && port <= range.end)
    || policy.allowlist.includes(port)
  );
  const effective = combinePortPolicies(...policies);

  for (let port = 1; port <= 65535; port += 1) {
    assert.equal(
      isPortAllowedByPolicy(port, effective),
      policies.every((policy) => directAllows(port, policy)),
      `intersection differs at port ${port}`,
    );
  }
});
