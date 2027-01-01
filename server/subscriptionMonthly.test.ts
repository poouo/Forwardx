import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("month-end checkout, renewals and scheduled resets keep the original billing second", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "forwardx-monthly-"));
  process.env.DATABASE_TYPE = "sqlite";
  process.env.FORWARDX_LOG_DIR = path.join(directory, "logs");
  const db = await import("./dbRuntime");
  const billing = await import("./repositories/billingRepository");
  const at = (date: string) => Date.parse(date + "T10:20:30+08:00");
  t.mock.timers.enable({ apis: ["Date"], now: at("2027-01-31") });
  try {
    await db.connectDatabase({ type: "sqlite", sqlite: { path: path.join(directory, "billing.db") } });
    await (await import("./dbSchema")).ensureDatabaseSchema();
    await db.executeRaw("INSERT INTO hosts (id, name, ip, userId) VALUES (1, 'entry', '192.0.2.1', 1)");
    await db.executeRaw("INSERT INTO subscription_plans (id, name, durationDays, portCount, trafficLimit, priceCents, allowAutoRenew) VALUES (1, 'monthly', 30, 0, 1000, 100, 1)");
    await db.executeRaw("INSERT INTO subscription_plan_hosts (planId, hostId) VALUES (1, 1)");
    await db.executeRaw("UPDATE subscription_plans SET cyclePrices = ? WHERE id = 1", [JSON.stringify([{ kind: "fixed", durationDays: 90, priceCents: 250 }])]);
    for (const id of [1, 2, 3, 4]) {
      await db.executeRaw("INSERT INTO users (id, username, password, role, balanceCents) VALUES (?, ?, 'unused', 'user', 500)", [id, "user-" + id]);
    }
    const buy = async (userId: number, days = 30, target?: number) =>
      (await billing.applySubscriptionToUser(userId, 1, "balance", null, undefined, days, target)).subscriptionId;
    const check = async (id: number, expiry: string, next: string | null) => {
      const sub = (await billing.getUserSubscriptionById(id))!;
      assert.equal(sub.expiresAt?.getTime(), at(expiry));
      assert.equal(sub.nextTrafficResetAt?.getTime() ?? null, next ? at(next) : null);
    };
    const quarter = await buy(1, 90);
    const monthly = await buy(2);
    const manual = await buy(3);
    const twoMonths = (await billing.purchasePlanWithBalance(4, 1, undefined, undefined, 2, 30)).subscriptionId;
    await billing.setUserSubscriptionAutoRenewal(twoMonths, 4, true);
    await check(twoMonths, "2027-03-31", "2027-02-28");
    await check(quarter, "2027-04-30", "2027-02-28");
    await check(monthly, "2027-02-28", null);
    await billing.setUserSubscriptionAutoRenewal(monthly, 2, true);
    await billing.syncPlanSubscribers(1);
    assert.equal(await buy(3, 30, manual), manual);
    await check(manual, "2027-03-31", "2027-02-28");
    await db.executeRaw("UPDATE users SET trafficUsed = 456");
    t.mock.timers.setTime(at("2027-02-28") - 60_000);
    await billing.expireUserSubscriptions();
    await check(monthly, "2027-03-31", "2027-02-28");
    assert.equal(await billing.getUserBalance(2), 400);
    const settle = () => billing.rechargeSubscriptionTrafficCycles({ dueOnly: true });
    t.mock.timers.setTime(at("2027-02-28") - 1000);
    assert.equal(await settle(), 0);
    assert.equal((await db.queryRaw("SELECT trafficUsed FROM users WHERE id = 2"))[0].trafficUsed, 456);
    t.mock.timers.setTime(at("2027-02-28"));
    assert.equal(await settle(), 4);
    assert.equal(await settle(), 0);
    await check(quarter, "2027-04-30", "2027-03-31");
    await check(monthly, "2027-03-31", null);
    await db.executeRaw("UPDATE users SET trafficUsed = 789 WHERE id = 1");
    t.mock.timers.setTime(at("2027-03-31") - 1000);
    await billing.expireUserSubscriptions();
    await check(twoMonths, "2027-05-31", "2027-03-31");
    assert.equal(await billing.getUserBalance(4), 100);
    assert.equal(await settle(), 0);
    t.mock.timers.setTime(at("2027-03-31"));
    assert.equal(await settle(), 3);
    await check(twoMonths, "2027-05-31", "2027-04-30");
    await check(quarter, "2027-04-30", null);
    assert.equal((await db.queryRaw("SELECT trafficUsed FROM users WHERE id = 1"))[0].trafficUsed, 0);
  } finally {
    await db.closeDatabase();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
