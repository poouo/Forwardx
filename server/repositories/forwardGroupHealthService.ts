import { dbBool } from "../dbBoolean";
import { eq } from "drizzle-orm";
import { forwardGroupMembers, hosts, tunnels } from "../../drizzle/schema";
import { afterDatabaseCommit, getDb, nowDate } from "../dbRuntime";
import { getHostById, HOST_ONLINE_TTL_MS } from "./hostRepository";
import { getTunnelById, getTunnelExitNodes, getTunnelHops } from "./tunnelRepository";
import { FORWARD_GROUP_CHINA_HEALTH_FRESHNESS_TTL_MS, FORWARD_GROUP_AGENT_HEALTH_FRESHNESS_TTL_MS, forwardGroupChinaHealthStateAt } from "../forwardGroupHealthRecheck";
import { getLastAuthenticatedAgentActivity } from "../agentActivity";
import { setBoundedMapValue } from "../boundedCache";
import { hostTrafficExcluded } from "../../shared/hostTrafficPolicy";
import { getTrafficExcludedHostIds } from "../hostTrafficPolicy";
import { planTunnelTrafficParticipation } from "../hostTrafficRuntimePlan";
import { isTunnelRelayFailover } from "../../shared/tunnelRelay";
import { getPresenceCapableHostLivenessSnapshot } from "../agentFastLiveness";

// One sync only: never share host availability or port-policy snapshots across
// groups/maintenance rounds. Mutable tunnel runtime settings are still re-read.
export type ForwardGroupSyncResources = {
  hosts: Map<number, Awaited<ReturnType<typeof getHostById>>>;
  tunnels: Map<number, any>;
  childByMemberTemplate?: Map<string, any>;
};

