import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("account deletion removes the owner's visible data and retains stop actions for the Agent", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "forwardx-account-delete-"));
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
    const { usersRouter } = await import("./routers/users");
    const insert = runtime.insertAndGetId;
    await insert("users", { id: 1, username: "admin", password: "unused", role: "admin" });
    await insert("users", { id: 2, username: "deleted", password: "unused", balanceCents: 100 });
    await insert("users", { id: 3, username: "kept", password: "unused" });
    await insert("hosts", { id: 1, userId: 1, name: "shared", ip: "192.0.2.1" });
    const rule = { hostId: 1, name: "direct", targetIp: "192.0.2.10", targetPort: 80, isEnabled: true, isRunning: true };
    const removedRule = await insert("forward_rules", { ...rule, userId: 2, sourcePort: 12000 });
    const keptRule = await insert("forward_rules", { ...rule, userId: 3, sourcePort: 12001 });
    await insert("traffic_stats", { ruleId: removedRule, hostId: 1, bytesIn: 100 });
    await insert("traffic_stats", { ruleId: keptRule, hostId: 1, bytesIn: 100 });
    const dayStart = 1764547200;
    for (const [userId, ruleId] of [[2, removedRule], [3, keptRule]]) {
      const observation = { userId, ruleId, logicalRuleId: ruleId, hostId: 1, dayStart, bytesIn: 100 };
      await insert("operations_traffic_daily", { ...observation, resourceKey: "host:1", ruleName: "direct", hostName: "shared", resourceName: "shared" });
      await insert("operations_source_daily", { ...observation, ip: "192.0.2.2", lastSeen: dayStart });
    }
    await insert("subscription_plans", { id: 1, name: "plan", stockLimit: 1, stockUsed: 1 });
    const subscriptionId = await insert("user_subscriptions", { userId: 2, planId: 1 });
    const ticketId = await insert("support_tickets", { userId: 2, title: "owned ticket" });
    await insert("support_ticket_messages", { ticketId, authorId: 1, authorName: "admin", authorRole: "admin", content: "reply" });
    await insert("user_host_permissions", { userId: 2, hostId: 1 });
    await insert("balance_transactions", { userId: 2, type: "purchase", amountCents: -100, balanceAfterCents: 0 });
    await insert("payment_orders", { userId: 2, planId: 1, stockReserved: true, outTradeNo: "ACCOUNT-DELETE", subject: "pending", amountCents: 100, status: "pending", orderType: "plan", provider: "stripe", paymentType: "stripe" });
    const ownedHost = await insert("hosts", { userId: 2, name: "owned", ip: "192.0.2.20" });
    await insert("agent_tokens", { userId: 2, token: "test-owned-account-token" });
    await insert("agent_tokens", { userId: 3, token: "test-retained-account-token" });

    const caller = usersRouter.createCaller({ user: { id: 1, username: "admin", role: "admin", accountEnabled: true }, req: { headers: {} }, res: {} } as any);
    await assert.rejects(() => caller.delete({ userId: 1 }), /不能删除当前登录账户/);
    await assert.rejects(() => caller.delete({ userId: 2 }), /请先转移或删除这些资源/);
    assert.ok(await db.getUserById(2));
    assert.deepEqual(await runtime.queryRaw('SELECT "userId" FROM "agent_tokens" ORDER BY "userId"'), [{ userId: 2 }, { userId: 3 }]);
    await runtime.executeRaw('UPDATE "hosts" SET "userId" = 1 WHERE "id" = ?', [ownedHost]);
    assert.deepEqual(await caller.delete({ userId: 2 }), { success: true });
    assert.equal(await db.getUserById(2), undefined);
    assert.deepEqual(await runtime.queryRaw('SELECT "userId" FROM "agent_tokens"'), [{ userId: 3 }]);
    await assert.rejects(() => db.createForwardRule({ ...rule, userId: 2, sourcePort: 12002 }), /用户不存在/);
    assert.equal(await db.getUserSubscriptionById(subscriptionId), undefined);
    assert.deepEqual((await db.getForwardRules()).map((row: any) => row.id), [keptRule]);
    const cleanup = (await db.getForwardRulesForAgent(1)).find((row: any) => row.id === removedRule);
    assert.ok(cleanup?.pendingDelete && !cleanup.isEnabled && cleanup.isRunning);
    const counts = (table: string) => runtime.queryRaw(`SELECT COUNT(*) AS count FROM "${table}"`).then(rows => Number((rows[0] as any).count));
    for (const table of ["support_tickets", "support_ticket_messages", "user_host_permissions"]) assert.equal(await counts(table), 0, table);
    assert.equal(await counts("traffic_stats"), 1);
    for (const table of ["operations_traffic_daily", "operations_source_daily"]) {
      assert.deepEqual(await runtime.queryRaw(`SELECT "userId" FROM "${table}"`), [{ userId: 3 }]);
    }
    assert.deepEqual(await db.listBalanceTransactions(), []);
    assert.equal((await db.listBillingLedgerPage({ isAdmin: true })).totalItems, 0);
    assert.deepEqual(await db.listPaymentOrders(), []);
    assert.equal((await db.getPaymentOrderByOutTradeNo("ACCOUNT-DELETE"))?.status, "cancelled");
    assert.equal((await db.getSubscriptionPlanById(1))?.stockUsed, 0);
    await db.finalizeForwardRuleDelete(removedRule);
    assert.equal(await db.getForwardRuleById(removedRule), undefined);
    assert.ok(await db.getForwardRuleById(keptRule));
  } finally {
    await runtime.closeDatabase();
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    await rm(directory, { recursive: true, force: true });
  }
});
