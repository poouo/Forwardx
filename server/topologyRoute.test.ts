import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const admin = { id: 1, role: "admin" };
const owner = { id: 2, role: "user" };
const stranger = { id: 3, role: "user" };

test("the topology router uses the same resource permissions as the normal panel views", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "forwardx-topology-"));
  const sqlite = path.join(directory, "topology.db");
  process.env.DATABASE_TYPE = "sqlite";
  process.env.SQLITE_PATH = sqlite;
  process.env.DATABASE_CONFIG_PATH = path.join(directory, "database.json");
  process.env.FORWARDX_LOG_DIR = path.join(directory, "logs");
  const runtime = await import("./dbRuntime");
  try {
    await runtime.connectDatabase({ type: "sqlite", sqlite: { path: sqlite } });
    await (await import("./dbSchema")).ensureDatabaseSchema();
    for (const [id, role] of [[1, "admin"], [2, "user"], [3, "user"]] as const) {
      await runtime.insertAndGetId("users", { id, username: role + id, role, password: "unused" });
    }
    await runtime.insertAndGetId("hosts", { id: 11, userId: 2, name: "Visible entry", ip: "192.0.2.11" });
    await runtime.insertAndGetId("hosts", { id: 12, userId: 1, name: "Private exit", ip: "192.0.2.12" });
    await runtime.insertAndGetId("tunnels", { id: 7, userId: 1, name: "Shared tunnel", entryHostId: 11, exitHostId: 12, mode: "tls", listenPort: 17000, secret: "fixture-hidden-value" });
    await runtime.insertAndGetId("user_tunnel_permissions", { userId: 2, tunnelId: 7 });
    await runtime.insertAndGetId("forward_rules", { id: 8, userId: 2, name: "Owned rule", hostId: 11, tunnelId: 7, sourcePort: 18000, targetIp: "192.0.2.8", targetPort: 80 });
    const { appRouter } = await import("./routers");
    const caller = (user: { id: number; role: string }) => appRouter.createCaller({
      user: { ...user, accountEnabled: true, username: "test" }, req: { headers: {} }, res: {},
    } as any);
    const ruleView = await caller(owner).rules.topology({ ruleId: 8 });
    assert.equal(ruleView?.rule.id, 8);
    assert.ok(ruleView.tunnel && !("hidden" in ruleView.tunnel));
    assert.equal(ruleView.tunnel.name, "Shared tunnel");
    const regularTunnelView = await caller(owner).tunnels.getById({ id: 7 });
    assert.ok(regularTunnelView);
    assert.equal(ruleView.tunnel.exitHost?.id, regularTunnelView.exitHost?.id);
    assert.equal(await caller(stranger).rules.topology({ ruleId: 8 }), null);
    assert.equal(JSON.stringify(ruleView).includes("fixture-hidden-value"), false);
    const adminView = await caller(admin).rules.topology({ ruleId: 8 });
    assert.ok(adminView?.tunnel && !("hidden" in adminView.tunnel));
    assert.equal(adminView.tunnel.name, "Shared tunnel");
  } finally {
    await runtime.closeDatabase();
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    await rm(directory, { recursive: true, force: true });
  }
});
