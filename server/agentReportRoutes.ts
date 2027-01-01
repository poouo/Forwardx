import { Router, Request, Response } from "express";
import { observeProbeHealth, validateIpSwitchClaim } from "./hostProbeHealth";
import { matchesUrlProbeReport } from "./urlProbe";
import { claimIpSwitchAgentTask, completeIpSwitchAgentTask } from "./agentIpSwitchTasks";
import * as db from "./db";
import { appEnabled } from "./panelApps";
import { sourceAnalyticsEnabled, parseSourceObservations, recordOperationsTraffic, recordOperationsSources } from "./repositories/operationsRepository";
import { reconcileRuleLimits, recordRuleQuotaTraffic } from "./ruleLimits";
import { isHostMetricsWatching, pushAgentRefresh } from "./agentEvents";
import {
  isAgentForwardGroupLatencyResult,
  isAgentHostProbeServiceResult,
  isAgentHostTrafficStat,
  isAgentTcpingResult,
  isAgentTrafficStat,
  isAgentTunnelTcpingResult,
  normalizeAgentProbeCounts,
  hasAgentProbeCounter,
  type AgentForwardGroupLatencyResult,
  type AgentHostProbeServiceResult,
  type AgentHostTrafficStat,
  type AgentTcpingResult,
  type AgentTrafficStat,
  type AgentTunnelTcpingResult,
} from "../shared/agentDtos";
import { recordForwardGroupAutoHopLatency } from "./forwardGroupAutoLatencyState";
import { getTunnelAutoHopAggregate, recordTunnelAutoHopLatency } from "./tunnelAutoLatencyState";
import { getTunnelMultiEntryLatency, recordTunnelMultiEntryLatency, type TunnelEntryLatencyDetail } from "./tunnelMultiEntryLatencyState";
import { tunnelMultiEntryProbeMessage } from "./tunnelMultiEntryProbeMessage";
import { completeLookingGlassAgentTask, updateLookingGlassAgentTaskProgress, type LookingGlassMethod } from "./lookingGlassAgentTasks";
import { completeIperf3AgentTask } from "./iperf3AgentTasks";
import { claimLinkSpeedTask, reportLinkSpeedTask } from "./linkSpeedTasks";
import { completePluginAgentTask } from "./pluginAgentTasks";
import { completeStreamUnlockAgentTask, updateStreamUnlockAgentTaskProgress } from "./streamUnlockAgentTasks";
import type { StreamUnlockFamily } from "../shared/streamUnlock";

function normalizeStreamUnlockFamily(value: unknown): StreamUnlockFamily {
  const family = String(value || "").trim().toLowerCase();
  return family === "ipv4" || family === "ipv6" ? family : "both";
}
import { getAgentHostIdentityFromRequest } from "./agentAuth";
import { applyTrafficMultiplier, normalizeTrafficMultiplier } from "../shared/trafficMultiplier";
import { planTrafficBytes } from "../shared/planTraffic";
import { mapWithConcurrency } from "./asyncPool";
import { forwardGroupProbeTopologyKey, tunnelProbeTopologyKey } from "./probeTopology";
import { isReverseTunnel } from "../shared/tunnelDirection";
import { observeReverseTunnelConnection, reverseTunnelProbeKey } from "./reverseTunnelStatus";
import { trafficBillingUserLockKey, withKeyedTaskLock } from "./keyedTaskLock";
import { isTunnelRelayFailover, tunnelRelayCandidates } from "../shared/tunnelRelay";
import { tunnelRuntimeFamily } from "./tunnelRuntimePlan";
import { isForwardXWireGuardV2 } from "./forwardXWireGuard";
import { exitGroupUsesMultipleExits, orderedTunnelProbeExtraExits } from "../shared/exitStrategy";
import { chainTunnelExitProbeBranches } from "./tunnelExitStrategy";
import { isRuleLatencyReportMethodCompatible } from "../shared/latencyProbe";
import { completeSupportBundleHost } from "./supportBundle";
import {
  combineTunnelRuleLatencySample,
  validateTunnelRuleLatencyReport,
} from "./ruleLatency";
import { clearRuleLatencyQueryCaches } from "./ruleLatencyQueryCache";
import { agentTcpingReportGate } from "./agentTcpingReportGate";
import { selectAgentTrafficReportInterval } from "./agentHeartbeatGate";
import { afterDatabaseCommit } from "./dbRuntime";
import { pruneMapEntries, setBoundedMapValue } from "./boundedCache";
import { probeCounterSnapshot, type ProbeCounterSnapshot } from "./repositories/probeCounterRepository";
import { agentProbeCounterReportGate } from "./agentProbeCounterReportGate";

const VERBOSE_AGENT_REPORTS = /^(1|true|yes|on)$/i.test(String(process.env.FORWARDX_VERBOSE_AGENT_REPORTS || ""));
type ChainExitProbeBranches = ReturnType<typeof chainTunnelExitProbeBranches>;

async function refreshUserRuleAgents(userId: number, reason: string) {
  const rules = await db.getForwardRulesForUserSync(userId);
  const hostIds = new Set<number>();
  const tunnelIds = new Set<number>();
  for (const rule of rules as any[]) {
    if (rule.hostId) hostIds.add(Number(rule.hostId));
    if (rule.tunnelId) tunnelIds.add(Number(rule.tunnelId));
  }
  for (const tunnelId of tunnelIds) {
    const tunnel = await db.getTunnelById(tunnelId);
    if (!tunnel) continue;
    await db.updateTunnel(tunnelId, { isRunning: false } as any);
    hostIds.add(Number(tunnel.entryHostId));
    hostIds.add(Number(tunnel.exitHostId));
  }
  await afterDatabaseCommit(() => {
    for (const hostId of hostIds) {
      if (hostId > 0) pushAgentRefresh(hostId, reason);
    }
  });
}

function cleanTunnelSeriesKey(value: unknown) {
  const key = String(value || "").trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return key.slice(0, 64);
}

function cleanTunnelSeriesLabel(value: unknown, fallback: string) {
  const label = String(value || "").trim().replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ");
  return (label || fallback).slice(0, 96);
}
function isForwardXTunnel(tunnel: any) {
  return String(tunnel?.mode || "").toLowerCase() === "forwardx";
}

function tunnelUsesExtraExitHosts(tunnel: any) {
  return !!tunnel?.loadBalanceEnabled
    && String(tunnel?.loadBalanceStrategy || "").trim().toLowerCase() !== "none";
}

async function withTrafficAccountingUserLocks<T>(userIds: number[], task: () => Promise<T>): Promise<T> {
  const keys = Array.from(new Set(userIds
    .map((id) => Math.floor(Number(id) || 0))
    .filter((id) => id > 0)))
    .sort((left, right) => left - right)
    .map(trafficBillingUserLockKey);
  const run = (index: number): Promise<T> => index >= keys.length
    ? task()
    : withKeyedTaskLock(keys[index], () => run(index + 1));
  return run(0);
}

export function trafficAccountingHostIds(
  rule: any,
  tunnel: any | null,
  entryHostIds: Set<number> | undefined,
  extraExitHostIds: Set<number> | undefined,
) {
  if (!tunnel) return new Set([Number(rule.hostId || 0)]);
  if (isForwardXTunnel(tunnel) || tunnelRuntimeFamily(tunnel) === "gost") {
    return entryHostIds && entryHostIds.size > 0
      ? new Set(entryHostIds)
      : new Set([Number(tunnel.entryHostId || 0)]);
  }
  const ids = new Set<number>([Number(tunnel.exitHostId || 0)]);
  if (tunnelUsesExtraExitHosts(tunnel)) {
    for (const hostId of extraExitHostIds || []) ids.add(Number(hostId));
  }
  return ids;
}

export function shouldAccountForwardRuleTraffic(rule: any, group: any | null, tunnel?: any | null) {
  const groupId = Number(rule?.forwardGroupId || 0);
  const templateId = Number(rule?.forwardGroupRuleId || 0);
  const memberId = Number(rule?.forwardGroupMemberId || 0);
  if (!groupId || !templateId || !memberId) return true;
  if (String(group?.groupMode || "failover") !== "chain") return true;
  const members = [...(group.members || [])]
    .filter((member: any) => !!member.isEnabled)
    .sort((a: any, b: any) => Number(a.priority) - Number(b.priority) || Number(a.id) - Number(b.id));
  const firstMember = members[0] as any;
  // With no relay between two groups the first internal hop consists of
  // parallel exits. Count each once, excluding the external entry listeners
  // which reuse the first member id but run on different hosts.
  if (firstMember?.isChainExit) {
    return members.some((m: any) => m.isChainExit && Number(m.id) === memberId && Number(m.hostId) === Number(rule.hostId));
  }
  if (Number(firstMember?.id || 0) !== memberId) return false;
  const firstHostId = Number(firstMember.memberType === "tunnel" ? tunnel?.entryHostId : firstMember.hostId);
  return firstHostId > 0 && Number(rule?.hostId || 0) === firstHostId;
}

function quotaTrafficMultiplierForRule(rule: any, tunnel: any | null, group: any | null) {
  const groupId = Number(rule?.forwardGroupId || 0);
  if (groupId > 0) {
    if (group && ["port", "chain", "failover"].includes(String(group?.groupMode || "failover"))) {
      return normalizeTrafficMultiplier(group?.trafficMultiplier);
    }
  }
  if (tunnel) return normalizeTrafficMultiplier((tunnel as any).trafficMultiplier);
  return 100;
}

const trafficReportLogIntervalMs = 10_000;
const tcpingReportLogIntervalMs = 30_000;
// Keep one operational traffic summary per host every few minutes. Per-rule
// samples remain opt-in via FORWARDX_VERBOSE_AGENT_REPORTS.
const trafficReportSummaryLogIntervalMs = 5 * 60_000;
const REPORT_LOG_CACHE_MAX = 20_000;
const REPORT_LOG_CACHE_RETENTION_MS = 60 * 60 * 1000;

type TrafficReportLogBucket = {
  lastLoggedAt: number;
  updatedAt: number;
  samples: number;
  bytesIn: number;
  bytesOut: number;
  connectionsMax: number;
};

const trafficReportLogBuckets = new Map<string, TrafficReportLogBucket>();
const reportLogTimes = new Map<string, number>();

function pruneReportLogCaches(now = Date.now()) {
  pruneMapEntries(
    trafficReportLogBuckets,
    (bucket) => !Number.isFinite(bucket.updatedAt) || now - bucket.updatedAt >= REPORT_LOG_CACHE_RETENTION_MS,
  );
  pruneMapEntries(
    reportLogTimes,
    (loggedAt) => !Number.isFinite(loggedAt) || now - loggedAt >= REPORT_LOG_CACHE_RETENTION_MS,
  );
}

