import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("plan and metered settings persist release bandwidth and the scheduler waits for a full window", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "forwardx-dynamic-limit-"));
  const sqlitePath = path.join(directory, "test.db");
  process.env.DATABASE_TYPE = "sqlite";
  process.env.SQLITE_PATH = sqlitePath;
  process.env.DATABASE_CONFIG_PATH = path.join(directory, "database.json");
  process.env.FORWARDX_LOG_DIR = path.join(directory, "logs");
  const runtime = await import("./dbRuntime");

  try {
    await runtime.connectDatabase({ type: "sqlite", sqlite: { path: sqlitePath } });
    await (await import("./dbSchema")).ensureDatabaseSchema();
    const { setSetting } = await import("./repositories/settingsRepository");
    await setSetting("trafficBillingEnabled", "true");
    const db = await import("./db");
    const { plansRouter } = await import("./routers/plans");
    const { trafficBillingRouter } = await import("./routers/trafficBilling");
    const { reconcileDynamicRateLimits } = await import("./dynamicRateLimit");
    const context = { user: { id: 1, username: "admin", role: "admin", accountEnabled: true }, req: { headers: {} }, res: {} } as any;
    const plans = plansRouter.createCaller(context);
    const metered = trafficBillingRouter.createCaller(context);
    await runtime.insertAndGetId("users", { id: 1, username: "admin", password: "unused", role: "admin" });
    await runtime.insertAndGetId("users", { id: 2, username: "subscriber", password: "unused", gostRateLimitIn: 200, gostRateLimitOut: 200 });
    await runtime.insertAndGetId("hosts", { id: 1, name: "entry", ip: "192.0.2.10", userId: 1 });
    const dynamicRateLimit = { enabled: true, limitMbps: 50, releaseMbps: 30 };
    const planInput = { name: "Throttled plan", priceCents: 100, rateLimitMbps: 200, sortOrder: 7, hostIds: [1], dynamicRateLimit };
    const plan = await plans.create(planInput);
    const { sortOrder, ...edit } = planInput;
    const savedPlan = await plans.update({ ...edit, id: plan.id, name: "Renamed plan", syncExistingSubscribers: false });
    assert.equal((await db.getSubscriptionPlanById(plan.id))?.sortOrder, sortOrder);
    assert.equal(JSON.parse(savedPlan.dynamicRateLimit!).triggerMbps, 100);
    assert.equal(JSON.parse(savedPlan.dynamicRateLimit!).releaseMbps, 30);

    const billingInput = { resourceType: "host" as const, resourceId: 1, enabled: true, pricePerGbCents: 1, dynamicRateLimit };
    const config = await metered.saveConfig({ ...billingInput, dynamicRateLimit: { ...dynamicRateLimit, releaseMbps: 35 } });
    assert.equal(JSON.parse(config.dynamicRateLimit!).releaseMbps, 35);
    await assert.rejects(() => metered.saveConfig({ ...billingInput, dynamicRateLimit: { ...dynamicRateLimit, releaseMbps: 50 } }), /解除带宽必须低于触发后限速/);
    await runtime.insertAndGetId("user_subscriptions", { userId: 2, planId: plan.id, status: "active" });
    const ruleId = await runtime.insertAndGetId("forward_rules", { userId: 2, hostId: 1, name: "entry", sourcePort: 12000, targetIp: "192.0.2.20", targetPort: 80, isEnabled: true });

    const start = Date.UTC(2026, 0, 1);
    const tick = (seconds: number) => reconcileDynamicRateLimits(start + seconds * 1000);
    const sample = (at: number, Mbps: number, seconds: number) => runtime.insertAndGetId("traffic_stats", {
      ruleId, hostId: 1, bytesIn: Mbps * seconds * 1_000_000 / 8, bytesOut: 0, recordedAt: start / 1000 + at,
    });
    const active = async () => (await db.getUserById(2))?.dynamicRateLimitActive;
    await sample(-100, 101, 300);
    assert.equal(await tick(0), 1);
    assert.equal(await active(), true);
    assert.equal(await tick(15), 0, "a partial release window cannot lift the temporary limit");
    await sample(25, 50, 30);
    await sample(55, 50, 30);
    assert.equal(await tick(60), 0, "saturated traffic stays limited");
    await sample(85, 31, 30);
    await sample(115, 31, 30);
    assert.equal(await tick(120), 0, "the lower release threshold takes effect across overlapping policies");
    await sample(145, 30, 30);
    await sample(175, 30, 30);
    assert.equal(await tick(180), 1);
    assert.equal(await active(), false);
    await sample(181, 101, 300);
    assert.equal(await tick(195), 0, "release restarts the trigger window");
    assert.equal(await tick(480), 1);
  } finally {
    await runtime.closeDatabase();
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    await rm(directory, { recursive: true, force: true });
  }
});
