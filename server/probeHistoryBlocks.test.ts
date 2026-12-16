import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("probe history retention, lossless round trip, incident protection and archive cleanup", async () => {
  process.env.DATABASE_TYPE = "sqlite";
  const rt = await import("./dbRuntime");
  const { ensureDatabaseSchema } = await import("./dbSchema");
  const { archiveProbeHistory, decodeProbeBlock } = await import("./repositories/probeHistoryBlocks");
  const { getHostProbeServiceSeries, cleanOldHostProbeServiceStats, deleteHostProbeService, getLatestHostProbeServiceStats } = await import("./repositories/hostProbeServiceRepository");
  const { hostsRouter } = await import("./routers/hosts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "forwardx-probe-blocks-"));
  try {
    await rt.connectDatabase({ type: "sqlite", sqlite: { path: path.join(dir, "history.db") } });
    await ensureDatabaseSchema();
    const context = (role: string) => ({ req: { headers: {} }, res: {}, user: { id: 1, role, accountEnabled: true } } as any);
    const admin = hostsRouter.createCaller(context("admin"));
    const user = hostsRouter.createCaller(context("user"));
    assert.deepEqual(await user.probeHistorySettings(), { precision: "raw", retentionDays: 30 });
    const lossless = { precision: "lossless", retentionDays: 90 } as const;
    await assert.rejects(user.updateProbeHistorySettings(lossless));
    for (const retentionDays of [2, 3.5, 91]) await assert.rejects(admin.updateProbeHistorySettings({ ...lossless, retentionDays }));
    await assert.rejects(admin.updateProbeHistorySettings({ ...lossless, precision: "bad" as any }));
    const now = Math.floor(Date.now() / 14400000) * 14400;
    const start = now - 64 * 86400;
    const incidents = [119, 167, 245, 326]; // hour boundary, partial loss, spike, gap
    await rt.withSqliteExclusive(db => {
      db.exec("INSERT INTO hosts (id, name, ip, userId) VALUES (1, 'test', '127.0.0.1', 1)");
      db.exec("INSERT INTO host_probe_services (id, name, userId, targetIp, intervalSeconds) VALUES (1, 'test', 1, 'localhost', 30)");
      db.prepare("INSERT INTO host_availability_intervals (hostId, observationKey, online, startAt, endAt) VALUES (1, 'test', 1, ?, ?)").run(start - 86400, start + 3600);
      const insert = db.prepare("INSERT INTO host_probe_service_stats (serviceId,hostId,recordedAt,latencyMs,isTimeout,probeCount,probeSuccesses) VALUES (1,1,?,?,?,3,?)");
      for (let i = 0; i < 360; i++) {
        if (i === 326) continue;
        insert.run(start + i * 30, i === 119 ? null : i === 245 ? 600 : 20 + i % 2, Number(i === 119), i === 119 ? 0 : i === 167 ? 2 : 3);
      }
      insert.run(start + 10900, 42, 0, 3); // latest is kept even if the service stopped
    });
    const args = { hostId: 1, serviceIds: [1], startAt: new Date(start * 1000), endAt: new Date((start + 86400) * 1000), hours: 24 };
    assert.deepEqual(await admin.probeServiceSeries(args), []);
    await admin.updateProbeHistorySettings(lossless);
    assert.deepEqual(await user.probeHistorySettings(), lossless);
    const original = await admin.probeServiceSeries(args);
    assert.equal(original.reduce((n, row) => n + row.probeCount, 0), 360 * 3);
    const availability = await admin.availabilityHistory(args);
    assert.equal(availability.days[0].onlineSeconds, 3600);
    assert.equal(availability.intervals[0].startAt, start);
    const archived = async () => (await rt.queryRaw("SELECT * FROM host_probe_service_blocks ORDER BY recordedAt")).flatMap(row => decodeProbeBlock(row.payload));
    const rows = await rt.queryRaw("SELECT * FROM host_probe_service_stats ORDER BY recordedAt");
    const expected = rows.slice(0, -1).map(({ hostId, serviceId, ...row }) => ({ ...row, recordedAt: Number(row.recordedAt), isTimeout: !!row.isTimeout }));
    assert.equal(await archiveProbeHistory({ ...lossless, precision: "raw" }, now), 0);
    await rt.executeRaw("CREATE TRIGGER test_rollback BEFORE DELETE ON host_probe_service_stats BEGIN SELECT RAISE(ABORT,'injected'); END");
    await assert.rejects(archiveProbeHistory(lossless, now), /injected/);
    assert.deepEqual(await archived(), []);
    await rt.executeRaw("DROP TRIGGER test_rollback");
    assert.equal(await archiveProbeHistory(lossless, now), 359);
    assert.equal(await archiveProbeHistory(lossless, now), 0);
    assert.deepEqual(await archived(), expected);
    assert.equal((await getLatestHostProbeServiceStats([1], 1)).get(1).latencyMs, 42);
    const read = () => getHostProbeServiceSeries({ ...args, since: args.startAt, until: args.endAt });
    assert.deepEqual(await read(), original);
    const subset = await getHostProbeServiceSeries({ since: new Date((start + 15) * 1000), until: new Date((start + 75) * 1000), hours: 1 });
    assert.equal(subset.reduce((n, row) => n + row.probeCount, 0), 6);
    for (const precision of ["lossy", "deep"] as const) {
      await rt.executeRaw("DELETE FROM host_probe_service_blocks");
      await rt.withSqliteExclusive(db => {
        const insert = db.prepare("INSERT INTO host_probe_service_stats (id,serviceId,hostId,recordedAt,latencyMs,isTimeout,probeCount,probeSuccesses) VALUES (@id,@serviceId,@hostId,@recordedAt,@latencyMs,@isTimeout,@probeCount,@probeSuccesses)");
        for (const row of rows.slice(0, -1)) insert.run(row);
      });
      await admin.updateProbeHistorySettings({ ...lossless, precision });
      const settings = await user.probeHistorySettings();
      assert.equal(settings.precision, precision);
      assert.equal(await archiveProbeHistory(settings, now), 359);
      assert.equal(await archiveProbeHistory(settings, now), 0);
      const compressed = await archived();
      assert.ok(compressed.length < expected.length && compressed.some(row => row.latencySum != null));
      assert.equal((await rt.queryRaw("SELECT id FROM host_probe_service_blocks")).length, precision === "deep" ? 1 : 3);
      for (const index of incidents) {
        const near = (row: { recordedAt: number }) => Math.abs(row.recordedAt - (start + index * 30)) <= 300;
        assert.deepEqual(compressed.filter(near), expected.filter(near));
      }
      assert.deepEqual(await read(), original);
      // A short range can end several hours before the matching block's end.
      const since = new Date((start + 3300) * 1000), until = new Date((start + 3900) * 1000);
      const crossHour = await getHostProbeServiceSeries({ hostId: 1, serviceIds: [1], since, until, hours: 24 });
      assert.deepEqual(crossHour, original.filter(row => row.recordedAt >= since && row.recordedAt < until));
    }
    // Switching modes must not rewrite the deep block or hide it from history.
    await admin.updateProbeHistorySettings(lossless);
    await rt.executeRaw("INSERT INTO host_probe_service_stats (serviceId,hostId,recordedAt,latencyMs,isTimeout,probeCount,probeSuccesses) VALUES (1,1,?,19,0,3,3)", [now]);
    assert.equal(await archiveProbeHistory(lossless, now), 1);
    assert.deepEqual(await read(), original);
    await admin.updateProbeHistorySettings({ precision: "raw", retentionDays: 3 });
    assert.deepEqual(await admin.probeServiceSeries(args), []);
    assert.equal((await admin.availabilityHistory(args)).intervals.length, 0);
    await cleanOldHostProbeServiceStats(90 * 24);
    assert.ok((await archived()).length > 0);
    await rt.executeRaw("INSERT INTO host_probe_service_blocks (serviceId,hostId,recordedAt,endAt,payload) VALUES (1,1,?,?,'unused')", [now, now]);
    await cleanOldHostProbeServiceStats(3 * 24);
    assert.equal((await rt.queryRaw("SELECT * FROM host_probe_service_blocks")).length, 1);
    assert.equal((await rt.queryRaw("SELECT * FROM host_probe_service_stats")).length, 1);
    await deleteHostProbeService(1);
    assert.deepEqual(await archived(), []);
  } finally {
    await rt.closeDatabase();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
