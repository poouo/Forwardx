// Run from the project root after pnpm build. No production database is used.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";

async function sample(mode) {
  const start = performance.now();
  const { getActiveRouter } = await import("../dist/app-runtime.js");
  const router = await getActiveRouter();
  const caller = router.createCaller({ user: { id: 1, role: "admin" }, req: { headers: {} }, res: {} });
  const info = await caller.system.publicInfo();
  const ready = performance.now();
  const catalog = JSON.parse(fs.readFileSync("dist/app-catalog.json", "utf8"));
  assert.equal(info.enabledApps.length, mode === "full" ? Object.keys(catalog).length : 0);
  assert.equal(Boolean(router._def.procedures["supportTickets.status"]), mode === "full");
  await Promise.all([
    caller.dashboard.stats(), caller.dashboard.trafficTotals(), caller.dashboard.userTraffic(),
    caller.dashboard.trafficSeries({ hours: 24, bucketMinutes: 60 }),
    caller.dashboard.trafficBreakdown({ hours: 24, limit: 30 }),
  ]);
  const dashboard = performance.now();
  global.gc();
  global.gc();
  const memory = process.memoryUsage();
  return {
    readyMs: ready - start, dashboardMs: dashboard - start,
    heapMiB: memory.heapUsed / 1048576, rssMiB: memory.rss / 1048576,
  };
}

function clientDependencies() {
  const manifest = JSON.parse(fs.readFileSync("client/dist/.vite/manifest.json", "utf8"));
  const visited = new Set();
  let raw = 0, gzip = 0;
  function walk(key) {
    if (visited.has(key)) return;
    visited.add(key);
    const item = manifest[key];
    if (item.file.endsWith(".js")) {
      const bytes = fs.readFileSync(path.join("client/dist", item.file));
      raw += bytes.length;
      gzip += gzipSync(bytes).length;
    }
    for (const dep of item.imports ?? []) walk(dep);
  }
  walk("index.html");
  walk("client/src/pages/Home.tsx");
  return { raw, gzip };
}

async function benchmark(directory) {
  console.log("Dashboard static JavaScript dependencies (bytes)", clientDependencies());
  const db = path.join(directory, "panel.sqlite");
  const config = path.join(directory, "database.json");
  fs.writeFileSync(config, JSON.stringify({ type: "sqlite", sqlite: { path: db } }));
  Object.assign(process.env, {
    DATABASE_CONFIG_PATH: config, DATABASE_TYPE: "sqlite", SQLITE_PATH: db,
    FORWARDX_LOG_DIR: directory, FORWARDX_SETUP_COMPLETE_MARKER: path.join(directory, ".setup-complete"),
    NODE_ENV: "test", JWT_SECRET: randomUUID(), FORWARDX_DEV_PANEL: "0",
  });
  const runtime = await import("../server/dbRuntime.ts");
  const schema = await import("../server/dbSchema.ts");
  const { setupRouter } = await import("../server/routers/setup.ts");
  const { appSetting, appIds, liteApps } = await import("../shared/panelApps.ts");
  const { setSetting } = await import("../server/repositories/settingsRepository.ts");
  const measurements = { lite: [], full: [] };
  try {
    await runtime.connectDatabase();
    await schema.ensureDatabaseSchema();
    await setupRouter.createCaller({ user: null }).createAdmin({ email: "admin@example.test", password: randomUUID() });
    for (let round = 0; round < 6; round++) {
      for (const mode of round % 2 ? ["full", "lite"] : ["lite", "full"]) {
        const state = mode === "lite" ? liteApps : { installed: appIds, enabled: appIds };
        await setSetting(appSetting, JSON.stringify(state));
        const child = spawnSync(process.execPath, ["--expose-gc", fileURLToPath(import.meta.url), "--sample", mode], {
          encoding: "utf8", timeout: 60000,
        });
        assert.equal(child.status, 0, child.stderr.slice(-1200));
        assert.doesNotMatch(child.stderr, /Cannot activate/);
        if (round) measurements[mode].push(JSON.parse(child.stdout.trim().split("\n").at(-1)));
      }
    }
  } finally {
    await runtime.closeDatabase();
  }
  const median = rows => Object.fromEntries(Object.keys(rows[0]).map(key => [
    key, Number(rows.map(r => r[key]).sort((a, b) => a - b)[2].toFixed(2)),
  ]));
  console.log("Five cold processes per mode after warmup. Router import through dashboard queries, post-GC memory.");
  console.table({ lite: median(measurements.lite), full: median(measurements.full) });
}

if (process.argv[2] === "--sample") {
  console.log(JSON.stringify(await sample(process.argv[3])));
} else {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "forwardx-benchmark-"));
  try { await benchmark(directory); }
  finally { fs.rmSync(directory, { recursive: true, force: true }); }
}
