import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { isValidTargetHost } from "../shared/ruleTarget";
import { nginxIssuesForRules, receiveNginxIssues } from "./nginxTargetIssues";

test("validate addresses without requiring public DNS", () => {
  for (const host of ["192.0.2.255", "2001:db8::1", "svc", "db-a.lan", "a_b.internal", "a.b.example"]) {
    assert.equal(isValidTargetHost(host), true, host);
  }
  for (const host of ["144.22.215.671", "010.1.2.3", "127.1", "1.2.3.4.5", "2001::db8::1", "[::1]:80", "https://svc", "a..lan", "a.-bad", "a".repeat(64) + ".lan"]) {
    assert.equal(isValidTargetHost(host), false, host);
  }
});

test("exit diagnostics expire, respect assignments and clear per host", () => {
  const rule = { id: 510, targetIp: "svc.lan", targetPort: 443, tunnelId: 6 };
  const issue = { ruleId: 510, target: "svc.lan", port: 443, reason: "dns" };
  const get = (now = 10) => nginxIssuesForRules([rule], now).get(rule.id);
  receiveNginxIssues(7, [issue], 0)?.(() => undefined);
  receiveNginxIssues(8, [{ ...issue, port: 80 }], 0)?.(() => rule);
  assert.equal(get(), undefined);
  receiveNginxIssues(11, [issue], 0)?.(() => rule);
  receiveNginxIssues(12, [{ ...issue, reason: "cached" }], 0)?.(() => rule);
  assert.equal(get(), "dns");
  assert.equal(nginxIssuesForRules([{ ...rule, targetIp: "other.lan" }], 10).size, 0);
  receiveNginxIssues(11, [], 10);
  assert.equal(get(), "cached");
  assert.equal(get(16 * 60_000), undefined);
});

