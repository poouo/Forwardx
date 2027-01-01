import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

function runSetupFlow(body: string) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "forwardx-setup-flow-"));
  const databasePath = path.join(directory, "forwardx.db");
  const configPath = path.join(directory, "database.json");
  fs.writeFileSync(configPath, JSON.stringify({ type: "sqlite", sqlite: { path: databasePath } }));

  const script = String.raw`
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import path from "node:path";
    import { pathToFileURL } from "node:url";
    const url = (file) => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(url("server/dbRuntime.ts"));
    const schema = await import(url("server/dbSchema.ts"));
    const db = await import(url("server/db.ts"));
    const migration = await import(url("server/migration.ts"));
    const users = await import(url("server/repositories/userRepository.ts"));
    const taskLocks = await import(url("server/keyedTaskLock.ts"));
    const { setupRouter, friendlyDatabaseError } = await import(url("server/routers/setup.ts"));
    try {
      await runtime.connectDatabase();
      await schema.ensureDatabaseSchema();
      const caller = setupRouter.createCaller({ user: null });
      ${body}
    } finally {
      await runtime.closeDatabase();
    }
  `;

  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DATABASE_CONFIG_PATH: configPath,
      SQLITE_PATH: databasePath,
      JWT_SECRET: "setup-flow-test-secret",
      NODE_ENV: "test",
      FORWARDX_TEST_DIRECTORY: directory,
    },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
}

test("setup status shares table counts, expires them, and invalidates on reconnect or setup writes", () => {
  runSetupFlow(String.raw`
    const sqlite = runtime.getSqlite();
    const originalPrepare = sqlite.prepare;
    const originalNow = Date.now;
    let now = originalNow();
    let fullCounts = 0;
    sqlite.prepare = function(sql, ...args) {
      if (/^SELECT COUNT\(\*\) AS "count" FROM "[^"]+"$/i.test(sql)) fullCounts++;
      return originalPrepare.call(this, sql, ...args);
    };
    Date.now = () => now;
    try {
      const first = await Promise.all(Array.from({ length: 8 }, () => caller.status()));
      const tables = schema.MIGRATION_TABLES.length;
      assert.equal(fullCounts, tables, "concurrent setup polls must share one table-count pass");
      assert.deepEqual(first[0].existingData, first[7].existingData);
      for (let index = 0; index < 5; index++) await caller.status();
      assert.equal(fullCounts, tables, "3-second polls must reuse recent counts");
      now += 60_001;
      await caller.status();
      assert.equal(fullCounts, tables * 2, "expired counts must refresh");

      await caller.testDatabase({ type: "sqlite", sqlite: { path: process.env.SQLITE_PATH } });
      await caller.status();
      assert.equal(fullCounts, tables * 3, "setup operations must invalidate the summary");
    } finally {
      Date.now = originalNow;
      sqlite.prepare = originalPrepare;
    }
    await runtime.reconnectDatabase();
    const reconnected = runtime.getSqlite();
    const prepareAfterReconnect = reconnected.prepare;
    reconnected.prepare = function(sql, ...args) {
      if (/^SELECT COUNT\(\*\) AS "count" FROM "[^"]+"$/i.test(sql)) fullCounts++;
      return prepareAfterReconnect.call(this, sql, ...args);
    };
    try {
      await caller.status();
      assert.equal(fullCounts, schema.MIGRATION_TABLES.length * 4, "new database handles must not reuse old summaries");
    } finally { reconnected.prepare = prepareAfterReconnect; }
  `);
});

