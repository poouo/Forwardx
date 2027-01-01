import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("subscription auto-renewal is timely, cycle-preserving, live-configured, and idempotent", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "forwardx-subscription-auto-renew-"));
  const databasePath = path.join(directory, "subscription-auto-renew.db");
  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";

    const moduleUrl = (file) => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(moduleUrl("server/dbRuntime.ts"));
    const schema = await import(moduleUrl("server/dbSchema.ts"));
    const billing = await import(moduleUrl("server/repositories/billingRepository.ts"));
    const { billingAddMonthsClamped } = await import(moduleUrl("shared/billingTime.ts"));
    const users = await import(moduleUrl("server/repositories/userRepository.ts"));
    const quote = (name) => '"' + name + '"';
    const insert = async (table, columns, values) => runtime.executeRaw(
      "INSERT INTO " + quote(table) + " (" + columns.map(quote).join(", ") + ") VALUES (" + values.map(() => "?").join(", ") + ")",
      values,
    );
    const now = Math.floor(Date.now() / 1000);
    const snapshot = ({ oneTime = false, allowAutoRenew = true, duration = 30 } = {}) => JSON.stringify({
      name: "renewable", portCount: 0, trafficLimit: 1000, trafficMode: "both",
      trafficResetMode: oneTime ? "one_time" : "periodic", allowAutoRenew,
      rateLimitMbps: 0, maxRules: 20, maxConnections: 2000, maxIPs: 10,
      hostIds: [1], tunnelIds: [], forwardGroupIds: [], billingDurationDays: duration,
    });

    try {
      await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.FORWARDX_TEST_DB } });
      await schema.ensureDatabaseSchema();
      await insert("users", ["id", "username", "password", "role", "trafficUsed", "balanceCents", "canAddRules", "manualCanAddRules", "accountEnabled"], [1, "renewed", "x", "user", 1500, 5000, 1, 0, 1]);
      await insert("users", ["id", "username", "password", "role", "trafficUsed", "balanceCents", "canAddRules", "manualCanAddRules", "accountEnabled"], [2, "insufficient", "x", "user", 700, 0, 1, 0, 1]);
      await insert("users", ["id", "username", "password", "role", "trafficUsed", "balanceCents", "canAddRules", "manualCanAddRules", "accountEnabled"], [3, "one-time", "x", "user", 12345, 1000, 1, 0, 1]);
      await insert("hosts", ["id", "name", "ip", "userId", "isOnline", "lastHeartbeat", "portRangeStart", "portRangeEnd"], [1, "renewal-host", "198.51.100.1", 1, 1, now, 10000, 20000]);
      await insert("subscription_plans", ["id", "name", "durationDays", "portCount", "trafficLimit", "trafficResetMode", "allowAutoRenew", "priceCents", "cyclePrices", "maxRules", "maxConnections", "maxIPs", "isActive", "isStoreVisible", "allowNewPurchase"], [1, "renewable", 30, 0, 1000, "periodic", 1, 1000, JSON.stringify([{ kind: "fixed", durationDays: 90, priceCents: 2500 }]), 20, 2000, 10, 1, 1, 1]);
      await insert("subscription_plans", ["id", "name", "durationDays", "portCount", "trafficLimit", "trafficResetMode", "allowAutoRenew", "priceCents", "maxRules", "maxConnections", "maxIPs", "isActive", "isStoreVisible", "allowNewPurchase"], [2, "one-time", 30, 0, 1000, "one_time", 0, 1000, 20, 2000, 10, 1, 1, 1]);
      await insert("subscription_plan_hosts", ["planId", "hostId"], [1, 1]);
      await insert("subscription_plan_hosts", ["planId", "hostId"], [2, 1]);

      // A 90-day checkout should renew as 90 days even though the plan's base
      // period is 30 days. It can renew before expiry and must charge once.
      await insert("user_subscriptions", ["id", "userId", "planId", "status", "source", "autoRenew", "planSnapshot", "startedAt", "expiresAt"], [11, 1, 1, "active", "balance", 1, snapshot({ duration: 90 }), now - 90 * 86400, now + 60]);
      assert.equal(await billing.expireUserSubscriptions(), 0);
      let [renewed] = await runtime.queryRaw('SELECT "status", "expiresAt", "planSnapshot" FROM "user_subscriptions" WHERE "id" = ?', [11]);
      assert.equal(renewed.status, "active");
      assert.equal(Number(renewed.expiresAt), billingAddMonthsClamped((now + 60) * 1000, 3).getTime() / 1000);
      assert.equal(JSON.parse(renewed.planSnapshot).billingDurationDays, 90);
      let [renewedUser] = await runtime.queryRaw('SELECT "balanceCents", "trafficUsed" FROM "users" WHERE "id" = ?', [1]);
      assert.equal(Number(renewedUser.balanceCents), 2500);
      assert.equal(Number(renewedUser.trafficUsed), 1500, "periodic traffic follows its scheduled reset boundary");
      await billing.expireUserSubscriptions();
      const [renewalCount] = await runtime.queryRaw('SELECT COUNT(*) AS "count" FROM "balance_transactions" WHERE "userId" = ? AND "description" LIKE ?', [1, "自动续费套餐：%"]);
      assert.equal(Number(renewalCount.count), 1, "repeated scheduler runs cannot charge the same period twice");

      // The account-level usage counter must not be cleared by a periodic
      // boundary while a one-time subscription is also active.
      await insert("user_subscriptions", ["id", "userId", "planId", "status", "source", "planSnapshot", "startedAt", "expiresAt", "nextTrafficResetAt"], [12, 1, 2, "active", "balance", snapshot({ oneTime: true, allowAutoRenew: false }), now, now + 86400, null]);
      await runtime.executeRaw('UPDATE "users" SET "trafficUsed" = ? WHERE "id" = ?', [55, 1]);
      await runtime.executeRaw('UPDATE "user_subscriptions" SET "nextTrafficResetAt" = ? WHERE "id" = ?', [now - 1, 11]);
      await billing.settleSubscriptionTrafficCyclesForUser(1, new Date(now * 1000));
      const [mixedUsage] = await runtime.queryRaw('SELECT "trafficUsed" FROM "users" WHERE "id" = ?', [1]);
      assert.equal(Number(mixedUsage.trafficUsed), 55, "periodic reset must preserve a live one-time allowance");

      // Insufficient balance should let expiry settle instead of aborting the
      // whole expiration transaction.
      await insert("user_subscriptions", ["id", "userId", "planId", "status", "source", "autoRenew", "planSnapshot", "startedAt", "expiresAt"], [21, 2, 1, "active", "balance", 1, snapshot(), now - 120, now - 1]);
      assert.ok(await billing.expireUserSubscriptions() >= 1);
      const [expired] = await runtime.queryRaw('SELECT "status" FROM "user_subscriptions" WHERE "id" = ?', [21]);
      assert.equal(expired.status, "expired");

      // Admin plan settings remain live even when the saved contract snapshot
      // contains an older auto-renew value. Disabling is always allowed.
      await insert("user_subscriptions", ["id", "userId", "planId", "status", "source", "autoRenew", "planSnapshot", "startedAt", "expiresAt"], [22, 3, 2, "active", "balance", 1, snapshot({ oneTime: true, allowAutoRenew: true }), now, now + 86400]);
      const summaries = await users.getUserTrafficSummaries();
      assert.deepEqual(Object.fromEntries(summaries.map(row => [row.id, row.autoRenewEnabled])),
        { 1: true, 2: false, 3: false }, "only the owner of an active, renewable subscription suppresses expiry reminders");
      await assert.rejects(() => billing.setUserSubscriptionAutoRenewal(22, 3, true), /未开放自动续费/);
      await billing.setUserSubscriptionAutoRenewal(22, 3, false);

      // Rebuying a live one-time package adds allowance without moving expiry.
      const priorExpiry = now + 86400;
      const topUp = await billing.applySubscriptionToUser(3, 2, "balance", null, undefined, 30, 22);
      assert.equal(Number(topUp.subscriptionId), 22);
      const [topUpSubscription] = await runtime.queryRaw('SELECT "expiresAt" FROM "user_subscriptions" WHERE "id" = ?', [22]);
      assert.equal(Number(topUpSubscription.expiresAt), priorExpiry);
      const addons = await runtime.queryRaw('SELECT "trafficBytes", "status" FROM "user_traffic_addons" WHERE "subscriptionId" = ?', [22]);
      assert.equal(addons.length, 1);
      assert.equal(Number(addons[0].trafficBytes), 1000);
      assert.equal(addons[0].status, "active");

      // Once the last live one-time subscription expires, usage is cleared and
      // its extra allowance is no longer active.
      await runtime.executeRaw('UPDATE "user_subscriptions" SET "expiresAt" = ? WHERE "id" = ?', [now - 1, 22]);
      assert.ok(await billing.expireUserSubscriptions() >= 1);
      const [expiredOneTimeUser] = await runtime.queryRaw('SELECT "trafficUsed" FROM "users" WHERE "id" = ?', [3]);
      assert.equal(Number(expiredOneTimeUser.trafficUsed), 0);
      const [expiredAddon] = await runtime.queryRaw('SELECT "status" FROM "user_traffic_addons" WHERE "subscriptionId" = ?', [22]);
      assert.equal(expiredAddon.status, "expired");
    } finally {
      await runtime.closeDatabase().catch(() => undefined);
    }
  `;

  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
      cwd: process.cwd(),
      env: { ...process.env, DATABASE_TYPE: "sqlite", FORWARDX_TEST_DB: databasePath, FORWARDX_LOG_DIR: path.join(directory, "logs") },
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