const reportLogCacheCleanupTimer = setInterval(() => pruneReportLogCaches(), 10 * 60 * 1000);
reportLogCacheCleanupTimer.unref?.();

function logTrafficReportSample(key: string, label: string, bytesIn: number, bytesOut: number, connections: number) {
  if (!VERBOSE_AGENT_REPORTS) return;
  const now = Date.now();
  const bucket = trafficReportLogBuckets.get(key) || {
    lastLoggedAt: 0,
    updatedAt: now,
    samples: 0,
    bytesIn: 0,
    bytesOut: 0,
    connectionsMax: 0,
  };
  bucket.samples += 1;
  bucket.bytesIn += Math.max(0, Number(bytesIn) || 0);
  bucket.bytesOut += Math.max(0, Number(bytesOut) || 0);
  bucket.connectionsMax = Math.max(bucket.connectionsMax, Number(connections) || 0);
  bucket.updatedAt = now;
  if (bucket.lastLoggedAt === 0 || now - bucket.lastLoggedAt >= trafficReportLogIntervalMs) {
    console.log(`${label} samples=${bucket.samples} in=${bucket.bytesIn} out=${bucket.bytesOut} connectionsMax=${bucket.connectionsMax}`);
    setBoundedMapValue(trafficReportLogBuckets, key, {
      lastLoggedAt: now,
      updatedAt: now,
      samples: 0,
      bytesIn: 0,
      bytesOut: 0,
      connectionsMax: 0,
    }, REPORT_LOG_CACHE_MAX);
    return;
  }
  setBoundedMapValue(trafficReportLogBuckets, key, bucket, REPORT_LOG_CACHE_MAX);
}

function shouldLogReport(key: string, intervalMs: number) {
  const now = Date.now();
  const last = reportLogTimes.get(key) || 0;
  if (now - last < intervalMs) return false;
  setBoundedMapValue(reportLogTimes, key, now, REPORT_LOG_CACHE_MAX);
  return true;
}

function logTrafficReportSummary(input: {
  hostId: number;
  hostName?: string;
  reported: number;
  accepted: number;
  routedAway: number;
  ignored: number;
  bytesIn: number;
  bytesOut: number;
  hostBytesIn?: number;
  hostBytesOut?: number;
  duplicate?: boolean;
  durationMs: number;
}) {
  if (input.hostId <= 0 || !shouldLogReport(`traffic-summary:${input.hostId}`, trafficReportSummaryLogIntervalMs)) return;
  const name = String(input.hostName || "-").replace(/[\r\n\t]+/g, " ").slice(0, 96);
  const hostBytes = input.hostBytesIn !== undefined || input.hostBytesOut !== undefined
    ? ` hostBytes=${Math.max(0, Number(input.hostBytesIn) || 0)}/${Math.max(0, Number(input.hostBytesOut) || 0)}`
    : "";
  console.info(
    `[Agent Traffic] summary host=${input.hostId} name=${name} reported=${input.reported} accepted=${input.accepted}`
      + ` routedAway=${input.routedAway} ignored=${input.ignored}`
      + ` bytes=${Math.max(0, Number(input.bytesIn) || 0)}/${Math.max(0, Number(input.bytesOut) || 0)}`
      + `${hostBytes} duplicate=${input.duplicate === true} duration=${Math.max(0, Number(input.durationMs) || 0)}ms`,
  );
}

function logTcpingReportSummary(
  hostId: number,
  results: AgentTcpingResult[],
  tunnelResults: AgentTunnelTcpingResult[],
  forwardGroupResults: AgentForwardGroupLatencyResult[],
  serviceResults: AgentHostProbeServiceResult[],
) {
  if (!VERBOSE_AGENT_REPORTS) return;
  if (!shouldLogReport(`tcping:${hostId}`, tcpingReportLogIntervalMs)) return;
  const all = [...results, ...tunnelResults, ...forwardGroupResults, ...serviceResults] as Array<{ latencyMs?: unknown; isTimeout?: unknown }>;
  const timeouts = all.filter((item) => !!item.isTimeout).length;
  const latencies = all
    .map((item) => Number(item.latencyMs))
    .filter((value) => Number.isFinite(value) && value > 0);
  const avgLatency = latencies.length
    ? `${Math.round(latencies.reduce((sum, value) => sum + value, 0) / latencies.length)}ms`
    : "-";
  console.info(`[Agent TCPing] host=${hostId} rules=${results.length} tunnels=${tunnelResults.length} groups=${forwardGroupResults.length} services=${serviceResults.length} timeouts=${timeouts}/${all.length} avg=${avgLatency}`);
}

function compactTrafficStats(value: unknown): AgentTrafficStat[] {
  if (!Array.isArray(value)) return [];
  const stats: AgentTrafficStat[] = [];
  for (const row of value) {
    if (!Array.isArray(row)) continue;
    const ruleId = Number(row[0]);
    if (!Number.isFinite(ruleId)) continue;
    stats.push({
      ruleId,
      bytesIn: Number(row[1]) || 0,
      bytesOut: Number(row[2]) || 0,
      connections: Number(row[3]) || 0,
    });
  }
  return stats;
}

async function tunnelEntryHostIds(tunnel: any) {
  const ids = new Set<number>();
  const primary = Number(tunnel?.entryHostId || 0);
  if (primary > 0) ids.add(primary);
  const entryGroupId = Number(tunnel?.entryGroupId || 0);
  if (entryGroupId > 0) {
    const group = await db.getForwardGroupById(entryGroupId) as any;
    if (group?.isEnabled && String(group.groupMode || "") === "entry") {
      for (const member of group.members || []) {
        const hostId = member?.isEnabled !== false && member?.memberType === "host" ? Number(member.hostId || 0) : 0;
        if (hostId > 0) ids.add(hostId);
      }
    }
  }
  return ids;
}

export function tunnelProbeTargetHostId(
  tunnel: any,
  hops: any[],
  exitNodes: any[],
  report: AgentTunnelTcpingResult,
  seriesKey = "",
) {
  const hopIndex = Number(report.hopIndex);
  const hopCount = Number(report.hopCount);
  if (Number.isInteger(hopIndex) && Number.isInteger(hopCount) && hopCount > 0) {
    if (isTunnelRelayFailover(tunnel, hops) && /^relay-\d+$/.test(seriesKey)) {
      const relayIndex = Number(seriesKey.slice("relay-".length)) - 1;
      const relay = tunnelRelayCandidates(hops)[relayIndex] as any;
      if (relay && hopIndex === 0) return Number(relay.hostId || 0) || null;
      if (relay && hopIndex === 1) return Number(hops[hops.length - 1]?.hostId || 0) || null;
    }
    return Number(hops[hopIndex + 1]?.hostId || 0) || null;
  }
  if (seriesKey === "primary") return Number(tunnel?.exitHostId || 0) || null;
  const exitMatch = seriesKey.match(/^exit-(\d+)$/);
  if (exitMatch && tunnel?.loadBalanceEnabled && exitGroupUsesMultipleExits(tunnel?.loadBalanceStrategy)) {
    const exitIndex = Number(exitMatch[1]) - 2;
    const activeExits = orderedTunnelProbeExtraExits(exitNodes || []);
    if (exitIndex >= 0) return Number(activeExits[exitIndex]?.hostId || 0) || null;
  }
  return Number(tunnel?.exitHostId || 0) || null;
}

type TunnelBranchAggregate = {
  key: string;
  label: string;
  aggregate: { success: boolean; latencyMs: number | null; probeCount?: number; probeSuccesses?: number; details?: TunnelEntryLatencyDetail[] } | null;
};

export function readyTunnelBranchAggregates(aggregates: TunnelBranchAggregate[]) {
  const completed = aggregates.filter((item): item is TunnelBranchAggregate & {
    aggregate: NonNullable<TunnelBranchAggregate["aggregate"]>;
  } => item.aggregate !== null);
  return completed.some((item) => item.aggregate.success) || completed.length === aggregates.length
    ? completed
    : [];
}

export async function validateTunnelProbeSource(
  hostId: number,
  tunnel: any,
  report: AgentTunnelTcpingResult,
  context?: { hops: any[]; exitNodes: any[]; entryHostIds?: Set<number>; topologyKey?: string; chainExitBranches?: ChainExitProbeBranches },
) {
  if (!tunnel?.isEnabled) return false;
  const hops = context?.hops || await db.getTunnelHops(Number(tunnel.id)) as any[];
  const exitNodes = context?.exitNodes || await db.getTunnelExitNodes(Number(tunnel.id)) as any[];
  const topologyKey = String((report as any).topologyKey || "");
  const expectedTopologyKey = context?.topologyKey || tunnelProbeTopologyKey(tunnel, hops, exitNodes);
  if (topologyKey && topologyKey !== expectedTopologyKey) return false;
  if (isReverseTunnel(tunnel)) {
    const wireGuard = isForwardXWireGuardV2(tunnel);
    return Number(hostId) === Number(tunnel.entryHostId)
      && topologyKey === expectedTopologyKey
      && report.probeKey === reverseTunnelProbeKey(tunnel)
      && Number(report.targetPort) === Number(wireGuard ? tunnel.listenPort : tunnel.reverseListenPort)
      && (wireGuard || report.method === (isForwardXTunnel(tunnel) ? "fxp-reverse" : "gost-reverse"));
  }
  const hopIndex = Number(report.hopIndex);
  const hopCount = Number(report.hopCount);
  const chainExitBranches = context?.chainExitBranches ?? chainTunnelExitProbeBranches(tunnel, hops, exitNodes);
  if (Number.isInteger(hopIndex) && Number.isInteger(hopCount) && hopCount > 0) {
    if (isTunnelRelayFailover(tunnel, hops)) {
      const relayMatch = String(report.seriesKey || "").match(/^relay-(\d+)$/);
      const relayIndex = Number(relayMatch?.[1] || 0);
      const relays = tunnelRelayCandidates(hops) as any[];
      if (!relayMatch || relayIndex <= 0 || relayIndex > relays.length || hopCount !== 2 || hopIndex < 0 || hopIndex > 1) return false;
      const relay = relays[relayIndex - 1] as any;
      if (hopIndex === 0) {
        const entryHostIds = context?.entryHostIds || await tunnelEntryHostIds(tunnel);
        return entryHostIds.has(Number(hostId))
          && (!report.targetPort || Number(relay?.listenPort || 0) === Number(report.targetPort));
      }
      const finalExit = hops[hops.length - 1] as any;
      return Number(relay?.hostId || 0) === Number(hostId)
        && (!report.targetPort || Number(finalExit?.listenPort || 0) === Number(report.targetPort));
    }
    if (!Array.isArray(hops) || hops.length - 1 !== hopCount || hopIndex < 0 || hopIndex >= hopCount) return false;
    if (hopIndex === 0) {
      const entryHostIds = context?.entryHostIds || await tunnelEntryHostIds(tunnel);
      if (!entryHostIds.has(Number(hostId))) return false;
    } else if (Number(hops[hopIndex]?.hostId || 0) !== Number(hostId)) {
      return false;
    }
    if (chainExitBranches.length > 0 && report.seriesKey) {
      if (hopIndex !== hopCount - 1) return false;
      const branch = chainExitBranches.find(item => item.key === report.seriesKey);
      return !!branch && Number(branch.endpoint.listenPort) === Number(report.targetPort);
    }
    const expectedPort = Number(hops[hopIndex + 1]?.listenPort || 0);
    return !report.targetPort || expectedPort === Number(report.targetPort);
  }
  if (chainExitBranches.length > 0) return false;
  const entryHostIds = context?.entryHostIds || await tunnelEntryHostIds(tunnel);
  if (!entryHostIds.has(Number(hostId))) return false;
  const expectedPorts = new Set<number>([Number(tunnel.listenPort || 0)]);
  for (const node of exitNodes) {
    if (node?.isEnabled !== false && Number(node?.listenPort || 0) > 0) expectedPorts.add(Number(node.listenPort));
  }
  return !report.targetPort || expectedPorts.has(Number(report.targetPort));
}

