import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { trafficAddonPurchaseTotals } from "../shared/trafficAddonPurchase";

test("traffic add-on quotes reject invalid quantities and unsafe integer totals", () => {
  assert.deepEqual(trafficAddonPurchaseTotals(1000, 25, 3), {
    quantity: 3, unitTrafficBytes: 1000, unitPriceCents: 25, trafficBytes: 3000, priceCents: 75,
  });
  assert.equal(trafficAddonPurchaseTotals(1000, 0, 100).priceCents, 0);
  for (const quantity of [0, -1, 1.5, 101, NaN, Infinity]) {
    assert.throws(() => trafficAddonPurchaseTotals(1000, 25, quantity), /购买数量/);
  }
  for (const [bytes, cents] of [[Number.MAX_SAFE_INTEGER, 1], [1, Number.MAX_SAFE_INTEGER], [0, 1], [1, -1]]) {
    assert.throws(() => trafficAddonPurchaseTotals(bytes, cents, 2), /有效范围/);
  }
});

test("multi-pack purchases atomically charge total price and grant current-cycle traffic", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "forwardx-addon-purchase-"));
  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";
    const url = file => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(url("server/dbRuntime.ts"));
    const schema = await import(url("server/dbSchema.ts"));
    const billing = await import(url("server/repositories/billingRepository.ts"));
    const { billingRouter } = await import(url("server/routers/billing.ts"));
    const now = Date.now();
    let cycleEnd = new Date(Math.floor((now + 20 * 86400000) / 1000) * 1000);
    const snapshot = JSON.stringify({ name: "Addon plan", portCount: 1, trafficLimit: 1000,
      rateLimitMbps: 0, maxRules: 20, maxConnections: 2000, maxIPs: 10, hostIds: [1], tunnelIds: [], forwardGroupIds: [] });
    const count = async table => Number((await runtime.queryRaw('SELECT COUNT(*) AS n FROM ' + table))[0].n);
    const state = async () => ({ balance: await billing.getUserBalance(1), addons: await count("user_traffic_addons"),
      ledger: await count("balance_transactions"), traffic: await billing.getActiveUserTrafficAddonBytes(1) });
    try {
      await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.FORWARDX_TEST_DB } });
      await schema.ensureDatabaseSchema();
      await runtime.insertAndGetId("users", { id: 1, username: "addon-user", password: "x", role: "user", balanceCents: 1000, manualCanAddRules: true });
      await runtime.insertAndGetId("users", { id: 2, username: "other-user", password: "x", role: "user" });
      await runtime.insertAndGetId("hosts", { id: 1, name: "addon-host", ip: "127.0.0.1", userId: 1, portRangeStart: 10000, portRangeEnd: 10100 });
      await runtime.insertAndGetId("subscription_plans", { id: 1, name: "Addon plan", durationDays: 30, portCount: 1, trafficLimit: 1000 });
      await runtime.insertAndGetId("subscription_plan_hosts", { planId: 1, hostId: 1 });
      await runtime.insertAndGetId("user_subscriptions", { id: 11, userId: 1, planId: 1, status: "active", source: "balance", planSnapshot: snapshot,
        portRangeStart: 10000, portRangeEnd: 10000, startedAt: new Date(now - 86400000), expiresAt: new Date(now + 30 * 86400000), nextTrafficResetAt: cycleEnd });
      await runtime.insertAndGetId("subscription_plan_traffic_addons", { id: 201, planId: 1, trafficBytes: 250, priceCents: 25, isActive: true });
      await billing.syncUserSubscriptionEntitlements(1);
      const subscriptionExpiresAt = new Date((await billing.getUserSubscriptionById(11)).expiresAt).getTime();
      const result = await billing.purchaseTrafficAddonWithBalance(1, 201, 11, 3);
      const subscriptionAfter = await billing.getUserSubscriptionById(11);
      cycleEnd = new Date(subscriptionAfter.nextTrafficResetAt || subscriptionAfter.expiresAt);
      assert.equal(new Date(subscriptionAfter.expiresAt).getTime(), subscriptionExpiresAt, "add-ons never extend the subscription");
      assert.equal(result.quantity, 3);
      assert.equal(result.trafficBytes, 750);
      assert.equal(result.priceCents, 75);
      assert.equal(result.unitTrafficBytes, 250);
      assert.equal(result.unitPriceCents, 25);
      assert.equal(result.expiresAt.getTime(), cycleEnd.getTime());
      assert.equal(result.trafficLimit, 1750);
      assert.deepEqual(await state(), { balance: 925, addons: 1, ledger: 1, traffic: 750 });
      const [addon] = await runtime.queryRaw('SELECT * FROM user_traffic_addons');
      const [ledger] = await runtime.queryRaw('SELECT * FROM balance_transactions');
      assert.equal(Number(addon.trafficBytes), 750);
      assert.equal(Number(addon.priceCents), 75);
      assert.equal(Number(ledger.amountCents), -75);
      assert.equal(ledger.type, "traffic_addon_purchase");
      assert.match(addon.description, /× 3/);
      const caller = billingRouter.createCaller({ user: { id: 1, username: "addon-user", role: "user" }, req: { headers: {}, socket: {} }, res: {} });
      assert.equal((await caller.purchaseTrafficAddonWithBalance({ addonId: 201, subscriptionId: 11 })).quantity, 1, "legacy callers default to one pack");
      let before = await state();
      for (const quantity of [0, -1, 1.5, 101, NaN]) {
        await assert.rejects(() => billing.purchaseTrafficAddonWithBalance(1, 201, 11, quantity), /购买数量/);
        await assert.rejects(() => caller.purchaseTrafficAddonWithBalance({ addonId: 201, quantity }));
      }
      await assert.rejects(() => billing.purchaseTrafficAddonWithBalance(2, 201, 11, 3), /没有可购买/);
      assert.deepEqual(await state(), before);
      await runtime.executeRaw('UPDATE users SET balanceCents = 50 WHERE id = 1');
      before = await state();
      await assert.rejects(() => billing.purchaseTrafficAddonWithBalance(1, 201, 11, 3), /余额不足/);
      assert.deepEqual(await state(), before, "enough for one pack is not enough for three");
      const concurrent = await Promise.allSettled([
        billing.purchaseTrafficAddonWithBalance(1, 201, 11, 2), billing.purchaseTrafficAddonWithBalance(1, 201, 11, 2),
      ]);
      assert.equal(concurrent.filter(row => row.status === "fulfilled").length, 1);
      assert.equal(await billing.getUserBalance(1), 0);
      await runtime.executeRaw('UPDATE users SET balanceCents = 100 WHERE id = 1');
      before = await state();
      await runtime.executeRaw("CREATE TRIGGER fail_addon BEFORE INSERT ON user_traffic_addons BEGIN SELECT RAISE(ABORT, 'forced addon failure'); END");
      await assert.rejects(() => billing.purchaseTrafficAddonWithBalance(1, 201, 11, 3), /forced addon failure/);
      assert.deepEqual(await state(), before, "grant failure rolls back balance and ledger");
      await runtime.executeRaw('DROP TRIGGER fail_addon');
      await runtime.executeRaw('UPDATE subscription_plan_traffic_addons SET priceCents = 0 WHERE id = 201');
      const free = await billing.purchaseTrafficAddonWithBalance(1, 201, 11, 4);
      assert.equal(free.trafficBytes, 1000);
      assert.equal(await count("balance_transactions"), before.ledger, "free packs create no debit ledger");
      assert.equal(await billing.getUserBalance(1), 100);
      await runtime.executeRaw('UPDATE subscription_plan_traffic_addons SET trafficBytes = ? WHERE id = 201', [Number.MAX_SAFE_INTEGER]);
      before = await state();
      await assert.rejects(() => billing.purchaseTrafficAddonWithBalance(1, 201, 11, 2), /有效范围/);
      assert.deepEqual(await state(), before);
    } finally { await runtime.closeDatabase(); }
  `;
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
      cwd: process.cwd(), encoding: "utf8", timeout: 60_000,
      env: { ...process.env, DATABASE_TYPE: "sqlite", FORWARDX_TEST_DB: path.join(directory, "addon.db"), FORWARDX_LOG_DIR: path.join(directory, "logs") },
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  } finally {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("daily check-in rewards are atomic, scoped and expire according to their configured validity", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "forwardx-traffic-check-in-"));
  const script = String.raw`
    import assert from "node:assert/strict";
    import crypto from "node:crypto";
    import path from "node:path";
    import { mock } from "node:test";
    import { pathToFileURL } from "node:url";
    const url = file => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(url("server/dbRuntime.ts"));
    const schema = await import(url("server/dbSchema.ts"));
    const billing = await import(url("server/repositories/billingRepository.ts"));
    const { plansRouter } = await import(url("server/routers/plans.ts"));
    const { CHECK_IN_MB_BYTES: MB } = await import(url("shared/trafficCheckIn.ts"));
    const now = new Date("2026-09-30T23:59:59+08:00");
    const startedAt = new Date("2026-09-05T00:00:00+08:00");
    const expiresAt = new Date("2027-01-05T00:00:00+08:00");
    const cycleEnd = new Date("2026-10-05T00:00:00+08:00");
    const caller = (id, role) => plansRouter.createCaller({ user: { id, role, username: "check-in-" + id }, req: { headers: {}, socket: {} }, res: {} });
    mock.timers.enable({ apis: ["Date"], now });
    try {
      await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.FORWARDX_TEST_DB } });
      await schema.ensureDatabaseSchema();
      for (const [id, role] of [[1, "user"], [2, "admin"], [3, "user"]]) {
        await runtime.insertAndGetId("users", { id, username: "check-in-" + id, password: "unused", role });
      }
      for (const [id, trafficLimit] of [[1, 1000 * MB], [2, 1000 * MB], [3, 0]]) {
        await runtime.insertAndGetId("subscription_plans", { id, name: "Plan " + id, trafficLimit, portCount: 0 });
      }
      for (const [id, userId, planId] of [[11, 1, 1], [12, 1, 1], [21, 1, 2], [31, 3, 3]]) {
        await runtime.insertAndGetId("user_subscriptions", { id, userId, planId, status: "active", source: "balance", startedAt, expiresAt, nextTrafficResetAt: cycleEnd, createdAt: startedAt });
      }
      const admin = caller(2, "admin");
      const user = caller(1, "user");
      const noPlan = caller(3, "user");
      const defaults = await admin.trafficCheckInSettings();
      assert.equal(defaults.enabled, false);
      assert.deepEqual(await user.trafficCheckInStatus(), { enabled: false, eligible: false, claimedToday: false });
      await assert.rejects(() => user.claimTrafficCheckIn(), { code: "FORBIDDEN" });
      const settings = { ...defaults, enabled: true, scope: "all", planIds: [1, 2, 3], tiers: [{ minMb: 100, maxMb: 100, weight: 10000 }] };
      await assert.rejects(() => user.setTrafficCheckInSettings(settings), { code: "FORBIDDEN" });
      for (const patch of [{ tiers: [] }, { tiers: [{ minMb: 100, maxMb: 100, weight: 0 }] }, { planIds: [999] }, { scope: "specific" }]) {
        await assert.rejects(() => admin.setTrafficCheckInSettings({ ...settings, ...patch }), { code: "BAD_REQUEST" });
      }
      await admin.setTrafficCheckInSettings(settings);
      assert.equal((await user.trafficCheckInStatus()).eligible, true);
      assert.equal((await noPlan.trafficCheckInStatus()).eligible, false);
      await assert.rejects(() => noPlan.claimTrafficCheckIn(), { code: "FORBIDDEN" });
      await runtime.executeRaw("CREATE TRIGGER fail_check_in BEFORE INSERT ON user_traffic_addons WHEN NEW.planId = 1 BEGIN SELECT RAISE(ABORT, 'forced claim failure'); END");
      await assert.rejects(() => user.claimTrafficCheckIn(), /forced claim failure/);
      assert.equal(await billing.getActiveUserTrafficAddonBytes(1), 0);
      assert.equal((await user.trafficCheckInStatus()).claimedToday, false);
      await runtime.executeRaw("DROP TRIGGER fail_check_in");
      const claims = await Promise.allSettled([user.claimTrafficCheckIn(), user.claimTrafficCheckIn()]);
      const success = claims.filter(claim => claim.status === "fulfilled");
      const rejected = claims.filter(claim => claim.status === "rejected");
      assert.equal(success.length, 1);
      assert.equal(rejected[0].reason.code, "CONFLICT");
      const rewards = success[0].value.rewards;
      assert.deepEqual(rewards.map(reward => reward.subscriptionId).sort((a, b) => a - b), [12, 21]);
      assert.ok(rewards.every(reward => reward.trafficBytes === 100 * MB && reward.expiresAt.getTime() === cycleEnd.getTime()));
      const listing = await user.mySubscriptions();
      const rewarded = listing.find(subscription => subscription.id === 21);
      assert.equal(rewarded.checkInTrafficAddonBytes, 100 * MB);
      assert.equal(rewarded.purchasedTrafficAddonBytes, 0);
      assert.equal(rewarded.grantedTrafficAddonBytes, 0);
      assert.equal(rewarded.activeTrafficAddonBytes, 100 * MB);

      mock.timers.tick(1000);
      assert.equal((await user.trafficCheckInStatus()).claimedToday, false, "a new day starts at Beijing midnight");
      const fixed = { ...settings, scope: "random", validity: { kind: "months", months: 2 } };
      await admin.setTrafficCheckInSettings(fixed);
      const { rewards: randomRewards } = await user.claimTrafficCheckIn();
      assert.equal(randomRewards.length, 1);
      assert.ok([12, 21].includes(randomRewards[0].subscriptionId));
      assert.equal(randomRewards[0].expiresAt.toISOString(), "2026-11-30T16:00:00.000Z");
      const [userRow] = await runtime.queryRaw("SELECT trafficLimit, balanceCents FROM users WHERE id = 1");
      assert.equal(userRow.trafficLimit, 3300 * MB);
      assert.equal(userRow.balanceCents, 0);

      mock.timers.setTime(cycleEnd.getTime() + 1000);
      await billing.settleSubscriptionTrafficCyclesForUser(1);
      assert.equal(await billing.getActiveUserTrafficAddonBytes(1), 100 * MB, "a cycle reset leaves the fixed-duration reward intact");
      const single = { ...settings, scope: "specific", planIds: [2] };
      await admin.setTrafficCheckInSettings(single);
      assert.deepEqual((await user.claimTrafficCheckIn()).rewards.map(reward => reward.subscriptionId), [21]);
      await admin.setTrafficCheckInSettings({ ...single, enabled: false });
      assert.equal((await user.trafficCheckInStatus()).enabled, false);
      await assert.rejects(() => user.claimTrafficCheckIn(), { code: "FORBIDDEN" });
      assert.equal(await billing.getActiveUserTrafficAddonBytes(1), 200 * MB, "disabling claims preserves earned credit");
      await admin.setTrafficCheckInSettings(single);
      await assert.rejects(() => user.claimTrafficCheckIn(), { code: "CONFLICT" });

      mock.timers.setTime(randomRewards[0].expiresAt.getTime());
      await billing.expireDueTrafficAddons(1);
      assert.equal(await billing.getActiveUserTrafficAddonBytes(1), 0);

      await runtime.insertAndGetId("user_subscriptions", { id: 32, userId: 3, planId: 2, status: "active", startedAt, expiresAt });
      const ranges = [{ minMb: 100, maxMb: 400 }, { minMb: 500, maxMb: 800 }, { minMb: 900, maxMb: 1200 }];
      for (const { weights, total, draws } of [
        { weights: [6000, 3000, 1000], total: 10000, draws: [[6000, 1, 684]] },
        { weights: [10000, 10000, 10000], total: 30000, draws: [[9999, 0, 400], [10000, 1, 500], [20000, 2, 1200]] },
        { weights: [10000, 5000, 5000], total: 20000, draws: [[9999, 0, 100], [10000, 1, 684], [15000, 2, 900]] },
      ]) {
        const tiers = ranges.map((range, index) => ({ ...range, weight: weights[index] }));
        await admin.setTrafficCheckInSettings({ ...single, tiers });
        assert.deepEqual((await admin.trafficCheckInSettings()).tiers, tiers);
        for (const [roll, selected, amount] of draws) {
          const { minMb, maxMb } = ranges[selected];
          const random = mock.method(crypto, "randomInt", (min, max) => {
            if (max === undefined) {
              assert.equal(min, total);
              return roll;
            }
            assert.deepEqual([min, max], [minMb, maxMb + 1]);
            return amount;
          });
          try {
            const weighted = await noPlan.claimTrafficCheckIn();
            assert.deepEqual(weighted.rewards.map(reward => reward.trafficBytes), [amount * MB]);
          } finally { random.mock.restore(); }
          mock.timers.tick(86_400_000);
        }
      }
    } finally {
      mock.timers.reset();
      await runtime.closeDatabase();
    }
  `;
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
      cwd: process.cwd(), encoding: "utf8", timeout: 60_000,
      env: { ...process.env, DATABASE_TYPE: "sqlite", FORWARDX_TEST_DB: path.join(directory, "check-in.db"), FORWARDX_LOG_DIR: path.join(directory, "logs") },
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
