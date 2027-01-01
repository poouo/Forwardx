import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("only missing tunnel credentials are provisioned and all peers use the committed value", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "forwardx-tunnel-credentials-"));
  const databasePath = path.join(directory, "tunnel-credentials.db");
  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";

    const moduleUrl = (file) => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(moduleUrl("server/dbRuntime.ts"));
    const schema = await import(moduleUrl("server/dbSchema.ts"));
    const tunnelRepo = await import(moduleUrl("server/repositories/tunnelRepository.ts"));
    const q = (name) => '"' + name + '"';
    const insert = async (table, columns, values) => {
      await runtime.executeRaw(
        "INSERT INTO " + q(table) + " (" + columns.map(q).join(", ") + ") VALUES (" + values.map(() => "?").join(", ") + ")",
        values,
      );
    };

    try {
      await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.FORWARDX_TEST_DB } });
      await schema.ensureDatabaseSchema();
      const utils = await import(moduleUrl("server/agentRouteUtils.ts"));
      assert.throws(() => utils.tunnelSecretSeed({ id: 1 }), /credentials unavailable/);
      for (const id of [1, 2, 3]) {
        await insert("hosts", ["id","name","ip","hostType","userId"], [id,"host-" + id,"198.51.100." + id,"slave",1]);
      }
      const add = async (id, secret, mode="forwardx", enabled=1) => {
        await insert("tunnels", ["id","name","entryHostId","exitHostId","mode","listenPort","userId","isEnabled","isRunning","secret"],
          [id, "legacy-" + id, 1, 2, mode, 21000 + id, 1, enabled, 1, secret]);
        await insert("forward_rules", ["id","hostId","name","forwardType","protocol","tunnelId","sourcePort","targetIp","targetPort","userId","isEnabled","isRunning"],
          [id, 1, "rule-" + id, "gost", "tcp", id, 25000 + id, "203.0.113.20", 443, 1, enabled, 1]);
      };
      const existing = " existing-value ";
      await add(1, existing);
      await add(2, null);
      await add(3, " \t\r\n");
      await add(4, "", "nginx");
      await add(5, "", "forwardx", 0);
      const state = await import(moduleUrl("server/tunnelRuntimeStatus.ts"));
      for (const id of [1, 2, 3, 4, 5]) state.recordTunnelRuntimeHostStatus(id, 2, true);
      const before = await tunnelRepo.getTunnelById(1);
      assert.equal(await tunnelRepo.provisionMissingTunnelSecrets(), 4);
      assert.equal(await tunnelRepo.provisionMissingTunnelSecrets(), 0);
      assert.deepEqual(await tunnelRepo.getTunnelById(1), before);
      const entry = await tunnelRepo.getTunnelsByHost(1);
      const exit = await tunnelRepo.getTunnelsByHost(2);
      assert.equal(entry.length, 5);
      assert.deepEqual(entry, exit);
      assert.equal(new Set(entry.map(utils.tunnelSecretSeed)).size, 5);
      for (const row of entry) {
        if (row.id === 1) assert.equal(utils.tunnelSecretSeed(row), existing);
        else assert.match(utils.tunnelSecretSeed(row), /^[0-9a-f]{64}$/);
        assert.equal(state.isTunnelRuntimeHostReady(row.id, 2), ![2, 3].includes(row.id));
        assert.equal(state.getTunnelRuntimeGeneration(row.id), [2, 3].includes(row.id) ? 1 : 0);
        assert.equal(row.listenPort, 21000 + row.id);
        assert.equal(Boolean(row.isEnabled), row.id !== 5);
        assert.equal(Boolean(row.isRunning), ![2, 3].includes(row.id));
        const rule = (await runtime.queryRaw('SELECT * FROM "forward_rules" WHERE "id" = ?', [row.id]))[0];
        assert.equal(rule.sourcePort, 25000 + row.id);
        assert.equal(Boolean(rule.isEnabled), row.id !== 5);
        assert.equal(Boolean(rule.isRunning), ![2, 3].includes(row.id));
        assert.equal(Boolean(rule.pendingDelete), false);
      }
      await assert.rejects(tunnelRepo.updateTunnel(1, {secret:""}), /Cannot clear/);
      // A restored pre-migration row may first be seen by either end.
      await add(6, null);
      await insert("tunnel_hops", ["tunnelId", "hostId", "seq", "listenPort"], [6, 3, 1, 21999]);
      await tunnelRepo.getTunnelsByHost(1);
      assert.equal((await tunnelRepo.getTunnelById(6)).secret, null, "passive reads cannot start a rotation");
      const peers = await Promise.all([1, 2, 3].map(id => tunnelRepo.getTunnelsByHost(id, { ensureCredentials: true })));
      const seeds = peers.map(rows => utils.tunnelSecretSeed(rows.find(row => row.id === 6)));
      assert.equal(new Set(seeds).size,1);
      assert.equal(seeds[0],(await tunnelRepo.getTunnelById(6)).secret);
      const created = await tunnelRepo.createTunnel({name:"new",entryHostId:1,exitHostId:2,mode:"forwardx",listenPort:23000,userId:1});
      assert.match((await tunnelRepo.getTunnelById(created)).secret, /^[0-9a-f]{64}$/);
    } finally {
      await runtime.closeDatabase();
    }
  `;
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_TYPE: "sqlite", FORWARDX_TEST_DB: databasePath },
    encoding: "utf8",
    timeout: 60_000,
  });
  fs.rmSync(directory, { recursive: true, force: true });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});