function sameProbeTarget(left: unknown, right: unknown) {
  return String(left || "").trim().replace(/^\[|\]$/g, "").toLowerCase()
    === String(right || "").trim().replace(/^\[|\]$/g, "").toLowerCase();
}

export function summarizeTunnelBranches(branches: Array<{ latencyMs: number | null; isTimeout: boolean; probeCount?: number; probeSuccesses?: number }>) {
  const successful = branches.filter((branch) => !branch.isTimeout && Number(branch.latencyMs || 0) > 0);
  const normalizeBranchCounts = (branch: typeof branches[number]) => {
    const rawCount = Number(branch.probeCount);
    const probeCount = Number.isInteger(rawCount) && rawCount >= 1 && rawCount <= 1024 ? rawCount : 1;
    const rawSuccesses = Number(branch.probeSuccesses);
    const hasSuccesses = branch.probeSuccesses !== undefined
      && branch.probeSuccesses !== null
      && Number.isInteger(rawSuccesses);
    const probeSuccesses = Math.max(0, Math.min(
      probeCount,
      hasSuccesses ? rawSuccesses : (branch.isTimeout ? 0 : probeCount),
    ));
    return { probeCount, probeSuccesses };
  };
  const successfulCounts = successful
    .map(normalizeBranchCounts)
    .sort((left, right) => right.probeSuccesses / right.probeCount - left.probeSuccesses / left.probeCount);
  const allCounts = branches.map(normalizeBranchCounts);
  const result: {
    unavailable: boolean;
    partial: boolean;
    latencyMs: number | null;
    probeCount?: number;
    probeSuccesses?: number;
  } = {
    unavailable: successful.length === 0,
    partial: successful.length > 0 && successful.length < branches.length,
    latencyMs: successful.length > 0 ? Math.max(...successful.map((branch) => Number(branch.latencyMs))) : null,
  };
  let probeCount = 1;
  let probeSuccesses = result.unavailable ? 0 : 1;
  if (successfulCounts.length > 0) {
    ({ probeCount, probeSuccesses } = successfulCounts[0]);
  } else if (allCounts.length > 0) {
    probeCount = Math.max(...allCounts.map((counts) => counts.probeCount), 1);
    const ratio = Math.min(...allCounts.map((counts) => counts.probeSuccesses / counts.probeCount));
    probeSuccesses = Math.max(0, Math.min(probeCount, Math.floor(ratio * probeCount + 1e-9)));
  }
  if (probeCount !== 1 || probeSuccesses !== (result.unavailable ? 0 : 1)) {
    result.probeCount = probeCount;
    result.probeSuccesses = probeSuccesses;
  }
  return result;
}

/**
 * Compose the exit-to-target probe with the current tunnel sample. Both
 * probes describe the same end-to-end request from different hops, so retain
 * the lowest success ratio instead of silently reporting a clean target
 * probe when the tunnel itself had partial loss.
 */
export function combineTunnelRuleProbeCounts(input: {
  target: { isTimeout?: unknown; probeCount?: unknown; probeSuccesses?: unknown };
  tunnel?: { isTimeout?: unknown; probeCount?: unknown; probeSuccesses?: unknown } | null;
  combinedIsTimeout: boolean;
}) {
  const target = normalizeAgentProbeCounts(input.target, { legacyZeroAsSuccess: false });
  if (!input.tunnel) {
    return {
      probeCount: target.probeCount,
      probeSuccesses: input.combinedIsTimeout ? 0 : target.probeSuccesses,
    };
  }
  // Tunnel rows can predate counter telemetry. Successful legacy rows have
  // the new column's zero default, which normalizeAgentProbeCounts recognizes
  // as one successful probe at this database-read boundary.
  const tunnel = normalizeAgentProbeCounts(input.tunnel);
  const probeCount = Math.max(target.probeCount, tunnel.probeCount, 1);
  if (input.combinedIsTimeout) return { probeCount, probeSuccesses: 0 };
  const successRatio = Math.min(
    target.probeSuccesses / target.probeCount,
    tunnel.probeSuccesses / tunnel.probeCount,
  );
  return {
    probeCount,
    probeSuccesses: Math.max(0, Math.min(probeCount, Math.floor(successRatio * probeCount + 1e-9))),
  };
}

function compactHostTraffic(value: unknown): AgentHostTrafficStat | null {
  if (!Array.isArray(value)) return null;
  const bytesIn = Number(value[0]) || 0;
  const bytesOut = Number(value[1]) || 0;
  if (!Number.isFinite(bytesIn) && !Number.isFinite(bytesOut)) return null;
  return { bytesIn, bytesOut };
}

