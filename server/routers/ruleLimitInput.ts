import { z } from "zod";
import { lacksRuleAccessSupport } from "../ruleAccessLimits";
import { hasRuleAccessLimits, RULE_MAX_CONNECTIONS, RULE_MAX_IPS } from "../../shared/ruleLimits";
import * as db from "../db";
import { supportsRuntimeSync } from "../agentRouteUtils";

export const ruleLimitInputShape = {
  maxConnections: z.number().int().min(0).max(RULE_MAX_CONNECTIONS).optional(),
  maxIPs: z.number().int().min(0).max(RULE_MAX_IPS).optional(),
  rateLimitMbps: z.number().int().min(0).max(1_000_000).optional(),
  trafficLimit: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  trafficMode: z.enum(["outbound", "both", "max"]).optional(),
  createdAt: z.coerce.date().optional(),
  expiresAt: z.coerce.date().nullable().optional(),
};
export function ruleLimitPatch(input: Record<string, any>) {
  return Object.fromEntries([...Object.keys(ruleLimitInputShape), "adminManaged"]
    .filter(key => input[key] !== undefined).map(key => [key, input[key]]));
}
export function hasRuleLimitInput(input: Record<string, any>) {
  return Object.keys(ruleLimitInputShape).some(key => input[key] !== undefined);
}
export function validateRuleLimitInput(role: string, input: Record<string, any>, existing?: Record<string, any>) {
  if (hasRuleLimitInput(input) && role !== "admin") throw new Error("仅管理员可修改单条规则的限额和有效期");
  const createdAt = input.createdAt ?? existing?.createdAt ?? new Date();
  const expiresAt = input.expiresAt !== undefined ? input.expiresAt : existing?.expiresAt;
  if (expiresAt && new Date(expiresAt).getTime() <= new Date(createdAt).getTime()) {
    throw new Error("到期时间必须晚于创建时间");
  }
}

export async function validateRuleLimitTargets(rule: Record<string, any>) {
  const accessLimited = hasRuleAccessLimits(rule);
  const rateLimited = Number(rule.rateLimitMbps) > 0;
  if (!accessLimited && !rateLimited) return;
  let hostIds: number[] = [];
  if (rule.forwardGroupId) hostIds = await db.getForwardGroupRuleEntryHostIds(Number(rule.forwardGroupId));
  else if (rule.tunnelId) {
    const tunnel = await db.getTunnelById(Number(rule.tunnelId));
    if (tunnel?.entryGroupId) hostIds = await db.getForwardGroupRuleEntryHostIds(Number(tunnel.entryGroupId));
    else if (tunnel) hostIds = [Number(tunnel.entryHostId)];
  } else if (rule.hostId) hostIds = [Number(rule.hostId)];
  for (const id of new Set(hostIds)) {
    if (accessLimited && lacksRuleAccessSupport(id)) {
      throw new Error("单条规则的连接数和 IP 限制需要升级入口 Agent，请先升级 Agent");
    }
    if (!rateLimited) continue;
    const host = await db.getHostById(id);
    if (!supportsRuntimeSync(host?.agentVersion)) throw new Error("单条规则限速需要入口 Agent 2.2.187 或以上，请先升级 Agent");
  }
}
