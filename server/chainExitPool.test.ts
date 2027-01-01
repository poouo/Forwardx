import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";

test("chain exits are parallel, use independent ports, inherit strategy and never bypass the pool", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "forwardx-chain-exits-"));
  Object.assign(process.env, {
    DATABASE_TYPE: "sqlite",
    SQLITE_PATH: path.join(dir, "test.db"),
    DATABASE_CONFIG_PATH: path.join(dir, "settings.json"),
    FORWARDX_LOG_DIR: path.join(dir, "logs"),
    JWT_SECRET: "isolated-forwardx-test-chain-exits-cookie-secret-only",
  });
  const db = await import("./dbRuntime");
  const groups = await import("./repositories/forwardGroupRepository");
  const { createForwardGroupFromInput: create, updateForwardGroupFromInput: update } = await import(
    "./services/forwardGroupService"
  );
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    req.agentToken = "test-agent-" + req.headers["x-test-host"];
    next();
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const beat = async (hostId: number, supported = true) => {
    const res = await fetch("http://127.0.0.1:" + (server.address() as any).port + "/api/agent/heartbeat", {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-host": String(hostId) },
      body: JSON.stringify({
        agentVersion: "2.3.302",
        chainExitPoolSupported: supported,
        forceReconcile: true,
      }),
    });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    return body;
  };
  try {
    await db.connectDatabase({ type: "sqlite", sqlite: { path: process.env.SQLITE_PATH! } });
    await (await import("./dbSchema")).ensureDatabaseSchema();
    (await import("./agentHeartbeatRoute")).registerAgentHeartbeatRoute(app);
    await db.executeRaw("INSERT INTO users (id,username,password,role) VALUES(1,'admin','unused','admin')");
    for (const id of [1, 2, 3, 4, 5, 6, 7]) {
      const ip = "192.0.2." + id;
      await db.executeRaw(
        "INSERT INTO hosts (id,name,ip,ipv4,entryIp,agentToken,isOnline,lastHeartbeat,userId,portRangeStart,portRangeEnd) VALUES (?,?,?,?,?,?,1,?,1,?,?)",
        [
          id,
          "host-" + id,
          ip,
          ip,
          ip,
          "test-agent-" + id,
          Math.floor(Date.now() / 1000),
          30000 + (id === 6 ? 1 : id) * 100,
          30099 + (id === 6 ? 1 : id) * 100,
        ],
      );
    }
    const form = (mode: "chain" | "entry" | "exit", hosts: number[], extra = {}) => ({
      groupType: "host" as const,
      groupMode: mode,
      name: mode + "-test",
      forwardType: "gost" as const,
      members: hosts.map((hostId) => ({ memberType: "host" as const, hostId })),
      isEnabled: true,
      autoFailback: true,
      failoverSeconds: 60,
      recoverSeconds: 120,
      ddnsAutoResolveEnabled: false,
      ...extra,
    });
    const exitGroupId = await create(form("exit", [3, 4]), 1);
    const id = await create(form("chain", [1, 2], { exitGroupId }), 1);
    const template = async (group: number, port: number, protocol = "both") => {
      const ruleId = await db.insertAndGetId("forward_rules", {
        hostId: 1,
        name: "template",
        forwardType: "gost",
        protocol,
        forwardGroupId: group,
        isForwardGroupTemplate: true,
        sourcePort: port,
        targetIp: "203.0.113.77",
        targetPort: 443,
        userId: 1,
        isEnabled: true,
      });
      await groups.syncForwardGroupRules(group);
      return ruleId;
    };
    const tid = await template(id, 30101);
    const children = async (rule = tid) =>
      await db.queryRaw<any>(
        "SELECT * FROM forward_rules WHERE forwardGroupRuleId=? AND pendingDelete=0 ORDER BY hostId",
        [rule],
      );
    const running = () =>
      db.executeRaw("UPDATE forward_rules SET isRunning=1 WHERE pendingDelete=0 AND isEnabled=1");
    const rows = await children();
    assert.deepEqual(
      rows.map((r) => r.hostId),
      [1, 2, 3, 4],
    );
    assert.equal(rows[0].targetPort, rows[1].sourcePort);
    for (const row of rows.slice(2)) {
      assert.equal(row.targetIp, "203.0.113.77");
      assert.equal(row.targetPort, 443);
      assert.equal(Math.floor(row.sourcePort / 100), 300 + row.hostId);
    }
    const probes = await groups.getForwardGroupChainProbes(id);
    assert.deepEqual(
      probes.map((p) => [p.fromHostId, p.targetIp]),
      [
        [1, "192.0.2.2"],
        [2, "192.0.2.3"],
        [2, "192.0.2.4"],
      ],
    );
    await running();
    const pool = async (hostId = 2, ruleId = rows[1].id) =>
      (await beat(hostId)).guardRules.find((g: any) => g.ruleId === ruleId)?.chainExitPool;
    const templateRule = (await db.queryRaw<any>("SELECT * FROM forward_rules WHERE id=?", [tid]))[0];
    const paths = await groups.getForwardGroupChainProbes(id, { includeFinalTarget: true, templateRule });
    assert.deepEqual(
      paths.map((p) => p.exitHostId),
      [undefined, 3, 3, 4, 4],
    );
    const { aggregateChainPaths } = await import("./forwardChainManualProbe");
    const measure = (failed: number[]) =>
      aggregateChainPaths(
        id,
        paths.map((p, i) => ({
          ...p,
          success: !failed.includes(i),
          latencyMs: failed.includes(i) ? null : 5,
          message: null,
        })),
        "sum",
      );
    assert.equal(measure([1]).latencyMs, 15);
    assert.equal(measure([2, 3]).success, false);
    assert.equal(measure([0]).success, false);
    const initial = await pool();
    assert.equal(initial?.strategy, "round_robin");
    assert.deepEqual(
      initial.targets.map((t: any) => [t.hostId, t.targetPort]),
      rows.slice(2).map((r) => [r.hostId, r.sourcePort]),
    );
    await db.executeRaw("UPDATE forward_rules SET isRunning=0 WHERE id=?", [rows[2].id]);
    assert.deepEqual(
      (await pool()).targets.map((t: any) => t.hostId),
      [4],
    );
    await running();
    const oldAgent = await beat(2, false);
    assert.ok(!oldAgent.guardRules?.some((g: any) => g.ruleId === rows[1].id));
    assert.ok(!oldAgent.actions?.some((a: any) => a.ruleId === rows[1].id && a.op === "apply"));
    await beat(3);
    assert.equal((await children())[2].targetIp, "203.0.113.77");
    await running();
    await assert.rejects(update(exitGroupId, form("exit", [2, 3])), /重复/);
    assert.deepEqual(
      (await pool()).targets.map((t: any) => t.hostId),
      [3, 4],
    );
    await update(exitGroupId, form("exit", [3, 4], { exitStrategy: "none" }));
    await running();
    assert.deepEqual(
      (await pool()).targets.map((t: any) => t.hostId),
      [3],
    );
    await update(exitGroupId, form("exit", [3, 4], { exitStrategy: "ip_hash" }));
    await running();
    assert.equal((await pool()).strategy, "ip_hash");
    const restored = await children();
    await update(exitGroupId, form("exit", [4, 3], { exitStrategy: "fallback" }));
    await running();
    assert.deepEqual(
      (await children()).map((r) => r.sourcePort),
      restored.map((r) => r.sourcePort),
    );
    const reordered = await pool();
    assert.equal(reordered.strategy, "fallback");
    assert.deepEqual(
      reordered.targets.map((t: any) => t.hostId),
      [4, 3],
    );
    await db.executeRaw("UPDATE hosts SET isOnline=0 WHERE id=4");
    assert.deepEqual(
      (await pool()).targets.map((t: any) => t.hostId),
      [3],
    );
    await db.executeRaw("UPDATE hosts SET isOnline=0 WHERE id=3");
    assert.deepEqual((await pool()).targets, []);
    await db.executeRaw("UPDATE hosts SET isOnline=1 WHERE id IN (3,4)");
    await update(exitGroupId, form("exit", [3, 5], { exitStrategy: "random" }));
    await running();
    assert.deepEqual(
      (await children()).map((r) => r.hostId),
      [1, 2, 3, 5],
    );
    assert.equal((await pool()).strategy, "random");
    await assert.rejects(groups.deleteForwardGroup(exitGroupId), /引用/);
    await assert.rejects(create(form("chain", [3], { exitGroupId }), 1), /重复/);
    await assert.rejects(create(form("chain", [1], { exitGroupId }), 2), /无权/);
    const entryGroupId = await create(form("entry", [1, 6], { domain: "entry.example.test" }), 1);
    const direct = await create(form("chain", [], { entryGroupId, exitGroupId }), 1);
    const directId = await template(direct, 30109);
    await running();
    const directRows = await children(directId);
    assert.deepEqual(
      directRows.map((r) => r.hostId),
      [1, 3, 5, 6],
    );
    const { getForwardRuleTrafficContextsByIds } = await import("./repositories/forwardRuleRepository");
    const { shouldAccountForwardRuleTraffic } = await import("./agentReportRoutes");
    const accountingHosts = async (rules: any[]) =>
      (await getForwardRuleTrafficContextsByIds(rules.map((r) => r.id)))
        .filter((c) => shouldAccountForwardRuleTraffic(c.rule, c.group))
        .map((c) => Number(c.rule.hostId))
        .sort();
    assert.deepEqual(await accountingHosts(directRows), [3, 5]);
    assert.deepEqual(await accountingHosts(await children()), [1]);
    const { getForwardGroupTrafficSummaries } = await import("./repositories/metricsRepository");
    assert.equal((await getForwardGroupTrafficSummaries([exitGroupId])).get(exitGroupId)?.ruleCount, 2);
    for (const entry of [1, 6]) {
      const rule = directRows.find((r) => r.hostId === entry);
      assert.equal((await pool(entry, rule.id)).targets.length, 2);
    }
    const { buildLinkSpeedPlan } = await import("./linkSpeedPlan");
    const { releaseHostPortReservations } = await import("./portReservations");
    const pooled = await groups.getForwardGroupById(id);
    for (const protocol of ["tcp", "udp"] as const) {
      const plan = await buildLinkSpeedPlan(pooled, "chain", protocol, "chain-speed-test", 5);
      try {
        assert.deepEqual(
          plan.route.map((node) => node.hostId),
          [1, 2, 5],
        );
      } finally {
        releaseHostPortReservations(plan.reservations);
      }
    }
    await assert.rejects(buildLinkSpeedPlan(pooled, "chain", "tcp", "chain-speed-test", 7), /所选出口不可用/);
    const exit = await groups.getForwardGroupById(exitGroupId);
    await groups.reorderForwardGroupMembers(
      exitGroupId,
      exit!.members.map((m: any) => Number(m.id)).reverse(),
    );
    await running();
    const switched = await children(directId);
    assert.equal(switched.length, 4);
    assert.deepEqual(
      (await pool(1, switched[0].id)).targets.map((t: any) => t.hostId),
      [5, 3],
    );
    assert.deepEqual(
      switched.map((r) => r.id),
      directRows.map((r) => r.id),
    );
    await assert.rejects(
      update(entryGroupId, form("entry", [1, 3], { domain: "entry.example.test" })),
      /重复/,
    );
    await update(id, form("chain", [1, 2, 3, 5]));
    assert.equal((await groups.getForwardGroupById(id))?.exitGroupId, exitGroupId);
    await groups.setForwardGroupEnabled(exitGroupId, false);
    await assert.rejects(create(form("chain", [1], { exitGroupId }), 1), /启用/);
    assert.ok((await children()).every((r) => !r.isEnabled));
    await groups.setForwardGroupEnabled(exitGroupId, true);
    assert.ok((await children()).every((r) => r.isEnabled));
    await update(id, form("chain", [1, 2, 3], { exitGroupId: null }));
    assert.deepEqual(
      (await children()).map((r) => r.hostId),
      [1, 2, 3],
    );
    await running();
    assert.equal(await pool(), undefined);
    const kernel = await create(form("chain", [7], { exitGroupId, forwardType: "iptables" }), 1);
    for (const [protocol, port] of [
      ["udp", 30708],
      ["tcp", 30709],
    ] as const) {
      const templateId = await template(kernel, port, protocol);
      const dispatch = (await children(templateId)).find((row) => row.hostId === 7);
      assert.ok(dispatch);
      await running();
      const response = await beat(7);
      const guard = response.guardRules.find((g: any) => g.ruleId === dispatch.id);
      assert.equal(guard.protocol, protocol);
      assert.equal(guard.chainExitPool.targets.length, 2);
      assert.ok(
        !response.actions.some(
          (a: any) => a.ruleId === dispatch.id && a.op === "apply" && a.forwardType !== "guard",
        ),
      );
    }
  } finally {
    server.closeAllConnections();
    server.close();
    await db.closeDatabase();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