export function toDate(value: unknown): Date | null {
  if (!value) return null;
  if (value instanceof Date) return value;
  const n = Number(value);
  if (Number.isFinite(n) && n > 0) return new Date(n > 10_000_000_000 ? n : n * 1000);
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function forwardGroupFailoverDelayMs(group: any) {
  const seconds = Number(group?.failoverSeconds || 60);
  return Math.max(10, Number.isFinite(seconds) ? seconds : 60) * 1000;
}

export function forwardGroupRecoverDelayMs(group: any) {
  const seconds = Number(group?.recoverSeconds || 120);
  return Math.max(10, Number.isFinite(seconds) ? seconds : 120) * 1000;
}

const forwardGroupRuleProbeFreshMs = FORWARD_GROUP_AGENT_HEALTH_FRESHNESS_TTL_MS;

// Only an actual configuration dispatch starts a grace period, never a health
// evaluation or an unchanged maintenance sync. This is deliberately bounded;
// eviction/restart falls back to the usual health checks rather than hiding a
// stopped rule indefinitely.
const pendingRuleSync = new Map<number, number>();
export async function markForwardGroupRulesSyncPending(ruleIds: number[]) {
  await afterDatabaseCommit(() => {
    const since = Math.floor(Date.now() / 1000) * 1000;
    for (const id of ruleIds) {
      setBoundedMapValue(pendingRuleSync, id, since, 20_000);
    }
  });
}

function freshForwardGroupRuleProbe(stat: any, now: Date) {
  const recordedAt = toDate(stat?.recordedAt);
  if (!recordedAt) return null;
  const age = now.getTime() - recordedAt.getTime();
  if (age < -60_000 || age > forwardGroupRuleProbeFreshMs) return null;
  return stat;
}

export type MemberAgentLiveness = {
  hostId: number;
  available: boolean;
  trafficExcluded: boolean;
  recoveryGraceUntil?: number;
  failureSince: Date | null;
  lastOfflineAt: number | null;
  signature: string;
};

export async function resolveMemberAgentLiveness(member: any, nowMs = Date.now()): Promise<MemberAgentLiveness> {
  const hostId = await memberEntryHostId(member).catch(() => 0);
  const host = hostId > 0 ? await getHostById(hostId).catch(() => null) : null;
  let trafficExcluded = hostTrafficExcluded(host);
  if (member.memberType === "tunnel") {
    const tunnel = await getTunnelById(Number(member.tunnelId));
    if (tunnel) {
      const [hops, exits, excluded] = await Promise.all([getTunnelHops(Number(tunnel.id)), getTunnelExitNodes(Number(tunnel.id)), getTrafficExcludedHostIds()]);
      const plan = planTunnelTrafficParticipation(tunnel, hops, exits, [Number(tunnel.entryHostId)], excluded);
      trafficExcluded ||= !dbBool(plan.tunnel.isEnabled) && dbBool(tunnel.isEnabled);
      // Standalone tunnel members still depend on their fixed transit/exit.
      if (!Number(tunnel.exitGroupId) && !dbBool(tunnel.loadBalanceEnabled)) trafficExcluded ||= excluded.has(Number(tunnel.exitHostId));
      if (!isTunnelRelayFailover(tunnel, hops)) trafficExcluded ||= hops.slice(1, -1).some((hop: any) => excluded.has(Number(hop.hostId)));
    }
  }
  const fastState = hostId > 0 ? getPresenceCapableHostLivenessSnapshot(hostId) : null;
  const authenticatedAt = hostId > 0 ? getLastAuthenticatedAgentActivity(hostId) || 0 : 0;
  const heartbeatAt = toDate((host as any)?.lastHeartbeat)?.getTime() || 0;
  // Once a host advertises lightweight presence, only that explicit signal is
  // allowed to move its failure window. A delayed log/traffic report is still
  // useful to the legacy 150-second UI fallback, but must not postpone DDNS
  // failover after the presence loop has stopped.
  const lastSeenAt = fastState
    ? Number(fastState.lastSeenAt || 0)
    : Math.max(authenticatedAt, heartbeatAt);
  const legacyActivityRecently = lastSeenAt > 0 && nowMs - Math.min(lastSeenAt, nowMs) <= HOST_ONLINE_TTL_MS;
  const lifecycleAt = toDate((host as any)?.createdAt)?.getTime()
    || toDate((host as any)?.updatedAt)?.getTime()
    || nowMs;
  const confirmedOffline = fastState?.confirmedOffline === true;
  // A registered presence-capable host remains indeterminate/available during
  // startup grace. Only its generation-safe timer may confirm it offline.
  // Legacy hosts have no such timer, so their last known activity keeps the
  // existing 150-second compatibility window. A lone DB status flag is not a
  // hard health signal while that activity is still fresh.
  const available = !!host && !trafficExcluded && (fastState
    ? !confirmedOffline
    : legacyActivityRecently);
  const failureAt = lastSeenAt > 0 ? Math.min(lastSeenAt, nowMs) : Math.min(lifecycleAt, nowMs);
  const lastOfflineAt = Number(fastState?.lastOfflineAt || 0) || null;
  return {
    hostId,
    available,
    trafficExcluded,
    recoveryGraceUntil: host?.agentRecoveryStartedAt && !host.agentRecoveryCompletedAt && (host.agentUpgradeState==="requested" || host.agentUpgradeState==="confirmed") && host.agentUpgradeRequestedAt && host.agentRecoveryStartedAt >= host.agentUpgradeRequestedAt && host.agentRecoveryStartedAt.getTime()-host.agentUpgradeRequestedAt.getTime()<600000 ? host.agentRecoveryStartedAt.getTime()+15*60000 : 0,
    failureSince: available ? null : new Date(failureAt),
    lastOfflineAt,
    signature: [
      hostId,
      available ? 1 : 0,
      trafficExcluded ? 1 : 0,
      confirmedOffline ? 1 : 0,
      Number(fastState?.transitionEpoch || 0),
      lastOfflineAt || 0,
    ].join(":"),
  };
}

export function agentHealthSampleIsCurrent(liveness: MemberAgentLiveness, sampleAt: unknown) {
  if (!liveness.lastOfflineAt) return true;
  const sampleTime = toDate(sampleAt)?.getTime() || 0;
  return sampleTime > liveness.lastOfflineAt;
}

export async function memberEntryHostId(member: any, resources?: ForwardGroupSyncResources) {
  if (member.memberType === "host") return Number(member.hostId || 0);
  const tunnel = resources ? resources.tunnels.get(Number(member.tunnelId)) : await getTunnelById(Number(member.tunnelId));
  return Number(tunnel?.entryHostId || 0);
}

type ForwardGroupRuleHealthSnapshot = {
  children: any[];
  enabledTemplateIds: Set<number>;
  probes: Map<number, any>;
};

export async function evaluateMemberHealth(member: any, group: any, snapshot: ForwardGroupRuleHealthSnapshot) {
  const db = await getDb();
  const now = nowDate();
  const agentLiveness = await resolveMemberAgentLiveness(member, now.getTime());
  const childRules = snapshot.children.filter((rule) => Number(rule.forwardGroupMemberId) === Number(member.id) && !dbBool(rule.pendingDelete));
  let healthy = false;
  let chinaHealthPending = false;
  let latencyMs: number | null = null;
  let message = "";
  let observedFailureSince: Date | null = null;
  let agentHealthPending = false;
  let agentFailureFinal = false;
  let allRuleHealthAgentFinal = false;
  let nextProbeExpiryAt: number | null = null;
  let ruleFailure = false;

  if (agentLiveness.trafficExcluded) {
    message = "主机流量达到故障转移阈值，已暂停组调度";
    agentFailureFinal = true;
    observedFailureSince = now;
  } else if (!dbBool(member?.isEnabled)) {
    message = "Member disabled";
  } else if (childRules.length === 0) {
    message = "No forwarding rule is using this group yet";
  } else {
    const activeChildRules = (childRules as any[])
      .filter((rule: any) => snapshot.enabledTemplateIds.has(Number(rule.forwardGroupRuleId || 0)));

    if (activeChildRules.length === 0) {
      message = "No enabled forwarding rule is using this group member";
    } else if (!agentLiveness.available) {
      observedFailureSince = agentLiveness.failureSince || now;
      message = "Member Agent offline";
    } else {
      healthy = true;
      allRuleHealthAgentFinal = true;
      const latencies: number[] = [];
      for (const rule of activeChildRules as any[]) {
        if (!dbBool(rule.isEnabled) || dbBool(rule.pendingDelete)) {
          healthy = false;
          ruleFailure = true;
          message = "Member rule disabled";
          break;
        }
        const latestStat = snapshot.probes.get(Number(rule.id));
        const syncSince = pendingRuleSync.get(Number(rule.id));
        if (syncSince !== undefined) {
          const probeIsNew = (toDate(latestStat?.recordedAt)?.getTime() ?? 0) >= syncSince;
          const reportedFailure = !!rule.runtimeDiagnostic
            || (probeIsNew && String(latestStat?.healthStatus) === "unhealthy");
          if ((!dbBool(rule.isRunning) || !probeIsNew) && !reportedFailure) {
            healthy = false;
            allRuleHealthAgentFinal = false;
            const expiresAt = syncSince + forwardGroupRuleProbeFreshMs;
            if (now.getTime() < expiresAt) {
              agentHealthPending = true;
              nextProbeExpiryAt = nextProbeExpiryAt === null ? expiresAt : Math.min(nextProbeExpiryAt, expiresAt);
              message = "Waiting for Agent rule sync and health result";
              continue;
            }
            ruleFailure = true;
            observedFailureSince = new Date(expiresAt);
            message = "Agent rule sync confirmation expired";
            break;
          }
          pendingRuleSync.delete(Number(rule.id));
        }
        if (!dbBool(rule.isRunning)) {
          healthy = false;
          ruleFailure = true;
          message = "Member rule not running yet";
          break;
        }
        if (!agentHealthSampleIsCurrent(agentLiveness, latestStat?.recordedAt)) {
          healthy = false;
          allRuleHealthAgentFinal = false;
          agentHealthPending = true;
          message = "Waiting for Agent health result after reconnect";
          continue;
        }
        const stat = freshForwardGroupRuleProbe(latestStat, now);
        if (!stat) {
          healthy = false;
          allRuleHealthAgentFinal = false;
          const recordedAt = toDate(latestStat?.recordedAt);
          if (recordedAt) {
            agentFailureFinal = true;
            ruleFailure = true;
            observedFailureSince = new Date(recordedAt.getTime() + forwardGroupRuleProbeFreshMs);
            message = "Agent health result expired";
          } else {
            const waitingSince = toDate(member.lastCheckedAt) || toDate(group.updatedAt) || toDate(group.createdAt) || now;
            const expiresAt = waitingSince.getTime() + forwardGroupRuleProbeFreshMs;
            if (now.getTime() >= expiresAt) {
              agentFailureFinal = true;
              ruleFailure = true;
              observedFailureSince = new Date(expiresAt);
              message = "Agent health result missing for 5 minutes";
            } else {
              agentHealthPending = true;
              nextProbeExpiryAt = nextProbeExpiryAt === null ? expiresAt : Math.min(nextProbeExpiryAt, expiresAt);
              message = "Waiting for Agent health result";
            }
          }
          if (ruleFailure) break;
          continue;
        }
        const recordedAt = toDate(stat.recordedAt);
        if (recordedAt) {
          const expiresAt = recordedAt.getTime() + forwardGroupRuleProbeFreshMs;
          nextProbeExpiryAt = nextProbeExpiryAt === null ? expiresAt : Math.min(nextProbeExpiryAt, expiresAt);
        }
        const agentHealthStatus = String(stat.healthStatus || "").trim().toLowerCase();
        if (agentHealthStatus === "unknown") {
          healthy = false;
          allRuleHealthAgentFinal = false;
          agentHealthPending = true;
          message = "Waiting for Agent health decision";
          continue;
        }
        if (agentHealthStatus === "unhealthy") {
          healthy = false;
          agentFailureFinal = true;
          ruleFailure = true;
          message = "Agent health check failed";
          break;
        }
        if (agentHealthStatus !== "healthy") allRuleHealthAgentFinal = false;
        if (agentHealthStatus !== "healthy" && dbBool(stat.isTimeout)) {
          healthy = false;
          ruleFailure = true;
          message = "Latency probe timeout";
          break;
        }
        if (stat && typeof stat.latencyMs !== "undefined" && stat.latencyMs !== null) {
          latencies.push(Number(stat.latencyMs));
        }
      }
      if (healthy && dbBool(group.chinaHealthCheckEnabled)) {
        const chinaStatus = agentHealthSampleIsCurrent(agentLiveness, member.chinaHealthCheckedAt)
          ? forwardGroupChinaHealthStateAt(member, now.getTime())
          : "pending";
        if (chinaStatus === "unhealthy") {
          healthy = false;
          message = "国内健康度检测超时";
        } else if (chinaStatus === "stale") {
          healthy = false;
          message = "国内健康度检测数据已过期";
          const checkedAt = toDate(member.chinaHealthCheckedAt);
          if (checkedAt) observedFailureSince = new Date(checkedAt.getTime() + FORWARD_GROUP_CHINA_HEALTH_FRESHNESS_TTL_MS);
        } else if (chinaStatus !== "healthy") {
          healthy = false;
          chinaHealthPending = true;
          message = "等待国内健康度检测数据";
        } else if (typeof member.chinaHealthLatencyMs === "number") {
          latencies.push(Number(member.chinaHealthLatencyMs));
        }
      }
      if (healthy) {
        latencyMs = latencies.length > 0 ? Math.round(latencies.reduce((sum, v) => sum + v, 0) / latencies.length) : null;
        message = latencies.length > 0 ? "Latency probe normal" : "Rule is running, waiting for latency probe data";
      }
    }
  }

  const healthPending = !ruleFailure && (agentHealthPending || chinaHealthPending);
  const prevFailure = toDate(member.failureSince);
  const prevHealthy = toDate(member.healthySince);
  let failureSince = healthy || healthPending ? null : (prevFailure || observedFailureSince || now);
  if (failureSince && observedFailureSince && observedFailureSince.getTime() < failureSince.getTime()) {
    failureSince = observedFailureSince;
  }
  const healthySince = healthy ? (prevHealthy || now) : null;
  const nextHealthStatus = healthy ? "healthy" : healthPending ? "unknown" : "unhealthy";
  const sameTime = (left: unknown, right: Date | null) => {
    const leftTime = toDate(left)?.getTime() ?? null;
    const rightTime = right?.getTime() ?? null;
    return leftTime === rightTime;
  };
  const lastCheckedAt = toDate(member.lastCheckedAt);
  const healthStateChanged = String(member.healthStatus || "unknown") !== nextHealthStatus
    || !sameTime(member.failureSince, failureSince)
    || !sameTime(member.healthySince, healthySince);
  const healthSnapshotDue = agentLiveness.available
    && (!lastCheckedAt || now.getTime() - lastCheckedAt.getTime() >= 5 * 60 * 1000);
  if (healthStateChanged || healthSnapshotDue) {
    await db.update(forwardGroupMembers).set({
      healthStatus: nextHealthStatus,
      lastLatencyMs: latencyMs,
      failureSince,
      healthySince,
      ...(agentLiveness.available ? { lastCheckedAt: now } : {}),
      updatedAt: now,
    } as any).where(eq(forwardGroupMembers.id, member.id));
  }

  const failedLongEnough = agentFailureFinal
    || (!!failureSince && Date.now() - failureSince.getTime() >= forwardGroupFailoverDelayMs(group));
  const recoveredLongEnough = (healthy && allRuleHealthAgentFinal)
    || (!!healthySince && Date.now() - healthySince.getTime() >= forwardGroupRecoverDelayMs(group));
  return {
    ...member,
    healthy,
    healthPending,
    chinaHealthPending,
    latencyMs,
    message,
    failureSince,
    healthySince,
    failedLongEnough,
    recoveredLongEnough,
    nextProbeExpiryAt,
    agentLivenessSignature: agentLiveness.signature,
  };
}
