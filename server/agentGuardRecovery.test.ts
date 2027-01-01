import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("upgrading an online Agent reconciles existing rate Guards and carries their configuration over SSE", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "forwardx-guard-recovery-"));
  const script = String.raw`
    import assert from "node:assert/strict";
    import { EventEmitter } from "node:events";
    import express from "express";
    const runtime = await import("./server/dbRuntime.ts");
    await runtime.connectDatabase({type:"sqlite",sqlite:{path:process.env.FORWARDX_TEST_DB}});
    await (await import("./server/dbSchema.ts")).ensureDatabaseSchema();
    const {registerAgentHeartbeatRoute}=await import("./server/agentHeartbeatRoute.ts");
    const {registerAgentEventClient}=await import("./server/agentEvents.ts");
    const {decryptPayload}=await import("./server/agentCrypto.ts");
    await (await import("./server/repositories/settingsRepository.ts")).setSettings({forwardProtocols:JSON.stringify({nginx:true})});
    const insert=async(table,data)=>runtime.executeRaw('INSERT INTO "'+table+'" ('+Object.keys(data).map(k=>'"'+k+'"').join(',')+') VALUES ('+Object.keys(data).map(()=>'?').join(',')+')',Object.values(data));
    const now=Math.floor(Date.now()/1000);
    await insert("users",{id:1,username:"admin",password:"unused",role:"admin"});
    await insert("users",{id:2,username:"limited",password:"unused",role:"admin",gostRateLimitIn:4,gostRateLimitOut:4});
    await insert("hosts",{id:1,name:"guard-upgrade",ip:"192.0.2.1",userId:1,isOnline:1,lastHeartbeat:now,agentVersion:"2.3.301",agentToken:"guard-test-token"});
    const types=["iptables","nftables","realm","socat","nginx"];
    for(const [index,forwardType] of types.entries()) await insert("forward_rules",{
      id:index+1,name:forwardType,hostId:1,userId:2,sourcePort:24000+index,
      targetIp:"192.0.2.10",targetPort:80,protocol:"both",forwardType,isEnabled:1,isRunning:1,
    });
    await insert("forward_rules",{id:10,name:"disabled",hostId:1,userId:2,sourcePort:24010,targetIp:"192.0.2.10",targetPort:80,protocol:"tcp",forwardType:"iptables",isEnabled:0,isRunning:0});
    await insert("forward_rules",{id:11,name:"unlimited",hostId:1,userId:1,sourcePort:24011,targetIp:"192.0.2.10",targetPort:80,protocol:"tcp",forwardType:"iptables",isEnabled:1,isRunning:1});
    await insert("forward_groups",{id:12,name:"limited Realm ports",groupMode:"port",groupType:"host",forwardType:"realm",targetIp:"192.0.2.10",userId:1,isEnabled:1,rateLimitMbps:500});
    await insert("forward_rules",{id:12,name:"limited Realm port",hostId:1,userId:1,sourcePort:24012,targetIp:"192.0.2.10",targetPort:80,protocol:"both",forwardType:"realm",forwardGroupId:12,isEnabled:1,isRunning:1});
    class Stream extends EventEmitter { frames=[]; write(frame){this.frames.push(frame);return true;} end(){} }
    const stream=new Stream();
    const client=registerAgentEventClient(1,"guard-test-token",stream);
    const app=express();app.use(express.json());app.use((req,_res,next)=>{req.agentToken="guard-test-token";next();});
    registerAgentHeartbeatRoute(app);
    const server=app.listen(0,"127.0.0.1");await new Promise(resolve=>server.once("listening",resolve));
    const beat=async(extra={})=>{
      const response=await fetch("http://127.0.0.1:"+server.address().port+"/api/agent/heartbeat",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({agentVersion:"2.3.302",forceReconcile:true,...extra})});
      const body=await response.json();assert.equal(response.status,200,JSON.stringify(body));return body;
    };
    try {
      // Upgrade while the database still marks every old rule as running.
      // Recovery must not depend on the availability of the first local snapshot.
      let body=await beat();
      const actions=body.desiredState?.actions||[];
      for(const [index,type] of types.entries()) {
        assert.ok(actions.some(a=>a.ruleId===index+1&&a.forwardType==="guard"&&a.op==="apply"),type+" Guard must be part of reconciliation even when isRunning=1");
        const guard=body.guardRules.find(g=>g.ruleId===index+1);
        assert.equal(guard.limitIn,500000);assert.equal(guard.limitOut,500000);
      }
      const messages=stream.frames.map(frame=>decryptPayload(JSON.parse(frame.split("data: ")[1]),"guard-test-token",{validateTimestamp:false}));
      const push=messages.findLast(message=>message.type==="agent-desired-state").data;
      assert.deepEqual(push.guardRules,body.guardRules,"SSE must contain the complete Guard snapshot, including its rates");
      assert.equal(push.stateSignatures.guardRules,body.stateSignatures.guardRules);
      assert.ok(!body.guardRules.some(g=>g.ruleId===10||g.ruleId===11),"disabled and unlimited kernel rules must not gain Guards");
      // After restart, on-disk Guard markers survive but in-process listeners do not.
      const realmState={ruleId:12,port:24012,protocol:"both",forwardType:"realm",targetIp:"192.0.2.10",targetPort:80,ready:true};
      const missingGuards=types.map((_,index)=>({ruleId:index+1,port:24000+index,protocol:"both",forwardType:"guard",targetIp:"192.0.2.10",targetPort:80,ready:false}));
      body=await beat({agentProcessId:202,localState:{rules:[...missingGuards,realmState],tunnels:[],services:[]}});
      for(let id=1;id<=5;id++) assert.ok(body.desiredState.actions.some(a=>a.ruleId===id&&a.forwardType==="guard"&&!a.knownRunning),"missing live Guard must be repaired for rule "+id);

      const limitedRealm=body.guardRules.find(g=>g.ruleId===12);
      assert.equal(limitedRealm.limitIn,62_500_000);
      assert.equal(limitedRealm.limitOut,62_500_000);
      assert.equal(limitedRealm.listenPort,realmState.port);
      assert.equal(limitedRealm.targetIp,"127.0.0.1");
      assert.equal(limitedRealm.targetPort,limitedRealm.backendPort);
      assert.notEqual(limitedRealm.backendPort,realmState.port);
      const guardedApply=body.desiredState.actions.find(a=>a.ruleId===12&&a.forwardType==="guard");
      assert.equal(guardedApply.runtimeBackendForwardType,"realm");
      assert.equal(guardedApply.svcName,"forwardx-realm-guard-24012");
      assert.equal(guardedApply.knownRunning,false,"Realm readiness alone cannot acknowledge the Guard");

      for(const [index,forwardType] of ["realm","socat","gost","nginx"].entries()){
        await insert("forward_rules",{id:index+21,name:forwardType,hostId:1,userId:1,sourcePort:24100+index,targetIp:"192.0.2.10",targetPort:80,protocol:"both",forwardType,isEnabled:1,isRunning:0,listenFamily:"ipv4",targetFamily:"ipv4"});
      }
      await runtime.executeRaw("UPDATE forward_rules SET listenFamily='ipv4' WHERE id=12");
      body=await beat({agentProcessId:202});
      const actions4=body.desiredState.actions;
      for(const id of [12,23])assert.equal(body.guardRules.find(g=>g.ruleId===id).bindAddress,"0.0.0.0");
      const realm=actions4.find(a=>a.ruleId===21 && a.op==="apply");
      const encoded=realm.preCommands.find(cmd=>cmd.includes("base64 -d")).split("'")[3];
      assert.match(Buffer.from(encoded,"base64").toString(),/listen = "0\.0\.0\.0:24100"/);
      const socat=actions4.find(a=>a.ruleId===22 && a.op==="apply");
      assert.match(socat.unit,/TCP4-LISTEN:24101/);
      assert.match(socat.unitExtra,/UDP4-LISTEN:24101/);
      assert.ok(actions4.some(a=>a.ruleId===24 && a.op==="apply"));
      await runtime.executeRaw("UPDATE forward_rules SET listenFamily=NULL,targetFamily=NULL WHERE id=21");
      body=await beat({agentProcessId:202});
      const restored=body.desiredState.actions.find(a=>a.ruleId===21 && a.op==="apply");
      const config=restored.preCommands.find(cmd=>cmd.includes("base64 -d")).split("'")[3];
      assert.match(Buffer.from(config,"base64").toString(),/listen = "\[::0\]:24100"/);
      const settings=await import("./server/repositories/settingsRepository.ts");
      await settings.setSetting("blockedForwardTargets","192.0.2.10:80");
      body=await beat({agentProcessId:202});
      assert.equal(body.guardRules?.length || 0,0);
      assert.ok(!body.desiredState.actions.some(a=>a.ruleId>0&&a.op==="apply"));
      assert.ok(body.desiredState.actions.some(a=>a.ruleId===11&&a.op==="remove"));
      await settings.setSetting("blockedForwardTargets",null);
      body=await beat({agentProcessId:202});
      assert.ok(body.guardRules.some(g=>g.ruleId===12));

      // A rule owned by an administrator can be capped without an account quota.
      await runtime.executeRaw("UPDATE forward_rules SET maxConnections=15, maxIPs=2 WHERE id=11");
      const supported={agentProcessId:202,ipAccessLimitsSupported:true,connectionLimitsSupported:true,ruleAccessLimitsSupported:true};
      body=await beat(supported);
      const access=body.desiredState.actions;
      assert.deepEqual(access.find(a=>a.connectionLimits)?.connectionLimits.filter(s=>s.ruleId===11),
        [{userId:1,ruleId:11,maxConnections:15,tcpPorts:[24011],udpPorts:[]}]);
      assert.deepEqual(access.find(a=>a.ipAccessLimits)?.ipAccessLimits.filter(s=>s.ruleId===11),
        [{userId:1,ruleId:11,maxIPs:2,tcpPorts:[24011],udpPorts:[]}]);
      body=await beat({...supported,ruleAccessLimitsSupported:false});
      assert.ok(body.desiredState.actions.some(a=>a.ruleId===11 && a.op==="remove"));
      assert.ok(body.guardRules.some(g=>g.ruleId===12));
      assert.ok(!body.desiredState.actions.some(a=>a.ipAccessLimits?.some(s=>s.ruleId)));
      body=await beat(supported);
      assert.ok(body.desiredState.actions.some(a=>a.ruleId===11 && a.op==="apply"));

      await runtime.executeRaw("UPDATE forward_rules SET maxConnections=9, maxIPs=3 WHERE id=23");
      const win={...supported,agentPlatform:"windows",windowsRuntimeVersion:1,localState:{rules:[],tunnels:[],services:[]}};
      body=await beat(win);
      assert.equal(body.windowsRuntime.version,1);
      assert.deepEqual(body.actions,[]);
      assert.equal(body.desiredState,undefined);
      const direct=body.windowsRuntime.rules.find(r=>r.ruleId===23);
      assert.equal(direct.unsupported,"");
      assert.equal(direct.maxConnections,9);
      assert.equal(direct.maxIPs,3);
      assert.equal(direct.bindAddress,"0.0.0.0");
      assert.match(body.windowsRuntime.rules.find(r=>r.ruleId===11).unsupported,/Windows/);
      await runtime.executeRaw("UPDATE forward_rules SET isEnabled=0 WHERE id=23");
      body=await beat(win);
      assert.equal(body.windowsRuntime.rules.find(r=>r.ruleId===23)?.op,"remove");
    } finally { client.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await runtime.closeDatabase(); }
  `;
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd: process.cwd(), encoding: "utf8", timeout: 60_000,
      env: { ...process.env, DATABASE_TYPE: "sqlite", FORWARDX_TEST_DB: path.join(directory, "panel.db"), FORWARDX_LOG_DIR: path.join(directory, "logs") },
    });
    assert.equal(result.status, 0, result.error?.stack || result.stderr || result.stdout);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
