import { protectedProcedure, adminProcedure, publicProcedure, router } from "../_core/trpc";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { nanoid } from "nanoid";
import * as db from "../db";
import { hostNetworkSpeed, hostNetworkSampleAgeMs } from "../../shared/hostNetworkSpeed";
import { hostNetworkLive } from "../hostNetworkLive";
import { observeHostMetrics, type HostMetricsDiagnostic } from "../hostMetricsDiagnostics";
import { notificationSettings } from "../notificationSettings";
import { appendPanelLog } from "../_core/panelLogger";
import { markHostMetricsWatching, pushAgentRefresh, pushAgentUpgrade } from "../agentEvents";
import { getMissingBundledAgentAssets } from "../agentAssets";
import { pushTunnelEndpointRefresh, requireHostAccess, requireHostsAccess } from "./helpers";
import { AGENT_VERSION, APP_VERSION, REPO_URL } from "../_core/systemRouter";
import { isAgentVersionAtLeast } from "../agentRouteUtils";
import { scheduleHostGeoRefresh } from "../hostGeo";
import { hostGeoForDisplay } from "../hostGeoDisplay";
import { normalizeHostCountryOverride } from "../../shared/hostCountry";
import { refreshHostAddressRuntime } from "../hostAddressRuntime";
import { scheduleHostDdnsUpdate } from "../hostDdns";
import { clearTunnelRuntimeStatusForHost } from "../tunnelRuntimeStatus";
import { createQueryCache } from "../queryCache";
import { displayQueries, type DisplayQueryCacheStatus } from "../displayQueryCache";
import { latencyHistoryQueryCache } from "../ruleLatencyQueryCache";
import { latencyHistoryWindowInput, resolveLatencyHistoryWindow } from "../latencyHistoryWindow";
import { probeHistorySettingsSchema } from "../../shared/probeHistory";
import { readProbeHistorySettings, saveProbeHistorySettings } from "../repositories/probeHistorySettings";
import { getHostAvailability } from "../repositories/hostAvailabilityRepository";
import { describePortPolicy, portPolicyFrom, portPolicyHasRestriction } from "../portPolicy";
import { HOST_PORT_ALLOWLIST_ERROR, parseHostPortAllowlist } from "../../shared/hostPortAllowlist";
import { isValidHostOrIp as isValidNetworkHostOrIp } from "../networkAddress";
import { planAgentUpgradeWaves } from "../agentUpgradeRollout";
import { billingCalendarParts } from "@shared/billingTime";
import { normalizeAgentProbeCounts } from "@shared/agentDtos";
import { deleteHostWithImpact, getHostDeletionImpact, prepareHostDeletion } from "../hostDeletion";
import { hostChinaHealthSchema } from "../../shared/hostChinaHealth";
import { getProbeHealthViews, getProbeHealthHook, saveProbeHealth, acknowledgeIpSwitch, probeHealthLock } from "../hostProbeHealth";
import { withDatabaseTransaction } from "../dbRuntime";
import { withKeyedTaskLock } from "../keyedTaskLock";
import { normalizeHostIp, hostAddressOptions, normalizeHostDdnsIpVersion } from "../../shared/hostAddresses";
import { mergeAgentReportedAddress } from "../agentAddressState";
import { getMonitorSettings, saveMonitorSettings, getResourceAlertPolicy, saveResourceAlertPolicy, getResourceAlertServices, saveResourceAlertService, toggleResourceAlertService, deleteResourceAlertService } from "../operationsMonitor";
import { operationsMonitorSchema, resourceAlertPolicySchema, resourceAlertServiceSchema } from "../../shared/operationsMonitor";
import { normalizeHostProbeMethod, urlProbeOptionsSchema } from "../../shared/urlProbe";
import { getAgentConnectionStats } from "../agentConnectionStats";
import { resolveAgentAdvertisedPanelUrl } from "../agentPanelUrl";
import { normalizeAgentPanelUrl } from "../../shared/agentPanelUrl";
import { enqueueStreamUnlockAgentTask, getStreamUnlockAgentTaskStatus, latestStreamUnlockAgentTask } from "../streamUnlockAgentTasks";
import { getDevStreamUnlockResult } from "../devStreamUnlock";
import { hostRenewalCostSchema, type HostRenewalCost } from "../../shared/hostRenewalCost";
import { isOpenWrtAgentHost, isWindowsAgentHost } from "../../shared/agentPlatform";

const agentPanelUrlFields = {
  agentPanelUrlEnabled: z.boolean().optional(),
  agentPanelUrl: z.string().trim().max(2048).nullable().optional().refine(
    value => !value || !!normalizeAgentPanelUrl(value),
    "Agent 面板连接地址须为有效 HTTP/HTTPS 地址，不含账号、查询参数或片段",
  ),
};

function normalizeHostAgentPanelUrl(input: { agentPanelUrlEnabled?: boolean; agentPanelUrl?: string | null }, previous?: any) {
  const agentPanelUrlEnabled = input.agentPanelUrlEnabled ?? !!previous?.agentPanelUrlEnabled;
  const agentPanelUrl = normalizeAgentPanelUrl(input.agentPanelUrl !== undefined ? input.agentPanelUrl : previous?.agentPanelUrl) || null;
  if (agentPanelUrlEnabled && !agentPanelUrl) throw new TRPCError({ code: "BAD_REQUEST", message: "请填写 Agent 面板连接地址" });
  return { agentPanelUrlEnabled, agentPanelUrl };
}

const HOST_UPGRADE_CLEANUP_INTERVAL_MS = 60 * 1000;
const GITHUB_API_LIMIT_STATUSES = new Set([403, 429]);
const hostQueryCache = createQueryCache(500);

let lastHostUpgradeCleanupAt = 0;
let hostUpgradeCleanupRunning = false;
const ORPHANED_AGENT_HOST_CLEANUP_INTERVAL_MS = 60 * 1000;
let lastOrphanedAgentHostCleanupAt = 0;
let orphanedAgentHostCleanupRunning = false;
const hostProtocolPolicyFields = ["blockHttp", "blockSocks", "blockTls"] as const;
const hostPortAllowlistSchema = z.string().max(2000).transform((value, ctx) => {
  const parsed = parseHostPortAllowlist(value);
  if (parsed.invalid) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: HOST_PORT_ALLOWLIST_ERROR });
    return z.NEVER;
  }
  return parsed.normalized || null;
}).nullable().optional();