export function registerAgentReportRoutes(agentRouter: Router) {
agentRouter.post("/api/agent/support-bundle-result", async (req: Request, res: Response) => {
  try {
    const host = await getAgentHostIdentityFromRequest(req);
    if (!host) {
      res.status(401).json({ error: "Invalid token" });
      return;
    }
    const taskId = String(req.body?.taskId || "").trim();
    if (!taskId) {
      res.status(400).json({ error: "taskId is required" });
      return;
    }
    const accepted = completeSupportBundleHost(taskId, Number(host.id), {
      diagnostics: req.body?.diagnostics,
      error: req.body?.error,
    });
    res.json({ success: accepted });
  } catch (error) {
    console.error("[SupportBundle] Agent report failed:", error);
    res.status(500).json({ error: "Internal server error" });
  }
});

agentRouter.post("/api/agent/looking-glass-result", async (req: Request, res: Response) => {
  try {
    const host = await getAgentHostIdentityFromRequest(req);
    if (!host) {
      res.status(401).json({ error: "Invalid token" });
      return;
    }

    const result = req.body?.result;
    if (!result?.taskId) {
      res.status(400).json({ error: "result.taskId is required" });
      return;
    }
    const ok = completeLookingGlassAgentTask(host.id, {
      taskId: String(result.taskId),
      method: result.method as LookingGlassMethod,
      target: String(result.target || ""),
      port: result.port === undefined || result.port === null ? undefined : Number(result.port),
      resolvedAddress: String(result.resolvedAddress || ""),
      resolvedAddresses: Array.isArray(result.resolvedAddresses) ? result.resolvedAddresses.map(String) : [],
      output: String(result.output || ""),
      exitCode: result.exitCode === undefined || result.exitCode === null ? null : Number(result.exitCode),
      timedOut: !!result.timedOut,
      durationMs: Number(result.durationMs || 0),
      startedAt: String(result.startedAt || new Date().toISOString()),
      finishedAt: String(result.finishedAt || new Date().toISOString()),
      error: result.error ? String(result.error) : undefined,
    });
    res.json({ success: ok });
  } catch (error) {
    console.error("[Agent LookingGlass] Error:", error);
    res.status(500).json({ error: "Internal server error" });
  }
});

agentRouter.post("/api/agent/looking-glass-progress", async (req: Request, res: Response) => {
  try {
    const host = await getAgentHostIdentityFromRequest(req);
    if (!host) {
      res.status(401).json({ error: "Invalid token" });
      return;
    }

    const result = req.body?.result;
    if (!result?.taskId) {
      res.status(400).json({ error: "result.taskId is required" });
      return;
    }
    const ok = updateLookingGlassAgentTaskProgress(host.id, {
      taskId: String(result.taskId),
      output: String(result.output || ""),
      durationMs: Number(result.durationMs || 0),
      startedAt: String(result.startedAt || new Date().toISOString()),
      error: result.error ? String(result.error) : undefined,
    });
    res.json({ success: ok });
  } catch (error) {
    console.error("[Agent LookingGlassProgress] Error:", error);
    res.status(500).json({ error: "Internal server error" });
  }
});

agentRouter.post("/api/agent/ip-switch-claim", async (req: Request, res: Response) => {
  try {
    const host = await getAgentHostIdentityFromRequest(req);
    if (!host) { res.status(401).json({ error: "Invalid token" }); return; }
    const taskId = req.body?.taskId;
    const allowed = typeof taskId === "string" && await claimIpSwitchAgentTask(host.id, taskId, (serviceId, id, ip) => withKeyedTaskLock(`probe-health-service:${serviceId}`, () => validateIpSwitchClaim(host.id, serviceId, id, ip)));
    res.json({ allowed });
  } catch { res.status(500).json({ error: "IP switch claim failed" }); }
});
agentRouter.post("/api/agent/ip-switch-result", async (req: Request, res: Response) => {
  try {
    const host = await getAgentHostIdentityFromRequest(req);
    if (!host) { res.status(401).json({ error: "Invalid token" }); return; }
    res.json({ success: completeIpSwitchAgentTask(host.id, req.body?.result) });
  } catch { res.status(500).json({ error: "IP switch result failed" }); }
});

agentRouter.post("/api/agent/link-speed-claim", async (req: Request, res: Response) => {
  try {
    const host = await getAgentHostIdentityFromRequest(req);
    if (!host) { res.status(401).json({ error: "Invalid token" }); return; }
    res.json({ allowed: claimLinkSpeedTask(host.id, String(req.body?.taskId || ""), String(req.body?.jobId || "")) });
  } catch { res.status(500).json({ error: "Speed test claim failed" }); }
});
agentRouter.post("/api/agent/link-speed-result", async (req: Request, res: Response) => {
  try {
    const host = await getAgentHostIdentityFromRequest(req);
    if (!host) { res.status(401).json({ error: "Invalid token" }); return; }
    res.json({ success: reportLinkSpeedTask(host.id, req.body?.result) });
  } catch { res.status(500).json({ error: "Speed test report failed" }); }
});
agentRouter.post("/api/agent/stream-unlock-progress", async (req: Request, res: Response) => {
  try {
    const host = await getAgentHostIdentityFromRequest(req);
    if (!host) { res.status(401).json({ error: "Invalid token" }); return; }
    const result = req.body?.result;
    if (!result?.taskId) { res.status(400).json({ error: "result.taskId is required" }); return; }
    const accepted = updateStreamUnlockAgentTaskProgress(Number(host.id), {
      taskId: String(result.taskId), probeVersion: String(result.probeVersion || "1"), family: normalizeStreamUnlockFamily(result.family),
      exitIPv4: result.exitIPv4 ? String(result.exitIPv4) : undefined,
      exitIPv6: result.exitIPv6 ? String(result.exitIPv6) : undefined,
      providers: Array.isArray(result.providers) ? result.providers.slice(0, 32) : [],
      dns: Array.isArray(result.dns) ? result.dns.slice(0, 32).map((item: any) => ({ ...item, family: String(item?.family || "") })) : [],
      startedAt: String(result.startedAt || new Date().toISOString()), finishedAt: String(result.finishedAt || ""),
      error: result.error ? String(result.error).slice(0, 500) : undefined,
    });
    res.json({ success: accepted });
  } catch (error) {
    console.error("[Agent StreamUnlockProgress] Error:", error);
    res.status(500).json({ error: "Internal server error" });
  }
});
agentRouter.post("/api/agent/stream-unlock-result", async (req: Request, res: Response) => {
  try {
    const host = await getAgentHostIdentityFromRequest(req);
    if (!host) { res.status(401).json({ error: "Invalid token" }); return; }
    const result = req.body?.result;
    if (!result?.taskId) { res.status(400).json({ error: "result.taskId is required" }); return; }
    const accepted = completeStreamUnlockAgentTask(Number(host.id), {
      taskId: String(result.taskId), probeVersion: String(result.probeVersion || "1"), family: normalizeStreamUnlockFamily(result.family),
      exitIPv4: result.exitIPv4 ? String(result.exitIPv4) : undefined,
      exitIPv6: result.exitIPv6 ? String(result.exitIPv6) : undefined,
      providers: Array.isArray(result.providers) ? result.providers.slice(0, 32) : [],
      dns: Array.isArray(result.dns) ? result.dns.slice(0, 32).map((item: any) => ({ ...item, family: String(item?.family || "") })) : [],
      startedAt: String(result.startedAt || new Date().toISOString()), finishedAt: String(result.finishedAt || new Date().toISOString()),
      error: result.error ? String(result.error).slice(0, 500) : undefined,
    });
    res.json({ success: accepted });
  } catch (error) {
    console.error("[Agent StreamUnlock] Error:", error);
    res.status(500).json({ error: "Internal server error" });
  }
});
agentRouter.post("/api/agent/iperf3-result", async (req: Request, res: Response) => {
  try {
    const host = await getAgentHostIdentityFromRequest(req);
    if (!host) {
      res.status(401).json({ error: "Invalid token" });
      return;
    }

    const result = req.body?.result;
    if (!result?.taskId) {
      res.status(400).json({ error: "result.taskId is required" });
      return;
    }
    const ok = completeIperf3AgentTask(host.id, {
      taskId: String(result.taskId),
      op: result.op === "stop" ? "stop" : "start",
      port: Number(result.port || 5201),
      status: result.status === "stopped" ? "stopped" : result.status === "error" ? "error" : "running",
      output: String(result.output || ""),
      pid: result.pid === undefined || result.pid === null ? null : Number(result.pid),
      startedAt: result.startedAt ? String(result.startedAt) : undefined,
      updatedAt: result.updatedAt ? String(result.updatedAt) : undefined,
      error: result.error ? String(result.error) : undefined,
    });
    res.json({ success: ok });
  } catch (error) {
    console.error("[Agent Iperf3] Error:", error);
    res.status(500).json({ error: "Internal server error" });
  }
});

agentRouter.post("/api/agent/plugin-action-result", async (req: Request, res: Response) => {
  try {
    const host = await getAgentHostIdentityFromRequest(req);
    if (!host) {
      res.status(401).json({ error: "Invalid token" });
      return;
    }
    const result = req.body?.result;
    if (!result?.taskId || !result?.groupId || !result?.pluginId || !result?.actionId) {
      res.status(400).json({ error: "plugin action result identifiers are required" });
      return;
    }
    let data = result.data;
    if (data !== undefined) {
      try {
        if (Buffer.byteLength(JSON.stringify(data), "utf8") > 256 * 1024) {
          res.status(400).json({ error: "plugin action result data is too large" });
          return;
        }
      } catch {
        res.status(400).json({ error: "plugin action result data is invalid" });
        return;
      }
    }
    const ok = completePluginAgentTask(host.id, {
      taskId: String(result.taskId),
      groupId: String(result.groupId),
      pluginId: String(result.pluginId),
      actionId: String(result.actionId),
      success: !!result.success,
      output: String(result.output || "").slice(0, 256 * 1024),
      stderr: String(result.stderr || "").slice(0, 256 * 1024),
      data,
      exitCode: result.exitCode === undefined || result.exitCode === null ? null : Number(result.exitCode),
      timedOut: !!result.timedOut,
      durationMs: Math.max(0, Number(result.durationMs || 0)),
      startedAt: result.startedAt ? String(result.startedAt) : undefined,
      finishedAt: result.finishedAt ? String(result.finishedAt) : undefined,
      error: result.error ? String(result.error).slice(0, 4000) : undefined,
      errorDetail: result.errorDetail ? String(result.errorDetail).slice(0, 4000) : undefined,
      advice: result.advice ? String(result.advice).slice(0, 4000) : undefined,
      processError: result.processError ? String(result.processError).slice(0, 4000) : undefined,
    });
    if (ok) await db.syncPluginAgentActionState(String(result.pluginId), String(result.groupId));
    res.json({ success: ok });
  } catch (error) {
    console.error("[Agent Plugin Action] Error:", error);
    res.status(500).json({ error: "Internal server error" });
  }
});

agentRouter.post("/api/agent/traffic", async (req: Request, res: Response) => {
  const requestStartedAt = Date.now();
  let logHostId = 0;
  let logHostName = "";
  let reportedStatCount = 0;
  let acceptedStatCount = 0;
  let routedAwayStatCount = 0;
  let ignoredStatCount = 0;
  let acceptedBytesIn = 0;
  let acceptedBytesOut = 0;
  let strictTrafficAccounting = false;
  let trafficReportId = "";
  let trafficReportProducerId = "";
  let duplicateTrafficReport = false;
  try {
    const host = await getAgentHostIdentityFromRequest(req);
    if (!host) {
      res.status(401).json({ error: "Invalid token" });
      return;
    }
    logHostId = Number((host as any).id || 0);
    const operationsEnabled = await appEnabled("operations");
    const analyticsEnabled = operationsEnabled && await sourceAnalyticsEnabled();
    const sourceSamples = analyticsEnabled && typeof req.body?.reportId === "string" ? parseSourceObservations(req.body?.sourceSamples) : [];
    const reportedRuleIds = sourceSamples.map(row => row.ruleId);
    logHostName = cleanTunnelSeriesLabel((host as any).name, "-");
    trafficReportId = typeof req.body?.reportId === "string"
      ? req.body.reportId.trim().slice(0, 128)
      : "";
    trafficReportProducerId = typeof req.body?.reportProducerId === "string"
      ? req.body.reportProducerId.trim().slice(0, 128)
      : "";

    const objectStats = Array.isArray(req.body?.stats)
      ? req.body.stats.filter(isAgentTrafficStat)
      : [];
    const compactStats = compactTrafficStats(req.body?.s);
    const stats: AgentTrafficStat[] = objectStats.length > 0 ? objectStats : compactStats;
    reportedStatCount = stats.length;
    const hostTraffic: AgentHostTrafficStat | null = isAgentHostTrafficStat(req.body?.hostTraffic)
      ? req.body.hostTraffic
      : compactHostTraffic(req.body?.h);
    if (!Array.isArray(req.body?.stats) && !Array.isArray(req.body?.s) && !hostTraffic) {
      res.status(400).json({ error: "stats array or hostTraffic is required" });
      return;
    }
    // An idle Agent may only report the host-wide network counters. Avoid
    // opening the full traffic transaction and querying billing/rule/tunnel
    // context when there are no rule deltas to account.
    if (stats.length === 0 && sourceSamples.length === 0) {
      await db.withDatabaseTransaction(async () => {
        duplicateTrafficReport = false;
        if (trafficReportId && !await db.claimAgentTrafficReport(host.id, trafficReportId, trafficReportProducerId)) {
          duplicateTrafficReport = true;
          return;
        }
        if (hostTraffic) {
          await db.recordHostTrafficSample(host.id, {
            bytesIn: Number(hostTraffic.bytesIn) || 0,
            bytesOut: Number(hostTraffic.bytesOut) || 0,
          });
        }
        if (analyticsEnabled && trafficReportId) await recordOperationsSources(host, [], new Map(), new Map(), req.body?.sourceStatus, req.body?.sourceSampledAt);
      }, { retryConflicts: true });
      if (duplicateTrafficReport) {
        logTrafficReportSummary({
          hostId: logHostId,
          hostName: logHostName,
          reported: 0,
          accepted: 0,
          routedAway: 0,
          ignored: 0,
          bytesIn: 0,
          bytesOut: 0,
          hostBytesIn: hostTraffic ? Number(hostTraffic.bytesIn) || 0 : undefined,
          hostBytesOut: hostTraffic ? Number(hostTraffic.bytesOut) || 0 : undefined,
          duplicate: true,
          durationMs: Date.now() - requestStartedAt,
        });
        res.json({ success: true, duplicate: true, sourceAnalyticsEnabled: analyticsEnabled });
        return;
      }
      const durationMs = Date.now() - requestStartedAt;
      logTrafficReportSummary({
        hostId: logHostId,
        hostName: logHostName,
        reported: 0,
        accepted: 0,
        routedAway: 0,
        ignored: 0,
        bytesIn: 0,
        bytesOut: 0,
        hostBytesIn: hostTraffic ? Number(hostTraffic.bytesIn) || 0 : undefined,
        hostBytesOut: hostTraffic ? Number(hostTraffic.bytesOut) || 0 : undefined,
        durationMs,
      });
      if (durationMs >= 2_000 && shouldLogReport(`traffic-slow:${logHostId}`, 60_000)) {
        console.warn(`[Agent Traffic] slow host=${logHostId} name=${logHostName || "-"} stats=0 duration=${durationMs}ms`);
      }
      // No rule delta means the panel cannot infer whether this host is on a
      // strict quota/billing path. Preserve the Agent's last confirmed policy.
      res.json({ success: true, sourceAnalyticsEnabled: analyticsEnabled });
      return;
    }

    const preliminaryTrafficContexts = await db.getForwardRuleTrafficContextsByIds(
      [...reportedRuleIds, ...stats.map((stat) => Number(stat.ruleId))],
    );
    const accountingUserIds = (preliminaryTrafficContexts as any[])
      .map((context) => Number(context?.rule?.userId || 0))
      .filter((userId) => userId > 0);
    await withTrafficAccountingUserLocks(accountingUserIds, () => db.withDatabaseTransaction(async () => {
      // Every retry rebuilds response bookkeeping as well as database writes.
      duplicateTrafficReport = false;
      acceptedStatCount = routedAwayStatCount = ignoredStatCount = 0;
      acceptedBytesIn = acceptedBytesOut = 0;
      strictTrafficAccounting = false;
      // Lock database rows in the same deterministic order as the in-process
      // keyed locks. This protects quota/billing counters when reports arrive
      // concurrently on different panel instances.
      await db.lockTrafficBillingUserRows(accountingUserIds);
      if (trafficReportId && !await db.claimAgentTrafficReport(host.id, trafficReportId, trafficReportProducerId)) {
        duplicateTrafficReport = true;
        return;
      }
      if (hostTraffic) {
        await db.recordHostTrafficSample(host.id, {
          bytesIn: Number(hostTraffic.bytesIn) || 0,
          bytesOut: Number(hostTraffic.bytesOut) || 0,
        });
      }

    const quotaTrafficByUser = new Map<number, number>();
    const trafficBatch: db.TrafficStatBatchItem[] = [];
    const billingEntries: Array<{
      rule: any;
      ruleBytes: number;
      billingResource: NonNullable<Awaited<ReturnType<typeof db.findTrafficBillingResourceForRule>>>;
    }> = [];
    const trafficBillingEnabled = await db.getTrafficBillingEnabledForWrite();
    const trafficContexts = await db.getForwardRuleTrafficContextsByIds([...reportedRuleIds, ...stats.map((stat) => Number(stat.ruleId))]);
    const contextsByRuleId = new Map((trafficContexts as any[]).map((context) => [Number(context.rule.id), context]));
    const tunnelContextsById = new Map<number, any>();
    for (const context of trafficContexts as any[]) {
      const tunnelId = Number(context?.tunnel?.id || 0);
      if (tunnelId > 0 && !tunnelContextsById.has(tunnelId)) {
        tunnelContextsById.set(tunnelId, context.tunnel);
      }
    }
    const tunnelContexts = Array.from(tunnelContextsById.values());
    const tunnelIds = Array.from(tunnelContextsById.keys());
    const [entryHostIdPairs, tunnelExitNodes] = await Promise.all([
      Promise.all(tunnelContexts.map(async (tunnel) => [Number(tunnel.id), await tunnelEntryHostIds(tunnel)] as const)),
      tunnelIds.length > 0
        ? db.getTunnelExitNodesByTunnelIds(tunnelIds)
        : Promise.resolve([]),
    ]);
    const entryHostsByTunnelId = new Map<number, Set<number>>(entryHostIdPairs);
    const extraExitHostsByTunnelId = new Map<number, Set<number>>();
    for (const node of tunnelExitNodes as any[]) {
      const tunnelId = Number(node?.tunnelId || 0);
      const hostId = Number(node?.hostId || 0);
      if (tunnelId <= 0 || hostId <= 0 || node?.isEnabled === false) continue;
      const hosts = extraExitHostsByTunnelId.get(tunnelId) || new Set<number>();
      hosts.add(hostId);
      extraExitHostsByTunnelId.set(tunnelId, hosts);
    }
    const rulesWithBytes = new Set(stats
      .filter((stat) => (Number(stat.bytesIn) || 0) + (Number(stat.bytesOut) || 0) > 0)
      .map((stat) => Number(stat.ruleId)));
    const billingResourcesByRuleId = trafficBillingEnabled
      ? await db.findTrafficBillingResourcesForRules((trafficContexts as any[])
        .map((context) => context.rule)
        .filter((rule) => rulesWithBytes.has(Number(rule.id))))
      : new Map();
    const planTrafficModes = await db.getPlanTrafficModesForRules((trafficContexts as any[])
      .map(context => context.rule)
      .filter(rule => rulesWithBytes.has(Number(rule.id)) && !billingResourcesByRuleId.get(Number(rule.id))?.config));
    for (const stat of stats) {
      const bytesIn = Number(stat.bytesIn) || 0;
      const bytesOut = Number(stat.bytesOut) || 0;
      const context = contextsByRuleId.get(Number(stat.ruleId)) as any;
      if (!context) {
        ignoredStatCount += 1;
        continue;
      }
      const { rule, tunnel, group } = context;
      if ((rule as any).pendingDelete || !(rule as any).isEnabled) {
        ignoredStatCount += 1;
        continue;
      }
      if (!shouldAccountForwardRuleTraffic(rule, group, tunnel)) {
        ignoredStatCount += 1;
        continue;
      }
      const tunnelId = Number((rule as any).tunnelId || 0);
      const accountingHostIds = trafficAccountingHostIds(
        rule,
        tunnel,
        entryHostsByTunnelId.get(Number(tunnel?.id || tunnelId)),
        extraExitHostsByTunnelId.get(Number(tunnel?.id || tunnelId)),
      );
      if (!accountingHostIds.has(Number(host.id))) {
        routedAwayStatCount += 1;
        const ruleBytes = bytesIn + bytesOut;
        if (ruleBytes > 0 && tunnel && !isForwardXTunnel(tunnel)) {
          logTrafficReportSample(
            `tunnel:${host.id}:${tunnelId}:${rule.id}`,
            `[TunnelTraffic] host=${host.id} tunnel=${tunnelId} rule=${rule.id}`,
            bytesIn,
            bytesOut,
            stat.connections || 0,
          );
        }
        continue;
      }
      trafficBatch.push({
        stat: {
          ruleId: stat.ruleId,
          hostId: host.id,
          bytesIn,
          bytesOut,
          connections: stat.connections || 0,
        },
        userId: Number(rule.userId),
      });
      acceptedStatCount += 1;
      acceptedBytesIn += bytesIn;
      acceptedBytesOut += bytesOut;
      const ruleBytes = bytesIn + bytesOut;
      if (ruleBytes > 0) {
        logTrafficReportSample(
          `rule:${host.id}:${rule.id}`,
          `[Traffic] host=${host.id} rule=${rule.id}`,
          bytesIn,
          bytesOut,
          stat.connections || 0,
        );
        const billingResource = billingResourcesByRuleId.get(Number(rule.id));
        if (billingResource?.config) {
          billingEntries.push({ rule, ruleBytes, billingResource });
        } else {
          const quotaBytes = applyTrafficMultiplier(planTrafficBytes(planTrafficModes.get(Number(rule.id)), bytesIn, bytesOut), quotaTrafficMultiplierForRule(rule, tunnel, group));
          quotaTrafficByUser.set(rule.userId, (quotaTrafficByUser.get(rule.userId) || 0) + quotaBytes);
        }
      }
    }

    await db.insertTrafficStatsBatch(trafficBatch);
    if (operationsEnabled) await recordOperationsTraffic(trafficBatch, contextsByRuleId, host);
    if (analyticsEnabled && trafficReportId) await recordOperationsSources(host, sourceSamples, contextsByRuleId, entryHostsByTunnelId, req.body?.sourceStatus, req.body?.sourceSampledAt);
    await recordRuleQuotaTraffic(trafficBatch, contextsByRuleId);
    // Traffic can come from an old connection or a buffered report. It does
    // not acknowledge the desired configuration; only runtime/status
    // reconciliation may mark a pending rule as running.

    for (const { rule, ruleBytes, billingResource } of billingEntries) {
      strictTrafficAccounting = true;
      const billed = await db.billTrafficUsage({
        userId: Number(rule.userId),
        ruleId: Number(rule.id),
        bytes: ruleBytes,
        resourceType: billingResource.resourceType,
        resourceId: billingResource.resourceId,
      });
      const balanceCents = billed?.balanceAfterCents ?? (await db.getUserById(Number(rule.userId)))?.balanceCents;
      if (balanceCents != null && Number(balanceCents) <= 0) {
        console.warn(`[TrafficBilling] user=${rule.userId} balance exhausted, disabling rules`);
        await db.setUserForwardAccess(rule.userId, false, "traffic_billing_balance");
        await refreshUserRuleAgents(rule.userId, "traffic-billing-balance-unavailable");
      }
    }

    // 累加用户已用流量
    const quotaUsers = await db.addUsersTrafficBatch(quotaTrafficByUser);
    for (const user of quotaUsers) {

      // 检查用户流量配额
      if (user) {
        if (Number(user.trafficLimit || 0) > 0 || user.dynamicRateLimitActive) strictTrafficAccounting = true;
        // 流量超额：自动禁用该用户所有规则
        if (user.trafficLimit > 0 && user.trafficUsed >= user.trafficLimit) {
          console.log(`[Traffic] User ${user.id} traffic exceeded limit, disabling rules`);
          await db.setUserForwardAccess(user.id, false, "traffic_limit");
          await refreshUserRuleAgents(user.id, "traffic-limit-exceeded");
        }
        // 账户到期：自动禁用该用户所有规则
        if (user.expiresAt && new Date(user.expiresAt) <= new Date()) {
          console.log(`[Traffic] User ${user.id} account expired, disabling rules`);
          await db.setUserForwardAccess(user.id, false, "expired");
          await refreshUserRuleAgents(user.id, "user-expired");
        }
      }
    }
    }, { retryConflicts: true }));

    if (duplicateTrafficReport) {
      logTrafficReportSummary({
        hostId: logHostId,
        hostName: logHostName,
        reported: reportedStatCount,
        accepted: 0,
        routedAway: 0,
        ignored: 0,
        bytesIn: 0,
        bytesOut: 0,
        duplicate: true,
        durationMs: Date.now() - requestStartedAt,
      });
      res.json({ success: true, duplicate: true, sourceAnalyticsEnabled: analyticsEnabled });
      return;
    }

    // Run after the accounting transaction commits so counters cannot be read
    // partially and a rolled-back report cannot publish a quota transition.
    if (await reconcileRuleLimits((preliminaryTrafficContexts as any[])
      .filter(context => Number(context.rule.forwardGroupRuleId) > 0 || Number(context.rule.trafficLimit) > 0 || context.rule.expiresAt || context.rule.ruleLimitReason)
      .map(context => Number(context.rule.forwardGroupRuleId || context.rule.id)))) strictTrafficAccounting = true;
    const durationMs = Date.now() - requestStartedAt;
    logTrafficReportSummary({
      hostId: logHostId,
      hostName: logHostName,
      reported: reportedStatCount,
      accepted: acceptedStatCount,
      routedAway: routedAwayStatCount,
      ignored: ignoredStatCount,
      bytesIn: acceptedBytesIn,
      bytesOut: acceptedBytesOut,
      hostBytesIn: hostTraffic ? Number(hostTraffic.bytesIn) || 0 : undefined,
      hostBytesOut: hostTraffic ? Number(hostTraffic.bytesOut) || 0 : undefined,
      durationMs,
    });
    if (durationMs >= 2_000 && shouldLogReport(`traffic-slow:${logHostId}`, 60_000)) {
      console.warn(`[Agent Traffic] slow host=${logHostId} name=${logHostName || "-"} stats=${reportedStatCount} duration=${durationMs}ms`);
    }

    res.json({
      success: true,
      sourceAnalyticsEnabled: analyticsEnabled,
      trafficReportInterval: selectAgentTrafficReportInterval({
        metricsWatching: isHostMetricsWatching(Number(host.id)),
        strictAccounting: strictTrafficAccounting,
      }),
    });
  } catch (error) {
    console.error(`[Agent Traffic] Error host=${logHostId || "-"} name=${logHostName || "-"}:`, error);
    res.status(500).json({ error: "Internal server error" });
  }
});

// Agent TCPing 上报接口
agentRouter.post("/api/agent/tcping", async (req: Request, res: Response) => {
  try {
    const host = await getAgentHostIdentityFromRequest(req);
    if (!host) {
      res.status(401).json({ error: "Invalid token" });
      return;
    }

    const parsedResults: AgentTcpingResult[] = Array.isArray(req.body?.results)
      ? req.body.results.filter(isAgentTcpingResult)
      : [];
    const rawTunnelResults = Array.isArray(req.body?.tunnels)
      ? req.body.tunnels
      : (Array.isArray(req.body?.tunnelResults) ? req.body.tunnelResults : []);
    const parsedTunnelResults: AgentTunnelTcpingResult[] = rawTunnelResults.filter(isAgentTunnelTcpingResult);
    const rawForwardGroupResults = Array.isArray(req.body?.forwardGroups)
      ? req.body.forwardGroups
      : (Array.isArray(req.body?.forwardGroupResults) ? req.body.forwardGroupResults : []);
    const parsedForwardGroupResults: AgentForwardGroupLatencyResult[] = rawForwardGroupResults.filter(isAgentForwardGroupLatencyResult);
    const rawServiceResults = Array.isArray(req.body?.services)
      ? req.body.services
      : (Array.isArray(req.body?.serviceResults) ? req.body.serviceResults : []);
    const parsedServiceResults: AgentHostProbeServiceResult[] = rawServiceResults.filter(isAgentHostProbeServiceResult);
    // Normalize the optional counters once at the ingress boundary.  This
    // keeps old Agents (which omit them) compatible while preserving partial
    // packet loss reported by newer Agents through every persistence path.
    for (const report of [
      ...parsedResults,
      ...parsedTunnelResults,
      ...parsedForwardGroupResults,
      ...parsedServiceResults,
    ]) {
      const probeCounts = normalizeAgentProbeCounts(report, { legacyZeroAsSuccess: false });
      Object.assign(report, probeCounts);
      // Keep the legacy boolean and packet counters coherent at the trust
      // boundary. Packet counters are authoritative: a partially successful
      // probe is reachable, while a report with zero successful packets is a
      // timeout even if an Agent used an inconsistent legacy boolean.
      report.isTimeout = probeCounts.probeSuccesses <= 0;
    }
    if (parsedResults.length === 0 && parsedTunnelResults.length === 0 && parsedForwardGroupResults.length === 0 && parsedServiceResults.length === 0) {
      res.status(400).json({ error: "results, tunnels, forwardGroups or services array is required" });
      return;
    }
    const force = req.body?.force === true;
    const topologyGatePlan = agentTcpingReportGate.plan({
      hostId: Number(host.id),
      force,
      gateRules: false,
      results: parsedResults,
      tunnels: parsedTunnelResults,
      forwardGroups: parsedForwardGroupResults,
      services: parsedServiceResults,
    });
    const {
      results,
      tunnels: tunnelResults,
      forwardGroups: forwardGroupResults,
      services: serviceResults,
    } = topologyGatePlan;
    logTcpingReportSummary(host.id, results, tunnelResults, forwardGroupResults, serviceResults);
    const counterSnapshots: ProbeCounterSnapshot[] = [];
    const collectCounter = (kind: "rule" | "tunnel" | "forwardGroup", refId: number, report: any) => {
      const snapshot = probeCounterSnapshot(kind, refId, Number(host.id), report);
      if (snapshot) counterSnapshots.push(snapshot);
    };
    const acceptedTunnelReports = new Set(tunnelResults);
    const acceptedGroupReports = new Set(forwardGroupResults);
    // Every authenticated/validated hop refreshes live memory, independently
    // of history throttling (including older Agents without packet counters).
    const counterTunnelReports = parsedTunnelResults;
    const counterGroupReports = parsedForwardGroupResults.filter((report) => acceptedGroupReports.has(report)
      || (hasAgentProbeCounter(report) && !["china", "entry"].includes(String(report.probeType || ""))));
    if (!results.length && !counterTunnelReports.length && !counterGroupReports.length && !serviceResults.length) {
      res.json({ success: true });
      return;
    }

    const tunnelResultsById = new Map<number, AgentTunnelTcpingResult[]>();
    for (const report of counterTunnelReports) {
      const tunnelId = Number(report.tunnelId || 0);
      if (tunnelId <= 0) continue;
      const rows = tunnelResultsById.get(tunnelId) || [];
      rows.push(report);
      tunnelResultsById.set(tunnelId, rows);
    }
    await mapWithConcurrency(Array.from(tunnelResultsById.entries()), 12, async ([tunnelId, reports]) => withKeyedTaskLock(`tunnel-latency:${tunnelId}`, async () => {
      const [tunnel, hops, exitNodes] = await Promise.all([
        db.getTunnelById(tunnelId),
        db.getTunnelHops(tunnelId),
        db.getTunnelExitNodes(tunnelId),
      ]) as [any, any[], any[]];
      if (!tunnel) return;
      const entryHostIds = await tunnelEntryHostIds(tunnel);
      const topologyKey = tunnelProbeTopologyKey(tunnel, hops, exitNodes);
      const orderedEntryHostIds = Array.from(entryHostIds).sort((left, right) => left - right);
      const multiEntry = orderedEntryHostIds.length > 1;
      const multiEntryGeneration = `${topologyKey}:entries:${orderedEntryHostIds.join(",")}`;
      const relayFailover = isTunnelRelayFailover(tunnel, hops);
      const relayCandidateCount = relayFailover ? tunnelRelayCandidates(hops).length : 0;
      const chainExitBranches = chainTunnelExitProbeBranches(tunnel, hops, exitNodes);
      const branchHopCount = relayFailover ? 2 : Math.max(1, hops.length - 1);
      const liveProbeMessage = (pathKey: string, hopCount: number, totalLatencyMs: number | null) => {
        const snapshot = tunnelMultiEntryProbeMessage({
          tunnelId, expectedEntryHostIds: orderedEntryHostIds, hopCount,
          generation: multiEntryGeneration, pathKey, totalLatencyMs,
        });
        if (snapshot?.missingEntryHostIds.length && !snapshot.warmingUp && snapshot.sampleAgeMs >= 30_000
          && shouldLogReport(`tunnel-probe-missing:${tunnelId}`, 5 * 60_000)) {
          console.warn(`[TunnelProbe] incomplete tunnel=${tunnelId} path=${pathKey} missingEntryHosts=${snapshot.missingEntryHostIds.join(",")} expectedEntries=${orderedEntryHostIds.length}; no fresh Agent samples, not a confirmed network timeout`);
        }
        return snapshot?.message;
      };
      const insertEntryLatencySeries = async (details: TunnelEntryLatencyDetail[], seriesKey: string, branchLabel: string, recordedAt: Date) => {
        await mapWithConcurrency(details, 4, async (detail) => {
          await db.insertTunnelLatencyStat({
            tunnelId,
            latencyMs: detail.isTimeout ? null : detail.latencyMs,
            isTimeout: detail.isTimeout,
            probeCount: detail.probeCount ?? 1,
            probeSuccesses: detail.probeSuccesses ?? (detail.isTimeout ? 0 : 1),
            seriesKey: cleanTunnelSeriesKey(`entry-${detail.hostId}${seriesKey ? `-${seriesKey}` : ""}`),
            seriesLabel: cleanTunnelSeriesLabel(
              branchLabel ? `${detail.label} / ${branchLabel}` : detail.label,
              `入口 ${detail.hostId}`,
            ),
            recordedAt,
          }, { preserveMessage: true, updateTunnel: false });
        });
      };
      const branchByKey = new Map<string, { key: string; label: string; latencyMs: number | null; isTimeout: boolean; probeCount?: number; probeSuccesses?: number }>();
      const incompletePaths = new Map<string, number>();
      let acceptedChainExitReport = false;
      for (const report of reports) {
        if (!await validateTunnelProbeSource(Number(host.id), tunnel, report, { hops, exitNodes, entryHostIds, topologyKey, chainExitBranches })) continue;
        collectCounter("tunnel", tunnelId, report);
        const accepted = acceptedTunnelReports.has(report);
        const latencyValue = typeof report.latencyMs === "number" && report.latencyMs > 0 ? report.latencyMs : null;
        const isTimeout = !!report.isTimeout || latencyValue === null;
        if (isReverseTunnel(tunnel)) observeReverseTunnelConnection(tunnel, !isTimeout);
        const seriesKey = cleanTunnelSeriesKey(report.seriesKey);
        const hopIndex = Number(report.hopIndex);
        const hopCount = Number(report.hopCount);
        const hasHop = Number.isInteger(hopIndex) && Number.isInteger(hopCount) && hopCount > 0;
        if (chainExitBranches.length > 0) {
          const finalHop = hopIndex === hopCount - 1;
          // Older in-flight tasks omitted the series key for the primary exit.
          const pathKeys = finalHop
            ? [seriesKey || "primary"]
            : chainExitBranches.map(branch => branch.key);
          for (const pathKey of pathKeys) {
            const toHostId = Number((finalHop
              ? chainExitBranches.find(branch => branch.key === pathKey)?.endpoint
              : hops[hopIndex + 1])?.hostId) || null;
            const sample = {
              tunnelId, hopIndex, hopCount, latencyMs: latencyValue, isTimeout, pathKey, toHostId,
              probeCount: report.probeCount, probeSuccesses: report.probeSuccesses,
            };
            if (multiEntry) {
              const aggregate = recordTunnelMultiEntryLatency({
                ...sample, sourceHostId: Number(host.id), sourceLabel: String(host.name || `入口 ${host.id}`),
                expectedEntryHostIds: orderedEntryHostIds, generation: multiEntryGeneration,
              });
              if (accepted && !aggregate) incompletePaths.set(pathKey, hopCount);
            } else {
              recordTunnelAutoHopLatency({ ...sample, generation: topologyKey, fromHostId: Number(host.id) });
            }
          }
          acceptedChainExitReport ||= accepted;
          continue;
        }
        if (multiEntry) {
          const aggregate = recordTunnelMultiEntryLatency({
            tunnelId,
            sourceHostId: Number(host.id),
            sourceLabel: String((host as any).name || `入口 ${host.id}`),
            expectedEntryHostIds: orderedEntryHostIds,
            hopIndex: hasHop ? hopIndex : 0,
            hopCount: hasHop ? hopCount : 1,
            latencyMs: latencyValue,
            isTimeout,
            probeCount: report.probeCount,
            probeSuccesses: report.probeSuccesses,
            generation: multiEntryGeneration,
            pathKey: seriesKey || "default",
            toHostId: tunnelProbeTargetHostId(tunnel, hops, exitNodes, report, seriesKey),
          });
          if (!accepted) continue;
          if (!aggregate) {
            incompletePaths.set(seriesKey || "default", hasHop ? hopCount : 1);
            continue;
          }
          incompletePaths.delete(seriesKey || "default");
          const recordedAt = new Date();
          await insertEntryLatencySeries(aggregate.details, seriesKey,
            seriesKey ? cleanTunnelSeriesLabel(report.seriesLabel, seriesKey) : "", recordedAt);
          if (seriesKey) {
            const label = cleanTunnelSeriesLabel(report.seriesLabel, seriesKey === "primary" ? "主出口" : seriesKey);
            branchByKey.set(seriesKey, {
              key: seriesKey,
              label,
              latencyMs: aggregate.success ? aggregate.latencyMs : null,
              isTimeout: !aggregate.success,
              probeCount: aggregate.probeCount ?? 1,
              probeSuccesses: aggregate.probeSuccesses ?? (aggregate.success ? 1 : 0),
            });
            continue;
          }
          await db.insertTunnelLatencyStat({
            tunnelId,
            latencyMs: aggregate.success ? aggregate.latencyMs : null,
            isTimeout: !aggregate.success,
            probeCount: aggregate.probeCount ?? 1,
            probeSuccesses: aggregate.probeSuccesses ?? (aggregate.success ? 1 : 0),
            seriesKey: "total",
            seriesLabel: aggregate.partial ? "可用入口最大延迟" : "多入口最大延迟",
            recordedAt,
          }, { preserveMessage: true, message: liveProbeMessage("default", hasHop ? hopCount : 1, aggregate.latencyMs) });
          if (aggregate.success && !tunnel.isRunning) {
            await db.updateTunnelRunningStatus(tunnelId, true);
            tunnel.isRunning = true;
          }
          continue;
        }
        if (!accepted) continue;
        if (relayFailover && seriesKey && /^relay-\d+$/.test(seriesKey)) {
          recordTunnelAutoHopLatency({
            tunnelId,
            hopIndex: Number(report.hopIndex),
            hopCount: 2,
            latencyMs: latencyValue,
            isTimeout,
            probeCount: report.probeCount,
            probeSuccesses: report.probeSuccesses,
            generation: topologyKey,
            pathKey: seriesKey,
            allowEarlyFailure: true,
            fromHostId: Number(host.id),
            toHostId: tunnelProbeTargetHostId(tunnel, hops, exitNodes, report, seriesKey),
          });
          continue;
        }
        if (seriesKey) {
          recordTunnelAutoHopLatency({
            tunnelId,
            hopIndex: hasHop ? hopIndex : 0,
            hopCount: hasHop ? hopCount : 1,
            latencyMs: latencyValue,
            isTimeout,
            probeCount: report.probeCount,
            probeSuccesses: report.probeSuccesses,
            generation: topologyKey,
            pathKey: seriesKey,
            fromHostId: Number(host.id),
            toHostId: tunnelProbeTargetHostId(tunnel, hops, exitNodes, report, seriesKey),
          });
          const label = cleanTunnelSeriesLabel(report.seriesLabel, seriesKey === "primary" ? "主出口" : seriesKey);
          branchByKey.set(seriesKey, {
            key: seriesKey,
            label,
            latencyMs: latencyValue,
            isTimeout,
            probeCount: Number(report.probeCount) || 1,
            probeSuccesses: Number(report.probeSuccesses) || 0,
          });
          continue;
        }
        if (hasHop) {
          const aggregate = recordTunnelAutoHopLatency({
            tunnelId,
            hopIndex,
            hopCount,
            latencyMs: latencyValue,
            isTimeout,
            probeCount: report.probeCount,
            probeSuccesses: report.probeSuccesses,
            generation: topologyKey,
            fromHostId: Number(host.id),
            toHostId: tunnelProbeTargetHostId(tunnel, hops, exitNodes, report, seriesKey),
          });
          if (!aggregate) continue;
          await db.insertTunnelLatencyStat({
            tunnelId,
            latencyMs: aggregate.success ? aggregate.latencyMs : null,
            isTimeout: !aggregate.success,
            probeCount: aggregate.probeCount ?? 1,
            probeSuccesses: aggregate.probeSuccesses ?? (aggregate.success ? 1 : 0),
            seriesKey: "total",
            seriesLabel: "总延迟",
          }, { preserveMessage: true });
          if (aggregate.success && !tunnel.isRunning) {
            await db.updateTunnelRunningStatus(tunnelId, true);
            tunnel.isRunning = true;
          }
          continue;
        }
        await db.insertTunnelLatencyStat({
          tunnelId,
          latencyMs: latencyValue,
          isTimeout,
          probeCount: Number(report.probeCount) || 1,
          probeSuccesses: Number(report.probeSuccesses) || 0,
          seriesKey: "total",
          seriesLabel: "总延迟",
        }, { preserveMessage: true });
        if (!isTimeout && !tunnel.isRunning) {
          await db.updateTunnelRunningStatus(tunnelId, true);
          tunnel.isRunning = true;
        }
      }

      if (!reports.some((report) => acceptedTunnelReports.has(report))) return;
      const recordedAt = new Date();
      if (relayFailover || acceptedChainExitReport) {
        const paths = relayFailover
          ? Array.from({ length: relayCandidateCount }, (_, index) => ({ key: `relay-${index + 1}`, label: `中转 ${index + 1}` }))
          : chainExitBranches;
        const aggregates = paths.map(({ key, label }) => ({
          key,
          label,
          aggregate: multiEntry
            ? getTunnelMultiEntryLatency({
              tunnelId,
              expectedEntryHostIds: orderedEntryHostIds,
              hopCount: branchHopCount,
              generation: multiEntryGeneration,
              pathKey: key,
            })
            : getTunnelAutoHopAggregate(tunnelId, branchHopCount, topologyKey, key, relayFailover),
        }));
        const readyAggregates = readyTunnelBranchAggregates(aggregates);
        if (readyAggregates.length > 0) {
          for (const item of readyAggregates) {
            if (acceptedChainExitReport && item.aggregate.details) {
              await insertEntryLatencySeries(item.aggregate.details, item.key, item.label, recordedAt);
            }
            branchByKey.set(item.key, {
              key: item.key,
              label: item.label,
              latencyMs: item.aggregate.success ? item.aggregate.latencyMs : null,
              isTimeout: !item.aggregate.success,
              probeCount: item.aggregate.probeCount ?? 1,
              probeSuccesses: item.aggregate.probeSuccesses ?? (item.aggregate.success ? 1 : 0),
            });
          }
        }
      }

      const branches = Array.from(branchByKey.values());
      if (branches.length === 0) {
        // Incomplete/shared-hop warm-up still has useful current details.
        // Do not leave a previous topology's diagram displayed until a total
        // can be calculated, and do not fabricate packet-loss history.
        const path = [...incompletePaths.keys()].sort((a, b) =>
          Number(b === "default" || b === "primary") - Number(a === "default" || a === "primary") || a.localeCompare(b))[0];
        if (path) {
          const message = liveProbeMessage(path, incompletePaths.get(path)!, null);
          if (message) await db.updateTunnelAutoProbeMessage(tunnelId, message);
        }
        return;
      }
      await mapWithConcurrency(branches, 4, async (branch) => {
        await db.insertTunnelLatencyStat({
          tunnelId,
          latencyMs: branch.isTimeout ? null : branch.latencyMs,
          isTimeout: branch.isTimeout,
          probeCount: branch.probeCount || 1,
          probeSuccesses: branch.probeSuccesses ?? (branch.isTimeout ? 0 : 1),
          seriesKey: branch.key,
          seriesLabel: branch.label,
          recordedAt,
        }, { preserveMessage: true, updateTunnel: false });
      });
      const summary = summarizeTunnelBranches(branches);
      // The total is the maximum available alternative, not every branch
      // concatenated. Its diagram must describe that same path and generation.
      const representative = [...branches].sort((a, b) => Number(b.latencyMs || 0) - Number(a.latencyMs || 0))[0];
      const currentProbeMessage = multiEntry && representative
        ? liveProbeMessage(representative.key, branchHopCount, summary.latencyMs)
        : undefined;
      await db.insertTunnelLatencyStat({
        tunnelId,
        latencyMs: summary.latencyMs,
        isTimeout: summary.unavailable,
        probeCount: summary.probeCount ?? 1,
        probeSuccesses: summary.probeSuccesses ?? (summary.unavailable ? 0 : 1),
        seriesKey: "total",
        seriesLabel: summary.partial ? "可用出口最大延迟" : "最大延迟",
        recordedAt,
      }, { preserveMessage: true, message: currentProbeMessage });
      if (!summary.unavailable && !tunnel.isRunning) await db.updateTunnelRunningStatus(tunnelId, true);
    }));
    const needsForwardGroupHealthTopology = forwardGroupResults.some((report) => {
      const type = String(report.probeType || "");
      return type === "china" || type === "entry";
    });
    const healthTopology = needsForwardGroupHealthTopology
      ? await db.getForwardGroupProbeTopologyForHost(Number(host.id)) as any
      : { chinaHealthProbes: [], entryHealthProbes: [] };
    const chinaExpected = healthTopology.chinaHealthProbes || [];
    const chinaExpectedByKey = new Map(chinaExpected.map((probe: any) => [
      `${Number(probe.groupId)}:${Number(probe.memberId)}`,
      probe,
    ]));
    const entryExpectedByKey = new Map((healthTopology.entryHealthProbes || []).map((probe: any) => [
      `${Number(probe.groupId)}:${Number(probe.memberId)}`,
      probe,
    ]));
    const forwardGroupResultsById = new Map<number, AgentForwardGroupLatencyResult[]>();
    for (const report of counterGroupReports) {
      const groupId = Number(report.groupId || 0);
      if (groupId <= 0) continue;
      const rows = forwardGroupResultsById.get(groupId) || [];
      rows.push(report);
      forwardGroupResultsById.set(groupId, rows);
    }
    await mapWithConcurrency(Array.from(forwardGroupResultsById.entries()), 12, async ([groupId, reports]) => {
      const group = await db.getForwardGroupById(groupId) as any;
      if (!group?.isEnabled) return;
      const chainProbes = String(group.groupMode || "failover") === "chain"
        ? await db.getForwardGroupChainProbes(groupId)
        : [];
      const topologyKey = forwardGroupProbeTopologyKey(groupId, chainProbes);
      for (const report of reports) {
        if (String(report.probeType || "") === "china") {
          if (!acceptedGroupReports.has(report)) continue;
          const expected = chinaExpectedByKey.get(`${groupId}:${Number(report.memberId || 0)}`) as any;
          if (!expected) continue;
          if (report.targetIp && !sameProbeTarget(report.targetIp, expected.targetIp)) continue;
          if (report.targetPort && Number(report.targetPort) !== Number(expected.targetPort)) continue;
          await db.updateForwardGroupMemberChinaHealth({
            groupId,
            memberId: Number(report.memberId || 0),
            hostId: Number(host.id),
            latencyMs: typeof report.latencyMs === "number" && report.latencyMs > 0 ? report.latencyMs : null,
            isTimeout: !!report.isTimeout,
            healthStatus: report.healthStatus,
          });
          continue;
        }
        if (String(report.probeType || "") === "entry") {
          if (!acceptedGroupReports.has(report)) continue;
          const expected = entryExpectedByKey.get(`${groupId}:${Number(report.memberId || 0)}`) as any;
          if (!expected || report.healthStatus === undefined) continue;
          await db.updateForwardGroupMemberAgentHealth({
            groupId,
            memberId: Number(report.memberId || 0),
            hostId: Number(host.id),
            healthStatus: report.healthStatus,
          });
          continue;
        }
        if (String(group.groupMode || "failover") !== "chain") continue;
        if (report.topologyKey && report.topologyKey !== topologyKey) continue;
        const hopIndex = Number(report.hopIndex);
        const hopCount = Number(report.hopCount);
        if (!Number.isInteger(hopIndex) || !Number.isInteger(hopCount) || hopCount <= 0) continue;
        const expected = (chainProbes as any[]).find((probe: any) => (
          Number(probe.fromHostId) === Number(host.id)
          && Number(probe.hopIndex) === hopIndex
          && Number(probe.hopCount) === hopCount
          && (!report.targetIp || sameProbeTarget(report.targetIp, probe.targetIp))
          && (!report.targetPort || Number(report.targetPort) === Number(probe.targetPort))
        ));
        if (!expected) continue;
        collectCounter("forwardGroup", groupId, report);
        if (!acceptedGroupReports.has(report)) continue;
        const aggregate = recordForwardGroupAutoHopLatency({
          groupId,
          hopIndex,
          hopCount,
          latencyMs: typeof report.latencyMs === "number" && report.latencyMs > 0 ? report.latencyMs : null,
          isTimeout: !!report.isTimeout,
          probeCount: report.probeCount,
          probeSuccesses: report.probeSuccesses,
          generation: topologyKey,
          branch: group.exitGroupId ? expected.hopLabel : undefined,
        });
        if (!aggregate) continue;
        await db.insertForwardGroupLatencyStat({
          groupId,
          latencyMs: aggregate.success ? aggregate.latencyMs : null,
          isTimeout: !aggregate.success,
          probeCount: aggregate.probeCount ?? 1,
          probeSuccesses: aggregate.probeSuccesses ?? (aggregate.success ? 1 : 0),
        });
      }
    });

    const expectedServices = serviceResults.length > 0 ? await db.getHostProbeTasksForHost(Number(host.id)) as any[] : [];
    const expectedServiceById = new Map(expectedServices.map((service: any) => [Number(service.serviceId), service]));
    const serviceStats = serviceResults.flatMap((report) => {
      const serviceId = Number(report.serviceId || 0);
      const expected = expectedServiceById.get(serviceId) as any;
      if (!expected) return [];
      if (expected.method === "url" ? !matchesUrlProbeReport(report, expected) : report.method === "url") return [];
      if (report.targetIp && !sameProbeTarget(report.targetIp, expected.targetIp)) return [];
      if (report.targetPort && Number(report.targetPort) !== Number(expected.targetPort || 0)) return [];
      return [{
        serviceId,
        hostId: host.id,
        latencyMs: typeof report.latencyMs === "number" && report.latencyMs > 0 ? report.latencyMs : null,
        isTimeout: !!report.isTimeout,
        probeCount: Number(report.probeCount) || 1,
        probeSuccesses: Number(report.probeSuccesses) || 0,
      }];
    });
    if (serviceStats.length > 0) {
      await db.insertHostProbeServiceStats(serviceStats);
      void observeProbeHealth(host, serviceResults).catch(() => console.warn(`[ChinaHealth] observation failed host=${host.id}`));
    }

    const reportedRuleRows = await db.getForwardRulesByIds(results.map((report) => Number(report.ruleId || 0))) as any[];
    const reportedRuleById = new Map(reportedRuleRows.map((rule: any) => [Number(rule.id), rule]));
    const tunnelLatencyById = new Map<number, Promise<any>>();
    const tunnelContextById = new Map<number, Promise<{ tunnel: any } | null>>();
    const getTunnelContext = (tunnelId: number) => {
      let work = tunnelContextById.get(tunnelId);
      if (!work) {
        work = (async () => {
          const tunnel = await db.getTunnelById(tunnelId) as any;
          if (!tunnel) return null;
          return { tunnel };
        })();
        tunnelContextById.set(tunnelId, work);
      }
      return work;
    };
    const getLatestTunnelLatency = (tunnelId: number) => {
      let work = tunnelLatencyById.get(tunnelId);
      if (!work) {
        work = db.getLatestTunnelLatency(tunnelId);
        tunnelLatencyById.set(tunnelId, work);
      }
      return work;
    };
    const ruleStats = await mapWithConcurrency(results, 16, async (report) => {
      const ruleId = Number(report.ruleId);
      if (ruleId <= 0) return null;
      const rule = reportedRuleById.get(ruleId) as any;
      if (!rule || rule.pendingDelete || !rule.isEnabled) return null;
      const tunnelId = Number(rule.tunnelId || 0);
      const baseLatency = typeof report.latencyMs === "number" && Number.isFinite(report.latencyMs) && report.latencyMs >= 0
        ? Number(report.latencyMs)
        : null;
      if (tunnelId <= 0) {
        if (Number(rule.hostId || 0) !== Number(host.id)) return null;
        if (report.sourcePort && Number(report.sourcePort) !== Number(rule.sourcePort || 0)) return null;
        if (report.targetPort && Number(report.targetPort) !== Number(rule.targetPort || 0)) return null;
        if (!isRuleLatencyReportMethodCompatible(rule.protocol, report.method)) return null;
        collectCounter("rule", ruleId, report);
        const isTimeout = !!report.isTimeout || baseLatency === null;
        const latencyMs = isTimeout ? null : baseLatency;
        return {
          stat: {
            ruleId,
            hostId: host.id,
            latencyMs,
            isTimeout,
            probeCount: Number(report.probeCount) || 1,
            probeSuccesses: Number(report.probeSuccesses) || 0,
            healthStatus: report.healthStatus || null,
            healthPending: !!report.healthPending,
          },
          gateReport: { ...report, latencyMs, isTimeout },
        };
      }

      const tunnelContext = await getTunnelContext(tunnelId);
      if (!tunnelContext || !validateTunnelRuleLatencyReport({
        hostId: host.id,
        rule,
        tunnel: tunnelContext.tunnel,
        report,
      })) return null;
      collectCounter("rule", ruleId, report);
      const latestTunnelLatency = report.isTimeout ? null : await getLatestTunnelLatency(tunnelId);
      const combined = combineTunnelRuleLatencySample({
        targetLatencyMs: baseLatency,
        targetIsTimeout: !!report.isTimeout,
        tunnelLatencyMs: latestTunnelLatency?.latencyMs,
        tunnelIsTimeout: !!latestTunnelLatency?.isTimeout,
        tunnelRecordedAt: latestTunnelLatency?.recordedAt,
      });
      if (!combined) return null;
      const tunnelIntroducedTimeout = combined.isTimeout && !report.isTimeout;
      // Compose target and tunnel counters. If the tunnel path timed out,
      // no end-to-end packet can be considered successful; otherwise retain
      // the lower success ratio from either segment.
      const composedProbeCounts = combineTunnelRuleProbeCounts({
        target: report,
        tunnel: latestTunnelLatency,
        combinedIsTimeout: combined.isTimeout,
      });
      return {
        stat: {
          ruleId,
          hostId: host.id,
          latencyMs: combined.latencyMs,
          isTimeout: combined.isTimeout,
          probeCount: composedProbeCounts.probeCount,
          probeSuccesses: composedProbeCounts.probeSuccesses,
          healthStatus: tunnelIntroducedTimeout ? null : report.healthStatus || null,
          healthPending: tunnelIntroducedTimeout ? false : !!report.healthPending,
        },
        gateReport: {
          ...report,
          tunnelId,
          latencyMs: combined.latencyMs,
          isTimeout: combined.isTimeout,
        },
      };
    });
    const validRuleStats = ruleStats.filter((entry): entry is NonNullable<typeof entry> => !!entry);
    const ruleGatePlan = agentTcpingReportGate.plan({
      hostId: Number(host.id),
      force,
      results: validRuleStats.map((entry) => entry.gateReport),
      tunnels: [],
      forwardGroups: [],
      services: [],
    });
    const acceptedRuleIds = new Set(ruleGatePlan.results.map((report) => Number(report.ruleId)));
    const stats = validRuleStats
      .filter((entry) => acceptedRuleIds.has(Number(entry.stat.ruleId)))
      .map((entry) => entry.stat);

    if (stats.length > 0) {
      await db.insertTcpingStats(stats);
      clearRuleLatencyQueryCaches();
      db.scheduleForwardGroupFailover(Array.from(new Set(stats
        .filter((stat) => ruleGatePlan.transitionRuleIds.has(Number(stat.ruleId)))
        .map((stat) => Number(reportedRuleById.get(stat.ruleId)?.forwardGroupId || 0))
        .filter((groupId) => Number.isInteger(groupId) && groupId > 0))));
    }

    const counterPlan = agentProbeCounterReportGate.plan(counterSnapshots, force);
    await db.insertProbeCounterSnapshots(counterPlan.rows);
    counterPlan.commit();
    topologyGatePlan.commit();
    ruleGatePlan.commit();
    res.json({ success: true });
  } catch (error) {
    console.error("[Agent TCPing] Error:", error);
    res.status(500).json({ error: "Internal server error" });
  }
});

}
