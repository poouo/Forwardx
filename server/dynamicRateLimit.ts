import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import {
  forwardRules,
  subscriptionPlans,
  trafficBillingConfigs,
  userSubscriptions,
  users,
} from "../drizzle/schema";
import {
  dynamicRateLimitTransition,
  parseDynamicRateLimit,
  resolveDynamicRateLimitReleaseMbps,
  resolveDynamicRateLimitTriggerMbps,
  type DynamicRateLimitConfig,
} from "../shared/dynamicRateLimit";
import * as db from "./db";
import { getDb, queryRaw } from "./dbRuntime";
import { quoteIdentifier } from "./dbCompat";
import { pushAgentRefresh } from "./agentEvents";

function addPolicy(policies: Map<number, DynamicRateLimitConfig>, userId: number, config: DynamicRateLimitConfig, fallbackMbps: number) {
  if (!config.enabled || userId <= 0) return;
  const triggerMbps = resolveDynamicRateLimitTriggerMbps(config, fallbackMbps);
  if (config.limitMbps >= triggerMbps) return;
  const existing = policies.get(userId);
  const releaseMbps = resolveDynamicRateLimitReleaseMbps(config);
  if (!existing) {
    policies.set(userId, { ...config, triggerMbps, releaseMbps });
    return;
  }
  policies.set(userId, {
    enabled: true,
    triggerMbps: Math.min(existing.triggerMbps, triggerMbps),
    releaseMbps: Math.min(existing.releaseMbps, releaseMbps),
    triggerWindowMinutes: Math.min(existing.triggerWindowMinutes, config.triggerWindowMinutes),
    limitMbps: Math.min(existing.limitMbps, config.limitMbps),
    releaseWindowMinutes: Math.max(existing.releaseWindowMinutes, config.releaseWindowMinutes),
  });
}

async function getDynamicRateLimitPolicies(now: number) {
  const connection = await getDb();
  if (!connection) return new Map<number, DynamicRateLimitConfig>();
  const nowSec = Math.floor(now / 1000);
  const policies = new Map<number, DynamicRateLimitConfig>();
  const subscriptions = await connection.select({
    userId: userSubscriptions.userId,
    planSnapshot: userSubscriptions.planSnapshot,
    rateLimitMbps: subscriptionPlans.rateLimitMbps,
    dynamicRateLimit: subscriptionPlans.dynamicRateLimit,
  }).from(userSubscriptions).leftJoin(subscriptionPlans, eq(userSubscriptions.planId, subscriptionPlans.id))
    .where(and(eq(userSubscriptions.status, "active"), or(isNull(userSubscriptions.expiresAt), sql`${userSubscriptions.expiresAt} > ${nowSec}`)));
  for (const subscription of subscriptions) {
    let config = parseDynamicRateLimit(subscription.dynamicRateLimit);
    let fallbackRateLimit = Number(subscription.rateLimitMbps) || 0;
    if (subscription.planSnapshot) {
      try {
        const snapshot = JSON.parse(subscription.planSnapshot);
        if (snapshot.dynamicRateLimit !== undefined) config = parseDynamicRateLimit(snapshot.dynamicRateLimit);
        if (snapshot.rateLimitMbps !== undefined) fallbackRateLimit = Number(snapshot.rateLimitMbps) || 0;
      } catch { /* Use the live plan for legacy or unreadable snapshots. */ }
    }
    addPolicy(policies, Number(subscription.userId), config, fallbackRateLimit);
  }

  const billingEnabled = await db.isTrafficBillingEnabled();
  const billingConfigs = billingEnabled
    ? await connection.select().from(trafficBillingConfigs).where(eq(trafficBillingConfigs.enabled, true)).catch(() => [])
    : [];
  const configured = (billingConfigs as any[]).filter(config => parseDynamicRateLimit(config.dynamicRateLimit).enabled);
  if (configured.length) {
    const hostIds = configured.filter(config => config.resourceType === "host").map(config => Number(config.resourceId));
    const tunnelIds = configured.filter(config => config.resourceType === "tunnel").map(config => Number(config.resourceId));
    const groupIds = configured.filter(config => config.resourceType === "forward_group").map(config => Number(config.resourceId));
    const conditions = [
      ...(hostIds.length ? [inArray(forwardRules.hostId, hostIds)] : []),
      ...(tunnelIds.length ? [inArray(forwardRules.tunnelId, tunnelIds)] : []),
      ...(groupIds.length ? [inArray(forwardRules.forwardGroupId, groupIds)] : []),
    ];
    const rules = await connection.select().from(forwardRules).where(and(
      eq(forwardRules.isEnabled, true), eq(forwardRules.pendingDelete, false), or(...conditions),
    ));
    const configByResource = new Map<string, any>(configured.map(config => [`${config.resourceType}:${Number(config.resourceId)}`, config]));
    const ruleUserIds = [...new Set((rules as any[]).map(rule => Number(rule.userId)).filter(id => id > 0))];
    const userLimits = ruleUserIds.length ? await connection.select({
      id: users.id, gostRateLimitIn: users.gostRateLimitIn, gostRateLimitOut: users.gostRateLimitOut,
    }).from(users).where(inArray(users.id, ruleUserIds)) : [];
    const fallbackByUser = new Map<number, number>((userLimits as any[]).map((user: any) => [Number(user.id), Math.max(Number(user.gostRateLimitIn) || 0, Number(user.gostRateLimitOut) || 0)]));
    const tunnelCache = new Map<number, any>();
    for (const rule of rules as any[]) {
      const candidates = [
        ...(Number(rule.forwardGroupId) > 0 ? [["forward_group", Number(rule.forwardGroupId)] as const] : []),
        ...(Number(rule.tunnelId) > 0 ? [["tunnel", Number(rule.tunnelId)] as const] : []),
        ...(Number(rule.hostId) > 0 ? [["host", Number(rule.hostId)] as const] : []),
      ];
      const config = candidates.map(([type, id]) => configByResource.get(`${type}:${id}`)).find(Boolean);
      if (!config) continue;
      let resourceLimit = 0;
      if (config.resourceType === "tunnel") {
        if (!tunnelCache.has(Number(config.resourceId))) tunnelCache.set(Number(config.resourceId), await db.getTunnelById(Number(config.resourceId)));
        resourceLimit = Number(tunnelCache.get(Number(config.resourceId))?.rateLimitMbps) || 0;
      }
      addPolicy(policies, Number(rule.userId), parseDynamicRateLimit(config.dynamicRateLimit),
        Number(rule.rateLimitMbps) || resourceLimit || fallbackByUser.get(Number(rule.userId)) || 0);
    }
  }
  return policies;
}

