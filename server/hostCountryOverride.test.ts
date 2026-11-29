import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { countryLabelPoints } from "../shared/countryLabelPoints";
import { normalizeHostCountryOverride } from "../shared/hostCountry";
import { hostGeoForDisplay } from "./hostGeoDisplay";

test("only assigned two-letter codes are accepted and matching automatic coordinates are preserved", () => {
  assert.equal(Object.keys(countryLabelPoints).length, 249);
  assert.equal(normalizeHostCountryOverride(" cn "), "CN");
  for (const invalid of ["AA", "ZZ", "UK", "CHN", "C1", "ß", "🇨🇳", ""]) {
    assert.equal(normalizeHostCountryOverride(invalid), null);
  }
  const automatic = { geoCountryCode: "JP", geoCountryName: "Japan", geoRegion: "Tokyo", geoEmoji: "🇯🇵", geoLatitudeMicro: 35_680_000, geoLongitudeMicro: 139_760_000 };
  const same = hostGeoForDisplay({ ...automatic, geoCountryCodeOverride: "JP" });
  assert.equal(same.geoLatitudeMicro, automatic.geoLatitudeMicro);
  assert.equal(same.geoRegion, "Tokyo");
  assert.equal(same.geoLocationApproximate, false);
  const corrected = hostGeoForDisplay({ ...automatic, geoCountryCodeOverride: "HK" });
  assert.equal(corrected.geoCountryCode, "HK");
  assert.equal(corrected.geoEmoji, "🇭🇰");
  assert.equal(corrected.geoRegion, null);
  assert.equal(corrected.geoLatitudeMicro, 22_449_000);
  assert.equal(corrected.geoLongitudeMicro, 114_098_000);
  assert.equal(corrected.geoLocationApproximate, true);
});

test("host edits and display routes preserve an override across automatic updates and restore automatic values on clear", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "forwardx-host-country-"));
  process.env.DATABASE_TYPE = "sqlite";
  process.env.SQLITE_PATH = path.join(directory, "test.db");
  process.env.DATABASE_CONFIG_PATH = path.join(directory, "database.json");
  process.env.FORWARDX_LOG_DIR = path.join(directory, "logs");
  const runtime = await import("./dbRuntime");
  try {
    await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.SQLITE_PATH } });
    await runtime.executeRaw('CREATE TABLE hosts (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, ip TEXT NOT NULL, "userId" INTEGER NOT NULL, "createdAt" INTEGER NOT NULL DEFAULT 0, "updatedAt" INTEGER NOT NULL DEFAULT 0)');
    await runtime.executeRaw("INSERT INTO hosts (id, name, ip, userId) VALUES (1, 'legacy-host', '127.0.0.1', 2)");
    await (await import("./dbSchema")).ensureDatabaseSchema();
    for (const [id, role] of [[1, "admin"], [2, "user"]] as const) {
      await runtime.insertAndGetId("users", { id, username: role, password: "unused", role });
    }
    const db = await import("./db");
    const { hostsRouter } = await import("./routers/hosts");
    const caller = (id: number, role: "admin" | "user") => hostsRouter.createCaller({
      user: { id, role, username: role }, req: { headers: {}, socket: {} }, res: {}, authSession: null,
    } as any);
    const admin = caller(1, "admin");
    const owner = caller(2, "user");
    const page = { page: 1, pageSize: 20 };
    const automatic = { geoCountryCode: "US", geoCountryName: "United States", geoRegion: "California", geoEmoji: "🇺🇸", geoLatitudeMicro: 34_000_000, geoLongitudeMicro: -118_000_000, geoUpdatedAt: new Date() };
    await db.updateHost(1, automatic);
    assert.equal((await admin.getById({ id: 1 }))?.geoCountryCodeOverride, null);
    assert.equal((await admin.listPage(page)).items[0].geoCountryCode, "US");
    await assert.rejects(() => admin.update({ id: 1, geoCountryCodeOverride: "ZZ" }), { code: "BAD_REQUEST" });
    await assert.rejects(() => owner.update({ id: 1, geoCountryCodeOverride: "cn" }), { code: "FORBIDDEN" });

    await admin.update({ id: 1, geoCountryCodeOverride: " cn " });
    assert.equal((await db.getHostById(1))?.geoCountryCodeOverride, "CN");
    assert.equal((await db.getHostById(1))?.geoCountryCode, "US");
    await db.updateHost(1, { ...automatic, geoCountryCode: "JP", geoCountryName: "Japan", geoRegion: "Tokyo", geoEmoji: "🇯🇵" });
    await admin.update({ id: 1, name: "renamed" });
    for (const host of [
      (await admin.list()).find(host => host.id === 1),
      (await admin.listPage(page)).items[0],
      (await owner.options()).find(host => host.id === 1),
      await owner.getById({ id: 1 }),
      (await admin.mapPoints({ limit: 20 })).items[0],
    ]) {
      assert.equal(host?.geoCountryCode, "CN");
      assert.equal(host?.geoCountryName, "China");
      assert.equal(host?.geoRegion, null);
      assert.equal(host?.geoLocationApproximate, true);
    }
    assert.equal((await admin.getById({ id: 1 }))?.geoCountryCodeOverride, "CN");
    assert.equal(Object.hasOwn((await owner.getById({ id: 1 }))!, "geoCountryCodeOverride"), false);
    await admin.update({ id: 1, geoCountryCodeOverride: null });
    const cleared = (await admin.listPage(page)).items[0];
    assert.equal(cleared.geoCountryCode, "JP");
    assert.equal(cleared.geoRegion, "Tokyo");
    assert.equal(cleared.geoLatitudeMicro, automatic.geoLatitudeMicro);
    assert.equal(cleared.geoLocationApproximate, false);

    const created = await admin.create({ name: "manual-only", ip: "127.0.0.2", geoCountryCodeOverride: "sg" });
    const manual = await admin.getById({ id: created.id });
    assert.equal(manual?.geoCountryCode, "SG");
    assert.equal(manual?.geoLocationApproximate, true);
  } finally {
    await runtime.closeDatabase();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
