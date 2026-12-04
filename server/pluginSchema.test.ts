import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

process.env.DATABASE_TYPE = "sqlite";

test("plugin trust and third-party store schema migrate on an existing database", async () => {
  const sqlite = new Database(":memory:");
  try {
    sqlite.exec(`
      CREATE TABLE plugins (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pluginId TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        version TEXT NOT NULL DEFAULT '0.0.0',
        manifestJson TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'disabled',
        installedAt INTEGER NOT NULL DEFAULT (unixepoch()),
        updatedAt INTEGER NOT NULL DEFAULT (unixepoch())
      );
    `);

    await (await import("./dbSchema")).ensureDatabaseSchema(sqlite);

    const pluginColumns = sqlite.prepare("PRAGMA table_info(plugins)").all() as Array<{ name: string }>;
    const sourceTable = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'plugin_store_sources'").get();
    const sourceColumns = sqlite.prepare("PRAGMA table_info(plugin_store_sources)").all() as Array<{ name: string }>;

    assert.equal(pluginColumns.some((column) => column.name === "trusted"), true);
    assert.ok(sourceTable);
    assert.equal(sourceColumns.some((column) => column.name === "itemsJson"), true);
    assert.equal(sourceColumns.some((column) => column.name === "lastSyncedAt"), true);
  } finally {
    sqlite.close();
  }
});

test("the Crisp plugin installs from the official store and exposes only configured chat settings", async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "forwardx-crisp-plugin-"));
  const databasePath = path.join(directory, "plugin.sqlite");
  process.env.DATABASE_TYPE = "sqlite";
  process.env.SQLITE_PATH = databasePath;
  process.env.DATABASE_CONFIG_PATH = path.join(directory, "database.json");
  process.env.FORWARDX_LOG_DIR = path.join(directory, "logs");
  const runtime = await import("./dbRuntime");
  try {
    await runtime.connectDatabase({ type: "sqlite", sqlite: { path: databasePath } });
    await (await import("./dbSchema")).ensureDatabaseSchema();
    const { pluginsRouter } = await import("./routers/plugins");
    const { crispChatUrl } = await import("../shared/crispSupport");
    const { setSetting } = await import("./repositories/settingsRepository");
    t.mock.method(globalThis, "fetch", async () => new Response('{"items":[]}'));
    const caller = (user: object | null) => pluginsRouter.createCaller({ user, req: { headers: {} }, res: {} } as any);
    const admin = caller({ id: 1, role: "admin" });
    const visitor = caller({ id: 2, role: "user" });
    const pluginId = "crisp-support";
    assert.ok((await admin.store()).some(item => item.id === pluginId && item.official));
    assert.equal((await admin.installFromStore({ id: pluginId }))?.status, "disabled");
    await setSetting("pluginsEnabled", "true");
    assert.equal(await visitor.crispSupport(), null);
    await admin.setEnabled({ pluginId, enabled: true });
    assert.equal(await visitor.crispSupport(), null);
    await assert.rejects(() => caller(null).crispSupport(), { code: "UNAUTHORIZED" });
    await assert.rejects(() => admin.saveSettings({ pluginId, values: { websiteid: "https://example.test" } }), /Crisp Website ID/);
    const websiteId = "a2180e76-ec05-4e13-8a5d-457d148f02ff";
    await admin.saveSettings({ pluginId, values: { websiteid: ` ${websiteId.toUpperCase()} `, dock: "left" } });
    assert.deepEqual(await visitor.crispSupport(), { websiteId, dock: "left" });
    const url = new URL(crispChatUrl(websiteId, "zh-CN"));
    assert.equal(url.origin, "https://go.crisp.chat");
    assert.deepEqual([...url.searchParams.keys()], ["website_id", "locale"]);
    await setSetting("pluginsEnabled", "false");
    assert.equal(await visitor.crispSupport(), null);
    await setSetting("pluginsEnabled", "true");
    await admin.setEnabled({ pluginId, enabled: false });
    assert.equal(await visitor.crispSupport(), null);
  } finally {
    await runtime.closeDatabase();
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    await fs.rm(directory, { recursive: true, force: true });
  }
});