async function refreshUserRules(userId: number) {
  const rules = await db.getForwardRulesForUserSync(userId);
  const hostIds = new Set<number>();
  const tunnelIds = new Set<number>();
  for (const rule of rules as any[]) {
    if (Number(rule.hostId) > 0) hostIds.add(Number(rule.hostId));
    if (Number(rule.tunnelId) > 0) tunnelIds.add(Number(rule.tunnelId));
  }
  for (const tunnelId of tunnelIds) {
    const tunnel = await db.getTunnelById(tunnelId);
    if (!tunnel) continue;
    hostIds.add(Number(tunnel.entryHostId));
    hostIds.add(Number(tunnel.exitHostId));
    for (const hop of await db.getTunnelHops(tunnelId)) hostIds.add(Number(hop.hostId));
  }
  for (const hostId of hostIds) if (hostId > 0) pushAgentRefresh(hostId, "dynamic-rate-limit", { urgent: true });
}

export async function reconcileDynamicRateLimits(now = Date.now()) {
  const connection = await getDb();
  if (!connection) return 0;
  const policies = await getDynamicRateLimitPolicies(now);
  const activeRows = await connection.select({ id: users.id }).from(users).where(eq(users.dynamicRateLimitActive, true));
  const userIds = Array.from(new Set([...policies.keys(), ...(activeRows as any[]).map((row: any) => Number(row.id))]));
  if (!userIds.length) return 0;
  const counters = await connection.select({
    userId: users.id,
    dynamicRateLimitActive: users.dynamicRateLimitActive,
    dynamicRateLimitMbps: users.dynamicRateLimitMbps,
    dynamicRateLimitChangedAt: users.dynamicRateLimitChangedAt,
  }).from(users).where(inArray(users.id, userIds));
  const activeByUser = new Map<number, boolean>((counters as any[]).map((row: any) => [Number(row.userId), row.dynamicRateLimitActive]));
  const existingLimitByUser = new Map<number, number>((counters as any[]).map((row: any) => [Number(row.userId), Number(row.dynamicRateLimitMbps) || 0]));
  const changedAtByUser = new Map<number, number>((counters as any[]).map((row: any) => [Number(row.userId), row.dynamicRateLimitChangedAt ? new Date(row.dynamicRateLimitChangedAt).getTime() : 0]));
  const byWindow = new Map<number, number[]>();
  for (const [userId, policy] of policies) {
    for (const windowMinutes of new Set([policy.triggerWindowMinutes, policy.releaseWindowMinutes])) {
      const ids = byWindow.get(windowMinutes) || [];
      ids.push(userId);
      byWindow.set(windowMinutes, ids);
    }
  }
  const averages = new Map<string, number>();
  for (const [windowMinutes, ids] of byWindow) {
    const since = Math.floor((now - windowMinutes * 60_000) / 1000);
    const q = quoteIdentifier;
    const samples = await queryRaw<any>(
      `SELECT r.${q("userId")} AS ${q("userId")}, COALESCE(SUM(s.${q("bytesIn")} + s.${q("bytesOut")}), 0) AS ${q("bytes")}
         FROM ${q("traffic_stats")} s INNER JOIN ${q("forward_rules")} r ON r.${q("id")} = s.${q("ruleId")}
        WHERE r.${q("userId")} IN (${ids.map(() => "?").join(",")})
          AND s.${q("recordedAt")} BETWEEN ? AND ? GROUP BY r.${q("userId")}`,
      [...ids, since, Math.floor(now / 1000)],
    );
    for (const row of samples) averages.set(`${windowMinutes}:${Number(row.userId)}`, (Number(row.bytes) || 0) * 8 / (windowMinutes * 60) / 1_000_000);
  }
  let changed = 0;
  for (const userId of userIds) {
    const policy = policies.get(userId);
    const wasActive = activeByUser.get(userId) === true;
    let nextActive = false;
    let nextLimit = 0;
    if (policy) {
      const measurementWindow = wasActive ? policy.releaseWindowMinutes : policy.triggerWindowMinutes;
      const changedAt = changedAtByUser.get(userId) || 0;
      nextActive = dynamicRateLimitTransition({
        active: wasActive,
        averageMbps: averages.get(`${measurementWindow}:${userId}`) || 0,
        policy,
        windowReady: (!wasActive || existingLimitByUser.get(userId) === policy.limitMbps)
          && (!changedAt || now - changedAt >= measurementWindow * 60_000),
      });
      if (nextActive) nextLimit = policy.limitMbps;
    }
    if (nextActive === wasActive && nextLimit === existingLimitByUser.get(userId)) continue;
    await db.updateUserTrafficSettings(userId, { dynamicRateLimitActive: nextActive, dynamicRateLimitMbps: nextLimit, dynamicRateLimitChangedAt: new Date(now) } as any);
    await refreshUserRules(userId);
    changed++;
  }
  return changed;
}
