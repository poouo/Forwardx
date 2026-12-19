import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { inheritedProxyVersion, proxyOverrideDisabledReason } from "../shared/proxyProtocol";
import { resolveRuleProxyProtocolOptions } from "./gostProxyProtocol";

test("inheritance distinguishes tunnel metadata from a forwarded header", () => {
  const entry = { proxyProtocolSend: true, proxyProtocolVersion: 2 };
  assert.equal(inheritedProxyVersion({ ...entry, mode: "tls" }, "tcp"), 2);
  assert.equal(inheritedProxyVersion({ ...entry, mode: "tls", proxyProtocolExitReceive: true }, "tcp"), 0);
  assert.equal(inheritedProxyVersion({ ...entry, mode: "forwardx" }, "tcp"), 0);
  assert.equal(inheritedProxyVersion({ ...entry, mode: "forwardx", proxyProtocolExitSend: true }, "both"), 2);
  assert.equal(inheritedProxyVersion(entry, "udp"), null);
});

test("tunnel overrides preserve upstream trust and carry the source through the bridge", () => {
  for (const mode of ["forwardx", "tls", "tcp", "wss", "mtls", "mtcp", "mwss"]) {
    for (const receive of [false, true]) {
      const tunnel = { mode, proxyProtocolReceive: receive, allowProxyProtocolOverride: true };
      const rule = { protocol: "both", proxyProtocolReceive: !receive, proxyProtocolOverride: 2 };
      for (const version of [1, 2]) {
        assert.deepEqual(resolveRuleProxyProtocolOptions({ ...rule, proxyProtocolOverride: version }, tunnel), {
          proxyProtocolReceive: receive, proxyProtocolSend: true,
          proxyProtocolExitReceive: true, proxyProtocolExitSend: true, proxyProtocolVersion: version,
        });
      }
      const defaults = { ...tunnel, proxyProtocolSend: true, proxyProtocolExitSend: true };
      const off = resolveRuleProxyProtocolOptions({ ...rule, proxyProtocolOverride: 0 }, defaults);
      assert.equal(off.proxyProtocolReceive, receive);
      assert.equal(off.proxyProtocolSend || off.proxyProtocolExitReceive || off.proxyProtocolExitSend, false);
      assert.equal(resolveRuleProxyProtocolOptions(rule, { ...tunnel, allowProxyProtocolOverride: false }).proxyProtocolExitSend, false);
      assert.equal(resolveRuleProxyProtocolOptions({ ...rule, protocol: "udp" }, defaults).proxyProtocolSend, false);
    }
  }
  for (const resource of [{ mode: "nginx" }, { forwardType: "iptables" }, { groupMode: "chain", forwardType: "realm" }]) {
    assert.ok(proxyOverrideDisabledReason({ ...resource, allowProxyProtocolOverride: true }, "tcp"));
  }
});

