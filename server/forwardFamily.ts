import { isIP } from "node:net";
import { resolve4, resolve6 } from "node:dns/promises";
import { isAgentVersionAtLeast } from "./agentRouteUtils";

export type Family = "ipv4" | "ipv6" | null;
type Policy = { listenFamily?: string | null; targetFamily?: string | null };
const family = (value: unknown): Family => value === "ipv4" || value === "ipv6" ? value : null;

export function effectiveFamilies(group: Policy, rule: Policy = {}) {
  return {
    listenFamily: family(group.listenFamily) ?? family(rule.listenFamily),
    targetFamily: family(group.targetFamily) ?? family(rule.targetFamily),
  };
}

export function checkFamilyBackend(policy: Policy, tool: string, agents: Array<{agentVersion?: string | null} | undefined> = []) {
  if (!policy.listenFamily && !policy.targetFamily) return;
  if (!["realm","socat","gost","nginx"].includes(tool)) throw new Error("地址族限制仅支持 Realm、Socat、GOST 和 Nginx 普通端口转发");
  if (policy.listenFamily && agents.some(host=>!isAgentVersionAtLeast(host?.agentVersion,"2.2.220")))
    throw new Error("限制入口监听前，请将所有入口 Agent 升级到 v2.2.220 或以上，以支持协议守卫");
}

export async function familyTarget(raw: string, wanted: Family, query: (host: string) => Promise<string[]> = wanted === "ipv6" ? resolve6 : resolve4) {
  const host=raw.trim().replace(/^\[|\]$/g,"");
  if (!wanted) return host;
  const version=wanted==="ipv6" ? 6 : 4;
  if (isIP(host)) {
    if (isIP(host)!==version || /^::ffff:/i.test(host)) throw new Error("目标地址与回源地址族不匹配");
    return host;
  }
  const addresses=await query(host).catch(()=>[] as string[]);
  const address=addresses.find(a=>isIP(a)===version && !/^::ffff:/i.test(a));
  if (!address) throw new Error("目标域名无法解析到 " + (version===4 ? "A" : "AAAA") + " 记录");
  return address;
}

export async function ruleFamilies(input: Policy & {targetIp?:string;failoverEnabled?:boolean}, group:any, previous:any={}, tunnel=false) {
  if(tunnel || (group && group.groupMode!=="port")) return {listenFamily:null,targetFamily:null};
  const overrides={
    listenFamily:family(input.listenFamily===undefined ? previous.listenFamily : input.listenFamily),
    targetFamily:family(input.targetFamily===undefined ? previous.targetFamily : input.targetFamily),
  };
  const effective=effectiveFamilies(group || {},overrides);
  if(effective.targetFamily){
    if(input.failoverEnabled ?? previous.failoverEnabled) throw new Error("主备目标暂不支持限制回源地址族");
    await familyTarget(input.targetIp ?? previous.targetIp,effective.targetFamily);
  }
  return overrides;
}

export const guardBindAddress=(value:unknown)=>value==="ipv4"?"0.0.0.0":value==="ipv6"?"::":undefined;

export function socatListen(proto:"TCP"|"UDP",port:number,value:unknown){
  const options=["fork","reuseaddr"];
  if(proto==="TCP") options.push("backlog=128");
  if(value!=="ipv4") options.push(value==="ipv6"?"ipv6only=1":"ipv6only=0");
  return proto+(value==="ipv4"?"4":"6")+"-LISTEN:"+port+","+options.join(",");
}
