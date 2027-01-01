import { blockedTargetMatcher, gateBlockedTargets } from "./blockedForwardTargets";
import { windowsRuleError, windowsTunnelError } from "./windowsAgent";
import { isValidTargetHost } from "../shared/ruleTarget";
import { receiveNginxIssues } from "./nginxTargetIssues";
import { Router, Request, Response } from "express";
import { isDatabaseBusyError } from "./databaseHealthState";
import { SERVICE_BUSY_MESSAGE } from "../shared/databaseHealth";
import { parseHostLoadAverage } from "../shared/hostLoad";
import { observeHostResources } from "./operationsMonitor";
import * as db from "./db";
import { clearHostTcpingRequest, hasHostTcpingRequest, isHostMetricsWatching, pushAgentDesiredState } from "./agentEvents";
import { pendingRuleSelfTest } from "./pendingRuleSelfTest";
import { supportsRuntimeSync, MIN_RUNTIME_AGENT_VERSION, buildMetaAgentSelfTestPayload, hasAgentVersionChanged, isAgentVersionAtLeast, parseSelfTestMeta, tunnelSecretSeed } from "./agentRouteUtils";
import { resolveAgentAdvertisedPanelUrl } from "./agentPanelUrl";
import { getSeamlessMigrationState } from "./seamlessMigrationState";
import { recordSeamlessRuntimeReport } from "./seamlessPanelMigration";
import { getPanelMigrationAgentDirective } from "./panelMigrationAgentState";
import * as hopRepo from "./repositories/tunnelRepository";
import crypto from "crypto";
import {
  getForwardRuntimeSettings,
  isRuleProtocolEnabled,
  isTunnelProtocolEnabled,
} from "./forwardProtocolSettings";
import {
  agentHeartbeatGate,
  agentStableHeartbeatPlanCache,
  buildBusyAgentHeartbeatResponse,
  buildPresenceAgentHeartbeatResponse,
  buildReportedRuntimeHeartbeatPatch,
  selectAgentHeartbeatInterval,
  shouldDeferAgentWorkForLocalState,
  shouldPersistAgentPresence,
} from "./agentHeartbeatGate";
import { mapWithConcurrency } from "./asyncPool";
import { gateRuleAccessLimits, recordRuleAccessSupport } from "./ruleAccessLimits";
import { ipAccessLimitAction, ipAccessLimitSpecs } from "./ipAccessLimits";
import { connectionLimitAction, connectionLimitSpecs } from "./connectionLimits";
import { clearTunnelRuntimeStatusForHost, getTunnelRuntimeGeneration, isTunnelRuntimeHostReady } from "./tunnelRuntimeStatus";
import { appendPanelLog } from "./_core/panelLogger";
import { isIP } from "net";
import { resolve4, resolve6 } from "dns/promises";
import { hasQueuedLookingGlassAgentTasks, takeLookingGlassAgentTasks } from "./lookingGlassAgentTasks";
import { hasQueuedIperf3AgentTasks, takeIperf3AgentTasks } from "./iperf3AgentTasks";
import { hasQueuedLinkSpeedTasks, takeLinkSpeedTasks, recordLinkSpeedCapability } from "./linkSpeedTasks";
import { recordIpSwitchAgentCapability, hasQueuedIpSwitchAgentTasks, takeIpSwitchAgentTasks } from "./agentIpSwitchTasks";
import { hasQueuedPluginAgentTasks, takePluginAgentTasks } from "./pluginAgentTasks";
import { hasQueuedStreamUnlockAgentTasks, takeStreamUnlockAgentTasks } from "./streamUnlockAgentTasks";
import { getAgentPluginInventory, updateAgentPluginInventory } from "./agentPluginInventory";
import { updateAgentToolInventory } from "./agentToolInventory";
import { recordAgentConnectionStats } from "./agentConnectionStats";
import { getAgentHostFromRequest, getAgentPresenceHostFromRequest, getResolvedAgentToken } from "./agentAuth";
import { normalizeAgentText, normalizeNetworkInterface } from "./agentInputValidation";
import { pruneMapEntries, setBoundedMapValue } from "./boundedCache";
import { mergeAgentReportedAddress } from "./agentAddressState";
import { scheduleHostDdnsUpdate } from "./hostDdns";
import {
  gostTunnelTransportType,
  planGostTunnelProbeListeners,
  shouldReconcileGostRuntime,
  shouldReconcileNginxRuntime,
  tunnelExitRuntimeForwardType,
  tunnelHopRuntimeForwardType,
  tunnelRuleRuntimeForwardType,
  tunnelRuntimeFamily,
  isPassiveForwardXFirstHopMarker,
} from "./tunnelRuntimePlan";
import { effectiveTunnelProxyProtocolOptions, gostProxyProtocolMetadata, gostTunnelProxyProtocolPlan, resolveRuleProxyProtocolOptions } from "./gostProxyProtocol";
import { planGostTunnelExitRelay, planGostTunnelHopRelay, planGostTunnelRuleProtocol } from "./gostTunnelProtocol";
import { hostNetworkLive } from "./hostNetworkLive";
import {
  buildCountingChainCmds,
  buildCountingCleanupCmds,
  buildKernelForwardTransitionCleanupCmds,
  buildIptablesForwardCleanupCmds,
  buildIptablesForwardCmds,
  buildIptablesTransitionCleanupCmds,
  buildManagedPortCleanupCmds,
  buildNftCleanupCmds,
  buildNftForwardCmds,
  buildNftTransitionCleanupCmds,
  killByPatternCmd,
  removeManagedServiceCmd,
  removeManagedServicesCmd,
  batchServiceRemovalCommands,
  GOST_API_DIR,
  gostRuntimeApiConfig,
  syncGostServiceIfConfigChangedCmd,
  restartMimicServiceIfConfigChangedCmd,
  shQuote,
  startManagedServiceCmd,
  stopManagedServiceCmd,
  stopManagedServicesCmd,
  writeGostRuntimeServiceCmd,
  writeManagedServiceCmd,
} from "./agentActionCommands";
import { handleHostAddressChanged, hostIngressAddress, refreshAgentsAffectedByHostAddress } from "./hostAddressRuntime";
import { observeIpSwitchAddress } from "./hostIpSwitchObservation";
import { isHostStatusOnline, notifyHostOnlineIfNeeded } from "./hostStatusNotifier";
import { buildPluginHostAssetSyncActions } from "./repositories/pluginRepository";
import {
  forwardRuleProtocols,
  isForwardRuleProtocolTcpEnabled,
  isForwardRuleProtocolUdpEnabled,
  normalizeForwardRuleProtocol,
} from "@shared/forwardTypes";
import {
  AGENT_FORWARDX_WIREGUARD_VERSION,
  buildForwardXWireGuardMimicFilters,
  buildForwardXWireGuardPlans,
  forwardXWireGuardMTU,
  isForwardXWireGuardV2,
  isForwardXUDPOptimizedV2,
  requiredForwardXWireGuardAgentVersion,
  type ForwardXWireGuardNodePlan,
} from "./forwardXWireGuard";
import { agentStatusOrderGuard, agentStatusOrderingKey } from "./agentStatusOrdering";
import { forwardGroupProbeTopologyKey, tunnelProbeTopologyKey } from "./probeTopology";
import { AGENT_REVERSE_GOST_VERSION, isReverseTunnel } from "@shared/tunnelDirection";
import { reverseGostAuth, reverseGostRoute, reverseGostCertificatePaths, reverseGostChain, reverseGostExit, reverseGostHealthExit, reverseGostHealthProbe, reverseGostListener } from "./reverseGostTunnel";
import { reverseTunnelProbeKey } from "./reverseTunnelStatus";
import { normalizeForwardXRuntimeTransportVersion, resolveLocalForwardXTransportVersion, resolveRuleTrafficPortForHost } from "./agentRuntimeRuleState";
import {
  applyForwardXTransport as applyForwardXTransportSpec,
  expectedForwardXTransportVersion as resolveExpectedForwardXTransportVersion,
  forwardXTransportVersionForTunnel,
  localForwardXTransportCompatible,
} from "./forwardXTransport";
import { isTunnelRelayFailover, tunnelRelayCandidates } from "@shared/tunnelRelay";
import { exitGroupUsesMultipleExits, normalizeExitGroupStrategy, orderedTunnelProbeExtraExits } from "@shared/exitStrategy";
import { chainTunnelExitProbeBranches, forwardXExitStrategy, gostExitSelector, selectFallbackTunnelDialExits, shouldUseFastTunnelFailover, usesFallbackTunnelExits } from "./tunnelExitStrategy";
import {
  getMimicLifecycleRevisionSignature,
  hashConfig,
  latestConfigRevision,
  recordConfigAuditEvent,
  type MimicLifecycleResource,
} from "./configAudit";
import { approveMimicInterfaceRemovals } from "./mimicRemovalGuard";
import { mimicRuntimeLifecycles } from "./mimicRuntimeLifecycle";
import { buildTunnelRuleLatencyProbe } from "./ruleLatency";
import { defaultTunnelHostAddress, selectTunnelDialAddress, selectTunnelHopDialAddress } from "./tunnelAddressSelection";
import { DnsRuntimeGenerationTracker } from "./dnsRuntimeGeneration";
import { isAgentUpgradeTargetSatisfied } from "./agentRouteUtils";
import { AGENT_VERSION } from "../shared/versions";
import { familyTarget, guardBindAddress, socatListen, checkFamilyBackend } from "./forwardFamily";
import { selectResolvedTargetIp } from "./dnsTargetResolution";
import { buildForwardXMimicConfig } from "./mimicConfig";
import { gateForwardRulesForRuntime } from "./linkAccessView";
import { getTrafficExcludedHostIds } from "./hostTrafficPolicy";
import { groupRuleTrafficBlocked, planTunnelTrafficParticipation } from "./hostTrafficRuntimePlan";
import { runAgentRuntimeRecovery } from "./agentRuntimeRecovery";
import { observePresenceCapableHostActivity, registerPresenceCapableHost } from "./agentFastLiveness";
import { recordAuthenticatedAgentActivity } from "./agentActivity";
import { agentActionEpochKey, reconcileAgentActionEpochs, type AgentActionEpoch } from "./agentActionEpochs";
import { NGINX_BIN, NGINX_SERVICE_NAME, NGINX_CONFIG_DIR, NGINX_CONFIG_PATH, NGINX_CERT_DIR, type NginxStreamServerOptions, buildNginxStreamServerBlock, buildNginxStreamConfig, buildNginxTunnelTlsClientOptions, buildNginxTunnelServerCertificate, buildNginxCertificateCleanupCmd, ensureNginxBinaryCmd, buildNginxRuntimeRetirementPlan } from "./agentNginxPlan";
import { chainExitPool, chainExitRole, type ChainExitPool } from "./chainExitPool";
import { agentLocalRuntimeStateCache, normalizeAgentRuntimeBoolean, runtimeBool, AGENT_RATE_LIMIT_GUARD_VERSION, RATE_LIMIT_GUARD_FORWARD_TYPES, buildGostRuleListener, forwardXUDPTargetAddress, type AgentLocalRuntimeRuleState, type AgentLocalRuntimeTunnelState, type AgentLocalRuntimeServiceState, type AgentLocalRuntimeState, selectForwardChainListenerPort, type ProtocolGuardPortPlan, PROTOCOL_GUARD_PROCESS_BACKENDS, shouldReconcileProtocolGuardBackend, allocateProtocolGuardPorts, userForwardRateLimitMbps, tunnelRateLimitMbps, forwardGroupRateLimitMbps, hasReportedRuleGuard, selectEffectiveForwardRateLimit, mbpsToBytesPerSecond, selectProtocolGuardRateLimit, selectProtocolGuardProxyProtocol } from "./agentRuntimePolicy";
import { stableActionSignature, stableStateSignature, stableDesiredStateHash, normalizeAgentStateSignatures, normalizeRuntimeStateSignature, buildAgentStateResponseSections } from "./agentStateSignatures";
import { REALM_CONFIG_DIR, realmTomlString, realmServiceNameForPort, realmConfigPathForPort, legacyRealmCleanupCmds, socatServiceNameForPort, legacySocatCleanupCmds, socatKillByProtocolCmd, realmGuardConfigPathForPort } from "./agentProcessCommands";
import { heartbeatTimestampMs, heartbeatUpgrade } from "./agentHeartbeatUpgrade";

export { stableStateSignature, stableDesiredStateHash } from "./agentStateSignatures";

export { normalizeAgentRuntimeBoolean, AGENT_RATE_LIMIT_GUARD_VERSION, buildGostRuleListener, forwardXUDPTargetAddress, selectForwardChainListenerPort, type ProtocolGuardPortPlan, shouldReconcileProtocolGuardBackend, allocateProtocolGuardPorts, hasReportedRuleGuard, selectEffectiveForwardRateLimit, selectProtocolGuardRateLimit, selectProtocolGuardProxyProtocol } from "./agentRuntimePolicy";

export { buildNginxStreamServerBlock, buildNginxStreamConfig, buildNginxTunnelTlsClientOptions, buildNginxTunnelServerCertificate, buildNginxCertificateCleanupCmd, buildNginxRuntimeRetirementPlan } from "./agentNginxPlan";

// DNS 解析缓存：ruleId → 主目标上次解析到的 IPv4 地址。
// 备用出站策略里的域名由 Agent 的 TCP 拨号和健康检查动态解析。
const AGENT_DNS_RESOLVE_TTL_MS = 5 * 60 * 1000;
const resolvedIpCache = new Map<number, { raw: string; ip: string; family?:string }>();
const nextFamilyRefresh=new Map<number,number>();
const resolvedIpCheckedAt = new Map<number, number>();
const resolvedIpInflight = new Map<string, Promise<string>>();
const tunnelRouteLogCache = new Map<string, string>();
const nginxRuntimeLogCache = new Map<number, string>();
const mimicRuntimeLogCache = new Map<number, { signature: string; loggedAt: number }>();
const dnsRuntimeGenerations = new DnsRuntimeGenerationTracker();
const agentActionBatchCache = new Map<number, { signature: string; issuedAt: number; seenAt: number }>();
const agentActionEpochCache = new Map<number, { epochs: Map<string, AgentActionEpoch>; seenAt: number }>();
const agentDesiredStateSendCache = new Map<number, { signature: string; sentAt: number }>();
const agentDesiredDispatchAuditHash = new Map<number, string>();
const agentRuntimeSyncActionCache = new Map<string, { signature: string; sentAt: number }>();
const agentPluginSyncActionCache = new Map<string, { signature: string; sentAt: number }>();
const fxpUdpTargetSignatureCache = new Map<string, string>();
const agentRuntimeDriftLogCache = new Map<string, number>();
const fxpEndpointStatusCache = new Map<string, string>();
const AGENT_HOST_CACHE_MAX = 10_000;
const AGENT_DYNAMIC_CACHE_MAX = 20_000;
const AGENT_CACHE_IDLE_TTL_MS = 24 * 60 * 60 * 1000;
const AGENT_HEARTBEAT_SUMMARY_LOG_INTERVAL_MS = 5 * 60 * 1000;
const agentHeartbeatSummaryLogCache = new Map<number, number>();
// 孤儿端口迟滞：hostId -> (ruleId:port:protocol -> 连续判定为孤儿的心跳次数)。
// 一个上报端口若其 ruleId 属于面板已知的本机启用规则，则该端口极可能只是运行态推导
// 的瞬时缺口（如隧道出口端口某轮未算出），必须连续多轮都判孤儿才真正下发拆除，
// 否则会与 apply 形成 apply→remove→apply 抖动死循环。
const agentOrphanPortStreakCache = new Map<number, Map<string, number>>();
const AGENT_ORPHAN_REMOVE_MIN_STREAK = 3;

export function pruneAgentHeartbeatCaches(now = Date.now()) {
  const stale = (timestamp: number) => !Number.isFinite(timestamp) || now - timestamp >= AGENT_CACHE_IDLE_TTL_MS;
  for (const [ruleId, checkedAt] of resolvedIpCheckedAt) {
    if (!stale(checkedAt)) continue;
    resolvedIpCheckedAt.delete(ruleId);
    resolvedIpCache.delete(ruleId);
  }
  pruneMapEntries(mimicRuntimeLogCache, (entry) => stale(entry.loggedAt));
  pruneMapEntries(agentActionBatchCache, (entry) => stale(entry.seenAt));
  pruneMapEntries(agentActionEpochCache, (entry) => stale(entry.seenAt));
  pruneMapEntries(agentDesiredStateSendCache, (entry) => stale(entry.sentAt));
  pruneMapEntries(agentRuntimeSyncActionCache, (entry) => stale(entry.sentAt));
  pruneMapEntries(agentPluginSyncActionCache, (entry) => stale(entry.sentAt));
  pruneMapEntries(agentRuntimeDriftLogCache, (loggedAt) => stale(loggedAt));
  pruneMapEntries(agentHeartbeatSummaryLogCache, (loggedAt) => stale(loggedAt));
  pruneMapEntries(agentLocalRuntimeStateCache, (entry) => stale(entry.updatedAt));
}

const agentCacheCleanupTimer = setInterval(() => pruneAgentHeartbeatCaches(), 10 * 60 * 1000);
agentCacheCleanupTimer.unref?.();
const RUNTIME_BIN = "/usr/local/bin/forwardx-runtime";
const RUNTIME_SERVICE_NAME = "forwardx-runtime";
const TUNNEL_RUNTIME_SERVICE_NAME = "forwardx-tunnel-runtime";
const RUNTIME_CONFIG_PATH = "/etc/forwardx/runtime/gost.json";
const TUNNEL_RUNTIME_CONFIG_PATH = "/etc/forwardx/runtime/tunnel-gost.json";
const RUNTIME_CONFIG_DIR = "/etc/forwardx/runtime";
const LEGACY_GOST_SERVICE_NAME = "forwardx-gost";
const LEGACY_TUNNEL_SERVICE_NAME = "forwardx-tunnels";
const MIMIC_CONFIG_DIR = "/etc/mimic";
const AGENT_ACTION_BATCH_REUSE_MS = 45 * 1000;
const AGENT_DESIRED_STATE_ACTIVE_RESEND_MS = 60 * 1000;
const AGENT_RUNTIME_SYNC_REPAIR_RESEND_MS = 60 * 1000;
const AGENT_GOST_RUNTIME_RECONCILE_MS = 5 * 60 * 1000;
const AGENT_NGINX_RUNTIME_RECONCILE_MS = 5 * 60 * 1000;
const AGENT_MIMIC_RUNTIME_RECONCILE_MS = 5 * 60 * 1000;
const AGENT_REBOOT_DETECTION_GRACE_MS = 1000;
const AGENT_PLUGIN_SYNC_RESEND_MS = 5 * 60 * 1000;
const MIMIC_RUNTIME_PLAN_LOG_INTERVAL_MS = 5 * 60 * 1000;
const AGENT_RUNTIME_DRIFT_LOG_INTERVAL_MS = 5 * 60 * 1000;
const SHARED_GOST_FORWARD_TYPES = new Set([
  "gost",
  "gost-tunnel",
  "gost-tunnel-exit",
  "gost-tunnel-hop",
]);
const SHARED_NGINX_FORWARD_TYPES = new Set(["nginx", "nginx-tunnel", "nginx-tunnel-exit"]);
const GOST_TUNNEL_MODES = new Set(["tls", "wss", "tcp", "mtls", "mwss", "mtcp"]);
const VERBOSE_AGENT_ACTIONS = /^(1|true|yes|on)$/i.test(String(process.env.FORWARDX_VERBOSE_AGENT_ACTIONS || ""));

type AgentDnsWatch = {
  host: string;
  scope: string;
  refId?: number;
};


function agentPluginInventorySignature(inventory: ReturnType<typeof getAgentPluginInventory>) {
  if (!inventory) return "";
  return stableStateSignature({
    versions: Object.fromEntries(Array.from(inventory.versions.entries()).sort(([left], [right]) => left.localeCompare(right))),
    syncSignatures: Object.fromEntries(Array.from(inventory.syncSignatures.entries()).sort(([left], [right]) => left.localeCompare(right))),
  });
}

function normalizeMimicEnvironment(input: any) {
  if (!input || typeof input !== "object" || typeof input.available !== "boolean") return null;
  return {
    available: input.available === true,
    version: normalizeAgentText(input.version, 64) || null,
    status: normalizeAgentText(input.status, 64) || (input.available ? "ready" : "unknown"),
    message: normalizeAgentText(input.message, 512) || null,
  };
}

function normalizeAgentLocalRuntimeState(input: any): AgentLocalRuntimeState | null {
  if (!input || typeof input !== "object") return null;
  const rules = Array.isArray(input.rules)
    ? input.rules
      .map((item: any) => ({
        port: Number(item?.port || 0),
        ruleId: Number(item?.ruleId || 0),
        listenFamily:["ipv4","ipv6","dual"].includes(item?.listenFamily)?item.listenFamily:undefined,
        tunnelId: Number(item?.tunnelId || 0) || undefined,
        forwardType: String(item?.forwardType || "").trim(),
        targetIp: String(item?.targetIp || "").trim() || undefined,
        targetPort: Number(item?.targetPort || 0) || undefined,
        protocol: String(item?.protocol || "").trim() || undefined,
        transportVersion: normalizeForwardXRuntimeTransportVersion(item?.transportVersion),
        ready: item?.ready !== false,
      }))
      .filter((item: AgentLocalRuntimeRuleState) => item.port > 0)
    : [];
  const tunnels = Array.isArray(input.tunnels)
    ? input.tunnels
      .map((item: any) => ({
        port: Number(item?.port || 0),
        tunnelId: Number(item?.tunnelId || 0),
        forwardType: String(item?.forwardType || "").trim(),
        transportVersion: normalizeForwardXRuntimeTransportVersion(item?.transportVersion),
        ready: item?.ready !== false,
      }))
      .filter((item: AgentLocalRuntimeTunnelState) => item.port > 0 && item.tunnelId > 0)
    : [];
  const services = Array.isArray(input.services)
    ? input.services
      .map((item: any) => ({
        name: String(item?.name || "").trim(),
        active: item?.active === true,
        hasWork: item?.hasWork === true,
        status: normalizeAgentText(item?.status, 32) || undefined,
        message: normalizeAgentText(item?.message, 512) || undefined,
        hooksReady: typeof item?.hooksReady === "boolean" ? item.hooksReady : undefined,
        connectionState: normalizeAgentText(item?.connectionState, 32) || undefined,
      }))
      .filter((item: AgentLocalRuntimeServiceState) => !!item.name)
    : [];
  return { rules, tunnels, services };
}

function resolveAgentLocalRuntimeState(hostId: number, signature: string, reported: AgentLocalRuntimeState | null) {
  const id = Number(hostId);
  if (!Number.isFinite(id) || id <= 0) return { state: null as AgentLocalRuntimeState | null, requestLocalState: false };
  if (reported) {
    const nextSignature = signature || stableStateSignature(reported);
    setBoundedMapValue(agentLocalRuntimeStateCache, id, { signature: nextSignature, state: reported, updatedAt: Date.now() }, AGENT_HOST_CACHE_MAX);
    return { state: reported, requestLocalState: false };
  }
  if (!signature) return { state: null as AgentLocalRuntimeState | null, requestLocalState: false };
  const cached = agentLocalRuntimeStateCache.get(id);
  if (cached && cached.signature === signature) {
    return { state: cached.state, requestLocalState: false };
  }
  return { state: null as AgentLocalRuntimeState | null, requestLocalState: true };
}

export function invalidateAgentDesiredStateCache(
  hostId: number,
  options: { preserveLocalRuntimeState?: boolean } = {},
) {
  const id = Number(hostId);
  if (!Number.isFinite(id) || id <= 0) return;
  agentStableHeartbeatPlanCache.invalidate(id);
  agentActionBatchCache.delete(id);
  agentActionEpochCache.delete(id);
  agentDesiredStateSendCache.delete(id);
  if (!options.preserveLocalRuntimeState) agentLocalRuntimeStateCache.delete(id);
  for (const key of Array.from(agentRuntimeSyncActionCache.keys())) {
    if (key.startsWith(`${id}:`)) agentRuntimeSyncActionCache.delete(key);
  }
  for (const key of Array.from(agentPluginSyncActionCache.keys())) {
    if (key.startsWith(`${id}:`)) agentPluginSyncActionCache.delete(key);
  }
  agentOrphanPortStreakCache.delete(id);
}

function heartbeatUptimeSeconds(value: unknown) {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
}

function heartbeatIndicatesAgentReboot(previousHost: any, uptime: unknown, bootId?: unknown, nowMs = Date.now()) {
  const nextBootId = normalizeAgentText(bootId, 128);
  const previousBootId = normalizeAgentText(previousHost?.agentBootId, 128);
  if (nextBootId && previousBootId) return nextBootId !== previousBootId;
  const lastHeartbeatMs = heartbeatTimestampMs(previousHost?.lastHeartbeat);
  const uptimeSeconds = heartbeatUptimeSeconds(uptime);
  if (lastHeartbeatMs <= 0 || uptimeSeconds <= 0) return false;
  const bootedAtMs = nowMs - uptimeSeconds * 1000;
  return bootedAtMs > lastHeartbeatMs + AGENT_REBOOT_DETECTION_GRACE_MS;
}

async function resetAgentRuntimeStateForRecovery(
  hostId: number,
  reason: string,
  options: { preserveReportedRuntime?: boolean } = {},
) {
  const id = Number(hostId);
  if (!Number.isFinite(id) || id <= 0) return;
  await runAgentRuntimeRecovery(id, options, async () => {
    // A reboot/process restart invalidates the panel's in-memory per-host tunnel
    // readiness even when the Agent supplied a local snapshot. The snapshot is
    // used to avoid needless teardown, but it must not keep a stale multi-hop
    // host marked ready and suppress the recovery action for that hop.
    clearTunnelRuntimeStatusForHost(id);
    if (!options.preserveReportedRuntime) {
      await db.resetAgentRuntimeStateForHost(id);
    }
    // resolveAgentLocalRuntimeState() runs before restart detection. Preserve the
    // snapshot accepted in this heartbeat or the next request would need to
    // upload it again before reconciliation can continue.
    invalidateAgentDesiredStateCache(id, { preserveLocalRuntimeState: true });
    await refreshAgentsAffectedByHostAddress(id, reason);
    appendPanelLog(
      "info",
      `[AgentRecovery] host=${id} reason=${reason} runtime state ${options.preserveReportedRuntime ? "reconciling from local snapshot" : "marked for reapply"}`,
    );
  });
}


/**
 * 取得某主机的"孤儿端口迟滞计数"Map（port -> 连续判定为孤儿的心跳次数），不存在则创建。
 * 迟滞语义：一个上报端口的 ruleId 若属于面板已知的本机启用规则（稳定身份），
 * 即便本轮运行态推导没把它算进 expectedRulePorts，也很可能只是瞬时缺口，
 * 必须连续 AGENT_ORPHAN_REMOVE_MIN_STREAK 轮都判孤儿才真正拆除；一旦重新匹配上规则即清零。
 */
function getOrphanPortStreaks(hostId: number): Map<string, number> {
  const id = Number(hostId);
  let streaks = agentOrphanPortStreakCache.get(id);
  if (!streaks) {
    streaks = new Map<string, number>();
    setBoundedMapValue(agentOrphanPortStreakCache, id, streaks, AGENT_HOST_CACHE_MAX);
  }
  return streaks;
}

function logAgentHeartbeatSummary(input: {
  hostId: number;
  hostName?: string;
  expectedRules: number;
  reportedRules: number;
  reportedServices: number;
  actions: number;
  pendingApply: number;
  pendingRemove: number;
  recoveryPending: boolean;
  requestLocalState: boolean;
  coalesced?: boolean;
  stable: boolean;
  runtimeDrift?: number;
  metricsWatching?: boolean;
  nextInterval?: number;
  interactiveTasks?: number;
}) {
  const hostId = Number(input.hostId);
  if (!Number.isFinite(hostId) || hostId <= 0) return;
  const now = Date.now();
  const last = agentHeartbeatSummaryLogCache.get(hostId) || 0;
  if (last > 0 && now - last < AGENT_HEARTBEAT_SUMMARY_LOG_INTERVAL_MS) return;
  setBoundedMapValue(agentHeartbeatSummaryLogCache, hostId, now, AGENT_HOST_CACHE_MAX);
  const name = String(input.hostName || "-")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, 96) || "-";
  const safeCount = (value: unknown) => {
    const count = Number(value);
    return Number.isFinite(count) && count >= 0 ? Math.floor(count) : 0;
  };
  const pending = safeCount(input.pendingApply) + safeCount(input.pendingRemove);
  const status = input.coalesced
    ? "reconciliation-coalesced"
    : input.requestLocalState
      ? "local-state-requested"
      : input.recoveryPending
        ? "recovery-pending"
        : input.stable
          ? "stable"
          : pending > 0
            ? "actions-pending"
            : "reconciling";
  appendPanelLog(
    "info",
    `[AgentHeartbeat] summary host=${hostId} name=${name} status=${status}`
      + ` expectedRules=${safeCount(input.expectedRules)}`
      + ` reportedRules=${safeCount(input.reportedRules)}`
      + ` reportedServices=${safeCount(input.reportedServices)}`
      + ` actions=${safeCount(input.actions)}`
      + ` pendingApply=${safeCount(input.pendingApply)}`
      + ` pendingRemove=${safeCount(input.pendingRemove)}`
      + ` drift=${safeCount(input.runtimeDrift)}`
      + ` metricsWatching=${input.metricsWatching === true}`
      + ` interactiveTasks=${safeCount(input.interactiveTasks)}`
      + (Number.isFinite(Number(input.nextInterval)) ? ` nextInterval=${safeCount(input.nextInterval)}` : "")
      + ` recoveryPending=${input.recoveryPending}`
      + ` requestLocalState=${input.requestLocalState}`,
  );
}

function resolveActionBatchIssuedAt(hostId: number, actions: any[], fallbackIssuedAt: number) {
  if (actions.length === 0) {
    agentActionBatchCache.delete(hostId);
    return fallbackIssuedAt;
  }
  const now = Date.now();
  const signature = stableActionSignature(actions);
  const cached = agentActionBatchCache.get(hostId);
  if (cached && cached.signature === signature && now - cached.seenAt < AGENT_ACTION_BATCH_REUSE_MS) {
    setBoundedMapValue(agentActionBatchCache, hostId, { ...cached, seenAt: now }, AGENT_HOST_CACHE_MAX);
    return cached.issuedAt;
  }
  setBoundedMapValue(agentActionBatchCache, hostId, { signature, issuedAt: fallbackIssuedAt, seenAt: now }, AGENT_HOST_CACHE_MAX);
  return fallbackIssuedAt;
}

function resolveActionIssuedAts(hostId: number, actions: any[], issuedAt: number, revision: number) {
  const groups = new Map<string, any[]>();
  for (const action of actions) {
    const key = agentActionEpochKey(action);
    const group = groups.get(key) || [];
    group.push(action);
    groups.set(key, group);
  }
  const signatures = new Map([...groups].map(([key, group]) => [
    key, `${revision}\n${stableActionSignature(group)}`,
  ]));
  const epochs = reconcileAgentActionEpochs(
    agentActionEpochCache.get(hostId)?.epochs || new Map(), signatures, issuedAt,
  );
  // Finishing unrelated work must not supersede an unchanged listener handoff.
  setBoundedMapValue(agentActionEpochCache, hostId, { epochs, seenAt: Date.now() }, AGENT_HOST_CACHE_MAX);
  return actions.map((action) => epochs.get(agentActionEpochKey(action))!.issuedAt);
}

function compactMimicFiltersForLog(filters: string[]) {
  const items = filters.map((item) => String(item || "").trim()).filter(Boolean).sort();
  if (items.length <= 6) return items.join(",");
  return `${items.slice(0, 6).join(",")},+${items.length - 6}`;
}

function shouldLogMimicRuntimePlan(hostId: number, signature: string) {
  const id = Number(hostId);
  if (!Number.isFinite(id) || id <= 0 || !signature) return false;
  const now = Date.now();
  const cached = mimicRuntimeLogCache.get(id);
  if (!cached || cached.signature !== signature || now - cached.loggedAt >= MIMIC_RUNTIME_PLAN_LOG_INTERVAL_MS) {
    setBoundedMapValue(mimicRuntimeLogCache, id, { signature, loggedAt: now }, AGENT_HOST_CACHE_MAX);
    return true;
  }
  return false;
}

function shouldLogAgentRuntimeDrift(hostId: number, ruleId: number) {
  const key = `${hostId}:${ruleId}`;
  const now = Date.now();
  const last = agentRuntimeDriftLogCache.get(key) || 0;
  if (now - last < AGENT_RUNTIME_DRIFT_LOG_INTERVAL_MS) return false;
  setBoundedMapValue(agentRuntimeDriftLogCache, key, now, 5_000);
  if (agentRuntimeDriftLogCache.size > 5000) {
    for (const [cachedKey, loggedAt] of agentRuntimeDriftLogCache) {
      if (now - loggedAt > AGENT_RUNTIME_DRIFT_LOG_INTERVAL_MS * 2) agentRuntimeDriftLogCache.delete(cachedKey);
    }
  }
  return true;
}

function shouldSendDesiredState(hostId: number, actions: any[], activeWorkActions: any[], now: number, configRevision = 0) {
  const id = Number(hostId);
  if (!Number.isFinite(id) || id <= 0) return actions.length > 0;
  const signature = `${Math.max(0, Math.floor(Number(configRevision) || 0))}\n${stableActionSignature(actions)}`;
  const cached = agentDesiredStateSendCache.get(id);
  const hasActiveWork = activeWorkActions.length > 0;
  const changed = !cached || cached.signature !== signature;
  const activeResync = hasActiveWork && !!cached && now - cached.sentAt >= AGENT_DESIRED_STATE_ACTIVE_RESEND_MS;
  const shouldSend = changed || activeResync;
  if (shouldSend) {
    setBoundedMapValue(agentDesiredStateSendCache, id, { signature, sentAt: now }, AGENT_HOST_CACHE_MAX);
  }
  return shouldSend;
}

function shouldSendRuntimeSyncAction(hostId: number, action: any, force: boolean, now: number, resendAfterMs = 0) {
  const id = Number(hostId);
  if (!Number.isFinite(id) || id <= 0) return true;
  const actionType = String(action?.forwardType || "runtime").trim() || "runtime";
  const cacheKey = `${id}:${actionType}`;
  const signature = stableActionSignature([action]);
  const cached = agentRuntimeSyncActionCache.get(cacheKey);
  const changed = !cached || cached.signature !== signature;
  const shouldResend = !!cached && resendAfterMs > 0 && now - cached.sentAt >= resendAfterMs;
  if (force || changed || shouldResend) {
    setBoundedMapValue(agentRuntimeSyncActionCache, cacheKey, { signature, sentAt: now }, AGENT_DYNAMIC_CACHE_MAX);
    return true;
  }
  return false;
}

function shouldSendPluginSyncAction(hostId: number, action: any, now: number, resendAfterMs = AGENT_PLUGIN_SYNC_RESEND_MS) {
  const id = Number(hostId);
  if (!Number.isFinite(id) || id <= 0) return true;
  const cacheKey = `${id}:${String(action?.forwardType || "plugin-sync")}`;
  const signature = stableActionSignature([action]);
  const cached = agentPluginSyncActionCache.get(cacheKey);
  if (!cached || cached.signature !== signature || now - cached.sentAt >= resendAfterMs) {
    setBoundedMapValue(agentPluginSyncActionCache, cacheKey, { signature, sentAt: now }, AGENT_DYNAMIC_CACHE_MAX);
    return true;
  }
  return false;
}

function runtimeSyncReconcileDue(hostId: number, actionType: string, now: number, intervalMs: number) {
  const id = Number(hostId);
  if (!Number.isFinite(id) || id <= 0) return true;
  const cached = agentRuntimeSyncActionCache.get(`${id}:${String(actionType || "runtime").trim() || "runtime"}`);
  return !cached || now - cached.sentAt >= intervalMs;
}

function runtimePortProtocolKey(portValue: unknown, protocol: unknown) {
  const port = Number(portValue || 0);
  if (port <= 0) return "";
  return `${port}:${normalizeForwardRuleProtocol(protocol, "both")}`;
}

function ruleRuntimeIdentityKey(ruleIdValue: unknown, portValue: unknown, protocol: unknown) {
  const ruleId = Number(ruleIdValue || 0);
  const portKey = runtimePortProtocolKey(portValue, protocol);
  if (ruleId <= 0 || !portKey) return "";
  return `${ruleId}:${portKey}`;
}

function ruleRuntimePortIdentityKey(ruleIdValue: unknown, portValue: unknown) {
  const ruleId = Number(ruleIdValue || 0);
  const port = Number(portValue || 0);
  if (ruleId <= 0 || port <= 0) return "";
  return `${ruleId}:${port}`;
}

function actionRuleRuntimePortIdentityKey(action: any) {
  return ruleRuntimePortIdentityKey(action?.ruleId, action?.sourcePort);
}

function actionPortKey(action: any) {
  const port = Number(action?.sourcePort || 0);
  if (port <= 0) return "";
  const statusType = String(action?.statusType || "").trim();
  const ruleId = Number(action?.ruleId || 0);
  const tunnelId = Number(action?.tunnelId || 0);
  if (ruleId > 0 || statusType === "rule") {
    return `rule-port:${runtimePortProtocolKey(port, action?.protocol)}`;
  }
  if (tunnelId > 0 || statusType === "tunnel") {
    return `tunnel:${tunnelId}:${port}`;
  }
  return "";
}

function dropStalePortRemoveActions(actions: any[], protectedRulePorts = new Set<string>()) {
  const applyPorts = new Set<string>();
  for (const action of actions) {
    if (action?.op !== "apply") continue;
    const key = actionPortKey(action);
    if (key) applyPorts.add(key);
    const rulePortKey = actionRuleRuntimePortIdentityKey(action);
    if (rulePortKey) applyPorts.add(rulePortKey);
  }
  return actions.filter((action: any) => {
    if (action?.op !== "remove") return true;
    const key = actionPortKey(action);
    const rulePortKey = actionRuleRuntimePortIdentityKey(action);
    return !((key && (applyPorts.has(key) || protectedRulePorts.has(key))) || (rulePortKey && (applyPorts.has(rulePortKey) || protectedRulePorts.has(rulePortKey))));
  });
}

function actionMayAffectRuntimeFamily(action: any, forwardTypes: Set<string>) {
  if (!action || action.statusType === "runtime") return false;
  const op = String(action.op || "").trim();
  if (op !== "apply" && op !== "remove") return false;
  if (action.fxp) return false;
  const runtimeForwardType = String(action.runtimeBackendForwardType || action.forwardType || "").trim();
  return forwardTypes.has(runtimeForwardType);
}

function cleanEndpointHost(value: unknown) {
  return String(value || "").trim().replace(/^\[([^\]]+)\]$/, "$1");
}

function isIpv6Literal(value: unknown) {
  return isIP(cleanEndpointHost(value)) === 6;
}

function isForwardXTunnelMode(tunnel: any) {
  return String(tunnel?.mode || "").toLowerCase() === "forwardx";
}

function isNginxTunnelMode(tunnel: any) {
  return String(tunnel?.mode || "").toLowerCase() === "nginx_stream";
}

function isGostTunnelMode(tunnel: any) {
  return !!tunnel && GOST_TUNNEL_MODES.has(String(tunnel?.mode || "").toLowerCase());
}

function endpointHostPort(host: unknown, port: unknown) {
  const clean = cleanEndpointHost(host);
  return isIpv6Literal(clean) ? `[${clean}]:${Number(port) || 0}` : `${clean}:${Number(port) || 0}`;
}

function socatDialEndpoint(protocol: "TCP" | "UDP", host: unknown, port: unknown) {
  const clean = cleanEndpointHost(host);
  const dialProtocol = isIpv6Literal(clean) ? `${protocol}6` : protocol;
  return `${dialProtocol}:${endpointHostPort(clean, port)}`;
}

function mimicFilterEndpoint(host: unknown, port: unknown) {
  const clean = cleanEndpointHost(host);
  const p = Number(port) || 0;
  if (!clean || p <= 0 || p > 65535) return "";
  if (clean === "0.0.0.0" || clean === "::" || clean === "[::]") {
    return isIpv6Literal(clean) ? "[::]:" + p : "0.0.0.0:" + p;
  }
  return endpointHostPort(clean, p);
}

function udpOverTcpEnabled(rule: any, tunnel: any) {
  return !!rule
    && !!tunnel
    && isForwardXTunnelMode(tunnel)
    && (runtimeBool((rule as any).udpOverTcp) || runtimeBool((tunnel as any).udpOverTcp))
    && isForwardRuleProtocolUdpEnabled(rule?.protocol);
}

function isHostnameAddress(value: string) {
  const text = String(value || "").trim();
  return !!text && !isIP(text) && /^[a-zA-Z0-9]([a-zA-Z0-9\-_.]*[a-zA-Z0-9])?$/.test(text);
}

function addDnsWatch(watches: Map<string, AgentDnsWatch>, host: string, scope: string, refId?: number) {
  const value = String(host || "").trim();
  if (!isHostnameAddress(value)) return;
  const key = `${scope}:${refId || 0}:${value.toLowerCase()}`;
  watches.set(key, { host: value, scope, ...(refId ? { refId } : {}) });
}

function parseFailoverTargets(raw: unknown) {
  if (!raw || typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((target) => ({ targetIp: String(target?.targetIp || "").trim(), targetPort: Number(target?.targetPort) }))
      .filter((target) => target.targetIp && target.targetPort >= 1 && target.targetPort <= 65535)
      .slice(0, 10);
  } catch {
    return [];
  }
}

async function resolveTargetIp(raw: string): Promise<string> {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return trimmed;
  if (isIP(trimmed)) return trimmed;
  try {
    const ips = await resolve4(trimmed);
    if (ips.length > 0) return ips[0];
  } catch { /* fall through */ }
  try {
    const ips = await resolve6(trimmed);
    if (ips.length > 0) return ips[0];
  } catch { /* fall through */ }
  return trimmed; // 解析失败返回原值
}

async function resolveTargetIpCached(ruleId: number, raw: string, force = false): Promise<string> {
  const trimmed = String(raw || "").trim();
  if (!trimmed || isIP(trimmed)) return trimmed;
  const now = Date.now();
  const cachedIp = resolvedIpCache.get(ruleId);
  const checkedAt = resolvedIpCheckedAt.get(ruleId) || 0;
  if (!force && cachedIp && cachedIp.raw === trimmed && now - checkedAt < AGENT_DNS_RESOLVE_TTL_MS) return cachedIp.ip;
  const inflightKey = trimmed.toLowerCase();
  let work = resolvedIpInflight.get(inflightKey);
  if (!work) {
    work = resolveTargetIp(trimmed).finally(() => {
      if (resolvedIpInflight.get(inflightKey) === work) resolvedIpInflight.delete(inflightKey);
    });
    resolvedIpInflight.set(inflightKey, work);
  }
  const resolved = selectResolvedTargetIp(trimmed, await work, cachedIp);
  setBoundedMapValue(resolvedIpCache, ruleId, { raw: trimmed, ip: resolved }, AGENT_DYNAMIC_CACHE_MAX);
  setBoundedMapValue(resolvedIpCheckedAt, ruleId, Date.now(), AGENT_DYNAMIC_CACHE_MAX);
  return resolved;
}

function ensureRuntimeBinaryCmd() {
  const runtime = shQuote(RUNTIME_BIN);
  return `if [ -e ${runtime} ]; then chmod 0755 ${runtime} 2>/dev/null || true; else for bin in /usr/local/bin/gost $(command -v gost 2>/dev/null || true); do [ -n "$bin" ] || continue; [ -x "$bin" ] || continue; install -m 0755 "$bin" ${runtime} && break; done; fi; [ -x ${runtime} ]`;
}

let lastAgentDatabaseBusyLogAt = 0;
function respondAgentDatabaseBusy(error: unknown, res: Response) {
  if (!isDatabaseBusyError(error)) return false;
  const now = Date.now();
  if (now - lastAgentDatabaseBusyLogAt >= 60_000) {
    lastAgentDatabaseBusyLogAt = now;
    console.warn("[Agent] Database busy; retrying reports after backpressure");
  }
  res.setHeader("Retry-After", "5");
  res.status(503).json({ error: SERVICE_BUSY_MESSAGE, code: "SERVICE_UNAVAILABLE" });
  return true;
}

export function registerAgentHeartbeatRoute(agentRouter: Router) {
agentRouter.post("/api/agent/presence", async (req: Request, res: Response) => {
  try {
    const host = await getAgentPresenceHostFromRequest(req);
    if (!host) {
      res.status(401).json({ error: "Invalid token" });
      return;
    }
    const wasOnline = isHostStatusOnline(host);
    recordAuthenticatedAgentActivity(host.id);
    registerPresenceCapableHost(host.id);
    hostNetworkLive.record(Number(host.id), req.body?.networkSample, normalizeAgentText(req.body?.agentBootId, 128));
    if (shouldPersistAgentPresence({ wasOnline, lastHeartbeat: (host as any).lastHeartbeat })) {
      await db.touchHostHeartbeat(host.id);
    }
    if (!wasOnline && getSeamlessMigrationState()?.phase !== "verifying") {
      // Presence has an eight-second client timeout and must remain a liveness-only
      // request. Runtime recovery is serialized separately and must not make an
      // already accepted presence look like a communication failure to the Agent.
      void resetAgentRuntimeStateForRecovery(host.id, "agent-reconnected-presence")
        .then(() => notifyHostOnlineIfNeeded({ ...host, isOnline: true, lastHeartbeat: new Date() }))
        .catch((error) => {
          console.warn(`[AgentRecovery] Presence recovery failed host=${host.id}: ${error instanceof Error ? error.message : String(error)}`);
        });
    }
    const panelMigration = await getPanelMigrationAgentDirective(Number(host.id));
    res.json(buildPresenceAgentHeartbeatResponse({ panelMigration, metricsWatching: isHostMetricsWatching(host.id) }));
  } catch (error) {
    if (respondAgentDatabaseBusy(error, res)) return;
    console.error("[Agent Presence] Error:", error);
    res.status(500).json({ error: "Internal server error" });
  }
});

agentRouter.post("/api/agent/heartbeat", async (req: Request, res: Response) => {
  let logHostId = 0;
  let logHostName = "";
  let releaseHeartbeatReconciliation: (() => void) | null = null;
  try {
    const token = getResolvedAgentToken(req);
    const host = await getAgentHostFromRequest(req, { recordActivity: false });
    if (!host) {
      const migratedTo = await db.getSetting("migratedToPanelUrl");
      if (migratedTo) {
        res.status(410).json({
          success: false,
          agentUpgrade: { targetVersion: "9999.0.0", panelUrl: migratedTo },
          error: "Panel migrated",
        });
        return;
      }
      res.status(401).json({ error: "Invalid token" });
      return;
    }
    const wasOnline = isHostStatusOnline(host);
    if (getSeamlessMigrationState()?.phase === "verifying") {
      recordAuthenticatedAgentActivity(host.id);
      await db.touchHostHeartbeat(host.id);
      const local = normalizeAgentLocalRuntimeState(req.body?.localState);
      if (local) {
        resolveAgentLocalRuntimeState(host.id, normalizeRuntimeStateSignature(req.body?.localStateSignature), local);
        recordSeamlessRuntimeReport(host.id, local);
      }
      // Do not send an empty authoritative desired state: that would remove
      // live listeners. The coalesced flag explicitly retains Agent state.
      res.json({ success: true, actions: [], selfTests: [], nextInterval: 2,
        reconciliationCoalesced: true, requestLocalState: true, compactReports: true, presenceSupported: true });
      return;
    }
    recordAuthenticatedAgentActivity(host.id);
    observePresenceCapableHostActivity(host.id);
    logHostId = Number((host as any).id || 0);
    logHostName = String((host as any).name || "").trim();
    updateAgentPluginInventory(logHostId, req.body?.pluginVersions, req.body?.pluginSyncSignatures);
    updateAgentToolInventory(logHostId, req.body?.forwardTools, req.body?.forwardToolsCheckedAt);
    const ruleAccessSupported = req.body?.ruleAccessLimitsSupported === true
      && req.body?.ipAccessLimitsSupported === true && req.body?.connectionLimitsSupported === true;
    recordRuleAccessSupport(logHostId, ruleAccessSupported);
    recordAgentConnectionStats(logHostId, req.body?.connectionStats);
    recordIpSwitchAgentCapability(logHostId, req.body?.ipSwitchSupported);

    const compactMetrics = Array.isArray(req.body?.m) ? req.body.m : [];
    // Capture the cheap measurement before a busy reconciler can coalesce the
    // request. Online presence and live network data have separate lifetimes.
    hostNetworkLive.record(Number(host.id), {
      networkIn: req.body?.networkIn ?? compactMetrics[7],
      networkOut: req.body?.networkOut ?? compactMetrics[8],
      uptime: req.body?.uptime ?? compactMetrics[12],
    }, normalizeAgentText(req.body?.agentBootId, 128));
    const busyHeartbeat = req.body?.busy === true || String(req.body?.busy || "").toLowerCase() === "true";
    const forceReconcile = req.body?.forceReconcile === true || String(req.body?.forceReconcile || "").toLowerCase() === "true";
    if (!busyHeartbeat) {
      releaseHeartbeatReconciliation = agentHeartbeatGate.tryAcquire(logHostId, { force: forceReconcile });
      if (!releaseHeartbeatReconciliation) {
        await db.touchHostHeartbeat(logHostId);
        if (!wasOnline) {
          await resetAgentRuntimeStateForRecovery(logHostId, "agent-reconnected-heartbeat-coalesced");
          void notifyHostOnlineIfNeeded({ ...host, isOnline: true, lastHeartbeat: new Date() }).catch((error) => {
            console.warn(`[HostStatus] Online notify failed host=${host.id}: ${error instanceof Error ? error.message : String(error)}`);
          });
        }
        const panelMigration = await getPanelMigrationAgentDirective(logHostId);
        const coalescedRequestLocalState = !!normalizeRuntimeStateSignature(req.body?.localStateSignature);
        logAgentHeartbeatSummary({
          hostId: logHostId,
          hostName: logHostName,
          expectedRules: 0,
          reportedRules: 0,
          reportedServices: 0,
          actions: 0,
          pendingApply: 0,
          pendingRemove: 0,
          recoveryPending: !wasOnline,
          requestLocalState: coalescedRequestLocalState,
          coalesced: true,
          stable: false,
          nextInterval: 5,
        });
        res.json({
          success: true,
          actions: [],
          selfTests: [],
          nextInterval: 5,
          requestLocalState: coalescedRequestLocalState,
          compactReports: true,
          presenceSupported: true,
          reconciliationCoalesced: true,
          panelMigration,
          panelUrl: await resolveAgentAdvertisedPanelUrl(host),
        });
        return;
      }
    }
    const heartbeatMetric = (key: string, index: number) => req.body?.[key] ?? compactMetrics[index];
    const cpuUsage = heartbeatMetric("cpuUsage", 0);
    const loadAverage = parseHostLoadAverage(req.body?.loadAverage);
    const memoryUsage = heartbeatMetric("memoryUsage", 1);
    const memoryUsed = heartbeatMetric("memoryUsed", 2);
    const memoryTotal = heartbeatMetric("memoryTotal", 3);
    const swapUsage = heartbeatMetric("swapUsage", 4);
    const swapUsed = heartbeatMetric("swapUsed", 5);
    const swapTotal = heartbeatMetric("swapTotal", 6);
    const networkIn = heartbeatMetric("networkIn", 7);
    const networkOut = heartbeatMetric("networkOut", 8);
    const diskUsage = heartbeatMetric("diskUsage", 9);
    const diskUsed = heartbeatMetric("diskUsed", 10);
    const diskTotal = heartbeatMetric("diskTotal", 11);
    const uptime = heartbeatMetric("uptime", 12);
    const { cpuInfo, agentVersion } = req.body;
    const nextCpuInfo = normalizeAgentText(cpuInfo, 256);
    const nextAgentVersion = normalizeAgentText(agentVersion, 64);
    const agentVersionChanged = hasAgentVersionChanged((host as any).agentVersion, nextAgentVersion);
    const agentBootId = normalizeAgentText(req.body?.agentBootId, 128);
    const agentBootedAtSeconds = Number(req.body?.agentBootedAt || 0);
    const agentProcessId = Math.max(0, Math.floor(Number(req.body?.agentProcessId || 0)));
    const agentProcessStartedAtSeconds = Number(req.body?.agentProcessStartedAt || 0);
    const agentLastReceivedRevision = Math.max(0, Math.floor(Number(req.body?.agentLastReceivedRevision || 0)));
    const agentLastAppliedRevision = Math.max(0, Math.floor(Number(req.body?.agentLastAppliedRevision || 0)));
    const agentLastReceivedHash = normalizeAgentText(req.body?.agentLastReceivedHash, 64);
    const agentLastAppliedHash = normalizeAgentText(req.body?.agentLastAppliedHash, 64);
    const reportedDefaultNetworkInterface = normalizeNetworkInterface(req.body?.defaultNetworkInterface);
    const previousHost = { ...(host as any) };
    const reportedAddress = mergeAgentReportedAddress(req.body, host);
    const dnsChangedReports = Array.isArray(req.body?.dnsChanged) ? req.body.dnsChanged : [];
    const agentStateSignatures = normalizeAgentStateSignatures(req.body?.stateSignatures);
    const localRuntimeStateSignature = normalizeRuntimeStateSignature(req.body?.localStateSignature);
    const localRuntimeState = resolveAgentLocalRuntimeState(
      Number(host.id),
      localRuntimeStateSignature,
      normalizeAgentLocalRuntimeState(req.body?.localState),
    );
    const mimicEnvironment = normalizeMimicEnvironment(req.body?.mimicEnvironment);
    const fxpEndpointEvents = Array.isArray(req.body?.fxpEndpointEvents) ? req.body.fxpEndpointEvents.slice(0, 256) : [];
    for (const rawEvent of fxpEndpointEvents) {
      const tunnelId = Math.max(0, Math.floor(Number(rawEvent?.tunnelId || 0)));
      const ruleId = Math.max(0, Math.floor(Number(rawEvent?.ruleId || 0)));
      const role = normalizeAgentText(rawEvent?.role, 16) || "unknown";
      const endpoint = normalizeAgentText(rawEvent?.endpoint, 256);
      const status = normalizeAgentText(rawEvent?.status, 16);
      if (!endpoint || (status !== "unhealthy" && status !== "recovered" && status !== "setup")) continue;
      const key = `${host.id}:${role}:${tunnelId}:${ruleId}:${endpoint}`;
      const startedAt = Number(rawEvent?.startedAt || 0);
      const occurredAt = Number(rawEvent?.occurredAt || 0);
      // Successful connection setup samples are useful for diagnosis, but
      // should not turn heartbeat replay into a panel-log flood.
      const statusSignature = status === "setup"
        ? `${status}:${Math.floor(Math.max(0, occurredAt) / (5 * 60_000))}`
        : status;
      if (fxpEndpointStatusCache.get(key) === statusSignature) continue;
      setBoundedMapValue(fxpEndpointStatusCache, key, statusSignature, AGENT_DYNAMIC_CACHE_MAX);
      const durationMs = status === "recovered" && startedAt > 0 && occurredAt >= startedAt ? occurredAt - startedAt : 0;
      const message = normalizeAgentText(rawEvent?.message, 512);
      appendPanelLog(
        status === "unhealthy" ? "warn" : "info",
        `[FXPEndpoint] host=${host.id} role=${role} tunnel=${tunnelId} rule=${ruleId} endpoint=${endpoint} status=${status}${durationMs > 0 ? ` durationMs=${durationMs}` : ""}${message ? ` message=${message}` : ""}`,
      );
    }
    const reportedMimicRuntimeServices = (localRuntimeState.state?.services || [])
      .filter((service) => String(service.name || "").startsWith("mimic@"));
    const mimicRuntimeStatus = reportedMimicRuntimeServices.length === 0
      ? "not-configured"
      : reportedMimicRuntimeServices.some((service) => !service.active)
        ? "unavailable"
        : reportedMimicRuntimeServices.some((service) => service.connectionState === "established")
          ? "established"
          : reportedMimicRuntimeServices.some((service) => service.connectionState === "connecting")
            ? "connecting"
            : reportedMimicRuntimeServices.some((service) => service.connectionState === "waiting")
              ? "waiting"
              : reportedMimicRuntimeServices.some((service) => service.connectionState === "idle")
                ? "idle"
                : "active";
    const mimicRuntimeMessage = reportedMimicRuntimeServices
      .map((service) => `${service.name}:${service.status || (service.active ? "active" : "unavailable")}${service.hooksReady === false ? ":hooks-not-detected" : ""}${service.message ? `:${service.message}` : ""}`)
      .join(" | ") || null;
    const dnsChangedIpByHost = new Map<string, string>();
    const dnsChangedScopes = new Set<string>();
    const dnsChangedTokenByScope = new Map<string, string>();
    for (const report of dnsChangedReports) {
      const name = String(report?.host || "").trim().toLowerCase();
      const scope = String(report?.scope || "").trim();
      const refId = Number(report?.refId || 0);
      const nextIps = (Array.isArray(report?.new) ? report.new : [])
        .map((value: unknown) => String(value || "").trim())
        .filter((value: string) => !!value && isIP(value))
        .sort();
      const nextIp = nextIps[0];
      if (scope !== "nginx-upstream" && name && nextIp) dnsChangedIpByHost.set(name, nextIp);
      if (scope) {
        const key = `${scope}:${Number.isFinite(refId) && refId > 0 ? refId : 0}`;
        dnsChangedScopes.add(key);
        dnsChangedTokenByScope.set(key, `${name}:${nextIps.join(",")}`);
      }
    }
    const addressChanged = [
      ["ip", reportedAddress.ip],
      ["ipv4", reportedAddress.ipv4],
      ["ipv6", reportedAddress.ipv6],
    ].some(([key, value]) => String(value || "") !== String((host as any)[key as string] || ""));
    const upgradedRuntime = supportsRuntimeSync(nextAgentVersion) && !supportsRuntimeSync(previousHost.agentVersion);
    const recoveredFromOffline = wasOnline === false;
    const rebootDetected = heartbeatIndicatesAgentReboot(previousHost, uptime, agentBootId);
    const previousProcessStartedAt = heartbeatTimestampMs(previousHost.agentProcessStartedAt);
    const processIdChanged = agentProcessId > 0
      && Number(previousHost.agentProcessId || 0) > 0
      && agentProcessId !== Number(previousHost.agentProcessId || 0);
    const processStartChanged = previousProcessStartedAt > 0
      && agentProcessStartedAtSeconds > 0
      && agentProcessStartedAtSeconds * 1000 !== previousProcessStartedAt;
    // boot_id identifies the host, not the Agent process. A quick systemd
    // restart can keep the same boot_id and even the same Unix second; the PID
    // change is the primary signal, with start time as the PID-reuse fallback.
    const processRestartDetected = processIdChanged || processStartChanged;
    const confirmingUpgrade=!!nextAgentVersion && (previousHost.agentUpgradeRequested || previousHost.agentUpgradeState==="timeout") && !previousHost.agentUpgradeAfter && heartbeatTimestampMs(previousHost.agentUpgradeRequestedAt)<=Date.now() && isAgentUpgradeTargetSatisfied(nextAgentVersion,previousHost.agentUpgradeTargetVersion,AGENT_VERSION);
    const recoveryTriggered = recoveredFromOffline || rebootDetected || processRestartDetected || agentVersionChanged || confirmingUpgrade;
    const effectiveAgentVersion = nextAgentVersion || String((host as any).agentVersion || "");

    const busyHeartbeatHostStateChanged = !wasOnline
      || recoveryTriggered
      || upgradedRuntime
      || addressChanged
      || reportedAddress.ipv4Addresses !== previousHost.ipv4Addresses
      || reportedAddress.ipv6Addresses !== previousHost.ipv6Addresses
      || agentVersionChanged
      || (!!nextCpuInfo && nextCpuInfo !== String(previousHost.cpuInfo || ""))
      || (Number(memoryTotal || 0) > 0 && Number(memoryTotal) !== Number(previousHost.memoryTotal || 0))
      || (!!agentBootId && agentBootId !== normalizeAgentText(previousHost.agentBootId, 128))
      || (agentProcessId > 0 && agentProcessId !== Number(previousHost.agentProcessId || 0))
      || (agentProcessStartedAtSeconds > 0 && Math.abs(agentProcessStartedAtSeconds * 1000 - previousProcessStartedAt) > 5_000)
      || (agentLastReceivedRevision > 0 && agentLastReceivedRevision !== Number(previousHost.agentLastReceivedRevision || 0))
      || (agentLastAppliedRevision > 0 && agentLastAppliedRevision !== Number(previousHost.agentLastAppliedRevision || 0))
      || (!!agentLastReceivedHash && agentLastReceivedHash !== String(previousHost.agentLastReceivedHash || ""))
      || (!!agentLastAppliedHash && agentLastAppliedHash !== String(previousHost.agentLastAppliedHash || ""))
      || (!!mimicEnvironment && (
        previousHost.mimicAvailable !== mimicEnvironment.available
        || String(previousHost.mimicStatus || "") !== mimicEnvironment.status
        || String(previousHost.mimicVersion || "") !== String(mimicEnvironment.version || "")
        || String(previousHost.mimicMessage || "") !== String(mimicEnvironment.message || "")
      ));
    if (busyHeartbeat && !busyHeartbeatHostStateChanged) {
      if (shouldPersistAgentPresence({ wasOnline, lastHeartbeat: previousHost.lastHeartbeat })) {
        await db.touchHostHeartbeat(host.id);
      }
    } else await db.updateHostHeartbeat(host.id, {
      ...reportedAddress,
      agentVersion: nextAgentVersion || (host as any).agentVersion || null,
      cpuInfo: nextCpuInfo || (host as any).cpuInfo || null,
      memoryTotal: memoryTotal || (host as any).memoryTotal || null,
      ...(agentBootId ? { agentBootId } : {}),
      ...(agentBootedAtSeconds > 0 ? { agentBootedAt: new Date(agentBootedAtSeconds * 1000) } : {}),
      ...(agentProcessId > 0 ? { agentProcessId } : {}),
      ...(agentProcessStartedAtSeconds > 0 ? { agentProcessStartedAt: new Date(agentProcessStartedAtSeconds * 1000) } : {}),
      ...(agentLastReceivedRevision > 0 ? { agentLastReceivedRevision } : {}),
      ...(agentLastAppliedRevision > 0 ? { agentLastAppliedRevision } : {}),
      ...(agentLastReceivedHash ? { agentLastReceivedHash } : {}),
      ...(agentLastAppliedHash ? { agentLastAppliedHash } : {}),
      ...buildReportedRuntimeHeartbeatPatch({
        hasLocalRuntimeState: !!localRuntimeState.state,
        mimicRuntimeStatus,
        mimicRuntimeMessage,
      }),
      ...(recoveryTriggered ? {
        agentRecoveryStartedAt: new Date(),
        agentRecoveryCompletedAt: null,
        agentRecoveryExpected: 0,
        agentRecoveryReady: 0,
      } : {}),
      ...(mimicEnvironment ? {
        mimicAvailable: mimicEnvironment.available,
        mimicVersion: mimicEnvironment.version,
        mimicStatus: mimicEnvironment.status,
        mimicMessage: mimicEnvironment.message,
        mimicCheckedAt: new Date(),
      } : {}),
      ...(addressChanged ? {
        geoCountryCode: null,
        geoCountryName: null,
        geoRegion: null,
        geoEmoji: null,
        geoLatitudeMicro: null,
        geoLongitudeMicro: null,
        geoUpdatedAt: null,
      } : {}),
    } as any);
    Object.assign(host as any, reportedAddress, { lastHeartbeat: new Date() });
    if (agentVersionChanged) {
      invalidateAgentDesiredStateCache(host.id, { preserveLocalRuntimeState: !!localRuntimeState.state });
      appendPanelLog(
        "info",
        `[AgentUpgrade] host=${host.id} version=${String(previousHost.agentVersion || "-")} -> ${nextAgentVersion}; desired state marked for resync`,
      );
    }
    if (mimicEnvironment) {
      Object.assign(host as any, {
        mimicAvailable: mimicEnvironment.available,
        mimicVersion: mimicEnvironment.version,
        mimicStatus: mimicEnvironment.status,
        mimicMessage: mimicEnvironment.message,
        mimicCheckedAt: new Date(),
      });
      if (
        previousHost.mimicAvailable !== mimicEnvironment.available
        || String(previousHost.mimicStatus || "") !== mimicEnvironment.status
        || String(previousHost.mimicVersion || "") !== String(mimicEnvironment.version || "")
      ) {
        appendPanelLog(
          mimicEnvironment.available ? "info" : "warn",
          `[Mimic] environment host=${host.id} name=${String((host as any).name || "-")} available=${mimicEnvironment.available} status=${mimicEnvironment.status} version=${mimicEnvironment.version || "-"}${mimicEnvironment.message ? ` message=${mimicEnvironment.message}` : ""}`,
        );
      }
    }
    if (recoveredFromOffline) {
      void notifyHostOnlineIfNeeded(host).catch((error) => {
        console.warn(`[HostStatus] Online notify failed host=${host.id}: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    if (addressChanged) {
      if (!await observeIpSwitchAddress(host)) await handleHostAddressChanged(host.id, host, previousHost, "agent-address-changed");
    } else if (["ipv4Addresses", "ipv6Addresses"].some(key => (reportedAddress as any)[key] !== (previousHost as any)[key])) {
      scheduleHostDdnsUpdate(host, "agent-address-inventory-changed");
    }
    if (recoveryTriggered) {
      const reason = recoveredFromOffline ? "agent-reconnected" : rebootDetected ? "agent-reboot-detected" : "agent-process-restarted";
      await resetAgentRuntimeStateForRecovery(host.id, reason, {
        preserveReportedRuntime: !!localRuntimeState.state && !localRuntimeState.requestLocalState,
      });
    }
    if (upgradedRuntime && !recoveryTriggered) {
      await resetAgentRuntimeStateForRecovery(host.id, "agent-runtime-upgrade", {
        preserveReportedRuntime: !!localRuntimeState.state && !localRuntimeState.requestLocalState,
      });
    }
    if (dnsChangedReports.length > 0) {
      appendPanelLog("info", `[AgentDNS] host=${host.id} reported DNS change for ${dnsChangedReports.length} watched name(s); rule-specific refresh only`);
    }

    await db.insertHostMetric({
      hostId: host.id,
      cpuUsage: cpuUsage ?? null,
      ...loadAverage,
      memoryUsage: memoryUsage ?? null,
      memoryUsed: memoryUsed ?? null,
      swapUsage: swapUsage ?? null,
      swapUsed: swapUsed ?? null,
      swapTotal: swapTotal ?? null,
      networkIn: networkIn ?? null,
      networkOut: networkOut ?? null,
      diskUsage: diskUsage ?? null,
      diskUsed: diskUsed ?? null,
      diskTotal: diskTotal ?? null,
      uptime: uptime ?? null,
    });

    void observeHostResources(host, { cpu: cpuUsage, memory: memoryUsage, disk: diskUsage }).catch(() => {
      console.warn(`[OperationsMonitor] resource observation failed host=${host.id}`);
    });

    const trafficShutdownCheck = req.body?.trafficShutdownSupported === true && host.trafficShutdownEnabled && !host.trafficShutdownTriggered;
    if (!supportsRuntimeSync(effectiveAgentVersion)) {
      // Keep the upgrade channel open. Never send an authoritative empty configuration.
      const upgrade = await heartbeatUpgrade(host, nextAgentVersion, Date.now());
      res.json({ success: true, reconciliationCoalesced: true, nextInterval: 15,
        minimumAgentVersion: MIN_RUNTIME_AGENT_VERSION, upgradeRequired: true,
        trafficShutdownCheck, ...upgrade });
      return;
    }
    if (busyHeartbeat) {
      if(confirmingUpgrade) await db.clearHostAgentUpgradeRequest(host.id,"confirmed",previousHost.agentUpgradeId);
      const pending=req.body?.pendingActions;
      if((recoveryTriggered || (previousHost.agentRecoveryStartedAt && !previousHost.agentRecoveryCompletedAt)) && Number.isSafeInteger(pending) && pending>=0 && pending<=1000000 && (recoveryTriggered || pending!==previousHost.agentPendingActions)){
        await db.updateHostHeartbeat(host.id,{...await db.recoveryRuleCounts(host.id),agentPendingActions:pending,agentRecoveryProgressAt:new Date()});
      }
      const panelUrl = await resolveAgentAdvertisedPanelUrl(host);
      const metricsWatching = isHostMetricsWatching(host.id);
      logAgentHeartbeatSummary({
        hostId: logHostId,
        hostName: logHostName,
        expectedRules: 0,
        reportedRules: Array.isArray(localRuntimeState.state?.rules) ? localRuntimeState.state.rules.length : 0,
        reportedServices: Array.isArray(localRuntimeState.state?.services) ? localRuntimeState.state.services.length : 0,
        actions: 0,
        pendingApply: 0,
        pendingRemove: 0,
        recoveryPending: recoveryTriggered
          || (!!previousHost.agentRecoveryStartedAt && !previousHost.agentRecoveryCompletedAt),
        requestLocalState: localRuntimeState.requestLocalState,
        stable: false,
        metricsWatching,
        nextInterval: metricsWatching ? 3 : 5,
      });
      res.json({ ...buildBusyAgentHeartbeatResponse({
        panelUrl,
        requestLocalState: localRuntimeState.requestLocalState,
        metricsWatching,
        trafficReportInterval: metricsWatching ? 10 : undefined,
      }), trafficShutdownCheck });
      return;
    }

    recordLinkSpeedCapability(host.id, req.body?.linkSpeedSupported === true);
    const reportedPluginInventoryForFastPath = getAgentPluginInventory(host.id);
    const pluginInventorySignature = agentPluginInventorySignature(reportedPluginInventoryForFastPath);
    const mimicEnvironmentSignature = stableStateSignature(mimicEnvironment || null);
    const panelMigrationForFastPath = await getPanelMigrationAgentDirective(Number(host.id));
    const verifyNginxIssues = receiveNginxIssues(host.id, req.body?.nginxTargetIssues);
    const stablePlan = agentStableHeartbeatPlanCache.match(host.id, {
      forceReconcile,
      hasBlockingWork: !!verifyNginxIssues || (nextFamilyRefresh.get(host.id)??Infinity)<=Date.now() || !!(host as any).agentUpgradeRequested || (confirmingUpgrade) || (!!previousHost.agentRecoveryStartedAt && !previousHost.agentRecoveryCompletedAt)
        || !!panelMigrationForFastPath
        || hasHostTcpingRequest(host.id)
        || hasQueuedLookingGlassAgentTasks(host.id)
        || hasQueuedIperf3AgentTasks(host.id)
        || hasQueuedLinkSpeedTasks(host.id)
        || hasQueuedIpSwitchAgentTasks(host.id)
        || hasQueuedStreamUnlockAgentTasks(host.id)
        || hasQueuedPluginAgentTasks(host.id),
      recoveryTriggered,
      addressChanged,
      hasDnsChanges: dnsChangedReports.length > 0,
      hasLocalStateUpload: !!req.body?.localState || localRuntimeState.requestLocalState,
      hasEndpointEvents: fxpEndpointEvents.length > 0,
      localStateSignature: localRuntimeStateSignature,
      stateSignatures: agentStateSignatures as Record<string, string>,
      agentVersion: effectiveAgentVersion,
      agentBootId,
      agentProcessStartedAt: agentProcessStartedAtSeconds,
      defaultNetworkInterface: reportedDefaultNetworkInterface,
      pluginInventorySignature,
      mimicEnvironmentSignature,
      agentLastReceivedRevision,
      agentLastAppliedRevision,
      agentLastReceivedHash,
      agentLastAppliedHash,
    });
    if (stablePlan) {
      const metricsWatching = isHostMetricsWatching(host.id);
      logAgentHeartbeatSummary({
        hostId: logHostId,
        hostName: logHostName,
        expectedRules: 0,
        reportedRules: Array.isArray(localRuntimeState.state?.rules) ? localRuntimeState.state.rules.length : 0,
        reportedServices: Array.isArray(localRuntimeState.state?.services) ? localRuntimeState.state.services.length : 0,
        actions: 0,
        pendingApply: 0,
        pendingRemove: 0,
        recoveryPending: false,
        requestLocalState: false,
        stable: true,
        metricsWatching,
        nextInterval: metricsWatching ? 3 : stablePlan.idleNextInterval,
      });
      res.json({
        success: true,
        actions: [],
        selfTests: [],
        lookingGlassTests: [],
        iperf3Tasks: [],
        streamUnlockTests: [],
        pluginTasks: [],
        agentUpgrade: null,
        trafficShutdownCheck,
        panelUrl: await resolveAgentAdvertisedPanelUrl(host),
        forceTcping: false,
        nextInterval: metricsWatching ? 3 : stablePlan.idleNextInterval,
        requestLocalState: false,
        compactReports: true,
        presenceSupported: true,
        metricsOnly: metricsWatching,
        ...(metricsWatching ? { trafficReportInterval: 10 } : {}),
      });
      return;
    }

    // 获取该主机的转发规则
    const [rawRules, hostTunnels, { protocols: forwardProtocolSettings, blockedTargets }, configRevision] = await Promise.all([
      db.getForwardRulesForAgent(host.id),
      db.getTunnelsByHost(host.id, { ensureCredentials: true }),
      getForwardRuntimeSettings(),
      latestConfigRevision(),
    ]);
    const matchesBlockedTarget = blockedTargetMatcher(blockedTargets);
    const eligibleRules = gateBlockedTargets(await gateForwardRulesForRuntime(rawRules as any[]), matchesBlockedTarget);
    const rules = gateRuleAccessLimits(eligibleRules, ruleAccessSupported);
    const unsupportedRuleIds = new Set<number>();
    if (!ruleAccessSupported) rules.forEach((rule, index) => {
      if (rule !== eligibleRules[index]) unsupportedRuleIds.add(Number(rule.id));
    });
    if (unsupportedRuleIds.size && shouldLogAgentRuntimeDrift(logHostId, 0)) {
      console.warn(`[Agent] host=${logHostId} 请升级入口 Agent，暂不启用 ${unsupportedRuleIds.size} 条设有连接数或 IP 限制的规则`);
    }
    const actions: any[] = [];
    const dnsWatches = new Map<string, AgentDnsWatch>();
    const responseIssuedAt = Date.now();

    // Prefer the explicit host setting. Current Agents also report the
    // interface selected by the default route so mimic is not silently skipped.
    const configuredHostInterface = normalizeNetworkInterface((host as any).networkInterface);
    const hostInterface = configuredHostInterface || reportedDefaultNetworkInterface;
    const mimicFiltersByInterface = new Map<string, Set<string>>();
    const mimicLifecycleResources = new Map<string, MimicLifecycleResource>();
    const reportedMimicInterfaces = new Set<string>();
    const reportedMimicServicesByInterface = new Map<string, AgentLocalRuntimeServiceState>();
    let mimicRequestedWithoutInterface = false;
    const addMimicFilter = (
      filter: string,
      iface = hostInterface,
      lifecycleResources: MimicLifecycleResource[] = [],
    ) => {
      const networkInterface = normalizeNetworkInterface(iface);
      const text = String(filter || "").trim();
      if (!text) return;
      if (!networkInterface) {
        mimicRequestedWithoutInterface = true;
        return;
      }
      if (!mimicFiltersByInterface.has(networkInterface)) mimicFiltersByInterface.set(networkInterface, new Set());
      mimicFiltersByInterface.get(networkInterface)!.add(text);
      for (const resource of lifecycleResources) {
        const resourceId = Math.floor(Number(resource.resourceId) || 0);
        if (resourceId <= 0) continue;
        mimicLifecycleResources.set(`${resource.resourceType}:${resourceId}`, {
          resourceType: resource.resourceType,
          resourceId,
        });
      }
    };
    const dnsChangedKey = (scope: string, refId: unknown) => `${scope}:${Number(refId) || 0}`;
    const dnsChangedFor = (scope: string, refId: unknown) => dnsChangedScopes.has(dnsChangedKey(scope, refId));
    const dnsRuntimeGeneration = (scope: string, refId: unknown) => {
      return dnsRuntimeGenerations.generation(scope, refId, dnsChangedTokenByScope.get(dnsChangedKey(scope, refId)));
    };
    const buildMimicRuntimeSyncCmds = (lifecycleToken: string, dnsRefreshToken = "", approvedRemovals = new Map<string, string>()) => {
      if (mimicRequestedWithoutInterface && !hostInterface) {
        return {
          commands: [`echo "[mimic] no usable network interface; configure the host network interface or upgrade the Agent so it can report the default interface"; exit 1`],
          removalCommands: [] as string[],
          rollbackCommands: [] as string[],
        };
      }
      const cmds: string[] = [];
      const removalCommands: string[] = [];
      const rollbackCommands: string[] = [];
      const activeIfaces = Array.from(mimicFiltersByInterface.keys()).sort();
      const knownIfaces = new Set([
        ...activeIfaces,
        ...approvedRemovals.keys(),
      ]);
      for (const networkInterface of Array.from(knownIfaces).sort()) {
        const desiredFilters = Array.from(mimicFiltersByInterface.get(networkInterface) || []).sort();
        const filters = desiredFilters;
        const configPath = `${MIMIC_CONFIG_DIR}/${networkInterface}.conf`;
        const backupPath = `${configPath}.forwardx-backup`;
        const backupActivePath = `${configPath}.forwardx-backup-active`;
        const backupEnabledPath = `${configPath}.forwardx-backup-enabled`;
        const dnsRefreshPath = `${configPath}.forwardx-dns-refresh`;
        const xdpModePath = `${configPath}.forwardx-xdp-mode`;
        const lifecyclePath = `${configPath}.forwardx-lifecycle`;
        const configTempPath = `${configPath}.forwardx-new`;
        const serviceName = `mimic@${networkInterface}`;
        const bpfDropInPath = `/etc/systemd/system/${serviceName}.service.d/forwardx-bpf.conf`;
        const bpfDropInDir = `/etc/systemd/system/${serviceName}.service.d`;
        const serviceNameQuoted = shQuote(serviceName);
        const serviceActiveCheck = `if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then systemctl is-active --quiet ${serviceNameQuoted}.service; elif command -v rc-service >/dev/null 2>&1; then rc-service ${serviceNameQuoted} status >/dev/null 2>&1; elif [ -x /etc/init.d/${serviceName} ]; then /etc/init.d/${serviceName} status >/dev/null 2>&1; else false; fi`;
        const serviceEnabledCheck = `if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then systemctl is-enabled --quiet ${serviceNameQuoted}.service; elif command -v rc-update >/dev/null 2>&1; then rc-update show default 2>/dev/null | grep -q -F ${shQuote(serviceName)}; else false; fi`;
        const enableRestoredService = `if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then systemctl enable --no-reload ${serviceNameQuoted}.service; elif command -v rc-update >/dev/null 2>&1; then rc-update add ${serviceNameQuoted} default; else echo "[mimic] cannot restore enabled state for ${serviceName} on unsupported init system"; exit 1; fi`;
        const restartRestoredService = `if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then systemctl restart ${serviceNameQuoted}.service; elif command -v rc-service >/dev/null 2>&1; then rc-service ${serviceNameQuoted} restart; elif [ -x /etc/init.d/${serviceName} ]; then /etc/init.d/${serviceName} restart; else echo "[mimic] cannot restore service ${serviceName} on unsupported init system"; exit 1; fi`;
        if (filters.length === 0) {
          removalCommands.push(
            `if [ -f ${shQuote(configPath)} ] && grep -q '^# Managed by ForwardX$' ${shQuote(configPath)} 2>/dev/null; then ${stopManagedServiceCmd(serviceName, bpfDropInPath)} || exit 1; if [ -f ${shQuote(backupPath)} ]; then mv -f ${shQuote(backupPath)} ${shQuote(configPath)}; if [ -f ${shQuote(backupEnabledPath)} ]; then if ! { ${enableRestoredService}; }; then exit 1; fi; fi; if [ -f ${shQuote(backupActivePath)} ]; then if ! { ${restartRestoredService}; }; then exit 1; fi; fi; else rm -f ${shQuote(configPath)}; fi; rm -f ${shQuote(backupActivePath)} ${shQuote(backupEnabledPath)} ${shQuote(dnsRefreshPath)} ${shQuote(xdpModePath)} ${shQuote(lifecyclePath)} ${shQuote(configTempPath)} ${shQuote(`${configPath}.forwardx-last-good`)} ${shQuote(configPath)}.sha256 2>/dev/null || true; rmdir ${shQuote(bpfDropInDir)} 2>/dev/null || true; fi; rm -f ${shQuote(xdpModePath)} ${shQuote(lifecyclePath)} 2>/dev/null || true`,
          );
          continue;
        }
        const config = buildForwardXMimicConfig(filters);
        const encodedConfig = Buffer.from(config, "utf8").toString("base64");
        cmds.push([
          "set -e",
          `if ! command -v mimic >/dev/null 2>&1; then echo "[mimic] mimic is not installed; install mimic and mimic-dkms to use UDP camouflage"; exit 1; fi`,
          `if ! ip link show dev ${shQuote(networkInterface)} >/dev/null 2>&1; then echo "[mimic] network interface ${shQuote(networkInterface)} does not exist"; exit 1; fi`,
          `mkdir -p ${shQuote(MIMIC_CONFIG_DIR)}`,
          `if [ -f ${shQuote(configPath)} ] && ! grep -q '^# Managed by ForwardX$' ${shQuote(configPath)} 2>/dev/null && [ ! -f ${shQuote(backupPath)} ]; then if { ${serviceActiveCheck}; }; then : > ${shQuote(backupActivePath)}; else rm -f ${shQuote(backupActivePath)}; fi; if { ${serviceEnabledCheck}; }; then : > ${shQuote(backupEnabledPath)}; else rm -f ${shQuote(backupEnabledPath)}; fi; rm -f ${shQuote(`${configPath}.forwardx-last-good`)}; cp -p ${shQuote(configPath)} ${shQuote(backupPath)}; fi`,
          `printf '%s' '${encodedConfig}' | base64 -d > ${shQuote(configTempPath)}`,
          `printf '\\n' >> ${shQuote(configTempPath)}; mimic_filter_count=$(grep -c '^filter = ' ${shQuote(configTempPath)} 2>/dev/null || true); if [ "$mimic_filter_count" -le 0 ] || [ "$mimic_filter_count" -gt 32 ]; then rm -f ${shQuote(configTempPath)}; echo "[mimic] invalid filter count: $mimic_filter_count (supported 1-32)"; exit 1; fi; if [ -f ${shQuote(configPath)} ] && grep -q '^# Managed by ForwardX$' ${shQuote(configPath)} 2>/dev/null; then cp -p ${shQuote(configPath)} ${shQuote(`${configPath}.forwardx-last-good`)}; fi; mv -f ${shQuote(configTempPath)} ${shQuote(configPath)}; chmod 644 ${shQuote(configPath)}`,
          `echo "[mimic] sync ${shQuote(networkInterface)} filters=$mimic_filter_count"`,
          `if ! modprobe mimic 2>/dev/null; then echo "[mimic] kernel module could not be loaded"; exit 1; fi`,
          `mimic_force_restart=0; if [ "$(cat ${shQuote(lifecyclePath)} 2>/dev/null || true)" != ${shQuote(lifecycleToken)} ]; then mimic_force_restart=1; fi`,
          dnsRefreshToken
            ? `mimic_old_hash=$(cat ${shQuote(configPath)}.sha256 2>/dev/null || true); if command -v sha256sum >/dev/null 2>&1; then mimic_new_hash=$(sha256sum ${shQuote(configPath)} 2>/dev/null | awk '{print "sha256:"$1}'); elif command -v cksum >/dev/null 2>&1; then mimic_new_hash=$(cksum ${shQuote(configPath)} 2>/dev/null | awk '{print "cksum:"$1":"$2}'); else mimic_new_hash="mtime:$(wc -c < ${shQuote(configPath)} 2>/dev/null):$(date -r ${shQuote(configPath)} +%s 2>/dev/null)"; fi; mimic_dns_restart=0; if { ${serviceActiveCheck}; } && [ "$mimic_new_hash" = "$mimic_old_hash" ] && [ "$(cat ${shQuote(dnsRefreshPath)} 2>/dev/null || true)" != ${shQuote(dnsRefreshToken)} ]; then mimic_dns_restart=1; fi`
            : "mimic_dns_restart=0",
          restartMimicServiceIfConfigChangedCmd(serviceName, configPath, networkInterface),
          dnsRefreshToken
            ? `if [ "$mimic_dns_restart" = "1" ] && [ "$mimic_needs_start" != "1" ]; then echo ${shQuote(`[mimic] DNS refresh ${dnsRefreshToken}`)}; ${startManagedServiceCmd(serviceName)}; fi; printf '%s' ${shQuote(dnsRefreshToken)} > ${shQuote(dnsRefreshPath)}`
            : "",
          `if ! mimic show ${shQuote(networkInterface)} >/dev/null 2>&1; then echo "[mimic] runtime hooks are unavailable on ${shQuote(networkInterface)}"; systemctl status ${shQuote(serviceName)}.service --no-pager -l 2>/dev/null || true; journalctl -u ${shQuote(serviceName)}.service -n 80 --no-pager 2>/dev/null || true; exit 1; fi`,
          `mimic_lifecycle_tmp=${shQuote(`${lifecyclePath}.tmp`)}.$$; printf '%s' ${shQuote(lifecycleToken)} > "$mimic_lifecycle_tmp"; chmod 644 "$mimic_lifecycle_tmp"; mv -f "$mimic_lifecycle_tmp" ${shQuote(lifecyclePath)}`,
        ].filter(Boolean).join("\n"));
        rollbackCommands.push(`if [ -f ${shQuote(`${configPath}.forwardx-last-good`)} ]; then cp -p ${shQuote(`${configPath}.forwardx-last-good`)} ${shQuote(configPath)}; ${startManagedServiceCmd(serviceName)}; elif [ -f ${shQuote(backupPath)} ]; then ${stopManagedServiceCmd(serviceName, bpfDropInPath)} || exit 1; cp -p ${shQuote(backupPath)} ${shQuote(configPath)}; if [ -f ${shQuote(backupEnabledPath)} ]; then if ! { ${enableRestoredService}; }; then exit 1; fi; fi; if [ -f ${shQuote(backupActivePath)} ]; then if ! { ${restartRestoredService}; }; then exit 1; fi; fi; rm -f ${shQuote(backupPath)} ${shQuote(backupActivePath)} ${shQuote(backupEnabledPath)} ${shQuote(dnsRefreshPath)} ${shQuote(xdpModePath)} ${shQuote(configTempPath)} ${shQuote(configPath)}.sha256 2>/dev/null || true; else ${stopManagedServiceCmd(serviceName, bpfDropInPath)} || exit 1; rm -f ${shQuote(configPath)} ${shQuote(xdpModePath)} 2>/dev/null || true; fi`);
      }
      return { commands: cmds, removalCommands, rollbackCommands };
    };

    /** 包装一条只追加一次的 iptables 规则：先 -C 检查是否存在，不存在才 -A */
    /**
     * 为转发规则创建一对 mangle 计数链以跨转发方式采集准确流量。
     * - FWX_IN_<port>：匹配 dport=<port> 的入站包（客户端→Agent）
     * - FWX_OUT_<port>：匹配 sport=<port> 的出站包（Agent→客户端响应）
     * 不设 RETURN，所以只作计数不影响路由。三种转发方式都会经过 mangle 表，覆盖 100% 路径。
     */
    const gostServiceName = RUNTIME_SERVICE_NAME;
    const agentHostRules = rules as any[];
    const tunnelById = new Map((hostTunnels as any[]).map((t: any) => [t.id, t]));
    // Leave unrestricted Nginx names to the node that actually connects.
    // Chain members still need the panel's hop resolution for change detection.
    const nginxResolvesTarget = (rule: any) => !rule.targetFamily && (
      (rule.forwardType === "nginx" && !rule.forwardGroupId)
      || (rule.forwardType === "gost" && isNginxTunnelMode(tunnelById.get(rule.tunnelId)))
    );
    // DNS 预解析：将域名转换为 IP，缓存中比较检测变更
    const dnsChangedRuleIds = new Set<number>();
    const dnsPreviousIpByRuleId = new Map<number, string>();
    nextFamilyRefresh.delete(host.id);
    const familyErrors=new Set<number>();
    const resolvedHostRuleTargets = await mapWithConcurrency(agentHostRules as any[], 32, async (rule: any) => {
      if (!rule.targetIp || runtimeBool(rule.pendingDelete)) return null;
      if (rule.forwardType === "nginx" && !rule.targetFamily) {
        if (isValidTargetHost(rule.targetIp) && runtimeBool(rule.isEnabled) && !runtimeBool(rule.pendingDelete)) {
          addDnsWatch(dnsWatches, rule.targetIp, "nginx-upstream");
        }
      } else if (!nginxResolvesTarget(rule)) {
        addDnsWatch(dnsWatches, rule.targetIp, "forward-rule-target", Number(rule.id));
      }
      const rawTargetIp = String(rule.targetIp || "").trim();
      const previous = resolvedIpCache.get(Number(rule.id));
      if ((rule.listenFamily || rule.targetFamily) && runtimeBool(rule.isEnabled) && !runtimeBool(rule.pendingDelete)) {
        try {
          checkFamilyBackend(rule,rule.forwardType,[{agentVersion:effectiveAgentVersion}]);
          if(rule.targetFamily) {
            if(runtimeBool(rule.failoverEnabled)) throw new Error("主备目标暂不支持限制回源地址族");
            const id=Number(rule.id);
            const time=Date.now();
            const expiry=(resolvedIpCheckedAt.get(id)||0)+60000;
            const cached=previous?.family===rule.targetFamily && previous?.raw===rawTargetIp && time<expiry && !dnsChangedFor("forward-rule-target",id);
            const key=rule.targetFamily+":"+rawTargetIp.toLowerCase();
            let resolved=cached ? previous!.ip : "";
            if(!resolved){
              let request=resolvedIpInflight.get(key);
              if(!request){
                request=familyTarget(rawTargetIp,rule.targetFamily).finally(()=>resolvedIpInflight.delete(key));
                resolvedIpInflight.set(key,request);
              }
              resolved=await request;
              setBoundedMapValue(resolvedIpCheckedAt,id,time,AGENT_DYNAMIC_CACHE_MAX);
            }
            if (!isIP(rawTargetIp)) setBoundedMapValue(nextFamilyRefresh,host.id,Math.min(nextFamilyRefresh.get(host.id)??Infinity,cached?expiry:time+60000),AGENT_DYNAMIC_CACHE_MAX);
            return {rule,rawTargetIp,previous,forcedResolved:undefined,resolved};
          }
        } catch(error){
          familyErrors.add(Number(rule.id));
          rule.isEnabled=false;
          const message=String((error as Error).message);
          if(!String(rule.runtimeDiagnostic||"").includes(message) || runtimeBool(rule.isRunning)){
            await db.updateRuleRunningStatus(rule.id,false,JSON.stringify({message,reportedAt:Date.now()}));
            appendPanelLog("warn","[AddressFamily] host="+host.id+" rule="+rule.id+" "+message);
          }
          setBoundedMapValue(nextFamilyRefresh,host.id,Math.min(nextFamilyRefresh.get(host.id)??Infinity,Date.now()+30000),AGENT_DYNAMIC_CACHE_MAX);
          return null;
        }
      }
      if (nginxResolvesTarget(rule)) return null;
      const forcedResolved = dnsChangedIpByHost.get(rawTargetIp.toLowerCase());
      const resolved = forcedResolved || await resolveTargetIpCached(Number(rule.id), rawTargetIp,!!previous?.family);
      return { rule, rawTargetIp, previous, forcedResolved, resolved };
    });
    for (const target of resolvedHostRuleTargets) {
      if (!target) continue;
      const { rule, rawTargetIp, previous, forcedResolved, resolved } = target;
      if (forcedResolved) setBoundedMapValue(resolvedIpCheckedAt, Number(rule.id), Date.now(), AGENT_DYNAMIC_CACHE_MAX);
      if ((rule.targetFamily || dnsChangedFor("forward-rule-target", Number(rule.id))) && previous && previous.raw === rawTargetIp && previous.ip !== resolved) {
        // IP 变更：标记为需要重新下发
        dnsChangedRuleIds.add(rule.id);
        dnsPreviousIpByRuleId.set(rule.id, previous.ip);
      }
      setBoundedMapValue(resolvedIpCache, rule.id, { raw: rawTargetIp, ip: resolved, family:rule.targetFamily }, AGENT_DYNAMIC_CACHE_MAX);
      // 保存原始值（域名），将 rule.targetIp 替换为解析后的 IP
      (rule as any)._originalTargetIp = rule.targetIp;
      rule.targetIp = resolved;
    }

    // DNS 变更的规则：生成清理旧 IP 规则的动作
    const buildForwardTargetCleanup = (rule: any, targetIp: string, targetPort: number): string[] => {
      const port = rule.sourcePort;
      const cleanupRule = { ...rule, targetIp, targetPort };
      const cmds: string[] = [];
      if (rule.forwardType === "iptables") {
        cmds.push(...buildIptablesForwardCleanupCmds(cleanupRule));
      } else if (rule.forwardType === "nftables") {
        cmds.push(...buildNftCleanupCmds(cleanupRule));
      } else {
        cmds.push(...buildManagedPortCleanupCmds(Number(port), rule.protocol));
      }
      if (rule.forwardType === "iptables") cmds.push(...buildCountingCleanupCmds(port));
      return cmds;
    };
    const buildDnsChangeCleanup = (rule: any, oldIp: string): string[] => (
      buildForwardTargetCleanup(rule, oldIp, Number(rule.targetPort) || 0)
    );
    const failoverProxyHandlesTargetDns = (rule: any) => (
      runtimeBool(rule?.failoverEnabled)
      && rule.forwardType === "gost"
      && normalizeForwardRuleProtocol(rule.protocol) === "tcp"
      && parseFailoverTargets(rule.failoverTargets).length > 0
    );
    const chainMemberAddress = (member: any, hostLike: any) => {
      const configured = String(member?.connectHost || "").trim();
      if (configured) {
        addDnsWatch(dnsWatches, configured, "forward-chain-member", Number(member?.id || 0));
        return configured;
      }
      const value = hostIngressAddress(hostLike);
      addDnsWatch(dnsWatches, value, "host-entry", Number(hostLike?.id || member?.hostId || 0));
      return value;
    };
    const forwardChainHostById = new Map<number, any>();
    const forwardChainGroupById = new Map<number, any>();
    const forwardChainChildrenByTemplateId = new Map<number, Promise<any[]>>();
    const getForwardChainHost = async (hostId: number) => {
      const id = Number(hostId);
      if (!Number.isFinite(id) || id <= 0) return null;
      if (forwardChainHostById.has(id)) return forwardChainHostById.get(id);
      const pending = db.getHostById(id);
      forwardChainHostById.set(id, pending);
      return pending;
    };
    const getForwardChainGroup = async (groupId: number) => {
      const id = Number(groupId);
      if (!Number.isFinite(id) || id <= 0) return null;
      if (forwardChainGroupById.has(id)) return forwardChainGroupById.get(id);
      const pending = db.getForwardGroupById(id);
      forwardChainGroupById.set(id, pending);
      return pending;
    };
    const getForwardChainChildren = async (templateRuleId: number) => {
      const id = Number(templateRuleId);
      if (!Number.isFinite(id) || id <= 0) return [] as any[];
      let pending = forwardChainChildrenByTemplateId.get(id);
      if (!pending) {
        pending = db.getForwardGroupChildRulesForTemplate(id).then((rows: any) => rows as any[]);
        forwardChainChildrenByTemplateId.set(id, pending);
      }
      return pending;
    };
    const chainPools = new Map<number, ChainExitPool>();
    const exitListeners = new Map<number, ReturnType<typeof db.chainExitListenersByTemplate>>();
    const blockedChainRules = new Set<number>();
    const blockChainChild = (rule: any) => {
      blockedChainRules.add(Number(rule.id));
      rule.isEnabled = false;
      rule.resourceAccessDenied = true;
      return null;
    };
    const resolveForwardChainTarget = async (rule: any) => {
      const groupId = Number(rule?.forwardGroupId || 0);
      const memberId = Number(rule?.forwardGroupMemberId || 0);
      if (!groupId || !memberId) return null;
      const group = await getForwardChainGroup(groupId);
      if (String((group as any)?.groupMode || "") !== "chain") return null;
      const members = [...(((group as any).members || []) as any[])]
        .filter((member: any) => runtimeBool(member?.isEnabled))
        .sort((a: any, b: any) => Number(a.priority) - Number(b.priority));
      const role = chainExitRole(group, members, rule);
      if (role === "blocked") return blockChainChild(rule);
      if (role === "exit") return null;
      if (role === "dispatch") {
        if (req.body?.chainExitPoolSupported !== true) return blockChainChild(rule);
        if (Number(rule.hostId) !== Number(members[0]?.hostId) && members[0]?.isChainExit) {
          const entry = await getForwardChainGroup(group.entryGroupId);
          if (entry?.groupMode !== "entry" || !runtimeBool(entry.isEnabled) ||
              !entry.members.some((m: any) => runtimeBool(m.isEnabled) && Number(m.hostId) === Number(rule.hostId))) return blockChainChild(rule);
        }
        let snapshot = exitListeners.get(groupId);
        if (!snapshot) {
          snapshot = db.chainExitListenersByTemplate(groupId, members.filter(m => runtimeBool(m.isChainExit)).map(m => Number(m.id)));
          exitListeners.set(groupId, snapshot);
        }
        const pool = await chainExitPool(group, await getForwardChainGroup(group.exitGroupId),
          (await snapshot).get(Number(rule.forwardGroupRuleId)) || [], async (exit) => {
            const next = await getForwardChainHost(Number(exit.hostId));
            if (!next || !runtimeBool(next.isOnline)) return "";
            const address = chainMemberAddress(exit, next);
            // Independent cache keys for each endpoint, separate from positive rule ids.
            return dnsChangedIpByHost.get(address.toLowerCase()) || resolveTargetIpCached(-Number(exit.id), address);
          });
        chainPools.set(Number(rule.id), pool);
        return null;
      }
      const memberIdx = members.findIndex((member: any) => Number(member.id) === memberId);
      if (memberIdx < 0) return null;
      const currentMember = members[memberIdx] as any;
      if (memberIdx === 0 && Number(rule.hostId || 0) !== Number(currentMember.hostId || 0)) {
        const entryGroupId = Number((group as any)?.entryGroupId || 0);
        if (!entryGroupId) return null;
        const entryGroup = await getForwardChainGroup(entryGroupId);
        const isEntryGroupHost = !!entryGroup
          && runtimeBool((entryGroup as any).isEnabled)
          && String((entryGroup as any).groupMode || "") === "entry"
          && (((entryGroup as any).members || []) as any[]).some((member: any) => (
            member
            && runtimeBool(member.isEnabled, true)
            && member.memberType === "host"
            && Number(member.hostId || 0) === Number(rule.hostId || 0)
          ));
        if (!isEntryGroupHost) return null;
        const firstHost = await getForwardChainHost(Number(currentMember.hostId));
        const targetIp = chainMemberAddress(currentMember, firstHost);
        const childRules = await getForwardChainChildren(Number(rule.forwardGroupRuleId || 0));
        const targetPort = selectForwardChainListenerPort(
          childRules,
          currentMember.id,
          currentMember.hostId,
          rule.targetPort,
        );
        if (!targetIp || targetPort <= 0) return null;
        const forcedResolved = dnsChangedIpByHost.get(String(targetIp).toLowerCase());
        const resolvedTargetIp = forcedResolved || await resolveTargetIpCached(Number(rule.id), targetIp);
        if (forcedResolved) setBoundedMapValue(resolvedIpCheckedAt, Number(rule.id), Date.now(), AGENT_DYNAMIC_CACHE_MAX);
        setBoundedMapValue(resolvedIpCache, Number(rule.id), { raw: targetIp, ip: resolvedTargetIp }, AGENT_DYNAMIC_CACHE_MAX);
        return { targetIp: resolvedTargetIp, targetPort, originalTargetIp: targetIp };
      }
      if (memberIdx >= members.length - 1) return null;
      if (Number(rule.hostId || 0) !== Number(currentMember.hostId || 0)) return null;
      const nextMember = members[memberIdx + 1] as any;
      if (nextMember.memberType !== "host") return null;
      const nextHost = await getForwardChainHost(Number(nextMember.hostId));
      const targetIp = chainMemberAddress(nextMember, nextHost);
      const childRules = await getForwardChainChildren(Number(rule.forwardGroupRuleId || 0));
      const targetPort = selectForwardChainListenerPort(
        childRules,
        nextMember.id,
        nextMember.hostId,
        rule.targetPort,
      );
      if (!targetIp || targetPort <= 0) return null;
      const forcedResolved = dnsChangedIpByHost.get(String(targetIp).toLowerCase());
      const resolvedTargetIp = forcedResolved || await resolveTargetIpCached(Number(rule.id), targetIp);
      if (forcedResolved) setBoundedMapValue(resolvedIpCheckedAt, Number(rule.id), Date.now(), AGENT_DYNAMIC_CACHE_MAX);
      setBoundedMapValue(resolvedIpCache, Number(rule.id), { raw: targetIp, ip: resolvedTargetIp }, AGENT_DYNAMIC_CACHE_MAX);
      return { targetIp: resolvedTargetIp, targetPort, originalTargetIp: targetIp };
    };

    // 对 DNS 变更且正在运行的规则，先生成清理动作，再通过 isRunning=false 触发重新下发
    for (const rule of agentHostRules as any[]) {
      if (!dnsChangedRuleIds.has(rule.id)) continue;
      if (!runtimeBool(rule.isEnabled) || !runtimeBool(rule.isRunning)) continue;
      if (failoverProxyHandlesTargetDns(rule)) {
        console.log(`[DNS] rule=${rule.id} target changed; failover proxy will resolve ${rule._originalTargetIp || rule.targetIp} without service reload`);
        continue;
      }
      const oldIp = dnsPreviousIpByRuleId.get(rule.id) || rule._originalTargetIp || rule.targetIp;
      const ruleResolvedIp = rule.targetIp; // 已经是新解析的 IP
      const cleanupCmds = buildDnsChangeCleanup(rule, oldIp);
      if (cleanupCmds.length > 0) {
        actions.push({
          ruleId: rule.id,
          op: "remove",
          forwardType: rule.forwardType,
          sourcePort: rule.sourcePort,
          targetIp: ruleResolvedIp,
          targetPort: rule.targetPort,
          protocol: rule.protocol,
          networkInterface: hostInterface,
          commands: cleanupCmds,
        } as any);
      }
      // 重置 isRunning 让主循环生成 apply 动作
      rule.isRunning = false;
      console.log(`[DNS] rule=${rule.id} target changed: ${oldIp} → ${ruleResolvedIp}, re-applying`);
    }

    const chainTargetsByRuleId = new Map<number, { targetIp: string; targetPort: number; originalTargetIp?: string }>();
    await mapWithConcurrency(agentHostRules as any[], 16, async (rule: any) => {
      if (runtimeBool(rule.pendingDelete)) return;
      const chainTarget = await resolveForwardChainTarget(rule);
      if (!chainTarget) return;
      const oldTargetIp = String(rule.targetIp || "").trim();
      const oldTargetPort = Number(rule.targetPort) || 0;
      chainTargetsByRuleId.set(Number(rule.id), chainTarget);
      if (oldTargetIp === chainTarget.targetIp && oldTargetPort === chainTarget.targetPort) return;
      if (runtimeBool(rule.isEnabled) && runtimeBool(rule.isRunning)) {
        actions.push({
          ruleId: rule.id,
          op: "remove",
          forwardType: rule.forwardType,
          sourcePort: rule.sourcePort,
          targetIp: oldTargetIp,
          targetPort: oldTargetPort,
          protocol: rule.protocol,
          networkInterface: hostInterface,
          commands: buildForwardTargetCleanup(rule, oldTargetIp, oldTargetPort),
        } as any);
        rule.isRunning = false;
      }
      rule.targetIp = chainTarget.targetIp;
      rule.targetPort = chainTarget.targetPort;
      (rule as any)._originalTargetIp = chainTarget.originalTargetIp || chainTarget.targetIp;
      await db.updateForwardRule(Number(rule.id), {
        targetIp: chainTarget.originalTargetIp || chainTarget.targetIp,
        targetPort: chainTarget.targetPort,
        isRunning: false,
      } as any);
      appendPanelLog("info", `[ForwardChain] rule=${rule.id} target=${chainTarget.targetIp}:${chainTarget.targetPort}${chainTarget.originalTargetIp && chainTarget.originalTargetIp !== chainTarget.targetIp ? ` resolvedFrom=${chainTarget.originalTargetIp}` : ""} source=chain-config`);
    });
    for (const rule of rules as any[]) {
      const chainTarget = chainTargetsByRuleId.get(Number(rule.id));
      if (!chainTarget) continue;
      rule.targetIp = chainTarget.targetIp;
      rule.targetPort = chainTarget.targetPort;
      (rule as any)._originalTargetIp = chainTarget.originalTargetIp || chainTarget.targetIp;
      if ((agentHostRules as any[]).some((item: any) => Number(item.id) === Number(rule.id) && !runtimeBool(item.isRunning))) {
        rule.isRunning = false;
      }
    }

    const rawAgentAllRules = await db.getForwardRulesForAgentScope(
      Number(host.id),
      (hostTunnels as any[]).map((tunnel: any) => Number(tunnel.id)),
    );
    const scopedRules = gateBlockedTargets(await gateForwardRulesForRuntime(rawAgentAllRules as any[]), matchesBlockedTarget);
    // Exit and relay hosts need no rule-level support. Keep local entry decisions
    // consistent in both views, including tunnels with multiple entry hosts.
    const agentAllRules = gateRuleAccessLimits(scopedRules, ruleAccessSupported, unsupportedRuleIds);
    for (const rule of agentAllRules) if (blockedChainRules.has(Number(rule.id))) blockChainChild(rule);
    const forwardGroupHealthConfigs = await db.getForwardGroupHealthConfigs(([...agentAllRules, ...agentHostRules] as any[])
      .map((rule: any) => Number(rule?.forwardGroupId || 0)));
    const forwardGroupRuntimeConfigById = new Map((forwardGroupHealthConfigs as any[])
      .map((group: any) => [Number(group.id), group]));
    const forwardGroupHealthConfigById = new Map((forwardGroupHealthConfigs as any[])
      .filter((group: any) => runtimeBool(group?.isEnabled) && String(group.groupMode || "failover") === "failover")
      .map((group: any) => [Number(group.id), group]));
    const forwardGroupHealthByRuleId = new Map<number, any>();
    for (const rule of agentAllRules as any[]) {
      const groupId = Number(rule?.forwardGroupId || 0);
      const memberId = Number(rule?.forwardGroupMemberId || 0);
      const group = forwardGroupHealthConfigById.get(groupId) as any;
      if (!group || memberId <= 0 || rule?.isForwardGroupTemplate) continue;
      forwardGroupHealthByRuleId.set(Number(rule.id), {
        groupId,
        memberId,
        failoverSeconds: Math.max(10, Number(group.failoverSeconds || 60)),
        recoverSeconds: Math.max(10, Number(group.recoverSeconds || 120)),
      });
    }
    const hostRulesById=new Map(agentHostRules.map(rule=>[Number(rule.id),rule]));
    const hydrateRuntimeTarget = async (rule: any) => {
      const scoped=hostRulesById.get(Number(rule?.id));
      if(scoped && (scoped.targetFamily || scoped.listenFamily)){
        rule.isEnabled=scoped.isEnabled;rule.targetIp=scoped.targetIp;rule._originalTargetIp=scoped._originalTargetIp;return;
      }
      if (!rule || !rule.targetIp || nginxResolvesTarget(rule)) return;
      if (!(rule as any)._originalTargetIp) {
        (rule as any)._originalTargetIp = rule.targetIp;
      }
      const rawTargetIp = String((rule as any)._originalTargetIp || rule.targetIp || "").trim();
      if (!rawTargetIp) return;
      const forcedResolved = dnsChangedIpByHost.get(rawTargetIp.toLowerCase());
      const resolved = forcedResolved || await resolveTargetIpCached(Number(rule.id), rawTargetIp);
      if (forcedResolved) setBoundedMapValue(resolvedIpCheckedAt, Number(rule.id), Date.now(), AGENT_DYNAMIC_CACHE_MAX);
      rule.targetIp = resolved;
    };
    await mapWithConcurrency(agentAllRules as any[], 32, (rule: any) => hydrateRuntimeTarget(rule));
    const tunnelIds = Array.from(new Set((hostTunnels as any[])
      .map((tunnel: any) => Number(tunnel?.id || 0))
      .filter((id: number) => id > 0)));
    const tunnelHopsByTunnelId = new Map<number, any[]>(tunnelIds.map((id) => [id, []]));
    const tunnelExitNodesByTunnelId = new Map<number, any[]>(tunnelIds.map((id) => [id, []]));
    const [tunnelHopRows, tunnelExitNodeRows] = await Promise.all([
      hopRepo.getTunnelHopsByTunnelIds(tunnelIds),
      hopRepo.getTunnelExitNodesByTunnelIds(tunnelIds),
    ]);
    for (const hop of tunnelHopRows as any[]) {
      const id = Number(hop?.tunnelId || 0);
      if (!tunnelHopsByTunnelId.has(id)) continue;
      tunnelHopsByTunnelId.get(id)!.push(hop);
    }
    for (const id of tunnelIds) {
      if ((tunnelHopsByTunnelId.get(id) || []).length < 2) tunnelHopsByTunnelId.set(id, []);
    }
    for (const node of tunnelExitNodeRows as any[]) {
      const id = Number(node?.tunnelId || 0);
      if (!tunnelExitNodesByTunnelId.has(id)) continue;
      tunnelExitNodesByTunnelId.get(id)!.push(node);
    }
    const tunnelDnsRefreshByTunnelId = new Map<number, number>();
    const changedTunnelDnsRefreshIds = new Set<number>();
    const markTunnelDnsRefresh = (tunnelId: unknown, generation: number, changed: boolean) => {
      const id = Number(tunnelId) || 0;
      if (id <= 0) return;
      if (generation > 0) {
        tunnelDnsRefreshByTunnelId.set(id, Math.max(tunnelDnsRefreshByTunnelId.get(id) || 0, generation));
      }
      if (changed) changedTunnelDnsRefreshIds.add(id);
    };
    for (const tunnel of hostTunnels as any[]) {
      const tunnelId = Number(tunnel?.id || 0);
      const recordTunnelDnsRefresh = (scope: string, refId: unknown) => {
        markTunnelDnsRefresh(tunnelId, dnsRuntimeGeneration(scope, refId), dnsChangedFor(scope, refId));
      };
      if (isReverseTunnel(tunnel)) {
        if (tunnel.reverseConnectHost) recordTunnelDnsRefresh("tunnel-connect", tunnelId);
        else recordTunnelDnsRefresh("host-entry", Number(tunnel.entryHostId));
      } else if (String(tunnel?.connectHost || "").trim()) {
        recordTunnelDnsRefresh("tunnel-connect", tunnelId);
      } else {
        recordTunnelDnsRefresh("host-entry", Number(tunnel?.exitHostId || 0));
      }
      for (const hop of tunnelHopsByTunnelId.get(Number(tunnel?.id || 0)) || []) {
        if (String((hop as any)?.connectHost || "").trim()) {
          recordTunnelDnsRefresh("tunnel-hop-connect", Number((hop as any)?.id || 0));
        } else {
          recordTunnelDnsRefresh("host-entry", Number((hop as any)?.hostId || 0));
        }
      }
      for (const node of tunnelExitNodesByTunnelId.get(Number(tunnel?.id || 0)) || []) {
        if (String((node as any)?.connectHost || "").trim()) {
          recordTunnelDnsRefresh("tunnel-exit-connect", Number((node as any)?.id || 0));
        } else {
          recordTunnelDnsRefresh("host-entry", Number((node as any)?.hostId || 0));
        }
      }
    }
    const tunnelDnsGeneration = (tunnel: any) => tunnelDnsRefreshByTunnelId.get(Number(tunnel?.id || 0)) || 0;
    const anyTunnelDnsRefresh = (tunnels: any[]) => tunnels.some((tunnel) => changedTunnelDnsRefreshIds.has(Number(tunnel?.id || 0)));
    const dnsRuntimeRefreshToken = dnsChangedReports.length > 0
      ? `${responseIssuedAt}:${Array.from(dnsChangedScopes).sort().join(",") || Array.from(dnsChangedIpByHost.keys()).sort().join(",")}`
      : "";
    const dnsRuntimeRefreshCmd = (label: string) => (
      dnsRuntimeRefreshToken ? `echo ${shQuote(`[dns] ${label} refresh ${dnsRuntimeRefreshToken}`)}` : ""
    );
    const tunnelRuntimeGenerationCmd = () => {
      const tokens = (hostTunnels as any[])
        .map((tunnel: any) => {
          const tunnelId = Number(tunnel?.id || 0);
          const generation = getTunnelRuntimeGeneration(tunnelId);
          return tunnelId > 0 && generation > 0 ? `${tunnelId}:${generation}` : "";
        })
        .filter(Boolean)
        .sort()
        .join(",");
      return tokens ? `echo ${shQuote(`[runtime] tunnel generation ${tokens}`)}` : "";
    };
    const tunnelEntryHostIdsByTunnelId = new Map<number, number[]>();
    await Promise.all((hostTunnels as any[]).map(async (tunnel: any) => {
      const entryHostIds = new Set<number>();
      const primaryEntryHostId = Number(tunnel?.entryHostId || 0);
      if (Number.isFinite(primaryEntryHostId) && primaryEntryHostId > 0) entryHostIds.add(primaryEntryHostId);
      const entryGroupId = Number(tunnel?.entryGroupId || 0);
      if (entryGroupId > 0) {
        const entryGroup = await db.getForwardGroupById(entryGroupId) as any;
        if (entryGroup && runtimeBool(entryGroup.isEnabled) && String(entryGroup.groupMode || "") === "entry") {
          for (const member of entryGroup.members || []) {
            if (!member || !runtimeBool(member.isEnabled, true) || member.memberType !== "host") continue;
            const memberHostId = Number(member.hostId || 0);
            if (Number.isFinite(memberHostId) && memberHostId > 0) entryHostIds.add(memberHostId);
          }
        }
      }
      tunnelEntryHostIdsByTunnelId.set(Number(tunnel.id), Array.from(entryHostIds));
    }));
    const tunnelEntryHostIds = (tunnel: any) => {
      const tunnelId = Number(tunnel?.id || 0);
      const cached = tunnelEntryHostIdsByTunnelId.get(tunnelId);
      if (cached) return cached;
      const entryHostId = Number(tunnel?.entryHostId || 0);
      return Number.isFinite(entryHostId) && entryHostId > 0 ? [entryHostId] : [];
    };
    const isCurrentHostTunnelEntry = (tunnel: any) => tunnelEntryHostIds(tunnel).includes(Number(host.id));
    const allTunnelRuleIds = agentAllRules
      .filter((rule: any) => rule && rule.forwardType === "gost" && Number(rule.tunnelId || 0) > 0)
      .map((rule: any) => Number(rule.id))
      .filter((id: number) => Number.isFinite(id) && id > 0);
    const allTunnelRuleExitRows = await db.getForwardRuleTunnelExitsByRuleIds(allTunnelRuleIds);
    const tunnelExitRowsByRuleId = new Map<number, any[]>();
    for (const row of allTunnelRuleExitRows as any[]) {
      const ruleId = Number(row.ruleId);
      const rows = tunnelExitRowsByRuleId.get(ruleId) || [];
      rows.push(row);
      tunnelExitRowsByRuleId.set(ruleId, rows);
    }
    const isForwardXTunnel = isForwardXTunnelMode;
    const tunnelNeedsMimic = (tunnel: any) => {
      if (!tunnel || isReverseTunnel(tunnel) || !isForwardXTunnel(tunnel) || !runtimeBool(tunnel.isEnabled) || !isTunnelProtocolEnabled(forwardProtocolSettings, tunnel)) return false;
      // V2 carries every tunnel protocol inside its WireGuard UDP socket. Its
      // Mimic decision must not depend on a separate UDP rule being present.
      if (isForwardXWireGuardV2(tunnel)) return runtimeBool((tunnel as any).udpOverTcp);
      return (agentAllRules as any[]).some((rule: any) => {
        if (!rule || runtimeBool(rule.pendingDelete) || !runtimeBool(rule.isEnabled) || rule.forwardType !== "gost") return false;
        if (Number(rule.tunnelId || 0) !== Number(tunnel.id || 0)) return false;
        return udpOverTcpEnabled(rule, tunnel) && isRuleProtocolEnabled(forwardProtocolSettings, rule, tunnel);
      });
    };
    for (const tunnel of hostTunnels as any[]) {
      if (isReverseTunnel(tunnel) || (!tunnelNeedsMimic(tunnel) && !isForwardXWireGuardV2(tunnel))) continue;
      try {
        const ensured = await hopRepo.ensureForwardXMimicPorts(
          tunnel,
          tunnelHopsByTunnelId.get(Number(tunnel.id)) || [],
          tunnelExitNodesByTunnelId.get(Number(tunnel.id)) || [],
        );
        Object.assign(tunnel, ensured.tunnel);
        if (Array.isArray(ensured.hops) && ensured.hops.length > 0) {
          tunnelHopsByTunnelId.set(Number(tunnel.id), ensured.hops);
        }
        if (Array.isArray(ensured.exitNodes) && ensured.exitNodes.length > 0) {
          tunnelExitNodesByTunnelId.set(Number(tunnel.id), ensured.exitNodes);
        }
        if (ensured.changed) {
          appendPanelLog("info", `[Tunnel] allocated dedicated UDP transport ports for ForwardX tunnel=${tunnel.id}`);
        }
      } catch (error) {
        appendPanelLog("error", `[Tunnel] failed to allocate dedicated UDP transport port tunnel=${tunnel.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const tunnelExitRowsMatchNodes = (rows: any[], nodes: any[]) => {
      const enabledNodes = nodes
        .filter((node: any) => node && runtimeBool(node.isEnabled, true))
        .map((node: any) => ({
          id: Number(node.id),
          seq: Number(node.seq),
          hostId: Number(node.hostId),
        }))
        .filter((node: any) => node.id > 0 && node.hostId > 0);
      if (rows.length !== enabledNodes.length) return false;
      const rowByNodeId = new Map(rows.map((row: any) => [Number(row.exitNodeId), row]));
      return enabledNodes.every((node: any) => {
        const row = rowByNodeId.get(node.id);
        return !!row
          && Number(row.exitSeq) === node.seq
          && Number(row.exitHostId) === node.hostId
          && Number(row.tunnelExitPort) > 0;
      });
    };
    for (const rule of agentAllRules as any[]) {
      if (!rule || rule.forwardType !== "gost" || !rule.tunnelId || runtimeBool(rule.pendingDelete)) continue;
      const tunnel = tunnelById.get(Number(rule.tunnelId)) as any;
      if (!tunnel || String(tunnel.mode || "").toLowerCase() === "forwardx") continue;
      const sharedGost = isGostTunnelMode(tunnel);
      if (!sharedGost && !runtimeBool(tunnel.loadBalanceEnabled)) continue;
      const extraNodes = runtimeBool(tunnel.loadBalanceEnabled)
        ? tunnelExitNodesByTunnelId.get(Number(tunnel.id)) || [] : [];
      const rows = tunnelExitRowsByRuleId.get(Number(rule.id)) || [];
      const legacyPrimary = sharedGost && Number(rule.tunnelExitPort || 0) !== Number(tunnel.listenPort);
      const legacyExtra = sharedGost && rows.some((row: any) =>
        !extraNodes.some((node: any) => Number(node.id) === Number(row.exitNodeId)
          && Number(node.listenPort) === Number(row.tunnelExitPort)));
      if (legacyPrimary || legacyExtra || !tunnelExitRowsMatchNodes(rows, extraNodes)) {
        const nextRows = await db.reconcileForwardRuleTunnelExits(rule, tunnel);
        tunnelExitRowsByRuleId.set(Number(rule.id), nextRows as any[]);
        // Entry and global lists can hold separate row objects.
        for (const local of agentHostRules as any[]) {
          if (Number(local.id) === Number(rule.id)) Object.assign(local, {
            tunnelExitPort: rule.tunnelExitPort, isRunning: rule.isRunning,
          });
        }
      }
    }
    // Apply quotas only after all persistent port planning. Every modification
    // below is a runtime copy; saved membership, ports and enable switches stay intact.
    const trafficExcludedHosts = await getTrafficExcludedHostIds();
    if (trafficExcludedHosts.size > 0) {
      for (const pool of chainPools.values()) {
        pool.targets = pool.targets.filter(target => !trafficExcludedHosts.has(target.hostId));
      }
      const groupById = new Map<number, any>();
      for (const rule of [...agentHostRules, ...agentAllRules] as any[]) {
        const groupId = Number(rule.forwardGroupId || 0);
        if (groupId > 0 && !groupById.has(groupId)) groupById.set(groupId, await db.getForwardGroupById(groupId));
        const group = groupById.get(groupId);
        const chainHostIds = String(group?.groupMode) === "chain"
          ? (group.members || []).filter((m: any) => runtimeBool(m.isEnabled, true) && !runtimeBool(m.isChainExit)).map((m: any) => Number(m.hostId)) : [];
        if (groupRuleTrafficBlocked(rule, trafficExcludedHosts, chainHostIds)) {
          rule.isEnabled = false;
          rule.resourceAccessDenied = true;
          rule.hostTrafficExcluded = true;
        }
        // A group member using a fixed tunnel cannot bypass its fixed endpoint.
        const memberTunnel = tunnelById.get(Number(rule.tunnelId)) as any;
        const memberHops = memberTunnel ? tunnelHopsByTunnelId.get(Number(memberTunnel.id)) || [] : [];
        const blockedFixedExit = memberTunnel && !Number(memberTunnel.exitGroupId) && !runtimeBool(memberTunnel.loadBalanceEnabled)
          && trafficExcludedHosts.has(Number(memberTunnel.exitHostId));
        const blockedTransit = memberTunnel && !isTunnelRelayFailover(memberTunnel, memberHops)
          && memberHops.slice(1, -1).some((hop: any) => trafficExcludedHosts.has(Number(hop.hostId)));
        if (groupId > 0 && (blockedFixedExit || blockedTransit)) {
          rule.isEnabled = false;
          rule.resourceAccessDenied = true;
          rule.hostTrafficExcluded = true;
        }
      }
      for (const tunnel of hostTunnels as any[]) {
        const tunnelId = Number(tunnel.id);
        const originalHops = tunnelHopsByTunnelId.get(tunnelId) || [];
        const originalExits = tunnelExitNodesByTunnelId.get(tunnelId) || [];
        const plan = planTunnelTrafficParticipation(tunnel, originalHops, originalExits,
          tunnelEntryHostIdsByTunnelId.get(tunnelId) || [], trafficExcludedHosts);
        if (Number(tunnel.entryGroupId) > 0) {
          // Entry-group rules keep the original owner hostId in storage even
          // when installed on another entry. Gate the current Agent, not that
          // stored hostId, and leave global exit rules available to other entries.
          for (const rule of agentHostRules as any[]) {
            if (Number(rule.tunnelId) === tunnelId && trafficExcludedHosts.has(Number(host.id))) {
              rule.isEnabled = false;
              rule.resourceAccessDenied = true;
              rule.hostTrafficExcluded = true;
            }
          }
        }
        // The original FXP endpoint must be explicitly removed on legacy
        // Agents too; changing the runtime primary alone would orphan it.
        if (String(tunnel.mode) === "forwardx" && (Number(tunnel.exitGroupId) > 0 || runtimeBool(tunnel.loadBalanceEnabled)) && trafficExcludedHosts.has(Number(host.id))) {
          const localExit = Number(tunnel.exitHostId) === Number(host.id) ? tunnel
            : originalExits.find((node: any) => Number(node.hostId) === Number(host.id));
          if (localExit && Number(localExit.listenPort) > 0 && isTunnelRuntimeHostReady(tunnelId, Number(host.id))) actions.push({
            tunnelId, ruleId: 0, statusType: "tunnel", op: "remove", forwardType: "forwardx-tunnel",
            sourcePort: Number(localExit.listenPort), targetIp: host.ip, targetPort: Number(localExit.listenPort), protocol: "both", commands: [],
            fxp: { role: "exit", tunnelId, ruleId: 0, listenPort: Number(localExit.listenPort) },
          });
        }
        if (plan.promotedExit) {
          // GOST allocates distinct ports per rule on each exit. Promotion must
          // use that exit's mapping, never the old primary's port.
          for (const rule of [...agentHostRules, ...agentAllRules] as any[]) {
            if (Number(rule.tunnelId) !== tunnelId) continue;
            const mapping = (tunnelExitRowsByRuleId.get(Number(rule.id)) || [])
              .find((row: any) => Number(row.exitNodeId) === Number(plan.promotedExit.id));
            if (mapping) rule.tunnelExitPort = Number(mapping.tunnelExitPort);
          }
        }
        Object.assign(tunnel, plan.tunnel);
        tunnelHopsByTunnelId.set(tunnelId, plan.hops);
        tunnelExitNodesByTunnelId.set(tunnelId, plan.exits);
        tunnelEntryHostIdsByTunnelId.set(tunnelId, plan.entryHostIds);
        if (!runtimeBool(tunnel.isEnabled)) {
          for (const rule of [...agentHostRules, ...agentAllRules] as any[]) {
            if (Number(rule.tunnelId) !== tunnelId) continue;
            rule.isEnabled = false;
            rule.resourceAccessDenied = true;
            rule.hostTrafficExcluded = true;
          }
        }
      }
    }
    // Liveness only changes outbound dial lists. Keep the original ports, keys
    // and listeners so a returning exit can resume with its saved priority.
    const fallbackExitTunnelIds = new Set<number>();
    const fallbackExitHostIds = (hostTunnels as any[])
      .filter((tunnel) => runtimeBool(tunnel.isEnabled) && usesFallbackTunnelExits(tunnel))
      .flatMap((tunnel) => {
        const tunnelId = Number(tunnel.id);
        const backups = (tunnelExitNodesByTunnelId.get(tunnelId) || [])
          .filter((node) => runtimeBool(node.isEnabled, true) && Number(node.listenPort) > 0);
        if (backups.length === 0) return [];
        fallbackExitTunnelIds.add(tunnelId);
        return [Number(tunnel.exitHostId), ...backups.map((node) => Number(node.hostId))];
      });
    const fallbackExitHosts = fallbackExitHostIds.length > 0 ? await db.getHostsByIds(fallbackExitHostIds) : [];
    const fallbackExitOnline = new Map(fallbackExitHosts.map((exit) => [Number(exit.id), runtimeBool(exit.isOnline)]));
    const dialableTunnelExits = <T,>(tunnel: any, exits: T[], hostId: (exit: T) => number) => (
      fallbackExitTunnelIds.has(Number(tunnel.id)) ? selectFallbackTunnelDialExits(exits, hostId, fallbackExitOnline) : exits
    );
    // realm/socat/gost 进程命令使用原始 targetIp（域名形式），以便工具自身解析 DNS，
    // iptables/nftables/计数链使用已解析的 IP（rule.targetIp 已被替换为解析后的值）。
    const processTarget = (rule: any) => rule.targetFamily ? rule.targetIp : (rule as any)._originalTargetIp || rule.targetIp;
    const forwardXUDPTargets = (tunnel: any) => {
      if (!tunnel || !isForwardXTunnel(tunnel) || !runtimeBool(tunnel.isEnabled) || !isTunnelProtocolEnabled(forwardProtocolSettings, tunnel)) {
        return [] as Array<{ ruleId: number; targetIp: string; targetPort: number }>;
      }
      const targets = new Map<number, { ruleId: number; targetIp: string; targetPort: number }>();
      for (const rule of agentAllRules as any[]) {
        if (!rule || runtimeBool(rule.pendingDelete) || !runtimeBool(rule.isEnabled) || rule.forwardType !== "gost") continue;
        if (Number(rule.tunnelId || 0) !== Number(tunnel.id || 0)) continue;
        if (!isRuleProtocolEnabled(forwardProtocolSettings, rule, tunnel) || !isForwardRuleProtocolUdpEnabled(rule.protocol)) continue;
        const ruleId = Number(rule.id || 0);
        // The heartbeat resolver already preserves the last known-good IP and
        // dnsGeneration restarts FXP when it changes. Passing that IP avoids a
        // blocking DNS lookup in the shared UDP receive loop for every session.
        const targetIp = forwardXUDPTargetAddress(rule);
        const targetPort = Number(rule.targetPort || 0);
        if (!Number.isInteger(ruleId) || ruleId <= 0 || !targetIp || !Number.isInteger(targetPort) || targetPort <= 0 || targetPort > 65535) continue;
        targets.set(ruleId, { ruleId, targetIp, targetPort });
      }
      return Array.from(targets.values()).sort((a, b) => a.ruleId - b.ruleId);
    };
    const forwardXUDPTargetsChanged = (tunnel: any, targets: Array<{ ruleId: number; targetIp: string; targetPort: number }>) => {
      const key = `${Number(host.id)}:${Number(tunnel?.id || 0)}`;
      const signature = stableStateSignature(targets);
      if (fxpUdpTargetSignatureCache.get(key) === signature) return false;
      setBoundedMapValue(fxpUdpTargetSignatureCache, key, signature, AGENT_DYNAMIC_CACHE_MAX);
      return true;
    };
    const proxyDebugBool = (value: unknown) => value ? "true" : "false";
    const buildProxyRuleDebugCmd = (label: string, rule: any, extra: Record<string, unknown> = {}) => {
      const fields: Record<string, unknown> = {
        rule: Number(rule?.id || 0),
        host: Number(host.id),
        tunnel: Number(rule?.tunnelId || 0),
        source: Number(rule?.sourcePort || 0),
        ruleTargetRaw: String((rule as any)?._originalTargetIp || rule?.targetIp || ""),
        ruleTargetRuntime: String(rule?.targetIp || ""),
        runtimeTarget: `${processTarget(rule)}:${Number(rule?.targetPort || 0)}`,
        protocol: String(rule?.protocol || ""),
        proxyVersion: proxyProtocolVersion(rule),
        entryReceive: proxyDebugBool(proxyProtocolEnabled(rule, "entryReceive")),
        entrySend: proxyDebugBool(proxyProtocolEnabled(rule, "entrySend")),
        exitReceive: proxyDebugBool(proxyProtocolEnabled(rule, "exitReceive")),
        exitSend: proxyDebugBool(proxyProtocolEnabled(rule, "exitSend")),
        ...extra,
      };
      const text = Object.entries(fields)
        .map(([key, value]) => `${key}=${String(value).replace(/[\r\n]/g, " ")}`)
        .join(" ");
      return `echo ${shQuote(`proxy-rule-debug ${label} ${text}`)}`;
    };
    const gostRules = agentHostRules
      .filter((r: any) => {
        if (chainPools.has(Number(r.id)) || runtimeBool(r.pendingDelete) || !runtimeBool(r.isEnabled) || r.forwardType !== "gost") return false;
        const tunnel = (r as any).tunnelId ? tunnelById.get((r as any).tunnelId) as any : null;
        if (tunnel && isNginxTunnelMode(tunnel)) return false;
        if (isReverseTunnel(tunnel) && !runtimeBool(tunnel.isEnabled)) return false;
        return isRuleProtocolEnabled(forwardProtocolSettings, r, tunnel);
      });
    const rateLimitUserIds = Array.from(new Set([...agentHostRules, ...agentAllRules]
      .map((rule: any) => Number(rule.userId))
      .filter((id: number) => Number.isFinite(id) && id > 0))) as number[];
    const rateLimitUsers = await Promise.all(rateLimitUserIds.map((id) => db.getUserById(id)));
    const rateLimitUserById = new Map(rateLimitUsers.filter(Boolean).map((u: any) => [u.id, u]));
    const gostRateLimiters: any[] = [];
    const gostRateLimiterNames = new Set<string>();
    const ensureGostLimiter = (name: string, mbps: number) => {
      const bytesPerSecond = mbpsToBytesPerSecond(mbps);
      if (bytesPerSecond <= 0 || gostRateLimiterNames.has(name)) return;
      gostRateLimiterNames.add(name);
      gostRateLimiters.push({
        name,
        limits: [`$ ${bytesPerSecond}B ${bytesPerSecond}B`],
      });
    };
    const effectiveRateLimitForRule = (rule: any, tunnel?: any | null) => {
      const userId = Number(rule?.userId || 0);
      const user = rateLimitUserById.get(userId) as any;
      const forwardGroupId = Number(rule?.forwardGroupId || 0);
      const group = forwardGroupRuntimeConfigById.get(forwardGroupId) as any;
      return selectEffectiveForwardRateLimit({
        userId,
        hostId: Number(host.id) || 0,
        userLimitMbps: userForwardRateLimitMbps(user),
        tunnelId: Number(tunnel?.id || 0),
        tunnelLimitMbps: tunnelRateLimitMbps(tunnel),
        forwardGroupId,
        forwardGroupLimitMbps: forwardGroupRateLimitMbps(group),
        ruleId: Number(rule.forwardGroupRuleId || rule.id),
        ruleLimitMbps: rule.rateLimitMbps,
      });
    };
    const applyGostLimiter = (service: any, rule: any, tunnel?: any | null) => {
      const limit = effectiveRateLimitForRule(rule, tunnel);
      if (limit.mbps > 0) {
        const name = `fwx-${limit.scope}-${limit.mbps}`;
        ensureGostLimiter(name, limit.mbps);
        service.limiter = name;
      }
      return service;
    };
    const ruleRateLimits = (rule: any, tunnel?: any | null) => {
      const limit = effectiveRateLimitForRule(rule, tunnel);
      const bytesPerSecond = mbpsToBytesPerSecond(limit.mbps);
      return {
        rateLimitScope: limit.scope,
        limitIn: bytesPerSecond,
        limitOut: bytesPerSecond,
      };
    };
    const userAccessLimits = (userId: number) => {
      const user = rateLimitUserById.get(userId) as any;
      return {
        maxConnections: Math.max(0, Number(user?.maxConnections) || 0),
        maxIPs: Math.max(0, Number(user?.maxIPs) || 0),
      };
    };
    type AccessLimitBinary = "iptables" | "ip6tables";
    const accessLimitBinaries: AccessLimitBinary[] = ["iptables", "ip6tables"];
    const accessLimitCommand = (binary: AccessLimitBinary, command: string) => (
      binary === "ip6tables"
        ? `if command -v ip6tables >/dev/null 2>&1; then ${command}; fi; true`
        : `${command}; true`
    );
    const accessLimitDeleteJump = (binary: AccessLimitBinary, chainName: string, port: number, scopeChain: string) => (
      accessLimitCommand(binary, `while ${binary} -C ${chainName} -p tcp --dport ${port} -j ${scopeChain} 2>/dev/null; do if ${binary} -D ${chainName} -p tcp --dport ${port} -j ${scopeChain} 2>/dev/null; then :; else break; fi; done`)
    );
    const accessLimitEnsureJump = (binary: AccessLimitBinary, chainName: string, port: number, scopeChain: string) => (
      accessLimitCommand(binary, `if ${binary} -C ${chainName} -p tcp --dport ${port} -j ${scopeChain} 2>/dev/null; then :; else ${binary} -I ${chainName} -p tcp --dport ${port} -j ${scopeChain}; fi`)
    );
    const accessLimitOptional = (binary: AccessLimitBinary, command: string) => accessLimitCommand(binary, `${command} 2>/dev/null`);
    const accessScopeName = (scope: string) => `FWX_LIMIT_${scope.replace(/[^A-Za-z0-9_]/g, "_").slice(0, 40)}`;
    const buildAccessLimitCleanupCmds = (port: number, scope: string): string[] => {
      const chain = accessScopeName(scope);
      const cmds: string[] = [];
      for (const binary of accessLimitBinaries) {
        cmds.push(
          accessLimitDeleteJump(binary, "INPUT", port, chain),
          accessLimitDeleteJump(binary, "FORWARD", port, chain),
        );
      }
      return cmds;
    };
    const buildAccessLimitCmds = (port: number, scope: string, limits: { maxConnections?: number; maxIPs?: number }): string[] => {
      const maxConnections = Math.max(0, Number(limits.maxConnections || 0));
      // Distinct-IP admission is coordinated separately on the entry Agent.
      // Never translate the new quota into connlimit's per-IP connection cap.
      if (maxConnections <= 0) return buildAccessLimitCleanupCmds(port, scope);
      const chain = accessScopeName(scope);
      const cmds = buildAccessLimitCleanupCmds(port, scope);
      for (const binary of accessLimitBinaries) {
        cmds.push(
          accessLimitOptional(binary, `${binary} -N ${chain}`),
          accessLimitOptional(binary, `${binary} -F ${chain}`),
        );
        if (maxConnections > 0) {
          cmds.push(accessLimitCommand(binary, `${binary} -A ${chain} -p tcp -m connlimit --connlimit-above ${maxConnections} --connlimit-mask 0 -j REJECT --reject-with tcp-reset`));
        }
        cmds.push(
          accessLimitCommand(binary, `${binary} -A ${chain} -j RETURN`),
          accessLimitEnsureJump(binary, "INPUT", port, chain),
          accessLimitEnsureJump(binary, "FORWARD", port, chain),
        );
      }
      return cmds;
    };
    const accessScopeForRule = (rule: any) => (
      rule.tunnelId
        ? `u${Number(rule.userId) || 0}_t${Number(rule.tunnelId) || 0}`
        : `u${Number(rule.userId) || 0}_h${host.id}`
    );
    const buildRuleAccessLimitCmds = (rule: any): string[] => (
      rule.tunnelId && req.body.connectionLimitsSupported !== true
        ? buildAccessLimitCmds(rule.sourcePort, accessScopeForRule(rule), userAccessLimits(Number(rule.userId)))
        : buildAccessLimitCleanupCmds(rule.sourcePort, accessScopeForRule(rule))
    );
    const reservedProtocolGuardPorts = new Set<number>();
    const reserveProtocolGuardPort = (value: unknown) => {
      const port = Number(value || 0);
      if (Number.isInteger(port) && port > 0 && port <= 65535) reservedProtocolGuardPorts.add(port);
    };
    for (const rule of agentAllRules as any[]) {
      reserveProtocolGuardPort(rule?.udpOverTcpPort);
      reserveProtocolGuardPort(rule?.gostRelayPort);
      for (const target of parseFailoverTargets(rule?.failoverTargets)) {
        reserveProtocolGuardPort(target.targetPort);
      }
      const tunnel = tunnelById.get(Number(rule?.tunnelId || 0)) as any;
      if (tunnel && Number(tunnel.exitHostId || 0) === Number(host.id)) {
        reserveProtocolGuardPort(rule?.tunnelExitPort);
      }
    }
    for (const rows of tunnelExitRowsByRuleId.values()) {
      for (const row of rows as any[]) {
        if (Number(row?.exitHostId || 0) === Number(host.id)) reserveProtocolGuardPort(row?.tunnelExitPort);
      }
    }
    for (const tunnel of hostTunnels as any[]) {
      if (Number(tunnel?.exitHostId || 0) === Number(host.id)) {
        reserveProtocolGuardPort(tunnel?.listenPort);
        reserveProtocolGuardPort(tunnel?.mimicPort);
      }
      for (const hop of tunnelHopsByTunnelId.get(Number(tunnel?.id || 0)) || []) {
        if (Number(hop?.hostId || 0) !== Number(host.id)) continue;
        reserveProtocolGuardPort(hop?.listenPort);
        reserveProtocolGuardPort(hop?.mimicPort);
      }
      for (const exitNode of tunnelExitNodesByTunnelId.get(Number(tunnel?.id || 0)) || []) {
        if (Number(exitNode?.hostId || 0) !== Number(host.id)) continue;
        reserveProtocolGuardPort(exitNode?.listenPort);
        reserveProtocolGuardPort(exitNode?.mimicPort);
      }
    }
    const protocolGuardPorts = allocateProtocolGuardPorts(
      [...agentAllRules, ...agentHostRules],
      reservedProtocolGuardPorts,
    );
    const protocolGuardPortsForRule = (rule: any) => {
      const ruleId = Number(rule?.id || 0);
      const plan = protocolGuardPorts.get(ruleId);
      if (!plan) throw new Error(`Missing protocol guard port plan for rule ${ruleId || "unknown"}`);
      return plan;
    };
    const failoverProxyPort = (rule: any) => protocolGuardPortsForRule(rule).failoverProxyPort;
    const actionFailover = (rule: any, options?: { listenPort?: number; bindAddress?: string; proxyDirection?: "send" | "exitSend" }) => {
      if (!rule || !rule.failoverEnabled) return undefined;
      if (rule.forwardType !== "gost") return undefined;
      if (!rule.tunnelId) {
        const owner = rateLimitUserById.get(Number(rule.userId)) as any;
        if (owner?.role !== "admin") return undefined;
      }
      if (rule.protocol !== "tcp") return undefined;
      const backupTargets = parseFailoverTargets(rule.failoverTargets);
      if (backupTargets.length === 0) return undefined;
      const failoverProxyEnabled = proxyProtocolEnabled(rule, options?.proxyDirection || "send");
      return {
        enabled: true,
        listenPort: Number(options?.listenPort || rule.sourcePort || 0),
        bindAddress: options?.bindAddress || "127.0.0.1",
        protocol: rule.protocol || "tcp",
        strategy: ["round_robin", "random", "ip_hash", "fallback"].includes(String(rule.failoverStrategy || ""))
          ? String(rule.failoverStrategy)
          : "fallback",
        targets: [
          { targetIp: processTarget(rule), targetPort: Number(rule.targetPort) },
          ...backupTargets,
        ],
        failoverSeconds: Number(rule.failoverSeconds || 60),
        recoverSeconds: Number(rule.recoverSeconds || 120),
        autoFailback: rule.autoFailback !== false,
        // The local failover process is another hop and must preserve the header
        // generated by either the entry side or the tunnel exit bridge.
        proxyProtocolReceive: failoverProxyEnabled,
        proxyProtocolSend: failoverProxyEnabled,
        proxyProtocolVersion: proxyProtocolVersion(rule),
      };
    };
    const failoverTargetAddr = (rule: any, proxyDirection: "send" | "exitSend" = "send") => {
      const failover = actionFailover(rule, { listenPort: failoverProxyPort(rule), bindAddress: "127.0.0.1", proxyDirection });
      return failover ? endpointHostPort("127.0.0.1", failover.listenPort) : endpointHostPort(processTarget(rule), rule.targetPort);
    };
    const failoverTargetEndpoint = (rule: any, proxyDirection: "send" | "exitSend" = "send") => {
      const failover = actionFailover(rule, { listenPort: failoverProxyPort(rule), bindAddress: "127.0.0.1", proxyDirection });
      return failover
        ? { targetIp: "127.0.0.1", targetPort: Number(failover.listenPort) }
        : { targetIp: processTarget(rule), targetPort: Number(rule.targetPort) };
    };
    const failoverForCurrentHost = (rule: any, tunnel?: any | null, options?: { listenPort?: number }) => {
      if (!rule?.failoverEnabled) return undefined;
      const listenPort = Number(options?.listenPort || failoverProxyPort(rule));
      if (!tunnel) return actionFailover(rule, { listenPort, bindAddress: "127.0.0.1" });
      if (isForwardXTunnel(tunnel) && isCurrentHostTunnelEntry(tunnel)) {
        return actionFailover(rule, { listenPort, bindAddress: "127.0.0.1" });
      }
      if (isGostTunnelMode(tunnel) && isCurrentHostTunnelExitForRule(rule, tunnel)) {
        return actionFailover(rule, { listenPort, bindAddress: "127.0.0.1", proxyDirection: "exitSend" });
      }
      return undefined;
    };
    const proxyProtocolOptions = (rule: any) => resolveRuleProxyProtocolOptions(
      rule,
      Number(rule?.tunnelId || 0) > 0 ? tunnelById.get(Number(rule.tunnelId)) : null,
    );
    const proxyProtocolEnabled = (rule: any, direction: "receive" | "send" | "entryReceive" | "entrySend" | "exitReceive" | "exitSend") => {
      const options = proxyProtocolOptions(rule);
      if (direction === "receive" || direction === "entryReceive") return options.proxyProtocolReceive;
      if (direction === "send" || direction === "entrySend") return options.proxyProtocolSend;
      if (direction === "exitReceive") return options.proxyProtocolExitReceive;
      return options.proxyProtocolExitSend;
    };
    const proxyProtocolVersion = (rule: any) => proxyProtocolOptions(rule).proxyProtocolVersion;
    const maybeProxyProtocolMetadata = (rule: any, direction: "receive" | "send" | "entryReceive" | "entrySend" | "exitReceive" | "exitSend") => (
      proxyProtocolEnabled(rule, direction) ? gostProxyProtocolMetadata(proxyProtocolVersion(rule)) : undefined
    );
    const tunnelProxyProtocolPlan = (rule: any) => gostTunnelProxyProtocolPlan({
      entryReceive: proxyProtocolEnabled(rule, "entryReceive"),
      entrySend: proxyProtocolEnabled(rule, "entrySend"),
      exitReceive: proxyProtocolEnabled(rule, "exitReceive"),
      exitSend: proxyProtocolEnabled(rule, "exitSend"),
      version: proxyProtocolVersion(rule),
    });
    const tunnelForwardProtos = (protocol: string) => forwardRuleProtocols(protocol);
    const hostPublicAddress = (hostLike: any) => {
      const value = hostIngressAddress(hostLike);
      addDnsWatch(dnsWatches, value, "host-entry", Number(hostLike?.id || 0));
      return value;
    };
    const tunnelExitHostAddress = async (tunnel: any) => {
      const connectHost = String(tunnel?.connectHost || "").trim();
      if (connectHost) {
        const address = selectTunnelDialAddress(tunnel, null);
        addDnsWatch(dnsWatches, address, "tunnel-connect", Number(tunnel?.id || 0));
        return address;
      }
      const exit = await db.getHostById(tunnel.exitHostId);
      const address = selectTunnelDialAddress(tunnel, exit);
      if (!address) return "";
      addDnsWatch(dnsWatches, address, "host-entry", Number((exit as any)?.id || tunnel?.exitHostId || 0));
      return address;
    };
    const reverseTunnelEntryAddress = async (tunnel: any) => {
      const configured = String(tunnel.reverseConnectHost || "").trim();
      const address = configured || defaultTunnelHostAddress(await db.getHostById(Number(tunnel.entryHostId)));
      addDnsWatch(dnsWatches, address, configured ? "tunnel-connect" : "host-entry",
        Number(configured ? tunnel.id : tunnel.entryHostId));
      return address;
    };
    const tunnelExitEndpointById = new Map<number, { host: string; port: number; udpPort?: number }>();
    const hostIngressAddressById = new Map<number, string>();
    const getHostIngressAddress = async (hostId: number) => {
      const id = Number(hostId);
      if (!Number.isFinite(id) || id <= 0) return "";
      const cached = hostIngressAddressById.get(id);
      if (cached !== undefined) return cached;
      const hopHost = await db.getHostById(id) as any;
      const addr = hopHost ? hostPublicAddress(hopHost) : "";
      hostIngressAddressById.set(id, addr);
      return addr;
    };
    const getHopDialAddress = async (hop: any, tunnel?: any) => {
      const configured = String((hop as any)?.connectHost || "").trim();
      if (configured) {
        addDnsWatch(dnsWatches, configured, "tunnel-hop-connect", Number((hop as any)?.id || 0));
        return configured;
      }
      const hopHost = await db.getHostById(Number((hop as any)?.hostId)) as any;
      const selected = selectTunnelHopDialAddress(hop, hopHost, tunnel);
      const privateAddress = String(hopHost?.tunnelEntryIp || "").trim();
      if (privateAddress && selected === privateAddress) {
        addDnsWatch(dnsWatches, selected, "tunnel-private", Number((hop as any)?.hostId || 0));
        return selected;
      }
      return getHostIngressAddress(Number((hop as any)?.hostId));
    };
    const getExtraExitDialAddress = async (exitNode: any, tunnel?: any) => {
      const configured = String((exitNode as any)?.connectHost || "").trim();
      if (configured) {
        addDnsWatch(dnsWatches, configured, "tunnel-exit-connect", Number((exitNode as any)?.id || 0));
        return configured;
      }
      const exitHost = await db.getHostById(Number((exitNode as any)?.hostId)) as any;
      const selected = selectTunnelHopDialAddress(exitNode, exitHost, tunnel);
      const privateAddress = String(exitHost?.tunnelEntryIp || "").trim();
      if (privateAddress && selected === privateAddress) {
        addDnsWatch(dnsWatches, selected, "tunnel-private", Number((exitNode as any)?.hostId || 0));
        return selected;
      }
      return getHostIngressAddress(Number((exitNode as any)?.hostId));
    };
    const wireGuardPlanPromises = new Map<number, Promise<Map<number, ForwardXWireGuardNodePlan>>>();
    const getForwardXWireGuardPlans = (tunnel: any) => {
      const tunnelId = Number(tunnel?.id || 0);
      const existing = wireGuardPlanPromises.get(tunnelId);
      if (existing) return existing;
      const work = (async () => {
        if (!isForwardXWireGuardV2(tunnel)) return new Map<number, ForwardXWireGuardNodePlan>();
        const nodes = new Map<number, { hostId: number; listenPort: number }>();
        const links = new Map<string, { fromHostId: number; toHostId: number; endpointHost: string; endpointPort: number }>();
        const addNode = (hostIdValue: unknown, listenPortValue: unknown = 0) => {
          const hostId = Number(hostIdValue || 0);
          const listenPort = Number(listenPortValue || 0);
          if (!Number.isInteger(hostId) || hostId <= 0) return;
          const current = nodes.get(hostId);
          nodes.set(hostId, {
            hostId,
            listenPort: listenPort > 0 ? listenPort : Number(current?.listenPort || 0),
          });
        };
        const addLink = (fromHostIdValue: unknown, toHostIdValue: unknown, endpointHostValue: unknown, endpointPortValue: unknown) => {
          const fromHostId = Number(fromHostIdValue || 0);
          const toHostId = Number(toHostIdValue || 0);
          const endpointHost = String(endpointHostValue || "").trim();
          const endpointPort = Number(endpointPortValue || 0);
          if (fromHostId <= 0 || toHostId <= 0 || fromHostId === toHostId || !endpointHost || endpointPort <= 0) return;
          addNode(fromHostId);
          addNode(toHostId, endpointPort);
          links.set(`${fromHostId}:${toHostId}`, { fromHostId, toHostId, endpointHost, endpointPort });
        };
        const entryHostIds = tunnelEntryHostIds(tunnel);
        entryHostIds.forEach((hostId) => addNode(hostId));
        const hops = tunnelHopsByTunnelId.get(tunnelId) || [];
        const extraExitNodes = normalizeExitGroupStrategy((tunnel as any).loadBalanceStrategy) === "none"
          ? []
          : (tunnelExitNodesByTunnelId.get(tunnelId) || [])
            .filter((node: any) => runtimeBool(node?.isEnabled, true) && Number(node?.hostId || 0) > 0);
        if (Array.isArray(hops) && hops.length >= 2) {
          hops.forEach((hop: any, index: number) => addNode(hop?.hostId, index > 0 ? hop?.mimicPort : 0));
          const relayFailover = isTunnelRelayFailover(tunnel, hops);
          const finalExit = hops[hops.length - 1] as any;
          const relayHops = relayFailover ? tunnelRelayCandidates(hops) : [hops[1]];
          for (const relayHop of relayHops as any[]) {
            const relayEndpointHost = await getHopDialAddress(relayHop, tunnel);
            for (const entryHostId of entryHostIds) {
              addLink(entryHostId, relayHop?.hostId, relayEndpointHost, relayHop?.mimicPort);
            }
          }
          if (relayFailover) {
            const finalEndpointHost = await getHopDialAddress(finalExit, tunnel);
            for (const relayHop of relayHops as any[]) {
              addLink(relayHop?.hostId, finalExit?.hostId, finalEndpointHost, finalExit?.mimicPort);
            }
          } else {
            for (let index = 1; index < hops.length - 1; index += 1) {
              const current = hops[index] as any;
              const next = hops[index + 1] as any;
              addLink(current?.hostId, next?.hostId, await getHopDialAddress(next, tunnel), next?.mimicPort);
            }
          }
          if (runtimeBool((tunnel as any).loadBalanceEnabled) && extraExitNodes.length > 0) {
            const branchSources = relayFailover
              ? relayHops.map((hop: any) => Number(hop?.hostId || 0))
              : hops.length >= 3
              ? [Number((hops[hops.length - 2] as any)?.hostId || 0)]
              : entryHostIds;
            for (const exitNode of extraExitNodes) {
              const endpointHost = await getExtraExitDialAddress(exitNode, tunnel);
              addNode(exitNode?.hostId, exitNode?.mimicPort);
              for (const sourceHostId of branchSources) {
                addLink(sourceHostId, exitNode?.hostId, endpointHost, exitNode?.mimicPort);
              }
            }
          }
        } else if (isReverseTunnel(tunnel)) {
          addLink(tunnel.exitHostId, tunnel.entryHostId, await reverseTunnelEntryAddress(tunnel), tunnel.reverseListenPort);
        } else {
          const primaryEndpointHost = await tunnelExitHostAddress(tunnel);
          addNode(tunnel?.exitHostId, tunnel?.mimicPort);
          for (const entryHostId of entryHostIds) {
            addLink(entryHostId, tunnel?.exitHostId, primaryEndpointHost, tunnel?.mimicPort);
          }
          if (runtimeBool((tunnel as any).loadBalanceEnabled)) {
            for (const exitNode of extraExitNodes) {
              const endpointHost = await getExtraExitDialAddress(exitNode, tunnel);
              addNode(exitNode?.hostId, exitNode?.mimicPort);
              for (const entryHostId of entryHostIds) {
                addLink(entryHostId, exitNode?.hostId, endpointHost, exitNode?.mimicPort);
              }
            }
          }
        }
        return buildForwardXWireGuardPlans({
          tunnelId,
          seed: tunnelSecretSeed(tunnel),
          generation: tunnelDnsGeneration(tunnel),
          mtu: forwardXWireGuardMTU(tunnelNeedsMimic(tunnel)),
          variant: tunnel.wireguardVariant,
          nodes: Array.from(nodes.values()),
          links: Array.from(links.values()),
        });
      })();
      wireGuardPlanPromises.set(tunnelId, work);
      return work;
    };
    const getCurrentHostForwardXWireGuardPlan = async (tunnel: any) => {
      if (!isForwardXWireGuardV2(tunnel)) return null;
      const minimumVersion = requiredForwardXWireGuardAgentVersion(tunnel.wireguardVariant);
      if (!isAgentVersionAtLeast(effectiveAgentVersion, minimumVersion)) {
        const logKey = `wireguard-agent-version:${Number(host.id)}:${Number(tunnel?.id || 0)}`;
        const message = `ForwardX V2 requires Agent v${minimumVersion} or newer`;
        if (tunnelRouteLogCache.get(logKey) !== message) {
          setBoundedMapValue(tunnelRouteLogCache, logKey, message, AGENT_DYNAMIC_CACHE_MAX);
          appendPanelLog("warn", `[Tunnel] V2 waiting for Agent upgrade tunnel=${tunnel?.id || 0} host=${host.id} current=${effectiveAgentVersion || "-"} required=${minimumVersion}`);
        }
        return null;
      }
      try {
        return (await getForwardXWireGuardPlans(tunnel)).get(Number(host.id)) || null;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const logKey = `wireguard-plan:${Number(host.id)}:${Number(tunnel?.id || 0)}`;
        if (tunnelRouteLogCache.get(logKey) !== message) {
          setBoundedMapValue(tunnelRouteLogCache, logKey, message, AGENT_DYNAMIC_CACHE_MAX);
          appendPanelLog("error", `[Tunnel] V2 plan failed tunnel=${tunnel?.id || 0} host=${host.id}: ${message}`);
        }
        return null;
      }
    };
    const applyForwardXTransport = async (fxpSpec: any, tunnel: any) => {
      if (isForwardXUDPOptimizedV2(tunnel) &&
          !isAgentVersionAtLeast(effectiveAgentVersion, requiredForwardXWireGuardAgentVersion(tunnel.wireguardVariant))) return null;
      return applyForwardXTransportSpec(fxpSpec, tunnel, () => getCurrentHostForwardXWireGuardPlan(tunnel));
    };
    const tunnelRuleExitMappings = (rule: any) => {
      const rows = tunnelExitRowsByRuleId.get(Number(rule?.id || 0)) || [];
      return rows
        .map((row: any) => ({
          exitNodeId: Number(row.exitNodeId),
          exitSeq: Number(row.exitSeq),
          exitHostId: Number(row.exitHostId),
          tunnelExitPort: Number(row.tunnelExitPort),
        }))
        .filter((row) => row.exitHostId > 0)
        .sort((a, b) => a.exitSeq - b.exitSeq);
    };
    const primaryManagedTunnelRuleIdByTunnelId = new Map<number, number>();
    for (const rule of agentAllRules as any[]) {
      const tunnelId = Number((rule as any)?.tunnelId || 0);
      if (!rule || runtimeBool(rule.pendingDelete) || !runtimeBool(rule.isEnabled) || rule.forwardType !== "gost" || tunnelId <= 0) continue;
      const tunnel = tunnelById.get(tunnelId) as any;
      if (!tunnel || (!isGostTunnelMode(tunnel) && !isNginxTunnelMode(tunnel)) || !runtimeBool(tunnel.isEnabled)) continue;
      if (!isTunnelProtocolEnabled(forwardProtocolSettings, tunnel)) continue;
      if (!isRuleProtocolEnabled(forwardProtocolSettings, rule, tunnel)) continue;
      const ruleId = Number((rule as any).id || 0);
      const current = primaryManagedTunnelRuleIdByTunnelId.get(tunnelId) || 0;
      if (ruleId > 0 && (!current || ruleId < current)) {
        primaryManagedTunnelRuleIdByTunnelId.set(tunnelId, ruleId);
      }
    }
    const useConfiguredTunnelListenPortsForRule = (rule: any, tunnel: any) => (
      !!rule
      && !!tunnel
      && (isGostTunnelMode(tunnel) || Number(primaryManagedTunnelRuleIdByTunnelId.get(Number((tunnel as any).id || 0)) || 0) === Number((rule as any).id || 0))
    );
    const tunnelExtraExitNodes = (tunnel: any) => (
      runtimeBool((tunnel as any)?.loadBalanceEnabled) && normalizeExitGroupStrategy((tunnel as any)?.loadBalanceStrategy) !== "none"
        ? (tunnelExitNodesByTunnelId.get(Number(tunnel?.id || 0)) || [])
        : []
    )
      .filter((node: any) => node && runtimeBool((node as any).isEnabled, true) && Number((node as any).hostId) > 0 && Number((node as any).listenPort) > 0)
      .sort((a: any, b: any) => Number((a as any).seq || 0) - Number((b as any).seq || 0));
    const tunnelExitEndpointsForRule = (rule: any, tunnel: any) => {
      if (!tunnel || (!isGostTunnelMode(tunnel) && !isNginxTunnelMode(tunnel))) return [];
      const useConfiguredPorts = useConfiguredTunnelListenPortsForRule(rule, tunnel);
      const endpoints: Array<{ exitNodeId: number; exitSeq: number; exitHostId: number; listenPort: number; rulePort: number; primary: boolean; node?: any }> = [];
      const primaryListenPort = useConfiguredPorts ? Number((tunnel as any).listenPort || 0) : Number((rule as any).tunnelExitPort || 0);
      const primaryRulePort = Number((rule as any).tunnelExitPort || 0);
      if (Number((tunnel as any).exitHostId) > 0 && primaryListenPort > 0) {
        endpoints.push({
          exitNodeId: 0,
          exitSeq: 0,
          exitHostId: Number((tunnel as any).exitHostId),
          listenPort: primaryListenPort,
          rulePort: primaryRulePort,
          primary: true,
        });
      }
      const mappingByNodeId = new Map(tunnelRuleExitMappings(rule).map((row) => [Number(row.exitNodeId), row]));
      for (const node of tunnelExtraExitNodes(tunnel)) {
        const nodeId = Number((node as any).id || 0);
        const mapping = mappingByNodeId.get(nodeId);
        const listenPort = useConfiguredPorts ? Number((node as any).listenPort || 0) : Number(mapping?.tunnelExitPort || 0);
        const exitHostId = Number((node as any).hostId || mapping?.exitHostId || 0);
        if (nodeId <= 0 || exitHostId <= 0 || listenPort <= 0) continue;
        endpoints.push({
          exitNodeId: nodeId,
          exitSeq: Number((node as any).seq || mapping?.exitSeq || 0),
          exitHostId,
          listenPort,
          rulePort: Number(mapping?.tunnelExitPort || 0),
          primary: false,
          node,
        });
      }
      return endpoints;
    };
    const isCurrentHostTunnelExitForRule = (rule: any, tunnel: any) => {
      if (!tunnel || (!isReverseTunnel(tunnel) && !isGostTunnelMode(tunnel) && !isNginxTunnelMode(tunnel))) return false;
      if (isReverseTunnel(tunnel)) return Number(tunnel.exitHostId) === Number(host.id);
      return tunnelExitEndpointsForRule(rule, tunnel).some((endpoint) => endpoint.exitHostId === Number(host.id));
    };
    const currentHostTunnelExitPortsForRule = (rule: any, tunnel: any) => {
      const ports = tunnelExitEndpointsForRule(rule, tunnel)
        .filter((endpoint) => endpoint.exitHostId === Number(host.id) && endpoint.listenPort > 0)
        .map((endpoint) => endpoint.listenPort);
      return Array.from(new Set(ports));
    };
    const hopKey = (secret: string, idx: number) =>
      crypto.createHash("sha256").update(`${secret}|hop|${idx}`).digest("hex");
    const hopSeq = (hop: any, fallback: number) => {
      const seq = Number((hop as any)?.seq);
      return Number.isFinite(seq) ? seq : fallback;
    };
    const fxpHopKey = (tunnel: any, hop: any, fallback: number) =>
      hopKey(tunnelSecretSeed(tunnel), hopSeq(hop, fallback));
    const forwardXExtraExitRoutes = async (tunnel: any) => {
      const routes: Array<{ hostId: number; host: string; port: number; udpPort: number; key: string }> = [];
      if (!runtimeBool((tunnel as any).loadBalanceEnabled) || normalizeExitGroupStrategy((tunnel as any).loadBalanceStrategy) === "none") return routes;
      const extraNodes = tunnelExitNodesByTunnelId.get(Number(tunnel.id)) || [];
      for (const exitNode of extraNodes as any[]) {
        if (!runtimeBool((exitNode as any).isEnabled, true)) continue;
        const port = Number((exitNode as any).listenPort || 0);
        if (port <= 0) continue;
        const exitHost = await getExtraExitDialAddress(exitNode, tunnel);
        if (!exitHost) continue;
        routes.push({ hostId: Number((exitNode as any).hostId || 0), host: exitHost, port, udpPort: Number((exitNode as any).mimicPort || 0), key: tunnelSecretSeed(tunnel) });
      }
      return routes;
    };
    const buildForwardXHopSpec = async (
      tunnel: any,
      hops: any[],
      hopIdx: number,
      op: "apply" | "remove",
    ) => {
      const hop = hops[hopIdx] as any;
      const listenPort = Number(hop?.listenPort) || 0;
      const wireGuardV2 = isForwardXWireGuardV2(tunnel);
      const udpListenPort = !wireGuardV2 && tunnelNeedsMimic(tunnel) ? Number(hop?.mimicPort || 0) : 0;
      const isLast = hopIdx === hops.length - 1;
      const fxpSpec: any = {
        role: isLast ? "exit" : "relay",
        tunnelId: tunnel.id,
        ruleId: 0,
        listenPort,
        protocol: "both",
        key: fxpHopKey(tunnel, hop, hopIdx),
        dnsGeneration: tunnelDnsGeneration(tunnel),
      };
      if (udpListenPort > 0) fxpSpec.udpListenPort = udpListenPort;
      if (!isLast) {
        const nextHop = isTunnelRelayFailover(tunnel, hops)
          ? hops[hops.length - 1] as any
          : hops[hopIdx + 1] as any;
        const primaryRoute = {
          hostId: Number(nextHop?.hostId || 0),
          host: String(await getHopDialAddress(nextHop, tunnel)).trim(),
          port: Number(nextHop?.listenPort) || 0,
          udpPort: Number(nextHop?.mimicPort || 0),
          key: fxpHopKey(tunnel, nextHop, hopIdx + 1),
        };
        const extraRoutes = nextHop === hops[hops.length - 1] ? await forwardXExtraExitRoutes(tunnel) : [];
        const routes = dialableTunnelExits(tunnel, [primaryRoute, ...extraRoutes], (route) => route.hostId);
        const nextRoute = routes[0];
        const needsMimic = tunnelNeedsMimic(tunnel);
        fxpSpec.relayExitHost = nextRoute.host;
        fxpSpec.relayExitPort = nextRoute.port;
        if (wireGuardV2) fxpSpec.relayPeerId = String(nextRoute.hostId);
        if (!wireGuardV2 && needsMimic && nextRoute.udpPort > 0) fxpSpec.udpRelayExitPort = nextRoute.udpPort;
        fxpSpec.relayKey = nextRoute.key;
        if (needsMimic || extraRoutes.length > 0) {
          addMimicRemoteFilterForRoutes(routes, [{ resourceType: "tunnel", resourceId: tunnel.id }]);
        }
        if (routes.length > 1) {
          fxpSpec.exits = routes.map((route, index) => ({
            host: route.host, port: route.port, key: route.key,
            udpPort: wireGuardV2 ? route.port : (index === 0 ? fxpSpec.udpRelayExitPort || route.port : route.udpPort),
            peerId: wireGuardV2 ? String(route.hostId) : undefined,
          }));
          fxpSpec.exitStrategy = forwardXExitStrategy(tunnel.loadBalanceStrategy);
        }
        if (op === "apply" && (!fxpSpec.relayExitHost || fxpSpec.relayExitPort <= 0 || !fxpSpec.relayKey)) {
          appendPanelLog("error", `[TunnelRoute] invalid ForwardX relay next hop tunnel=${tunnel.id} hop=${hopIdx} nextHost=${fxpSpec.relayExitHost || "-"} nextPort=${fxpSpec.relayExitPort || "-"}`);
          return null;
        }
        if (op === "apply" && needsMimic && routes.some((route) => route.udpPort <= 0)) {
          appendPanelLog("error", `[TunnelRoute] missing ForwardX mimic UDP next port tunnel=${tunnel.id} hop=${hopIdx} nextHost=${fxpSpec.relayExitHost || "-"} nextPort=${fxpSpec.relayExitPort || "-"}`);
          return null;
        }
      }
      if (op === "apply" && listenPort <= 0) {
        appendPanelLog("error", `[TunnelRoute] invalid ForwardX hop listen port tunnel=${tunnel.id} hop=${hopIdx} listen=${listenPort || "-"}`);
        return null;
      }
      if (op === "apply" && !wireGuardV2 && tunnelNeedsMimic(tunnel) && udpListenPort <= 0) {
        appendPanelLog("error", `[TunnelRoute] missing ForwardX mimic UDP listen port tunnel=${tunnel.id} hop=${hopIdx} listen=${listenPort || "-"}`);
        return null;
      }
      return applyForwardXTransport(fxpSpec, tunnel);
    };
    const forwardXEntryRoute = async (tunnel: any) => {
      const hops = tunnelHopsByTunnelId.get(Number(tunnel.id));
      if (Array.isArray(hops) && hops.length >= 2) {
        const nextHop = hops[1] as any;
        return {
          hostId: Number(nextHop?.hostId || 0),
          host: String(await getHopDialAddress(nextHop, tunnel)).trim(),
          port: Number(nextHop?.listenPort) || 0,
          udpPort: Number(nextHop?.mimicPort || 0),
          key: fxpHopKey(tunnel, nextHop, 1),
        };
      }
      const endpoint = tunnelExitEndpointById.get(tunnel.id);
      return {
        hostId: Number(tunnel.exitHostId || 0),
        host: String(endpoint?.host || await tunnelExitHostAddress(tunnel)).trim(),
        port: Number(endpoint?.port || tunnel.listenPort) || 0,
        udpPort: Number((endpoint as any)?.udpPort || (tunnel as any).mimicPort || 0),
        key: tunnelSecretSeed(tunnel),
      };
    };
    const forwardXEntryRoutes = async (rule: any, tunnel: any) => {
      const routes: Array<{ hostId: number; host: string; port: number; udpPort: number; key: string }> = [];
      const hops = tunnelHopsByTunnelId.get(Number(tunnel.id));
      if (Array.isArray(hops) && isTunnelRelayFailover(tunnel, hops)) {
        for (const relayHop of tunnelRelayCandidates(hops) as any[]) {
          const relayHost = String(await getHopDialAddress(relayHop, tunnel)).trim();
          const relayPort = Number(relayHop?.listenPort) || 0;
          const relayKey = fxpHopKey(tunnel, relayHop, Number(relayHop?.seq || 0));
          if (!relayHost || relayPort <= 0 || !relayKey) continue;
          routes.push({
            hostId: Number(relayHop?.hostId || 0),
            host: relayHost,
            port: relayPort,
            udpPort: Number(relayHop?.mimicPort || 0),
            key: relayKey,
          });
        }
        return routes;
      }
      const primary = await forwardXEntryRoute(tunnel);
      if (primary.host && primary.port > 0 && primary.key) routes.push(primary);
      if (!Array.isArray(hops) || hops.length < 3) {
        routes.push(...await forwardXExtraExitRoutes(tunnel));
        return dialableTunnelExits(tunnel, routes, (route) => route.hostId);
      }
      return routes;
    };
    const addMimicRemoteFilterForRoutes = (
      routes: Array<{ host: string; port: number; udpPort?: number }>,
      lifecycleResources: MimicLifecycleResource[],
    ) => {
      for (const route of routes) {
        const udpPort = Number(route.udpPort || 0);
        if (udpPort <= 0) continue;
        const endpoint = mimicFilterEndpoint(route.host, udpPort);
        if (endpoint) addMimicFilter(`remote=${endpoint}`, hostInterface, lifecycleResources);
      }
    };
    const addMimicLocalFilterForPort = (port: unknown, lifecycleResources: MimicLifecycleResource[]) => {
      const p = Number(port) || 0;
      if (p <= 0 || p > 65535) return;
      // Mimic natively supports wildcard local filters and tracks interface
      // address changes itself. Avoid resolving only the first global address
      // in a shell command, which can miss the actual WireGuard destination.
      addMimicFilter(`local=0.0.0.0:${p}`, hostInterface, lifecycleResources);
      addMimicFilter(`local=[::]:${p}`, hostInterface, lifecycleResources);
    };
    const collectMimicFiltersForRule = async (rule: any, tunnel: any) => {
      if (!udpOverTcpEnabled(rule, tunnel) || !isRuleProtocolEnabled(forwardProtocolSettings, rule, tunnel)) return;
      const lifecycleResources: MimicLifecycleResource[] = [
        { resourceType: "forward_rule", resourceId: Number(rule.id) },
        { resourceType: "tunnel", resourceId: Number(tunnel.id) },
      ];
      const hops = tunnelHopsByTunnelId.get(Number(tunnel.id));
      const hostId = Number(host.id);
      const addCurrentHostExtraExitFilters = () => {
        if (normalizeExitGroupStrategy((tunnel as any).loadBalanceStrategy) === "none") return;
        const extraExitNodes = (tunnelExitNodesByTunnelId.get(Number(tunnel.id)) || [])
          .filter((node: any) => runtimeBool(node?.isEnabled, true) && Number(node.hostId) === hostId);
        for (const extraExitNode of extraExitNodes) {
          addMimicLocalFilterForPort(Number((extraExitNode as any).mimicPort || 0), lifecycleResources);
        }
      };
      if (isCurrentHostTunnelEntry(tunnel)) {
        addMimicRemoteFilterForRoutes(await forwardXEntryRoutes(rule, tunnel), lifecycleResources);
      }
      if (Array.isArray(hops) && hops.length >= 2) {
        const hostIdx = hops.findIndex((hop: any) => Number(hop.hostId) === hostId);
        if (hostIdx >= 0) {
          const currentHop = hops[hostIdx] as any;
          if (hostIdx > 0) {
            addMimicLocalFilterForPort(Number(currentHop?.mimicPort || 0), lifecycleResources);
          }
          if (hostIdx < hops.length - 1) {
            const nextHop = isTunnelRelayFailover(tunnel, hops)
              ? hops[hops.length - 1] as any
              : hops[hostIdx + 1] as any;
            const nextHost = String(await getHopDialAddress(nextHop, tunnel)).trim();
            const nextRoutes = [{ host: nextHost, port: Number(nextHop?.listenPort || 0), udpPort: Number(nextHop?.mimicPort || 0) }];
            const nextIsFinalExit = Number(nextHop?.hostId || 0) === Number((hops[hops.length - 1] as any)?.hostId || 0);
            if (nextIsFinalExit && runtimeBool((tunnel as any).loadBalanceEnabled)) {
              nextRoutes.push(...await forwardXExtraExitRoutes(tunnel));
            }
            addMimicRemoteFilterForRoutes(nextRoutes, lifecycleResources);
          }
        }
        addCurrentHostExtraExitFilters();
        return;
      }
      const primaryExitHostId = Number(tunnel.exitHostId || 0);
      if (primaryExitHostId === hostId) {
        addMimicLocalFilterForPort(Number((tunnel as any).mimicPort) || 0, lifecycleResources);
      }
      addCurrentHostExtraExitFilters();
    };
    // WireGuard V2 always transports the tunnel through its own UDP socket.
    // Build Mimic filters from the actual peer plan so enabling Mimic does not
    // depend on a separate UDP forwarding rule being present or running.
    for (const tunnel of hostTunnels as any[]) {
      if (!isForwardXWireGuardV2(tunnel) || !tunnelNeedsMimic(tunnel)) continue;
      const plan = await getCurrentHostForwardXWireGuardPlan(tunnel);
      if (!plan) continue;
      for (const filter of buildForwardXWireGuardMimicFilters(plan)) {
        addMimicFilter(filter, hostInterface, [{ resourceType: "tunnel", resourceId: Number(tunnel.id) }]);
      }
    }
    for (const tunnel of hostTunnels as any[]) {
      if (isCurrentHostTunnelEntry(tunnel) && runtimeBool(tunnel.isEnabled) && isTunnelProtocolEnabled(forwardProtocolSettings, tunnel)) {
        const hops = tunnelHopsByTunnelId.get(Number(tunnel.id));
        const nextHop = Array.isArray(hops) && hops.length >= 2 ? (hops[1] as any) : null;
        tunnelExitEndpointById.set(tunnel.id, {
          host: isReverseTunnel(tunnel) ? "127.0.0.1"
            : nextHop ? await getHopDialAddress(nextHop, tunnel) : await tunnelExitHostAddress(tunnel),
          port: nextHop ? Number(nextHop.listenPort) : Number(tunnel.listenPort),
          udpPort: nextHop ? Number(nextHop.mimicPort || 0) : Number((tunnel as any).mimicPort || 0),
        });
      }
    }
    const reverseProbeOptions = (tunnel: any) => {
      if (isForwardXWireGuardV2(tunnel)) return { wireGuardPeerId: String(tunnel.exitHostId) };
      if (isForwardXTunnel(tunnel)) return { reverseFxp: true };
      return { reverseGost: reverseGostHealthProbe(tunnel, RUNTIME_CONFIG_DIR) };
    };
    const withReverseProbe = (test: any) => {
      if (test?.kind !== "tunnel-hop") return test;
      const tunnel = tunnelById.get(Number(test.tunnelId));
      if (!isReverseTunnel(tunnel) || Number(tunnel.entryHostId) !== Number(host.id)) return test;
      return {
        ...test, ...reverseProbeOptions(tunnel),
        targetIp: "127.0.0.1",
        targetPort: Number(isForwardXWireGuardV2(tunnel) ? tunnel.listenPort : tunnel.reverseListenPort),
      };
    };
    const tunnelProbes = (await Promise.all((hostTunnels as any[])
      .filter((tunnel: any) => runtimeBool(tunnel.isEnabled) && isTunnelProtocolEnabled(forwardProtocolSettings, tunnel))
      .map(async (tunnel: any) => {
        const hops = tunnelHopsByTunnelId.get(Number(tunnel.id));
        const exitNodes = tunnelExitNodesByTunnelId.get(Number(tunnel.id)) || [];
        const topologyKey = tunnelProbeTopologyKey(
          tunnel,
          Array.isArray(hops) ? hops : [],
          exitNodes,
        );
        if (isReverseTunnel(tunnel)) {
          if (!isCurrentHostTunnelEntry(tunnel)) return null;
          const wireGuard = isForwardXWireGuardV2(tunnel);
          if (!wireGuard && (!tunnel.secret || !isAgentVersionAtLeast(effectiveAgentVersion, AGENT_REVERSE_GOST_VERSION))) return null;
          return {
            tunnelId: tunnel.id,
            targetIp: "127.0.0.1",
            targetPort: Number(wireGuard ? tunnel.listenPort : tunnel.reverseListenPort),
            protocol: "tcp",
            probeKey: reverseTunnelProbeKey(tunnel),
            topologyKey,
            ...reverseProbeOptions(tunnel),
          };
        }
        if (Array.isArray(hops) && hops.length >= 3) {
          const hostIdx = hops.findIndex((hop: any) => Number(hop.hostId) === Number(host.id));
          const currentHostIsEntry = isCurrentHostTunnelEntry(tunnel);
          if (!currentHostIsEntry && (hostIdx < 0 || hostIdx >= hops.length - 1)) return null;
          const routeHostIdx = currentHostIsEntry ? 0 : hostIdx;
          const relayFailover = isTunnelRelayFailover(tunnel, hops);
          if (routeHostIdx === hops.length - 2 && !relayFailover) {
            const branches = chainTunnelExitProbeBranches(tunnel, hops, exitNodes);
            if (branches.length) {
              return Promise.all(branches.map(async ({ key, label, endpoint }) => {
                const targetIp = key === "primary"
                  ? await getHopDialAddress(endpoint, tunnel)
                  : await getExtraExitDialAddress(endpoint, tunnel);
                const targetPort = Number(endpoint.listenPort) || 0;
                return {
                  tunnelId: tunnel.id,
                  targetIp,
                  targetPort,
                  protocol: "tcp",
                  hopIndex: routeHostIdx,
                  hopCount: hops.length - 1,
                  seriesKey: key,
                  seriesLabel: label,
                  probeKey: `tunnel:${Number(tunnel.id)}:host:${Number(host.id)}:hop:${routeHostIdx}/${hops.length - 1}:${key}:${String(targetIp).toLowerCase()}:${targetPort}`,
                  topologyKey,
                  wireGuardPeerId: isForwardXWireGuardV2(tunnel) ? String(Number(endpoint.hostId || 0)) : undefined,
                };
              }));
            }
          }
          const probeTargets = relayFailover && currentHostIsEntry
            ? tunnelRelayCandidates(hops).map((hop: any, index: number) => ({ hop, index: index + 1 }))
            : [{ hop: relayFailover ? hops[hops.length - 1] : hops[routeHostIdx + 1], index: routeHostIdx + 1 }];
          const probes = await Promise.all(probeTargets.map(async ({ hop: nextHop, index: targetIndex }: any) => {
            const targetIp = await getHopDialAddress(nextHop, tunnel);
            const targetPort = Number(nextHop?.listenPort) || 0;
            if (!targetIp || targetPort <= 0) return null;
            const relayCandidateIndex = relayFailover ? (currentHostIsEntry ? targetIndex : hostIdx) : 0;
            return {
              tunnelId: tunnel.id,
              targetIp,
              targetPort,
              protocol: "tcp",
              hopIndex: relayFailover ? (currentHostIsEntry ? 0 : 1) : routeHostIdx,
              hopCount: relayFailover ? 2 : hops.length - 1,
              ...(relayFailover ? {
                seriesKey: `relay-${relayCandidateIndex}`,
                seriesLabel: `中转 ${relayCandidateIndex}`,
              } : {}),
              probeKey: `tunnel:${Number(tunnel.id)}:host:${Number(host.id)}:hop:${routeHostIdx}/${hops.length - 1}:target:${targetIndex}:${String(targetIp).toLowerCase()}:${targetPort}`,
              topologyKey,
              wireGuardPeerId: isForwardXWireGuardV2(tunnel) ? String(Number(nextHop?.hostId || 0)) : undefined,
            };
          }));
          return probes.filter(Boolean);
        }
        if (!isCurrentHostTunnelEntry(tunnel)) return null;
        const primaryEndpoint = tunnelExitEndpointById.get(tunnel.id);
        const baseProbe = {
          tunnelId: tunnel.id,
          targetIp: primaryEndpoint?.host || "",
          targetPort: Number(primaryEndpoint?.port) || 0,
          protocol: "tcp",
          probeKey: `tunnel:${Number(tunnel.id)}:host:${Number(host.id)}:direct:${String(primaryEndpoint?.host || "").toLowerCase()}:${Number(primaryEndpoint?.port) || 0}`,
          topologyKey,
          wireGuardPeerId: isForwardXWireGuardV2(tunnel) ? String(Number(tunnel.exitHostId || 0)) : undefined,
        };
        if (!runtimeBool((tunnel as any).loadBalanceEnabled)) return baseProbe;
        const probes: any[] = [];
        if (baseProbe.targetIp && baseProbe.targetPort > 0) {
          probes.push({
            ...baseProbe,
            seriesKey: "primary",
            seriesLabel: "主出口",
            probeKey: `${baseProbe.probeKey}:primary`,
          });
        }
        if (!exitGroupUsesMultipleExits(tunnel.loadBalanceStrategy)) return probes;
        const extraProbes = await Promise.all(orderedTunnelProbeExtraExits(exitNodes).map(async (node, index) => {
          const targetIp = await getExtraExitDialAddress(node, tunnel);
          const targetPort = Number(node.listenPort);
          return {
            tunnelId: tunnel.id,
            targetIp,
            targetPort,
            protocol: "tcp",
            seriesKey: `exit-${index + 2}`,
            seriesLabel: `出口 ${index + 2}`,
            probeKey: `tunnel:${Number(tunnel.id)}:host:${Number(host.id)}:direct:${String(targetIp).toLowerCase()}:${targetPort}:exit-${index + 2}`,
            topologyKey,
            wireGuardPeerId: isForwardXWireGuardV2(tunnel) ? String(Number(node.hostId)) : undefined,
          };
        }));
        return [...probes, ...extraProbes];
      }))).flat().filter((probe: any) => probe && probe.targetIp && probe.targetPort > 0);
    const emptyProtocolPolicy = { blockHttp: false, blockSocks: false, blockTls: false };
    const protocolPolicyFromHost = (hostLike: any) => ({
      blockHttp: !!(hostLike as any)?.blockHttp,
      blockSocks: !!(hostLike as any)?.blockSocks,
      blockTls: !!(hostLike as any)?.blockTls,
    });
    const hasProtocolPolicy = (policy: any) => {
      return policy.blockHttp || policy.blockSocks || policy.blockTls;
    };
    const hostProtocolPolicyById = new Map<number, typeof emptyProtocolPolicy>([
      [Number(host.id), protocolPolicyFromHost(host)],
    ]);
    const getHostProtocolPolicy = async (hostId: number) => {
      const id = Number(hostId);
      if (!Number.isFinite(id) || id <= 0) return emptyProtocolPolicy;
      const cached = hostProtocolPolicyById.get(id);
      if (cached) return cached;
      const entryHost = await db.getHostById(id);
      const policy = entryHost ? protocolPolicyFromHost(entryHost) : emptyProtocolPolicy;
      hostProtocolPolicyById.set(id, policy);
      return policy;
    };
    const ruleProtocolPolicy = (rule: any) => getHostProtocolPolicy(Number((rule as any)?.hostId || 0));
    const tunnelProtocolPolicy = (tunnel: any) => getHostProtocolPolicy(isCurrentHostTunnelEntry(tunnel) ? Number(host.id) : Number((tunnel as any)?.entryHostId || 0));
    const shouldUseProcessBackendGuard = (rule: any) => PROTOCOL_GUARD_PROCESS_BACKENDS.has(String(rule?.forwardType || ""));
    const tunnelForRule = (rule: any) => (
      Number(rule?.tunnelId || 0) > 0 ? tunnelById.get(Number(rule.tunnelId)) as any : null
    );
    const isNginxTunnelEntryRule = (rule: any, tunnel = tunnelForRule(rule)) => (
      !!tunnel && isNginxTunnelMode(tunnel) && isCurrentHostTunnelEntry(tunnel)
    );
    const guardRateLimitForRule = (rule: any) => {
      const tunnel = tunnelForRule(rule);
      const limits = ruleRateLimits(rule, tunnel);
      return selectProtocolGuardRateLimit({
        agentVersion: effectiveAgentVersion,
        hostId: Number(host.id) || 0,
        rule: {
          ...rule,
          tunnelMode: tunnel?.mode,
          tunnelEntry: isNginxTunnelEntryRule(rule, tunnel),
        },
        ...limits,
      });
    };
    const shouldUseRuleGuard = async (rule: any) => {
      if (chainPools.has(Number(rule.id))) return true;
      if(rule.listenFamily && rule.forwardType==="gost" && !rule.tunnelId) return true;
      const tunnel = tunnelForRule(rule);
      const nginxTunnelEntry = isNginxTunnelEntryRule(rule, tunnel);
      const rateLimits = guardRateLimitForRule(rule);
      if (rateLimits.limitIn > 0 || rateLimits.limitOut > 0) {
        // GOST already applies this rule's bucket in its runtime config.
        // Keep the Agent guard for process backends and Nginx tunnel entries
        // only, otherwise two serial buckets halve the effective rate.
        if (rule.forwardType !== "gost" || nginxTunnelEntry) return true;
      }
      // Removing a rate/policy must not replace a live proxy listener and
      // disconnect its clients. Keep an existing Guard with an unlimited bucket.
      if ((!tunnel || nginxTunnelEntry)
        && (RATE_LIMIT_GUARD_FORWARD_TYPES.has(String(rule.forwardType)) || shouldUseProcessBackendGuard(rule))
        && hasReportedRuleGuard(rule, localRuntimeState.state?.rules || [])) return true;
      if (tunnel) return false;
      if (!shouldUseProcessBackendGuard(rule)) return false;
      if (!isForwardRuleProtocolTcpEnabled(rule.protocol)) return false;
      return hasProtocolPolicy(await ruleProtocolPolicy(rule));
    };
    const shouldUseProtocolGuard = (rule: any, policy: any) => isForwardRuleProtocolTcpEnabled(rule?.protocol) && hasProtocolPolicy(policy);
    const guardListenPort = (rule: any) => protocolGuardPortsForRule(rule).guardListenPort;
    const guardBackendPort = (rule: any) => protocolGuardPortsForRule(rule).guardBackendPort;
    const guardTargetForRule = (rule: any, useRuleGuard: boolean) => (
      useRuleGuard && !chainPools.has(Number(rule.id)) && shouldUseProcessBackendGuard(rule)
        && (!tunnelForRule(rule) || isNginxTunnelEntryRule(rule))
        ? {
            targetIp: "127.0.0.1",
            targetPort: guardBackendPort(rule),
            backendPort: guardBackendPort(rule),
            backendForwardType: isNginxTunnelEntryRule(rule) ? "nginx" : String(rule.forwardType || ""),
          }
        : { ...failoverTargetEndpoint(rule), backendPort: 0, backendForwardType: "" }
    );
    const cleanupGuardBackendCmds = (rule: any, keepNames: string[] = []) => {
      const sourcePort = Number(rule?.sourcePort || 0);
      if (!sourcePort) return [];
      const keep = new Set(keepNames.map((name) => String(name || "").trim()).filter(Boolean));
      const realmGuardService = `forwardx-realm-guard-${sourcePort}`;
      const services = [
        realmGuardService,
        `forwardx-socat-guard-${sourcePort}`,
        `forwardx-socat-guard-tcp-${sourcePort}`,
        `forwardx-socat-guard-udp-${sourcePort}`,
      ];
      const obsolete = services.filter((name) => !keep.has(name));
      const cmds = obsolete.length ? [removeManagedServicesCmd(...obsolete)] : [];
      if (!keep.has(realmGuardService)) {
        cmds.push(`rm -f ${shQuote(realmGuardConfigPathForPort(sourcePort))} ${shQuote(`${realmGuardConfigPathForPort(sourcePort)}.sha256`)} 2>/dev/null || true`);
      }
      return cmds;
    };
    const tunnelExitRules = agentAllRules
      .filter((r: any) => {
        if (runtimeBool(r.pendingDelete) || !runtimeBool(r.isEnabled) || r.forwardType !== "gost" || !r.tunnelId) return false;
        const tunnel = tunnelById.get(r.tunnelId) as any;
        return !!tunnel
          && runtimeBool(tunnel.isEnabled)
          && isGostTunnelMode(tunnel)
          && isTunnelProtocolEnabled(forwardProtocolSettings, tunnel)
          && isRuleProtocolEnabled(forwardProtocolSettings, r, tunnel)
          && isCurrentHostTunnelExitForRule(r, tunnel);
      });
    const nginxTunnelExitRules = agentAllRules
      .filter((r: any) => {
        if (runtimeBool(r.pendingDelete) || !runtimeBool(r.isEnabled) || r.forwardType !== "gost" || !r.tunnelId) return false;
        const tunnel = tunnelById.get(r.tunnelId) as any;
        return !!tunnel
          && runtimeBool(tunnel.isEnabled)
          && isNginxTunnelMode(tunnel)
          && isTunnelProtocolEnabled(forwardProtocolSettings, tunnel)
          && isRuleProtocolEnabled(forwardProtocolSettings, r, tunnel)
          && isCurrentHostTunnelExitForRule(r, tunnel);
      });
    for (const rule of nginxTunnelExitRules) {
      const target = processTarget(rule);
      if (isValidTargetHost(target)) addDnsWatch(dnsWatches, target, "nginx-upstream");
    }
    if (verifyNginxIssues) {
      const exits = new Map(nginxTunnelExitRules.map(rule => [Number(rule.id), rule]));
      const issues = verifyNginxIssues((id, entry) => {
        const local = hostRulesById.get(id);
        const rule = entry
          ? (local?.tunnelId && isNginxTunnelMode(tunnelById.get(local.tunnelId)) ? local : undefined)
          : (local?.forwardType === "nginx" ? local : exits.get(id));
        if (!rule || !runtimeBool(rule.isEnabled) || runtimeBool(rule.pendingDelete)) return;
        return { ...rule, targetIp: processTarget(rule) };
      });
      for (const issue of issues) {
        appendPanelLog("warn", `[NginxRuntime] host=${host.id} rule=${issue.ruleId} target=${issue.target}:${issue.port} reason=${issue.reason}`);
      }
    }
    const gostTunnelNode = (
      name: string,
      addr: string,
      dialerType: string,
      tunnel: any,
      connector?: Record<string, unknown>,
    ) => ({
      name,
      addr,
      connector: connector || planGostTunnelHopRelay({
        tunnelId: Number(tunnel.id),
        secretSeed: tunnelSecretSeed(tunnel),
      }),
      dialer: {
        type: dialerType,
      },
    });
    const buildLoadBalancedExitNodes = async (rule: any, tunnel: any, primaryHostOverride?: string) => {
      const nodes: Array<{ hostId: number; node: ReturnType<typeof gostTunnelNode> }> = [];
      const protocolPlan = planGostTunnelRuleProtocol({
        protocol: rule.protocol,
        tunnelId: Number(tunnel.id),
        ruleId: Number(rule.id),
        secretSeed: tunnelSecretSeed(tunnel),
      });
      for (const endpoint of tunnelExitEndpointsForRule(rule, tunnel)) {
        const exitHost = endpoint.primary
          ? (String(primaryHostOverride || "").trim() || tunnelExitEndpointById.get(tunnel.id)?.host || await tunnelExitHostAddress(tunnel))
          : await getExtraExitDialAddress(endpoint.node, tunnel);
        if (!exitHost || endpoint.listenPort <= 0) continue;
        const exitKey = endpoint.primary ? 0 : (endpoint.exitSeq || endpoint.exitNodeId);
        const node = gostTunnelNode(
          `exit-${rule.id}-${exitKey}`,
          endpointHostPort(exitHost, endpoint.listenPort),
          gostTunnelTransportType(tunnel.mode),
          tunnel,
          protocolPlan.chainConnector,
        );
        nodes.push({ hostId: endpoint.exitHostId, node });
      }
      return dialableTunnelExits(tunnel, nodes, (exit) => exit.hostId).map((exit) => exit.node);
    };
    const gostRelayFailoverHopMetadata = { strategy: "fifo", maxFails: 1, failTimeout: "5s" };
    const gostTunnelExitTargetAddr = async (rule: any, tunnel: any) => {
      const policy = await tunnelProtocolPolicy(tunnel);
      const tunnelProxyPlan = tunnelProxyProtocolPlan(rule);
      const useExitBridge = shouldUseProtocolGuard(rule, policy)
        || !!tunnelProxyPlan.exitBridgeReceive
        || !!tunnelProxyPlan.exitBridgeSend;
      return useExitBridge
        ? `127.0.0.1:${guardListenPort(rule)}`
        : failoverTargetAddr(rule, "exitSend");
    };
    const buildGostEntryChain = async (r: any) => {
        const tunnel = tunnelById.get((r as any).tunnelId) as any;
        if (!isGostTunnelMode(tunnel) || isReverseTunnel(tunnel)) return null;
        const tunnelExitHost = tunnel ? tunnelExitEndpointById.get(tunnel.id)?.host : "";
        if (!tunnel || !tunnelExitHost || tunnelExitEndpointsForRule(r, tunnel).length === 0) return null;
        const tunnelHops = tunnelHopsByTunnelId.get(Number(tunnel.id));
        const firstHop = Array.isArray(tunnelHops) && tunnelHops.length >= 2 ? (tunnelHops[0] as any) : null;
        const isMultiHopTunnel = Array.isArray(tunnelHops) && tunnelHops.length >= 3;
        const useMultiHopEntry =
          isMultiHopTunnel
          && isCurrentHostTunnelEntry(tunnel);
        // Multi-hop rules on the entry host must build an explicit B->...->exit chain.
        // Dialing the local first-hop listener only proves the generic probe path and bypasses
        // the selected tunnel exit listener.
        if (isMultiHopTunnel && !useMultiHopEntry) {
          console.warn(`[TunnelRoute] skip direct fallback for multi-hop tunnel=${tunnel.id} rule=${r.id}; entry host mismatch host=${host.id} firstHop=${Number(firstHop?.hostId) || 0}`);
          return null;
        }
        if (isMultiHopTunnel && useMultiHopEntry) {
          const chainHops: any[] = [];
          const routeParts: string[] = [`entry#${Number(host.id)}:${Number((r as any).sourcePort)}`];
          const relayFailover = isTunnelRelayFailover(tunnel, tunnelHops);
          if (relayFailover) {
            const relayNodes = await Promise.all(tunnelRelayCandidates(tunnelHops).map(async (hop: any, index: number) => {
              const hopDialHost = await getHopDialAddress(hop, tunnel);
              if (!hopDialHost || !Number(hop.listenPort)) return null;
              const hopAddr = endpointHostPort(hopDialHost, hop.listenPort);
              routeParts.push(`relay#${index + 1}:${Number(hop.hostId)}@${hopAddr}`);
              return gostTunnelNode(
                `relay-${r.id}-${Number(hop.seq)}`,
                hopAddr,
                gostTunnelTransportType(tunnel.mode),
                tunnel,
              );
            }));
            const validRelayNodes = relayNodes.filter(Boolean);
            if (validRelayNodes.length !== tunnelRelayCandidates(tunnelHops).length) return null;
            chainHops.push({
              name: `hop-tunnel-${r.id}-relay-failover`,
              selector: gostRelayFailoverHopMetadata,
              nodes: validRelayNodes,
            });
          } else {
            for (let i = 1; i < tunnelHops.length - 1; i++) {
              const hop = tunnelHops[i] as any;
              const hopDialHost = await getHopDialAddress(hop, tunnel);
              if (!hopDialHost || !Number(hop.listenPort)) return null;
              const hopAddr = endpointHostPort(hopDialHost, hop.listenPort);
              routeParts.push(`hop#${Number(hop.hostId)}@${hopAddr}`);
              chainHops.push({
                name: `hop-tunnel-${r.id}-${Number(hop.seq)}`,
                nodes: [gostTunnelNode(
                  `mhop-${r.id}-${Number(hop.seq)}`,
                  hopAddr,
                  gostTunnelTransportType(tunnel.mode),
                  tunnel,
                )],
              });
            }
          }
          const exitHop = tunnelHops[tunnelHops.length - 1] as any;
          const exitHost = await getHopDialAddress(exitHop, tunnel);
          const exitNodes = await buildLoadBalancedExitNodes(r, tunnel, exitHost);
          if (!exitHost || exitNodes.length === 0) return null;
          chainHops.push({
            name: `hop-tunnel-${r.id}-exit`,
            ...(exitNodes.length > 1 ? { selector: gostExitSelector((tunnel as any).loadBalanceStrategy) } : {}),
            nodes: exitNodes,
          });
          if (chainHops.length === 0) return null;
          routeParts.push(`exit#${Number(exitHop.hostId)}@${exitNodes.map((node: any) => node.addr).join(",")}`);
          const route = routeParts.join(" -> ");
          const routeKey = `${tunnel.id}:${r.id}:${host.id}`;
          if (tunnelRouteLogCache.get(routeKey) !== route) {
            setBoundedMapValue(tunnelRouteLogCache, routeKey, route, AGENT_DYNAMIC_CACHE_MAX);
            appendPanelLog("info", `[TunnelRoute] gost multi-hop tunnel=${tunnel.id} rule=${r.id} host=${host.id} proxyEntrySend=${proxyProtocolEnabled(r, "entrySend")} route=${route}`);
          }
          return { name: `chain-tunnel-${r.id}`, hops: chainHops };
        }
        const firstExitEndpoint = tunnelExitEndpointsForRule(r, tunnel)[0];
        const chainTargetAddr = useMultiHopEntry
          ? endpointHostPort("127.0.0.1", firstHop.listenPort)
          : endpointHostPort(tunnelExitHost, firstExitEndpoint?.listenPort || 0);
        const chainNodeName = useMultiHopEntry ? `mhop-entry-${r.id}` : `exit-${r.id}`;
        const exitNodes = !useMultiHopEntry ? await buildLoadBalancedExitNodes(r, tunnel) : [];
        return {
          name: `chain-tunnel-${r.id}`,
          hops: [{
            name: `hop-tunnel-${r.id}`,
            ...(exitNodes.length > 1 ? { selector: gostExitSelector((tunnel as any).loadBalanceStrategy) } : {}),
            nodes: useMultiHopEntry ? [gostTunnelNode(
              chainNodeName,
              chainTargetAddr,
              "tcp",
              tunnel,
            )] : exitNodes,
          }],
        };
    };
    // Windows uses the built-in Go proxy. The full snapshot is authoritative,
    // including an empty array. Never send shell actions or systemd units.
    if (req.body?.agentPlatform === "windows") {
      const version = req.body.windowsRuntimeVersion;
      if (version !== 1 && version !== 2 && version !== 3) {
        res.status(409).json({ error: "Unsupported Windows runtime version" });
        return;
      }
      const live = new Map((localRuntimeState.state?.rules ?? []).map(item => [Number(item.ruleId), item]));
      const modes = await db.getForwardGroupModesByIds(agentHostRules.map(rule => Number(rule.forwardGroupId)));
      const chains = new Set(modes.filter(group => group.groupMode === "chain").map(group => group.id));
      const incompatibility = (tunnel: any) => version < 2
        ? "请更新 Windows Agent 以使用隧道"
        : windowsTunnelError(tunnel, (tunnelHopsByTunnelId.get(Number(tunnel.id))?.length ?? 0) >= 3, version);
      const windowsLink = async (tunnel: any, rule?: any, sourcePort = 0, hopIndex = -1) => {
        const tunnelId = Number(tunnel.id);
        const hops = tunnelHopsByTunnelId.get(tunnelId) || [];
        const wireGuard = isForwardXWireGuardV2(tunnel) ? await getCurrentHostForwardXWireGuardPlan(tunnel) : undefined;
        if (wireGuard === null) return null;
        if (isGostTunnelMode(tunnel)) {
          const mode = gostTunnelTransportType(tunnel.mode);
          const relayInput = { tunnelId, secretSeed: tunnelSecretSeed(tunnel) };
          if (isReverseTunnel(tunnel)) {
            if (!tunnel.secret || (mode !== "tcp" && (!tunnel.reverseCertPem || !tunnel.reverseKeyPem))) return null;
            const entry = isCurrentHostTunnelEntry(tunnel);
            const hostName = entry ? "127.0.0.1" : await reverseTunnelEntryAddress(tunnel);
            if (!hostName) return null;
            const routes = [];
            const list = rule ? [rule] : entry ? [] : tunnelExitRules.filter(r => Number(r.tunnelId) === tunnelId);
            for (const r of list) {
              for (const protocol of tunnelForwardProtos(r.protocol)) {
                const id = reverseGostRoute(tunnel, `rule-${r.id}-${protocol}`).id;
                routes.push({ id, protocol, target: entry ? undefined : await gostTunnelExitTargetAddr(r,tunnel) });
              }
            }
            return { gost: { mode, auth: reverseGostAuth(tunnel), udp: buildGostRuleListener("udp").metadata,
              reverse: {
                entry, endpoint: endpointHostPort(hostName, tunnel.reverseListenPort), routes,
                health: reverseGostRoute(tunnel, "health").id,
                certificate: !rule && mode !== "tcp" ? tunnel.reverseCertPem : undefined,
                privateKey: entry && !rule && mode !== "tcp" ? tunnel.reverseKeyPem : undefined,
              },
            } };
          }
          if (!rule) {
            const relay = hopIndex >= 0 && hopIndex < hops.length - 1
              ? planGostTunnelHopRelay(relayInput) : planGostTunnelExitRelay(relayInput);
            return { gost: { mode: hopIndex === 0 ? "tcp" : mode, auth: relay.auth } };
          }
          const chain = await buildGostEntryChain(rule);
          if (!chain || !chain.hops.length) return null;
          const destination = chain.hops[0].nodes[0];
          if (!destination) return null;
          return { gost: { mode, auth: planGostTunnelExitRelay(relayInput).auth, address: destination.addr,
            hops: version >= 3 ? chain.hops : undefined,
            target: await gostTunnelExitTargetAddr(rule,tunnel), udp: buildGostRuleListener("udp").metadata } };
        }
        if (!isForwardXTunnel(tunnel)) return null;
        const key = tunnelSecretSeed(tunnel);
        const base = { tunnelId, dnsGeneration: tunnelDnsGeneration(tunnel) };
        if (isReverseTunnel(tunnel) && !wireGuard) {
          const reverseConnectHost = await reverseTunnelEntryAddress(tunnel);
          if (!reverseConnectHost || !tunnel.reverseListenPort || !key) return null;
          const reverseRule = (r: any) => ({
            role: "entry", ruleId: Number(r.id), tunnelId, reverse: true, key,
            targetIp: processTarget(r), targetPort: Number(r.targetPort), protocol: normalizeForwardRuleProtocol(r.protocol),
          });
          const fxp = await applyForwardXTransport(rule ? {
            ...base, ...reverseRule(rule), reverseConnectHost, reverseListenPort: Number(tunnel.reverseListenPort),
          } : {
            ...base, role: "reverse-exit", reverse: true, ruleId: 0, key,
            reverseConnectHost, reverseConnectPort: Number(tunnel.reverseListenPort),
            entries: agentAllRules.filter(r => Number(r.tunnelId) === tunnelId && r.forwardType === "gost"
              && runtimeBool(r.isEnabled) && !runtimeBool(r.pendingDelete)
              && isRuleProtocolEnabled(forwardProtocolSettings, r, tunnel)).map(reverseRule),
          },tunnel);
          return fxp ? { fxp } : null;
        }
        if (!rule && hopIndex > 0) {
          const fxp = await buildForwardXHopSpec(tunnel, hops, hopIndex, "apply");
          if (!fxp) return null;
          if (hopIndex === hops.length - 1) fxp.udpTargets = forwardXUDPTargets(tunnel);
          return { fxp, wireGuard };
        }
        const routes = rule ? await forwardXEntryRoutes(rule,tunnel) : [];
        const route = routes[0];
        if (rule && !route) return null;
        const proxy = rule && effectiveTunnelProxyProtocolOptions({
          entryReceive: proxyProtocolEnabled(rule,"entryReceive"), entrySend: proxyProtocolEnabled(rule,"entrySend"),
          exitReceive: proxyProtocolEnabled(rule,"exitReceive"), exitSend: proxyProtocolEnabled(rule,"exitSend"),
          version: proxyProtocolVersion(rule),
        });
        const fxp = await applyForwardXTransport({
          ...base,
          ...(route ? {
            role:"entry", ruleId:Number(rule.id), protocol:normalizeForwardRuleProtocol(rule.protocol),
            exitHost: route.host, exitPort:route.port, exitPeerId:wireGuard ? String(route.hostId) : undefined,
            exitStrategy: isTunnelRelayFailover(tunnel, hops) ? "fallback" : forwardXExitStrategy(tunnel.loadBalanceStrategy),
            exits: routes.map(r => ({ host: r.host, port: r.port, key: r.key, peerId: wireGuard ? String(r.hostId) : undefined })),
            targetIp:processTarget(rule), targetPort:Number(rule.targetPort), key:route.key,
            proxyProtocolExitReceive:proxy.exitReceive, proxyProtocolExitSend:proxy.exitSend, proxyProtocolVersion:proxy.version,
          } : {
            role:"exit", ruleId:0, protocol:"both", listenPort:sourcePort,
            key, udpTargets:forwardXUDPTargets(tunnel),
          }),
        },tunnel);
        return fxp ? {fxp,wireGuard} : null;
      };
      const nativeRules = await Promise.all(agentHostRules.map(async rule => {
        const id = Number(rule.id);
        const local = live.get(id);
        const tunnel = tunnelForRule(rule);
        const enabled = runtimeBool(rule.isEnabled) && !runtimeBool(rule.pendingDelete)
          && (!rule.tunnelId || (!!tunnel && runtimeBool(tunnel.isEnabled) && isCurrentHostTunnelEntry(tunnel)))
          && isRuleProtocolEnabled(forwardProtocolSettings, rule, tunnel);
        const account = userAccessLimits(Number(rule.userId));
        let unsupported = !enabled ? "" : windowsRuleError(rule, chains.has(Number(rule.forwardGroupId))) || (tunnel && incompatibility(tunnel)) || "";
        const link = enabled && tunnel && !unsupported ? await windowsLink(tunnel,rule) : undefined;
        if (link === null) unsupported = "Windows 隧道端点配置尚未就绪";
        return {
          sourceHash: tunnel?.loadBalanceStrategy === "ip_hash",
          tunnelId:Number(rule.tunnelId || 0), link, ruleId: id, userId: Number(rule.userId), scopeId: Number(rule.forwardGroupRuleId || id),
          op: enabled ? "apply" : "remove", statusType: "rule", forwardType: "guard",
          listenPort: Number(rule.sourcePort), sourcePort: Number(rule.sourcePort),
          bindAddress: guardBindAddress(rule.listenFamily), protocol: normalizeForwardRuleProtocol(rule.protocol),
          targetIp: String(processTarget(rule) || "").replace(/^\[|\]$/g, ""), targetPort: Number(rule.targetPort),
          policy: protocolPolicyFromHost(host), proxyProtocolReceive: proxyProtocolEnabled(rule, "receive"),
          proxyProtocolSend: proxyProtocolEnabled(rule, "send"), proxyProtocolVersion: proxyProtocolVersion(rule),
          ...ruleRateLimits(rule,tunnel), maxIPs: Number(rule.maxIPs || 0), maxConnections: Number(rule.maxConnections || 0),
          accountIPs: account.maxIPs, accountConnections: account.maxConnections, unsupported,
          running: enabled ? !!local?.ready && runtimeBool(rule.isRunning) && !unsupported
            : !!local || runtimeBool(rule.pendingDelete) || runtimeBool(rule.isRunning),
        };
      }));
      const exits = [];
      const bridges = [];
      // WireGuard latency probes use the user-space network even when no
      // forwarding listener has been assigned to the tunnel yet.
      const probePeers = [];
      const activeEntries = new Set(nativeRules.filter(rule => rule.link).map(rule => rule.tunnelId));
      for (const tunnel of hostTunnels as any[]) {
        if (isCurrentHostTunnelEntry(tunnel) && isForwardXWireGuardV2(tunnel)
            && !activeEntries.has(Number(tunnel.id)) && runtimeBool(tunnel.isEnabled)
            && isTunnelProtocolEnabled(forwardProtocolSettings, tunnel) && !incompatibility(tunnel)) {
          const plan = await getCurrentHostForwardXWireGuardPlan(tunnel);
          if (plan) probePeers.push(plan);
        }
        const tunnelId = Number(tunnel.id);
        const hops = tunnelHopsByTunnelId.get(tunnelId) || [];
        const index = hops.findIndex((hop: any) => Number(hop.hostId) === Number(host.id));
        const extra = (tunnelExitNodesByTunnelId.get(tunnelId) || [])
          .find((node: any) => runtimeBool(node.isEnabled,true) && Number(node.hostId) === Number(host.id));
        const reverse = isReverseTunnel(tunnel) && !isForwardXWireGuardV2(tunnel);
        const entryService = (reverse && isGostTunnelMode(tunnel) && isCurrentHostTunnelEntry(tunnel))
          || (index === 0 && hops.length >= 3);
        if (!entryService && index < 1 && !extra && Number(tunnel.exitHostId) !== Number(host.id)) continue;
        const passive = entryService && isForwardXTunnel(tunnel);
        const sourcePort = reverse ? (entryService ? Number(tunnel.reverseListenPort) : 0)
          : Number((index >= 0 ? hops[index] : extra || tunnel).listenPort);
        const enabled = runtimeBool(tunnel.isEnabled) && isTunnelProtocolEnabled(forwardProtocolSettings,tunnel)
          && (!extra || normalizeExitGroupStrategy(tunnel.loadBalanceStrategy) !== "none");
        const error = enabled ? incompatibility(tunnel) : "";
        const link = enabled && !error && !passive ? await windowsLink(tunnel, undefined, sourcePort, index) : undefined;
        const local = localRuntimeState.state?.tunnels?.find(t => t.tunnelId === tunnelId && t.port === sourcePort);
        const ready = index >= 0 || extra || runtimeBool(tunnel.loadBalanceEnabled)
          ? isTunnelRuntimeHostReady(tunnelId,Number(host.id)) : runtimeBool(tunnel.isRunning);
        const available = passive || (reverse && !entryService && !sourcePort) || !!local?.ready;
        const endpoint = {
          tunnelId, ruleId:0, statusType:"tunnel", op:enabled ? "apply" : "remove", entryService, passive,
          forwardType: index >= 0 ? tunnelHopRuntimeForwardType(tunnel) : tunnelExitRuntimeForwardType(tunnel), sourcePort, link,
          unsupported:error || (link === null ? "Windows 隧道端点配置尚未就绪" : ""),
          running:enabled ? available && ready : !!local || ready,
        };
        exits.push({...endpoint, issuedAt:responseIssuedAt});
        if (!link || !isGostTunnelMode(tunnel)) continue;
        for (const rule of tunnelExitRules.filter((r:any)=>Number(r.tunnelId)===tunnelId)) {
          const policy=await tunnelProtocolPolicy(tunnel);
          const proxy=tunnelProxyProtocolPlan(rule);
          if (!shouldUseProtocolGuard(rule,policy) && !proxy.exitBridgeReceive && !proxy.exitBridgeSend) continue;
          bridges.push({ruleId:rule.id,tunnelId,listenPort:guardListenPort(rule),bindAddress:"127.0.0.1",
            targetIp:processTarget(rule),targetPort:rule.targetPort,protocol:normalizeForwardRuleProtocol(rule.protocol),
            policy,proxyProtocolReceive:!!proxy.exitBridgeReceive,proxyProtocolSend:!!proxy.exitBridgeSend,
            proxyProtocolVersion:proxyProtocolVersion(rule)});
        }
      }
      const stamps = resolveActionIssuedAts(Number(host.id), [...nativeRules,...exits], responseIssuedAt, configRevision);
      exits.forEach((endpoint,index) => {
        endpoint.issuedAt = stamps[nativeRules.length+index] || responseIssuedAt;
        agentStatusOrderGuard.expect(agentStatusOrderingKey(Number(host.id),endpoint),endpoint.issuedAt,responseIssuedAt);
      });
      const snapshot = nativeRules.map((rule, index) => {
        const issuedAt = stamps[index] || responseIssuedAt;
        agentStatusOrderGuard.expect(agentStatusOrderingKey(Number(host.id), rule), issuedAt, responseIssuedAt);
        return { ...rule, issuedAt };
      });
      const expected = snapshot.filter(rule => rule.op === "apply");
      const ready = expected.filter(rule => rule.running).length;
      const pending = expected.length - ready + snapshot.filter(rule => rule.op === "remove" && rule.running).length;
      if (previousHost.agentPendingActions !== pending || previousHost.agentReadyRules !== ready ||
          previousHost.agentExpectedRules !== expected.length || recoveryTriggered || (!pending && previousHost.agentRecoveryStartedAt && !previousHost.agentRecoveryCompletedAt)) {
        await db.updateHostHeartbeat(host.id, { agentPendingActions: pending, agentReadyRules: ready,
          agentExpectedRules: expected.length, agentRecoveryProgressAt: new Date(),
          agentRecoveryExpected: expected.length, agentRecoveryReady: ready,
          ...(!pending ? { agentRecoveryCompletedAt: new Date() } : {}),
        } as any);
      }
      const selfTests = [];
      for (const test of await db.getPendingForwardTestsByHost(host.id)) {
        if (!await db.markForwardTestRunning(test.id)) continue;
        const meta = parseSelfTestMeta((test as any).requestMessage ?? test.message);
        const probe = buildMetaAgentSelfTestPayload(test, meta) || await pendingRuleSelfTest(test);
        if (probe) selfTests.push(withReverseProbe(probe));
      }
      const { panelMigration, panelUrl } = await heartbeatUpgrade(host, agentVersion, responseIssuedAt);
      const forceTcping = hasHostTcpingRequest(host.id);
      if (forceTcping) clearHostTcpingRequest(host.id);
      res.json({
        success: true, windowsRuntime: { version, rules: snapshot, exits, bridges, probePeers }, panelMigration, panelUrl,
        actions: [], selfTests, tunnelProbes, hostProbeServices: await db.getHostProbeTasksForHost(host.id),
        runningRules: expected.filter(rule => !rule.unsupported).map(({ruleId, sourcePort, targetIp, targetPort, protocol, forwardType}) =>
          ({ruleId, sourcePort, targetIp, targetPort, protocol, forwardType})),
        forceTcping, linkSpeedTasks: takeLinkSpeedTasks(host.id), streamUnlockTests: takeStreamUnlockAgentTasks(host.id),
        trafficReportInterval: isHostMetricsWatching(host.id) ? 10 : 30,
      });
      return;
    }

    const gostServiceConfig = (await Promise.all(gostRules
      .map(async (r: any) => {
        const useRuleGuard = await shouldUseRuleGuard(r);
        const tunnel = (r as any).tunnelId ? tunnelById.get((r as any).tunnelId) as any : null;
        if (tunnel && !isGostTunnelMode(tunnel)) return [];
        const protos = tunnel ? tunnelForwardProtos(r.protocol) : forwardRuleProtocols(r.protocol);
        return Promise.all(protos.map(async (proto) => {
          const tunnelHops = tunnel ? tunnelHopsByTunnelId.get(Number(tunnel.id)) : null;
          const firstHop = Array.isArray(tunnelHops) && tunnelHops.length >= 2 ? (tunnelHops[0] as any) : null;
          const isMultiHopTunnel = Array.isArray(tunnelHops) && tunnelHops.length >= 3;
          const useMultiHopEntry =
            isMultiHopTunnel
            && isCurrentHostTunnelEntry(tunnel);
          const relayFailover = useMultiHopEntry && isTunnelRelayFailover(tunnel, tunnelHops);
          const exitCandidateCount = tunnel ? tunnelExitEndpointsForRule(r, tunnel).length : 0;
          const routeRetries = Math.max(
            relayFailover ? tunnelRelayCandidates(tunnelHops as any[]).length - 1 : 0,
            exitCandidateCount - 1,
          );
          // Every multi-exit strategy must fail over promptly when a node is
          // blackholed.  The selector already retries the remaining nodes;
          // leaving the default dial timeout here makes round-robin/random/
          // hash wait on the dead endpoint before that retry can happen.
          const fastFailover = shouldUseFastTunnelFailover(exitCandidateCount, relayFailover);
          const tunnelExitHost = tunnel ? tunnelExitEndpointById.get(tunnel.id)?.host : "";
          const tunnelProxyPlan = tunnel ? tunnelProxyProtocolPlan(r) : null;
          const protocolPlan = tunnel ? planGostTunnelRuleProtocol({
            protocol: r.protocol,
            tunnelId: Number(tunnel.id),
            ruleId: Number(r.id),
            secretSeed: tunnelSecretSeed(tunnel),
          }) : null;
          const handlerProxyMetadata = proto === "tcp"
            ? (tunnel ? tunnelProxyPlan?.entryHandler : maybeProxyProtocolMetadata(r, "send"))
            : undefined;
          const serviceListenPort = useRuleGuard && !tunnel ? guardBackendPort(r) : Number(r.sourcePort);
          const service: any = {
            name: `fwx-${r.id}-${proto}`,
            addr: useRuleGuard && !tunnel ? `127.0.0.1:${serviceListenPort}` : `:${serviceListenPort}`,
            handler: tunnel
              ? {
                  type: proto,
                  chain: isReverseTunnel(tunnel) ? `chain-tunnel-${r.id}-${proto}` : `chain-tunnel-${r.id}`,
                  ...(routeRetries > 0 ? { retries: routeRetries } : {}),
                  ...(handlerProxyMetadata ? { metadata: handlerProxyMetadata } : {}),
                }
              : { type: proto, ...(handlerProxyMetadata ? { metadata: handlerProxyMetadata } : {}) },
            listener: buildGostRuleListener(proto),
          };
          if (proto === "tcp" && tunnelProxyPlan?.entryListener) {
            service.metadata = tunnelProxyPlan.entryListener;
          } else if (proto === "tcp" && !tunnel && proxyProtocolEnabled(r, "receive")) {
            service.metadata = maybeProxyProtocolMetadata(r, "receive");
          } else if (proto === "tcp" && useRuleGuard && proxyProtocolEnabled(r, "send")) {
            service.metadata = gostProxyProtocolMetadata(proxyProtocolVersion(r));
          }
          if (fastFailover) {
            service.metadata = { ...(service.metadata || {}), dialTimeout: "3s" };
          }
          // Private local API counters provide per-rule payload statistics. Only
          // business entry listeners are counted, never tunnel hops or exits.
          service.metadata = { ...(service.metadata || {}), enableStats: true, "observer.resetTraffic": false };
          if (!tunnel) {
            service.forwarder = {
              nodes: [{
                name: `target-${r.id}`,
                addr: failoverTargetAddr(r),
                connector: { type: proto },
                dialer: { type: proto },
              }],
            };
          } else if (isReverseTunnel(tunnel)) {
            // The exit registration owns the business target. This local
            // destination is only a placeholder for GOST's CONNECT request.
            service.forwarder = { nodes: [{ name: `target-${r.id}`, addr: "127.0.0.1:1" }] };
          } else if (!useMultiHopEntry && (!tunnelExitHost || tunnelExitEndpointsForRule(r, tunnel).length === 0)) {
            return null;
          } else if (useMultiHopEntry || protocolPlan?.entryNeedsTarget) {
            service.forwarder = {
              nodes: [{
                name: `target-${r.id}`,
                addr: protocolPlan?.entryNeedsTarget
                  ? await gostTunnelExitTargetAddr(r, tunnel)
                  : failoverTargetAddr(r),
                connector: { type: proto },
                dialer: { type: proto },
              }],
            };
          }
          return applyGostLimiter(service, r, tunnel);
        }));
      })))
      .flat()
      .filter(Boolean);
    const tunnelGostChains = (await Promise.all(gostRules
      .filter((r: any) => runtimeBool(r.isEnabled) && r.forwardType === "gost" && r.tunnelId)
      .map(buildGostEntryChain))).filter(Boolean);
    const gostChains = [...tunnelGostChains];
    const gostManagedConfigs: any[] = [];
    for (const tunnel of hostTunnels as any[]) {
      if (!isReverseTunnel(tunnel) || !isGostTunnelMode(tunnel) || !runtimeBool(tunnel.isEnabled)
        || !isTunnelProtocolEnabled(forwardProtocolSettings, tunnel)
        || !tunnel.secret
        || (tunnel.mode !== "tcp" && (!tunnel.reverseCertPem || !tunnel.reverseKeyPem))) continue;
      const entry = Number(host.id) === Number(tunnel.entryHostId);
      const exit = Number(host.id) === Number(tunnel.exitHostId);
      if (!entry && !exit) continue;
      const files = reverseGostCertificatePaths(RUNTIME_CONFIG_DIR, Number(tunnel.id));
      const addPem = (path: string, pem: string) => gostManagedConfigs.push({
        path, contentBase64: Buffer.from(pem, "utf8").toString("base64"), format: "text", mode: 0o600,
      });
      if (tunnel.reverseCertPem) addPem(files.certFile, tunnel.reverseCertPem);
      if (entry) {
        if (tunnel.reverseKeyPem) addPem(files.keyFile, tunnel.reverseKeyPem);
        gostServiceConfig.push(reverseGostListener(tunnel, files));
        const localEndpoint = endpointHostPort("127.0.0.1", tunnel.reverseListenPort);
        for (const rule of gostRules) {
          if (Number(rule.tunnelId) !== Number(tunnel.id)) continue;
          for (const proto of tunnelForwardProtos(rule.protocol)) {
            const route = `rule-${rule.id}-${proto}`;
            gostChains.push(reverseGostChain(tunnel, `chain-tunnel-${rule.id}-${proto}`, route, localEndpoint, files.certFile));
          }
        }
      }
      if (exit) {
        const entryAddress = await reverseTunnelEntryAddress(tunnel);
        if (!entryAddress) continue;
        const endpoint = endpointHostPort(entryAddress, tunnel.reverseListenPort);
        const healthChain = `chain-reverse-${tunnel.id}-health`;
        gostChains.push(reverseGostChain(tunnel, healthChain, "health", endpoint, files.certFile));
        gostServiceConfig.push(reverseGostHealthExit(tunnel, healthChain));
        const addExit = (route: string, proto: "tcp" | "udp", target: string) => {
          const chain = `chain-reverse-${tunnel.id}-${route}`;
          gostChains.push(reverseGostChain(tunnel, chain, route, endpoint, files.certFile));
          gostServiceConfig.push(reverseGostExit(tunnel, route, chain, proto, target));
        };
        for (const rule of tunnelExitRules) {
          if (Number(rule.tunnelId) !== Number(tunnel.id)) continue;
          for (const proto of tunnelForwardProtos(rule.protocol)) {
            addExit(`rule-${rule.id}-${proto}`, proto, await gostTunnelExitTargetAddr(rule, tunnel));
          }
        }
      }
    }
    const buildGostReloadCmds = () => {
      const encodedConfig = Buffer.from(JSON.stringify({ services: gostServiceConfig, chains: gostChains, limiters: gostRateLimiters, api: gostRuntimeApiConfig(gostServiceName) }, null, 2), "utf8").toString("base64");
      gostManagedConfigs.push({
        path: RUNTIME_CONFIG_PATH,
        contentBase64: encodedConfig,
        format: "json",
        serviceName: gostServiceName,
      });
      const proxyDebugCmds = VERBOSE_AGENT_ACTIONS ? gostRules
        .filter((rule: any) => rule && Number(rule.tunnelId || 0) > 0 && (
          proxyProtocolEnabled(rule, "entryReceive") ||
          proxyProtocolEnabled(rule, "entrySend") ||
          proxyProtocolEnabled(rule, "exitReceive") ||
          proxyProtocolEnabled(rule, "exitSend")
        ))
        .map((rule: any) => buildProxyRuleDebugCmd("entry", rule, {
          chain: `chain-tunnel-${Number(rule.id || 0)}`,
        })) : [];
      const cmds = [
        `mkdir -p ${shQuote(RUNTIME_CONFIG_DIR)}`,
        `mkdir -p ${shQuote(GOST_API_DIR)} && chmod 700 ${shQuote(GOST_API_DIR)}`,
        ...proxyDebugCmds,
      ];
      if (gostServiceConfig.length > 0) {
        cmds.unshift(ensureRuntimeBinaryCmd());
        cmds.push(writeGostRuntimeServiceCmd(gostServiceName, RUNTIME_BIN, RUNTIME_CONFIG_PATH), stopManagedServiceCmd(LEGACY_GOST_SERVICE_NAME));
        if (anyTunnelDnsRefresh(hostTunnels as any[])) {
          cmds.push(dnsRuntimeRefreshCmd("gost"), `rm -f ${shQuote(`${RUNTIME_CONFIG_PATH}.sha256`)} 2>/dev/null || true`);
        }
        cmds.push(syncGostServiceIfConfigChangedCmd(gostServiceName, RUNTIME_CONFIG_PATH));
      } else {
        cmds.push(stopManagedServicesCmd(LEGACY_GOST_SERVICE_NAME, gostServiceName));
      }
      return cmds;
    };
    // A stable authenticated Relay listens even while the tunnel has no rules.
    // Adding/deleting a rule changes only entry services/chains, never this exit.
    const sharedGostExitPlans = planGostTunnelProbeListeners(
      Number(host.id),
      (hostTunnels as any[]).filter((tunnel) => !isReverseTunnel(tunnel)).map((tunnel: any) => ({
        ...tunnel, protocolEnabled: isTunnelProtocolEnabled(forwardProtocolSettings, tunnel),
      })),
      tunnelExitNodesByTunnelId,
      new Set(),
    );
    const sharedGostExitServices = sharedGostExitPlans.map((endpoint) => ({
      name: `fwx-tunnel-exit-${endpoint.tunnelId}-${endpoint.listenPort}`,
      addr: `:${endpoint.listenPort}`,
      handler: planGostTunnelExitRelay({
        tunnelId: endpoint.tunnelId,
        secretSeed: tunnelSecretSeed(tunnelById.get(endpoint.tunnelId)),
      }),
      listener: { type: gostTunnelTransportType(endpoint.mode) },
    }));
    const buildTunnelReloadCmds = async () => {
      const multiHopRelayServices = await Promise.all((hostTunnels as any[]).map(async (tunnel: any) => {
        if (!tunnel || !runtimeBool(tunnel.isEnabled) || !isGostTunnelMode(tunnel) || !isTunnelProtocolEnabled(forwardProtocolSettings, tunnel)) return null;
        const hops = tunnelHopsByTunnelId.get(Number(tunnel.id));
        if (!hops || hops.length < 2) return null;
        const hostIdx = hops.findIndex((hop: any) => Number(hop.hostId) === Number(host.id));
        if (hostIdx < 0 || hostIdx >= hops.length - 1) return null; // not in chain or exit hop
        const currentHop = hops[hostIdx] as any;
        return {
          name: `fwx-mhop-${tunnel.id}-${Number(currentHop.seq)}`,
          addr: `:${Number(currentHop.listenPort)}`,
          handler: planGostTunnelHopRelay({
            tunnelId: Number(tunnel.id),
            secretSeed: tunnelSecretSeed(tunnel),
          }),
          listener: {
            // Entry hop receives local plain TCP traffic; relays receive tunneled traffic.
            type: Number(currentHop.seq) === 0 ? "tcp" : gostTunnelTransportType(tunnel.mode),
          },
        };
      }));
      const services = [...sharedGostExitServices, ...multiHopRelayServices.filter(Boolean)];
      // Traffic and limits belong to per-rule entry listeners. A shared exit
      // port cannot be attributed to any single rule using packet counters.
      const proxyDebugCmds = VERBOSE_AGENT_ACTIONS ? tunnelExitRules.flatMap((rule: any) => {
        const tunnel = tunnelById.get(Number(rule.tunnelId)) as any;
        if (!tunnel || isForwardXTunnel(tunnel)) return [];
        if (
          !proxyProtocolEnabled(rule, "entryReceive") &&
          !proxyProtocolEnabled(rule, "entrySend") &&
          !proxyProtocolEnabled(rule, "exitReceive") &&
          !proxyProtocolEnabled(rule, "exitSend")
        ) return [];
        return currentHostTunnelExitPortsForRule(rule, tunnel).map((exitPort) => buildProxyRuleDebugCmd("exit", rule, {
          exitPort: Number(exitPort),
          listener: gostTunnelTransportType(tunnel.mode),
        }));
      }) : [];
      const encodedConfig = Buffer.from(JSON.stringify({ services, api: gostRuntimeApiConfig(TUNNEL_RUNTIME_SERVICE_NAME) }, null, 2), "utf8").toString("base64");
      gostManagedConfigs.push({
        path: TUNNEL_RUNTIME_CONFIG_PATH,
        contentBase64: encodedConfig,
        format: "json",
        serviceName: TUNNEL_RUNTIME_SERVICE_NAME,
      });
      const cmds = [
        `mkdir -p ${shQuote(RUNTIME_CONFIG_DIR)}`,
        `mkdir -p ${shQuote(GOST_API_DIR)} && chmod 700 ${shQuote(GOST_API_DIR)}`,
        ...proxyDebugCmds,
      ];
      if (services.length > 0) {
        cmds.unshift(ensureRuntimeBinaryCmd());
        cmds.push(writeGostRuntimeServiceCmd(TUNNEL_RUNTIME_SERVICE_NAME, RUNTIME_BIN, TUNNEL_RUNTIME_CONFIG_PATH), stopManagedServiceCmd(LEGACY_TUNNEL_SERVICE_NAME));
        if (anyTunnelDnsRefresh(hostTunnels as any[])) {
          cmds.push(dnsRuntimeRefreshCmd("gost-tunnel"), `rm -f ${shQuote(`${TUNNEL_RUNTIME_CONFIG_PATH}.sha256`)} 2>/dev/null || true`);
        }
        cmds.push(syncGostServiceIfConfigChangedCmd(TUNNEL_RUNTIME_SERVICE_NAME, TUNNEL_RUNTIME_CONFIG_PATH));
      } else {
        cmds.push(stopManagedServicesCmd(LEGACY_TUNNEL_SERVICE_NAME, TUNNEL_RUNTIME_SERVICE_NAME));
      }
      return cmds;
    };

    // 收集所有正在运行的规则的 port→ruleId 映射，用于 agent 重建映射文件
    const nginxEndpoint = (hostValue: unknown, portValue: unknown) => {
      const clean = cleanEndpointHost(hostValue);
      const port = Number(portValue) || 0;
      if (!clean || port <= 0 || port > 65535) return "";
      if (!isValidTargetHost(clean)) return "down";
      return isIpv6Literal(clean) ? `[${clean}]:${port}` : `${clean}:${port}`;
    };
    const nginxProtocolsForRule = (rule: any): Array<"tcp" | "udp"> => {
      return forwardRuleProtocols(rule?.protocol);
    };
    const nginxUpstreamBlock = (
      name: string,
      endpoints: Array<{ addr: string; primary?: boolean }>,
      strategyRaw?: unknown,
    ) => {
      const cleanEndpoints = endpoints.filter((endpoint) => endpoint.addr);
      if (cleanEndpoints.length === 0) return "";
      const strategy = cleanEndpoints.length > 1 ? String(strategyRaw || "round_robin") : "round_robin";
      const lines = [`  upstream ${name} {`];
      if (strategy === "random") lines.push("    random;");
      else if (strategy === "least_conn") lines.push("    least_conn;");
      else if (strategy === "ip_hash") lines.push("    hash $remote_addr consistent;");
      cleanEndpoints.forEach((endpoint, index) => {
        const backup = strategy === "fallback" && index > 0 ? " backup" : "";
        lines.push(endpoint.addr === "down"
          ? `    server 127.0.0.1:1${backup} down;`
          : `    server ${endpoint.addr} max_fails=2 fail_timeout=10s${backup};`);
      });
      lines.push("  }");
      return lines.join("\n");
    };
    const buildNginxPortCleanupCmds = (rule: any) => [
      `rm -f /var/lib/forwardx-agent/traffic_${Number(rule.sourcePort) || 0}.prev /var/lib/forwardx-agent/port_${Number(rule.sourcePort) || 0}.rule /var/lib/forwardx-agent/port_${Number(rule.sourcePort) || 0}.fwtype /var/lib/forwardx-agent/port_${Number(rule.sourcePort) || 0}.tunnel /var/lib/forwardx-agent/target_${Number(rule.sourcePort) || 0}.info 2>/dev/null || true`,
      ...buildCountingCleanupCmds(rule.sourcePort),
      ...buildAccessLimitCleanupCmds(rule.sourcePort, accessScopeForRule(rule)),
    ];
    const nginxRuntimeActiveCmd = () => (
      `if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then systemctl is-active --quiet ${shQuote(NGINX_SERVICE_NAME)}.service; ` +
      `elif command -v rc-service >/dev/null 2>&1; then rc-service ${shQuote(NGINX_SERVICE_NAME)} status >/dev/null 2>&1; ` +
      `elif [ -x /etc/init.d/${NGINX_SERVICE_NAME} ]; then /etc/init.d/${NGINX_SERVICE_NAME} status >/dev/null 2>&1; ` +
      `else pgrep -f '${NGINX_BIN}.*${NGINX_CONFIG_PATH}' >/dev/null 2>&1; fi`
    );
    const nginxConfigHashCmd = (configPath = NGINX_CONFIG_PATH) => {
      const config = shQuote(configPath);
      return `if command -v sha256sum >/dev/null 2>&1; then sha256sum ${config} 2>/dev/null | awk '{print "sha256:"$1}'; elif command -v cksum >/dev/null 2>&1; then cksum ${config} 2>/dev/null | awk '{print "cksum:"$1":"$2}'; else echo "mtime:$(wc -c < ${config} 2>/dev/null):$(date -r ${config} +%s 2>/dev/null)"; fi`;
    };
    const nginxRuntimeVerifyCmd = () => {
      const config = shQuote(NGINX_CONFIG_PATH);
      return `[ -s ${config} ] && (${nginxRuntimeActiveCmd()}) && new_hash=$(${nginxConfigHashCmd()}); old_hash=$(cat ${config}.sha256 2>/dev/null || true); [ -n "$new_hash" ] && [ "$new_hash" = "$old_hash" ]`;
    };
    const reloadNginxIfConfigChangedCmd = () => {
      const config = shQuote(NGINX_CONFIG_PATH);
      const active = nginxRuntimeActiveCmd();
      const start = startManagedServiceCmd(NGINX_SERVICE_NAME);
      const configHash = nginxConfigHashCmd();
      const reload = `${shQuote(NGINX_BIN)} -p ${shQuote(NGINX_CONFIG_DIR)} -c ${config} -s reload || { [ -s /run/forwardx-nginx.pid ] && kill -HUP "$(cat /run/forwardx-nginx.pid)" 2>/dev/null; }`;
      return `new_hash=$(${configHash}); old_hash=$(cat ${config}.sha256 2>/dev/null || true); if [ -z "$new_hash" ]; then echo "[service] ${NGINX_SERVICE_NAME} config hash failed"; exit 1; fi; if [ "$new_hash" != "$old_hash" ] || ! { ${active}; }; then if { ${active}; }; then ${reload} || { echo "[service] ${NGINX_SERVICE_NAME} reload failed"; exit 1; }; else ${start}; fi; printf '%s' "$new_hash" > ${config}.sha256; else echo "[service] ${NGINX_SERVICE_NAME} config unchanged"; fi`;
    };
    const buildNginxRuntimeSyncPlan = async () => {
      const startedAt = Date.now();
      const nginxManagedConfigs: any[] = [];
      const upstreams: string[] = [];
      const servers: string[] = [];
      const certFingerprints: string[] = [];
      const certKeys = new Set<string>();
      const activeCertPaths = new Set<string>();
      const countingCmds: string[] = [];
      const routeSummaries: string[] = [];
      const warnNginxRoute = (message: string) => {
        const key = `nginx:${Number(host.id)}:${message}`;
        if (tunnelRouteLogCache.get(key) === message) return;
        setBoundedMapValue(tunnelRouteLogCache, key, message, AGENT_DYNAMIC_CACHE_MAX);
        appendPanelLog("warn", message);
      };
      const logNginxRoute = (message: string) => {
        const key = `nginx:${Number(host.id)}:${message}`;
        if (tunnelRouteLogCache.get(key) === message) return;
        setBoundedMapValue(tunnelRouteLogCache, key, message, AGENT_DYNAMIC_CACHE_MAX);
        appendPanelLog("info", message);
      };
      const ensureNginxTunnelCert = (tunnel: any) => {
        const cert = buildNginxTunnelServerCertificate(tunnel);
        if (!cert) return null;
        activeCertPaths.add(cert.certPath);
        activeCertPaths.add(cert.keyPath);
        const key = `${cert.certPath}:${cert.keyPath}`;
        if (!certKeys.has(key)) {
          certKeys.add(key);
          certFingerprints.push(`# cert tunnel-${Number(tunnel?.id || 0)} ${cert.fingerprint}`);
          nginxManagedConfigs.push(
            {
              path: cert.certPath,
              contentBase64: Buffer.from(cert.certPem, "utf8").toString("base64"),
              format: "text",
              mode: 0o644,
            },
            {
              path: cert.keyPath,
              contentBase64: Buffer.from(cert.keyPem, "utf8").toString("base64"),
              format: "text",
              mode: 0o600,
            },
          );
        }
        return cert;
      };
      const addUpstreamServer = (name: string, endpoints: Array<{ addr: string; primary?: boolean }>, strategy?: unknown) => {
        const block = nginxUpstreamBlock(name, endpoints, strategy);
        if (!block) return false;
        upstreams.push(block);
        return true;
      };
      let tlsClientServers = 0;
      let tlsServerServers = 0;
      const addServer = (options: NginxStreamServerOptions) => {
        if (!options.listenPort || !options.upstream) return;
        if (options.sslClient && options.proto === "tcp") tlsClientServers += 1;
        if (options.sslServer && options.proto === "tcp") tlsServerServers += 1;
        servers.push(buildNginxStreamServerBlock(options));
      };

      for (const rule of agentHostRules as any[]) {
        if (!rule || chainPools.has(Number(rule.id)) || runtimeBool(rule.pendingDelete) || !runtimeBool(rule.isEnabled) || rule.forwardType !== "nginx") continue;
        if (!isRuleProtocolEnabled(forwardProtocolSettings, rule, null)) continue;
        const useRuleGuard = await shouldUseRuleGuard(rule);
        const listenPort = useRuleGuard ? guardBackendPort(rule) : Number(rule.sourcePort);
        for (const proto of nginxProtocolsForRule(rule)) {
          const upstream = `fwx_rule_${Number(rule.id)}_${proto}`;
          if (!addUpstreamServer(upstream, [{ addr: nginxEndpoint(processTarget(rule), rule.targetPort), primary: true }])) continue;
          routeSummaries.push(`rule=${rule.id} port=${Number(rule.sourcePort)} listen=${listenPort} proto=${proto} target=${processTarget(rule)}:${Number(rule.targetPort) || 0}`);
          addServer({
            name: `rule ${Number(rule.id)} ${proto}`,
            listenPort,
            proto,
            upstream,
            loopbackOnly: useRuleGuard,
            listenFamily:rule.listenFamily,
          });
        }
        countingCmds.push(...buildCountingChainCmds(rule.sourcePort, rule.targetIp, rule.targetPort, rule.protocol));
        countingCmds.push(...buildRuleAccessLimitCmds(rule));
      }

      for (const rule of agentHostRules as any[]) {
        if (!rule || runtimeBool(rule.pendingDelete) || !runtimeBool(rule.isEnabled) || rule.forwardType !== "gost" || !rule.tunnelId) continue;
        const tunnel = tunnelById.get(Number(rule.tunnelId)) as any;
        if (!tunnel || !runtimeBool(tunnel.isEnabled) || !isNginxTunnelMode(tunnel) || !isCurrentHostTunnelEntry(tunnel)) continue;
        if (!isTunnelProtocolEnabled(forwardProtocolSettings, tunnel) || !isRuleProtocolEnabled(forwardProtocolSettings, rule, tunnel)) continue;
        const tlsClient = buildNginxTunnelTlsClientOptions(tunnel);
        const endpoints: Array<{ addr: string; hostId: number }> = [];
        for (const endpoint of tunnelExitEndpointsForRule(rule, tunnel)) {
          const exitHost = endpoint.primary
            ? (tunnelExitEndpointById.get(tunnel.id)?.host || await tunnelExitHostAddress(tunnel))
            : await getExtraExitDialAddress(endpoint.node, tunnel);
          const addr = nginxEndpoint(exitHost, endpoint.listenPort);
          if (addr) {
            endpoints.push({ addr, hostId: endpoint.exitHostId });
            continue;
          }
          warnNginxRoute(`[NginxRuntime] missing endpoint host=${host.id} name=${String(host.name || "-")} tunnel=${tunnel.id} rule=${rule.id} exitHost=${endpoint.exitHostId} listenPort=${endpoint.listenPort || "-"} primary=${endpoint.primary}`);
        }
        if (endpoints.length === 0) {
          warnNginxRoute(`[NginxRuntime] skipped tunnel entry host=${host.id} name=${String(host.name || "-")} tunnel=${tunnel.id} rule=${rule.id} reason=no-endpoints`);
          continue;
        }
        const useRuleGuard = await shouldUseRuleGuard(rule);
        const listenPort = useRuleGuard ? guardBackendPort(rule) : Number(rule.sourcePort);
        const dialEndpoints = dialableTunnelExits(tunnel, endpoints, (exit) => exit.hostId);
        routeSummaries.push(`entry rule=${rule.id} tunnel=${tunnel.id} port=${Number(rule.sourcePort)} listen=${listenPort} endpoints=${dialEndpoints.map((item) => item.addr).join(",")}`);
        for (const proto of nginxProtocolsForRule(rule)) {
          const upstream = `fwx_tentry_${Number(rule.id)}_${proto}`;
          if (!addUpstreamServer(upstream, dialEndpoints, (tunnel as any).loadBalanceStrategy)) continue;
          addServer({
            name: `tunnel entry ${Number(tunnel.id)} rule ${Number(rule.id)} ${proto}`,
            listenPort,
            proto,
            upstream,
            loopbackOnly: useRuleGuard,
            sslClient: proto === "tcp" ? tlsClient : null,
          });
        }
        countingCmds.push(...buildCountingChainCmds(rule.sourcePort, rule.targetIp, rule.targetPort, rule.protocol));
        countingCmds.push(...buildRuleAccessLimitCmds(rule));
      }

      const nginxBusinessListenKeys = new Set<string>();
      for (const rule of nginxTunnelExitRules as any[]) {
        const tunnel = tunnelById.get(Number(rule.tunnelId)) as any;
        if (!tunnel || !isNginxTunnelMode(tunnel)) continue;
        const exitPorts = currentHostTunnelExitPortsForRule(rule, tunnel);
        if (exitPorts.length === 0) continue;
        let cert: ReturnType<typeof buildNginxTunnelServerCertificate> | null | undefined;
        for (const exitPort of exitPorts) {
          nginxBusinessListenKeys.add(`${Number(host.id)}:${Number(exitPort)}`);
          routeSummaries.push(`exit rule=${rule.id} tunnel=${tunnel.id} host=${Number(host.id)} listen=${Number(exitPort)} target=${processTarget(rule)}:${Number(rule.targetPort) || 0}`);
          for (const proto of nginxProtocolsForRule(rule)) {
            const upstream = `fwx_texit_${Number(tunnel.id)}_${Number(rule.id)}_${Number(exitPort)}_${proto}`;
            if (!addUpstreamServer(upstream, [{ addr: nginxEndpoint(processTarget(rule), rule.targetPort), primary: true }])) continue;
            if (proto === "tcp" && cert === undefined) cert = ensureNginxTunnelCert(tunnel);
            addServer({
              name: `tunnel exit ${Number(tunnel.id)} rule ${Number(rule.id)} port ${Number(exitPort)} ${proto}`,
              listenPort: Number(exitPort),
              proto,
              upstream,
              sslServer: proto === "tcp" && cert ? { certPath: cert.certPath, keyPath: cert.keyPath } : null,
            });
          }
          countingCmds.push(...buildCountingChainCmds(Number(exitPort), rule.targetIp, rule.targetPort, rule.protocol));
        }
      }

      for (const tunnel of hostTunnels as any[]) {
        if (!tunnel || !runtimeBool(tunnel.isEnabled) || !isNginxTunnelMode(tunnel) || !isTunnelProtocolEnabled(forwardProtocolSettings, tunnel)) continue;
        const probePorts: number[] = [];
        if (Number(tunnel.exitHostId) === Number(host.id)) probePorts.push(Number(tunnel.listenPort) || 0);
        for (const exitNode of tunnelExtraExitNodes(tunnel)) {
          if (Number((exitNode as any).hostId || 0) === Number(host.id)) probePorts.push(Number((exitNode as any).listenPort || 0));
        }
        const activeProbePorts = Array.from(new Set(probePorts.filter((port) => port > 0)));
        if (activeProbePorts.length === 0) continue;
        let cert: ReturnType<typeof buildNginxTunnelServerCertificate> | null | undefined;
        for (const listenPort of activeProbePorts) {
          if (nginxBusinessListenKeys.has(`${Number(host.id)}:${listenPort}`)) continue;
          const upstream = `fwx_tprobe_${Number(tunnel.id)}_${listenPort}`;
          if (!addUpstreamServer(upstream, [{ addr: "127.0.0.1:9", primary: true }])) continue;
          if (cert === undefined) cert = ensureNginxTunnelCert(tunnel);
          addServer({
            name: `tunnel probe ${Number(tunnel.id)} port ${listenPort}`,
            listenPort,
            proto: "tcp",
            upstream,
            sslServer: cert ? { certPath: cert.certPath, keyPath: cert.keyPath } : null,
          });
        }
      }

      const hasServers = servers.length > 0;
      const configSignature = crypto.createHash("sha256")
        .update(JSON.stringify({ hostId: Number(host.id), upstreams, servers, certFingerprints, counting: countingCmds.length }))
        .digest("hex");
      const previousSignature = nginxRuntimeLogCache.get(Number(host.id));
      if (previousSignature !== configSignature) {
        setBoundedMapValue(nginxRuntimeLogCache, Number(host.id), configSignature, AGENT_HOST_CACHE_MAX);
        logNginxRoute(`[NginxRuntime] host=${host.id} name=${String(host.name || "-")} servers=${servers.length} upstreams=${upstreams.length} tlsClients=${tlsClientServers} tlsServers=${tlsServerServers} certs=${certKeys.size} counting=${countingCmds.length} routes=${routeSummaries.length} elapsedMs=${Date.now() - startedAt}`);
        for (const summary of routeSummaries.slice(0, 20)) {
          logNginxRoute(`[NginxRuntime] host=${host.id} ${summary}`);
        }
        if (routeSummaries.length > 20) {
          logNginxRoute(`[NginxRuntime] host=${host.id} routeDetailsOmitted=${routeSummaries.length - 20}`);
        }
      }
      const config = buildNginxStreamConfig({ upstreams, servers, certFingerprints });
      const encodedConfig = Buffer.from(config, "utf8").toString("base64");
      const setupCmds = [
        `mkdir -p ${shQuote(NGINX_CONFIG_DIR)} ${shQuote(NGINX_CERT_DIR)} /var/log/forwardx-agent`,
        `modules_conf=${shQuote(`${NGINX_CONFIG_DIR}/modules.conf`)}; : > "$modules_conf"; for mod in /usr/lib/nginx/modules/ngx_stream_module.so /usr/lib64/nginx/modules/ngx_stream_module.so /usr/share/nginx/modules/ngx_stream_module.so modules/ngx_stream_module.so; do if [ -s "$mod" ]; then printf 'load_module %s;\\n' "$mod" > "$modules_conf"; break; fi; done`,
        buildNginxCertificateCleanupCmd(Array.from(activeCertPaths)),
      ];
      const cmds: string[] = [];
      if (hasServers) {
        nginxManagedConfigs.push({
          path: NGINX_CONFIG_PATH,
          contentBase64: encodedConfig,
          format: "text",
          mode: 0o644,
          validateCommand: `${shQuote(NGINX_BIN)} -p ${shQuote(NGINX_CONFIG_DIR)} -c {{path}} -t`,
          serviceName: NGINX_SERVICE_NAME,
        });
        // Legacy Agents keep hostnames in nginx.conf, so its file hash
        // alone cannot detect an upstream address change.
        const refreshUpstream = dnsChangedFor("nginx-upstream", 0);
        const forceReload = anyTunnelDnsRefresh(hostTunnels as any[])
          || (refreshUpstream && !Array.isArray(req.body?.nginxTargetIssues));
        const nginxApplyCmd = [
          writeManagedServiceCmd(NGINX_SERVICE_NAME, [
            "[Unit]",
            "Description=ForwardX managed Nginx stream runtime",
            "After=network.target",
            "",
            "[Service]",
            "Type=simple",
            `ExecStart=${NGINX_BIN} -p ${NGINX_CONFIG_DIR} -c ${NGINX_CONFIG_PATH} -g "daemon off;"`,
            `ExecReload=${NGINX_BIN} -p ${NGINX_CONFIG_DIR} -c ${NGINX_CONFIG_PATH} -s reload`,
            "Restart=always",
            "RestartSec=5",
            "LimitNOFILE=65535",
            "",
            "[Install]",
            "WantedBy=multi-user.target",
            "",
          ].join("\n")),
          ...(refreshUpstream || forceReload ? [dnsRuntimeRefreshCmd("nginx")] : []),
          ...(forceReload ? [`rm -f ${shQuote(`${NGINX_CONFIG_PATH}.sha256`)} 2>/dev/null || true`] : []),
          reloadNginxIfConfigChangedCmd(),
        ].filter(Boolean).map((cmd) => `(${cmd})`).join(" && ");
        cmds.push(nginxApplyCmd);
        cmds.push(...countingCmds);
        return {
          preCommands: [ensureNginxBinaryCmd(), ...setupCmds],
          commands: cmds,
          managedConfigs: nginxManagedConfigs,
        };
      }
      const retirementPlan = buildNginxRuntimeRetirementPlan();
      return {
        ...retirementPlan,
        commands: [...retirementPlan.commands, ...countingCmds],
      };
    };
    let nginxRuntimeSyncPlanPromise: ReturnType<typeof buildNginxRuntimeSyncPlan> | null = null;
    const getNginxRuntimeSyncPlan = () => {
      if (!nginxRuntimeSyncPlanPromise) {
        nginxRuntimeSyncPlanPromise = buildNginxRuntimeSyncPlan();
      }
      return nginxRuntimeSyncPlanPromise;
    };

    const buildGostRuntimeSyncCmds = async () => [
      tunnelRuntimeGenerationCmd(),
      ...buildGostReloadCmds(),
      ...await buildTunnelReloadCmds(),
    ].filter(Boolean);

    const ruleTrafficPort = (rule: any) => {
      const tunnel = rule.tunnelId ? tunnelById.get(rule.tunnelId) as any : null;
      return resolveRuleTrafficPortForHost({
        sourcePort: rule.sourcePort,
        usesTunnelRuntime: !!tunnel && (isGostTunnelMode(tunnel) || isNginxTunnelMode(tunnel)),
        isEntry: !!tunnel && isCurrentHostTunnelEntry(tunnel),
        exitPorts: tunnel ? currentHostTunnelExitPortsForRule(rule, tunnel) : [],
      });
    };
    const runningRules: { ruleId: number; tunnelId?: number; sourcePort: number; targetIp: string; targetPort: number; protocol: string; forwardType: string; failover?: any; forwardGroupHealth?: any }[] = [];
    const runningRuleSeen = new Set<string>();
    const guardRules: any[] = [];
    const addRunningRule = (rule: { ruleId: number; tunnelId?: number; sourcePort: number; targetIp: string; targetPort: number; protocol: string; forwardType: string; failover?: any; forwardGroupHealth?: any }) => {
      if (!rule.ruleId || !rule.sourcePort) return;
      const key = ruleRuntimeIdentityKey(rule.ruleId, rule.sourcePort, rule.protocol);
      if (runningRuleSeen.has(key)) return;
      runningRuleSeen.add(key);
      runningRules.push({
        ...rule,
        forwardGroupHealth: rule.forwardGroupHealth || forwardGroupHealthByRuleId.get(Number(rule.ruleId)),
      });
    };

    const isKernelForwardRule = (rule: any) => {
      const forwardType = String(rule?.forwardType || "").trim();
      return forwardType === "iptables" || forwardType === "nftables";
    };
    const buildDisabledRuleRemovalAction = async (rule: any) => {
      const tunnel = (rule as any).tunnelId ? tunnelById.get((rule as any).tunnelId) as any : null;
      if (rule.forwardType === "iptables") {
        const cmds: string[] = [
          ...buildNftTransitionCleanupCmds(rule),
          ...buildIptablesForwardCleanupCmds(rule),
          ...buildCountingCleanupCmds(rule.sourcePort),
          ...buildAccessLimitCleanupCmds(rule.sourcePort, accessScopeForRule(rule)),
        ];
        return {
          ruleId: rule.id,
          op: "remove",
          forwardType: rule.forwardType,
          sourcePort: rule.sourcePort,
          targetIp: rule.targetIp,
          targetPort: rule.targetPort,
          protocol: rule.protocol,
          commands: cmds,
        };
      }
      if (rule.forwardType === "nftables") {
        const cmds = [
          ...buildIptablesTransitionCleanupCmds(rule),
          ...buildNftCleanupCmds(rule, { removeStateFiles: false, cleanupConntrack: true }),
          ...buildManagedPortCleanupCmds(Number(rule.sourcePort), rule.protocol),
        ];
        cmds.push(...buildAccessLimitCleanupCmds(rule.sourcePort, accessScopeForRule(rule)));
        return {
          ruleId: rule.id,
          op: "remove",
          forwardType: rule.forwardType,
          sourcePort: rule.sourcePort,
          targetIp: rule.targetIp,
          targetPort: rule.targetPort,
          protocol: rule.protocol,
          commands: cmds,
        };
      }
      if (rule.forwardType === "realm") {
        const svcName = realmServiceNameForPort(rule.sourcePort, rule.protocol);
        const realmConfigPath = realmConfigPathForPort(rule.sourcePort, rule.protocol);
        return {
          ruleId: rule.id,
          op: "remove",
          forwardType: rule.forwardType,
          sourcePort: rule.sourcePort,
          targetIp: rule.targetIp,
          targetPort: rule.targetPort,
          protocol: rule.protocol,
          svcName,
          commands: [
            ...buildKernelForwardTransitionCleanupCmds(rule),
            removeManagedServiceCmd(svcName),
            killByPatternCmd(`[r]ealm .*${realmConfigPath}`),
            ...legacyRealmCleanupCmds(rule.sourcePort, rule.protocol),
            `rm -f ${shQuote(realmConfigPath)} ${shQuote(`${realmConfigPath}.sha256`)} 2>/dev/null || true`,
            ...cleanupGuardBackendCmds(rule),
            `rm -f /var/lib/forwardx-agent/traffic_${rule.sourcePort}.prev 2>/dev/null || true`,
            `rm -f /var/lib/forwardx-agent/port_${rule.sourcePort}.rule /var/lib/forwardx-agent/port_${rule.sourcePort}.tunnel 2>/dev/null || true`,
            ...buildCountingCleanupCmds(rule.sourcePort),
            ...buildAccessLimitCleanupCmds(rule.sourcePort, accessScopeForRule(rule)),
          ],
        };
      }
      if (rule.forwardType === "socat") {
        const removeCmds: string[] = [];
        if (normalizeForwardRuleProtocol(rule.protocol) === "both") {
          const svcTcp = `forwardx-socat-tcp-${rule.sourcePort}`;
          const svcUdp = `forwardx-socat-udp-${rule.sourcePort}`;
          removeCmds.push(removeManagedServicesCmd(svcTcp, svcUdp));
        } else {
          const svcName = socatServiceNameForPort(rule.sourcePort, rule.protocol);
          removeCmds.push(removeManagedServiceCmd(svcName));
          removeCmds.push(...legacySocatCleanupCmds(rule.sourcePort, rule.protocol));
        }
        removeCmds.push(socatKillByProtocolCmd(rule.sourcePort, rule.protocol));
        removeCmds.push(...buildKernelForwardTransitionCleanupCmds(rule));
        removeCmds.push(...cleanupGuardBackendCmds(rule));
        removeCmds.push(`rm -f /var/lib/forwardx-agent/traffic_${rule.sourcePort}.prev 2>/dev/null || true`);
        removeCmds.push(`rm -f /var/lib/forwardx-agent/port_${rule.sourcePort}.rule /var/lib/forwardx-agent/port_${rule.sourcePort}.tunnel 2>/dev/null || true`);
        removeCmds.push(...buildCountingCleanupCmds(rule.sourcePort));
        removeCmds.push(...buildAccessLimitCleanupCmds(rule.sourcePort, accessScopeForRule(rule)));
        return {
          ruleId: rule.id,
          op: "remove",
          forwardType: rule.forwardType,
          sourcePort: rule.sourcePort,
          targetIp: rule.targetIp,
          targetPort: rule.targetPort,
          protocol: rule.protocol,
          commands: removeCmds,
        };
      }
      if (rule.forwardType === "nginx") {
        return {
          ruleId: rule.id,
          op: "remove",
          forwardType: rule.forwardType,
          sourcePort: rule.sourcePort,
          targetIp: rule.targetIp,
          targetPort: rule.targetPort,
          protocol: rule.protocol,
          commands: [
            ...buildKernelForwardTransitionCleanupCmds(rule),
            ...buildNginxPortCleanupCmds(rule),
            ...cleanupGuardBackendCmds(rule),
          ],
        };
      }
      if (rule.forwardType === "gost") {
        if (tunnel && isNginxTunnelMode(tunnel)) {
          return {
            ruleId: rule.id,
            tunnelId: tunnel.id,
            statusType: "rule",
            op: "remove",
            forwardType: "nginx-tunnel",
            sourcePort: rule.sourcePort,
            targetIp: rule.targetIp,
            targetPort: rule.targetPort,
            protocol: rule.protocol,
            commands: [
              ...buildKernelForwardTransitionCleanupCmds(rule),
              ...buildNginxPortCleanupCmds(rule),
              ...cleanupGuardBackendCmds(rule),
            ],
          };
        }
        const fxpRemoveKey = tunnel && isForwardXTunnel(tunnel)
          ? (await forwardXEntryRoute(tunnel)).key
          : "";
        return {
          tunnelId: tunnel ? tunnel.id : 0,
          statusType: tunnel ? "rule" : undefined,
          ruleId: rule.id,
          op: "remove",
          forwardType: rule.forwardType,
          sourcePort: rule.sourcePort,
          targetIp: rule.targetIp,
          targetPort: rule.targetPort,
          protocol: rule.protocol,
          commands: [
            ...buildKernelForwardTransitionCleanupCmds(rule),
            ...buildManagedPortCleanupCmds(rule.sourcePort, rule.protocol),
            ...cleanupGuardBackendCmds(rule),
          ],
          fxp: tunnel && isForwardXTunnel(tunnel) ? {
            role: "entry",
            transportVersion: forwardXTransportVersionForTunnel(tunnel),
            tunnelId: tunnel.id,
            ruleId: rule.id,
            listenPort: rule.sourcePort,
            protocol: rule.protocol,
            key: fxpRemoveKey || tunnelSecretSeed(tunnel),
          } : undefined,
        };
      }
      return null;
    };

    const reportedRuntimeState = localRuntimeState.state;
    const hasReportedRuntimeState = !!reportedRuntimeState;
    const reportedLocalRules = Array.isArray(reportedRuntimeState?.rules) ? reportedRuntimeState.rules : [];
    const localRulesByPort = new Map<number, AgentLocalRuntimeRuleState>();
    const localTunnelsByPort = new Map<number, AgentLocalRuntimeTunnelState>();
    const protectedRuleRemoveActionKeys = new Set<string>();
    for (const item of reportedLocalRules) {
      const port = Number(item.port || 0);
      if (port > 0 && !localRulesByPort.has(port)) localRulesByPort.set(port, item);
    }
    for (const item of reportedRuntimeState?.tunnels || []) {
      if (Number(item.port) > 0) localTunnelsByPort.set(Number(item.port), item);
    }
    const reportedRuntimeServices = reportedRuntimeState?.services || [];
    for (const service of reportedRuntimeServices) {
      const name = String(service?.name || "").trim();
      if (!name.startsWith("mimic@")) continue;
      const iface = normalizeNetworkInterface(name.slice("mimic@".length));
      if (iface) {
        reportedMimicInterfaces.add(iface);
        reportedMimicServicesByInterface.set(iface, service);
      }
    }
    const runtimeServiceUnhealthy = (serviceNames: Set<string>) => hasReportedRuntimeState && reportedRuntimeServices
      .some((service: AgentLocalRuntimeServiceState) => (
        serviceNames.has(String(service.name || "").trim())
        && service.hasWork
        && !service.active
      ));
    const gostRuntimeServiceUnhealthy = runtimeServiceUnhealthy(new Set([RUNTIME_SERVICE_NAME, TUNNEL_RUNTIME_SERVICE_NAME]));
    const nginxRuntimeServiceUnhealthy = runtimeServiceUnhealthy(new Set([NGINX_SERVICE_NAME]));
    const mimicRuntimeServiceUnhealthy = hasReportedRuntimeState && reportedRuntimeServices.some((service: AgentLocalRuntimeServiceState) => (
      String(service?.name || "").trim().startsWith("mimic@")
      && service.hasWork
      && !service.active
    ));
    const expectedRulePorts = new Set<string>();
    const expectedRuleIdentityKeys = new Set<string>();
    const expectedRulePortIdentityKeys = new Set<string>();
    const expectedTunnelPorts = new Set<number>();
    const forwardTypeCompatible = (local: unknown, expected: unknown) => {
      const localValue = String(local || "").trim();
      const expectedValue = String(expected || "").trim();
      if (!localValue || !expectedValue) return true;
      if (localValue === expectedValue) return true;
      return localValue === "gost" && (expectedValue === "forwardx" || expectedValue === "nginx-tunnel");
    };
    const localTextCompatible = (local: unknown, expected: unknown) => {
      const localValue = cleanEndpointHost(local).toLowerCase();
      const expectedValue = cleanEndpointHost(expected).toLowerCase();
      if (!localValue || !expectedValue) return true;
      return localValue === expectedValue;
    };
    const localNumberCompatible = (local: unknown, expected: unknown) => {
      const localValue = Number(local || 0);
      const expectedValue = Number(expected || 0);
      if (localValue <= 0 || expectedValue <= 0) return true;
      return localValue === expectedValue;
    };
    const localProtocolCompatible = (local: unknown, expected: unknown) => {
      const localValue = String(local || "").trim();
      const expectedValue = String(expected || "").trim();
      if (!localValue || !expectedValue) return true;
      return normalizeForwardRuleProtocol(localValue) === normalizeForwardRuleProtocol(expectedValue);
    };
    const expectedForwardXTransportVersion = (tunnelId: number, expectedForwardType: string) =>
      resolveExpectedForwardXTransportVersion({
        tunnelId,
        expectedForwardType,
        tunnel: tunnelById.get(Number(tunnelId || 0)),
      });
    const findLocalRuleState = (port: number, protocol: unknown, ruleId?: number) => {
      const normalizedProtocol = normalizeForwardRuleProtocol(protocol, "both");
      const candidates = reportedLocalRules.filter((local: AgentLocalRuntimeRuleState) => Number(local.port || 0) === Number(port || 0));
      const exact = candidates.find((local: AgentLocalRuntimeRuleState) => (
        (ruleId === undefined || Number(local.ruleId || 0) === Number(ruleId || 0))
        && localProtocolCompatible(local.protocol, normalizedProtocol)
      ));
      return exact || candidates.find((local: AgentLocalRuntimeRuleState) => localProtocolCompatible(local.protocol, normalizedProtocol)) || localRulesByPort.get(port);
    };
    const localRuleMatches = (rule: any, expectedForwardType: string, port: number) => {
      if (!hasReportedRuntimeState || port <= 0) return true;
      const local = findLocalRuleState(port, rule.protocol, Number(rule.id));
      return !!local
        && local.ready !== false
        && Number(local.ruleId || 0) === Number(rule.id)
        && (Number(local.tunnelId || 0) <= 0 || Number(local.tunnelId || 0) === Number(rule?.tunnelId || 0))
        && (!rule.listenFamily || !local.listenFamily || local.listenFamily===rule.listenFamily)
        && forwardTypeCompatible(local.forwardType, expectedForwardType)
        && localForwardXTransportCompatible(local, expectedForwardXTransportVersion(Number(rule?.tunnelId || 0), expectedForwardType))
        && (localTextCompatible(local.targetIp, processTarget(rule)) || localTextCompatible(local.targetIp, rule.targetIp))
        && localNumberCompatible(local.targetPort, rule.targetPort)
        && localProtocolCompatible(local.protocol, rule.protocol);
    };
    const protectActiveRulePort = (rule: any, port = Number(rule?.sourcePort || 0)) => {
      const ruleId = Number(rule?.id || 0);
      if (ruleId <= 0 || port <= 0 || runtimeBool(rule?.pendingDelete)) return;
      protectedRuleRemoveActionKeys.add(actionPortKey({
        statusType: "rule",
        ruleId,
        sourcePort: port,
        protocol: rule.protocol,
      }));
      protectedRuleRemoveActionKeys.add(ruleRuntimePortIdentityKey(ruleId, port));
    };
    const localTunnelMatches = (
      tunnelId: number,
      expectedForwardType: string,
      port: number,
      options: { allowPassiveForwardXFirstHop?: boolean } = {},
    ) => {
      if (!hasReportedRuntimeState || port <= 0) return true;
      const local = localTunnelsByPort.get(port);
      const passiveForwardXFirstHop = isPassiveForwardXFirstHopMarker({
        isFirstHop: !!options.allowPassiveForwardXFirstHop,
        tunnelId,
        port,
        local,
      });
      return !!local
        && (local.ready !== false || passiveForwardXFirstHop)
        && Number(local.tunnelId || 0) === Number(tunnelId)
        && forwardTypeCompatible(local.forwardType, expectedForwardType)
        && (passiveForwardXFirstHop || localForwardXTransportCompatible(local, expectedForwardXTransportVersion(tunnelId, expectedForwardType)));
    };
    const buildGenericLocalRuleRemovalAction = (local: AgentLocalRuntimeRuleState) => {
      const port = Number(local.port || 0);
      const forwardType = String(local.forwardType || "").trim() || "unknown";
      const protocol = local.protocol || "both";
      const transportVersion = resolveLocalForwardXTransportVersion({
        reportedTransportVersion: local.transportVersion,
        tunnel: tunnelById.get(Number(local.tunnelId || 0)),
      });
      const fxp = forwardType === "forwardx" && Number(local.ruleId || 0) > 0
        ? {
            role: "entry",
            ...(transportVersion ? { transportVersion } : {}),
            tunnelId: Number(local.tunnelId || 0),
            ruleId: Number(local.ruleId || 0),
            listenPort: port,
            protocol,
            key: "",
          }
        : undefined;
      const cleanupCmds = SHARED_NGINX_FORWARD_TYPES.has(forwardType)
        ? [
          // A local nginx state record may be the result of a previous
          // nftables -> nginx handoff.  Shared-nginx cleanup intentionally
          // keeps the shared daemon alive, so also remove any per-rule kernel
          // forwarding state left behind by an older Agent.
          ...buildKernelForwardTransitionCleanupCmds({
            id: Number(local.ruleId || 0),
            sourcePort: port,
            targetIp: local.targetIp || "",
            targetPort: Number(local.targetPort || 0),
            protocol,
          }),
          ...buildNginxPortCleanupCmds({
            sourcePort: port,
            targetIp: local.targetIp || "",
            targetPort: Number(local.targetPort || 0),
            protocol,
          }),
        ]
        : [
          ...buildManagedPortCleanupCmds(port, protocol),
          ...(fxp ? [] : [
            `for pid in $(pgrep -f '[f]orwardx-fxp.*fxp-.*-${port}\\\\.json' 2>/dev/null || true); do if [ "$pid" = "$$" ] || [ "$pid" = "$PPID" ]; then continue; fi; kill "$pid" 2>/dev/null || true; done`,
            `rm -f /run/forwardx-agent/fxp-*-${port}.json 2>/dev/null || true`,
          ]),
          `rm -f /var/lib/forwardx-agent/tunnel_${port}.id /var/lib/forwardx-agent/tunnel_${port}.fwtype 2>/dev/null || true`,
        ];
      return {
        ruleId: Number(local.ruleId || 0),
        tunnelId: Number(local.tunnelId || 0),
        statusType: "rule",
        op: "remove",
        forwardType,
        sourcePort: port,
        targetIp: local.targetIp || "",
        targetPort: Number(local.targetPort || 0),
        protocol,
        commands: cleanupCmds,
        fxp,
      };
    };
    const buildGenericLocalTunnelRemovalAction = (local: AgentLocalRuntimeTunnelState) => {
      const port = Number(local.port || 0);
      const forwardType = String(local.forwardType || "").trim() || "gost-tunnel";
      const cleanupCmds = SHARED_NGINX_FORWARD_TYPES.has(forwardType)
        ? [
          ...buildNginxPortCleanupCmds({
            sourcePort: port,
            targetIp: "",
            targetPort: port,
            protocol: "tcp",
          }),
          `rm -f /var/lib/forwardx-agent/tunnel_${port}.id /var/lib/forwardx-agent/tunnel_${port}.fwtype 2>/dev/null || true`,
        ]
        : [
          ...buildManagedPortCleanupCmds(port),
          `for pid in $(pgrep -f '[f]orwardx-fxp.*fxp-.*-${port}\\\\.json' 2>/dev/null || true); do if [ "$pid" = "$$" ] || [ "$pid" = "$PPID" ]; then continue; fi; kill "$pid" 2>/dev/null || true; done`,
          `rm -f /run/forwardx-agent/fxp-*-${port}.json /var/lib/forwardx-agent/tunnel_${port}.id /var/lib/forwardx-agent/tunnel_${port}.fwtype 2>/dev/null || true`,
        ];
      return {
        tunnelId: Number(local.tunnelId || 0),
        statusType: "tunnel",
        ruleId: 0,
        op: "remove",
        forwardType,
        sourcePort: port,
        targetIp: "",
        targetPort: port,
        protocol: "tcp",
        commands: cleanupCmds,
      };
    };
    const localRuleNeedsRemoval = (rule: any) => {
      if (!hasReportedRuntimeState) return true;
      const port = Number(rule?.sourcePort || 0);
      if (port <= 0) return true;
      const local = findLocalRuleState(port, rule.protocol, Number(rule?.id || 0));
      if (!local) return true;
      const lanes = forwardRuleProtocols(rule.protocol, "both");
      if (!forwardRuleProtocols(local.protocol, "both").some(lane => lanes.includes(lane))) return true;
      if (isKernelForwardRule(rule)) return true;
      return Number(local.ruleId || 0) === Number(rule?.id || 0);
    };
    const localRuleHasKernelForwardState = (rule: any) => {
      if (!hasReportedRuntimeState) return false;
      const local = findLocalRuleState(
        Number(rule?.sourcePort || 0),
        rule?.protocol,
        Number(rule?.id || 0),
      );
      return !!local
        && Number(local.ruleId || 0) === Number(rule?.id || 0)
        && isKernelForwardRule(local);
    };
    const shouldForceStoppedKernelRuleCleanup = (rule: any) => !!rule?.resourceAccessDenied
      || (
        (isKernelForwardRule(rule) && localRuleNeedsRemoval(rule))
        // The desired rule may already be disabled after a backend edit. If
        // the Agent still reports the same rule as an iptables/nftables owner,
        // issue one cleanup action so a stale kernel redirect cannot survive.
        || localRuleHasKernelForwardState(rule)
      );

    const settleStoppedRule = async (rule: any) => {
      const id = Number(rule?.id || 0);
      if (id <= 0) return;
      if (runtimeBool((rule as any).pendingDelete)) {
        const tunnel = tunnelById.get(Number(rule.tunnelId));
        await db.acknowledgeRuleRemoval(id, Number(host.id), tunnel ? tunnelEntryHostIds(tunnel) : [Number(rule.hostId)]);
      } else {
        await db.updateRuleRunningStatus(id, false);
      }
      rule.isRunning = false;
    };

    const pendingTunnelExitRuleIds = new Set(
      tunnelExitRules
        .filter((rule: any) => !runtimeBool(rule.isRunning))
        .map((rule: any) => Number(rule.tunnelId))
    );
    // Reverse ForwardX uses one authenticated control listener on the public
    // entry. Private exits dial out and are restricted to the exit-side rule
    // targets carried in Entries. The ordinary V2 WireGuard path is kept
    // separate because it already has a native reverse peer plan.
    for (const tunnel of hostTunnels as any[]) {
      if (!isReverseTunnel(tunnel) || !isForwardXTunnel(tunnel) || isForwardXWireGuardV2(tunnel)) continue;
      const isEntry = Number(tunnel.entryHostId) === Number(host.id);
      const isExit = Number(tunnel.exitHostId) === Number(host.id);
      if (!isEntry && !isExit) continue;
      const transportEnabled = runtimeBool(tunnel.isEnabled) && isTunnelProtocolEnabled(forwardProtocolSettings, tunnel);
      const ruleEntries = isEntry
        ? gostRules.filter((rule: any) => Number(rule.tunnelId) === Number(tunnel.id))
        : agentAllRules.filter((rule: any) => {
          if (Number(rule?.tunnelId) !== Number(tunnel.id) || rule.forwardType !== "gost"
            || runtimeBool(rule.pendingDelete) || !runtimeBool(rule.isEnabled)) return false;
          return isCurrentHostTunnelExitForRule(rule, tunnel)
            && isRuleProtocolEnabled(forwardProtocolSettings, rule, tunnel);
        });
      const fxpEntries = ruleEntries.map((rule: any) => ({
        role: "entry",
        tunnelId: Number(tunnel.id),
        ruleId: Number(rule.id),
        listenPort: isEntry ? Number(rule.sourcePort) : 0,
        protocol: String(rule.protocol || "both"),
        targetIp: isEntry ? String(rule.targetIp || "") : processTarget(rule),
        targetPort: Number(rule.targetPort || 0),
        key: tunnelSecretSeed(tunnel),
        reverse: true,
      }));
      const baseSpec: any = isEntry ? {
        role: "reverse-entry-group",
        reverse: true,
        tunnelId: Number(tunnel.id),
        entries: fxpEntries,
        key: tunnelSecretSeed(tunnel),
        reverseConnectHost: String(tunnel.reverseConnectHost || defaultTunnelHostAddress(tunnel)),
        reverseListenPort: Number(tunnel.reverseListenPort || 0),
        // Limits apply to individual entry ports, never to the shared reverse transport.
        maxConnections: 0,
        panelUrl: await resolveAgentAdvertisedPanelUrl(host),
      } : {
        role: "reverse-exit",
        reverse: true,
        tunnelId: Number(tunnel.id),
        ruleId: 0,
        key: tunnelSecretSeed(tunnel),
        reverseConnectHost: String(tunnel.reverseConnectHost || defaultTunnelHostAddress(tunnel)),
        reverseConnectPort: Number(tunnel.reverseListenPort || 0),
        entries: fxpEntries,
        panelUrl: await resolveAgentAdvertisedPanelUrl(host),
      };
      const fxp = transportEnabled && fxpEntries.length > 0
        ? await applyForwardXTransport(baseSpec, tunnel)
        : { ...baseSpec, transportVersion: forwardXTransportVersionForTunnel(tunnel) };
      if (!fxp) continue;
      const ready = isTunnelRuntimeHostReady(Number(tunnel.id), Number(host.id));
      if (transportEnabled && fxpEntries.length > 0) {
        actions.push({
          tunnelId: Number(tunnel.id), statusType: "tunnel", ruleId: 0, op: "apply",
          forwardType: "forwardx", sourcePort: isEntry ? Number(tunnel.reverseListenPort || 0) : 0,
          targetIp: "", targetPort: 0, protocol: "tcp", commands: [], fxp,
        });
      } else if ((!transportEnabled || fxpEntries.length === 0) && ready) {
        actions.push({
          tunnelId: Number(tunnel.id), statusType: "tunnel", ruleId: 0, op: "remove",
          forwardType: "forwardx", sourcePort: isEntry ? Number(tunnel.reverseListenPort || 0) : 0,
          targetIp: "", targetPort: 0, protocol: "tcp", commands: [], fxp,
        });
      }
    }
    for (const tunnel of hostTunnels as any[]) {
      const isCurrentHostPrimaryExit = Number(tunnel.exitHostId) === Number(host.id);
      const currentHostExtraExitNode = (tunnelExitNodesByTunnelId.get(Number(tunnel.id)) || [])
        .find((node: any) => runtimeBool(node?.isEnabled, true) && Number(node.hostId) === Number(host.id));
      const isCurrentHostExtraExit = !!currentHostExtraExitNode;
      const isCurrentHostActiveExit = isCurrentHostPrimaryExit
        || (isCurrentHostExtraExit && normalizeExitGroupStrategy((tunnel as any).loadBalanceStrategy) !== "none");
      const existingHops = tunnelHopsByTunnelId.get(Number(tunnel.id));
      const runtimeFamily = tunnelRuntimeFamily(tunnel);
      if (!runtimeFamily) continue;
      if (runtimeFamily === "gost" && isReverseTunnel(tunnel)) continue;
      const fxpTunnel = runtimeFamily === "forwardx";
      const wireGuardV2 = fxpTunnel && isForwardXWireGuardV2(tunnel);
      // Only the WireGuard handshake is reversed. Entry probes and rules still
      // need the regular FXP exit listener inside the WireGuard network.
      if (fxpTunnel && isReverseTunnel(tunnel) && !wireGuardV2) continue;
      const isCurrentHostSharedRuntimeExtraExit = !fxpTunnel && isCurrentHostExtraExit;
      if (!isCurrentHostPrimaryExit && !(fxpTunnel && isCurrentHostExtraExit) && !isCurrentHostSharedRuntimeExtraExit) continue;
      if (runtimeFamily !== "nginx" && Array.isArray(existingHops) && existingHops.length >= (fxpTunnel ? 2 : 3) && !isCurrentHostExtraExit) continue;
      const fxpListenPort = isCurrentHostPrimaryExit
        ? Number(tunnel.listenPort)
        : Number((currentHostExtraExitNode as any)?.listenPort || 0);
      const fxpUdpListenPort = !wireGuardV2 && tunnelNeedsMimic(tunnel)
        ? (isCurrentHostPrimaryExit
          ? Number((tunnel as any).mimicPort || 0)
          : Number((currentHostExtraExitNode as any)?.mimicPort || 0))
        : 0;
      const runtimeReady = (fxpTunnel || isCurrentHostSharedRuntimeExtraExit)
        ? isTunnelRuntimeHostReady(Number(tunnel.id), Number(host.id))
        : false;
      const tunnelProtocolEnabled = isTunnelProtocolEnabled(forwardProtocolSettings, tunnel);
      const endpointEnabled = runtimeBool(tunnel.isEnabled) && tunnelProtocolEnabled && isCurrentHostActiveExit;
      const udpTargets = fxpTunnel ? forwardXUDPTargets(tunnel) : [];
      const shouldSyncUDPTargets = fxpTunnel
        && runtimeBool(tunnel.isEnabled)
        && tunnelProtocolEnabled
        && forwardXUDPTargetsChanged(tunnel, udpTargets);
      const shouldRefreshExit = fxpTunnel
        ? (!runtimeReady || shouldSyncUDPTargets)
        : (!runtimeBool(tunnel.isRunning) || pendingTunnelExitRuleIds.has(Number(tunnel.id)) || (isCurrentHostSharedRuntimeExtraExit && !runtimeReady));
      if (fxpTunnel && endpointEnabled && tunnelNeedsMimic(tunnel)) {
        addMimicLocalFilterForPort(isCurrentHostPrimaryExit
          ? Number((tunnel as any).mimicPort || 0)
          : Number((currentHostExtraExitNode as any)?.mimicPort || 0), [{
          resourceType: "tunnel",
          resourceId: Number(tunnel.id),
        }]);
      }
      const tunnelSourcePort = fxpTunnel ? fxpListenPort : (isCurrentHostPrimaryExit ? Number(tunnel.listenPort) : Number((currentHostExtraExitNode as any)?.listenPort || 0));
      const tunnelForwardType = tunnelExitRuntimeForwardType(tunnel);
      if (!tunnelForwardType) continue;
      if (endpointEnabled && tunnelSourcePort > 0) {
        expectedTunnelPorts.add(tunnelSourcePort);
      }
      const shouldRepairLocalExit = endpointEnabled
        && tunnelSourcePort > 0
        && !localTunnelMatches(Number(tunnel.id), tunnelForwardType, tunnelSourcePort);
      const baseExitFXPSpec = fxpTunnel && fxpListenPort > 0 ? {
        role: "exit",
        tunnelId: tunnel.id,
        ruleId: 0,
        listenPort: fxpListenPort,
        ...(fxpUdpListenPort > 0 ? { udpListenPort: fxpUdpListenPort } : {}),
        protocol: "both",
        key: tunnelSecretSeed(tunnel),
        udpTargets,
        dnsGeneration: tunnelDnsGeneration(tunnel),
      } : null;
      const exitFXPSpec = baseExitFXPSpec ? await applyForwardXTransport(baseExitFXPSpec, tunnel) : undefined;
      if (endpointEnabled && (shouldRefreshExit || shouldRepairLocalExit)) {
        if (fxpTunnel && !exitFXPSpec) continue;
        actions.push({
          tunnelId: tunnel.id,
          statusType: "tunnel",
          ruleId: 0,
          op: "apply",
          forwardType: tunnelForwardType,
          sourcePort: tunnelSourcePort,
          targetIp: host.ip,
          targetPort: tunnelSourcePort,
          protocol: "tcp",
          commands: [],
          fxp: exitFXPSpec,
        });
      } else if (!endpointEnabled && (fxpTunnel ? runtimeReady : (runtimeBool(tunnel.isRunning) || runtimeReady))) {
        actions.push({
          tunnelId: tunnel.id,
          statusType: "tunnel",
          ruleId: 0,
          op: "remove",
          forwardType: tunnelForwardType,
          sourcePort: tunnelSourcePort,
          targetIp: host.ip,
          targetPort: tunnelSourcePort,
          protocol: "tcp",
          commands: [],
          fxp: exitFXPSpec || baseExitFXPSpec || undefined,
        });
      }
    }

    // Find multi-hop tunnels involving this host
    if (hostTunnels && hostTunnels.length > 0) {
      for (const tunnel of hostTunnels as any[]) {
        const hops = tunnelHopsByTunnelId.get(Number(tunnel.id)) || [];
        if (!hops || hops.length < 2) continue; // Not a multi-hop tunnel

        const hostIdx = hops.findIndex((h: any) => Number(h.hostId) === host.id);
        if (hostIdx < 0) continue; // This host is not a hop in this tunnel

        const tunnelForwardType = tunnelHopRuntimeForwardType(tunnel);
        if (!tunnelForwardType) continue;
        const isFXP = tunnelRuntimeFamily(tunnel) === "forwardx";
        const multiHopRuntimeReady = isTunnelRuntimeHostReady(Number(tunnel.id), Number(host.id));
        const listenPortValue = Number((hops[hostIdx] as any)?.listenPort || 0);
        const isLastHop = hostIdx === hops.length - 1;
        const isFirst = hostIdx === 0;
        const udpTargets = isFXP && isLastHop ? forwardXUDPTargets(tunnel) : [];
        const shouldSyncUDPTargets = isFXP
          && isLastHop
          && runtimeBool(tunnel.isEnabled)
          && forwardXUDPTargetsChanged(tunnel, udpTargets);
        if (runtimeBool(tunnel.isEnabled) && listenPortValue > 0) {
          expectedTunnelPorts.add(listenPortValue);
        }
        const shouldRepairLocalHop = runtimeBool(tunnel.isEnabled)
          && listenPortValue > 0
          && !localTunnelMatches(Number(tunnel.id), tunnelForwardType, listenPortValue, {
            allowPassiveForwardXFirstHop: isFXP && isFirst,
          });
        const reconcilesFallbackExits = isFXP && !isFirst && !isLastHop && fallbackExitTunnelIds.has(Number(tunnel.id))
          && (hostIdx === hops.length - 2 || isTunnelRelayFailover(tunnel, hops));
        const shouldApply = runtimeBool(tunnel.isEnabled) && (!multiHopRuntimeReady || shouldRepairLocalHop || shouldSyncUDPTargets || reconcilesFallbackExits);
        const shouldRemove = isFXP ? !runtimeBool(tunnel.isEnabled) : !runtimeBool(tunnel.isEnabled) && (runtimeBool(tunnel.isRunning) || multiHopRuntimeReady);

        if (!shouldApply && !shouldRemove) continue;

        const op = shouldApply ? "apply" : "remove";
        const { listenPort } = hops[hostIdx] as any;

        if (isFXP) {
          if (!isFirst && tunnelNeedsMimic(tunnel)) {
            addMimicLocalFilterForPort(Number((hops[hostIdx] as any)?.mimicPort || 0), [{
              resourceType: "tunnel",
              resourceId: Number(tunnel.id),
            }]);
          }
          // ForwardX multi-hop
          if (isFirst) {
            actions.push({
              tunnelId: tunnel.id,
              statusType: "tunnel",
              ruleId: 0,
              op,
              forwardType: "forwardx-tunnel",
              sourcePort: Number(listenPort),
              targetIp: host.ip,
              targetPort: Number(listenPort),
              protocol: "tcp",
              commands: [],
            } as any);
            continue;
          }
          const fxpSpec = await buildForwardXHopSpec(tunnel, hops, hostIdx, op);
          if (!fxpSpec) continue;
          if (isLastHop) fxpSpec.udpTargets = udpTargets;

          actions.push({
            tunnelId: tunnel.id,
            statusType: "tunnel",
            ruleId: 0,
            op,
            forwardType: "forwardx-tunnel",
            sourcePort: Number(listenPort),
            targetIp: host.ip,
            targetPort: Number(listenPort),
            protocol: "tcp",
            commands: [],
            fxp: fxpSpec,
          } as any);
        } else {
          // GOST multi-hop config is refreshed by the shared runtime sync action.
          if (shouldApply) {
            actions.push({
              tunnelId: tunnel.id,
              statusType: "tunnel",
              ruleId: 0,
              op: "apply",
              forwardType: "gost-tunnel",
              sourcePort: Number(listenPort),
              targetIp: host.ip,
              targetPort: Number(listenPort),
              protocol: "tcp",
              commands: [],
            } as any);
          } else {
            actions.push({
              tunnelId: tunnel.id,
              statusType: "tunnel",
              ruleId: 0,
              op: "remove",
              forwardType: "gost-tunnel",
              sourcePort: Number(listenPort),
              targetIp: host.ip,
              targetPort: Number(listenPort),
              protocol: "tcp",
              commands: [],
            } as any);
          }
        }
      }
    }

    const runtimeDriftedRuleIds: number[] = [];
    const recoverableRuntimeRules: any[] = [];
    for (const rule of rules) {
      if ((rule as any)._skipRuntimeApply) continue;
      const ruleTunnel = (rule as any).tunnelId ? tunnelById.get((rule as any).tunnelId) as any : null;
      if (runtimeBool(rule.pendingDelete) && ruleTunnel && rule.runtimeDiagnostic) {
        const acknowledged = db.ruleRemovalConfirmedHosts(rule.runtimeDiagnostic);
        const entries = tunnelEntryHostIds(ruleTunnel);
        // Do not repeatedly tear down a confirmed entry while a peer is
        // offline. A reappearing local listener still gets orphan cleanup.
        if (acknowledged.includes(Number(host.id)) && entries.some(id => !acknowledged.includes(id))) continue;
      }
      const ruleProtocolEnabled = isRuleProtocolEnabled(forwardProtocolSettings, rule, ruleTunnel);
      const useRuleGuard = await shouldUseRuleGuard(rule);
      const ruleGuardPolicy = useRuleGuard ? await ruleProtocolPolicy(rule) : emptyProtocolPolicy;
      if (runtimeBool(rule.isEnabled) && ruleProtocolEnabled && rule.forwardType === "gost" && ruleTunnel && isForwardXTunnel(ruleTunnel)) {
        await collectMimicFiltersForRule(rule, ruleTunnel);
      }
      if (!ruleProtocolEnabled) {
        const forceKernelCleanup = shouldForceStoppedKernelRuleCleanup(rule);
        if (runtimeBool(rule.isRunning) || forceKernelCleanup) {
          if (!localRuleNeedsRemoval(rule) && !forceKernelCleanup) {
            await settleStoppedRule(rule);
            continue;
          }
          const removeAction = await buildDisabledRuleRemovalAction(rule);
          if (removeAction) actions.push(removeAction);
        }
        continue;
      }
      const expectedRuleForwardType = useRuleGuard
        ? "guard"
        : rule.forwardType === "gost" && ruleTunnel
        ? tunnelRuleRuntimeForwardType(ruleTunnel) || rule.forwardType
        : rule.forwardType;
      // Use the same typed identity/readiness check used for repair. Preserve
      // normal desired-config generation: same endpoints do not prove that
      // Proxy Protocol, limits or service configuration are already current.
      if (hasReportedRuntimeState && runtimeBool(rule.isEnabled) && !runtimeBool(rule.pendingDelete)
        && !runtimeBool(rule.isRunning) && !rule.tunnelId && Number(rule.sourcePort) > 0
        && localRuleMatches(rule, expectedRuleForwardType, Number(rule.sourcePort))) {
        recoverableRuntimeRules.push(rule);
      }
      // 收集所有已运行的规则映射（无论是否有 action 下发）
      if (runtimeBool(rule.isEnabled) && runtimeBool(rule.isRunning)) {
        const trafficPort = ruleTrafficPort(rule);
        if (trafficPort) {
          if (useRuleGuard) {
            const guardTarget = guardTargetForRule(rule, useRuleGuard);
            const guardProxyProtocol = selectProtocolGuardProxyProtocol({
              backendPort: guardTarget.backendPort,
              backendForwardType: guardTarget.backendForwardType,
              receive: proxyProtocolEnabled(rule, "receive"),
              send: proxyProtocolEnabled(rule, "send"),
            });
            guardRules.push({
              ruleId: rule.id,
              tunnelId: 0,
              listenPort: Number(rule.sourcePort),
              bindAddress:guardBindAddress(rule.listenFamily),
              chainExitPool: chainPools.get(Number(rule.id)),
              targetIp: guardTarget.targetIp,
              targetPort: guardTarget.targetPort,
              backendPort: guardTarget.backendPort,
              backendForwardType: guardTarget.backendForwardType,
              protocol: normalizeForwardRuleProtocol(rule.protocol),
              policy: ruleGuardPolicy,
              ...guardProxyProtocol,
              proxyProtocolVersion: proxyProtocolVersion(rule),
              ...guardRateLimitForRule(rule),
            });
          }
          const runningForwardType = useRuleGuard
            ? "guard"
            : rule.forwardType === "gost" && ruleTunnel
            ? tunnelRuleRuntimeForwardType(ruleTunnel) || rule.forwardType
            : rule.forwardType;
          addRunningRule({
            ruleId: rule.id,
            tunnelId: ruleTunnel ? Number(ruleTunnel.id) : 0,
            sourcePort: trafficPort,
            targetIp: rule.targetIp,
            targetPort: rule.targetPort,
            protocol: rule.protocol,
            forwardType: runningForwardType,
            failover: failoverForCurrentHost(rule, ruleTunnel, { listenPort: failoverProxyPort(rule) }),
          });
        }
      }

      const ruleTunnelHops = ruleTunnel ? tunnelHopsByTunnelId.get(Number(ruleTunnel.id)) : null;
      const isCurrentTunnelEntryRule = !!ruleTunnel && isCurrentHostTunnelEntry(ruleTunnel);
      const isGostMultiHopRule = !!ruleTunnel
        && isGostTunnelMode(ruleTunnel)
        && Array.isArray(ruleTunnelHops)
        && ruleTunnelHops.length >= 3
        && (isCurrentTunnelEntryRule || ruleTunnelHops.some((hop: any) => Number(hop.hostId) === Number(host.id)));
      const shouldRefreshTunnelEntryRule = isCurrentTunnelEntryRule
        && (isForwardXTunnel(ruleTunnel) || isGostMultiHopRule)
        && !isTunnelRuntimeHostReady(Number(ruleTunnel.id), Number(host.id));
      const isForwardXMultiHopRule = !!ruleTunnel
        && isForwardXTunnel(ruleTunnel)
        && Array.isArray(ruleTunnelHops)
        && ruleTunnelHops.length >= 3
        && ruleTunnelHops.some((hop: any) => Number(hop.hostId) === Number(host.id));
      const shouldRefreshForwardXMultiHopRule = isForwardXMultiHopRule
        && !isTunnelRuntimeHostReady(Number(ruleTunnel.id), Number(host.id));
      const isForwardXEntryRule = !!ruleTunnel
        && isForwardXTunnel(ruleTunnel)
        && isCurrentTunnelEntryRule;
      const shouldRefreshForwardXEntryRule = isForwardXEntryRule && shouldRefreshTunnelEntryRule;
      const shouldRefreshGuardBackend = shouldReconcileProtocolGuardBackend(useRuleGuard, rule.forwardType);
      const expectedRulePort = Number(rule.sourcePort) || 0;
      if (runtimeBool(rule.isEnabled) && expectedRulePort > 0) {
        expectedRulePorts.add(runtimePortProtocolKey(expectedRulePort, rule.protocol));
        expectedRuleIdentityKeys.add(ruleRuntimeIdentityKey(rule.id, expectedRulePort, rule.protocol));
        expectedRulePortIdentityKeys.add(ruleRuntimePortIdentityKey(rule.id, expectedRulePort));
        protectActiveRulePort(rule, expectedRulePort);
      }
      const shouldRepairLocalRule = runtimeBool(rule.isEnabled)
        && expectedRulePort > 0
        && !localRuleMatches(rule, expectedRuleForwardType, expectedRulePort);
      if (shouldRepairLocalRule && runtimeBool(rule.isRunning)) {
        runtimeDriftedRuleIds.push(Number(rule.id));
        rule.isRunning = false;
        if (shouldLogAgentRuntimeDrift(Number(host.id), Number(rule.id))) {
          const local = findLocalRuleState(expectedRulePort, rule.protocol, Number(rule.id));
          appendPanelLog(
            "warn",
            `[AgentRecovery] local runtime mismatch; rule marked for reapply host=${host.id} name=${String(host.name || "-")} rule=${rule.id} port=${expectedRulePort} protocol=${String(rule.protocol || "-")} forwardType=${expectedRuleForwardType} reportedRule=${local?.ruleId || "-"} reportedType=${local?.forwardType || "-"} reportedReady=${local?.ready ?? "unknown"}`,
          );
        }
      }
      if (runtimeBool(rule.isEnabled) && (!runtimeBool(rule.isRunning) || shouldRepairLocalRule || shouldRefreshTunnelEntryRule || shouldRefreshForwardXMultiHopRule || shouldRefreshGuardBackend || isForwardXEntryRule)) {
        const cmds: string[] = [];
        if (useRuleGuard) {
          const guardTarget = guardTargetForRule(rule, useRuleGuard);
          const guardFailover = failoverForCurrentHost(rule, ruleTunnel, { listenPort: failoverProxyPort(rule) });
          const guardProxyProtocol = selectProtocolGuardProxyProtocol({
            backendPort: guardTarget.backendPort,
            backendForwardType: guardTarget.backendForwardType,
            receive: proxyProtocolEnabled(rule, "receive"),
            send: proxyProtocolEnabled(rule, "send"),
          });
          guardRules.push({
            ruleId: rule.id,
            tunnelId: 0,
            listenPort: Number(rule.sourcePort),
            bindAddress:guardBindAddress(rule.listenFamily),
            chainExitPool: chainPools.get(Number(rule.id)),
            targetIp: guardTarget.targetIp,
            targetPort: guardTarget.targetPort,
            backendPort: guardTarget.backendPort,
            backendForwardType: guardTarget.backendForwardType,
            protocol: normalizeForwardRuleProtocol(rule.protocol),
            policy: ruleGuardPolicy,
            ...guardProxyProtocol,
            proxyProtocolVersion: proxyProtocolVersion(rule),
            ...guardRateLimitForRule(rule),
          });
          const guardBaseCleanupCmds = [
            ...buildManagedPortCleanupCmds(rule.sourcePort, rule.protocol),
            ...buildIptablesForwardCleanupCmds(rule),
            ...buildNftCleanupCmds(rule),
          ];
          const guardCountingCmds = [
            ...buildCountingChainCmds(rule.sourcePort, rule.targetIp, rule.targetPort, rule.protocol),
            ...buildRuleAccessLimitCmds(rule),
          ];
          const guardAction: any = {
            ruleId: rule.id,
            op: "apply",
            forwardType: "guard",
            runtimeBackendForwardType: guardTarget.backendForwardType,
            sourcePort: rule.sourcePort,
            targetIp: rule.targetIp,
            targetPort: rule.targetPort,
            protocol: normalizeForwardRuleProtocol(rule.protocol),
            networkInterface: hostInterface,
          };
          if (guardTarget.backendPort > 0 && rule.forwardType === "realm") {
            const svcName = `forwardx-realm-guard-${rule.sourcePort}`;
            const realmConfigPath = realmGuardConfigPathForPort(rule.sourcePort);
            const realmRemote = endpointHostPort(processTarget(rule), rule.targetPort);
            const realmConfig = [
              "[log]",
              'level = "warn"',
              "",
              "[network]",
              `use_udp = ${isForwardRuleProtocolUdpEnabled(rule.protocol) ? "true" : "false"}`,
              "tcp_timeout = 300",
              "udp_timeout = 30",
              "ipv6_only = false",
              `send_proxy = ${proxyProtocolEnabled(rule, "send") ? "true" : "false"}`,
              `send_proxy_version = ${proxyProtocolVersion(rule)}`,
              `accept_proxy = ${(proxyProtocolEnabled(rule, "send") || proxyProtocolEnabled(rule, "receive")) ? "true" : "false"}`,
              "accept_proxy_timeout = 5",
              "",
              "[[endpoints]]",
              `listen = ${realmTomlString(`127.0.0.1:${guardTarget.backendPort}`)}`,
              `remote = ${realmTomlString(realmRemote)}`,
              "",
            ].join("\n");
            const realmConfigB64 = Buffer.from(realmConfig, "utf8").toString("base64");
            const ifaceFlag = hostInterface ? ` --interface ${hostInterface}` : "";
            const realmCmd = `/usr/local/bin/realm -c ${realmConfigPath}${ifaceFlag}`;
            guardAction.svcName = svcName;
            guardAction.unit = [
              "[Unit]",
              `Description=ForwardX guarded realm backend ${rule.sourcePort}->${rule.targetIp}:${rule.targetPort}`,
              "After=network.target",
              "StartLimitIntervalSec=0",
              "",
              "[Service]",
              "Type=simple",
              `ExecStart=${realmCmd}`,
              "Restart=always",
              "RestartSec=15s",
              "LimitNOFILE=65535",
              "",
              "[Install]",
              "WantedBy=multi-user.target",
              "",
            ].join("\n");
            guardAction.preCommands = [
              ...guardBaseCleanupCmds,
              ...cleanupGuardBackendCmds(rule, [svcName]),
              `mkdir -p ${shQuote(REALM_CONFIG_DIR)}`,
              `printf '%s' '${realmConfigB64}' | base64 -d > ${shQuote(realmConfigPath)}`,
            ];
            guardAction.commands = guardCountingCmds;
          } else if (guardTarget.backendPort > 0 && rule.forwardType === "socat") {
            let socatPreCmds: string[] = [];
            if (normalizeForwardRuleProtocol(rule.protocol) === "both") {
              const svcNameTcp = `forwardx-socat-guard-tcp-${rule.sourcePort}`;
              const svcNameUdp = `forwardx-socat-guard-udp-${rule.sourcePort}`;
              socatPreCmds = [
                ...guardBaseCleanupCmds,
                ...cleanupGuardBackendCmds(rule, [svcNameTcp, svcNameUdp]),
                `command -v socat >/dev/null 2>&1 || { apt-get update -qq && apt-get install -y -qq socat || yum install -y -q socat || dnf install -y -q socat || zypper -n install socat || apk add --no-cache socat || pacman -Sy --noconfirm socat; } 2>/dev/null`,
              ];
              guardAction.svcName = svcNameTcp;
              guardAction.svcNameExtra = svcNameUdp;
              guardAction.unit = [
                "[Unit]",
                `Description=ForwardX guarded socat TCP backend ${rule.sourcePort}->${rule.targetIp}:${rule.targetPort}`,
                "After=network.target",
                "",
                "[Service]",
                "Type=simple",
                `ExecStart=/usr/bin/socat TCP4-LISTEN:${guardTarget.backendPort},fork,reuseaddr,backlog=128,bind=127.0.0.1 ${socatDialEndpoint("TCP", processTarget(rule), rule.targetPort)}`,
                "Restart=always",
                "RestartSec=5",
                "LimitNOFILE=65535",
                "",
                "[Install]",
                "WantedBy=multi-user.target",
                "",
              ].join("\n");
              guardAction.unitExtra = [
                "[Unit]",
                `Description=ForwardX guarded socat UDP backend ${rule.sourcePort}->${rule.targetIp}:${rule.targetPort}`,
                "After=network.target",
                "",
                "[Service]",
                "Type=simple",
                `ExecStart=/usr/bin/socat UDP4-LISTEN:${guardTarget.backendPort},fork,reuseaddr,bind=127.0.0.1 ${socatDialEndpoint("UDP", processTarget(rule), rule.targetPort)}`,
                "Restart=always",
                "RestartSec=5",
                "LimitNOFILE=65535",
                "",
                "[Install]",
                "WantedBy=multi-user.target",
                "",
              ].join("\n");
            } else {
              const protoUpper = normalizeForwardRuleProtocol(rule.protocol) === "udp" ? "UDP" : "TCP";
              const listenProto = protoUpper === "UDP" ? "UDP4" : "TCP4";
              guardAction.svcName = `forwardx-socat-guard-${rule.sourcePort}`;
              socatPreCmds = [
                ...guardBaseCleanupCmds,
                ...cleanupGuardBackendCmds(rule, [guardAction.svcName]),
                `command -v socat >/dev/null 2>&1 || { apt-get update -qq && apt-get install -y -qq socat || yum install -y -q socat || dnf install -y -q socat || zypper -n install socat || apk add --no-cache socat || pacman -Sy --noconfirm socat; } 2>/dev/null`,
              ];
              guardAction.unit = [
                "[Unit]",
                `Description=ForwardX guarded socat ${rule.protocol} backend ${rule.sourcePort}->${rule.targetIp}:${rule.targetPort}`,
                "After=network.target",
                "",
                "[Service]",
                "Type=simple",
                `ExecStart=/usr/bin/socat ${listenProto}-LISTEN:${guardTarget.backendPort},fork,reuseaddr,${protoUpper === "TCP" ? "backlog=128," : ""}bind=127.0.0.1 ${socatDialEndpoint(protoUpper, processTarget(rule), rule.targetPort)}`,
                "Restart=always",
                "RestartSec=5",
                "LimitNOFILE=65535",
                "",
                "[Install]",
                "WantedBy=multi-user.target",
                "",
              ].join("\n");
            }
            guardAction.preCommands = socatPreCmds;
            guardAction.commands = guardCountingCmds;
          } else {
            guardAction.commands = [
              ...guardBaseCleanupCmds,
              ...cleanupGuardBackendCmds(rule),
              ...(guardTarget.backendForwardType === "nginx" ? [nginxRuntimeVerifyCmd()] : []),
              ...guardCountingCmds,
            ];
          }
          actions.push(guardAction);
          addRunningRule({
            ruleId: rule.id,
            sourcePort: Number(rule.sourcePort),
            targetIp: rule.targetIp,
            targetPort: rule.targetPort,
            protocol: normalizeForwardRuleProtocol(rule.protocol),
            forwardType: "guard",
            failover: guardFailover,
          });
        } else if (rule.forwardType === "iptables") {
          // Remove any stale nftables state left by a previous backend before
          // installing iptables rules for this listener.
          cmds.push(...buildNftTransitionCleanupCmds(rule));
          cmds.push(...buildIptablesForwardCmds(rule));
          for (const c of buildCountingChainCmds(rule.sourcePort, rule.targetIp, rule.targetPort, rule.protocol, rule.forwardType)) cmds.push(c);
          for (const c of buildRuleAccessLimitCmds(rule)) cmds.push(c);
          actions.push({
            ruleId: rule.id,
            op: "apply",
            forwardType: rule.forwardType,
            sourcePort: rule.sourcePort,
            targetIp: rule.targetIp,
            targetPort: rule.targetPort,
            protocol: rule.protocol,
            networkInterface: hostInterface,
            commands: cmds,
          });
        } else if (rule.forwardType === "nftables") {
          // The nft builder self-cleans nftables; the transition helper also
          // removes an older iptables DNAT/FORWARD layout.
          cmds.push(...buildIptablesTransitionCleanupCmds(rule));
          cmds.push(...buildNftForwardCmds(rule));
          for (const c of buildRuleAccessLimitCmds(rule)) cmds.push(c);
          actions.push({
            ruleId: rule.id,
            op: "apply",
            forwardType: rule.forwardType,
            sourcePort: rule.sourcePort,
            targetIp: rule.targetIp,
            targetPort: rule.targetPort,
            protocol: rule.protocol,
            networkInterface: hostInterface,
            commands: cmds,
          });
        } else if (rule.forwardType === "realm") {
          const svcName = realmServiceNameForPort(rule.sourcePort, rule.protocol);
          const realmConfigPath = realmConfigPathForPort(rule.sourcePort, rule.protocol);
          const realmRemote = endpointHostPort(processTarget(rule), rule.targetPort);
          const realmConfig = [
            "[log]",
            'level = "warn"',
            "",
            "[network]",
            `use_udp = ${isForwardRuleProtocolUdpEnabled(rule.protocol) ? "true" : "false"}`,
            "tcp_timeout = 300",
            "udp_timeout = 30",
            rule.listenFamily==="ipv6"?"ipv6_only = true":"ipv6_only = false",
            `send_proxy = ${proxyProtocolEnabled(rule, "send") ? "true" : "false"}`,
            `send_proxy_version = ${proxyProtocolVersion(rule)}`,
            `accept_proxy = ${proxyProtocolEnabled(rule, "receive") ? "true" : "false"}`,
            "accept_proxy_timeout = 5",
            "",
            "[[endpoints]]",
            `listen = ${realmTomlString(`${rule.listenFamily==="ipv4"?"0.0.0.0":"[::0]"}:${Number(rule.sourcePort) || 0}`)}`,
            `remote = ${realmTomlString(realmRemote)}`,
            "",
          ].join("\n");
          const realmConfigB64 = Buffer.from(realmConfig, "utf8").toString("base64");
          const ifaceFlag = hostInterface ? ` --interface ${hostInterface}` : "";
          const realmCmd = `/usr/local/bin/realm -c ${realmConfigPath}${ifaceFlag}`;
          const unit = [
            "[Unit]",
            `Description=ForwardX realm forwarder ${rule.sourcePort}->${rule.targetIp}:${rule.targetPort}`,
            "After=network.target",
            "StartLimitIntervalSec=0",
            "",
            "[Service]",
            "Type=simple",
            `ExecStart=${realmCmd}`,
            "Restart=always",
            "RestartSec=15s",
            "LimitNOFILE=65535",
            "",
            "[Install]",
            "WantedBy=multi-user.target",
            "",
          ].join("\n");
          actions.push({
            ruleId: rule.id,
            op: "apply",
            forwardType: rule.forwardType,
            sourcePort: rule.sourcePort,
            targetIp: rule.targetIp,
            targetPort: rule.targetPort,
            protocol: rule.protocol,
            networkInterface: hostInterface,
            svcName,
            unit,
            preCommands: [
              ...buildKernelForwardTransitionCleanupCmds(rule),
              ...cleanupGuardBackendCmds(rule),
              ...legacyRealmCleanupCmds(rule.sourcePort, rule.protocol),
              `mkdir -p ${shQuote(REALM_CONFIG_DIR)}`,
              `printf '%s' '${realmConfigB64}' | base64 -d > ${shQuote(realmConfigPath)}`,
            ],
            commands: [
              // 同时为该端口挂入 mangle 计数链，保证 realm 转发也能被准确统计
              ...buildCountingChainCmds(rule.sourcePort, rule.targetIp, rule.targetPort, rule.protocol),
              ...buildRuleAccessLimitCmds(rule),
            ],
            failover: actionFailover(rule, { listenPort: failoverProxyPort(rule), bindAddress: "127.0.0.1" }),
          });
        } else if (rule.forwardType === "socat") {
          // socat 转发：用户态进程，通过 systemd 管理
          const socatPreCmds: string[] = [
            ...buildKernelForwardTransitionCleanupCmds(rule),
            ...cleanupGuardBackendCmds(rule),
            `command -v socat >/dev/null 2>&1 || { apt-get update -qq && apt-get install -y -qq socat || yum install -y -q socat || dnf install -y -q socat || zypper -n install socat || apk add --no-cache socat || pacman -Sy --noconfirm socat; } 2>/dev/null`,
          ];
          const socatPostCmds: string[] = [];

          // 根据协议生成 socat 命令
          // TCP: socat TCP-LISTEN:sourcePort,fork,reuseaddr TCP:targetIp:targetPort
          // UDP: socat UDP-LISTEN:sourcePort,fork,reuseaddr UDP:targetIp:targetPort
          // both: 需要两个 socat 进程
          if (normalizeForwardRuleProtocol(rule.protocol) === "both") {
            // 两个服务：一个 TCP 一个 UDP
            const svcNameTcp = `forwardx-socat-tcp-${rule.sourcePort}`;
            const svcNameUdp = `forwardx-socat-udp-${rule.sourcePort}`;
            const unitTcp = [
              "[Unit]",
              `Description=ForwardX socat TCP forwarder ${rule.sourcePort}->${rule.targetIp}:${rule.targetPort}`,
              "After=network.target",
              "",
              "[Service]",
              "Type=simple",
              `ExecStart=/usr/bin/socat ${socatListen("TCP",rule.sourcePort,rule.listenFamily)} ${socatDialEndpoint("TCP", processTarget(rule), rule.targetPort)}`,
              "Restart=always",
              "RestartSec=5",
              "LimitNOFILE=65535",
              "",
              "[Install]",
              "WantedBy=multi-user.target",
              "",
            ].join("\n");
            const unitUdp = [
              "[Unit]",
              `Description=ForwardX socat UDP forwarder ${rule.sourcePort}->${rule.targetIp}:${rule.targetPort}`,
              "After=network.target",
              "",
              "[Service]",
              "Type=simple",
              `ExecStart=/usr/bin/socat ${socatListen("UDP",rule.sourcePort,rule.listenFamily)} ${socatDialEndpoint("UDP", processTarget(rule), rule.targetPort)}`,
              "Restart=always",
              "RestartSec=5",
              "LimitNOFILE=65535",
              "",
              "[Install]",
              "WantedBy=multi-user.target",
              "",
            ].join("\n");
            // socat both 模式下为该端口挂入 mangle 计数链
            for (const c of buildCountingChainCmds(rule.sourcePort, rule.targetIp, rule.targetPort, rule.protocol)) socatPostCmds.push(c);
            for (const c of buildRuleAccessLimitCmds(rule)) socatPostCmds.push(c);
            actions.push({
              ruleId: rule.id,
              op: "apply",
              forwardType: rule.forwardType,
              sourcePort: rule.sourcePort,
              targetIp: rule.targetIp,
              targetPort: rule.targetPort,
              protocol: rule.protocol,
              networkInterface: hostInterface,
              preCommands: socatPreCmds,
              svcName: svcNameTcp,
              svcNameExtra: svcNameUdp,
              unit: unitTcp,
              unitExtra: unitUdp,
              postCommands: socatPostCmds,
              failover: actionFailover(rule, { listenPort: failoverProxyPort(rule), bindAddress: "127.0.0.1" }),
            });
          } else {
            const protoUpper = normalizeForwardRuleProtocol(rule.protocol) === "udp" ? "UDP" : "TCP";
            const socatCmd = `/usr/bin/socat ${socatListen(protoUpper,rule.sourcePort,rule.listenFamily)} ${socatDialEndpoint(protoUpper, processTarget(rule), rule.targetPort)}`;
            const singleSvcName = socatServiceNameForPort(rule.sourcePort, rule.protocol);
            const unit = [
              "[Unit]",
              `Description=ForwardX socat ${rule.protocol} forwarder ${rule.sourcePort}->${rule.targetIp}:${rule.targetPort}`,
              "After=network.target",
              "",
              "[Service]",
              "Type=simple",
              `ExecStart=${socatCmd}`,
              "Restart=always",
              "RestartSec=5",
              "LimitNOFILE=65535",
              "",
              "[Install]",
              "WantedBy=multi-user.target",
              "",
            ].join("\n");
            // socat 单协议模式下为该端口挂入 mangle 计数链
            for (const c of buildCountingChainCmds(rule.sourcePort, rule.targetIp, rule.targetPort, rule.protocol)) socatPostCmds.push(c);
            for (const c of buildRuleAccessLimitCmds(rule)) socatPostCmds.push(c);
            actions.push({
              ruleId: rule.id,
              op: "apply",
              forwardType: rule.forwardType,
              sourcePort: rule.sourcePort,
              targetIp: rule.targetIp,
              targetPort: rule.targetPort,
              protocol: rule.protocol,
              networkInterface: hostInterface,
              preCommands: [
                ...socatPreCmds,
                ...legacySocatCleanupCmds(rule.sourcePort, rule.protocol),
              ],
              svcName: singleSvcName,
              unit,
              postCommands: socatPostCmds,
              failover: actionFailover(rule, { listenPort: failoverProxyPort(rule), bindAddress: "127.0.0.1" }),
            });
          }
        } else if (rule.forwardType === "nginx") {
          actions.push({
            ruleId: rule.id,
            op: "apply",
            forwardType: rule.forwardType,
            sourcePort: rule.sourcePort,
            targetIp: rule.targetIp,
            targetPort: rule.targetPort,
            protocol: rule.protocol,
            networkInterface: hostInterface,
            commands: [
              ...buildKernelForwardTransitionCleanupCmds(rule),
              ...cleanupGuardBackendCmds(rule),
              nginxRuntimeVerifyCmd(),
            ],
          });
        } else if (rule.forwardType === "gost") {
          const tunnel = (rule as any).tunnelId ? tunnelById.get((rule as any).tunnelId) as any : null;
          if (tunnel && isNginxTunnelMode(tunnel)) {
            actions.push({
              tunnelId: tunnel.id,
              statusType: "rule",
              ruleId: rule.id,
              op: "apply",
              forwardType: "nginx-tunnel",
              sourcePort: rule.sourcePort,
              targetIp: rule.targetIp,
              targetPort: rule.targetPort,
              protocol: rule.protocol,
              networkInterface: hostInterface,
              commands: [
                ...buildKernelForwardTransitionCleanupCmds(rule),
                nginxRuntimeVerifyCmd(),
              ],
            });
            continue;
          }
          if (tunnel && isForwardXTunnel(tunnel)) {
            const entryRoutes = await forwardXEntryRoutes(rule, tunnel);
            const entryRoute = entryRoutes[0] || { host: "", port: 0, key: "" };
            if (!entryRoute.host || entryRoute.port <= 0 || !entryRoute.key) {
              appendPanelLog("error", `[TunnelRoute] invalid ForwardX entry route tunnel=${tunnel.id} rule=${rule.id} nextHost=${entryRoute.host || "-"} nextPort=${entryRoute.port || "-"}`);
              continue;
            }
            const rateLimits = ruleRateLimits(rule, tunnel);
            const accessLimits = userAccessLimits(Number(rule.userId));
            const mainBackup = failoverForCurrentHost(rule, tunnel, { listenPort: failoverProxyPort(rule) });
            const useUdpOverTcp = udpOverTcpEnabled(rule, tunnel);
            const wireGuardV2 = isForwardXWireGuardV2(tunnel);
            const effectiveProxyProtocol = effectiveTunnelProxyProtocolOptions({
              entryReceive: proxyProtocolEnabled(rule, "entryReceive"),
              entrySend: proxyProtocolEnabled(rule, "entrySend"),
              exitReceive: proxyProtocolEnabled(rule, "exitReceive"),
              exitSend: proxyProtocolEnabled(rule, "exitSend"),
              version: proxyProtocolVersion(rule),
            });
            if (useUdpOverTcp && entryRoutes.some((route) => Number((route as any).udpPort || 0) <= 0)) {
              appendPanelLog("error", `[TunnelRoute] missing ForwardX mimic UDP exit port tunnel=${tunnel.id} rule=${rule.id}`);
              continue;
            }
            if (useUdpOverTcp) {
              addMimicRemoteFilterForRoutes(entryRoutes, [
                { resourceType: "forward_rule", resourceId: Number(rule.id) },
                { resourceType: "tunnel", resourceId: Number(tunnel.id) },
              ]);
            }
            const fxpSpec = await applyForwardXTransport({
              role: "entry",
              tunnelId: tunnel.id,
              ruleId: rule.id,
              listenPort: rule.sourcePort,
              protocol: rule.protocol,
              exitHost: entryRoute.host,
              exitPort: entryRoute.port,
              exitStrategy: isTunnelRelayFailover(tunnel, tunnelHopsByTunnelId.get(Number(tunnel.id)) || [])
                ? "fallback"
                : forwardXExitStrategy((tunnel as any).loadBalanceStrategy),
              exitPeerId: wireGuardV2 ? String(Number((entryRoute as any).hostId || 0)) : undefined,
              ...(!wireGuardV2 && useUdpOverTcp ? { udpExitPort: Number((entryRoute as any).udpPort || 0) } : {}),
              exits: entryRoutes.map((route) => ({
                host: route.host,
                port: route.port,
                ...(!wireGuardV2 && useUdpOverTcp ? { udpPort: Number((route as any).udpPort || 0) } : {}),
                key: route.key,
                peerId: wireGuardV2 ? String(Number((route as any).hostId || 0)) : undefined,
              })),
              targetIp: mainBackup ? "127.0.0.1" : processTarget(rule),
              targetPort: mainBackup ? failoverProxyPort(rule) : rule.targetPort,
              key: entryRoute.key,
              limitIn: rateLimits.limitIn,
              limitOut: rateLimits.limitOut,
              ...accessLimits,
              maxIPs: 0,
              accessScope: accessScopeForRule(rule),
              ...await tunnelProtocolPolicy(tunnel),
              proxyProtocolReceive: effectiveProxyProtocol.entryReceive,
              proxyProtocolSend: effectiveProxyProtocol.entrySend,
              proxyProtocolExitReceive: effectiveProxyProtocol.exitReceive,
              proxyProtocolExitSend: effectiveProxyProtocol.exitSend,
              proxyProtocolVersion: effectiveProxyProtocol.version,
              tcpFastOpen: runtimeBool((rule as any).tcpFastOpen),
              dnsGeneration: tunnelDnsGeneration(tunnel),
            }, tunnel);
            if (!fxpSpec) continue;
            actions.push({
              tunnelId: tunnel.id,
              statusType: "rule",
              ruleId: rule.id,
              op: "apply",
              forwardType: "forwardx",
              sourcePort: rule.sourcePort,
              targetIp: rule.targetIp,
              targetPort: rule.targetPort,
              protocol: rule.protocol,
              networkInterface: hostInterface,
              commands: (!runtimeBool(rule.isRunning) || shouldRefreshForwardXEntryRule || shouldRepairLocalRule) ? [
                ...buildKernelForwardTransitionCleanupCmds(rule),
                ...buildManagedPortCleanupCmds(rule.sourcePort, rule.protocol),
                ...buildCountingChainCmds(rule.sourcePort, rule.targetIp, rule.targetPort, rule.protocol, "forwardx"),
              ] : [],
              fxp: fxpSpec,
              failover: mainBackup,
            });
            continue;
          }
          actions.push({
            tunnelId: tunnel ? tunnel.id : 0,
            statusType: tunnel ? "rule" : undefined,
            ruleId: rule.id,
            op: "apply",
            forwardType: rule.forwardType,
            sourcePort: rule.sourcePort,
            targetIp: rule.targetIp,
            targetPort: rule.targetPort,
            protocol: rule.protocol,
            networkInterface: hostInterface,
            commands: [
              ...buildKernelForwardTransitionCleanupCmds(rule),
              ...cleanupGuardBackendCmds(rule),
              ...buildCountingChainCmds(rule.sourcePort, rule.targetIp, rule.targetPort, rule.protocol, rule.forwardType),
              ...buildRuleAccessLimitCmds(rule),
            ],
            failover: tunnel ? undefined : actionFailover(rule, { listenPort: failoverProxyPort(rule), bindAddress: "127.0.0.1" }),
          });
        }
      } else if (!runtimeBool(rule.isEnabled) && (runtimeBool(rule.isRunning) || shouldForceStoppedKernelRuleCleanup(rule) || (familyErrors.has(Number(rule.id)) && findLocalRuleState(Number(rule.sourcePort),rule.protocol,Number(rule.id))?.ready))) {
        const forceKernelCleanup = shouldForceStoppedKernelRuleCleanup(rule);
        if (!localRuleNeedsRemoval(rule) && !forceKernelCleanup) {
          await settleStoppedRule(rule);
          continue;
        }
        const cmds: string[] = [];
        if (rule.forwardType === "iptables") {
          cmds.push(
            ...buildNftTransitionCleanupCmds(rule),
            ...buildIptablesForwardCleanupCmds(rule),
            ...buildCountingCleanupCmds(rule.sourcePort),
            ...buildAccessLimitCleanupCmds(rule.sourcePort, accessScopeForRule(rule)),
          );
          actions.push({
            ruleId: rule.id,
            op: "remove",
            forwardType: rule.forwardType,
            sourcePort: rule.sourcePort,
            targetIp: rule.targetIp,
            targetPort: rule.targetPort,
            protocol: rule.protocol,
            commands: cmds,
          });
        } else if (rule.forwardType === "nftables") {
          const removeAction = await buildDisabledRuleRemovalAction(rule);
          if (removeAction) actions.push(removeAction);
        } else if (rule.forwardType === "realm") {
          const svcName = realmServiceNameForPort(rule.sourcePort, rule.protocol);
          const realmConfigPath = realmConfigPathForPort(rule.sourcePort, rule.protocol);
          actions.push({
            ruleId: rule.id,
            op: "remove",
            forwardType: rule.forwardType,
            sourcePort: rule.sourcePort,
            targetIp: rule.targetIp,
            targetPort: rule.targetPort,
            protocol: rule.protocol,
            svcName,
            commands: [
              ...buildKernelForwardTransitionCleanupCmds(rule),
              removeManagedServiceCmd(svcName),
              killByPatternCmd(`[r]ealm .*${realmConfigPath}`),
              ...legacyRealmCleanupCmds(rule.sourcePort, rule.protocol),
              ...cleanupGuardBackendCmds(rule),
              `rm -f ${shQuote(realmConfigPath)} ${shQuote(`${realmConfigPath}.sha256`)} 2>/dev/null || true`,
              // 清理 conntrack 流量状态文件
              `rm -f /var/lib/forwardx-agent/traffic_${rule.sourcePort}.prev 2>/dev/null || true`,
              `rm -f /var/lib/forwardx-agent/port_${rule.sourcePort}.rule /var/lib/forwardx-agent/port_${rule.sourcePort}.tunnel 2>/dev/null || true`,
              ...buildCountingCleanupCmds(rule.sourcePort),
              ...buildAccessLimitCleanupCmds(rule.sourcePort, accessScopeForRule(rule)),
            ],
          });
        } else if (rule.forwardType === "socat") {
          const removeCmds: string[] = [];
          if (normalizeForwardRuleProtocol(rule.protocol) === "both") {
            const svcTcp = `forwardx-socat-tcp-${rule.sourcePort}`;
            const svcUdp = `forwardx-socat-udp-${rule.sourcePort}`;
            removeCmds.push(removeManagedServicesCmd(svcTcp, svcUdp));
          } else {
            const svcName = socatServiceNameForPort(rule.sourcePort, rule.protocol);
            removeCmds.push(removeManagedServiceCmd(svcName));
            removeCmds.push(...legacySocatCleanupCmds(rule.sourcePort, rule.protocol));
          }
          removeCmds.push(socatKillByProtocolCmd(rule.sourcePort, rule.protocol));
          removeCmds.push(...buildKernelForwardTransitionCleanupCmds(rule));
          removeCmds.push(...cleanupGuardBackendCmds(rule));
          // 清理 conntrack 流量状态文件
          removeCmds.push(`rm -f /var/lib/forwardx-agent/traffic_${rule.sourcePort}.prev 2>/dev/null || true`);
          removeCmds.push(`rm -f /var/lib/forwardx-agent/port_${rule.sourcePort}.rule /var/lib/forwardx-agent/port_${rule.sourcePort}.tunnel 2>/dev/null || true`);
          removeCmds.push(...buildCountingCleanupCmds(rule.sourcePort));
          for (const c of buildAccessLimitCleanupCmds(rule.sourcePort, accessScopeForRule(rule))) removeCmds.push(c);
          actions.push({
            ruleId: rule.id,
            op: "remove",
            forwardType: rule.forwardType,
            sourcePort: rule.sourcePort,
            targetIp: rule.targetIp,
            targetPort: rule.targetPort,
            protocol: rule.protocol,
            commands: removeCmds,
          });
        } else if (rule.forwardType === "nginx") {
          actions.push({
            ruleId: rule.id,
            op: "remove",
            forwardType: rule.forwardType,
            sourcePort: rule.sourcePort,
            targetIp: rule.targetIp,
            targetPort: rule.targetPort,
            protocol: rule.protocol,
            commands: [
              ...buildKernelForwardTransitionCleanupCmds(rule),
              ...buildNginxPortCleanupCmds(rule),
            ],
          });
        } else if (rule.forwardType === "gost") {
          const tunnel = (rule as any).tunnelId ? tunnelById.get((rule as any).tunnelId) as any : null;
          if (tunnel && isNginxTunnelMode(tunnel)) {
            actions.push({
              tunnelId: tunnel.id,
              statusType: "rule",
              ruleId: rule.id,
              op: "remove",
              forwardType: "nginx-tunnel",
              sourcePort: rule.sourcePort,
              targetIp: rule.targetIp,
              targetPort: rule.targetPort,
              protocol: rule.protocol,
              commands: [
                ...buildKernelForwardTransitionCleanupCmds(rule),
                ...buildNginxPortCleanupCmds(rule),
                ...cleanupGuardBackendCmds(rule),
              ],
            });
            continue;
          }
          const fxpRemoveKey = tunnel && isForwardXTunnel(tunnel)
            ? (await forwardXEntryRoute(tunnel)).key
            : "";
          const removeCmds: string[] = [
            ...buildKernelForwardTransitionCleanupCmds(rule),
            ...buildManagedPortCleanupCmds(rule.sourcePort, rule.protocol),
            ...cleanupGuardBackendCmds(rule),
          ];
          actions.push({
            tunnelId: tunnel ? tunnel.id : 0,
            statusType: tunnel ? "rule" : undefined,
            ruleId: rule.id,
            op: "remove",
            forwardType: rule.forwardType,
            sourcePort: rule.sourcePort,
            targetIp: rule.targetIp,
            targetPort: rule.targetPort,
            protocol: rule.protocol,
            commands: removeCmds,
            fxp: tunnel && isForwardXTunnel(tunnel) ? {
              role: "entry",
              transportVersion: forwardXTransportVersionForTunnel(tunnel),
              tunnelId: tunnel.id,
              ruleId: rule.id,
              listenPort: rule.sourcePort,
              protocol: rule.protocol,
              key: fxpRemoveKey || tunnelSecretSeed(tunnel),
            } : undefined,
          });
        }
      }
    }

    // 取走该主机的 pending 转发自测任务并标为 running
    if (runtimeDriftedRuleIds.length > 0) await db.markForwardRulesNotRunning(runtimeDriftedRuleIds);

    for (const rule of tunnelExitRules) {
      const tunnel = tunnelById.get((rule as any).tunnelId) as any;
      const policy = tunnel ? await tunnelProtocolPolicy(tunnel) : emptyProtocolPolicy;
      const tunnelProxyPlan = tunnelProxyProtocolPlan(rule);
      const useExitBridge = shouldUseProtocolGuard(rule, policy) || !!tunnelProxyPlan.exitBridgeReceive || !!tunnelProxyPlan.exitBridgeSend;
      if (tunnel && !isForwardXTunnel(tunnel) && useExitBridge) {
        const target = failoverTargetEndpoint(rule, "exitSend");
        guardRules.push({
          ruleId: rule.id,
          tunnelId: tunnel.id,
          listenPort: guardListenPort(rule),
          bindAddress: "127.0.0.1",
          targetIp: target.targetIp,
          targetPort: target.targetPort,
          protocol: normalizeForwardRuleProtocol(rule.protocol),
          policy,
          proxyProtocolReceive: !!tunnelProxyPlan.exitBridgeReceive,
          proxyProtocolSend: !!tunnelProxyPlan.exitBridgeSend,
          proxyProtocolVersion: proxyProtocolVersion(rule),
        });
      }
    }
    for (const rule of nginxTunnelExitRules) {
      const tunnel = tunnelById.get((rule as any).tunnelId) as any;
      if (!tunnel) continue;
      const policy = await tunnelProtocolPolicy(tunnel);
      if (shouldUseProtocolGuard(rule, policy)) {
        const target = failoverTargetEndpoint(rule);
        guardRules.push({
          ruleId: rule.id,
          tunnelId: tunnel.id,
          listenPort: guardListenPort(rule),
          bindAddress: "127.0.0.1",
          targetIp: target.targetIp,
          targetPort: target.targetPort,
          protocol: normalizeForwardRuleProtocol(rule.protocol),
          policy,
          proxyProtocolReceive: false,
          proxyProtocolSend: false,
          proxyProtocolVersion: proxyProtocolVersion(rule),
        });
      }
    }

    for (const rule of tunnelExitRules) {
      if (!runtimeBool(rule.isEnabled)) continue;
      const tunnel = tunnelById.get(Number(rule.tunnelId)) as any;
      if (isReverseTunnel(tunnel)) continue;
      for (const trafficPort of currentHostTunnelExitPortsForRule(rule, tunnel)) {
        if (!trafficPort) continue;
        protectActiveRulePort(rule, trafficPort);
        addRunningRule({
          ruleId: rule.id,
          tunnelId: tunnel ? Number(tunnel.id) : 0,
          sourcePort: trafficPort,
          targetIp: rule.targetIp,
          targetPort: rule.targetPort,
          protocol: rule.protocol,
          forwardType: tunnel && isForwardXTunnel(tunnel) ? "forwardx-tunnel-exit" : "gost-tunnel-exit",
          failover: failoverForCurrentHost(rule, tunnel, { listenPort: failoverProxyPort(rule) }),
        });
      }
    }
    for (const rule of nginxTunnelExitRules) {
      if (!runtimeBool(rule.isEnabled)) continue;
      const tunnel = tunnelById.get(Number(rule.tunnelId)) as any;
      for (const trafficPort of currentHostTunnelExitPortsForRule(rule, tunnel)) {
        if (!trafficPort) continue;
        protectActiveRulePort(rule, trafficPort);
        addRunningRule({
          ruleId: rule.id,
          tunnelId: tunnel ? Number(tunnel.id) : 0,
          sourcePort: trafficPort,
          targetIp: rule.targetIp,
          targetPort: rule.targetPort,
          protocol: rule.protocol,
          forwardType: "nginx-tunnel-exit",
          failover: failoverForCurrentHost(rule, tunnel, { listenPort: failoverProxyPort(rule) }),
        });
      }
    }

    const gostMultiHopRelayRules = await Promise.all(agentAllRules
      .filter((rule: any) => {
        if (!rule || runtimeBool(rule.pendingDelete) || !runtimeBool(rule.isEnabled) || !runtimeBool(rule.isRunning)) return false;
        if (rule.forwardType !== "gost" || !rule.tunnelId) return false;
        const tunnel = tunnelById.get(Number(rule.tunnelId)) as any;
        if (!tunnel || !isGostTunnelMode(tunnel) || !runtimeBool(tunnel.isEnabled)) return false;
        if (!isTunnelProtocolEnabled(forwardProtocolSettings, tunnel)) return false;
        if (!isRuleProtocolEnabled(forwardProtocolSettings, rule, tunnel)) return false;
        const hops = tunnelHopsByTunnelId.get(Number(tunnel.id));
        return Array.isArray(hops) && hops.length >= 3;
      })
      .map(async (rule: any) => {
        const tunnel = tunnelById.get(Number(rule.tunnelId)) as any;
        const hops = tunnelHopsByTunnelId.get(Number(tunnel.id)) || [];
        const hostIdx = hops.findIndex((hop: any) => Number(hop.hostId) === Number(host.id));
        if (hostIdx <= 0 || hostIdx >= hops.length - 1) return null;
        const currentHop = hops[hostIdx] as any;
        const nextHop = isTunnelRelayFailover(tunnel, hops) ? hops[hops.length - 1] : hops[hostIdx + 1] as any;
        const nextHost = await getHopDialAddress(nextHop, tunnel);
        const sourcePort = Number(currentHop.listenPort) || 0;
        const targetPort = Number(nextHop.listenPort) || 0;
        if (!sourcePort || !targetPort || !nextHost) return null;
        return {
          ruleId: Number(rule.id),
          tunnelId: Number(tunnel.id),
          sourcePort,
          targetIp: nextHost,
          targetPort,
          protocol: "tcp",
          forwardType: "gost-tunnel-hop",
        };
      }));
    for (const runningRule of gostMultiHopRelayRules) {
      if (runningRule) addRunningRule(runningRule);
    }

    for (const runningRule of runningRules) {
      const port = Number(runningRule.sourcePort || 0);
      if (port > 0) expectedRulePorts.add(runtimePortProtocolKey(port, runningRule.protocol));
      if (port > 0) expectedRuleIdentityKeys.add(ruleRuntimeIdentityKey(runningRule.ruleId, port, runningRule.protocol));
      if (port > 0) expectedRulePortIdentityKeys.add(ruleRuntimePortIdentityKey(runningRule.ruleId, port));
    }
    if (hasReportedRuntimeState) {
      const ruleActionPorts = new Set<string>();
      const ruleActionPortIdentityKeys = new Set<string>();
      const applyPortsByRuleId = new Map<number, Set<number>>();
      const tunnelActionPorts = new Set<number>();
      for (const action of actions) {
        const port = Number(action?.sourcePort || 0);
        if (port <= 0) continue;
        const statusType = String(action?.statusType || "");
        const ruleId = Number(action?.ruleId || 0);
        const tunnelId = Number(action?.tunnelId || 0);
        if (ruleId > 0 || statusType === "rule") {
          ruleActionPorts.add(runtimePortProtocolKey(port, action?.protocol));
          ruleActionPortIdentityKeys.add(ruleRuntimePortIdentityKey(ruleId, port));
          if (action?.op === "apply" && ruleId > 0) {
            const applyPorts = applyPortsByRuleId.get(ruleId) || new Set<number>();
            applyPorts.add(port);
            applyPortsByRuleId.set(ruleId, applyPorts);
          }
        } else if (tunnelId > 0 || statusType === "tunnel") {
          tunnelActionPorts.add(port);
        }
      }
      // 稳定身份护栏：一个上报端口的 ruleId 若属于面板已知、启用、未删除的规则
      // （无论本机自有还是跨主机隧道 entry/exit/hop 规则），说明该端口很可能是合法的，
      // 只是本轮运行态推导（如出口端口计算）出现了瞬时缺口。对这类端口施加迟滞：
      // 必须连续多轮心跳都判为孤儿才真正拆除，杜绝与 apply 形成抖动死循环。
      const knownEnabledRuleIds = new Set<number>();
      for (const rule of agentAllRules as any[]) {
        if (!rule || runtimeBool(rule.pendingDelete) || !runtimeBool(rule.isEnabled)) continue;
        const ruleId = Number(rule.id || 0);
        if (ruleId > 0) knownEnabledRuleIds.add(ruleId);
      }
      const orphanStreaks = getOrphanPortStreaks(Number(host.id));
      const seenOrphanKeys = new Set<string>();
      for (const localRule of reportedLocalRules) {
        const port = Number(localRule.port || 0);
        if (port <= 0) continue;
        const localRuntimeKey = runtimePortProtocolKey(port, localRule.protocol || "both");
        const reportedRuleId = Number(localRule.ruleId || 0);
        const localIdentityKey = ruleRuntimeIdentityKey(reportedRuleId, port, localRule.protocol || "both");
        const localPortIdentityKey = ruleRuntimePortIdentityKey(reportedRuleId, port);
        const expectedIdentity = !!localIdentityKey && expectedRuleIdentityKeys.has(localIdentityKey);
        const expectedPortIdentity = !!localPortIdentityKey && expectedRulePortIdentityKeys.has(localPortIdentityKey);
        if (expectedIdentity || expectedPortIdentity || (!reportedRuleId && expectedRulePorts.has(localRuntimeKey)) || ruleActionPorts.has(localRuntimeKey) || (!!localPortIdentityKey && ruleActionPortIdentityKeys.has(localPortIdentityKey))) continue;
        // A replacement apply for this same rule proves that an old listener was
        // superseded by an edit. Remove it in this batch; without that concrete
        // replacement, retain orphan hysteresis for transient runtime gaps.
        const replacementPorts = applyPortsByRuleId.get(reportedRuleId);
        const supersededByRuleEdit = !!replacementPorts
          && (replacementPorts.size > 1 || !replacementPorts.has(port));
        const guarded = !supersededByRuleEdit
          && reportedRuleId > 0
          && knownEnabledRuleIds.has(reportedRuleId);
        const orphanKey = localIdentityKey || `unknown:${localRuntimeKey}`;
        if (guarded) {
          seenOrphanKeys.add(orphanKey);
          const streak = (orphanStreaks.get(orphanKey) || 0) + 1;
          orphanStreaks.set(orphanKey, streak);
          if (streak < AGENT_ORPHAN_REMOVE_MIN_STREAK) {
            appendPanelLog("info", `[AgentReconcile] host=${host.id} port=${port} protocol=${normalizeForwardRuleProtocol(localRule.protocol, "both")} rule=${reportedRuleId} suspected-orphan streak=${streak}/${AGENT_ORPHAN_REMOVE_MIN_STREAK}; defer removal (identity known, likely transient runtime gap)`);
            continue;
          }
          appendPanelLog("warn", `[AgentReconcile] host=${host.id} port=${port} protocol=${normalizeForwardRuleProtocol(localRule.protocol, "both")} rule=${reportedRuleId} orphan confirmed after ${streak} heartbeats; removing`);
        }
        actions.push(buildGenericLocalRuleRemovalAction(localRule));
        ruleActionPorts.add(localRuntimeKey);
        orphanStreaks.delete(orphanKey);
      }
      // 端口一旦重新匹配上规则（不再进入上面的孤儿分支），清零其迟滞计数。
      for (const orphanKey of Array.from(orphanStreaks.keys())) {
        if (!seenOrphanKeys.has(orphanKey)) orphanStreaks.delete(orphanKey);
      }
      if (orphanStreaks.size === 0) agentOrphanPortStreakCache.delete(Number(host.id));
      for (const localTunnel of localTunnelsByPort.values()) {
        const port = Number(localTunnel.port || 0);
        if (port <= 0 || expectedTunnelPorts.has(port) || tunnelActionPorts.has(port)) continue;
        actions.push(buildGenericLocalTunnelRemovalAction(localTunnel));
        tunnelActionPorts.add(port);
      }
    }

    const forwardGroupProbeMap = new Map<string, any>();
    const forwardGroupProbeTopology = await db.getForwardGroupProbeTopologyForHost(Number(host.id));
    for (const group of forwardGroupProbeTopology.chainGroups as any[]) {
      const probes = group.probes as any[];
      const topologyKey = forwardGroupProbeTopologyKey(Number(group.groupId), probes);
      for (const probe of probes) {
        if (Number(probe.fromHostId) !== Number(host.id)) continue;
        const key = `${probe.groupId}:${probe.hopIndex}:${probe.targetIp}:${probe.targetPort}:${probe.method}`;
        forwardGroupProbeMap.set(key, {
          groupId: probe.groupId,
          targetIp: probe.targetIp,
          targetPort: probe.targetPort,
          method: probe.method,
          hopIndex: probe.hopIndex,
          hopCount: probe.hopCount,
          probeKey: `forward-group:${Number(probe.groupId)}:host:${Number(host.id)}:hop:${Number(probe.hopIndex)}/${Number(probe.hopCount)}:${String(probe.targetIp).toLowerCase()}:${Number(probe.targetPort) || 0}:${String(probe.method || "tcp").toLowerCase()}`,
          topologyKey,
        });
      }
    }
    for (const probe of forwardGroupProbeTopology.chinaHealthProbes as any[]) {
      const key = `china:${probe.groupId}:${probe.memberId}:${probe.targetIp}:${probe.targetPort}`;
      forwardGroupProbeMap.set(key, {
        groupId: probe.groupId,
        memberId: probe.memberId,
        probeType: "china",
        targetIp: probe.targetIp,
        targetPort: probe.targetPort,
        method: "tcp",
        hopIndex: 0,
        hopCount: 1,
        probeKey: `forward-group:${Number(probe.groupId)}:host:${Number(host.id)}:china:${Number(probe.memberId)}:${String(probe.targetIp).toLowerCase()}:${Number(probe.targetPort) || 0}`,
        topologyKey: `forward-group:${Number(probe.groupId)}:china:${Number(probe.memberId)}`,
        failoverSeconds: Math.max(10, Number(probe.failoverSeconds || 60)),
        recoverSeconds: Math.max(10, Number(probe.recoverSeconds || 120)),
      });
    }
    for (const probe of forwardGroupProbeTopology.entryHealthProbes as any[]) {
      const key = `entry:${probe.groupId}:${probe.memberId}`;
      forwardGroupProbeMap.set(key, {
        groupId: probe.groupId,
        memberId: probe.memberId,
        probeType: "entry",
        targetIp: "",
        targetPort: 0,
        method: "self",
        hopIndex: 0,
        hopCount: 1,
        probeKey: `forward-group:${Number(probe.groupId)}:host:${Number(host.id)}:entry:${Number(probe.memberId)}`,
        topologyKey: `forward-group:${Number(probe.groupId)}:entry:${Number(probe.memberId)}`,
        failoverSeconds: Math.max(10, Number(probe.failoverSeconds || 60)),
        recoverSeconds: Math.max(10, Number(probe.recoverSeconds || 120)),
      });
    }
    const forwardGroupProbes = Array.from(forwardGroupProbeMap.values());
    const ruleLatencyProbes = (agentAllRules as any[])
      .filter((rule: any) => {
        if (!rule || runtimeBool(rule.pendingDelete) || !runtimeBool(rule.isEnabled) || !runtimeBool(rule.isRunning)) return false;
        const tunnelId = Number(rule.tunnelId || 0);
        if (tunnelId <= 0) return false;
        const tunnel = tunnelById.get(tunnelId) as any;
        return !!tunnel
          && runtimeBool(tunnel.isEnabled)
          && isTunnelProtocolEnabled(forwardProtocolSettings, tunnel)
          && isRuleProtocolEnabled(forwardProtocolSettings, rule, tunnel);
      })
      .map((rule: any) => {
        const probe = buildTunnelRuleLatencyProbe({
          hostId: host.id,
          rule,
          tunnel: tunnelById.get(Number(rule.tunnelId || 0)),
          targetIp: processTarget(rule),
        });
        return probe ? {
          ...probe,
          forwardGroupHealth: forwardGroupHealthByRuleId.get(Number(rule.id)),
        } : null;
      })
      .filter(Boolean)
      .sort((left: any, right: any) => Number(left.ruleId) - Number(right.ruleId));
    const hostProbeServices = await db.getHostProbeTasksForHost(host.id);

    if (isAgentVersionAtLeast(String((host as any).agentVersion || ""), AGENT_FORWARDX_WIREGUARD_VERSION)) {
      for (const tunnel of hostTunnels as any[]) {
        if (!isForwardXWireGuardV2(tunnel)) continue;
        const tunnelProtocolEnabled = isTunnelProtocolEnabled(forwardProtocolSettings, tunnel);
        const enabled = runtimeBool(tunnel.isEnabled) && tunnelProtocolEnabled;
        const plan = enabled ? await getCurrentHostForwardXWireGuardPlan(tunnel) : null;
        if (enabled && !plan) continue;
        actions.push({
          tunnelId: Number(tunnel.id),
          statusType: "runtime",
          ruleId: 0,
          op: enabled ? "apply" : "remove",
          forwardType: "forwardx-wireguard",
          sourcePort: 0,
          targetIp: "",
          targetPort: 0,
          protocol: "udp",
          commands: [],
          wireGuard: plan || undefined,
          reportStatus: false,
        });
      }
    }

    const { agentUpgrade, panelMigration, panelUrl } = await heartbeatUpgrade(host, agentVersion, responseIssuedAt);

    // Do not mark plugin sync as delivered while an Agent is first uploading its
    // local runtime snapshot. Desired state is intentionally withheld for that
    // response, so caching the plugin action here would otherwise lose it until
    // the five-minute plugin retry window expires.
    const deferActionsForLocalState = shouldDeferAgentWorkForLocalState({
      supportsDesiredState: true,
      requestLocalState: localRuntimeState.requestLocalState,
    });
    const selfTests: any[] = [];
    if (!deferActionsForLocalState) {
      const pendingTests = await db.getPendingForwardTestsByHost(host.id);
      for (const t of pendingTests) {
        const claimed = await db.markForwardTestRunning(t.id);
        if (!claimed) continue;
        const meta = parseSelfTestMeta((t as any).requestMessage ?? (t as any).message);
        const metaSelfTest = buildMetaAgentSelfTestPayload(t, meta);
        if (metaSelfTest) {
          selfTests.push(withReverseProbe(metaSelfTest));
          continue;
        }
        const payload = await pendingRuleSelfTest(t);
        if (payload) selfTests.push(payload);
      }
    }
    const pluginSyncTasks = await buildPluginHostAssetSyncActions(Number(host.id));
    const reportedPluginInventory = reportedPluginInventoryForFastPath;
    let pluginSyncActionQueued = false;
    for (const pluginSyncTask of pluginSyncTasks) {
      const reportedPluginVersion = reportedPluginInventory?.versions.get(pluginSyncTask.pluginId) || "";
      const syncConfirmed = !!reportedPluginInventory && (pluginSyncTask.expectAbsent
        ? !reportedPluginInventory.versions.has(pluginSyncTask.pluginId)
          && !reportedPluginInventory.syncSignatures.has(pluginSyncTask.pluginId)
        : reportedPluginVersion === pluginSyncTask.pluginVersion
          && reportedPluginInventory.syncSignatures.get(pluginSyncTask.pluginId) === pluginSyncTask.syncSignature);
      if (syncConfirmed) continue;
      const pluginSyncAction = {
        statusType: "runtime",
        ruleId: 0,
        tunnelId: 0,
        pluginId: pluginSyncTask.pluginId,
        op: "apply",
        forwardType: pluginSyncTask.forwardType,
        sourcePort: 0,
        targetIp: "",
        targetPort: 0,
        protocol: "tcp",
        knownRunning: false,
        reportStatus: true,
        failureMessage: `插件 ${pluginSyncTask.pluginId} 资源同步失败，请检查 Agent 日志`,
        commands: pluginSyncTask.commands,
      } as any;
      const repairResendMs = reportedPluginInventory && reportedPluginVersion !== pluginSyncTask.pluginVersion
        ? 5_000
        : AGENT_PLUGIN_SYNC_RESEND_MS;
      if (!deferActionsForLocalState && shouldSendPluginSyncAction(Number(host.id), pluginSyncAction, responseIssuedAt, repairResendMs)) {
        actions.push(pluginSyncAction);
        pluginSyncActionQueued = true;
        appendPanelLog(
          "info",
          `[Plugin] sync queued plugin=${pluginSyncTask.pluginId} usageView=${pluginSyncTask.usageViewId} host=${host.id} name=${String(host.name || "-")}`,
        );
      }
    }

    const dnsRuntimeChanged = dnsChangedReports.length > 0;
    const gostRuntimeConfigChanged = actions.some((action) => actionMayAffectRuntimeFamily(action, SHARED_GOST_FORWARD_TYPES)) || dnsChangedReports.some((report: any) => report?.scope !== "nginx-upstream");
    const nginxRuntimeConfigChanged = actions.some((action) => actionMayAffectRuntimeFamily(action, SHARED_NGINX_FORWARD_TYPES)) || dnsRuntimeChanged;
    const reportedGostRuntimeServices = reportedRuntimeServices.filter((service: AgentLocalRuntimeServiceState) => {
      const name = String(service?.name || "").trim();
      return name === RUNTIME_SERVICE_NAME || name === TUNNEL_RUNTIME_SERVICE_NAME;
    });
    const reportedGostHasWork = reportedGostRuntimeServices.some((service: AgentLocalRuntimeServiceState) => service?.hasWork === true);
    const gostMultiHopRuntimeDesired = (hostTunnels as any[]).some((tunnel: any) => {
      if (!tunnel || !runtimeBool(tunnel.isEnabled) || !isGostTunnelMode(tunnel) || !isTunnelProtocolEnabled(forwardProtocolSettings, tunnel)) return false;
      const hops = tunnelHopsByTunnelId.get(Number(tunnel.id));
      if (!Array.isArray(hops) || hops.length < 2) return false;
      const hostIndex = hops.findIndex((hop: any) => Number(hop?.hostId || 0) === Number(host.id));
      return hostIndex >= 0 && hostIndex < hops.length - 1;
    });
    const gostDesiredRelevant = gostServiceConfig.length > 0
      || tunnelExitRules.length > 0
      || sharedGostExitPlans.length > 0
      || gostMultiHopRuntimeDesired;
    const reportedNginxRuntimeService = reportedRuntimeServices.find((service: AgentLocalRuntimeServiceState) => (
      String(service?.name || "").trim() === NGINX_SERVICE_NAME
    ));
    const reportedNginxHasWork = reportedNginxRuntimeService?.hasWork === true;
    const nginxDesiredRelevant = (agentHostRules as any[]).some((rule: any) => {
      if (!rule || runtimeBool(rule.pendingDelete) || !runtimeBool(rule.isEnabled)) return false;
      if (rule.forwardType === "nginx") {
        return isRuleProtocolEnabled(forwardProtocolSettings, rule, null);
      }
      if (rule.forwardType !== "gost" || !rule.tunnelId) return false;
      const tunnel = tunnelById.get(Number(rule.tunnelId)) as any;
      return !!tunnel
        && runtimeBool(tunnel.isEnabled)
        && isNginxTunnelMode(tunnel)
        && isCurrentHostTunnelEntry(tunnel)
        && isTunnelProtocolEnabled(forwardProtocolSettings, tunnel)
        && isRuleProtocolEnabled(forwardProtocolSettings, rule, tunnel);
    }) || nginxTunnelExitRules.length > 0 || (hostTunnels as any[]).some((tunnel: any) => (
      !!tunnel
      && runtimeBool(tunnel.isEnabled)
      && isNginxTunnelMode(tunnel)
      && isTunnelProtocolEnabled(forwardProtocolSettings, tunnel)
      && (
        Number(tunnel.exitHostId) === Number(host.id)
        || tunnelExtraExitNodes(tunnel).some((node: any) => Number(node?.hostId || 0) === Number(host.id))
      )
    ));
    const managedPortTopologyChanged = actions.some((action: any) => (
      action?.statusType !== "runtime"
      && Number(action?.sourcePort || 0) > 0
      && (action?.op === "apply" || action?.op === "remove")
    ));
    const desiredMimicInterfaces = new Set(Array.from(mimicFiltersByInterface.keys()));
    const approvedMimicRemovals = approveMimicInterfaceRemovals({
      hostId: Number(host.id),
      desiredInterfaces: desiredMimicInterfaces,
      reportedInterfaces: reportedMimicInterfaces,
      completeSnapshot: hasReportedRuntimeState && !localRuntimeState.requestLocalState,
      rebootDetected: rebootDetected || processRestartDetected,
      now: responseIssuedAt,
    });
    const mimicRuntimeSyncWanted = mimicFiltersByInterface.size > 0
      || mimicRequestedWithoutInterface
      || approvedMimicRemovals.size > 0;
    const mimicRuntimeTopologyMismatch = desiredMimicInterfaces.size !== reportedMimicInterfaces.size
      || Array.from(desiredMimicInterfaces).some((iface) => !reportedMimicInterfaces.has(iface));
    const mimicDesiredPlanSignature = JSON.stringify({
      requestedWithoutInterface: mimicRequestedWithoutInterface,
      interfaces: Array.from(mimicFiltersByInterface.entries())
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([iface, filters]) => [iface, Array.from(filters).sort()]),
    });
    const mimicResourceRevisionSignature = desiredMimicInterfaces.size > 0
      ? await getMimicLifecycleRevisionSignature(Array.from(mimicLifecycleResources.values()))
      : "";
    const mimicRuntimeLifecycleToken = mimicRuntimeLifecycles.observe({
      hostId: Number(host.id),
      planSignature: mimicDesiredPlanSignature,
      resourceRevisionSignature: mimicResourceRevisionSignature,
      desired: desiredMimicInterfaces.size > 0,
      repairNeeded: desiredMimicInterfaces.size > 0
        && (mimicRuntimeServiceUnhealthy || mimicRuntimeTopologyMismatch),
      revision: configRevision,
    });
    const runtimeSyncBootstrap = !hasReportedRuntimeState || localRuntimeState.requestLocalState;
    const gostReconcileCandidate = shouldReconcileGostRuntime({
      configChanged: gostRuntimeConfigChanged,
      serviceUnhealthy: gostRuntimeServiceUnhealthy,
      bootstrap: runtimeSyncBootstrap,
      desiredRelevant: gostDesiredRelevant,
      reportedHasWork: reportedGostHasWork,
    });
    const gostReconcileInterval = reportedGostHasWork && !gostDesiredRelevant
      ? AGENT_RUNTIME_SYNC_REPAIR_RESEND_MS
      : AGENT_GOST_RUNTIME_RECONCILE_MS;
    const gostPeriodicReconcileDue = gostReconcileCandidate && runtimeSyncReconcileDue(
      Number(host.id),
      "gost-runtime-sync",
      responseIssuedAt,
      gostReconcileInterval,
    );
    // Outbound GOST registrations have no local rule actions. Check the
    // desired config signature even when only the exit's registrations changed.
    const gostModelMayHaveChanged = gostManagedConfigs.length > 0 || (forceReconcile && reportedGostHasWork);
    if (!deferActionsForLocalState && (
      gostRuntimeConfigChanged
      || gostRuntimeServiceUnhealthy
      || runtimeSyncBootstrap
      || gostModelMayHaveChanged
      || gostPeriodicReconcileDue
    )) {
      const runtimeSyncAction = {
        statusType: "runtime",
        ruleId: 0,
        tunnelId: 0,
        op: "apply",
        forwardType: "gost-runtime-sync",
        sourcePort: 0,
        targetIp: "",
        targetPort: 0,
        protocol: "tcp",
        knownRunning: false,
        forceRuntimeSync: gostRuntimeConfigChanged
          || gostRuntimeServiceUnhealthy
          || runtimeSyncBootstrap
          || gostPeriodicReconcileDue,
        commands: await buildGostRuntimeSyncCmds(),
        managedConfigs: gostManagedConfigs,
      } as any;
      const runtimeRepairResendMs = gostRuntimeServiceUnhealthy
        ? AGENT_RUNTIME_SYNC_REPAIR_RESEND_MS
        : gostReconcileInterval;
      if (shouldSendRuntimeSyncAction(
        Number(host.id),
        runtimeSyncAction,
        gostRuntimeConfigChanged || runtimeSyncBootstrap,
        responseIssuedAt,
        runtimeRepairResendMs,
      )) {
        actions.push(runtimeSyncAction);
        if (reportedGostHasWork && !gostDesiredRelevant) {
          appendPanelLog("warn", `[GostRuntime] stale shared runtime cleanup queued host=${host.id} name=${String(host.name || "-")}`);
        }
      }
    }
    const nginxReconcileCandidate = shouldReconcileNginxRuntime({
      configChanged: nginxRuntimeConfigChanged,
      serviceUnhealthy: nginxRuntimeServiceUnhealthy,
      bootstrap: runtimeSyncBootstrap,
      desiredRelevant: nginxDesiredRelevant,
      reportedHasWork: reportedNginxHasWork,
    });
    const nginxReconcileInterval = reportedNginxHasWork && !nginxDesiredRelevant
      ? AGENT_RUNTIME_SYNC_REPAIR_RESEND_MS
      : AGENT_NGINX_RUNTIME_RECONCILE_MS;
    const nginxPeriodicReconcileDue = nginxReconcileCandidate && runtimeSyncReconcileDue(
      Number(host.id),
      "nginx-runtime-sync",
      responseIssuedAt,
      nginxReconcileInterval,
    );
    const nginxFallbackExitDesired = nginxDesiredRelevant && (hostTunnels as any[]).some((tunnel) =>
      fallbackExitTunnelIds.has(Number(tunnel.id)) && isNginxTunnelMode(tunnel) && isCurrentHostTunnelEntry(tunnel));
    const nginxModelMayHaveChanged = nginxFallbackExitDesired || (reportedNginxHasWork && managedPortTopologyChanged);
    if (!deferActionsForLocalState && (
      nginxRuntimeConfigChanged
      || nginxRuntimeServiceUnhealthy
      || runtimeSyncBootstrap
      || nginxModelMayHaveChanged
      || nginxPeriodicReconcileDue
    )) {
      const nginxRuntimePlan = await getNginxRuntimeSyncPlan();
      const nginxRuntimeSyncAction = {
        statusType: "runtime",
        ruleId: 0,
        tunnelId: 0,
        op: "apply",
        forwardType: "nginx-runtime-sync",
        sourcePort: 0,
        targetIp: "",
        targetPort: 0,
        protocol: "tcp",
        knownRunning: false,
        forceRuntimeSync: true,
        preCommands: nginxRuntimePlan.preCommands,
        commands: nginxRuntimePlan.commands,
        managedConfigs: nginxRuntimePlan.managedConfigs,
      } as any;
      const runtimeRepairResendMs = nginxRuntimeServiceUnhealthy
        ? AGENT_RUNTIME_SYNC_REPAIR_RESEND_MS
        : nginxReconcileInterval;
      if (shouldSendRuntimeSyncAction(
        Number(host.id),
        nginxRuntimeSyncAction,
        nginxRuntimeConfigChanged || runtimeSyncBootstrap,
        responseIssuedAt,
        runtimeRepairResendMs,
      )) {
        actions.push(nginxRuntimeSyncAction);
        if (reportedNginxHasWork && !nginxDesiredRelevant) {
          appendPanelLog("warn", `[NginxRuntime] stale shared runtime cleanup queued host=${host.id} name=${String(host.name || "-")}`);
        }
      }
    }
    if (!deferActionsForLocalState && mimicRuntimeSyncWanted) {
      const mimicDnsRefreshToken = anyTunnelDnsRefresh(
        (hostTunnels as any[]).filter((tunnel: any) => tunnelNeedsMimic(tunnel)),
      ) ? dnsRuntimeRefreshToken : "";
      const mimicLogIfaces = Array.from(new Set([
        ...(hostInterface ? [hostInterface] : []),
        ...Array.from(mimicFiltersByInterface.keys()),
        ...Array.from(reportedMimicInterfaces),
      ])).sort();
      const mimicLogPlan = mimicLogIfaces.map((iface) => {
        const filters = Array.from(mimicFiltersByInterface.get(iface) || []).sort();
        const reported = reportedMimicServicesByInterface.get(iface);
        const active = reported ? (reported.active ? "yes" : "no") : "-";
        const hooks = reported ? (reported.hooksReady === true ? "ready" : reported.hooksReady === false ? "missing" : "unknown") : "-";
        const state = reported ? String(reported.connectionState || reported.status || "unknown") : "-";
        return `${iface}{desired=${filters.length ? compactMimicFiltersForLog(filters) : "-"} reported=${reported ? "yes" : "no"} active=${active} hooks=${hooks} state=${state}}`;
      }).join(" ");
      const mimicLogSignature = JSON.stringify({
        hostInterface,
        requestedWithoutInterface: mimicRequestedWithoutInterface,
        dnsRefresh: !!mimicDnsRefreshToken,
        plan: mimicLogPlan,
      });
      if (shouldLogMimicRuntimePlan(Number(host.id), mimicLogSignature)) {
        appendPanelLog("info", `[Mimic] runtime plan host=${host.id} iface=${hostInterface || "-"} requestedWithoutInterface=${mimicRequestedWithoutInterface} dnsRefresh=${!!mimicDnsRefreshToken} ${mimicLogPlan || "plan=-"}`);
      }
      const mimicCommandPlan = buildMimicRuntimeSyncCmds(
        mimicRuntimeLifecycleToken,
        mimicDnsRefreshToken,
        approvedMimicRemovals,
      );
      const mimicRuntimeSyncAction = {
        statusType: "runtime",
        ruleId: 0,
        tunnelId: 0,
        op: "apply",
        forwardType: "mimic-runtime-sync",
        sourcePort: 0,
        targetIp: "",
        targetPort: 0,
        protocol: "udp",
        knownRunning: false,
        forceRuntimeSync: true,
        reportStatus: true,
        requiresMimicEnvironment: mimicFiltersByInterface.size > 0 || mimicRequestedWithoutInterface,
        failureMessage: "mimic UDP 混淆同步失败，请检查主机网卡、mimic/mimic-dkms 环境和 Agent 日志",
        commands: mimicCommandPlan.commands,
        removalCommands: mimicCommandPlan.removalCommands,
        removalToken: Array.from(approvedMimicRemovals.entries()).sort().map(([iface, token]) => `${iface}:${token}`).join(","),
        rollbackCommands: mimicCommandPlan.rollbackCommands,
      } as any;
      if (shouldSendRuntimeSyncAction(
        Number(host.id),
        mimicRuntimeSyncAction,
        false,
        responseIssuedAt,
        mimicRuntimeServiceUnhealthy || mimicRuntimeTopologyMismatch || runtimeSyncBootstrap
          ? AGENT_RUNTIME_SYNC_REPAIR_RESEND_MS
          : AGENT_MIMIC_RUNTIME_RECONCILE_MS,
      )) {
        actions.push(mimicRuntimeSyncAction);
      }
    }

    if (recoverableRuntimeRules.length > 0) {
      await mapWithConcurrency(recoverableRuntimeRules, 16, async rule => {
        await db.updateRuleRunningStatus(Number(rule.id), true, null);
        rule.isRunning = true;
      });
      appendPanelLog(
        "info",
        `[AgentReconcile] host=${host.id} recovered running state from local listeners rules=${recoverableRuntimeRules.map(rule => Number(rule.id)).join(",")}`,
      );
    }

    if (!deferActionsForLocalState) {
      const ipLimits = ipAccessLimitSpecs((agentHostRules as any[]).filter(rule => (
        rule && !runtimeBool(rule.pendingDelete) && runtimeBool(rule.isEnabled)
        && isRuleProtocolEnabled(forwardProtocolSettings, rule, tunnelById.get(Number(rule.tunnelId || 0)) || null)
      )), userAccessLimits);
      const limitAction = ipAccessLimitAction(ipLimits, req.body.ipAccessLimitsSupported === true);
      if (limitAction) actions.push(limitAction);
      const connectionLimits = connectionLimitSpecs((agentHostRules as any[]).filter(rule => (
        rule && !runtimeBool(rule.pendingDelete) && runtimeBool(rule.isEnabled)
        && isRuleProtocolEnabled(forwardProtocolSettings, rule, tunnelById.get(Number(rule.tunnelId || 0)) || null)
      )), userAccessLimits);
      const connectionAction = connectionLimitAction(connectionLimits, req.body.connectionLimitsSupported === true);
      if (connectionAction) actions.push(connectionAction);
    }
    const effectiveActions = dropStalePortRemoveActions(actions, protectedRuleRemoveActionKeys);
    for (const action of effectiveActions) {
      if (action.op === "remove" && Array.isArray(action.commands)) {
        action.commands = batchServiceRemovalCommands(action.commands);
      }
    }
    const actionBatchIssuedAt = resolveActionBatchIssuedAt(Number(host.id), effectiveActions, responseIssuedAt);
    const actionIssuedAts = resolveActionIssuedAts(Number(host.id), effectiveActions, responseIssuedAt, configRevision);
    const ruleByIdForDesired = new Map((rules as any[]).map((rule: any) => [Number(rule.id), rule]));
    const desiredKnownRunning = (action: any) => {
      if (action?.op === "remove") return true;
      if (action?.statusType === "runtime") return false;
      const ruleId = Number(action?.ruleId || 0);
      if (ruleId > 0) {
        const rule = ruleByIdForDesired.get(ruleId) as any;
        const sourcePort = Number(action?.sourcePort || 0);
        if (rule && hasReportedRuntimeState && sourcePort > 0) {
          return localRuleMatches(rule, String(action?.forwardType || rule.forwardType || ""), sourcePort);
        }
        return runtimeBool(rule?.isRunning);
      }
      const tunnelId = Number(action?.tunnelId || 0);
      if (tunnelId > 0) {
        const sourcePort = Number(action?.sourcePort || 0);
        if (hasReportedRuntimeState && sourcePort > 0) {
          return localTunnelMatches(tunnelId, String(action?.forwardType || ""), sourcePort);
        }
        const tunnel = tunnelById.get(tunnelId) as any;
        return runtimeBool(tunnel?.isRunning) || isTunnelRuntimeHostReady(tunnelId, Number(host.id));
      }
      return false;
    };
    const normalizedActions = effectiveActions.map((action: any, index: number) => {
      const statusType = action.statusType || (Number(action.ruleId) > 0 ? "rule" : (Number(action.tunnelId) > 0 ? "tunnel" : undefined));
      const normalized = {
        ...action,
        issuedAt: Number(action.issuedAt) || actionIssuedAts[index] || actionBatchIssuedAt,
        configRevision,
        knownRunning: typeof action.knownRunning === "boolean" ? action.knownRunning : desiredKnownRunning(action),
        statusType,
        // A persisted local listener can satisfy the desired state without an
        // apply. Request its acknowledgement when the panel still needs one,
        // including rule statuses cancelled by a newer configuration batch.
        ...((statusType === "tunnel" || (statusType === "rule"
          && !runtimeBool((ruleByIdForDesired.get(Number(action.ruleId)) as any)?.isRunning)))
          && action.op === "apply" && action.reportStatus === undefined
          ? { reportStatus: true }
          : {}),
      };
      return { ...normalized, configHash: hashConfig(normalized) };
    });
    if (!deferActionsForLocalState) {
      const runningRuleKeys = new Set(runningRules.map((rule: any) => ruleRuntimeIdentityKey(rule.ruleId, rule.sourcePort, rule.protocol)));
      for (const action of normalizedActions) {
        if (action.op !== "apply" || !Number(action.ruleId) || !Number(action.sourcePort)) continue;
        const key = ruleRuntimeIdentityKey(action.ruleId, action.sourcePort, action.protocol);
        if (runningRuleKeys.has(key)) continue;
        addRunningRule({
          ruleId: Number(action.ruleId),
          tunnelId: Number(action.tunnelId || 0) || undefined,
          sourcePort: Number(action.sourcePort),
          targetIp: String(action.targetIp || ""),
          targetPort: Number(action.targetPort || 0),
          protocol: action.protocol || "tcp",
          forwardType: action.forwardType || "unknown",
          failover: action.failover,
        });
        runningRuleKeys.add(key);
      }
    }
    const actionRank = (action: any) => (
      action.statusType === "runtime" ? 0 : action.op === "apply" ? 1 : 2
    );
    const orderedActions = normalizedActions.slice().sort((a: any, b: any) => actionRank(a) - actionRank(b));
    const activeWorkActions = deferActionsForLocalState ? [] : orderedActions.filter((action: any) => action.op === "remove" || !action.knownRunning);
    const recoveryWasInProgress = recoveryTriggered
      || (!!previousHost.agentRecoveryStartedAt && !previousHost.agentRecoveryCompletedAt);
    if (recoveryWasInProgress) {
      const currentApplyCount = activeWorkActions.filter((action: any) => action.op === "apply").length;
      const expected = recoveryTriggered
        ? orderedActions.filter((action: any) => action.op === "apply").length
        : Math.max(Number(previousHost.agentRecoveryExpected || 0), currentApplyCount);
      const ready = Math.max(0, expected - currentApplyCount);
      const enabledRules=agentHostRules.filter(rule=>runtimeBool(rule.isEnabled) && !runtimeBool(rule.pendingDelete) && isRuleProtocolEnabled(forwardProtocolSettings, rule, tunnelForRule(rule)));
      const readyRules=enabledRules.filter(rule=>runtimeBool(rule.isRunning)).length;
      const completed = familyErrors.size===0 && !deferActionsForLocalState && activeWorkActions.length === 0 && readyRules===enabledRules.length;
      const progressChanged=recoveryTriggered || previousHost.agentPendingActions!==activeWorkActions.length || previousHost.agentReadyRules!==readyRules || previousHost.agentExpectedRules!==enabledRules.length+familyErrors.size;
      await db.updateHostHeartbeat(host.id, {
        agentPendingActions:activeWorkActions.length, agentReadyRules:readyRules, agentExpectedRules:enabledRules.length+familyErrors.size,
        ...(progressChanged || completed ? {agentRecoveryProgressAt:new Date()}:{}),
        agentRecoveryExpected: expected,
        agentRecoveryReady: completed ? expected : ready,
        ...(completed ? { agentRecoveryCompletedAt: new Date() } : {}),
      } as any);
      if (completed && !previousHost.agentRecoveryCompletedAt) {
        appendPanelLog("info", `[AgentRecovery] host=${host.id} complete ready=${expected}/${expected} bootId=${agentBootId || "-"} pid=${agentProcessId || "-"}`);
      }
    }
    const hasTunnelApplyActions = activeWorkActions.some((action: any) => (
      action.op === "apply"
      && !Number(action.ruleId || 0)
      && (action.statusType === "tunnel" || Number(action.tunnelId) > 0)
    ));
    const hasPendingMultiHopRuntime = (hostTunnels as any[]).some((tunnel: any) => {
      const hops = tunnelHopsByTunnelId.get(Number(tunnel.id));
      return runtimeBool(tunnel?.isEnabled)
        && isTunnelProtocolEnabled(forwardProtocolSettings, tunnel)
        && Array.isArray(hops)
        && hops.length >= 3
        && hops.some((hop: any) => Number(hop.hostId) === Number(host.id))
        && !isTunnelRuntimeHostReady(Number(tunnel.id), Number(host.id));
    });
    const tcpingRequested = hasHostTcpingRequest(host.id);
    const forceTcping = tcpingRequested && !hasTunnelApplyActions;
    if (forceTcping) clearHostTcpingRequest(host.id);

    const lookingGlassTests = takeLookingGlassAgentTasks(host.id);
    const iperf3Tasks = takeIperf3AgentTasks(host.id);
    const linkSpeedTasks = takeLinkSpeedTasks(host.id);
    const ipSwitchTasks = takeIpSwitchAgentTasks(host.id);
    const streamUnlockTests = takeStreamUnlockAgentTasks(host.id);
    const pluginsAwaitingSync = new Set(pluginSyncTasks.map((task) => task.pluginId));
    const pluginTasks = reportedPluginInventory && !pluginSyncActionQueued
      ? takePluginAgentTasks(host.id, 4, (task) => (
          !pluginsAwaitingSync.has(task.pluginId)
          && reportedPluginInventory.versions.get(task.pluginId) === task.pluginVersion
        ))
      : [];
    const hasPendingPluginTasks = hasQueuedPluginAgentTasks(host.id);
    const hasInteractiveTasks = lookingGlassTests.length > 0
      || iperf3Tasks.length > 0
      || linkSpeedTasks.length > 0
      || ipSwitchTasks.length > 0
      || streamUnlockTests.length > 0
      || pluginTasks.length > 0
      || hasPendingPluginTasks
      || pluginSyncActionQueued
      // Deferred probes remain interactive work: retry after runtime readiness
      // instead of sleeping for the idle interval past the self-test deadline.
      || tcpingRequested
      || (hasPendingMultiHopRuntime && !hasTunnelApplyActions);
    const nextInterval = selectAgentHeartbeatInterval({
      requestLocalState: localRuntimeState.requestLocalState,
      hasInteractiveTasks,
      metricsWatching: isHostMetricsWatching(host.id),
      serviceProbeIntervals: hostProbeServices.map((service: any) => service?.intervalSeconds),
    });
    const sendDesiredState = !deferActionsForLocalState
      && shouldSendDesiredState(Number(host.id), orderedActions, activeWorkActions, responseIssuedAt, configRevision);
    if (sendDesiredState) {
      for (const action of orderedActions) {
        agentStatusOrderGuard.expect(
          agentStatusOrderingKey(Number(host.id), action),
          action.issuedAt,
          responseIssuedAt,
        );
      }
    }
    const desiredStateHash = stableDesiredStateHash(orderedActions);
    const desiredState = sendDesiredState ? {
      version: 1,
      issuedAt: actionBatchIssuedAt,
      configRevision,
      configHash: desiredStateHash,
      actions: orderedActions,
    } : undefined;
    const stateSections = buildAgentStateResponseSections({
      runningRules,
      ruleLatencyProbes,
      tunnelProbes,
      forwardGroupProbes,
      hostProbeServices,
      guardRules,
      dnsWatch: Array.from(dnsWatches.values()),
    }, agentStateSignatures);
    const probeStateRefreshed = ["runningRules", "ruleLatencyProbes", "tunnelProbes", "forwardGroupProbes", "hostProbeServices"]
      .some((name) => Object.prototype.hasOwnProperty.call(stateSections.payload, name));
    // 有 SSE 长连接时立即将 desiredState + runningRules 推送给 Agent，
    // 无需等待下一个心跳周期即可执行转发规则变更。
    // heartbeat response 里仍携带 desiredState 作为兜底（SSE 断开时的最终一致保证）。
    if (desiredState) {
      if (agentDesiredDispatchAuditHash.get(Number(host.id)) !== desiredState.configHash) {
        setBoundedMapValue(agentDesiredDispatchAuditHash, Number(host.id), desiredState.configHash, AGENT_HOST_CACHE_MAX);
        void recordConfigAuditEvent({
          resourceType: "runtime",
          resourceId: Number(host.id),
          hostId: Number(host.id),
          action: "dispatch",
          source: "system:desired-state",
          after: { configRevision, configHash: desiredState.configHash, actionCount: orderedActions.length },
        });
      }
      pushAgentDesiredState(Number(host.id), {
        desiredState,
        runningRules,
        ruleLatencyProbes,
        guardRules,
        stateSignatures: {
          runningRules: stateSections.signatures.runningRules,
          ruleLatencyProbes: stateSections.signatures.ruleLatencyProbes,
          guardRules: stateSections.signatures.guardRules,
        },
      });
    }
    const metricsWatching = isHostMetricsWatching(host.id);
    const stablePlanReady = !!localRuntimeState.state
      && !!localRuntimeStateSignature
      && !localRuntimeState.requestLocalState
      && activeWorkActions.length === 0
      && selfTests.length === 0
      && lookingGlassTests.length === 0
      && iperf3Tasks.length === 0
      && ipSwitchTasks.length === 0
      && streamUnlockTests.length === 0
      && pluginTasks.length === 0
      && !hasPendingPluginTasks
      && !pluginSyncActionQueued
      && !agentUpgrade
      && !panelMigration
      && !forceTcping
      && !hasPendingMultiHopRuntime;
    if (stablePlanReady) {
      agentStableHeartbeatPlanCache.remember(host.id, {
        plannedAt: responseIssuedAt,
        // Readiness of remote listeners can change without a local revision.
        ...(chainPools.size ? { auditIntervalMs: 15_000 } : {}),
        configRevision,
        desiredStateHash,
        localStateSignature: localRuntimeStateSignature,
        stateSignatures: stateSections.signatures,
        agentVersion: effectiveAgentVersion,
        agentBootId,
        agentProcessStartedAt: agentProcessStartedAtSeconds,
        defaultNetworkInterface: reportedDefaultNetworkInterface,
        pluginInventorySignature,
        mimicEnvironmentSignature,
        idleNextInterval: selectAgentHeartbeatInterval({
          requestLocalState: false,
          hasInteractiveTasks: false,
          metricsWatching: false,
          serviceProbeIntervals: hostProbeServices.map((service: any) => service?.intervalSeconds),
        }),
        panelUrl,
      });
    } else {
      agentStableHeartbeatPlanCache.invalidate(host.id);
    }
    const pendingApplyCount = activeWorkActions.filter((action: any) => action?.op === "apply").length;
    const pendingRemoveCount = activeWorkActions.filter((action: any) => action?.op === "remove").length;
    logAgentHeartbeatSummary({
      hostId: logHostId,
      hostName: logHostName,
      expectedRules: runningRules.length,
      reportedRules: reportedLocalRules.length,
      reportedServices: reportedRuntimeServices.length,
      actions: orderedActions.length,
      pendingApply: pendingApplyCount,
      pendingRemove: pendingRemoveCount,
      recoveryPending: recoveryWasInProgress && (pendingApplyCount > 0 || localRuntimeState.requestLocalState),
      requestLocalState: localRuntimeState.requestLocalState,
      stable: stablePlanReady,
      runtimeDrift: new Set(runtimeDriftedRuleIds).size,
      metricsWatching,
      nextInterval,
      interactiveTasks: hasInteractiveTasks ? (
        lookingGlassTests.length
        + iperf3Tasks.length
        + linkSpeedTasks.length
        + ipSwitchTasks.length
        + streamUnlockTests.length
        + pluginTasks.length
        + (hasPendingPluginTasks ? 1 : 0)
        + (tcpingRequested ? 1 : 0)
        + (hasPendingMultiHopRuntime && !hasTunnelApplyActions ? 1 : 0)
      ) : 0,
    });
    res.json({
      success: true,
      actions: [],
      desiredState,
      selfTests,
      ...stateSections.payload,
      stateSignatures: stateSections.signatures,
      lookingGlassTests,
      iperf3Tasks,
      linkSpeedTasks,
      ipSwitchTasks,
      streamUnlockTests,
      pluginTasks,
      trafficShutdownCheck,
      agentUpgrade,
      panelUrl,
      panelMigration,
      forceTcping: forceTcping || probeStateRefreshed,
      nextInterval,
      requestLocalState: localRuntimeState.requestLocalState,
      compactReports: true,
      presenceSupported: true,
      metricsOnly: metricsWatching
        && !hasInteractiveTasks
        && !localRuntimeState.requestLocalState
        && activeWorkActions.length === 0,
      ...(metricsWatching ? { trafficReportInterval: 10 } : {}),
    });
  } catch (error) {
    if (respondAgentDatabaseBusy(error, res)) return;
    console.error(`[Agent Heartbeat] Error host=${logHostId || "-"} name=${logHostName || "-"}:`, error);
    res.status(500).json({ error: "Internal server error" });
  } finally {
    releaseHeartbeatReconciliation?.();
  }
});

// Agent 规则状态回调

}