test("setup localizes unsupported MySQL versions and host authorization through driver wrappers", () => {
  runSetupFlow(String.raw`
    for (const version of ["5.7.44", "5.7.44-log", "8.0.12-ubuntu"]) {
      let actual;
      await assert.rejects(runtime.assertSupportedMysqlServer(async () => [[{ version }]]), error => {
        actual = error;
        return true;
      });
      const expected = "当前 MySQL " + version.match(/\d+\.\d+\.\d+/)[0] + " 版本过低，请升级到 8.0.13 及以上。";
      assert.equal(friendlyDatabaseError(actual), expected);
      assert.equal(friendlyDatabaseError(new Error("connection wrapper", { cause: actual })), expected);
      assert.equal(friendlyDatabaseError(new AggregateError([actual])), expected);
    }
    assert.match(friendlyDatabaseError(new Error("Unsupported MySQL server version unknown. ForwardX requires MySQL 8.0.13 or later.")), /无法识别.*8\.0\.13/);
    const sensitive = "Host '172.27.0.2' is not allowed to connect to this MySQL server password=private-secret SQL=private-query";
    for (const error of [
      Object.assign(new Error(sensitive), { code: "ER_HOST_NOT_PRIVILEGED" }),
      { errno: 1130, sqlMessage: sensitive },
      new Error(sensitive),
      new Error("driver wrapper", { cause: { errno: 1130, sqlMessage: sensitive } }),
      new AggregateError([{ code: "ER_HOST_NOT_PRIVILEGED", message: sensitive }]),
    ]) {
      const message = friendlyDatabaseError(error);
      assert.match(message, /MySQL 未授权.*容器网段/);
      assert.match(message, /Host.*实际来源 IP.*受限网段/);
      assert.doesNotMatch(message, /172\.27|private-secret|private-query|is not allowed/);
    }
    assert.match(friendlyDatabaseError({ errno: 1129 }), /封禁/);
    assert.match(friendlyDatabaseError(Object.assign(new Error("lookup failed"), { code: "ENOTFOUND", hostname: "mysql-internal" })), /无法解析数据库地址 mysql-internal/);
    assert.match(friendlyDatabaseError(new Error("connect ECONNREFUSED")), /连接被拒绝/);
    assert.match(friendlyDatabaseError(new Error("connect ETIMEDOUT")), /连接超时/);
    assert.match(friendlyDatabaseError(new Error("Access denied for user")), /账号或密码验证失败/);
    const cycle = new Error("unclassified failure"); cycle.cause = cycle;
    assert.equal(friendlyDatabaseError(cycle), "unclassified failure");
    assert.equal(friendlyDatabaseError("unclassified string"), "unclassified string");
  `);
});

test("setup test/save endpoints return localized DB errors without persisting failed config or bypassing locks", () => {
  runSetupFlow(String.raw`
    const mysql = (await import("mysql2/promise")).default;
    const originalCreatePool = mysql.createPool;
    const originalConfig = fs.readFileSync(process.env.DATABASE_CONFIG_PATH, "utf8");
    const input = { host: "fake-mysql", port: 3306, user: "test", password: "private-secret", database: "forwardx", ssl: false };
    const methods = [
      () => caller.testDatabase({ type: "mysql", mysql: input }),
      () => caller.saveDatabase({ type: "mysql", mysql: input }),
      () => caller.testMysql(input),
      () => caller.saveMysql(input),
    ];
    let closed = 0;
    try {
      mysql.createPool = () => ({
        getConnection: async () => ({
          async query() { return [[{ version: "5.7.44" }]]; },
          release() {}, destroy() {},
        }),
        async end() { closed++; },
      });
      for (const call of methods) {
        await assert.rejects(call, error => {
          assert.equal(error.code, "BAD_REQUEST");
          assert.equal(error.message, "当前 MySQL 5.7.44 版本过低，请升级到 8.0.13 及以上。");
          return true;
        });
      }
      assert.equal(closed, 4, "failed version checks close every test connection");
      mysql.createPool = () => { throw Object.assign(new Error("Host '172.27.0.2' is not allowed to connect to this MySQL server private-secret"), { code: "ER_HOST_NOT_PRIVILEGED", errno: 1130 }); };
      for (const call of methods) {
        await assert.rejects(call, error => {
          assert.equal(error.code, "BAD_REQUEST");
          assert.match(error.message, /MySQL 未授权.*容器网段/);
          assert.doesNotMatch(error.message, /172\.27|private-secret/);
          return true;
        });
      }
      assert.equal(fs.readFileSync(process.env.DATABASE_CONFIG_PATH, "utf8"), originalConfig);
      await caller.createAdmin({ email: "admin@example.com", password: "safe-password" });
      for (const call of methods) await assert.rejects(call, /SETUP_LOCKED/);
    } finally {
      mysql.createPool = originalCreatePool;
    }
  `);
});