test("rule CRUD and Nginx tunnel exit heartbeat isolate bad legacy peers and watch the destination", () => {
  const script = `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import os from "node:os";
    import path from "node:path";
    import express from "express";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fx-nginx-test-"));
    Object.assign(process.env, {
      DATABASE_TYPE: "sqlite", SQLITE_PATH: path.join(dir, "db.sqlite"),
      DATABASE_CONFIG_PATH: path.join(dir, "database.json"), FORWARDX_LOG_DIR: path.join(dir, "logs"),
    });
    const rt = await import("./server/dbRuntime.ts");
    let srv;
    try {
      await rt.connectDatabase({ type: "sqlite", sqlite: { path: process.env.SQLITE_PATH } });
      await (await import("./server/dbSchema.ts")).ensureDatabaseSchema();
      const { rulesRouter } = await import("./server/routers/rules.ts");
      const { setSetting } = await import("./server/repositories/settingsRepository.ts");
      await setSetting("forwardProtocols", JSON.stringify({ nginx: true, nginx_stream: true, gost: true }));
      const insert = async (table, row) => rt.executeRaw('INSERT INTO "' + table + '" (' +
        Object.keys(row).map(k => '"' + k + '"').join(",") + ") VALUES (" + Object.keys(row).map(() => "?").join(",") + ")", Object.values(row));
      await insert("users", { id: 1, username: "isolated", password: "unused", role: "admin", accountEnabled: 1, canAddRules: 1 });
      for (const id of [1, 11]) await insert("hosts", {
        id, name: "isolated-" + id, ip: "192.0.2." + id, userId: 1, isOnline: 1,
        lastHeartbeat: Math.floor(Date.now()/1000), agentToken: "test-" + id,
      });
      await insert("agent_tokens", { id: 1, token: "test-11", hostId: 11, userId: 1 });
      await insert("tunnels", { id: 6, name: "isolated", mode: "nginx_stream", entryHostId: 1, exitHostId: 11, listenPort: 31370, userId: 1, isEnabled: 1 });
      const caller = rulesRouter.createCaller({ user: { id: 1, role: "admin", accountEnabled: true }, req: { headers: {} }, res: {} });
      const input = { name: "legacy", hostId: 1, sourcePort: 48469, targetIp: "144.22.215.671", targetPort: 10086, tunnelId: 6, forwardType: "gost", protocol: "both" };
      await assert.rejects(caller.create(input));
      await setSetting("blockedForwardTargets", "192.0.2.9:10086");
      await assert.rejects(caller.create({ ...input, targetIp: "192.0.2.9" }), /管理员限制/);
      const legacy = await caller.create({ ...input, targetIp: "192.0.2.8" });
      await assert.rejects(caller.update({ id: legacy.id, targetIp: "192.0.2.9" }), /管理员限制/);
      await setSetting("blockedForwardTargets", "192.0.2.8:10086");
      assert.match((await caller.getById({ id: legacy.id })).protocolBlockReason, /管理员限制/);
      await setSetting("blockedForwardTargets", null);
      assert.ok(!(await caller.getById({ id: legacy.id })).protocolBlockReason);
      await assert.rejects(caller.update({ id: legacy.id, targetIp: input.targetIp }));
      await rt.executeRaw("UPDATE forward_rules SET targetIp=? WHERE id=?", [input.targetIp, legacy.id]);
      const domain = await caller.create({ ...input, name: "domain", sourcePort: 50493, targetIp: "test.invalid", targetPort: 50580 });
      await caller.create({ ...input, name: "good", sourcePort: 50494, targetIp: "192.0.2.9", targetPort: 443 });
      const app = express();
      app.use(express.json());
      app.use((req, res, next) => { req.agentToken = "test-11"; next(); });
      (await import("./server/agentHeartbeatRoute.ts")).registerAgentHeartbeatRoute(app);
      srv = app.listen(0, "127.0.0.1");
      await new Promise(resolve => srv.once("listening", resolve));
      const heartbeat = (nginxTargetIssues, nextIp) => fetch("http://127.0.0.1:" + srv.address().port + "/api/agent/heartbeat", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agentVersion: "2.2.221", forceReconcile: true, localState: { rules: [], tunnels: [], services: [] },
          nginxTargetIssues,
          dnsChanged: [{ host: "test.invalid", scope: "nginx-upstream", new: nextIp ? [nextIp] : [] }],
        }),
      });
      const resp = await heartbeat([{ ruleId: domain.id, target: "test.invalid", port: 50580, reason: "dns" }]);
      const data = await resp.json();
      assert.equal(resp.status, 200);
      assert.deepEqual(data.dnsWatch, [{ host: "test.invalid", scope: "nginx-upstream" }]);
      const action = data.desiredState.actions.find(a => a.forwardType === "nginx-runtime-sync");
      assert.ok(action.commands.some(c => c.includes("[dns] nginx refresh")));
      const cfg = Buffer.from(action.managedConfigs.find(x => x.path.endsWith("/nginx.conf")).contentBase64, "base64").toString();
      assert.ok(!cfg.includes(input.targetIp) && cfg.includes("server 127.0.0.1:1 down;"));
      assert.ok(cfg.includes("server test.invalid:50580 ") && cfg.includes("server 192.0.2.9:443 "));
      const list = await caller.list();
      assert.equal(list.find(r => r.id === legacy.id).nginxTargetIssue, "invalid");
      assert.equal(list.find(r => r.id === domain.id).nginxTargetIssue, "dns");

      // The stored hostname and all ports are unchanged. Each DNS event
      // must still get through both the runtime and desired-state caches.
      let previous = data.desiredState.configHash;
      for (const nextIp of ["192.0.2.12", "192.0.2.13"]) {
        const update = await (await heartbeat([], nextIp)).json();
        const sync = update.desiredState.actions.find(a => a.forwardType === "nginx-runtime-sync");
        assert.ok(sync.commands.some(c => c.includes("[dns] nginx refresh")));
        assert.notEqual(update.desiredState.configHash, previous);
        previous = update.desiredState.configHash;
      }
      assert.equal((await caller.list()).find(r => r.id === domain.id).nginxTargetIssue, undefined);
    } finally {
      srv?.closeAllConnections();
      srv?.close();
      await rt.closeDatabase();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    process.exit(0);
  `;
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: process.cwd(), encoding: "utf8", timeout: 60_000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});
