import { isIP } from "node:net";
import { z } from "zod";
import { isValidTargetHost } from "../shared/ruleTarget";

// Match configured destinations only. Never expand an address to every service
// on the same CDN, or classify arbitrary encrypted payloads as Shadowsocks.
function endpoint(host: string, port: number) {
  const name = host.toLowerCase().replace(/\.$/, "");
  return !name.includes("%") && isIP(name) === 6 ? new URL("http://[" + name + "]").hostname + ":" + port : name + ":" + port;
}

export const blockedForwardTargetsSchema = z.string().max(32768).transform((value, ctx) => {
  const targets = new Set<string>();
  for (const [index, raw] of value.split("\n").entries()) {
    const line = raw.trim();
    if (!line) continue;
    const match = /^(?:\[([\da-f:.]+)\]|([^:\s]+)):(\d{1,5})$/i.exec(line);
    const host = match?.[1] ?? match?.[2] ?? "";
    const port = Number(match?.[3]);
    if (!match || (match[1] ? isIP(host) !== 6 : !isValidTargetHost(host.replace(/\.$/, ""))) || port < 1 || port > 65535) {
      ctx.addIssue({ code: "custom", message: `第 ${index + 1} 行需要填写有效的地址和端口` });
      return z.NEVER;
    }
    targets.add(endpoint(host, port));
  }
  return [...targets].join("\n");
});

type Destination = { targetIp?: unknown; targetPort?: unknown; failoverEnabled?: unknown; failoverTargets?: unknown };

export function blockedTargetMatcher(saved?: string | null) {
  const blocked = new Set(saved?.split("\n").filter(Boolean));
  const matches = (target: Destination) => typeof target?.targetIp === "string"
    && blocked.has(endpoint(target.targetIp.trim(), Number(target.targetPort)));
  return (rule: Destination) => {
    if (!blocked.size) return false;
    if (matches(rule)) return true;
    if (Number(rule.failoverEnabled) !== 1 && rule.failoverEnabled !== "true") return false;
    let backups = rule.failoverTargets;
    if (typeof backups === "string") {
      try { backups = JSON.parse(backups); } catch { return false; }
    }
    return Array.isArray(backups) && backups.some(matches);
  };
}

export function gateBlockedTargets<T extends Record<string, any>>(rules: T[], matches: (rule: Destination) => boolean): T[] {
  return rules.map(rule => matches(rule) ? { ...rule, isEnabled: false, resourceAccessDenied: true } : rule);
}