test("fresh setup is lite and an upgrade preserves existing features without rewriting business data", () => {
  runSetupFlow(String.raw`
    await caller.createAdmin({ email: "owner@example.test", password: "test-password-123" });
    const { appRouter } = await import(url("server/routers.ts"));
    const { appSetting, appIds } = await import(url("shared/panelApps.ts"));
    const { needsCommerceMaintenance } = await import(url("server/panelApps.ts"));
    assert.equal(await needsCommerceMaintenance(), false);
    const settings = await import(url("server/repositories/settingsRepository.ts"));
    const ctx = { user: { id: 1, role: "admin" }, req: { headers: {} }, res: {} };
    const admin = appRouter.createCaller(ctx);
    assert.deepEqual((await admin.system.publicInfo()).enabledApps, []);
    await assert.rejects(admin.supportTickets.status(), { code: "NOT_FOUND" });
    await assert.rejects(admin.operations.reportSettings(), { code: "NOT_FOUND" });
    await assert.rejects(admin.payment.getConfig(), { code: "NOT_FOUND" });
    await assert.rejects(admin.plans.storeStatus(), { code: "NOT_FOUND" });
    await assert.rejects(appRouter.createCaller({ ...ctx, user: { id: 2, role: "user" } }).apps.list(), { code: "FORBIDDEN" });
    if (fs.existsSync("dist/app-catalog.json")) {
      const { serveAppAssets } = await import(url("server/appPackages.ts"));
      const express = (await import("express")).default;
      const app = express();
      serveAppAssets(app);
      const http = await new Promise(resolve => {
        const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
      });
      http.unref();
      const catalog = (await admin.apps.list()).packages;
      const getPage = id => fetch("http://127.0.0.1:" + http.address().port + "/" + catalog.find(p => p.id === id).files[0]);
      assert.equal((await getPage("tickets")).status, 404);
      const pack = await admin.apps.offline("tickets");
      await assert.rejects(admin.apps.change({ id: "tickets", action: "install", data: "AA==" }));
      assert.deepEqual((await admin.system.publicInfo()).enabledApps, []);
      await admin.apps.change({ id: "tickets", action: "install", data: pack.data });
      await settings.setSettings({ supportTicketsEnabled: "true" });
      await runtime.reconnectDatabase();
      assert.deepEqual((await admin.system.publicInfo()).enabledApps, ["tickets"]);
      assert.ok(await admin.supportTickets.status());
      const response = await getPage("tickets");
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type"), /javascript/);
      assert.ok((await response.text()).length > 100);
      assert.equal((await getPage("commerce")).status, 404);
      await admin.apps.change({ id: "tickets", action: "disable" });
      await assert.rejects(admin.supportTickets.status(), { code: "NOT_FOUND" });
      await admin.apps.change({ id: "tickets", action: "uninstall" });
      assert.equal(await settings.getSetting("supportTicketsEnabled"), "true");
      assert.equal((await getPage("tickets")).status, 404);
      await admin.apps.change({ id: "commerce", action: "install", local: true });
      await admin.apps.change({ id: "commerce", action: "uninstall" });
      assert.equal(await needsCommerceMaintenance(), true);
      http.close();
    }
    // Old databases may also have setupDataChoice=new-panel.
    await runtime.executeRaw('DELETE FROM "system_settings" WHERE "key" = ?', [appSetting]);
    await settings.setSettings({ setupDataChoice: "new-panel", sidebarMenu: '{"operations":false}', storeEnabled: "true" });
    await runtime.reconnectDatabase();
    assert.deepEqual((await admin.system.publicInfo()).enabledApps, [...appIds]);
    assert.equal((await admin.system.publicInfo()).sidebarMenu.operations, false);
    assert.ok(await admin.plans.storeStatus());
    assert.equal(await settings.getSetting(appSetting), null);
    assert.equal(await settings.getSetting("storeEnabled"), "true");
  `);
});