async function refreshHostPolicyRuntime(hostId: number, reason: string) {
  const id = Number(hostId);
  if (!Number.isFinite(id) || id <= 0) return;
  const host = await db.getHostById(id).catch(() => null);
  await db.resetAgentRuntimeStateForHost(id);
  clearTunnelRuntimeStatusForHost(id);
  const tunnels = await db.getTunnelsByHost(id);
  appendPanelLog("info", `[Host] refresh runtime host=${id} name=${String(host?.name || `主机 #${id}`)} reason=${reason} tunnelCount=${tunnels.length}`);
  for (const tunnel of tunnels as any[]) {
    await pushTunnelEndpointRefresh(tunnel, reason);
  }
  pushAgentRefresh(id, reason);
}

const isValidHostOrIp = (value: unknown) => isValidNetworkHostOrIp(value, { allowUnderscore: true, allowLooseIpLiteral: true });

const hostAddressSchema = z.string().trim().min(1).max(253).refine(isValidHostOrIp, "Invalid host or IP");
const optionalHostAddressSchema = z.string().trim().max(253).nullable().optional().refine(
  (value) => !value || isValidHostOrIp(value),
  "Invalid host or IP",
);
const networkInterfaceSchema = z.string().trim().max(32).nullable().optional().refine(
  (value) => !value || /^[a-zA-Z0-9_.:@-]+$/.test(value),
  "Invalid network interface",
);
const hostSortOrderSchema = z.number().int().min(0).max(200).optional();
const hostCountryOverrideSchema = z.string().max(32).transform(normalizeHostCountryOverride)
  .refine((value): value is string => value !== null, "请输入有效的两位国家或地区代码").nullable().optional();

const optionalDateInputSchema = z.string().trim().max(64).nullable().optional();
const hostTrafficMeasureModeSchema = z.enum(["outbound", "both", "max"]).default("both");
const hostBillingCycleMonthsSchema = z.union([
  z.literal(1), z.literal(3), z.literal(6), z.literal(12), z.literal(24), z.literal(36),
]);
const hostExpiryActionSchema = z.enum(["none", "extend_cycle"]);
const hostDdnsIpVersionSchema = z.enum(["ipv4", "ipv6", "both"]);
const hostDdnsRecordTypeSchema = z.enum(["A", "AAAA", "BOTH"]);
const hostDdnsDomainSchema = z.string().trim().max(253).nullable().optional();
const pageRequestSchema = z.object({
  page: z.number().int().positive().default(1),
  pageSize: z.number().int().min(1).max(100).default(12),
});
const hostFilterSchema = z.object({
  search: z.string().trim().max(200).optional().default(""),
  groupId: z.number().int().positive().nullable().optional(),
  category: z.enum(["offline", "ungrouped"]).optional(),
});
const hostProbeTargetSchema = z.string().trim().min(1).max(253).refine(isValidHostOrIp, "Invalid target IP or host");
const hostProbeIdsSchema = z.array(z.number().int().positive()).max(500).optional();
const hostProbeServiceInputSchema = z.object({
  name: z.string().trim().min(1).max(128),
  method: z.enum(["tcping", "ping", "url"]),
  targetIp: z.string().trim().max(253).default(""),
  targetPort: z.number().int().min(1).max(65535).nullable().optional(),
  hostScope: z.enum(["all", "exclude", "specific"]).default("all"),
  hostIds: hostProbeIdsSchema,
  excludeHostIds: hostProbeIdsSchema,
  intervalSeconds: z.number().int().min(5).max(86400).default(30),
  isEnabled: z.boolean().optional(),
  health: hostChinaHealthSchema.nullable().optional(),
}).merge(urlProbeOptionsSchema);
const hostGroupInputSchema = z.object({
  name: z.string().trim().min(1).max(128),
  hostIds: z.array(z.number().int().positive()).max(500).optional(),
  isEnabled: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(200).optional(),
});
const reorderIdsSchema = z.array(z.number().int().positive()).min(1).max(2000);

function normalizeHostProbeServiceInput(input: z.infer<typeof hostProbeServiceInputSchema>) {
  if (input.method === "tcping" && !input.targetPort) throw new Error("TCPing 服务需要填写目标端口");
  if (input.method !== "url") hostProbeTargetSchema.parse(input.targetIp);
  if (input.method === "url" && !input.targetUrl) throw new Error("请填写检测 URL");
  const hostIds = Array.from(new Set((input.hostIds || []).map(Number).filter((id) => Number.isInteger(id) && id > 0)));
  const excludeHostIds = Array.from(new Set((input.excludeHostIds || []).map(Number).filter((id) => Number.isInteger(id) && id > 0)));
  if (input.hostScope === "specific" && hostIds.length === 0) throw new Error("请选择需要运行服务的主机");
  return {
    ...input,
    targetIp: input.method === "url" ? new URL(input.targetUrl!).hostname.replace(/^\[|\]$/g, "") : input.targetIp,
    targetUrl: input.method === "url" ? input.targetUrl : null,
    targetPort: input.method === "tcping" ? Number(input.targetPort) : null,
    hostIds: input.hostScope === "specific" ? hostIds : [],
    excludeHostIds: input.hostScope === "exclude" ? excludeHostIds : [],
    intervalSeconds: Math.max(5, Number(input.intervalSeconds) || 30),
    isEnabled: input.isEnabled !== false,
  };
}

function normalizeHostGroupInput(input: z.infer<typeof hostGroupInputSchema>) {
  return {
    name: input.name.trim(),
    hostIds: Array.from(new Set((input.hostIds || []).map(Number).filter((id) => Number.isInteger(id) && id > 0))),
    isEnabled: input.isEnabled !== false,
    sortOrder: input.sortOrder === undefined ? undefined : Math.max(0, Math.floor(Number(input.sortOrder) || 0)),
  };
}

async function assertHostGroupHostIdsExist(hostIds: number[]) {
  if (hostIds.length === 0) return;
  const allHosts = await db.getHosts();
  const existingIds = new Set((allHosts as any[]).map((host) => Number(host.id)));
  const missing = hostIds.filter((hostId) => !existingIds.has(hostId));
  if (missing.length > 0) throw new Error(`主机不存在：${missing.join(", ")}`);
}

function parseOptionalDateInput(value: string | null | undefined, label: string) {
  const text = String(value || "").trim();
  if (!text) return null;
  const date = new Date(text);
  if (!Number.isFinite(date.getTime())) throw new Error(`${label}格式不正确`);
  return date;
}

function normalizeExistingOptionalDate(value: unknown) {
  if (!value) return null;
  if (value instanceof Date) {
    return value.getTime() > 0 ? value : null;
  }
  const date = new Date(String(value));
  return Number.isFinite(date.getTime()) && date.getTime() > 0 ? date : null;
}

function assertHostTrafficDates(purchasedAt: Date | null, stoppedAt: Date | null) {
  if (purchasedAt && stoppedAt && stoppedAt.getTime() <= purchasedAt.getTime()) {
    throw new Error("机器停止时间必须晚于购买时间");
  }
}

function normalizeHostTrafficMeasureMode(value: unknown) {
  if (value === "outbound" || value === "max") return value;
  return "both";
}

function normalizeTrafficAlertThresholdPercent(value: unknown) {
  return Math.min(99, Math.max(1, Math.floor(Number(value) || 20)));
}

function normalizeRenewalReminderDays(value: unknown) {
  return Math.min(365, Math.max(1, Math.floor(Number(value) || 3)));
}

const HOST_BILLING_CYCLE_MONTHS = [1, 3, 6, 12, 24, 36] as const;
type HostBillingCycleMonths = (typeof HOST_BILLING_CYCLE_MONTHS)[number];

function normalizeHostBillingCycleMonths(value: unknown): HostBillingCycleMonths {
  const months = Math.floor(Number(value));
  return (HOST_BILLING_CYCLE_MONTHS as readonly number[]).includes(months)
    ? months as HostBillingCycleMonths
    : 1;
}

function normalizeHostBillingMonth(value: unknown) {
  return Math.min(12, Math.max(1, Math.floor(Number(value) || 1)));
}

function normalizeHostBillingDay(value: unknown) {
  return Math.min(31, Math.max(1, Math.floor(Number(value) || 1)));
}

function normalizeHostExpiryAction(value: unknown) {
  return value === "extend_cycle" ? "extend_cycle" : "none";
}

function normalizeHostDdnsRecordType(ipVersion: unknown) {
  return ipVersion === "both" ? "BOTH" : ipVersion === "ipv6" ? "AAAA" : "A";
}

function normalizeHostDdnsPayload(input: {
  ddnsEnabled?: boolean;
  ddnsDomain?: string | null;
  ddnsRecordType?: "A" | "AAAA" | "BOTH";
  ddnsIpVersion?: "ipv4" | "ipv6" | "both";
  ddnsAddressMode?: "primary" | "all";
}) {
  const ipVersion = normalizeHostDdnsIpVersion(input.ddnsIpVersion, input.ddnsRecordType);
  const recordType = normalizeHostDdnsRecordType(ipVersion);
  const domain = String(input.ddnsDomain || "").trim().replace(/\.+$/, "").toLowerCase();
  if (input.ddnsEnabled && !domain) throw new Error("开启 DDNS 服务需要填写域名");
  return {
    ddnsEnabled: !!input.ddnsEnabled,
    ddnsDomain: domain || null,
    ddnsRecordType: recordType,
    ddnsIpVersion: ipVersion,
    ddnsAddressMode: input.ddnsAddressMode === "all" ? "all" : "primary",
  };
}

async function assertHostDdnsServiceConfigured() {
  const settings = await db.getAllSettings();
  const provider = String(settings.ddnsProvider || "disabled");
  if (settings.ddnsEnabled !== "true" || provider === "disabled") {
    throw new Error("请先在系统设置内启用 DDNS 服务商");
  }
}

async function assertTelegramBotConfiguredForHostReminder() {
  const settings = await db.getAllSettings();
  if (!notificationSettings(settings).active) {
    throw new Error("请先在系统设置内配置并启用所选通知渠道");
  }
}

function hostTrafficConfigPayload(input: {
  purchasedAt?: string | null;
  stoppedAt?: string | null;
  trafficLimit?: number;
  trafficMeasureMode?: "outbound" | "both" | "max";
  trafficFailoverEnabled?: boolean;
  trafficFailoverThresholdPercent?: number;
  trafficShutdownEnabled?: boolean;
  trafficShutdownThresholdPercent?: number;
  telegramTrafficAlertEnabled?: boolean;
  trafficAlertThresholdPercent?: number;
  telegramRenewalReminderEnabled?: boolean;
  renewalReminderDays?: number;
  billingCycleMonths?: number;
  billingMonth?: number;
  billingDay?: number;
  expiryHandling?: "none" | "extend_cycle";
  trafficAutoReset?: boolean;
  trafficResetDay?: number;
}) {
  const purchasedAt = parseOptionalDateInput(input.purchasedAt, "机器购买时间");
  const stoppedAt = parseOptionalDateInput(input.stoppedAt, "机器停止时间");
  assertHostTrafficDates(purchasedAt, stoppedAt);
  const stoppedAtMonth = stoppedAt ? billingCalendarParts(stoppedAt).month : 1;
  return {
    purchasedAt,
    stoppedAt,
    trafficLimit: Math.max(0, Math.floor(Number(input.trafficLimit || 0))),
    trafficMeasureMode: normalizeHostTrafficMeasureMode(input.trafficMeasureMode),
    trafficFailoverEnabled: !!input.trafficFailoverEnabled,
    trafficFailoverThresholdPercent: input.trafficFailoverThresholdPercent ?? 100,
    trafficShutdownEnabled: !!input.trafficShutdownEnabled,
    trafficShutdownThresholdPercent: input.trafficShutdownThresholdPercent ?? 100,
    telegramTrafficAlertEnabled: !!input.telegramTrafficAlertEnabled,
    trafficAlertThresholdPercent: normalizeTrafficAlertThresholdPercent(input.trafficAlertThresholdPercent),
    telegramRenewalReminderEnabled: !!input.telegramRenewalReminderEnabled,
    renewalReminderDays: normalizeRenewalReminderDays(input.renewalReminderDays),
    billingCycleMonths: normalizeHostBillingCycleMonths(input.billingCycleMonths),
    billingMonth: normalizeHostBillingMonth(input.billingMonth ?? stoppedAtMonth),
    billingDay: normalizeHostBillingDay(input.billingDay),
    expiryHandling: normalizeHostExpiryAction(input.expiryHandling),
    trafficAutoReset: !!input.trafficAutoReset,
    trafficResetDay: input.trafficResetDay ?? 1,
  };
}
function normalizeVersion(version: string | null | undefined) {
  return String(version || "").trim().replace(/^v/i, "");
}

function githubRepoParts(repoUrl: string) {
  const match = repoUrl.match(/github\.com\/([^/]+)\/([^/#?]+)/i);
  if (!match) throw new Error("GitHub 仓库地址格式不正确");
  return { owner: match[1], repo: match[2].replace(/\.git$/i, "") };
}

async function releaseAssetExistsViaDownloadUrl(tag: string, assetName: string, signal: AbortSignal) {
  const { owner, repo } = githubRepoParts(REPO_URL);
  const url = `https://github.com/${owner}/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(assetName)}`;
  const headers = {
    "Cache-Control": "no-cache",
    Pragma: "no-cache",
    "User-Agent": `ForwardX/${APP_VERSION}`,
  };
  let res = await fetch(`${url}?_=${Date.now()}`, {
    cache: "no-store",
    method: "HEAD",
    signal,
    redirect: "follow",
    headers,
  });
  if (res.status === 405) {
    res = await fetch(`${url}?_=${Date.now()}`, {
      cache: "no-store",
      method: "GET",
      signal,
      redirect: "follow",
      headers: {
        ...headers,
        Range: "bytes=0-0",
      },
    });
  }
  await res.body?.cancel();
  return res.ok;
}

async function assertAgentReleaseAssetsReady(agentVersion: string, releaseVersion = APP_VERSION) {
  const normalizedAgentVersion = normalizeVersion(agentVersion);
  const missingBundledAssets = getMissingBundledAgentAssets(releaseVersion);
  if (missingBundledAssets.length === 0) return;

  // One deadline covers the release API and any direct asset probes.
  const signal = AbortSignal.timeout(15_000);
  try {
    await checkAgentReleaseAssets(normalizedAgentVersion, releaseVersion, missingBundledAssets, signal);
  } catch (error) {
    if (signal.aborted) throw new Error("面板缺少部分 Agent 文件，连接 GitHub 检查发布文件超时，请稍后重试");
    throw error;
  }
}

async function checkAgentReleaseAssets(normalizedAgentVersion: string, releaseVersion: string, missingBundledAssets: string[], signal: AbortSignal) {
  const tag = `v${normalizeVersion(releaseVersion)}`;
  const { owner, repo } = githubRepoParts(REPO_URL);
  const url = `https://api.github.com/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(tag)}`;
  const res = await fetch(`${url}?_=${Date.now()}`, {
    signal,
    cache: "no-store",
    headers: {
      Accept: "application/vnd.github+json",
      "Cache-Control": "no-cache",
      Pragma: "no-cache",
      "User-Agent": `ForwardX/${APP_VERSION}`,
    },
  });
  if (!res.ok) await res.body?.cancel();
  if (res.status === 404) {
    throw new Error(`Agent v${normalizedAgentVersion} 所需的 Release ${tag} 尚未生成，可能仍在构建中，请稍后再试`);
  }
  if (!res.ok) {
    if (GITHUB_API_LIMIT_STATUSES.has(res.status)) {
      const present = await Promise.all(missingBundledAssets.map(name => releaseAssetExistsViaDownloadUrl(tag, name, signal)));
      const missingByUrl = missingBundledAssets.filter((_, index) => !present[index]);
      if (missingByUrl.length === 0) return;
      throw new Error(`GitHub API 已限流，且无法通过下载直链确认 Release ${tag} 的 Agent 资产，请稍后再试：${missingByUrl.join(", ")}`);
    }
    throw new Error(`无法验证 Release ${tag} 的 Agent 资产：${res.status} ${res.statusText}`);
  }
  const release = await res.json() as { assets?: Array<{ name?: string; state?: string; size?: number }> };
  const assets = new Map((release.assets || []).map((asset) => [asset.name || "", asset]));
  const missing = missingBundledAssets.filter((name) => {
    const asset = assets.get(name);
    return !asset || asset.state !== "uploaded" || Number(asset.size || 0) <= 0;
  });
  if (missing.length > 0) {
    throw new Error(`Agent v${normalizedAgentVersion} 所需的 Release ${tag} 资产还未构建完成，请稍后再试：${missing.join(", ")}`);
  }
}

async function getHostsWithUpgradeStateCleanup(userId?: number) {
  return db.getHosts(userId);
}

async function visibleHostQueryScope(user: { id: number; role: string }) {
  if (user.role === "admin") return {} as { ownerUserId?: number; allowedHostIds?: number[]; sortUserId?: number };
  const [allowedHostIds, billingResourceIds] = await Promise.all([
    db.getUserEffectiveAllowedHostIds(user.id),
    db.getUserUsableTrafficBillingResourceIds(user.id),
  ]);
  return {
    ownerUserId: user.id,
    allowedHostIds: Array.from(new Set([...allowedHostIds, ...billingResourceIds.hostIds])),
    sortUserId: user.id,
  };
}

async function getVisibleHostsForUser(user: { id: number; role: string }): Promise<any[]> {
  const isAdmin = user.role === "admin";
  if (isAdmin) {
    const hosts = await getHostsWithUpgradeStateCleanup();
    scheduleHostGeoRefresh(hosts);
    return hosts;
  }
  // 普通用户可见自己创建、获授权及按量计费授权的主机。
  const [allowedHostIds, billingResourceIds] = await Promise.all([
    db.getUserEffectiveAllowedHostIds(user.id),
    db.getUserUsableTrafficBillingResourceIds(user.id),
  ]);
  const visibleHosts = await db.getHosts(user.id, [...allowedHostIds, ...billingResourceIds.hostIds]);
  scheduleHostGeoRefresh(visibleHosts);
  return db.orderVisibleHostsForUser(visibleHosts, user.id);
}

function compactHostForList(host: any, isAdmin = false) {
  const { agentToken, renewalCostCents, renewalCurrency, geoCountryCodeOverride, ...rest } = hostGeoForDisplay(host || {});
  return {
    ...rest,
    ...(isAdmin ? { renewalCostCents, renewalCurrency, geoCountryCodeOverride } : {}),
    connectionStats: getAgentConnectionStats(Number(host?.id)),
  };
}

function hostRenewalCostColumns(cost: HostRenewalCost | null) {
  return { renewalCostCents: cost?.amountCents ?? null, renewalCurrency: cost?.currency ?? null };
}

function compactHostStatus(host: any) {
  return {
    id: Number(host?.id || 0),
    isOnline: !!host?.isOnline,
    lastHeartbeat: host?.lastHeartbeat || null,
    connectionStats: getAgentConnectionStats(Number(host?.id)),
    agentVersion: host?.agentVersion || null,
    agentUpgradeId: host?.agentUpgradeId ?? null,
    agentUpgradeState: host?.agentUpgradeState ?? null,
    agentUpgradeFinishedAt: host?.agentUpgradeFinishedAt ?? null,
    agentRecoveryProgressAt: host?.agentRecoveryProgressAt ?? null,
    agentPendingActions: host?.agentPendingActions ?? null,
    agentReadyRules: host?.agentReadyRules ?? null,
    agentExpectedRules: host?.agentExpectedRules ?? null,
    agentUpgradeRequested: !!host?.agentUpgradeRequested,
    agentUpgradeTargetVersion: host?.agentUpgradeTargetVersion || null,
    agentUpgradeRequestedAt: host?.agentUpgradeRequestedAt || null,
    updatedAt: host?.updatedAt || null,
  };
}

function getDisplayHostMetricRows(hostIds: number[], onCacheStatus?: (status: DisplayQueryCacheStatus) => void) {
  // Keep persisted metrics shareable across viewers. Presence can update the
  // live network counters before the cache expires or the next metrics write.
  return displayQueries.metrics("hosts.metrics", hostIds,
    () => db.getLatestHostMetricRows(hostIds, { includeLive: false }), onCacheStatus);
}

function compactHostMetrics(
  rows: Awaited<ReturnType<typeof getDisplayHostMetricRows>>,
  hosts: { id: number; isOnline: boolean }[],
  diagnostic?: HostMetricsDiagnostic,
) {
  diagnostic?.counts(hosts.length, hosts.filter(host => host.isOnline).length);
  const byHostId = new Map(rows.map(row => [row.hostId, row]));
  const metrics = hosts.flatMap(host => {
    const stored = byHostId.get(host.id);
    const row = hostNetworkLive.merge(stored ?? { hostId: host.id });
    const metric = compactHostMetricSummary(row, host.isOnline);
    diagnostic?.sample(metric, host.isOnline);
    return stored || metric.networkSpeedIn !== null || metric.networkSpeedOut !== null ? [metric] : [];
  });
  return metrics.sort((a, b) => a.hostId - b.hostId);
}

function compactHostMetricSummary(row: any, isOnline: boolean) {
  const speed = hostNetworkSpeed(row, undefined, { isOnline });
  return {
    hostId: Number(row?.hostId || 0),
    cpuUsage: row?.cpuUsage ?? null,
    load1: row?.load1 ?? null,
    load5: row?.load5 ?? null,
    load15: row?.load15 ?? null,
    memoryUsage: row?.memoryUsage ?? null,
    memoryUsed: row?.memoryUsed ?? null,
    swapUsage: row?.swapUsage ?? null,
    swapUsed: row?.swapUsed ?? null,
    swapTotal: row?.swapTotal ?? null,
    networkSpeedIn: speed.in == null ? null : Math.round(speed.in),
    networkIn: row?.networkIn == null ? null : Math.max(0, Number(row.networkIn) || 0),
    networkOut: row?.networkOut == null ? null : Math.max(0, Number(row.networkOut) || 0),
    networkSpeedOut: speed.out == null ? null : Math.round(speed.out),
    networkSampleAgeMs: hostNetworkSampleAgeMs(row),
    networkRecordedAt: row?.networkRecordedAt || null,
    diskUsage: row?.diskUsage ?? null,
    diskUsed: row?.diskUsed ?? null,
    diskTotal: row?.diskTotal ?? null,
    uptime: row?.uptime ?? null,
    recordedAt: row?.recordedAt || null,
  };
}

function compactHostTrafficSummary(row: any) {
  return {
    hostId: Number(row?.hostId || 0),
    bytesIn: Math.max(0, Number(row?.bytesIn) || 0),
    bytesOut: Math.max(0, Number(row?.bytesOut) || 0),
  };
}

function normalizePublicHostMonitorPath(value: unknown) {
  const text = String(value || "dev")
    .trim()
    .replace(/^\/+|\/+$/g, "")
    .toLowerCase();
  return text || "dev";
}

function compactPublicMonitorHost(rawHost: any) {
  const host = hostGeoForDisplay(rawHost || {});
  return {
    id: Number(host?.id || 0),
    name: host?.name || "",
    memoryTotal: host?.memoryTotal ?? null,
    agentVersion: host?.agentVersion || null,
    stoppedAt: host?.stoppedAt || null,
    trafficLimit: host?.trafficLimit ?? 0,
    trafficMeasureMode: host?.trafficMeasureMode || "both",
    isOnline: !!host?.isOnline,
    lastHeartbeat: host?.lastHeartbeat || null,
    sortOrder: Number(host?.sortOrder || 0),
    geoCountryCode: host?.geoCountryCode || null,
    geoCountryName: host?.geoCountryName || null,
    geoRegion: host?.geoRegion || null,
    geoEmoji: host?.geoEmoji || null,
  };
}

function compactPublicMonitorGroup(group: any, visibleHostIds: Set<number>) {
  const hostIds = (group?.hostIds || [])
    .map((id: unknown) => Number(id))
    .filter((id: number) => Number.isInteger(id) && id > 0 && visibleHostIds.has(id));
  return {
    id: Number(group?.id || 0),
    name: String(group?.name || ""),
    sortOrder: Number(group?.sortOrder || 0),
    hostIds,
  };
}

function publicProbeServiceAppliesToHost(service: any, hostId: number) {
  const id = Number(hostId);
  if (!id || service?.isEnabled === false) return false;
  const scope = String(service?.hostScope || "all");
  if (scope === "specific") return (service.hostIds || []).map(Number).includes(id);
  if (scope === "exclude") return !(service.excludeHostIds || []).map(Number).includes(id);
  return true;
}

function compactPublicProbeService(service: any, latest?: any) {
  const latestCounts = latest
    ? normalizeAgentProbeCounts({ ...latest, isTimeout: !!latest.isTimeout })
    : null;
  return {
    id: Number(service?.id || 0),
    name: String(service?.name || ""),
    method: normalizeHostProbeMethod(service?.method),
    latest: latest ? {
      latencyMs: latest.latencyMs == null ? null : Number(latest.latencyMs),
      isTimeout: latestCounts ? latestCounts.probeSuccesses <= 0 : !!latest.isTimeout,
      // Keep packet-level counters in the public monitor response so a
      // partial-loss ping (for example 4/5 replies) is not collapsed into a
      // binary success when the detail page builds its statistics.
      probeCount: latestCounts?.probeCount ?? 1,
      probeSuccesses: latestCounts?.probeSuccesses ?? 0,
      recordedAt: latest.recordedAt || null,
    } : null,
  };
}

function compactPublicProbeSeries(row: any) {
  const counts = normalizeAgentProbeCounts({ ...row, isTimeout: !!row?.isTimeout });
  return {
    serviceId: Number(row?.serviceId || 0),
    hostId: Number(row?.hostId || 0),
    latencyMs: row?.latencyMs == null ? null : Number(row.latencyMs),
    isTimeout: counts.probeSuccesses <= 0,
    probeCount: counts.probeCount,
    probeSuccesses: counts.probeSuccesses,
    recordedAt: row?.recordedAt || null,
  };
}

async function assertPublicHostMonitorRequest(path: unknown) {
  const settings = await db.getAllSettings();
  const configuredPath = normalizePublicHostMonitorPath(settings.publicHostMonitorPath);
  const requestedPath = normalizePublicHostMonitorPath(path);
  if (settings.publicHostMonitorEnabled !== "true" || requestedPath !== configuredPath) {
    throw new TRPCError({ code: "NOT_FOUND", message: "主机监控面板未开启或路径不正确" });
  }
  return { settings, configuredPath };
}

function scheduleStaleHostUpgradeCleanup() {
  const now = Date.now();
  if (hostUpgradeCleanupRunning || now - lastHostUpgradeCleanupAt < HOST_UPGRADE_CLEANUP_INTERVAL_MS) return;
  hostUpgradeCleanupRunning = true;
  lastHostUpgradeCleanupAt = now;
  void db.clearStaleHostAgentUpgradeRequests()
    .catch((error) => {
      console.warn("[Hosts] Failed to clear stale Agent upgrade requests:", error);
    })
    .finally(() => {
      hostUpgradeCleanupRunning = false;
    });
}

function scheduleOrphanedAgentHostCleanup() {
  const now = Date.now();
  if (orphanedAgentHostCleanupRunning || now - lastOrphanedAgentHostCleanupAt < ORPHANED_AGENT_HOST_CLEANUP_INTERVAL_MS) return;
  orphanedAgentHostCleanupRunning = true;
  lastOrphanedAgentHostCleanupAt = now;
  void db.purgeOrphanedAgentHosts()
    .then((count) => {
      if (count > 0) console.info(`[Hosts] Purged orphaned Agent host records count=${count}`);
    })
    .catch((error) => {
      console.warn("[Hosts] Failed to purge orphaned Agent hosts:", error instanceof Error ? error.message : String(error));
    })
    .finally(() => {
      orphanedAgentHostCleanupRunning = false;
    });
}

export const hostsRouter = router({
  managementCounts: adminProcedure.query(async () => {
    const [counts, alerts] = await Promise.all([db.getHostManagementCounts(), getResourceAlertServices()]);
    return { ...counts, services: counts.services + alerts.length };
  }),
  resourceAlertServices: adminProcedure.query(() => getResourceAlertServices()),
  saveResourceAlertService: adminProcedure.input(z.object({ id: z.string().min(1).max(64).optional(), service: resourceAlertServiceSchema })).mutation(async ({ input }) => {
    try { return await saveResourceAlertService(input.service, input.id); }
    catch (error) {
      if (error instanceof RangeError) throw new TRPCError({ code: "BAD_REQUEST", message: error.message });
      throw error;
    }
  }),
  toggleResourceAlertService: adminProcedure.input(z.object({ id: z.string().min(1).max(64), enabled: z.boolean() })).mutation(({ input }) => toggleResourceAlertService(input.id, input.enabled)),
  deleteResourceAlertService: adminProcedure.input(z.object({ id: z.string().min(1).max(64) })).mutation(({ input }) => deleteResourceAlertService(input.id)),
  resourceAlertPolicy: adminProcedure.query(() => getResourceAlertPolicy()),
  saveResourceAlertPolicy: adminProcedure.input(resourceAlertPolicySchema).mutation(async ({ input }) => {
    try { return await saveResourceAlertPolicy(input); }
    catch (error) {
      if (error instanceof RangeError) throw new TRPCError({ code: "NOT_FOUND", message: error.message });
      throw error;
    }
  }),
  resourceAlertSettings: adminProcedure.input(z.object({ hostId: z.number().int().positive() })).query(async ({ input }) => {
    if (!await db.getHostById(input.hostId)) throw new TRPCError({ code: "NOT_FOUND", message: "主机不存在" });
    return getMonitorSettings(input.hostId);
  }),
  saveResourceAlertSettings: adminProcedure.input(z.object({ hostId: z.number().int().positive(), settings: operationsMonitorSchema })).mutation(async ({ input }) => {
    if (!await db.getHostById(input.hostId)) throw new TRPCError({ code: "NOT_FOUND", message: "主机不存在" });
    return saveMonitorSettings(input.hostId, input.settings);
  }),
    publicMonitor: publicProcedure
      .input(z.object({ path: z.string().max(128).optional() }).optional())
      .query(({ input, ctx }) => observeHostMetrics("hosts.publicMonitor", ctx.req, async diagnostic => {
        const { configuredPath } = await diagnostic.measure("access", () => assertPublicHostMonitorRequest(input?.path));
        const hosts = (await diagnostic.measure("hosts", () => db.getHosts()) as any[])
          .map(compactPublicMonitorHost).filter((host) => host.id > 0);
        const hostIds = hosts.map((host) => host.id);
        // Public standalone viewers need the same realtime metrics as /hosts.
        // The short lease expires naturally when polling stops; only the first
        // viewer (or a resumed expired lease) asks the Agent to refresh now.
        const newlyWatched = markHostMetricsWatching(hostIds, 15_000);
        for (const hostId of newlyWatched) pushAgentRefresh(hostId, "public-metrics-watch");
        const visibleHostIds = new Set(hostIds);
        const [metricRows, trafficRows, hostGroups] = await Promise.all([
          diagnostic.measure("metrics", () => getDisplayHostMetricRows(hostIds, diagnostic.cache("metrics"))),
          diagnostic.measure("traffic", () => displayQueries.metrics("hosts.traffic", hostIds,
            () => db.getHostTrafficSummary(hostIds), diagnostic.cache("traffic"))),
          diagnostic.measure("groups", () => db.getHostGroups()),
        ]);
        const groups = (hostGroups as any[])
          .filter((group) => !!group?.isEnabled)
          .map((group) => compactPublicMonitorGroup(group, visibleHostIds))
          .filter((group) => group.id > 0 && group.name && group.hostIds.length > 0)
          .sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id);
        const compactMetrics = compactHostMetrics(metricRows, hosts, diagnostic);
        const compactTraffic = (trafficRows as any[]).map(compactHostTrafficSummary).filter((row) => row.hostId > 0);
        let currentTrafficIn = 0;
        let currentTrafficOut = 0;
        for (const row of compactMetrics) {
          currentTrafficIn += Math.max(0, Number(row.networkSpeedIn) || 0);
          currentTrafficOut += Math.max(0, Number(row.networkSpeedOut) || 0);
        }
        let totalTrafficIn = 0;
        let totalTrafficOut = 0;
        for (const row of compactTraffic) {
          totalTrafficIn += Math.max(0, Number(row.bytesIn) || 0);
          totalTrafficOut += Math.max(0, Number(row.bytesOut) || 0);
        }
        return {
          path: configuredPath,
          refreshedAt: new Date().toISOString(),
          hosts,
          groups,
          metrics: compactMetrics,
          traffic: compactTraffic,
          summary: {
            totalHosts: hosts.length,
            onlineHosts: hosts.filter((host) => !!host.isOnline).length,
            currentTrafficIn: compactMetrics.some((row) => row.networkSpeedIn !== null) ? currentTrafficIn : null,
            currentTrafficOut: compactMetrics.some((row) => row.networkSpeedOut !== null) ? currentTrafficOut : null,
            totalTrafficIn,
            totalTrafficOut,
          },
        };
      })),
    publicMonitorHostDetail: publicProcedure
      .input(z.object({
        path: z.string().max(128).optional(),
        hostId: z.number().int().positive(),
        hours: z.number().int().min(1).max(72).default(24),
      }))
      .query(async ({ input }) => {
        const { configuredPath } = await assertPublicHostMonitorRequest(input.path);
        const rawHost = await db.getHostById(input.hostId) as any;
        if (!rawHost) throw new TRPCError({ code: "NOT_FOUND", message: "主机不存在" });
        const host = compactPublicMonitorHost(rawHost);
        const [metricRows, trafficRows, allServices] = await Promise.all([
          getDisplayHostMetricRows([host.id]),
          displayQueries.metrics("hosts.traffic", [host.id], () => db.getHostTrafficSummary([host.id])),
          db.getHostProbeServices(),
        ]);
        const services = (allServices as any[])
          .filter((service) => publicProbeServiceAppliesToHost(service, host.id));
        const serviceIds = services.map((service) => Number(service.id)).filter((id) => Number.isInteger(id) && id > 0);
        let series: any[] = [];
        let latestByService = new Map<number, any>();
        if (serviceIds.length > 0) {
          const [rawSeries, latest] = await Promise.all([
            latencyHistoryQueryCache.get(`publicProbe:${host.id}:${input.hours}:${serviceIds.join(",")}`,
              { ttlMs: 5_000 }, () => db.getHostProbeServiceSeries({ serviceIds, hostId: host.id, hours: input.hours, limit: 20_000 })),
            db.getLatestHostProbeServiceStats(serviceIds, host.id),
          ]);
          series = (rawSeries as any[])
            .map(compactPublicProbeSeries)
            .filter((row) => row.serviceId > 0 && row.hostId === host.id);
          latestByService = latest as Map<number, any>;
        }
        return {
          path: configuredPath,
          refreshedAt: new Date().toISOString(),
          host,
          metric: compactHostMetrics(metricRows, [host])[0] ?? null,
          traffic: (trafficRows as any[]).map(compactHostTrafficSummary).find((row) => row.hostId === host.id) || compactHostTrafficSummary({ hostId: host.id }),
          services: services.map((service) => compactPublicProbeService(service, latestByService.get(Number(service.id))))
            .filter((service) => service.id > 0 && service.name),
          serviceSeries: series,
        };
      }),
    list: protectedProcedure.query(async ({ ctx }) => {
      if (ctx.user.role === "admin") {
        scheduleStaleHostUpgradeCleanup();
        scheduleOrphanedAgentHostCleanup();
      }
      const hosts = await getVisibleHostsForUser(ctx.user);
      return hosts.map(host => compactHostForList(host, ctx.user.role === "admin"));
    }),
    options: protectedProcedure.query(async ({ ctx }) => {
      const scope = await visibleHostQueryScope(ctx.user);
      const hosts = await db.getHostOptions(scope.ownerUserId, scope.allowedHostIds, scope.sortUserId);
      scheduleHostGeoRefresh(hosts);
      return hosts.map(host => {
        const { geoCountryCodeOverride, ...display } = hostGeoForDisplay(host);
        return display;
      });
    }),
    listPage: protectedProcedure
      .input(pageRequestSchema.merge(hostFilterSchema))
      .query(({ input, ctx }) => observeHostMetrics("hosts.listPage", ctx.req, async diagnostic => {
        if (ctx.user.role === "admin") {
          scheduleStaleHostUpgradeCleanup();
          scheduleOrphanedAgentHostCleanup();
        }
        const scope = await diagnostic.measure("access", () => visibleHostQueryScope(ctx.user));
        const pageQuery = { ...input, ...scope, orderByGroups: ctx.user.role === "admin" };
        const [pageData, groupCounts] = await Promise.all([
          diagnostic.measure("hosts", () => displayQueries.get(ctx.user, "hosts.page", pageQuery,
            () => db.getHostsPage(pageQuery), { ttlMs: 2000, staleMs: 0 }, diagnostic.cache("hosts"))),
          ctx.user.role === "admin" ? diagnostic.measure("groupCounts",
            () => displayQueries.get(ctx.user, "hosts.groupCounts", null, () => db.getHostGroupCounts(),
              undefined, diagnostic.cache("groupCounts"))) : Promise.resolve({}),
        ]);
        const items = pageData.items as any[];
        diagnostic.counts(items.length);
        scheduleHostGeoRefresh(items);
        let outdatedItems = 0;
        let onlineOutdatedItems = 0;
        let offlineUpgradeableItems = 0;
        for (const row of pageData.versionCounts as any[]) {
          if (!row?.agentVersion || isAgentVersionAtLeast(row.agentVersion, AGENT_VERSION)) continue;
          const count = Math.max(0, Number(row.count || 0));
          outdatedItems += count;
          if (row.online) onlineOutdatedItems += count;
          else offlineUpgradeableItems += count;
        }
        return {
          ...pageData,
          items: items.map(host => compactHostForList(host, ctx.user.role === "admin")),
          versionCounts: undefined,
          outdatedItems,
          onlineOutdatedItems,
          offlineUpgradeableItems,
          groupCounts,
        };
      })),
    upgradeCandidates: adminProcedure
      .input(hostFilterSchema)
      .query(async ({ input }) => {
        scheduleStaleHostUpgradeCleanup();
        const hosts = await db.getHostUpgradeCandidates(input) as any[];
        const outdated = hosts.filter((host: any) => (
          !!host.agentVersion && !isAgentVersionAtLeast(host.agentVersion, AGENT_VERSION)
        ));
        const candidates = outdated.filter((host: any) => {
          if (isOpenWrtAgentHost(host.osInfo) || isWindowsAgentHost(host.osInfo)) return false;
          if (!host.isOnline) return false;
          const requestedAt = host.agentUpgradeRequestedAt ? new Date(host.agentUpgradeRequestedAt).getTime() : 0;
          const timedOut = host.agentUpgradeState !== "waiting" && !!host.agentUpgradeRequested && requestedAt > 0 && Date.now() - requestedAt > 10 * 60 * 1000;
          return !host.agentUpgradeRequested || timedOut;
        });
        return {
          ids: candidates.map((host: any) => Number(host.id)),
          totalItems: candidates.length,
          offlineItems: outdated.filter((host: any) => !isOpenWrtAgentHost(host.osInfo) && !isWindowsAgentHost(host.osInfo) && !host.isOnline).length,
          windowsItems: outdated.filter((host: any) => isWindowsAgentHost(host.osInfo)).length,
          openWrtItems: outdated.filter((host: any) => isOpenWrtAgentHost(host.osInfo)).length,
        };
      }),
    mapPoints: protectedProcedure
      .input(hostFilterSchema.extend({
        cursor: z.number().int().min(0).optional(),
        limit: z.number().int().min(20).max(250).default(100),
      }))
      .query(async ({ input, ctx }) => {
        const cursor = Math.max(0, Number(input.cursor || 0));
        const scope = await visibleHostQueryScope(ctx.user);
        const pageData = await db.getHostsPage({
          ...scope,
          search: input.search,
          groupId: input.groupId,
          category: input.category,
          orderByGroups: ctx.user.role === "admin",
          page: Math.floor(cursor / input.limit) + 1,
          pageSize: input.limit,
        });
        const rows = cursor < pageData.totalItems ? pageData.items as any[] : [];
        scheduleHostGeoRefresh(rows);
        const items = rows.map(hostGeoForDisplay).map((host: any) => ({
          id: Number(host.id),
          name: String(host.name || ""),
          ip: host.ip || null,
          ipv4: host.ipv4 || null,
          ipv6: host.ipv6 || null,
          isOnline: !!host.isOnline,
          osInfo: host.osInfo || null,
          agentVersion: host.agentVersion || null,
          geoCountryCode: host.geoCountryCode || null,
          geoCountryName: host.geoCountryName || null,
          geoRegion: host.geoRegion || null,
          geoLatitudeMicro: host.geoLatitudeMicro ?? null,
          geoLongitudeMicro: host.geoLongitudeMicro ?? null,
          geoLocationApproximate: host.geoLocationApproximate,
        }));
        const nextCursor = cursor + rows.length < pageData.totalItems ? cursor + rows.length : undefined;
        return { items, nextCursor, totalItems: pageData.totalItems };
      }),
    statusSummary: protectedProcedure
      .input(z.object({ hostIds: z.array(z.number().int().positive()).max(100).optional() }).optional())
      .query(async ({ input, ctx }) => {
      const requestedIds = Array.from(new Set((input?.hostIds || []).map(Number).filter((id) => id > 0)));
      if (requestedIds.length === 0) return [];
      const scope = await visibleHostQueryScope(ctx.user);
      const query = { ...scope, hostIds: requestedIds.sort((a, b) => a - b) };
      const hosts = await displayQueries.get(ctx.user, "hosts.status", query,
        () => db.getHostStatusRows(query));
      return hosts
        .map(compactHostStatus)
        .filter((host: ReturnType<typeof compactHostStatus>) => host.id > 0);
    }),
    summary: protectedProcedure
      .input(hostFilterSchema.optional())
      .query(({ input, ctx }) => observeHostMetrics("hosts.summary", ctx.req, async diagnostic => {
        const { onlineHostIds, metricSnapshots, ...totals } = await displayQueries.get(
          ctx.user, "hosts.summary", input,
          async () => {
            const scope = await diagnostic.measure("access", () => visibleHostQueryScope(ctx.user));
            const { hostIds, onlineHostIds, totalHosts, onlineHosts } = await diagnostic.measure("hosts",
              () => db.getHostSummaryScope({ ...scope, ...input }));
            const [metricSnapshots, trafficRows] = await Promise.all([
              diagnostic.measure("metrics", () => db.getLatestHostMetricSnapshots(onlineHostIds, { includeLive: false })),
              diagnostic.measure("traffic", () => db.getHostTrafficSummary(hostIds)),
            ]);
            let totalTrafficIn = 0;
            let totalTrafficOut = 0;
            for (const row of trafficRows) {
              totalTrafficIn += Math.max(0, Number(row.bytesIn) || 0);
              totalTrafficOut += Math.max(0, Number(row.bytesOut) || 0);
            }
            return {
              onlineHostIds,
              metricSnapshots,
              totalHosts,
              onlineHosts,
              totalTrafficIn,
              totalTrafficOut,
              totalTraffic: totalTrafficIn + totalTrafficOut,
            };
          }, undefined, diagnostic.cache("summary"),
        );
        const instantTraffic = db.summarizeHostInstantTraffic(db.withLiveHostMetricSnapshots(onlineHostIds, metricSnapshots));
        diagnostic.counts(totals.totalHosts, onlineHostIds.length, instantTraffic.measuredHosts);
        return { ...totals, ...instantTraffic };
      })),
    probeServices: protectedProcedure.query(({ ctx }) => observeHostMetrics("hosts.probeServices", ctx.req, async diagnostic => {
      const isAdmin = ctx.user.role === "admin";
      const services = await diagnostic.measure("services", () => db.getHostProbeServices(isAdmin ? undefined : ctx.user.id));
      const ids = services.map((service: any) => Number(service.id));
      const latestById = await diagnostic.measure("latest", () => db.getLatestHostProbeServiceStats(ids));
      const health = isAdmin ? await diagnostic.measure("health", () => getProbeHealthViews(ids)) : new Map();
      return services.map((service: any) => ({
        ...service,
        latest: latestById.get(Number(service.id)) || null,
        health: health.get(Number(service.id)) || null,
      }));
    })),
    streamUnlock: router({
      start: protectedProcedure
        .input(z.object({ hostId: z.number().int().positive(), family: z.enum(["ipv4", "ipv6", "both"]).optional() }))
        .mutation(async ({ input, ctx }) => {
          await requireHostAccess(ctx, input.hostId);
          return enqueueStreamUnlockAgentTask(input.hostId, { family: input.family || "both" });
        }),
      status: protectedProcedure
        .input(z.object({ hostId: z.number().int().positive(), taskId: z.string().trim().min(1).max(128).optional() }))
        .query(async ({ input, ctx }) => {
          await requireHostAccess(ctx, input.hostId);
          return input.taskId
            ? getStreamUnlockAgentTaskStatus(input.hostId, input.taskId) || getDevStreamUnlockResult(input.hostId, input.taskId)
            : latestStreamUnlockAgentTask(input.hostId) || getDevStreamUnlockResult(input.hostId);
        }),
    }),
    // Mutation avoids retaining provider secrets in the browser's polling/query cache.
    probeServiceIpSwitchHook: adminProcedure
      .input(z.object({ serviceId: z.number().int().positive() }))
      .mutation(async ({ input, ctx }) => {
        ctx.res.setHeader?.("Cache-Control", "no-store");
        if (!await db.getHostProbeServiceById(input.serviceId)) throw new TRPCError({ code: "NOT_FOUND", message: "服务不存在" });
        return getProbeHealthHook(input.serviceId);
      }),
    probeHistorySettings: protectedProcedure.query(() => readProbeHistorySettings()),
    updateProbeHistorySettings: adminProcedure
      .input(probeHistorySettingsSchema)
      .mutation(({ input }) => saveProbeHistorySettings(input)),
    availabilityHistory: protectedProcedure
      .input(z.object({ hostId: z.number().int().positive(), ...latencyHistoryWindowInput }))
      .query(async ({ input, ctx }) => {
        await requireHostAccess(ctx, input.hostId);
        const { retentionDays } = await readProbeHistorySettings();
        const window = resolveLatencyHistoryWindow(input, Date.now(), retentionDays * 24);
        return latencyHistoryQueryCache.get(`hostAvailability:${ctx.user.id}:${input.hostId}:${window.cacheKey}`,
          { ttlMs: 15_000, staleMs: 0 }, () => getHostAvailability(input.hostId, window));
      }),
    probeServiceSeries: protectedProcedure
      .input(z.object({ serviceIds: z.array(z.number().int().positive()).max(200).optional(), hostId: z.number().int().positive().optional(), ...latencyHistoryWindowInput }).optional())
      .query(async ({ input, ctx }) => {
        if (input?.dayBoundaries && !input.hostId) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "A host is required for daily latency summaries" });
        }
        const isAdmin = ctx.user.role === "admin";
        const visibleServices = await db.getHostProbeServices(isAdmin ? undefined : ctx.user.id);
        const visibleIds = new Set((visibleServices as any[]).map((service) => Number(service.id)));
        const requested = Array.from(new Set((input?.serviceIds || []).map(Number).filter((id) => Number.isInteger(id) && id > 0)));
        const serviceIds = requested.length > 0 ? requested.filter((id) => visibleIds.has(id)) : Array.from(visibleIds);
        if (serviceIds.length === 0) return [];
        const { retentionDays } = await readProbeHistorySettings();
        const window = resolveLatencyHistoryWindow(input || {}, Date.now(), retentionDays * 24);
        return latencyHistoryQueryCache.get(
          `serviceLatency:${ctx.user.id}:${input?.hostId || 0}:${window.cacheKey}:${serviceIds.sort((a, b) => a - b).join(",")}`,
          window.cacheOptions,
          () => db.getHostProbeServiceSeries({ serviceIds, hostId: input?.hostId, ...window }),
        );
      }),
    createProbeService: adminProcedure
      .input(hostProbeServiceInputSchema)
      .mutation(async ({ input, ctx }) => {
        const payload = normalizeHostProbeServiceInput(input);
        return withDatabaseTransaction(async () => {
          const id = await db.createHostProbeService({ ...payload, userId: ctx.user.id });
          await saveProbeHealth({ ...payload, id }, input.health);
          return { id };
        });
      }),
    updateProbeService: adminProcedure
      .input(hostProbeServiceInputSchema.extend({ id: z.number().int().positive() }))
      .mutation(async ({ input }) => {
        return withKeyedTaskLock(probeHealthLock(input.id), () => withDatabaseTransaction(async () => {
          const service = await db.getHostProbeServiceById(input.id);
          if (!service) throw new Error("服务不存在");
          const payload = normalizeHostProbeServiceInput(input);
          await db.updateHostProbeService(input.id, payload);
          await saveProbeHealth({ ...payload, id: input.id }, input.health, service);
          return { success: true };
        }));
      }),
    deleteProbeService: adminProcedure
      .input(z.object({ id: z.number().int().positive() }))
      .mutation(async ({ input }) => {
        const service = await db.getHostProbeServiceById(input.id);
        if (!service) throw new Error("服务不存在");
        await withKeyedTaskLock(probeHealthLock(input.id), () => db.deleteHostProbeService(input.id));
        return { success: true };
      }),
    acknowledgeProbeHealthAction: adminProcedure.input(z.object({ serviceId: z.number().int().positive() }))
      .mutation(async ({ input }) => { await acknowledgeIpSwitch(input.serviceId); return { success: true }; }),
    reorderProbeServices: adminProcedure
      .input(z.object({ ids: reorderIdsSchema }))
      .mutation(async ({ input }) => {
        await db.reorderHostProbeServices(input.ids);
        return { success: true };
      }),
    hostGroups: adminProcedure.query(async () => db.getHostGroups()),
    createHostGroup: adminProcedure
      .input(hostGroupInputSchema)
      .mutation(async ({ input, ctx }) => {
        const payload = normalizeHostGroupInput(input);
        await assertHostGroupHostIdsExist(payload.hostIds);
        const id = await db.createHostGroup({ ...payload, userId: ctx.user.id });
        return { id };
      }),
    updateHostGroup: adminProcedure
      .input(hostGroupInputSchema.extend({ id: z.number().int().positive() }))
      .mutation(async ({ input }) => {
        const group = await db.getHostGroupById(input.id);
        if (!group) throw new Error("主机分组不存在");
        const payload = normalizeHostGroupInput(input);
        await assertHostGroupHostIdsExist(payload.hostIds);
        await db.updateHostGroup(input.id, payload);
        return { success: true };
      }),
    deleteHostGroup: adminProcedure
      .input(z.object({ id: z.number().int().positive() }))
      .mutation(async ({ input }) => {
        const group = await db.getHostGroupById(input.id);
        if (!group) throw new Error("主机分组不存在");
        await db.deleteHostGroup(input.id);
        return { success: true };
      }),
    reorderHostGroups: adminProcedure
      .input(z.object({ ids: reorderIdsSchema }))
      .mutation(async ({ input }) => {
        await db.reorderHostGroups(input.ids);
        return { success: true };
      }),
    reorderHostGroupMembers: adminProcedure
      .input(z.object({
        groupId: z.number().int().positive(),
        hostIds: reorderIdsSchema,
        startIndex: z.number().int().min(0).max(1_000_000).optional().default(0),
      }))
      .mutation(async ({ input }) => {
        const group = await db.getHostGroupById(input.groupId);
        if (!group) throw new Error("主机分组不存在");
        await assertHostGroupHostIdsExist(input.hostIds);
        await db.reorderHostGroupMembers(input.groupId, input.hostIds, input.startIndex);
        return { success: true };
      }),
    /** 获取所有主机列表（管理员用，用于权限分配） */
    listAll: adminProcedure.query(async () => {
      const hosts = await getHostsWithUpgradeStateCleanup();
      scheduleHostGeoRefresh(hosts);
      return hosts;
    }),
    getById: protectedProcedure
      .input(z.object({ id: z.number() }))
      .query(async ({ input, ctx }) => {
        const host = await db.getHostById(input.id);
        if (!host) return null;
        if (ctx.user.role !== "admin") {
          if (host.userId !== ctx.user.id) {
            const hasPermission = await db.checkUserHostPermission(ctx.user.id, host.id);
            if (!hasPermission) return null;
          }
        }
        return ctx.user.role === "admin" ? hostGeoForDisplay(host) : compactHostForList(host);
      }),
    create: adminProcedure
      .input(z.object({
        ...agentPanelUrlFields,
        name: z.string().min(1).max(128),
        ip: hostAddressSchema,
        geoCountryCodeOverride: hostCountryOverrideSchema,
        hostType: z.enum(["master", "slave"]).default("slave"),
        networkInterface: networkInterfaceSchema,
        sortOrder: hostSortOrderSchema,
        entryIp: optionalHostAddressSchema,
        tunnelEntryIp: optionalHostAddressSchema,
        portRangeStart: z.number().int().min(1).max(65535).nullable().optional(),
        portRangeEnd: z.number().int().min(1).max(65535).nullable().optional(),
        portAllowlist: hostPortAllowlistSchema,
        purchasedAt: optionalDateInputSchema,
        stoppedAt: optionalDateInputSchema,
        renewalCost: hostRenewalCostSchema.nullable().optional(),
        trafficLimit: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
        trafficMeasureMode: hostTrafficMeasureModeSchema.optional(),
        trafficFailoverEnabled: z.boolean().optional(),
        trafficFailoverThresholdPercent: z.number().int().min(1).max(100).optional(),
        trafficShutdownEnabled: z.boolean().optional(),
        trafficShutdownThresholdPercent: z.number().int().min(1).max(100).optional(),
        hostStatusNotifyEnabled: z.boolean().optional(),
        telegramTrafficAlertEnabled: z.boolean().optional(),
        trafficAlertThresholdPercent: z.number().int().min(1).max(99).optional(),
        telegramRenewalReminderEnabled: z.boolean().optional(),
        renewalReminderDays: z.number().int().min(1).max(365).optional(),
        billingCycleMonths: hostBillingCycleMonthsSchema.optional(),
        billingMonth: z.number().int().min(1).max(12).optional(),
        billingDay: z.number().int().min(1).max(31).optional(),
        expiryHandling: hostExpiryActionSchema.optional(),
        trafficAutoReset: z.boolean().optional(),
        trafficResetDay: z.number().int().min(1).max(31).optional(),
        ddnsEnabled: z.boolean().optional(),
        ddnsDomain: hostDdnsDomainSchema,
        ddnsRecordType: hostDdnsRecordTypeSchema.optional(),
        ddnsIpVersion: hostDdnsIpVersionSchema.optional(),
        ddnsAddressMode: z.enum(["primary", "all"]).optional(),
        blockHttp: z.boolean().optional(),
        blockSocks: z.boolean().optional(),
        blockTls: z.boolean().optional(),
      }))
      .mutation(async ({ input, ctx }) => {
        // 验证端口区间
        if ((input.portRangeStart != null && input.portRangeEnd == null) || (input.portRangeStart == null && input.portRangeEnd != null)) {
          throw new Error("请同时填写端口区间的起始和结束值，或同时留空");
        }
        if (input.portRangeStart != null && input.portRangeEnd != null) {
          if (input.portRangeStart > input.portRangeEnd) {
            throw new Error("端口区间起始值不能大于结束值");
          }
        }
        const agentToken = nanoid(32);
        const trafficConfig = ctx.user.role === "admin"
          ? hostTrafficConfigPayload(input)
          : { purchasedAt: null, stoppedAt: null, trafficLimit: 0, trafficMeasureMode: "both", trafficFailoverEnabled: false, trafficFailoverThresholdPercent: 100, trafficShutdownEnabled: false, trafficShutdownThresholdPercent: 100, telegramTrafficAlertEnabled: false, trafficAlertThresholdPercent: 20, telegramRenewalReminderEnabled: false, renewalReminderDays: 3, billingCycleMonths: 1, billingMonth: 1, billingDay: 1, expiryHandling: "none", trafficAutoReset: false, trafficResetDay: 1 };
        if (trafficConfig.trafficFailoverEnabled && trafficConfig.trafficLimit <= 0) throw new Error("开启流量故障转移需要设置大于 0 的套餐流量");
        if (trafficConfig.trafficShutdownEnabled && trafficConfig.trafficLimit <= 0) throw new Error("开启流量关机需要设置大于 0 的套餐流量");
        if (ctx.user.role === "admin" && (trafficConfig.telegramTrafficAlertEnabled || trafficConfig.telegramRenewalReminderEnabled)) {
          await assertTelegramBotConfiguredForHostReminder();
        }
        const ddnsConfig = ctx.user.role === "admin"
          ? normalizeHostDdnsPayload(input)
          : { ddnsEnabled: false, ddnsDomain: null, ddnsRecordType: "A", ddnsIpVersion: "ipv4" };
        if ((ddnsConfig as any).ddnsEnabled) await assertHostDdnsServiceConfigured();
        const { renewalCost, ...hostInput } = input;
        const id = await db.createHost({
          ...hostInput,
          ...hostRenewalCostColumns(renewalCost ?? null),
          ...trafficConfig,
          ...ddnsConfig,
          ...normalizeHostAgentPanelUrl(input),
          hostStatusNotifyEnabled: ctx.user.role === "admin" ? (input.hostStatusNotifyEnabled ?? true) : true,
          agentToken,
          networkInterface: input.networkInterface || null,
          sortOrder: input.sortOrder ?? 0,
          entryIp: input.entryIp || null,
          tunnelEntryIp: input.tunnelEntryIp || null,
          portRangeStart: input.portRangeStart ?? null,
          portRangeEnd: input.portRangeEnd ?? null,
          portAllowlist: input.portAllowlist ?? null,
          blockHttp: ctx.user.role === "admin" ? !!input.blockHttp : false,
          blockSocks: ctx.user.role === "admin" ? !!input.blockSocks : false,
          blockTls: ctx.user.role === "admin" ? !!input.blockTls : false,
          userId: ctx.user.id,
        });
        return { id, agentToken };
      }),
    reorder: protectedProcedure
      .input(z.object({
        ids: reorderIdsSchema,
        startIndex: z.number().int().min(0).max(1_000_000).optional().default(0),
      }))
      .mutation(async ({ input, ctx }) => {
        if (ctx.user.role === "admin") {
          await db.reorderHosts(input.ids, undefined, input.startIndex);
        } else {
          const scope = await visibleHostQueryScope(ctx.user);
          await db.reorderVisibleHostsForUser(input.ids, ctx.user.id, scope.allowedHostIds, input.startIndex);
        }
        return { success: true };
      }),
    update: adminProcedure
      .input(z.object({
        ...agentPanelUrlFields,
        id: z.number(),
        name: z.string().min(1).max(128).optional(),
        ip: hostAddressSchema.optional(),
        geoCountryCodeOverride: hostCountryOverrideSchema,
        preferredIpv4: z.string().trim().max(45).nullable().optional(),
        preferredIpv6: z.string().trim().max(45).nullable().optional(),
        hostType: z.enum(["master", "slave"]).optional(),
        networkInterface: networkInterfaceSchema,
        sortOrder: hostSortOrderSchema,
        entryIp: optionalHostAddressSchema,
        tunnelEntryIp: optionalHostAddressSchema,
        portRangeStart: z.number().int().min(1).max(65535).nullable().optional(),
        portRangeEnd: z.number().int().min(1).max(65535).nullable().optional(),
        portAllowlist: hostPortAllowlistSchema,
        purchasedAt: optionalDateInputSchema,
        stoppedAt: optionalDateInputSchema,
        renewalCost: hostRenewalCostSchema.nullable().optional(),
        trafficLimit: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
        trafficMeasureMode: hostTrafficMeasureModeSchema.optional(),
        trafficFailoverEnabled: z.boolean().optional(),
        trafficFailoverThresholdPercent: z.number().int().min(1).max(100).optional(),
        trafficShutdownEnabled: z.boolean().optional(),
        trafficShutdownThresholdPercent: z.number().int().min(1).max(100).optional(),
        hostStatusNotifyEnabled: z.boolean().optional(),
        telegramTrafficAlertEnabled: z.boolean().optional(),
        trafficAlertThresholdPercent: z.number().int().min(1).max(99).optional(),
        telegramRenewalReminderEnabled: z.boolean().optional(),
        renewalReminderDays: z.number().int().min(1).max(365).optional(),
        billingCycleMonths: hostBillingCycleMonthsSchema.optional(),
        billingMonth: z.number().int().min(1).max(12).optional(),
        billingDay: z.number().int().min(1).max(31).optional(),
        expiryHandling: hostExpiryActionSchema.optional(),
        trafficAutoReset: z.boolean().optional(),
        trafficResetDay: z.number().int().min(1).max(31).optional(),
        ddnsEnabled: z.boolean().optional(),
        ddnsDomain: hostDdnsDomainSchema,
        ddnsRecordType: hostDdnsRecordTypeSchema.optional(),
        ddnsIpVersion: hostDdnsIpVersionSchema.optional(),
        ddnsAddressMode: z.enum(["primary", "all"]).optional(),
        blockHttp: z.boolean().optional(),
        blockSocks: z.boolean().optional(),
        blockTls: z.boolean().optional(),
      }))
      .mutation(async ({ input, ctx }) => {
        const host = await db.getHostById(input.id);
        if (!host) throw new Error("主机不存在");
        if (ctx.user.role !== "admin" && host.userId !== ctx.user.id) throw new Error("无权操作此主机");
        // 验证端口区间
        const pStart = input.portRangeStart !== undefined ? input.portRangeStart : (host as any).portRangeStart;
        const pEnd = input.portRangeEnd !== undefined ? input.portRangeEnd : (host as any).portRangeEnd;
        if ((input.portRangeStart !== undefined || input.portRangeEnd !== undefined) && ((pStart != null && pEnd == null) || (pStart == null && pEnd != null))) {
          throw new Error("请同时填写端口区间的起始和结束值，或同时留空");
        }
        if (pStart != null && pEnd != null && pStart > pEnd) {
          throw new Error("端口区间起始值不能大于结束值");
        }
        const nextPortAllowlist = input.portAllowlist !== undefined
          ? input.portAllowlist ?? ""
          : String((host as any).portAllowlist || "");
        const { id, renewalCost, ...data } = input;
        const hasAgentPanelUrlInput = input.agentPanelUrl !== undefined || input.agentPanelUrlEnabled !== undefined;
        const nextAgentPanelUrl = hasAgentPanelUrlInput ? normalizeHostAgentPanelUrl(input, host) : null;
        const agentPanelUrlChanged = !!nextAgentPanelUrl && (
          nextAgentPanelUrl.agentPanelUrlEnabled !== !!host.agentPanelUrlEnabled
          || nextAgentPanelUrl.agentPanelUrl !== (host.agentPanelUrl || null)
        );
        if (nextAgentPanelUrl) Object.assign(data, nextAgentPanelUrl);
        const primarySelectionChanged = data.preferredIpv4 !== undefined || data.preferredIpv6 !== undefined;
        if (primarySelectionChanged) {
          for (const [field, family] of [["preferredIpv4", "ipv4"], ["preferredIpv6", "ipv6"]] as const) {
            if (data[field] === undefined) continue;
            const value = data[field] ? normalizeHostIp(data[field], family) : null;
            if (data[field] && (!value || !hostAddressOptions(host, family).includes(value) && value !== (host as any)[field])) throw new Error("主 IP 必须从该主机已检测到的对应地址中选择");
            data[field] = value;
          }
          Object.assign(data, mergeAgentReportedAddress({ ipv4: host.ipv4, ipv6: host.ipv6 }, { ...host, ...data }));
        }
        if (ctx.user.role === "admin") {
          const enabled = data.trafficFailoverEnabled ?? (host as any).trafficFailoverEnabled;
          const limit = data.trafficLimit ?? (host as any).trafficLimit;
          if (enabled && Number(limit) <= 0) throw new Error("开启流量故障转移需要设置大于 0 的套餐流量");
          const shutdownEnabled = data.trafficShutdownEnabled ?? host.trafficShutdownEnabled;
          if (shutdownEnabled && Number(limit) <= 0) throw new Error("开启流量关机需要设置大于 0 的套餐流量");
          if (data.trafficShutdownEnabled !== undefined && data.trafficShutdownEnabled !== host.trafficShutdownEnabled) {
            (data as any).trafficShutdownTriggered = false;
          }
        } else {
          delete data.trafficFailoverEnabled;
          delete data.trafficFailoverThresholdPercent;
          delete data.trafficShutdownEnabled;
          delete data.trafficShutdownThresholdPercent;
          delete data.hostStatusNotifyEnabled;
        }
        let ddnsConfigChanged = false;
        if (data.networkInterface !== undefined) data.networkInterface = data.networkInterface || null;
        if ((data as any).sortOrder !== undefined) (data as any).sortOrder = Math.min(200, Math.max(0, Math.floor(Number((data as any).sortOrder) || 0)));
        if (data.entryIp !== undefined) data.entryIp = data.entryIp || null;
        if (data.tunnelEntryIp !== undefined) data.tunnelEntryIp = data.tunnelEntryIp || null;
        if ((data as any).portAllowlist !== undefined) (data as any).portAllowlist = nextPortAllowlist || null;
        if (ctx.user.role === "admin") {
          const hasDdnsConfigInput = ["ddnsEnabled", "ddnsDomain", "ddnsRecordType", "ddnsIpVersion", "ddnsAddressMode"].some((key) => (data as any)[key] !== undefined);
          if (hasDdnsConfigInput) {
            const ddnsConfig = normalizeHostDdnsPayload({
              ddnsEnabled: (data as any).ddnsEnabled !== undefined ? (data as any).ddnsEnabled : (host as any).ddnsEnabled,
              ddnsDomain: (data as any).ddnsDomain !== undefined ? (data as any).ddnsDomain : (host as any).ddnsDomain,
              ddnsRecordType: (data as any).ddnsRecordType !== undefined ? (data as any).ddnsRecordType : (host as any).ddnsRecordType,
              ddnsIpVersion: data.ddnsIpVersion ?? (data.ddnsRecordType !== undefined ? normalizeHostDdnsIpVersion(undefined, data.ddnsRecordType) : (host as any).ddnsIpVersion),
              ddnsAddressMode: data.ddnsAddressMode ?? (host as any).ddnsAddressMode,
            });
            if (ddnsConfig.ddnsEnabled) await assertHostDdnsServiceConfigured();
            Object.assign(data as any, ddnsConfig);
            ddnsConfigChanged = true;
            const previousDdnsDomain = String((host as any).ddnsDomain || "").trim().replace(/\.+$/, "").toLowerCase();
            const ddnsTargetChanged = ddnsConfig.ddnsDomain !== previousDdnsDomain
              || ddnsConfig.ddnsEnabled !== !!(host as any).ddnsEnabled
              || ddnsConfig.ddnsIpVersion !== normalizeHostDdnsIpVersion((host as any).ddnsIpVersion, (host as any).ddnsRecordType);
            const ddnsModeChanged = ddnsConfig.ddnsAddressMode !== ((host as any).ddnsAddressMode || "primary");
            if (ddnsTargetChanged || ddnsModeChanged) {
              (data as any).lastDdnsValue = null;
              (data as any).lastDdnsAt = null;
              (data as any).lastDdnsError = null;
            }
          }
          const hasTrafficConfigInput = ["purchasedAt", "stoppedAt", "trafficLimit", "trafficMeasureMode", "telegramTrafficAlertEnabled", "trafficAlertThresholdPercent", "telegramRenewalReminderEnabled", "renewalReminderDays", "billingCycleMonths", "billingMonth", "billingDay", "expiryHandling", "trafficAutoReset", "trafficResetDay"].some((key) => (data as any)[key] !== undefined);
          if (hasTrafficConfigInput) {
            const purchasedAt = (data as any).purchasedAt !== undefined
              ? parseOptionalDateInput((data as any).purchasedAt, "机器购买时间")
              : normalizeExistingOptionalDate((host as any).purchasedAt);
            const stoppedAt = (data as any).stoppedAt !== undefined
              ? parseOptionalDateInput((data as any).stoppedAt, "机器停止时间")
              : normalizeExistingOptionalDate((host as any).stoppedAt);
            assertHostTrafficDates(purchasedAt, stoppedAt);
            if ((data as any).purchasedAt !== undefined) (data as any).purchasedAt = purchasedAt;
            if ((data as any).stoppedAt !== undefined) (data as any).stoppedAt = stoppedAt;
            if ((data as any).trafficLimit !== undefined) (data as any).trafficLimit = Math.max(0, Math.floor(Number((data as any).trafficLimit) || 0));
            if ((data as any).trafficMeasureMode !== undefined) (data as any).trafficMeasureMode = normalizeHostTrafficMeasureMode((data as any).trafficMeasureMode);
            if ((data as any).telegramTrafficAlertEnabled !== undefined) (data as any).telegramTrafficAlertEnabled = !!(data as any).telegramTrafficAlertEnabled;
            if ((data as any).trafficAlertThresholdPercent !== undefined) (data as any).trafficAlertThresholdPercent = normalizeTrafficAlertThresholdPercent((data as any).trafficAlertThresholdPercent);
            if ((data as any).telegramRenewalReminderEnabled !== undefined) (data as any).telegramRenewalReminderEnabled = !!(data as any).telegramRenewalReminderEnabled;
            if ((data as any).renewalReminderDays !== undefined) (data as any).renewalReminderDays = normalizeRenewalReminderDays((data as any).renewalReminderDays);
            if ((data as any).billingCycleMonths !== undefined) (data as any).billingCycleMonths = normalizeHostBillingCycleMonths((data as any).billingCycleMonths);
            if ((data as any).billingMonth !== undefined) (data as any).billingMonth = normalizeHostBillingMonth((data as any).billingMonth);
            if ((data as any).billingDay !== undefined) (data as any).billingDay = normalizeHostBillingDay((data as any).billingDay);
            if ((data as any).expiryHandling !== undefined) (data as any).expiryHandling = normalizeHostExpiryAction((data as any).expiryHandling);
            if ((data as any).trafficAutoReset !== undefined) (data as any).trafficAutoReset = !!(data as any).trafficAutoReset;
            if ((data as any).trafficResetDay !== undefined) (data as any).trafficResetDay = Math.min(31, Math.max(1, Number((data as any).trafficResetDay) || 1));
            const nextTelegramTrafficAlertEnabled = (data as any).telegramTrafficAlertEnabled !== undefined
              ? !!(data as any).telegramTrafficAlertEnabled
              : !!(host as any).telegramTrafficAlertEnabled;
            const nextTelegramRenewalReminderEnabled = (data as any).telegramRenewalReminderEnabled !== undefined
              ? !!(data as any).telegramRenewalReminderEnabled
              : !!(host as any).telegramRenewalReminderEnabled;
            if (nextTelegramTrafficAlertEnabled || nextTelegramRenewalReminderEnabled) {
              await assertTelegramBotConfiguredForHostReminder();
            }
          }
        } else {
          for (const field of ["purchasedAt", "stoppedAt", "trafficLimit", "trafficMeasureMode", "telegramTrafficAlertEnabled", "trafficAlertThresholdPercent", "telegramRenewalReminderEnabled", "renewalReminderDays", "billingCycleMonths", "billingMonth", "billingDay", "expiryHandling", "trafficAutoReset", "trafficResetDay", "ddnsEnabled", "ddnsDomain", "ddnsRecordType", "ddnsIpVersion", "ddnsAddressMode"] as const) delete (data as any)[field];
        }
        if (ctx.user.role !== "admin") {
          for (const field of hostProtocolPolicyFields) delete (data as any)[field];
        }
        const protocolPolicyChanged = hostProtocolPolicyFields.some((key) =>
          (data as any)[key] !== undefined && !!(data as any)[key] !== !!(host as any)[key]
        );
        const portRangeChanged = ["portRangeStart", "portRangeEnd"].some((key) =>
          (data as any)[key] !== undefined && Number((data as any)[key] ?? 0) !== Number((host as any)[key] ?? 0)
        ) || ((data as any).portAllowlist !== undefined && nextPortAllowlist !== String((host as any).portAllowlist || ""));
        const entryChanged = ["entryIp", "tunnelEntryIp", "ip", "ipv4", "ipv6"].some((key) =>
          (data as any)[key] !== undefined && String((data as any)[key] || "") !== String((host as any)[key] || "")
        );
        if (entryChanged) {
          Object.assign(data as any, {
            geoCountryCode: null,
            geoCountryName: null,
            geoRegion: null,
            geoEmoji: null,
            geoLatitudeMicro: null,
            geoLongitudeMicro: null,
            geoUpdatedAt: null,
          });
        }
        await db.updateHost(id, { ...data, ...(renewalCost !== undefined && hostRenewalCostColumns(renewalCost)) } as any);
        if (data.geoCountryCodeOverride !== undefined && data.geoCountryCodeOverride !== host.geoCountryCodeOverride) {
          displayQueries.invalidate(ctx.user);
        }
        if (agentPanelUrlChanged) {
          appendPanelLog("info", `[AgentConnection] host=${id} customPanelUrl=${(data as any).agentPanelUrlEnabled ? "enabled" : "disabled"}; refresh requested`);
          pushAgentRefresh(id, "host-agent-panel-url-updated", { urgent: true });
        }
        if (ddnsConfigChanged || primarySelectionChanged) {
          scheduleHostDdnsUpdate({ ...host, ...(data as any), id }, "host-ddns-config-updated", { force: true });
        }
        if (entryChanged) {
          await refreshHostAddressRuntime(id, host, "host-address-updated");
          await db.runForwardGroupsForHostAddressChange(id, "host-address-updated");
        }
        if (portRangeChanged) {
          const nextPolicy = portPolicyFrom({
            portRangeStart: pStart,
            portRangeEnd: pEnd,
            portAllowlist: nextPortAllowlist,
          });
          const policyText = describePortPolicy(nextPolicy);
          const disabledCount = await db.disableForwardRulesOutsideHostPortRange(
            id,
            {
              portRangeStart: pStart,
              portRangeEnd: pEnd,
              portAllowlist: nextPortAllowlist,
            },
            portPolicyHasRestriction(nextPolicy)
              ? `入口端口不在当前主机允许范围 ${policyText} 内，请修改端口后再启用。`
              : "主机端口限制已变更，请确认端口后再启用。",
          );
          if (disabledCount > 0) {
            console.info(`[HostPolicy] disabled out-of-range rules host=${id} count=${disabledCount} range=${pStart ?? "-"}-${pEnd ?? "-"}`);
          }
          await refreshHostPolicyRuntime(id, "host-port-policy-updated");
        }
        if (protocolPolicyChanged) {
          await refreshHostPolicyRuntime(id, "host-protocol-policy-updated");
        }
        return { success: true };
      }),
    prepareDelete: adminProcedure
      .input(z.object({ id: z.number().int().positive() }))
      .mutation(async ({ input, ctx }) => {
        const host = await db.getHostById(input.id);
        if (!host) throw new Error("主机不存在");
        if (ctx.user.role !== "admin" && host.userId !== ctx.user.id) throw new Error("无权操作此主机");
        return prepareHostDeletion(input.id);
      }),
    deleteImpact: adminProcedure
      .input(z.object({ id: z.number().int().positive() }))
      .query(async ({ input, ctx }) => {
        const host = await db.getHostById(input.id);
        if (!host) throw new Error("主机不存在");
        if (ctx.user.role !== "admin" && host.userId !== ctx.user.id) throw new Error("无权操作此主机");
        return getHostDeletionImpact(input.id);
      }),
    delete: adminProcedure
      .input(z.object({ id: z.number().int().positive(), confirmOfflineCleanup: z.boolean().optional() }))
      .mutation(async ({ input, ctx }) => {
        const host = await db.getHostById(input.id);
        if (!host) throw new Error("主机不存在");
        if (ctx.user.role !== "admin" && host.userId !== ctx.user.id) throw new Error("无权操作此主机");
        return deleteHostWithImpact(input.id, input.confirmOfflineCleanup);
      }),
    metrics: protectedProcedure
      .input(z.object({ hostId: z.number(), limit: z.number().int().min(1).max(1440).default(60), live: z.boolean().optional() }))
      .query(async ({ input, ctx }) => {
        await requireHostAccess(ctx, input.hostId);
        const rows = input.live ? await db.getLatestHostMetrics(input.hostId, input.limit) : await hostQueryCache.get(
          `metrics:${ctx.user.id}:${input.hostId}:${input.limit}`,
          { ttlMs: 10_000, staleMs: 60_000 },
          () => db.getLatestHostMetrics(input.hostId, input.limit),
        );
        return rows.map((row: any, index: number) => {
          // The two-row card query may use live counters. Historical charts
          // must keep counters paired with their persisted collection times.
          const metric = index === 0 && input.limit <= 2 ? hostNetworkLive.merge(row) : row;
          return { ...metric, networkSampleAgeMs: hostNetworkSampleAgeMs(metric) };
        });
      }),
    latestMetricsSummary: protectedProcedure
      .input(z.object({ hostIds: z.array(z.number()).max(500).optional() }).optional())
      .query(({ input, ctx }) => observeHostMetrics("hosts.latestMetricsSummary", ctx.req, async diagnostic => {
        const hostIds = Array.from(new Set((input?.hostIds || [])
          .map((id) => Number(id))
          .filter((id) => Number.isInteger(id) && id > 0)));
        if (hostIds.length === 0) return [];
        const hosts = await diagnostic.measure("access", () => requireHostsAccess(ctx, hostIds));
        const rows = await diagnostic.measure("metrics", () => getDisplayHostMetricRows(hostIds, diagnostic.cache("metrics")));
        return compactHostMetrics(rows, hosts, diagnostic);
      })),
    traffic: protectedProcedure
      .input(z.object({ hostId: z.number() }))
      .query(async ({ input, ctx }) => {
        await requireHostAccess(ctx, input.hostId);
        return db.getHostTraffic(input.hostId);
      }),
    trafficSummary: protectedProcedure
      .input(z.object({ hostIds: z.array(z.number()).max(500).optional() }).optional())
      .query(async ({ input, ctx }) => {
        const hostIds = Array.from(new Set((input?.hostIds || [])
          .map((id) => Number(id))
          .filter((id) => Number.isInteger(id) && id > 0)));
        if (ctx.user.role !== "admin" && hostIds.length === 0) return [];
        if (ctx.user.role !== "admin" || hostIds.length > 0) {
          await requireHostsAccess(ctx, hostIds);
          const rows = await displayQueries.metrics("hosts.traffic", hostIds, () => db.getHostTrafficSummary(hostIds));
          return (rows as any[]).map(compactHostTrafficSummary).filter((row) => row.hostId > 0);
        }
        const rows = await displayQueries.metrics("hosts.traffic", undefined, () => db.getHostTrafficSummary());
        return (rows as any[]).map(compactHostTrafficSummary).filter((row) => row.hostId > 0);
      }),
    resetTraffic: adminProcedure
      .input(z.object({ hostId: z.number() }))
      .mutation(async ({ input }) => {
        const host = await db.getHostById(input.hostId);
        if (!host) throw new Error("主机不存在");
        appendPanelLog("info", `[HostTraffic] reset host=${host.id} name=${host.name} reason=manual-admin-reset`);
        return db.resetHostTraffic(input.hostId);
      }),
    correctTraffic: adminProcedure
      .input(z.object({
        hostId: z.number().int().positive(),
        usedBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
      }))
      .mutation(async ({ input }) => {
        const host = await db.getHostById(input.hostId);
        if (!host) throw new Error("主机不存在");
        const measureMode = normalizeHostTrafficMeasureMode((host as any).trafficMeasureMode);
        appendPanelLog(
          "info",
          `[HostTraffic] correct host=${host.id} name=${host.name} usedBytes=${input.usedBytes} mode=${measureMode} reason=manual-admin-correction`,
        );
        return db.correctHostTraffic(input.hostId, input.usedBytes, measureMode);
      }),
    watchMetrics: protectedProcedure
      .input(z.object({ hostIds: z.array(z.number()).max(200) }))
      .mutation(async ({ input, ctx }) => {
        await requireHostsAccess(ctx, input.hostIds);
        const allowed = Array.from(new Set(input.hostIds));
        const newlyWatched = markHostMetricsWatching(allowed);
        for (const hostId of newlyWatched) pushAgentRefresh(hostId, "metrics-watch");
        return { success: true, count: allowed.length };
      }),
    requestAgentUpgrade: adminProcedure
      .input(z.object({ hostId: z.number(), targetVersion: z.string().max(64).nullable().optional() }))
      .mutation(async ({ input }) => {
        const host = await db.getHostById(input.hostId);
        if (!host) throw new Error("主机不存在");
        if (isWindowsAgentHost(host.osInfo)) {
          return { success: false, pushed: false, alreadyLatest: false, skippedOffline: false, skippedWindows: true };
        }
        if (isOpenWrtAgentHost((host as any).osInfo)) {
          return { success: false, pushed: false, alreadyLatest: false, skippedOffline: false, skippedOpenWrt: true };
        }
        if (!(host as any).isOnline) {
          return { success: true, pushed: false, alreadyLatest: false, skippedOffline: true };
        }
        const targetVersion = normalizeVersion(input.targetVersion || AGENT_VERSION);
        const currentVersion = normalizeVersion((host as any).agentVersion);
        if (currentVersion && isAgentVersionAtLeast(currentVersion, targetVersion)) {
          return { success: true, pushed: false, alreadyLatest: true };
        }
        appendPanelLog("info", `[AgentUpgrade] request host=${host.id} name=${host.name} current=${currentVersion || "-"} target=${targetVersion}`);
        await assertAgentReleaseAssetsReady(targetVersion);
        await db.requestHostAgentUpgrade(input.hostId, targetVersion);
        const panelUrl = await resolveAgentAdvertisedPanelUrl(host);
        const pushed = await pushAgentUpgrade(input.hostId, targetVersion, panelUrl);
        return { success: true, pushed };
      }),
    requestAgentUpgradeMany: adminProcedure
      .input(z.object({ hostIds: z.array(z.number()).min(1).max(500), targetVersion: z.string().max(64).nullable().optional() }))
      .mutation(async ({ input }) => {
        const targetVersion = normalizeVersion(input.targetVersion || AGENT_VERSION);
        let requested = 0;
        let pushed = 0;
        let skippedLatest = 0;
        let skippedOffline = 0;
        let skippedOpenWrt = 0;
        let skippedWindows = 0;
        let scheduled = 0;
        const missing: number[] = [];
        const uniqueHostIds = Array.from(new Set(input.hostIds.map((id) => Number(id)).filter((id) => id > 0)));
        const onlineHosts: any[] = [];
        for (const hostId of uniqueHostIds) {
          const host = await db.getHostById(hostId);
          if (!host) {
            missing.push(hostId);
            continue;
          }
          if (isWindowsAgentHost(host.osInfo)) {
            skippedWindows += 1;
            continue;
          }
          if (!(host as any).isOnline) {
            skippedOffline += 1;
            continue;
          }
          if (isOpenWrtAgentHost((host as any).osInfo)) {
            skippedOpenWrt += 1;
            continue;
          }
          onlineHosts.push(host);
        }
        const upgradeHosts = onlineHosts.filter((host) => {
          const currentVersion = normalizeVersion((host as any).agentVersion);
          if (currentVersion && isAgentVersionAtLeast(currentVersion, targetVersion)) {
            skippedLatest += 1;
            return false;
          }
          return true;
        });
        if (upgradeHosts.length > 0) await assertAgentReleaseAssetsReady(targetVersion);
        const memberships=await db.upgradeEntryMemberships(upgradeHosts.map(host=>Number(host.id)));
        const last=new Map<number,db.UpgradeDependency>();
        for (const rollout of planAgentUpgradeWaves(upgradeHosts)) {
          const { host, wave, delayMs, requestedAt } = rollout;
          const currentVersion = normalizeVersion((host as any).agentVersion);
          appendPanelLog("info", `[AgentUpgrade] request host=${host.id} name=${host.name} current=${currentVersion || "-"} target=${targetVersion} batch=true wave=${wave + 1} delayMs=${delayMs}`);
          const groups=memberships.filter(row=>row.hostId===host.id).map(row=>row.groupId);
          const after=groups.flatMap(id=>last.get(id) ?? []);
          const taskId=await db.requestHostAgentUpgrade(host.id, targetVersion, null, requestedAt, after);
          if(!taskId) throw new Error("无法创建升级任务");
          for(const groupId of groups) last.set(groupId,{hostId:host.id,taskId,groupId});
          requested += 1;
          if(after.length){scheduled+=1;continue;}
          if (delayMs === 0) {
            if (await pushAgentUpgrade(host.id, targetVersion, await resolveAgentAdvertisedPanelUrl(host))) pushed += 1;
          } else {
            scheduled += 1;
            const timer = setTimeout(() => {
              void db.getHostById(Number(host.id)).then(async (currentHost: any) => {
                if (!currentHost?.agentUpgradeRequested || currentHost.agentUpgradeId!==taskId || currentHost.agentUpgradeAfter) return;
                if (normalizeVersion(currentHost.agentUpgradeTargetVersion) !== targetVersion) return;
                await pushAgentUpgrade(host.id, targetVersion, await resolveAgentAdvertisedPanelUrl(currentHost));
              }).catch((error) => {
                console.warn(`[AgentUpgrade] scheduled push failed host=${host.id}: ${error instanceof Error ? error.message : String(error)}`);
              });
            }, delayMs);
            timer.unref?.();
          }
        }
        return { success: true, requested, pushed, scheduled, missing, skippedLatest, skippedOffline, skippedOpenWrt, skippedWindows };
      }),
  });
