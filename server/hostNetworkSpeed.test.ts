import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("host management and public monitoring exclude offline historic speeds without hiding counters", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "forwardx-live-network-"));
  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";
    const url = file => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(url("server/dbRuntime.ts"));
    const schema = await import(url("server/dbSchema.ts"));
    const db = await import(url("server/db.ts"));
    const { hostsRouter } = await import(url("server/routers/hosts.ts"));
    try {
      await runtime.connectDatabase({type:"sqlite",sqlite:{path:process.env.FORWARDX_TEST_DB}});
      await schema.ensureDatabaseSchema();
      const now = Math.floor(Date.now()/1000);
      await runtime.executeRaw('INSERT INTO users (id,username,password,role) VALUES (1,?,?,?)', ["admin","x","admin"]);
      await runtime.executeRaw('INSERT INTO users (id,username,password,role) VALUES (2,?,?,?)', ["reader","x","user"]);
      const oldReport = now - 96 * 3600;
      for (const [id,online,heartbeat] of [[1,1,now],[2,0,oldReport],[3,1,now-3600]]) {
        await runtime.executeRaw('INSERT INTO hosts (id,name,ip,userId,isOnline,lastHeartbeat) VALUES (?,?,?,1,?,?)', [id,"host-"+id,"192.0.2."+id,online,heartbeat]);
        await runtime.executeRaw('INSERT INTO user_host_permissions (userId,hostId) VALUES (2,?)', [id]);
        const reportAt = id === 2 ? oldReport : now;
        await runtime.executeRaw('INSERT INTO host_metrics (hostId,networkIn,networkOut,uptime,recordedAt) VALUES (?,0,0,100,?)', [id,reportAt-3]);
        await runtime.executeRaw('INSERT INTO host_metrics (hostId,cpuUsage,networkIn,networkOut,uptime,recordedAt) VALUES (?, ?, ?, ?, 103, ?)', [id,id===2 ? 20 : null,id*3000,id*6000,reportAt]);
      }
      await db.cleanOldHostMetrics();
      const admin = hostsRouter.createCaller({user:{id:1,role:"admin"},req:{headers:{}},res:{}});
      const reader = hostsRouter.createCaller({user:{id:2,role:"user"},req:{headers:{}},res:{}});
      const summary = await admin.summary();
      assert.equal(summary.totalHosts,3);
      assert.equal(summary.onlineHosts,1);
      assert.equal(summary.currentTrafficIn,1000);
      assert.equal(summary.currentTrafficOut,2000);
      assert.equal(summary.measuredHosts,1);
      const offlineSummary = await admin.summary({search:"host-2"});
      assert.equal(offlineSummary.totalHosts,1);
      assert.equal(offlineSummary.currentTrafficIn,null);
      assert.equal(offlineSummary.currentTrafficOut,null);
      const rows = await admin.latestMetricsSummary({hostIds:[1,2,3]});
      assert.equal(rows.find(row=>row.hostId===1).networkSpeedIn,1000);
      const activeRow = rows.find(row=>row.hostId===1);
      assert.ok(activeRow.networkSampleAgeMs >= 0 && activeRow.networkSampleAgeMs < 5000);
      const { stampHostNetworkMetrics, hostNetworkSpeed } = await import(url("shared/hostNetworkSpeed.ts"));
      const browserNow = Date.now() - 3600000;
      assert.equal(hostNetworkSpeed(stampHostNetworkMetrics([activeRow], browserNow)[0], undefined, {now:browserNow}).in, 1000);
      const rawMetrics = await admin.metrics({hostId:1,limit:2,live:true});
      assert.ok(rawMetrics.every(row => row.networkSampleAgeMs >= 0));
      for (const id of [2,3]) {
        const row = rows.find(row=>row.hostId===id);
        assert.equal(row.networkSpeedIn,null);
        assert.equal(row.networkSpeedOut,null);
        assert.equal(row.networkIn,id*3000);
      }
      const retained = rows.find(row=>row.hostId===2);
      assert.equal(retained.cpuUsage,20);
      assert.equal(retained.recordedAt.getTime(),oldReport*1000);
      await db.setSettings({publicHostMonitorEnabled:"true",publicHostMonitorPath:"network-test"});
      const anonymous = hostsRouter.createCaller({user:null,req:{headers:{}},res:{}});
      const monitor = await anonymous.publicMonitor({path:"network-test"});
      assert.equal(monitor.summary.currentTrafficIn,1000);
      assert.equal(monitor.metrics.find(row=>row.hostId===2).networkSpeedIn,null);
      // Hold the real configuration gate: metric ingestion must survive both
      // a coalesced full heartbeat and independent presence requests.
      const express = (await import('express')).default;
      const {registerAgentHeartbeatRoute}=await import(url('server/agentHeartbeatRoute.ts'));
      const {agentHeartbeatGate}=await import(url('server/agentHeartbeatGate.ts'));
      const {markHostMetricsWatching}=await import(url('server/agentEvents.ts'));
      const {observeHostMetricsHttp}=await import(url('server/hostMetricsDiagnostics.ts'));
      const {getPanelLogs}=await import(url('server/_core/panelLogger.ts'));
      const {router}=await import(url('server/_core/trpc.ts'));
      const {createExpressMiddleware}=await import('@trpc/server/adapters/express');
      await runtime.executeRaw('UPDATE hosts SET agentToken=? WHERE id=1',['metric-route-token']);
      const release=agentHeartbeatGate.tryAcquire(1,{force:true}); assert.ok(release);
      const app=express();app.use(express.json());
      app.use((req,_res,next)=>{req.agentToken=String(req.headers.authorization||'').replace(/^Bearer /,'');next();});
      registerAgentHeartbeatRoute(app);
      let contextCreated;
      app.use('/api/trpc', observeHostMetricsHttp, createExpressMiddleware({
        router:router({hosts:hostsRouter}),
        createContext:({req,res})=>{
          contextCreated?.();
          return {req,res,user:{id:2,role:"user"}};
        },
      }));
      const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
      const endpoint='http://127.0.0.1:'+server.address().port;
      const send=async(path,body,token='metric-route-token')=>{
        const response=await fetch(endpoint+path,{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(body)});
        return {status:response.status,body:await response.json()};
      };
      try {
        markHostMetricsWatching([1]);
        const result=await send('/api/agent/heartbeat',{m:[10,20,30,40,0,0,0,10000,20000,10,20,30,200],agentBootId:'network-test-boot'});
        assert.equal(result.status,200);assert.equal(result.body.reconciliationCoalesced,true);
        assert.equal((await runtime.queryRaw('SELECT COUNT(*) AS n FROM host_metrics WHERE hostId=1'))[0].n,2,'full configuration gate really remained closed');
        await new Promise(resolve=>setTimeout(resolve,1100));
        const presence=await send('/api/agent/presence',{agentBootId:'network-test-boot',networkSample:{networkIn:20000,networkOut:40000,uptime:205}});
        assert.equal(presence.status,200);assert.equal(presence.body.refreshMetrics,true);
        assert.equal((await send('/api/agent/presence',{networkSample:{networkIn:999999,networkOut:999999,uptime:999}},'invalid')).status,401);
        // The earlier reads warmed the actual page caches for these exact inputs.
        // A user with shared access must see the new rate with one read of host state.
        const sqlite=runtime.getSqlite();
        const prepare=sqlite.prepare;
        const hostReads=[];
        sqlite.prepare=function(sql) {
          if (/\bfrom ["\x60]hosts["\x60]/i.test(sql)) hostReads.push(sql);
          return prepare.call(this,sql);
        };
        let current;
        try {
          current=(await reader.latestMetricsSummary({hostIds:[1,2,3]})).find(row=>row.hostId===1);
        } finally {
          sqlite.prepare=prepare;
        }
        assert.equal(hostReads.length,1,'latest metrics reuse the authorized host status');
        assert.equal(current.networkSpeedIn,2000);assert.equal(current.networkSpeedOut,4000);
        assert.equal(current.networkIn,20000);assert.equal(current.cpuUsage,null,'network-only presence does not fabricate CPU measurements');
        const liveMonitor=await anonymous.publicMonitor({path:'network-test'});
        assert.equal(liveMonitor.summary.currentTrafficIn,2000);
        assert.equal(liveMonitor.metrics.find(row=>row.hostId===2).networkSpeedIn,null);
        const raw=await admin.metrics({hostId:1,limit:2,live:true});
        assert.equal(raw[0].networkSpeedIn,2000);
        const history=await admin.metrics({hostId:1,limit:60,live:true});
        assert.equal(history[0].networkIn,3000,'history must keep its original counter/timestamp pair');
        assert.ok(current.networkRecordedAt instanceof Date && current.networkSampleAgeMs < 5000);
        const liveSummary=await admin.summary();assert.equal(liveSummary.currentTrafficIn,2000);

        await runtime.executeRaw('INSERT INTO hosts (id,name,ip,userId,isOnline,lastHeartbeat) VALUES (4,?,?,2,1,?)',
          ['private-fixture-host','192.0.2.4',Math.floor(Date.now()/1000)]);
        const hostIds=[1,4];
        await reader.latestMetricsSummary({hostIds});
        await reader.latestMetricsSummary({hostIds});
        const missingLogs=(await getPanelLogs()).filter(entry=>entry.message.includes('route=hosts.latestMetricsSummary reason=sampleUnavailable'));
        assert.equal(missingLogs.length,1,'repeated polls do not flood the diagnostic log');
        assert.match(missingLogs[0].message,/"missing":1/);
        assert.match(missingLogs[0].message,/"id":4,"ageMs":null,"source":"none"/);
        assert.doesNotMatch(missingLogs[0].message,/private-fixture-host|192\.0\.2\.4/);

        const {promise:locked,resolve:markLocked}=Promise.withResolvers();
        const {promise:releaseLock,resolve:unlock}=Promise.withResolvers();
        const {promise:requestReceived,resolve:markRequestReceived}=Promise.withResolvers();
        const held=runtime.withSqliteExclusive(async()=>{markLocked();await releaseLock;});
        await locked;
        contextCreated=markRequestReceived;
        const input=encodeURIComponent(JSON.stringify({0:{json:{hostIds}},1:{json:{hostIds}}}));
        const pending=fetch(endpoint+'/api/trpc/hosts.latestMetricsSummary,hosts.statusSummary?batch=1&input='+input,
          {headers:{authorization:'Bearer private-fixture-token','x-request-id':'private-fixture-request-id'}});
        try {
          await Promise.race([requestReceived, pending.then(response=>assert.fail('unexpected early HTTP '+response.status))]);
          await new Promise(resolve=>setTimeout(resolve,550));
        } finally {
          unlock();
          await held;
        }
        const batch=await pending;
        assert.equal(batch.status,200);
        assert.equal((await batch.json()).length,2);
        const logs=(await getPanelLogs()).map(entry=>entry.message);
        const routeLog=logs.find(message=>message.includes('route=hosts.latestMetricsSummary reason=slow'));
        const httpLog=logs.find(message=>message.includes('route=http reason=slow'));
        assert.ok(routeLog && httpLog,'database queue and batch duration are both visible');
        const parseFields=message=>JSON.parse(message.slice(message.indexOf('{')));
        const routeFields=parseFields(routeLog);
        const httpFields=parseFields(httpLog);
        assert.ok(routeFields.sqlite.maxWaitMs>=100);
        assert.ok(routeFields.phaseMs.access>=100);
        assert.equal(routeFields.cacheStatus.metrics,'fresh');
        assert.equal(routeFields.requestId,httpFields.requestId);
        assert.deepEqual(httpFields.procedures,['hosts.latestMetricsSummary','hosts.statusSummary']);
        assert.doesNotMatch(routeLog+httpLog,/private-fixture/);
      } finally {release();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
    } finally { await runtime.closeDatabase(); }
  `;
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
      cwd: process.cwd(), encoding: "utf8", timeout: 60_000,
      env: { ...process.env, DATABASE_TYPE: "sqlite", FORWARDX_TEST_DB: path.join(directory, "panel.db"), FORWARDX_LOG_DIR: path.join(directory, "logs") },
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