test("uninstalled apps can be downloaded and restored when the official market has a different build", {
  skip: !fs.existsSync("dist/app-catalog.json"),
}, () => {
  runSetupFlow(String.raw`
    await caller.createAdmin({ email: "market@example.test", password: "test-password-123" });
    const { appRouter } = await import(url("server/routers.ts"));
    const { marketListing } = await import(url("server/market.ts"));
    const { officialIndex } = await import(url("server/marketIndex.ts"));
    const admin = appRouter.createCaller({ user: { id: 1, role: "admin" }, req: { headers: {} }, res: {} });
    const id = "commerce";
    await admin.apps.change({ id, action: "install", local: true });
    await admin.apps.change({ id, action: "uninstall" });
    const [third] = await admin.market.save({ name: "Example", url: "https://example.org/market.json" });
    const stale = officialIndex(id => ({ name: id + ".fxmod", sha256: "0".repeat(64) }));
    await marketListing("all", true, async () => Buffer.from(JSON.stringify(stale)));
    const [official, custom] = await admin.market.list("all");
    assert.equal(custom.id, third.id);
    assert.ok(custom.modules.length && custom.modules.every(m => !m.compatible && !m.localFallback));
    await assert.rejects(admin.apps.change({ id, action: "install", market: custom.modules.find(m => m.id === id).selection }), /与当前构建不匹配/);
    assert.equal(official.fallback, false);
    assert.equal(official.modules.length, stale.modules.length);
    assert.ok(official.modules.every(m => m.compatible && m.localFallback));
    const market = official.modules.find(m => m.id === id).selection;
    const download = await admin.market.download({ ...market, kind: "module", id });
    const offline = await admin.apps.offline(id);
    assert.equal(download.filename, offline.name);
    assert.equal(download.data, offline.data);
    await admin.apps.change({ id, action: "install", market });
    const restored = await admin.apps.list();
    assert.deepEqual(restored.enabled, [id]);
    assert.equal(restored.packages.find(m => m.id === id).origin, "本机离线源");
    assert.ok(await admin.plans.storeStatus());
  `);
});

test("fresh setup can install selected apps and their dependencies during admin creation", () => {
  runSetupFlow(String.raw`
    await caller.createAdmin({
      email: "selected-apps@example.test",
      password: "test-password-123",
      apps: ["payments", "operations", "tickets"],
    });
    const { appSetting } = await import(url("shared/panelApps.ts"));
    const settings = await import(url("server/repositories/settingsRepository.ts"));
    assert.deepEqual(JSON.parse(await settings.getSetting(appSetting)), {
      installed: ["commerce", "payments", "operations", "tickets"],
      enabled: ["commerce", "payments", "operations", "tickets"],
    });
    assert.equal(await settings.getSetting("panelCommerceUnusedV1"), "false");
  `);
});

