// End-to-end on a Windows worker. Use the release ZIP by default or pass an extracted bundle directory.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import net from "node:net";
import dgram from "node:dgram";
import { setTimeout as delay } from "node:timers/promises";
import express from "express";

import { unzipSync } from "fflate";

assert.equal(process.platform, "win32", "Run this test on Windows");
const arch = process.arch === "arm64" ? "arm64" : "amd64";
const topology = process.env.FORWARDX_TEST_TOPOLOGY || "forward";
const reverse = topology === "reverse";
const multi = topology === "multi" || topology === "relay";
const balanced = topology === "balance";
const files = ["forwardx-agent.exe", "forwardx-runtime.exe", "forwardx-fxp.exe"];
const zip = process.argv[2] ? null : unzipSync(readFileSync(`dist/agent/forwardx-agent-bundle-windows-${arch}.zip`));
const dir=mkdtempSync(path.join(tmpdir(),"forwardx-windows-links-"));
const bundle = process.argv[2] ? path.resolve(process.argv[2]) : path.join(dir, "bundle");
Object.assign(process.env,{JWT_SECRET:randomBytes(32).toString("hex"), DATABASE_TYPE:"sqlite",SQLITE_PATH:path.join(dir,"test.db"),
  DATABASE_CONFIG_PATH:path.join(dir,"database.json"), FORWARDX_LOG_DIR:path.join(dir,"logs")});
