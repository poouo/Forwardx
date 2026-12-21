import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { portForwardTemplateHostRepairs } from "./portForwardRuleHosts";

test("repairs stale port-forward template hosts using the current highest-priority member", () => {
  const repairs = portForwardTemplateHostRepairs([
    { ruleId: 10, storedHostId: 1, groupId: 5, memberId: 22, memberHostId: 3, memberPriority: 1 },
    { ruleId: 10, storedHostId: 1, groupId: 5, memberId: 21, memberHostId: 2, memberPriority: 0 },
    { ruleId: 11, storedHostId: 4, groupId: 6, memberId: 23, memberHostId: 4, memberPriority: 0 },
  ]);

  assert.deepEqual(repairs, [
    { ruleId: 10, groupId: 5, fromHostId: 1, toHostId: 2 },
  ]);
});

test("ignores invalid and duplicate member rows", () => {
  assert.deepEqual(portForwardTemplateHostRepairs([
    { ruleId: 0, storedHostId: 1, groupId: 5, memberId: 1, memberHostId: 2, memberPriority: 0 },
    { ruleId: 12, storedHostId: 1, groupId: 5, memberId: 1, memberHostId: 0, memberPriority: 0 },
  ]), []);
});

test("repairs persisted port-forward hosts before host deletion checks", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "forwardx-port-host-"));
  const databasePath = path.join(directory, "repair.db");
  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";

    const moduleUrl = (file) => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(moduleUrl("server/dbRuntime.ts"));
    const repairModule = await import(moduleUrl("server/portForwardRuleHosts.ts"));
    const hostRepository = await import(moduleUrl("server/repositories/hostRepository.ts"));

    await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.FORWARDX_TEST_DB } });
    await runtime.executeRaw('CREATE TABLE "users" ("id" INTEGER PRIMARY KEY, "username" TEXT NOT NULL, "name" TEXT)');
    await runtime.executeRaw('CREATE TABLE "forward_groups" ("id" INTEGER PRIMARY KEY, "groupMode" TEXT NOT NULL)');
    await runtime.executeRaw('CREATE TABLE "forward_group_members" ("id" INTEGER PRIMARY KEY, "groupId" INTEGER NOT NULL, "memberType" TEXT NOT NULL, "hostId" INTEGER, "priority" INTEGER NOT NULL, "ruleId" INTEGER)');
    await runtime.executeRaw('CREATE TABLE "forward_rules" ("id" INTEGER PRIMARY KEY, "hostId" INTEGER NOT NULL, "userId" INTEGER NOT NULL, "forwardGroupId" INTEGER, "forwardGroupRuleId" INTEGER, "forwardGroupMemberId" INTEGER, "isForwardGroupTemplate" INTEGER NOT NULL, "isEnabled" INTEGER NOT NULL, "pendingDelete" INTEGER NOT NULL, "isRunning" INTEGER NOT NULL, "updatedAt" INTEGER NOT NULL)');
    await runtime.executeRaw('CREATE TABLE "forward_rule_tunnel_exits" ("id" INTEGER PRIMARY KEY, "ruleId" INTEGER NOT NULL)');
    await runtime.executeRaw('INSERT INTO "users" ("id", "username", "name") VALUES (9, \'owner\', \'Owner\')');
    await runtime.executeRaw('INSERT INTO "forward_groups" ("id", "groupMode") VALUES (5, \'port\')');
    await runtime.executeRaw('INSERT INTO "forward_group_members" ("id", "groupId", "memberType", "hostId", "priority", "ruleId") VALUES (20, 5, \'host\', 2, 0, NULL)');
    await runtime.executeRaw('INSERT INTO "forward_rules" ("id", "hostId", "userId", "forwardGroupId", "forwardGroupRuleId", "forwardGroupMemberId", "isForwardGroupTemplate", "isEnabled", "pendingDelete", "isRunning", "updatedAt") VALUES (10, 1, 9, 5, NULL, NULL, 1, 1, 0, 1, 1)');
    await runtime.executeRaw('INSERT INTO "forward_groups" ("id", "groupMode") VALUES (6, \'port\')');
    await runtime.executeRaw('INSERT INTO "forward_group_members" ("id", "groupId", "memberType", "hostId", "priority", "ruleId") VALUES (21, 6, \'host\', 4, 0, NULL)');
    await runtime.executeRaw('INSERT INTO "forward_rules" ("id", "hostId", "userId", "forwardGroupId", "forwardGroupRuleId", "forwardGroupMemberId", "isForwardGroupTemplate", "isEnabled", "pendingDelete", "isRunning", "updatedAt") VALUES (11, 3, 9, 6, NULL, NULL, 1, 1, 0, 1, 1)');

    const repairs = await repairModule.repairPortForwardRuleHostReferencesForHost(1);
    assert.deepEqual(repairs, [{ ruleId: 10, groupId: 5, fromHostId: 1, toHostId: 2 }]);
    const rows = await runtime.queryRaw('SELECT "hostId", "isRunning" FROM "forward_rules" WHERE "id" = 10');
    assert.deepEqual(rows, [{ hostId: 2, isRunning: 0 }]);
    assert.deepEqual(await runtime.queryRaw('SELECT "hostId" FROM "forward_rules" WHERE "id" = 11'), [{ hostId: 3 }],
      "repairing one host must not scan and rewrite unrelated templates");

    const oldHostBlockers = await hostRepository.getHostRuleDeleteBlockers(1);
    assert.deepEqual(oldHostBlockers, { ruleCount: 0, ruleOwners: [], managedRuleCount: 0, managedRuleOwners: [], pendingCleanupCount: 0 });
    const currentHostBlockers = await hostRepository.getHostRuleDeleteBlockers(2);
    assert.deepEqual(currentHostBlockers, {
      ruleCount: 0,
      ruleOwners: [],
      managedRuleCount: 1,
      managedRuleOwners: [{ userId: 9, username: "owner", name: "Owner", ruleCount: 1 }],
      pendingCleanupCount: 0,
    });

    await runtime.executeRaw('DELETE FROM "forward_groups" WHERE "id" = 5');
    const orphanBlockers = await hostRepository.getHostRuleDeleteBlockers(2);
    assert.deepEqual(orphanBlockers, { ruleCount: 0, ruleOwners: [], managedRuleCount: 0, managedRuleOwners: [], pendingCleanupCount: 0 });
    const orphanRows = await runtime.queryRaw('SELECT "pendingDelete", "isRunning" FROM "forward_rules" WHERE "id" = 10');
    assert.deepEqual(orphanRows, [{ pendingDelete: 1, isRunning: 0 }]);

    await runtime.executeRaw('DELETE FROM "forward_rules" WHERE "hostId" = 1');
    const retained = await runtime.queryRaw('SELECT "id", "hostId" FROM "forward_rules" WHERE "id" = 10');
    assert.deepEqual(retained, [{ id: 10, hostId: 2 }]);
    await runtime.closeDatabase();
  `;

  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        DATABASE_TYPE: "sqlite",
        FORWARDX_TEST_DB: databasePath,
      },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("pending rule cleanup never remains an active host delete blocker", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "forwardx-rule-cleanup-"));
  const databasePath = path.join(directory, "cleanup.db");
  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";

    const moduleUrl = (file) => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(moduleUrl("server/dbRuntime.ts"));
    const hostRepository = await import(moduleUrl("server/repositories/hostRepository.ts"));
    const ruleRepository = await import(moduleUrl("server/repositories/forwardRuleRepository.ts"));

    await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.FORWARDX_TEST_DB } });
    await runtime.executeRaw('CREATE TABLE "users" ("id" INTEGER PRIMARY KEY, "username" TEXT NOT NULL, "name" TEXT)');
    await runtime.executeRaw('CREATE TABLE "forward_groups" ("id" INTEGER PRIMARY KEY, "groupMode" TEXT NOT NULL)');
    await runtime.executeRaw('CREATE TABLE "forward_group_members" ("id" INTEGER PRIMARY KEY, "groupId" INTEGER NOT NULL, "memberType" TEXT NOT NULL, "hostId" INTEGER, "priority" INTEGER NOT NULL, "ruleId" INTEGER, "updatedAt" INTEGER)');
    await runtime.executeRaw('CREATE TABLE "forward_rules" ("id" INTEGER PRIMARY KEY, "hostId" INTEGER NOT NULL, "userId" INTEGER NOT NULL, "forwardGroupId" INTEGER, "forwardGroupRuleId" INTEGER, "forwardGroupMemberId" INTEGER, "isForwardGroupTemplate" INTEGER NOT NULL, "isEnabled" INTEGER NOT NULL, "pendingDelete" INTEGER NOT NULL, "isRunning" INTEGER NOT NULL, "updatedAt" INTEGER NOT NULL)');
    await runtime.executeRaw('CREATE TABLE "forward_rule_tunnel_exits" ("id" INTEGER PRIMARY KEY, "ruleId" INTEGER NOT NULL)');
    // Exercise the real upgrade path from the minimal legacy schema above,
    // including the personal-group tables used during final deletion.
    await (await import(moduleUrl("server/dbSchema.ts"))).ensureDatabaseSchema();
    await runtime.insertAndGetId("users", { id: 99, username: "customer-a", name: "Customer A", password: "unused", role: "user" });
    await runtime.insertAndGetId("forward_rules", {
      id: 10, name: "Cleanup rule", hostId: 2, userId: 99, sourcePort: 10000,
      targetIp: "192.0.2.1", targetPort: 443, isEnabled: true, isRunning: true,
      isForwardGroupTemplate: false, pendingDelete: false, updatedAt: new Date(1000),
    });
    await runtime.insertAndGetId("rule_groups", { id: 123, userId: 99, name: "Cleanup group" });
    await runtime.insertAndGetId("rule_group_members", { userId: 99, ruleId: 10, groupId: 123 });

    assert.deepEqual(await hostRepository.getHostRuleDeleteBlockers(2), {
      ruleCount: 1,
      ruleOwners: [{ userId: 99, username: "customer-a", name: "Customer A", ruleCount: 1 }],
      managedRuleCount: 0,
      managedRuleOwners: [],
      pendingCleanupCount: 0,
    });

    await ruleRepository.markForwardRulePendingDelete(10);
    assert.deepEqual(await hostRepository.getHostRuleDeleteBlockers(2), {
      ruleCount: 0,
      ruleOwners: [],
      managedRuleCount: 0,
      managedRuleOwners: [],
      pendingCleanupCount: 1,
    });

    assert.equal(await hostRepository.releaseHostPendingRuleCleanup(2), 1);
    assert.deepEqual(await hostRepository.getHostRuleDeleteBlockers(2), {
      ruleCount: 0,
      ruleOwners: [],
      managedRuleCount: 0,
      managedRuleOwners: [],
      pendingCleanupCount: 0,
    });
    assert.deepEqual(await runtime.queryRaw('SELECT "pendingDelete", "isRunning" FROM "forward_rules" WHERE "id" = 10'), [
      { pendingDelete: 1, isRunning: 0 },
    ]);

    assert.equal(await ruleRepository.purgeSettledPendingForwardRuleDeletes(), 1);
    assert.deepEqual(await runtime.queryRaw('SELECT "id" FROM "forward_rules" WHERE "id" = 10'), []);
    assert.deepEqual(await runtime.queryRaw('SELECT "id" FROM "rule_group_members" WHERE "ruleId" = 10'), []);
    assert.equal((await runtime.queryRaw('SELECT "id" FROM "rule_groups" WHERE "id" = 123')).length, 1);
    await runtime.closeDatabase();
  `;

  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        DATABASE_TYPE: "sqlite",
        FORWARDX_TEST_DB: databasePath,
      },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