test("packaged services install and unload on a lite server without compatibility files", {
  skip: !fs.existsSync("dist/app-runtime.js"),
}, () => {
  runSetupFlow(String.raw`
    await caller.createAdmin({ email: "apps@example.test", password: "test-password-123" });
    process.env.FORWARDX_DEV_PANEL = "1";
    const sandbox = fs.mkdtempSync(path.resolve("dist", "test-lite-"));
    const dist = path.join(sandbox, "dist");
    fs.mkdirSync(dist);
    try {
      for (const file of fs.readdirSync("dist")) {
        if (file.endsWith(".js") || file === "app-catalog.json") fs.copyFileSync(path.join("dist", file), path.join(dist, file));
      }
      const { getActiveRouter } = await import(pathToFileURL(path.join(dist, "app-runtime.js")).href);
      const ctx = { user: { id: 1, role: "admin" }, req: { headers: {} }, res: {} };
      const core = await getActiveRouter("auth.me");
      assert.equal(await core.createCaller({ ...ctx, user: null }).auth.me(), null);
      assert.equal(await getActiveRouter("auth.me,apps.list"), core);
      assert.notEqual(await getActiveRouter("auth.me,payment.availableMethods"), core);
      await assert.rejects(core.createCaller(ctx).system.listAiModels(), { code: "NOT_FOUND" });
      const current = async () => (await getActiveRouter()).createCaller(ctx);
      const initial = await current();
      const { installed, packages } = await initial.apps.list();
      assert.deepEqual(installed, []);
      const paths = {
        commerce: "plans.storeStatus", payments: "payment.getConfig", operations: "operations.reportSettings",
        tickets: "supportTickets.status", announcements: "announcements.list", affiliates: "affiliates.registrationStatus",
        lookingGlass: "lookingGlass.hosts", messaging: "telegram.status",
      };
      const invoke = async id => {
        const [group, endpoint] = paths[id].split(".");
        return (await current())[group][endpoint]();
      };
      assert.equal(packages.length, Object.keys(paths).length);
      for (const pack of packages) {
        assert.equal(pack.offline, false);
        assert.equal(pack.available, false);
        await assert.rejects(invoke(pack.id), { code: "NOT_FOUND" });
        const data = fs.readFileSync(path.join("dist/app-compat", pack.name)).toString("base64");
        await initial.apps.change({ id: pack.id, action: "install", data });
        await invoke(pack.id);
        assert.equal(await getActiveRouter("auth.me,apps.list"), core);
        assert.equal(await getActiveRouter("auth.me," + paths[pack.id]), await getActiveRouter());
      }
      await assert.rejects(initial.apps.change({ id: "commerce", action: "uninstall" }));
      const previous = await current();
      const oldCopy = path.join(process.env.FORWARDX_TEST_DIRECTORY, "panel-apps", "tickets-" + "0".repeat(64) + ".fxmod");
      fs.writeFileSync(oldCopy, "obsolete");
      for (const pack of packages.reverse()) {
        await initial.apps.change({ id: pack.id, action: "uninstall" });
        await assert.rejects(invoke(pack.id), { code: "NOT_FOUND" });
        assert.equal((await initial.apps.list()).packages.find(item => item.id === pack.id).available, false);
      }
      assert.equal(fs.existsSync(oldCopy), false);
      await assert.rejects(previous.supportTickets.status(), { code: "NOT_FOUND" });
      assert.deepEqual(await (await current()).payment.availableMethods(), []);
      assert.deepEqual((await initial.apps.list()).installed, []);
      // Restore a pre-module database with the compatibility archive, offline.
      await runtime.executeRaw('DELETE FROM "system_settings" WHERE "key" = ?', ["panelAppsV1"]);
      const upgraded = await import(url("dist/app-runtime.js"));
      const restored = (await upgraded.getActiveRouter()).createCaller(ctx);
      assert.equal((await restored.apps.list()).legacy, true);
      for (const [group, endpoint] of Object.values(paths).map(value => value.split("."))) {
        await restored[group][endpoint]();
      }
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  `);
});

test("initial admin email login is case-insensitive and an existing admin always completes setup", () => {
  runSetupFlow(String.raw`
    assert.equal((await caller.status()).defaultDatabaseType, runtime.getSchemaDialect());
    await caller.createAdmin({
      email: "Admin@Example.COM",
      password: " correct-horse-123 ",
      name: "Admin",
    });
    const stored = (await runtime.queryRaw('SELECT "id", "username", "role" FROM "users"'))[0];
    assert.equal(stored.username, "admin@example.com");
    assert.ok(await users.authenticateUser("ADMIN@example.com", " correct-horse-123 "));
    assert.equal(await users.authenticateUser("admin@example.com", "correct-horse-123"), null);
    await runtime.executeRaw('UPDATE "users" SET "email" = ? WHERE "id" = ?', ["owner@example.net", stored.id]);
    assert.ok(await users.authenticateUser("OWNER@EXAMPLE.NET", " correct-horse-123 "));

    await runtime.executeRaw(
      'INSERT INTO "hosts" ("name", "ip", "hostType", "userId") VALUES (?, ?, ?, ?)',
      ["legacy-host", "127.0.0.1", "slave", stored.id],
    );
    await runtime.executeRaw('DELETE FROM "system_settings" WHERE "key" = ?', ["setupDataChoice"]);
    const status = await caller.status();
    assert.equal(status.hasAdmin, true);
    assert.equal(status.setupComplete, true);
  `);
});