const db=await import("../server/dbRuntime.ts");
const app=express();
const panel=app.listen(0,"127.0.0.1");
const tcp=net.createServer(socket=>socket.on("error",()=>{}).pipe(socket));
const udp=dgram.createSocket("udp4");
const children=[];
const startAgent=file=>spawn(path.join(bundle,"forwardx-agent.exe"),["--config",file],{stdio:"inherit",windowsHide:true});
const reserved=new Set();
async function port(){
  for(;;){
    const s=net.createServer().listen(0,"127.0.0.1");
    await once(s,"listening");
    const p=s.address().port;
    await new Promise(resolve=>s.close(resolve));
    if (p < 1024 || reserved.has(p)) continue;
    const u=dgram.createSocket("udp4");
    u.bind(p,"127.0.0.1");
    try{await once(u,"listening");}catch{continue;}finally{try{u.close();}catch{}}
    reserved.add(p);
    return p;
  }
}
async function waitFor(label,fn){
  const deadline=Date.now()+35000;
  do{
    const value=await fn();
    if(value)return value;
    if(children.some(c=>c.exitCode!=null))throw new Error("agent stopped");
    await delay(250);
  }while(Date.now()<deadline);
  throw new Error("timeout: "+label);
}
async function check(link){
  // If the WG entry sent its first handshake before the exit bound its socket,
  // allow the transport to retransmit. Send each payload exactly once.
  const timeout = 7000;
  const started = Date.now();
  const payload=Buffer.from(link.name+"-"+randomBytes(8).toString("hex"));
  const socket=net.createConnection(link.entry,"127.0.0.1");
  try{
    socket.write(payload);
    const [data]=await once(socket,"data",{signal:AbortSignal.timeout(timeout)});
    assert.deepEqual(data,payload);
  }catch(error){throw new Error(link.name+" TCP: "+error.message, {cause:error});}
  finally{socket.destroy();}
  const tcpMs = Date.now() - started;
  const client=dgram.createSocket("udp4");
  try{
    const reply=once(client,"message",{signal:AbortSignal.timeout(timeout)});
    client.send(payload,link.entry,"127.0.0.1");
    const [data]=await reply;
    assert.deepEqual(data,payload);
  }catch(error){throw new Error(link.name+" UDP: "+error.message, {cause:error});}
  finally{client.close();}
  console.log(link.name,"TCP + UDP OK",tcpMs+"ms",Date.now()-started-tcpMs+"ms");
}
try {
  if (zip) {
    mkdirSync(bundle);
    for (const name of files) writeFileSync(path.join(bundle, name), zip[name]);
  }
  for (const name of files) assert.ok(existsSync(path.join(bundle, name)), name);
  await db.connectDatabase({type:"sqlite",sqlite:{path:process.env.SQLITE_PATH}});
  await (await import("../server/dbSchema.ts")).ensureDatabaseSchema();
  await db.executeRaw("INSERT INTO users (id, username, password, role, accountEnabled) VALUES (1, 'admin', 'unused', 'admin', 1)");
  const {key}=await (await import("../server/agentDiscovery.ts")).configureAgentDiscovery(1,{enabled:true});
  app.use(express.json({limit:"5mb"}));
  app.use((await import("../server/agentRoutes.ts")).agentRouter);
  const panelUrl="http://127.0.0.1:"+panel.address().port;
  for(const name of ["exit","entry",...(multi || balanced ? ["third"] : []),...(topology === "relay" ? ["fourth"] : [])]){
    const res=await fetch(panelUrl+"/api/agent/discover",{method:"POST",headers:{Authorization:"Bearer "+key,"Content-Type":"application/json"},
      body:JSON.stringify({registrationId:randomBytes(32).toString("hex"),hostname:"test-"+name})});
    assert.equal(res.status,200);
    const {token}=await res.json();
    const root=path.join(dir,name);
    mkdirSync(root);
    const file=path.join(root,"config.json");
    writeFileSync(file,JSON.stringify({panelUrl,token,interval:3}));
    children.push(startAgent(file));
    await waitFor(name,async()=> (await db.queryRaw("SELECT id FROM hosts WHERE agentToken=?",[token])).length);
  }
  const [exit,entry,third,fourth]=await db.queryRaw("SELECT id FROM hosts ORDER BY id");
  await db.executeRaw("UPDATE hosts SET entryIp='127.0.0.1'");
  (await import("../server/agentEvents.ts")).markHostMetricsWatching([entry.id,exit.id],180000);
  const target=await port();
  tcp.listen(target,"127.0.0.1");
  await once(tcp,"listening");
  udp.bind(target,"127.0.0.1");
  await once(udp,"listening");
  udp.on("message",(data,remote)=>udp.send(data,remote.port,remote.address));
  const cases=process.env.FORWARDX_TEST_CASES?.split(",") || ["tls","tcp","wss","mtls","mtcp","mwss","v1","v2","v2-wg","v2-udp","v3-tls","v3-http","v3-ws"];
  const links=[];
  const {tunnelsRouter}=await import("../server/routers/tunnels.ts");
  const tunnels=tunnelsRouter.createCaller({user:{id:1,role:"admin"},req:{headers:{}},res:{}});
  const base={entryHostId:entry.id,exitHostId:exit.id,connectHost:"127.0.0.1"};
  await assert.rejects(tunnels.create({...base,name:"Windows Mimic",mode:"forwardx",udpOverTcp:true}),/Mimic/);
  for (const name of cases) {
    const mode=name.startsWith("v")?"forwardx":name;
    const version=mode==="forwardx"?name.slice(0,2):"v1";
    const variant=name==="v2-udp"?"forwardxudp":name==="v2-wg"?"forwardxwg":"standard";
    const hopHostIds = multi ? [entry.id,third.id,...(fourth?[fourth.id]:[]),exit.id] : [];
    const options = reverse ? {connectionDirection:"reverse",reverseConnectHost:"127.0.0.1",reverseListenPort:await port()}
      : multi ? {hopHostIds,hopConnectHosts:hopHostIds.map(()=>"127.0.0.1"),relayMode:fourth?"failover":"chain"}
      : balanced ? {loadBalanceEnabled:true,loadBalanceStrategy:process.env.FORWARDX_STRATEGY || "round_robin",
        loadBalanceExits:[{hostId:third.id,connectHost:"127.0.0.1"}]} : {};
    const {id,listenPort}=await tunnels.create({...base,...options,name,mode,forwardxVersion:version,wireguardVariant:variant,
      v3Transport:version==="v3"?name.slice(3):undefined,listenPort:multi||reverse?0:await port(),
      mimicPort:!multi&&!reverse&&version==="v2"&&variant!=="forwardxudp"?await port():0});
    const route={id,name,entry:await port(),exit:reverse?options.reverseListenPort:listenPort};
    links.push(route);
  }
  const {requestHostTcping,pushAgentRefresh} = await import("../server/agentEvents.ts");
  if (topology === "forward" && cases.includes("v2") && cases.includes("v2-wg")) {
  await waitFor("tunnel exits without rules",async()=> (await db.queryRaw("SELECT id FROM tunnels WHERE isRunning=1")).length===links.length);
  requestHostTcping(entry.id);
  pushAgentRefresh(entry.id, "test-idle-probe");
  await waitFor("idle WireGuard probes",async()=> (await db.queryRaw("SELECT DISTINCT t.id FROM tunnels t JOIN tunnel_latency_stats s ON s.tunnelId=t.id WHERE t.name IN ('v2','v2-wg') AND s.isTimeout=0 AND s.latencyMs IS NOT NULL")).length===2);
  console.log("Idle WireGuard and ForwardxWG probes OK");
  }
  const rules=(await import("../server/routers/rules.crud.ts")).crudRulesRouter.createCaller({user:{id:1,role:"admin"},req:{headers:{}},res:{}});
  for (const route of links) {
    await rules.create({name:route.name,hostId:entry.id,tunnelId:route.id,forwardType:"gost",
      protocol:"both",sourcePort:route.entry,targetIp:"127.0.0.1",targetPort:target});
  }
  await waitFor("all active tunnels and rules",async()=> {
    const [row]=await db.queryRaw("SELECT COUNT(*) AS n FROM tunnels t JOIN forward_rules r ON t.id=r.tunnelId WHERE t.isRunning=1 AND r.isRunning=1");
    return row.n===links.length;
  });
  // Wait longer than the FXP hello timeout. An idle registration must
  // remain usable for the first client and for concurrent TCP/UDP sessions.
  if (reverse) await delay(12500);
  const checks=await Promise.allSettled(links.map(check));
  const failures=checks.flatMap((result,i)=>result.status==="rejected"?[links[i].name+" "+result.reason]:[]);
  assert.deepEqual(failures,[]);
  await waitFor("entry traffic",async()=> (await db.queryRaw("SELECT ruleId FROM forward_rule_traffic_counters WHERE bytesIn>0 AND bytesOut>0 AND hostId=?",[entry.id])).length===links.length);
  if (reverse) {
    await Promise.all(links.flatMap(link => [check(link), check(link)]));
    const {getReverseTunnelConnectionStatus}=await import("../server/reverseTunnelStatus.ts");
    requestHostTcping(entry.id);
    pushAgentRefresh(entry.id, "test-reverse-probe");
    let waiting=[];
    try {
      await waitFor("authenticated reverse probes",async()=>{
        waiting=(await db.queryRaw("SELECT * FROM tunnels")).filter(row=>getReverseTunnelConnectionStatus(row)!=="connected").map(row=>row.name);
        return !waiting.length;
      });
      console.log("Reverse connectivity probes OK");
    } catch(error) {throw new Error("failed reverse probes: "+waiting.join(", "),{cause:error});}
  }
  if (balanced || fourth) {
    const index = balanced ? 0 : 2;
    const stopped = once(children[index],"exit");
    children[index].kill();
    await stopped;
    await delay(6200);
    // A failed first dial is possible before a candidate is marked down.
    // Require new sessions to reach the echo target while it is still down.
    const attempts = await Promise.allSettled(links.map(async link => {
      try { await check(link); }
      catch { await delay(2000); await check(link); }
    }));
    assert.deepEqual(attempts.flatMap((r,i) => r.status === "rejected" ? [links[i].name+" "+r.reason] : []), []);
    console.log("Primary offline, alternate path OK");
    children[index] = startAgent(path.join(dir,balanced ? "exit" : "third","config.json"));
    await delay(3500);
  }
  await db.executeRaw("UPDATE tunnels SET isEnabled=0");
  await waitFor("stopped exits",async()=> !(await db.queryRaw("SELECT id FROM tunnels WHERE isRunning=1")).length);
  await waitFor("stopped entries",async()=> !(await db.queryRaw("SELECT id FROM forward_rules WHERE isRunning=1")).length);
  for (const link of links) {
    for(const number of [link.entry,link.exit].filter(Boolean)){
      const test=net.createServer().listen(number,"127.0.0.1");
      await once(test,"listening");
      await new Promise(resolve=>test.close(resolve));
      const sock=dgram.createSocket("udp4");
      sock.bind(number,"127.0.0.1");
      await once(sock,"listening");
      sock.close();
    }
  }
  // Hold back only our own exit process until the entries have sent their
  // first keepalive. This reproduces out-of-order starts after an update.
  const previousExit = children.shift();
  const stopped = once(previousExit,"exit");
  previousExit.kill();
  await stopped;
  await db.executeRaw("UPDATE tunnels SET isEnabled=1");
  pushAgentRefresh(entry.id, "test-start-entries");
  await waitFor("entry-first startup",async()=> (await db.queryRaw("SELECT id FROM forward_rules WHERE isRunning=1")).length===links.length);
  children.push(startAgent(path.join(dir,"exit","config.json")));
  await waitFor("listener recovery",async()=> (await db.queryRaw("SELECT t.id FROM tunnels t JOIN forward_rules r ON r.tunnelId=t.id WHERE t.isRunning=1 AND r.isRunning=1")).length===links.length);
  if (reverse) await delay(2500);
  await Promise.all(links.map(check));
  console.log("All exit and entry states, counters, port release and restart OK");
} catch(error){
  console.error(error.stack || String(error));
  console.error(await db.queryRaw("SELECT t.name,t.isRunning AS exitReady,r.isRunning AS entryReady FROM tunnels t LEFT JOIN forward_rules r ON r.tunnelId=t.id").catch(() => []));
  process.exitCode=1;
} finally {
  for(const child of children) if(child.exitCode===null && child.signalCode===null){const done=once(child,"exit");child.kill();await done;}
  panel.closeAllConnections();
  panel.close();
  tcp.close();
  try{udp.close();}catch{}
  await db.closeDatabase();
  rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:300});
}
process.exit(process.exitCode||0);