test("member overrides survive edits, affect only their own children and are cleared on revocation", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "forwardx-rule-proxy-"));
  const sqlitePath = path.join(directory, "test.db");
  process.env.DATABASE_TYPE = "sqlite";
  process.env.SQLITE_PATH = sqlitePath;
  process.env.DATABASE_CONFIG_PATH = path.join(directory, "database.json");
  process.env.FORWARDX_LOG_DIR = path.join(directory, "logs");
  const runtime = await import("./dbRuntime");
  try {
    await runtime.connectDatabase({ type: "sqlite", sqlite: { path: sqlitePath } });
    await (await import("./dbSchema")).ensureDatabaseSchema();
    const db = await import("./db");
    const { rulesRouter } = await import("./routers/rules");
    const insert = runtime.insertAndGetId;
    const user = { id: 2, username: "member", role: "user", canAddRules: true, manualCanAddRules: true, accountEnabled: true };
    await insert("users", { id: 1, username: "admin", role: "admin", password: "unused" });
    await insert("users", { ...user, password: "unused" });
    const ctx = { user, req: { headers: {} }, res: {} } as any;
    const rules = rulesRouter.createCaller(ctx);
    for (const id of [1, 2]) {
      await insert("hosts", { id, userId: 1, name: "host-" + id, ip: "192.0.2." + id, isOnline: true,
        lastHeartbeat: Math.floor(Date.now() / 1000), agentToken: "proxy-test-" + id, portRangeStart: 10000, portRangeEnd: 30000 });
    }
    await insert("forward_groups", { id: 10, userId: 1, name: "port", groupMode: "port", groupType: "host",
      forwardType: "realm", targetIp: "0.0.0.0", proxyProtocolReceive: true, proxyProtocolSend: true });
    await insert("forward_group_members", { groupId: 10, memberType: "host", hostId: 1, priority: 1 });
    await insert("user_forward_group_permissions", { userId: 2, forwardGroupId: 10 });
    await insert("user_host_permissions", { userId: 2, hostId: 1 });
    await insert("tunnels", { id: 20, name: "tunnel", userId: 1, mode: "tls", entryHostId: 1, exitHostId: 2,
      listenPort: 20000, allowProxyProtocolOverride: true });
    await insert("user_tunnel_permissions", { userId: 2, tunnelId: 20 });
    const input = { name: "test", sourcePort: 12500, targetIp: "203.0.113.20", targetPort: 80, protocol: "tcp" as const };
    const group = { ...input, forwardGroupId: 10, forwardType: "realm" as const };
    await assert.rejects(rules.create({ ...group, proxyProtocolOverride: 0 }), /管理员未允许/);
    await assert.rejects(rules.create({ ...group, proxyProtocolReceive: true }), /仅管理员/);
    const inherited = await rules.create(group);
    await db.updateForwardGroup(10, { allowProxyProtocolOverride: true });
    const options = await (await import("./routers/forwardGroups")).forwardGroupsRouter.createCaller(ctx).options();
    assert.equal(options.find((row: any) => row.id === 10)?.allowProxyProtocolOverride, true);
    const { id } = await rules.create({ ...group, sourcePort: 12501, proxyProtocolOverride: 2 });
    const child = async (templateId: number) => {
      const active = (await db.getForwardGroupChildRulesForTemplate(templateId)).filter((rule: { pendingDelete: boolean }) => !rule.pendingDelete);
      assert.ok(active.length > 0);
      return active[0];
    };
    assert.equal((await child(id)).proxyProtocolVersion, 2);
    assert.equal((await child(inherited.id)).proxyProtocolVersion, 1);
    // Inspect the actual per-port Realm configuration emitted on heartbeat.
    const express = (await import("express")).default;
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { (req as any).agentToken = "proxy-test-1"; next(); });
    (await import("./agentHeartbeatRoute")).registerAgentHeartbeatRoute(app);
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.once("listening", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch("http://127.0.0.1:" + address.port + "/api/agent/heartbeat", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ agentVersion: "2.2.214", forceReconcile: true, localState: { rules: [], tunnels: [], services: [] } }),
      });
      assert.equal(response.status, 200);
      const { desiredState } = await response.json();
      for (const [port, version] of [[12500, 1], [12501, 2]]) {
        const action = desiredState.actions.find((a: any) => a.sourcePort === port && a.op === "apply");
        const encoded = action?.preCommands.join("\n").match(/'([A-Za-z0-9+/=]+)' \| base64 -d/);
        assert.ok(encoded, "missing Realm config for port " + port);
        const config = Buffer.from(encoded[1], "base64").toString();
        assert.match(config, /send_proxy = true/);
        assert.match(config, /accept_proxy = true/);
        assert.ok(config.includes("send_proxy_version = " + version));
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    await rules.update({ id, name: "renamed" });
    assert.equal((await db.getForwardRuleById(id))?.proxyProtocolOverride, 2);
    await rules.update({ id, proxyProtocolOverride: 0 });
    assert.equal((await child(id)).proxyProtocolSend, false);
    assert.equal((await child(id)).proxyProtocolReceive, true);
    assert.equal((await child(inherited.id)).proxyProtocolSend, true);
    await assert.rejects(rules.update({ id, protocol: "udp", proxyProtocolOverride: 1 }), /UDP/);
    await rules.update({ id, proxyProtocolOverride: null });
    assert.equal((await child(id)).proxyProtocolSend, true);
    await rules.update({ id, proxyProtocolOverride: 0 });
    await db.updateForwardGroup(10, { allowProxyProtocolOverride: false });
    assert.equal((await db.getForwardRuleById(id))?.proxyProtocolOverride, null);
    assert.equal((await child(id)).proxyProtocolSend, true);

    const tunnelRule = await rules.create({ ...input, hostId: 1, sourcePort: 12502, tunnelId: 20, forwardType: "gost", proxyProtocolOverride: 2 });
    const readTunnelRule = () => db.getForwardRuleById(tunnelRule.id);
    assert.equal((await readTunnelRule())?.proxyProtocolExitSend, true);
    await rules.update({ id: tunnelRule.id, proxyProtocolOverride: 1 });
    assert.equal((await readTunnelRule())?.proxyProtocolVersion, 1);
    await db.updateTunnel(20, { allowProxyProtocolOverride: false });
    await db.updateForwardRuleRuntimeOptionsByTunnel(20, { allowProxyProtocolOverride: false });
    assert.equal((await readTunnelRule())?.proxyProtocolOverride, null);
    assert.equal((await readTunnelRule())?.proxyProtocolExitSend, false);
    await assert.rejects(rules.update({ id: tunnelRule.id, proxyProtocolOverride: 1 }), /管理员未允许/);

    const { forwardGroupsRouter } = await import("./routers/forwardGroups");
    const admin = forwardGroupsRouter.createCaller({ ...ctx, user: { id: 1, role: "admin" } });
    const { id: groupId } = await admin.create({
      name: "gost failover", groupType: "host", groupMode: "failover", forwardType: "gost",
      allowProxyProtocolOverride: true,
      members: [1, 2].map(hostId => ({ memberType: "host" as const, hostId, priority: hostId })),
    });
    await insert("user_forward_group_permissions", { userId: 2, forwardGroupId: groupId });
    await insert("user_host_permissions", { userId: 2, hostId: 2 });
    const failover = await rules.create({ ...input, sourcePort: 12503, forwardGroupId: groupId, forwardType: "gost", proxyProtocolOverride: 2 });
    const members = await db.getForwardGroupChildRulesForTemplate(failover.id);
    assert.equal(members.length, 2);
    for (const member of members) {
      assert.equal(member.proxyProtocolSend, true);
      assert.equal(member.proxyProtocolVersion, 2);
      assert.equal(member.proxyProtocolReceive, false);
    }
    await rules.update({ id: failover.id, forwardGroupId: 10, sourcePort: 12504, forwardType: "realm" });
    assert.equal((await db.getForwardRuleById(failover.id))?.proxyProtocolOverride, null);
    assert.equal((await child(failover.id)).proxyProtocolVersion, 1);
    await rules.update({ id: failover.id, forwardGroupId: groupId, sourcePort: 12505, forwardType: "gost", proxyProtocolOverride: 2 });
    await admin.updateFields({ id: groupId, allowProxyProtocolOverride: false });
    assert.equal((await db.getForwardRuleById(failover.id))?.proxyProtocolOverride, null);
    assert.equal((await child(failover.id)).proxyProtocolSend, false);
    await db.updateTunnel(20, { allowProxyProtocolOverride: true });
    await rules.update({ id: failover.id, forwardGroupId: null, tunnelId: 20, hostId: 1, forwardType: "gost", sourcePort: 12506, proxyProtocolOverride: 2 });
    const moved = await db.getForwardRuleById(failover.id);
    assert.equal(moved?.proxyProtocolOverride, 2);
    assert.equal(moved?.proxyProtocolExitSend, true);
    await rules.update({ id: failover.id, forwardGroupId: 10, tunnelId: null, forwardType: "realm", sourcePort: 12507 });
    assert.equal((await db.getForwardRuleById(failover.id))?.proxyProtocolOverride, null);
    assert.equal((await child(failover.id)).proxyProtocolVersion, 1);
  } finally {
    await runtime.closeDatabase();
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    await rm(directory, { recursive: true, force: true });
  }
});