test("a fresh setup exposes its schema default and becomes ready after a real dialect-switch process restart", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "forwardx-setup-restart-"));
  const env = {
    ...process.env,
    DATABASE_CONFIG_PATH: path.join(directory, "database.json"),
    MYSQL_CONFIG_PATH: path.join(directory, "legacy-mysql.json"),
    SQLITE_PATH: path.join(directory, "forwardx.db"),
    DATABASE_TYPE: "", DB_TYPE: "", MYSQL_URL: "", MYSQL_HOST: "",
    POSTGRES_URL: "", POSTGRESQL_URL: "", PG_URL: "",
    POSTGRES_HOST: "", POSTGRESQL_HOST: "", PGHOST: "",
    JWT_SECRET: "setup-restart-test-only-secret", NODE_ENV: "test", FORWARDX_DEV_PANEL: "0",
  };
  const bootstrap = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";
    const url = file => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(url("server/dbRuntime.ts"));
    const { setupRouter } = await import(url("server/routers/setup.ts"));
    const caller = setupRouter.createCaller({ user: null });
  `;
  const phases = [String.raw`
    const initial = await caller.status();
    assert.equal(initial.databaseConfigured, false);
    assert.equal(initial.defaultDatabaseType, runtime.getSchemaDialect());
    assert.equal(initial.defaultDatabaseType, "mysql");
    const result = await caller.saveDatabase({ type: "sqlite", sqlite: { path: process.env.SQLITE_PATH } });
    assert.equal(result.needsRestart, true);
    assert.equal(result.databaseConfigured, true);
    assert.equal(result.databaseConnected, false);
    assert.equal(result.schemaReady, false);
    assert.equal(runtime.readDatabaseConfig().type, "sqlite");
  `, String.raw`
    try {
      const ready = await caller.status();
      assert.equal(ready.defaultDatabaseType, "sqlite");
      assert.equal(ready.databaseConfigured, true);
      assert.equal(ready.databaseConnected, true);
      assert.equal(ready.schemaReady, true);
      assert.equal(ready.needsRestart, false);
      assert.equal(ready.config.type, "sqlite");
      assert.equal(ready.setupComplete, false);
    } finally { await runtime.closeDatabase(); }
  `];
  for (const phase of phases) {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", bootstrap + phase], { cwd: process.cwd(), env, encoding: "utf8", timeout: 30_000 });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  }
});

test("a stale local marker stays locked until local recovery and concurrent setup creates one admin", () => {
  runSetupFlow(String.raw`
    const marker = path.join(process.env.FORWARDX_TEST_DIRECTORY, ".setup-complete");
    fs.writeFileSync(marker, "legacy\n");
    const lockedStatus = await caller.status();
    assert.equal(lockedStatus.setupLocked, true);
    assert.equal(lockedStatus.hasExistingData, false);
    assert.equal(lockedStatus.existingData, null);
    assert.equal(lockedStatus.setupDataChoice, null);
    assert.equal(lockedStatus.config, null);
    assert.equal(lockedStatus.defaultSqlitePath, "");
    assert.equal(lockedStatus.error, null);
    const localAdminStatus = await setupRouter.createCaller({ user: { role: "admin" } }).status();
    assert.notEqual(localAdminStatus.config, null);
    assert.notEqual(localAdminStatus.defaultSqlitePath, "");
    await assert.rejects(
      caller.createAdmin({ email: "Blocked@Example.com", password: "blocked-password", name: "Blocked" }),
      /SETUP_LOCKED/,
    );
    assert.equal((await runtime.queryRaw('SELECT COUNT(*) AS "count" FROM "users"'))[0].count, 0);

    fs.unlinkSync(marker);
    await assert.rejects(
      caller.createAdmin({ email: "Spaces@Example.com", password: "        ", name: "Spaces" }),
      /请输入管理员密码/,
    );
    const attempts = await Promise.allSettled([
      caller.createAdmin({ email: "First@Example.com", password: "first-password", name: "First" }),
      caller.createAdmin({ email: "Second@Example.com", password: "second-password", name: "Second" }),
    ]);
    assert.equal(attempts.filter((item) => item.status === "fulfilled").length, 1);
    assert.equal(attempts.filter((item) => item.status === "rejected").length, 1);
    const count = (await runtime.queryRaw('SELECT COUNT(*) AS "count" FROM "users" WHERE "role" = ?', ["admin"]))[0].count;
    assert.equal(count, 1);
    assert.equal(await db.getSetting("setupDataChoice"), "new-panel");
  `);
});

test("concurrent admin creation prevents a stale setup reset from deleting the new account", () => {
  runSetupFlow(String.raw`
    const lockKey = "panel-setup-write";
    let releaseGate;
    const gate = new Promise((resolve) => { releaseGate = resolve; });
    const blocker = taskLocks.withKeyedTaskLock(lockKey, () => gate);
    const waitForDepth = async (expected) => {
      for (let attempt = 0; attempt < 100 && taskLocks.keyedTaskDepth(lockKey) < expected; attempt += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      if (taskLocks.keyedTaskDepth(lockKey) < expected) {
        releaseGate();
        throw new Error('setup request did not enter the shared lock');
      }
    };

    const createdPromise = caller.createAdmin({ email: "Winner@Example.com", password: "winner-password", name: "Winner" });
    await waitForDepth(2);
    const resetPromise = caller.resetExistingData();
    await waitForDepth(3);
    releaseGate();
    await blocker;
    const [created, reset] = await Promise.allSettled([createdPromise, resetPromise]);
    assert.equal(created.status, "fulfilled");
    assert.equal(reset.status, "rejected");
    assert.match(String(reset.status === "rejected" ? reset.reason?.message : ""), /SETUP_LOCKED/);
    const admins = await runtime.queryRaw('SELECT "username" FROM "users" WHERE "role" = ?', ["admin"]);
    assert.deepEqual(admins.map((row) => row.username), ["winner@example.com"]);
    assert.equal(await db.getSetting("setupDataChoice"), "new-panel");
    assert.equal(fs.existsSync(path.join(process.env.FORWARDX_TEST_DIRECTORY, ".setup-complete")), true);
  `);
});

test("an active panel migration keeps setup open after administrator rows arrive", () => {
  runSetupFlow(String.raw`
    const http = await import("node:http");
    const os = await import("node:os");
    // Prefer a LAN address over a VPN benchmark-range adapter on developer machines.
    const addresses = Object.values(os.networkInterfaces()).flat()
      .filter(entry => entry?.family === "IPv4" && !entry.internal);
    const localAddress = (addresses.find(entry => /^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(entry.address))
      ?? addresses[0])?.address;
    assert.ok(localAddress, "a non-loopback IPv4 address is required for the migration test");
    let finishRequest = () => {};
    let markRequestSeen;
    const requestSeen = new Promise((resolve) => { markRequestSeen = resolve; });
    const server = http.createServer((_request, response) => {
      finishRequest = () => {
        if (response.writableEnded) return;
        response.statusCode = 503;
        response.end("migration test finished");
      };
      markRequestSeen();
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "0.0.0.0", resolve);
    });
    try {
      const address = server.address();
      assert.ok(address && typeof address === "object");
      const job = await caller.startMigration({
        oldPanelUrl: "http://" + localAddress + ":" + address.port,
        migrationCode: "migration-test-code",
        targetPanelUrl: "http://127.0.0.1:9810",
        dataScope: "essential",
      });
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("migration request was not received")), 3000);
        requestSeen.then(() => {
          clearTimeout(timer);
          resolve();
        }, reject);
      });
      await db.createInitialAdmin({ email: "Migrated@Example.com", password: "migrated-password", name: "Migrated" });
      const status = await caller.status();
      assert.equal(status.hasAdmin, true);
      assert.equal(status.setupComplete, false);

      finishRequest();
      for (let attempt = 0; attempt < 100 && migration.getMigrationJob(job.id)?.status !== "failed"; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(migration.getMigrationJob(job.id)?.status, "failed");
    } finally {
      finishRequest();
      await new Promise((resolve) => server.close(resolve));
    }
  `);
});
