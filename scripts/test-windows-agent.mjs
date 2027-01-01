// Run on a Windows worker after packaging. No administrator privileges or service install.
import { spawn } from "node:child_process";
import { once } from "node:events";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import net from "node:net";
import dgram from "node:dgram";
import express from "express";
import { setTimeout as delay } from "node:timers/promises";

const dir = mkdtempSync(path.join(tmpdir(), "forwardx-win-e2e-"));
Object.assign(process.env, { JWT_SECRET: randomBytes(32).toString("hex"), DATABASE_TYPE: "sqlite", SQLITE_PATH: path.join(dir, "test.db"),
  DATABASE_CONFIG_PATH: path.join(dir, "database.json"), FORWARDX_LOG_DIR: path.join(dir, "logs") });
const db = await import("../server/dbRuntime.ts");
const app = express();
const panel = app.listen(0, "127.0.0.1");
const tcp = net.createServer(socket => socket.pipe(socket));
const udp = dgram.createSocket("udp4");
const client = dgram.createSocket("udp4");
const executable = path.resolve(process.argv[2] || "dist/agent/forwardx-agent-windows-amd64.exe");
async function setup(input) {
  const helper = spawn(executable, ["--windows-setup"], { windowsHide: true, timeout: 15_000 });
  let output = "";
  helper.stdout.on("data", chunk => { output += chunk; });
  helper.stderr.resume();
  const done = once(helper, "close");
  helper.stdin.end(JSON.stringify(input));
  assert.equal((await done)[0], 0);
  const reply = JSON.parse(output);
  assert.equal(reply.code, "ok");
  return reply;
}
let child;
const waitFor = async (name, predicate) => {
  for (let i = 0; i < 290; i++) {
    const result = await predicate();
    if (result) return result;
    if (child?.exitCode != null) throw Error("Agent exited " + child.exitCode);
    await delay(150);
  }
  throw Error("Timed out waiting for " + name);
};
try {
  await db.connectDatabase({ type: "sqlite", sqlite: { path: process.env.SQLITE_PATH } });
  await (await import("../server/dbSchema.ts")).ensureDatabaseSchema();
  await db.executeRaw("INSERT INTO users (id, username, password, role, accountEnabled) VALUES (1, 'admin', 'unused', 'admin', 1)");
  const { configureAgentDiscovery } = await import("../server/agentDiscovery.ts");
  const { key } = await configureAgentDiscovery(1, { enabled: true });
  app.use(express.json({ limit: "5mb" }));
  app.use((await import("../server/agentRoutes.ts")).agentRouter);
  const panelUrl = "http://127.0.0.1:" + panel.address().port;
  assert.deepEqual(await setup({action: "probe", panelUrl}), {code: "ok"});
  const { token } = await setup({action: "discover", panelUrl, discoveryKey: key, registrationId: randomBytes(32).toString("hex")});
  assert.ok(token);
  const config = path.join(dir, "config.json");
  writeFileSync(config, JSON.stringify({ panelUrl, token, interval: 3 }));
  const runAgent = () => spawn(executable, ["--config", config],
    { stdio: "inherit", windowsHide: true });
  child = runAgent();
  const [host] = await waitFor("registration", async () => {
    const hosts = await db.queryRaw("SELECT id, osInfo, memoryTotal FROM hosts");
    return hosts.length && hosts;
  });
  (await import("../server/agentEvents.ts")).markHostMetricsWatching([host.id], 120_000);
  assert.match(host.osInfo, /windows/i);
  assert.ok(host.memoryTotal > 0);
  tcp.listen(0,"127.0.0.1");
  await once(tcp,"listening");
  const target = tcp.address().port;
  udp.bind(target,"127.0.0.1");
  await once(udp,"listening");
  udp.on("message", (data, remote) => udp.send(data, remote.port, remote.address));
  const reserve = net.createServer().listen(0,"127.0.0.1");
  await once(reserve,"listening");
  const port = reserve.address().port;
  await new Promise(resolve => reserve.close(resolve));
  await db.executeRaw("INSERT INTO forward_rules (id, hostId, userId, name, forwardType, protocol, sourcePort, targetIp, targetPort, listenFamily, isEnabled, maxIPs, maxConnections) VALUES (1, ?, 1, 'native', 'gost', 'both', ?, '127.0.0.1', ?, 'ipv4', 1, 1, 4)", [host.id,port,target]);
  await waitFor("listener status",async () => (await db.queryRaw("SELECT isRunning FROM forward_rules WHERE id=1"))[0]?.isRunning);
  const socket = net.createConnection(port,"127.0.0.1");
  socket.setTimeout(4000, () => socket.destroy(Error("TCP timeout")));
  try {
    socket.write("win-tcp");
    assert.equal(String((await once(socket,"data"))[0]),"win-tcp");
  } finally {socket.destroy();}
  const reply = once(client,"message",{signal:AbortSignal.timeout(4000)});
  client.send("win-udp",port,"127.0.0.1");
  assert.equal(String((await reply)[0]),"win-udp");
  const counters = async () => (await db.queryRaw("SELECT bytesIn, bytesOut, connections FROM forward_rule_traffic_counters WHERE ruleId=1"))[0];
  await waitFor("native traffic accounting", async () => (await counters())?.bytesOut >= 14);
  assert.deepEqual(await counters(), { bytesIn: 14, bytesOut: 14, connections: 2 });
  const second = once(client,"message",{signal:AbortSignal.timeout(4000)});
  client.send("again",port,"127.0.0.1");
  assert.equal(String((await second)[0]),"again");
  await waitFor("next traffic delta", async () => (await counters())?.bytesOut >= 19);
  assert.deepEqual(await counters(), { bytesIn: 19, bytesOut: 19, connections: 2 });
  const last = once(client,"message",{signal:AbortSignal.timeout(4000)});
  client.send("tail",port,"127.0.0.1");
  assert.equal(String((await last)[0]),"tail");
  await db.executeRaw("UPDATE forward_rules SET protocol='udp' WHERE id=1");
  await waitFor("last packet across listener replacement", async () => (await counters())?.bytesOut >= 23);
  assert.deepEqual(await counters(), { bytesIn: 23, bytesOut: 23, connections: 2 });
  // Terminate the console process as the SCM would after a crash, then
  // relaunch the same installation without re-enrolling the host.
  const stopped = once(child, "exit");
  child.kill();
  await stopped;
  await db.executeRaw("UPDATE forward_rules SET protocol='both',maxConnections=1 WHERE id=1");
  child = runAgent();
  const restored = await waitFor("listener recovery", async () => {
    const conn = net.createConnection(port, "127.0.0.1");
    try {
      await once(conn, "connect", {signal:AbortSignal.timeout(2000)});
      return conn;
    } catch (error) {
      conn.destroy();
      if (error.code !== "ECONNREFUSED") throw error;
      return null;
    }
  });
  try {
    assert.deepEqual(await db.queryRaw("SELECT id FROM hosts"), [{id:host.id}]);
    restored.write("restore");
    assert.equal(String((await once(restored,"data",{signal:AbortSignal.timeout(4000)}))[0]), "restore");
    const blocked = net.createConnection(port, "127.0.0.1");
    try {
      const denied = new Promise((resolve,reject) => {
        blocked.once("data",()=>reject(Error("over-quota connection reached the target")));
        blocked.once("close",resolve);
        blocked.once("error",err=>{if(err.code!=="ECONNRESET")reject(err);});
        blocked.setTimeout(4000,()=>reject(Error("second connection not closed")));
      });
      blocked.write("deny");
      await denied;
    } finally { blocked.destroy(); }
    restored.write("ok");
    assert.equal(String((await once(restored,"data",{signal:AbortSignal.timeout(4000)}))[0]), "ok");
    await waitFor("accounting after restart", async () => (await counters())?.bytesOut >= 32);
    assert.deepEqual(await counters(), {bytesIn:32,bytesOut:32,connections:3});
  } finally { restored.destroy(); }
  await db.executeRaw("UPDATE forward_rules SET isEnabled=0 WHERE id=1");
  await waitFor("listener shutdown",async () => !(await db.queryRaw("SELECT isRunning FROM forward_rules WHERE id=1"))[0]?.isRunning);
  const closed = net.createConnection(port,"127.0.0.1");
  closed.once("connect",()=>closed.destroy());
  await assert.rejects(once(closed,"connect"),/ECONNREFUSED/);
  console.log("Windows enrollment, encrypted heartbeat, status, TCP/UDP, accounting, restart, quotas and stop OK");
} finally {
  if (child && child.exitCode===null) { const stopped=once(child,"exit");child.kill();await stopped; }
  panel.closeAllConnections();
  panel.close();
  tcp.close();
  for (const s of [udp,client]) {try{s.close();}catch{}}
  await db.closeDatabase();
  rmSync(dir,{recursive:true,force:true,maxRetries:3,retryDelay:200});
}
process.exit(0);
