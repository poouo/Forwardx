import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import {test} from "node:test";import assert from "node:assert/strict";
test("entry rollout, provider TTL and 117 x 4 scoped update",async()=>{
const realFetch=globalThis.fetch;
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'forwardx-review-'));
process.env.DATABASE_TYPE='sqlite';process.env.FORWARDX_LOG_DIR=path.join(dir,'logs');
const runtime=await import('./dbRuntime');
try{
await runtime.connectDatabase({type:'sqlite',sqlite:{path:path.join(dir,'isolated.db')}});
await (await import('./dbSchema')).ensureDatabaseSchema();
const settings=await import('./repositories/settingsRepository');
const ddns=await import('./ddns');
const hosts=await import('./repositories/hostRepository');
await settings.setSettings({ddnsEnabled:'true',ddnsProvider:'cloudflare',ddnsCloudflareZoneId:'example',ddnsCloudflareApiToken:'fake',ddnsTtl:'60'});
const domain='edge.example.test';
const values=[1,2,3,4].map(id=>'198.51.100.'+id);
let records=values.map((content,i)=>({id:String(i),name:domain,type:'A',content,ttl:600,proxied:false,comment:'keep'}));
const calls:string[]=[];
globalThis.fetch=async(url,options:any={})=>{const method=options.method||'GET';calls.push(method);if(method==='PUT')Object.assign(records[Number(String(url).split('/').at(-1))],JSON.parse(options.body));return Response.json({success:true,result:records})};
for (const addresses of [values,values]){
await ddns.updateDdnsRecordValues({domain,groupId:99,recordType:'A',values:addresses});
assert.ok(records.every(r=>r.ttl===60 && r.comment==="keep"));}
assert.deepEqual(calls,["GET","PUT","PUT","PUT","PUT","GET"]);
records[0].proxied=true;records[0].ttl=1;
await ddns.updateDdnsRecordValues({domain,groupId:99,recordType:'A',values});
assert.equal(calls.length,7);
for(const provider of ["aliyun","tencentcloud"]){
 await settings.setSettings({ddnsProvider:provider,ddnsAliyunAccessKeyId:"id",ddnsAliyunAccessKeySecret:"key",ddnsAliyunDomainName:"example.test",ddnsTencentCloudSecretId:"id",ddnsTencentCloudSecretKey:"key",ddnsTencentCloudDomainName:"example.test",ddnsTencentCloudRecordLine:"default"});
 const rows=values.map((Value,i)=>({Value,TTL:600,Name:"edge",Type:"A",RR:"edge",Line:"default",RecordId:i+1}));
 let writes=0;
 globalThis.fetch=async(url,opts:any={})=>{
  const params=provider==="aliyun"?Object.fromEntries(new URL(String(url)).searchParams):JSON.parse(opts.body);
  const action=params.Action || opts.headers["X-TC-Action"];
  if(!action.startsWith("Describe")){
   assert.ok(["ModifyRecord","UpdateDomainRecord"].includes(action));
   const row=rows[params.RecordId-1];assert.equal(params.Value,row.Value);row.TTL=Number(params.TTL);writes++;
  }
  return Response.json({Response:{RecordList:rows},DomainRecords:{Record:rows}});
 };
 for(let i=0;i<2;i++) await ddns.updateDdnsRecordValues({domain,groupId:99,recordType:'A',values});
 assert.equal(writes,4);assert.ok(rows.every(row=>row.TTL===60));
}
await settings.setSettings({ddnsEnabled:"false"});
const insert=async(table:string,d:Record<string,unknown>)=>runtime.executeRaw('INSERT INTO "'+table+'" ('+Object.keys(d).map(k=>'"'+k+'"').join(',')+') VALUES ('+Object.keys(d).map(()=>'?').join(',')+')',Object.values(d));
await insert("users",{id:1,username:"admin",password:"unused",name:"Admin",role:"admin",accountEnabled:1,canAddRules:1,manualCanAddRules:1,maxRules:1000,maxPorts:1000});
for (const id of [1,2,3,4]) await insert("hosts",{id,name:"host-"+id,ip:values[id-1],ipv4:values[id-1],entryIp:values[id-1],userId:1,isOnline:1,lastHeartbeat:Math.floor(Date.now()/1000),portRangeStart:10000,portRangeEnd:12000,agentVersion:'2.2.218'});
await hosts.requestHostAgentUpgrade(1,'2.2.219',null,new Date(Date.now()-660000));
await hosts.clearStaleHostAgentUpgradeRequests();
const prior=await hosts.getHostById(1);
assert.equal(prior.agentUpgradeState,"timeout");assert.equal(prior.agentUpgradeTargetVersion,"2.2.219");
const {heartbeatUpgrade}=await import("./agentHeartbeatUpgrade");
await heartbeatUpgrade(prior,"2.2.218",Date.now());
assert.equal((await hosts.getHostById(1)).agentUpgradeState,"timeout");
await heartbeatUpgrade(prior,"2.2.219",Date.now());
assert.equal((await hosts.getHostById(1)).agentUpgradeState,"confirmed");
const groups=await import('./repositories/forwardGroupRepository');
const service=await import('./services/forwardGroupService');
const base={name:"entries",groupMode:"entry",groupType:"host",domain:"entries.example.test",recordType:"A",ddnsAutoResolveEnabled:false,forwardType:"realm",protocol:"tcp",isEnabled:true,autoFailback:true,failoverSeconds:60,recoverSeconds:120} as const;
const entryId=await service.createForwardGroupFromInput({...base,members:[1,2,3,4].map(hostId=>({memberType:"host",hostId,isEnabled:true}))},1);
const portId=await service.createForwardGroupFromInput({...base,name:"direct",groupMode:"port",entryGroupId:entryId,members:[],domain:null},1);
for(let i=0;i<117;i++)await insert("forward_rules",{id:100+i,hostId:1,name:"test"+i,forwardType:"realm",protocol:"tcp",forwardGroupId:portId,isForwardGroupTemplate:1,sourcePort:10000+i,targetIp:"203.0.113.10",targetPort:443,userId:1,isEnabled:1});
await groups.syncForwardGroupRules(portId);
const memberships=await hosts.upgradeEntryMemberships([1,2,3,4]);assert.equal(memberships.length,4);
await hosts.requestHostAgentUpgrade(2,"2.2.219",null,new Date(Date.now()-660000),[{taskId:prior.agentUpgradeId,hostId:1,groupId:entryId}]);
await hosts.clearStaleHostAgentUpgradeRequests();
const waiting=await hosts.getHostById(2);
assert.equal(waiting.agentUpgradeState,"waiting");
assert.equal(await hosts.releaseWaitingUpgrade(waiting,Date.now()),false);
const now=Math.floor(Date.now()/1000);
await runtime.executeRaw('UPDATE hosts SET agentRecoveryCompletedAt=?,agentPendingActions=0,agentReadyRules=117,agentExpectedRules=117 WHERE id=1',[now]);
await runtime.executeRaw("UPDATE forward_group_members SET healthStatus='healthy',lastCheckedAt=? WHERE groupId=? AND hostId=1",[now,entryId]);
assert.equal(await hosts.releaseWaitingUpgrade(waiting,Date.now()),false);
const retryId=await hosts.requestHostAgentUpgrade(1,"2.2.219");
await hosts.clearHostAgentUpgradeRequest(1,"confirmed",prior.agentUpgradeId);
assert.equal((await hosts.getHostById(1)).agentUpgradeState,"requested");
await runtime.executeRaw("UPDATE hosts SET agentVersion='2.2.219' WHERE id=1");
assert.equal(await hosts.releaseWaitingUpgrade(waiting,Date.now()),false);
await heartbeatUpgrade(await hosts.getHostById(1),"2.2.219",Date.now());
assert.equal((await hosts.getHostById(1)).agentUpgradeId,retryId);
const recovered=Math.floor(Date.now()/1000);
await runtime.executeRaw("UPDATE hosts SET agentRecoveryCompletedAt=? WHERE id=1",[recovered]);
await runtime.executeRaw("UPDATE forward_group_members SET lastCheckedAt=? WHERE groupId=? AND hostId=1",[recovered,entryId]);
assert.equal(await hosts.releaseWaitingUpgrade(waiting,Date.now()),true);
await runtime.executeRaw('UPDATE "forward_rules" SET "isRunning"=1 WHERE "forwardGroupRuleId">0');
await runtime.executeRaw('UPDATE "forward_rules" SET "targetPort"=8443 WHERE id=100');
await groups.syncForwardGroupRules(portId,{preserveRuntime:true,templateRuleId:100});
const summary=(await groups.getForwardGroups(undefined,{includeRuntime:true,ids:[portId]}))[0].entryRuntime;
assert.equal(summary.nodes.length,4);
for(const node of summary.nodes){assert.ok(node.online);assert.equal(node.runningRuleCount,116);assert.equal(node.expectedRuleCount,117)}
await runtime.executeRaw("UPDATE forward_groups SET listenFamily='ipv4',targetFamily='ipv4' WHERE id=?",[portId]);
await groups.syncForwardGroupRules(portId,{preserveRuntime:true});
const [count]=await runtime.queryRaw<any>("SELECT count(*) AS n FROM forward_rules WHERE forwardGroupRuleId>0 AND listenFamily='ipv4' AND targetFamily='ipv4' AND isRunning=0");
assert.equal(count.n,468);
}finally{globalThis.fetch=realFetch;await runtime.closeDatabase();fs.rmSync(dir,{recursive:true,force:true})}
});
