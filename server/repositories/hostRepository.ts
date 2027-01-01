import { isAgentUpgradeTargetSatisfied } from "../agentRouteUtils";
import { AGENT_VERSION } from "../../shared/versions";
import { randomUUID } from "node:crypto";
import { getTableColumns, and, asc, desc, eq, inArray, isNotNull, notInArray, or, sql, type SQLWrapper } from "drizzle-orm";
import {
  agentTokens,
  forwardGroups,
  forwardGroupMembers,
  forwardRuleTunnelExits,
  forwardRules,
  hostGroupMembers,
  hostGroups,
  hosts,
  hostTrafficCounters,
  InsertHost,
  subscriptionPlanHosts,
  trafficBillingConfigs,
  tunnelExitNodes,
  tunnelHops,
  tunnels,
  userHostPermissions,
  users,
} from "../../drizzle/schema";
import { executeRaw, getDb, insertAndGetId, nowDate, queryRaw, rawAffectedRows, refreshDatabasePoolSettings, withDatabaseTransaction } from "../dbRuntime";
import { boolValue, inList, quoteIdentifier, sqlCountAll } from "../dbCompat";
import { repairPortForwardRuleHostReferences, repairPortForwardRuleHostReferencesForHost } from "../portForwardRuleHosts";
import { deleteRowsInBatches } from "./historyRetention";
import { sqlBool } from "./repositoryUtils";
import { repairForwardGroupRuleIntegrity } from "../forwardGroupRuleIntegrity";
import { pageResult, pageWindowForTotal, type PageRequest } from "../../shared/pagination";
import { recordConfigAuditEvent, shouldAuditConfigPatch } from "../configAudit";
import { HOST_ONLINE_TTL_MS } from "../hostHeartbeatPolicy";
import { invalidateAgentAuthTokenCandidates, isBatchAgentAuthToken } from "./tokenRepository";
import { isWindowsAgentHost } from "../../shared/agentPlatform";
import { hostAvailabilityRecorder } from "./hostAvailabilityRepository";
import { getSetting, setSetting } from "./settingsRepository";
import {
  getConfirmedOfflineHostIds,
  isPresenceCapableHostConfirmedOffline,
  removePresenceCapableHost,
} from "../agentFastLiveness";
import {
  billingAddMonthsClamped,
  billingCalendarParts,
  billingDateTime,
  billingDaysInMonth,
  billingMonthStart,
} from "../../shared/billingTime";

// ==================== Host Queries ====================

export { HOST_ONLINE_TTL_MS };

/** Count only: do not load Token values, group members or probe history for tab badges. */
export async function getHostManagementCounts() {
  const q = quoteIdentifier;
  const rows = await queryRaw<Record<string, unknown>>(`SELECT
    (SELECT COUNT(*) FROM ${q("hosts")}) AS ${q("hosts")},
    (SELECT COUNT(*) FROM ${q("host_groups")}) AS ${q("groups")},
    (SELECT COUNT(*) FROM ${q("agent_tokens")} WHERE ${q("discoveryRegistrationId")} IS NULL OR ${q("hostId")} IS NOT NULL) AS ${q("tokens")},
    (SELECT COUNT(*) FROM ${q("host_probe_services")}) AS ${q("services")}`);
  const row = rows[0];
  return {
    hosts: Math.max(0, Number(row?.hosts) || 0),
    groups: Math.max(0, Number(row?.groups) || 0),
    tokens: Math.max(0, Number(row?.tokens) || 0),
    services: Math.max(0, Number(row?.services) || 0),
  };
}

export function isFreshHostHeartbeat(lastHeartbeat: unknown) {
  if (!lastHeartbeat) return false;
  const time = new Date(lastHeartbeat as any).getTime();
  return Number.isFinite(time) && Date.now() - time <= HOST_ONLINE_TTL_MS;
}

function withComputedOnline<T extends { id?: unknown; isOnline?: boolean; lastHeartbeat?: unknown }>(host: T): T {
  return {
    ...host,
    isOnline: !!host.isOnline
      && isFreshHostHeartbeat(host.lastHeartbeat)
      && !isPresenceCapableHostConfirmedOffline(host.id),
  };
}

export async function getHosts(userId?: number, allowedHostIds: number[] = []) {
  const db = await getDb();
  if (!db) return [];
  if (userId) {
    const ids = normalizeIds(allowedHostIds);
    const rows = await db.select().from(hosts).where(or(
      eq(hosts.userId, userId),
      ...(ids.length ? [inArray(hosts.id, ids)] : []),
    )).orderBy(asc(hosts.sortOrder), desc(hosts.createdAt), desc(hosts.id));
    return rows.map(withComputedOnline);
  }
  const rows = await db.select().from(hosts).orderBy(asc(hosts.sortOrder), desc(hosts.createdAt), desc(hosts.id));
  return rows.map(withComputedOnline);
}

export type HostListQuery = PageRequest & {
  ownerUserId?: number;
  allowedHostIds?: number[];
  sortUserId?: number;
  search?: string;
  groupId?: number | null;
  category?: "offline" | "ungrouped";
  orderByGroups?: boolean;
  preferredHostIds?: number[];
};

const USER_HOST_DISPLAY_ORDER_PREFIX = "ui.hostOrder.user.";

function userHostDisplayOrderKey(userId: number) {
  return `${USER_HOST_DISPLAY_ORDER_PREFIX}${Math.max(0, Math.floor(Number(userId) || 0))}.v1`;
}

export function parseUserHostDisplayOrder(value: unknown) {
  if (typeof value !== "string" || !value.trim()) return [] as number[];
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) return [] as number[];
    return normalizeIds(parsed);
  } catch {
    return [] as number[];
  }
}

async function getUserHostDisplayOrder(userId: number | undefined) {
  const normalizedUserId = Math.max(0, Math.floor(Number(userId) || 0));
  if (!normalizedUserId) return [] as number[];
  return parseUserHostDisplayOrder(await getSetting(userHostDisplayOrderKey(normalizedUserId)));
}

function compareHostDefaultOrder(a: any, b: any) {
  const sortA = Math.max(0, Math.floor(Number(a?.sortOrder) || 0));
  const sortB = Math.max(0, Math.floor(Number(b?.sortOrder) || 0));
  if (sortA !== sortB) return sortA - sortB;
  const createdAtA = new Date(a?.createdAt || 0).getTime();
  const createdAtB = new Date(b?.createdAt || 0).getTime();
  if (Number.isFinite(createdAtA) && Number.isFinite(createdAtB) && createdAtA !== createdAtB) return createdAtB - createdAtA;
  return Number(b?.id || 0) - Number(a?.id || 0);
}

export function orderHostsForUser<T extends { id?: unknown; sortOrder?: unknown; createdAt?: unknown }>(hostRows: T[], preferredHostIds: number[]) {
  const rank = new Map(normalizeIds(preferredHostIds).map((hostId, index) => [hostId, index]));
  return [...hostRows].sort((a, b) => {
    const rankA = rank.get(Number(a?.id));
    const rankB = rank.get(Number(b?.id));
    if (rankA !== undefined || rankB !== undefined) {
      if (rankA === undefined) return 1;
      if (rankB === undefined) return -1;
      if (rankA !== rankB) return rankA - rankB;
    }
    return compareHostDefaultOrder(a, b);
  });
}

function reorderHostWindow(currentIds: number[], orderedIds: number[], startIndex: number) {
  const requested = new Set(orderedIds);
  const remaining = currentIds.filter((hostId) => !requested.has(hostId));
  const insertionIndex = Math.min(remaining.length, Math.max(0, Math.floor(Number(startIndex) || 0)));
  return [
    ...remaining.slice(0, insertionIndex),
    ...orderedIds,
    ...remaining.slice(insertionIndex),
  ];
}

function preferredHostOrderExpression(preferredHostIds: number[]) {
  const ids = normalizeIds(preferredHostIds);
  if (ids.length === 0) return null;
  const cases = ids.map((hostId, index) => sql`WHEN ${hostId} THEN ${index}`);
  return sql<number>`CASE ${hosts.id} ${sql.join(cases, sql` `)} ELSE ${ids.length} END`;
}

function normalizeIds(values: unknown[] | undefined) {
  return Array.from(new Set((values || [])
    .map((value) => Math.floor(Number(value)))
    .filter((value) => Number.isInteger(value) && value > 0)));
}

function escapeLikeToken(value: string) {
  return value.replace(/!/g, "!!").replace(/%/g, "!%").replace(/_/g, "!_");
}

const ungroupedHostCondition = () => sql`NOT EXISTS (
  SELECT 1
  FROM ${hostGroupMembers}
  INNER JOIN ${hostGroups} ON ${hostGroups.id} = ${hostGroupMembers.groupId}
  WHERE ${hostGroupMembers.hostId} = ${hosts.id}
    AND ${hostGroups.isEnabled} = ${sqlBool(true)}
)`;

function hostOnlineExpression() {
  const cutoffSeconds = Math.ceil((Date.now() - HOST_ONLINE_TTL_MS) / 1000);
  const offlineIds = getConfirmedOfflineHostIds();
  const presenceCondition = offlineIds.length ? sql`AND ${notInArray(hosts.id, offlineIds)}` : sql.empty();
  return sql<number>`CASE
    WHEN ${hosts.isOnline} = ${sqlBool(true)}
      AND ${hosts.lastHeartbeat} >= ${cutoffSeconds}
      ${presenceCondition}
    THEN 1 ELSE 0 END`;
}

function hostListCondition(input: Omit<HostListQuery, keyof PageRequest>, onlineExpression?: SQLWrapper) {
  const conditions: any[] = [];
  if (Number(input.ownerUserId || 0) > 0) {
    const allowedIds = normalizeIds(input.allowedHostIds);
    conditions.push(allowedIds.length > 0
      ? or(eq(hosts.userId, Number(input.ownerUserId)), inArray(hosts.id, allowedIds))
      : eq(hosts.userId, Number(input.ownerUserId)));
  }
  if (Number(input.groupId || 0) > 0) {
    conditions.push(sql`EXISTS (
      SELECT 1
      FROM ${hostGroupMembers}
      INNER JOIN ${hostGroups} ON ${hostGroups.id} = ${hostGroupMembers.groupId}
      WHERE ${hostGroupMembers.hostId} = ${hosts.id}
        AND ${hostGroupMembers.groupId} = ${Number(input.groupId)}
        AND ${hostGroups.isEnabled} = ${sqlBool(true)}
    )`);
  }
  if (input.category === "offline") conditions.push(sql`${onlineExpression ?? hostOnlineExpression()} = 0`);
  if (input.category === "ungrouped") conditions.push(ungroupedHostCondition());
  const tokens = String(input.search || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  for (const token of tokens) {
    const pattern = `%${escapeLikeToken(token)}%`;
    const textConditions = [
      hosts.name,
      hosts.ip,
      hosts.ipv4,
      hosts.ipv6,
      hosts.entryIp,
      hosts.tunnelEntryIp,
      hosts.osInfo,
      hosts.cpuInfo,
      hosts.agentVersion,
      hosts.hostType,
    ].map((column) => sql`LOWER(COALESCE(${column}, '')) LIKE ${pattern} ESCAPE '!'`);
    const numericId = /^\d+$/.test(token) ? Number(token) : 0;
    conditions.push(or(
      ...textConditions,
      ...(numericId > 0 ? [eq(hosts.id, numericId)] : []),
    ));
  }
  return conditions.length > 0 ? and(...conditions) : undefined;
}

function hostListOrder(input: Omit<HostListQuery, keyof PageRequest>) {
  if (Number(input.groupId || 0) > 0) {
    return [
      sql`(
        SELECT ${hostGroupMembers.sortOrder}
        FROM ${hostGroupMembers}
        WHERE ${hostGroupMembers.groupId} = ${Number(input.groupId)}
          AND ${hostGroupMembers.hostId} = ${hosts.id}
        ORDER BY ${hostGroupMembers.sortOrder} ASC, ${hostGroupMembers.id} ASC
        LIMIT 1
      ) ASC`,
      asc(hosts.sortOrder),
      desc(hosts.createdAt),
      desc(hosts.id),
    ];
  }
  const preferredOrder = preferredHostOrderExpression(input.preferredHostIds || []);
  if (preferredOrder) {
    return [asc(preferredOrder), asc(hosts.sortOrder), desc(hosts.createdAt), desc(hosts.id)];
  }
  return [asc(hosts.sortOrder), desc(hosts.createdAt), desc(hosts.id)];
}

export async function getHostsPage(input: HostListQuery) {
  const db = await getDb();
  if (!db) return { ...pageResult([], 0, input), scopeTotalItems: 0, onlineItems: 0, versionCounts: [], categoryCounts: { offline: 0, ungrouped: 0 } };
  const preferredHostIds = await getUserHostDisplayOrder(input.sortUserId);
  const orderedInput = { ...input, preferredHostIds };
  const onlineExpression = hostOnlineExpression();
  const condition = hostListCondition(input, onlineExpression);
  const scopeCondition = hostListCondition({ ownerUserId: input.ownerUserId, allowedHostIds: input.allowedHostIds });
  const scopeQuery = db
    .select({
      totalItems: sql<number>`COUNT(*)`,
      onlineItems: sql<number>`COALESCE(SUM(${onlineExpression}), 0)`,
      ungroupedItems: sql<number>`COALESCE(SUM(CASE WHEN ${ungroupedHostCondition()} THEN 1 ELSE 0 END), 0)`,
    })
    .from(hosts);
  const [scopeTotals] = scopeCondition ? await scopeQuery.where(scopeCondition) : await scopeQuery;
  let totals = scopeTotals;
  if (input.search?.trim() || input.groupId || input.category) {
    [totals] = await db.select({
      totalItems: sql<number>`COUNT(*)`,
      onlineItems: sql<number>`COALESCE(SUM(${onlineExpression}), 0)`,
    }).from(hosts).where(condition);
  }
  const totalItems = Number(totals?.totalItems || 0);
  const onlineItems = Number(totals?.onlineItems || 0);
  const scopeTotalItems = Number(scopeTotals?.totalItems || 0);
  const window = pageWindowForTotal(input, totalItems);
  // Compute the first enabled membership once per host, including tie breakers.
  const pageQuery = () => {
    if (input.orderByGroups && !input.groupId && input.category !== "ungrouped") {
      const ranked = db.select({
        hostId: hostGroupMembers.hostId,
        groupSort: hostGroups.sortOrder,
        groupCreated: hostGroups.createdAt,
        groupId: hostGroupMembers.groupId,
        memberSort: sql`${hostGroupMembers.sortOrder}`.as("member_sort"),
        memberId: hostGroupMembers.id,
        choice: sql<number>`ROW_NUMBER() OVER (PARTITION BY ${hostGroupMembers.hostId}
          ORDER BY ${hostGroups.sortOrder} ASC, ${hostGroups.createdAt} DESC, ${hostGroups.id} DESC,
            ${hostGroupMembers.sortOrder} ASC, ${hostGroupMembers.id} ASC)`.as("host_choice"),
      }).from(hostGroupMembers).innerJoin(hostGroups, eq(hostGroups.id, hostGroupMembers.groupId))
        .where(eq(hostGroups.isEnabled, true)).as("ranked");
      return db.select(getTableColumns(hosts)).from(hosts)
        .leftJoin(ranked, and(eq(ranked.hostId, hosts.id), eq(ranked.choice, 1)))
        .where(condition)
        .orderBy(sql`CASE WHEN ${ranked.groupId} IS NULL THEN 1 ELSE 0 END`, asc(ranked.groupSort),
          desc(ranked.groupCreated), desc(ranked.groupId), asc(ranked.memberSort), asc(ranked.memberId),
          asc(hosts.sortOrder), desc(hosts.createdAt), desc(hosts.id))
        .limit(window.pageSize).offset(window.offset);
    }
    return db.select().from(hosts).where(condition).orderBy(...hostListOrder(orderedInput)).limit(window.pageSize).offset(window.offset);
  };
  const versionQuery = db
    .select({
      agentVersion: hosts.agentVersion,
      count: sql<number>`COUNT(*)`,
      onlineCount: sql<number>`COALESCE(SUM(${onlineExpression}), 0)`,
    })
    .from(hosts);
  const [pageRows, versionRows] = await Promise.all([pageQuery(), versionQuery.where(condition).groupBy(hosts.agentVersion)]);
  const versionCounts = versionRows.flatMap((row: any) => {
    const count = Math.max(0, Number(row.count || 0));
    const onlineCount = Math.min(count, Math.max(0, Number(row.onlineCount || 0)));
    const offlineCount = count - onlineCount;
    return [
      ...(onlineCount > 0 ? [{ agentVersion: row.agentVersion || null, online: true, count: onlineCount }] : []),
      ...(offlineCount > 0 ? [{ agentVersion: row.agentVersion || null, online: false, count: offlineCount }] : []),
    ];
  });
  return {
    ...pageResult(pageRows.map(withComputedOnline), totalItems, window),
    scopeTotalItems,
    categoryCounts: {
      offline: scopeTotalItems - Number(scopeTotals?.onlineItems || 0),
      ungrouped: Number(scopeTotals?.ungroupedItems || 0),
    },
    onlineItems,
    versionCounts,
  };
}

export async function getHostSummaryScope(input: Omit<HostListQuery, keyof PageRequest>) {
  const db = await getDb();
  if (!db) return { hostIds: [] as number[], onlineHostIds: [] as number[], totalHosts: 0, onlineHosts: 0 };
  const onlineExpression = hostOnlineExpression();
  const condition = hostListCondition(input, onlineExpression);
  const aggregate = db
    .select({
      totalHosts: sql<number>`COUNT(*)`,
      onlineHosts: sql<number>`COALESCE(SUM(${onlineExpression}), 0)`,
    })
    .from(hosts);
  const idsQuery = db.select({ id: hosts.id, isOnline: hosts.isOnline, lastHeartbeat: hosts.lastHeartbeat }).from(hosts);
  const [totals, idRows] = await Promise.all([
    condition ? aggregate.where(condition) : aggregate,
    condition ? idsQuery.where(condition) : idsQuery,
  ]);
  return {
    hostIds: idRows.map((row: any) => Number(row.id)).filter((id: number) => id > 0),
    onlineHostIds: idRows.filter((row: any) => withComputedOnline(row).isOnline).map((row: any) => Number(row.id)),
    totalHosts: Number(totals[0]?.totalHosts || 0),
    onlineHosts: Number(totals[0]?.onlineHosts || 0),
  };
}

export async function getHostStatusRows(input: Omit<HostListQuery, keyof PageRequest> & { hostIds: number[] }) {
  const db = await getDb();
  if (!db) return [];
  const requestedIds = normalizeIds(input.hostIds);
  if (requestedIds.length === 0) return [];
  const scopeCondition = hostListCondition(input);
  const idCondition = inArray(hosts.id, requestedIds);
  const condition = scopeCondition ? and(scopeCondition, idCondition) : idCondition;
  const rows = await db
    .select({
      id: hosts.id,
      isOnline: hosts.isOnline,
      lastHeartbeat: hosts.lastHeartbeat,
      agentVersion: hosts.agentVersion,
      agentUpgradeId: hosts.agentUpgradeId,
      agentUpgradeState: hosts.agentUpgradeState,
      agentUpgradeAfter: hosts.agentUpgradeAfter,
      agentUpgradeFinishedAt: hosts.agentUpgradeFinishedAt,
      agentRecoveryProgressAt: hosts.agentRecoveryProgressAt,
      agentPendingActions: hosts.agentPendingActions,
      agentReadyRules: hosts.agentReadyRules,
      agentExpectedRules: hosts.agentExpectedRules,
      agentRecoveryStartedAt: hosts.agentRecoveryStartedAt,
      agentRecoveryCompletedAt: hosts.agentRecoveryCompletedAt,
      agentUpgradeRequested: hosts.agentUpgradeRequested,
      agentUpgradeTargetVersion: hosts.agentUpgradeTargetVersion,
      agentUpgradeRequestedAt: hosts.agentUpgradeRequestedAt,
      updatedAt: hosts.updatedAt,
    })
    .from(hosts)
    .where(condition);
  return rows.map(withComputedOnline);
}

export async function getHostUpgradeCandidates(input: Omit<HostListQuery, keyof PageRequest>) {
  const db = await getDb();
  if (!db) return [];
  const condition = hostListCondition(input);
  const query = db
    .select({
      id: hosts.id,
      isOnline: hosts.isOnline,
      osInfo: hosts.osInfo,
      lastHeartbeat: hosts.lastHeartbeat,
      agentVersion: hosts.agentVersion,
      agentUpgradeId: hosts.agentUpgradeId,
      agentUpgradeState: hosts.agentUpgradeState,
      agentUpgradeAfter: hosts.agentUpgradeAfter,
      agentUpgradeFinishedAt: hosts.agentUpgradeFinishedAt,
      agentRecoveryProgressAt: hosts.agentRecoveryProgressAt,
      agentPendingActions: hosts.agentPendingActions,
      agentReadyRules: hosts.agentReadyRules,
      agentExpectedRules: hosts.agentExpectedRules,
      agentRecoveryStartedAt: hosts.agentRecoveryStartedAt,
      agentRecoveryCompletedAt: hosts.agentRecoveryCompletedAt,
      agentUpgradeRequested: hosts.agentUpgradeRequested,
      agentUpgradeTargetVersion: hosts.agentUpgradeTargetVersion,
      agentUpgradeRequestedAt: hosts.agentUpgradeRequestedAt,
    })
    .from(hosts);
  const rows = condition ? await query.where(condition) : await query;
  return rows.map(withComputedOnline);
}

function compactHostOption(host: any) {
  return {
    id: host?.id,
    userId: host?.userId,
    name: host?.name,
    ip: host?.ip,
    ipv4: host?.ipv4,
    ipv6: host?.ipv6,
    entryIp: host?.entryIp,
    tunnelEntryIp: host?.tunnelEntryIp,
    hostType: host?.hostType,
    isOnline: host?.isOnline,
    lastHeartbeat: host?.lastHeartbeat,
    agentVersion: host?.agentVersion,
    windowsAgent: isWindowsAgentHost(host?.osInfo),
    ddnsEnabled: host?.ddnsEnabled,
    ddnsDomain: host?.ddnsDomain,
    ddnsIpVersion: host?.ddnsIpVersion,
    ddnsRecordType: host?.ddnsRecordType,
    portRangeStart: host?.portRangeStart,
    portRangeEnd: host?.portRangeEnd,
    portAllowlist: host?.portAllowlist,
    blockHttp: host?.blockHttp,
    blockSocks: host?.blockSocks,
    blockTls: host?.blockTls,
    geoCountryCodeOverride: host?.geoCountryCodeOverride,
    geoCountryCode: host?.geoCountryCode,
    geoCountryName: host?.geoCountryName,
    geoRegion: host?.geoRegion,
    geoEmoji: host?.geoEmoji,
    geoLatitudeMicro: host?.geoLatitudeMicro,
    geoLongitudeMicro: host?.geoLongitudeMicro,
    geoUpdatedAt: host?.geoUpdatedAt,
  };
}

function normalizeRawHostDate(value: unknown) {
  if (value === null || value === undefined || value === "") return value ?? null;
  if (value instanceof Date) return value;
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) {
    return new Date(numeric < 100_000_000_000 ? numeric * 1000 : numeric);
  }
  const parsed = new Date(String(value));
  return Number.isFinite(parsed.getTime()) ? parsed : value;
}

function normalizeRawHostRow(row: Record<string, any>): Record<string, any> {
  return {
    ...row,
    lastHeartbeat: normalizeRawHostDate(row.lastHeartbeat),
    createdAt: normalizeRawHostDate(row.createdAt),
    updatedAt: normalizeRawHostDate(row.updatedAt),
    geoUpdatedAt: normalizeRawHostDate(row.geoUpdatedAt),
  };
}

export async function getHostOptions(ownerUserId?: number, allowedHostIds?: number[], sortUserId?: number): Promise<ReturnType<typeof compactHostOption>[]> {
  const db = await getDb();
  if (!db) return [];
  const condition = hostListCondition({ ownerUserId, allowedHostIds });

  const preferredHostIds = await getUserHostDisplayOrder(sortUserId);
  try {
    const query = db
      .select({
        id: hosts.id,
        userId: hosts.userId,
        name: hosts.name,
        ip: hosts.ip,
        ipv4: hosts.ipv4,
        ipv6: hosts.ipv6,
        entryIp: hosts.entryIp,
        tunnelEntryIp: hosts.tunnelEntryIp,
        hostType: hosts.hostType,
        isOnline: hosts.isOnline,
        lastHeartbeat: hosts.lastHeartbeat,
        agentVersion: hosts.agentVersion,
        osInfo: hosts.osInfo,
        ddnsEnabled: hosts.ddnsEnabled,
        ddnsDomain: hosts.ddnsDomain,
        ddnsIpVersion: hosts.ddnsIpVersion,
        ddnsRecordType: hosts.ddnsRecordType,
        portRangeStart: hosts.portRangeStart,
        portRangeEnd: hosts.portRangeEnd,
        portAllowlist: hosts.portAllowlist,
        blockHttp: hosts.blockHttp,
        blockSocks: hosts.blockSocks,
        blockTls: hosts.blockTls,
        geoCountryCodeOverride: hosts.geoCountryCodeOverride,
        geoCountryCode: hosts.geoCountryCode,
        geoCountryName: hosts.geoCountryName,
        geoRegion: hosts.geoRegion,
        geoEmoji: hosts.geoEmoji,
        geoLatitudeMicro: hosts.geoLatitudeMicro,
        geoLongitudeMicro: hosts.geoLongitudeMicro,
        geoUpdatedAt: hosts.geoUpdatedAt,
      })
      .from(hosts);
    const rows = condition
      ? await query.where(condition).orderBy(...hostListOrder({ ownerUserId, allowedHostIds, sortUserId, preferredHostIds }))
      : await query.orderBy(...hostListOrder({ ownerUserId, allowedHostIds, sortUserId, preferredHostIds }));
    return rows.map(withComputedOnline).map(compactHostOption);
  } catch (error) {
    // Only missing columns justify a wider query. Propagate timeouts and pool pressure.
    const driver = (error as Error)?.cause ?? error ?? {};
    const { code, errno, message } = driver as { code?: string; errno?: number; message?: string };
    if (code !== "42703" && code !== "ER_BAD_FIELD_ERROR" && errno !== 1054 && !/no such column:/i.test(message ?? "")) throw error;
    console.warn("[Hosts] Missing host columns, using the legacy projection");
    const ids = normalizeIds(allowedHostIds);
    const scoped = Number(ownerUserId || 0) > 0;
    const fallbackRows: Array<Record<string, any>> = await queryRaw<Record<string, any>>(
      `SELECT * FROM ${quoteIdentifier("hosts")}${scoped ? ` WHERE (${quoteIdentifier("userId")} = ?${ids.length ? ` OR ${quoteIdentifier("id")} IN (${ids.map(() => "?").join(",")})` : ""})` : ""}`,
      scoped ? [Number(ownerUserId), ...ids] : [],
    );
    const allowed = new Set((allowedHostIds || [])
      .map((id) => Number(id))
      .filter((id) => Number.isInteger(id) && id > 0));
    const visibleRows = fallbackRows
      .map((row) => normalizeRawHostRow(row))
      .filter((row) => Number(ownerUserId || 0) <= 0
        || Number(row.userId) === Number(ownerUserId)
        || allowed.has(Number(row.id)))
      .map(withComputedOnline);
    const orderedRows = orderHostsForUser(visibleRows, preferredHostIds);
    // Keep the compatibility path subject to the same compact response
    // contract as the primary projection; in particular, never expose the
    // persisted Agent token to an options consumer.
    return orderedRows.map(compactHostOption);
  }
}

export async function orderVisibleHostsForUser<T extends { id?: unknown; sortOrder?: unknown; createdAt?: unknown }>(hostRows: T[], userId: number) {
  return orderHostsForUser(hostRows, await getUserHostDisplayOrder(userId));
}

export async function getHostById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  const r = await db.select().from(hosts).where(eq(hosts.id, id)).limit(1);
  return r[0] ? withComputedOnline(r[0]) : undefined;
}

/** Scoped batch lookup with the same liveness rules as getHostById. */
export async function getHostsByIds(hostIds: number[]) {
  const db = await getDb();
  if (!db) return [];
  const ids = normalizeIds(hostIds);
  const rows: Array<typeof hosts.$inferSelect> = [];
  for (let index = 0; index < ids.length; index += 400) {
    rows.push(...await db.select().from(hosts).where(inArray(hosts.id, ids.slice(index, index + 400))));
  }
  return rows.map(withComputedOnline);
}

export async function createHost(host: InsertHost) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const id = await insertAndGetId("hosts", host as any);
  invalidateAgentAuthTokenCandidates();
  const created = await getHostById(id).catch(() => undefined);
  await recordConfigAuditEvent({ resourceType: "host", resourceId: id, hostId: id, action: "create", after: created });
  await refreshDatabasePoolSettings().catch(() => undefined);
  return id;
}

export async function updateHost(id: number, data: Partial<InsertHost>) {
  const db = await getDb();
  if (!db) return;
  const audit = shouldAuditConfigPatch(data as any);
  const before = audit ? await getHostById(id).catch(() => undefined) : undefined;
  await db.update(hosts).set({ ...data, updatedAt: nowDate() }).where(eq(hosts.id, id));
  if (["trafficLimit", "trafficMeasureMode", "trafficFailoverEnabled", "trafficFailoverThresholdPercent"].some((key) => Object.prototype.hasOwnProperty.call(data, key))) {
    const { reconcileHostTrafficPolicy } = await import("../hostTrafficPolicy");
    await reconcileHostTrafficPolicy(id);
  }
  if (Object.prototype.hasOwnProperty.call(data, "agentToken") || Object.prototype.hasOwnProperty.call(data, "name")) {
    invalidateAgentAuthTokenCandidates();
  }
  if (audit && before) {
    const after = await getHostById(id).catch(() => undefined);
    await recordConfigAuditEvent({ resourceType: "host", resourceId: id, hostId: id, action: "update", before, after });
  }
}

export async function reorderHosts(ids: number[], userId?: number, startIndex = 0) {
  const orderedIds = Array.from(ids)
    .map((id) => Math.floor(Number(id)))
    .filter((id) => Number.isInteger(id) && id > 0);
  if (orderedIds.length === 0 || new Set(orderedIds).size !== orderedIds.length) throw new Error("排序数据无效");
  const q = quoteIdentifier;
  const params: any[] = [];
  let userWhere = "";
  if (userId) {
    userWhere = ` WHERE ${q("userId")} = ?`;
    params.push(userId);
  }
  const rows = await queryRaw<{ id: number; sortOrder: number }>(
    `SELECT ${q("id")}, ${q("sortOrder")} FROM ${q("hosts")}${userWhere}
      ORDER BY ${q("sortOrder")} ASC, ${q("createdAt")} DESC, ${q("id")} DESC`,
    params,
  );
  const visibleIds = rows.map((row) => Number(row.id));
  const visibleSet = new Set(visibleIds);
  if (orderedIds.some((hostId) => !visibleSet.has(hostId))) throw new Error("排序中包含无权操作或不存在的主机");
  const nextIds = reorderHostWindow(visibleIds, orderedIds, startIndex);
  const previousOrder = new Map(rows.map((row) => [Number(row.id), Number(row.sortOrder)]));
  const now = Math.floor(Date.now() / 1000);
  await withDatabaseTransaction(async () => {
    for (const [index, id] of nextIds.entries()) {
      if (previousOrder.get(id) === index) continue;
      await executeRaw(`UPDATE ${q("hosts")} SET ${q("sortOrder")} = ?, ${q("updatedAt")} = ? WHERE ${q("id")} = ?`, [index, now, id]);
    }
  });
}

export async function reorderVisibleHostsForUser(ids: number[], userId: number, allowedHostIds: number[] = [], startIndex = 0) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const normalizedUserId = Math.max(0, Math.floor(Number(userId) || 0));
  const orderedIds = normalizeIds(ids);
  if (!normalizedUserId || orderedIds.length === 0 || orderedIds.length !== ids.length) throw new Error("排序数据无效");
  const allowedIds = normalizeIds(allowedHostIds);
  const condition = allowedIds.length > 0
    ? or(eq(hosts.userId, normalizedUserId), inArray(hosts.id, allowedIds))
    : eq(hosts.userId, normalizedUserId);
  const rows = await db.select({
    id: hosts.id,
    sortOrder: hosts.sortOrder,
    createdAt: hosts.createdAt,
  }).from(hosts).where(condition);
  const preferredHostIds = await getUserHostDisplayOrder(normalizedUserId);
  const currentIds = orderHostsForUser(rows, preferredHostIds).map((host) => Number(host.id));
  const visibleSet = new Set(currentIds);
  if (orderedIds.some((hostId) => !visibleSet.has(hostId))) throw new Error("排序中包含无权操作或不存在的主机");
  const nextIds = reorderHostWindow(currentIds, orderedIds, startIndex);
  await setSetting(userHostDisplayOrderKey(normalizedUserId), JSON.stringify(nextIds));
}

export async function deleteHost(id: number) {
  const db = await getDb();
  if (!db) return;
  const before = await getHostById(id).catch(() => undefined);
  await repairPortForwardRuleHostReferencesForHost(id);
  // Remove the potentially large histories with short commits before deleting
  // the parent. If a batch fails, the host remains available for a safe retry.
  for (const table of ["host_metrics", "host_probe_service_stats", "host_probe_service_blocks", "host_availability_intervals", "traffic_stats", "traffic_stat_buckets"]) {
    await deleteRowsInBatches(table, `${quoteIdentifier("hostId")} = ?`, [id]);
  }
  await withDatabaseTransaction(async () => {
    const transactionDb = await getDb();
    if (!transactionDb) throw new Error("Database not available");
    // A template's host is only metadata. An empty historical group can have no
    // replacement host yet; deleting that host must not delete the user's rule.
    await transactionDb.delete(forwardRules).where(and(eq(forwardRules.hostId, id), or(
      eq(forwardRules.isForwardGroupTemplate, false),
      eq(forwardRules.pendingDelete, true),
    )));
    await transactionDb.delete(forwardRuleTunnelExits).where(eq(forwardRuleTunnelExits.exitHostId, id));
    await transactionDb.delete(agentTokens).where(eq(agentTokens.hostId, id));
    await transactionDb.delete(userHostPermissions).where(eq(userHostPermissions.hostId, id));
    await transactionDb.delete(subscriptionPlanHosts).where(eq(subscriptionPlanHosts.hostId, id));
    await transactionDb.delete(hostGroupMembers).where(eq(hostGroupMembers.hostId, id));
    await executeRaw(`DELETE FROM ${quoteIdentifier("host_probe_health")} WHERE ${quoteIdentifier("hostId")} = ?`, [id]);
    await executeRaw(`DELETE FROM ${quoteIdentifier("resource_alert_service_state")} WHERE ${quoteIdentifier("hostId")} = ?`, [id]);
    await executeRaw(`DELETE FROM ${quoteIdentifier("operations_alert_state")} WHERE ${quoteIdentifier("hostId")} = ?`, [id]);
    await transactionDb.delete(hostTrafficCounters).where(eq(hostTrafficCounters.hostId, id));
    await transactionDb.delete(trafficBillingConfigs).where(and(
      eq(trafficBillingConfigs.resourceType, "host"),
      eq(trafficBillingConfigs.resourceId, id),
    ));
    await transactionDb.delete(hosts).where(eq(hosts.id, id));
    await executeRaw(`DELETE FROM ${quoteIdentifier("agent_installations")} WHERE ${quoteIdentifier("hostId")} = ?`, [id]);
    if (before) await recordConfigAuditEvent({ resourceType: "host", resourceId: id, hostId: id, action: "delete", before });
  });
  hostAvailabilityRecorder.forget(id);
  removePresenceCapableHost(id);
  invalidateAgentAuthTokenCandidates();
  await refreshDatabasePoolSettings().catch(() => undefined);
}

async function hostHasLiveReferences(hostId: number) {
  const db = await getDb();
  if (!db) return true;
  const [ruleBlockers, forwardGroupRows, tunnelRows, tunnelHopRows, tunnelExitRows, planRows, tokenRows] = await Promise.all([
    getHostRuleDeleteBlockers(hostId),
    db.select({ count: sqlCountAll() }).from(forwardGroupMembers).where(and(
      eq(forwardGroupMembers.memberType, "host"),
      eq(forwardGroupMembers.hostId, hostId),
    )),
    db.select({ count: sqlCountAll() }).from(tunnels).where(sql`${tunnels.entryHostId} = ${hostId} OR ${tunnels.exitHostId} = ${hostId}`),
    db.select({ count: sqlCountAll() }).from(tunnelHops).where(eq(tunnelHops.hostId, hostId)),
    db.select({ count: sqlCountAll() }).from(tunnelExitNodes).where(eq(tunnelExitNodes.hostId, hostId)),
    db.select({ count: sqlCountAll() }).from(subscriptionPlanHosts).where(eq(subscriptionPlanHosts.hostId, hostId)),
    db.select({ count: sqlCountAll() }).from(agentTokens).where(eq(agentTokens.hostId, hostId)),
  ]);
  return ruleBlockers.ruleCount > 0
    || ruleBlockers.managedRuleCount > 0
    || Number(forwardGroupRows[0]?.count) > 0
    || Number(tunnelRows[0]?.count) > 0
    || Number(tunnelHopRows[0]?.count) > 0
    || Number(tunnelExitRows[0]?.count) > 0
    || Number(planRows[0]?.count) > 0
    || Number(tokenRows[0]?.count) > 0;
}

export async function deleteHostIfUnreferenced(hostId: number) {
  const id = Number(hostId || 0);
  if (!Number.isInteger(id) || id <= 0) return false;
  if (await hostHasLiveReferences(id)) return false;
  await deleteHost(id);
  return true;
}

export async function purgeOrphanedAgentHosts() {
  const db = await getDb();
  if (!db) return 0;
  const rows = await db.select({ id: hosts.id }).from(hosts).where(sql`
    (${hosts.agentToken} IS NULL OR ${hosts.agentToken} = '')
    AND ${hosts.agentVersion} IS NOT NULL
  `);
  let removed = 0;
  for (const row of rows as any[]) {
    if (await deleteHostIfUnreferenced(Number(row.id || 0))) removed += 1;
  }
  return removed;
}

export async function recoveryRuleCounts(hostId:number){
  const db=await getDb();
  if (!db) return {};
  const rows=await db.select({running:forwardRules.isRunning,n:sqlCountAll()}).from(forwardRules).where(and(eq(forwardRules.hostId,hostId),eq(forwardRules.isForwardGroupTemplate,false),eq(forwardRules.isEnabled,true),eq(forwardRules.pendingDelete,false))).groupBy(forwardRules.isRunning);
  let agentExpectedRules=0,agentReadyRules=0;
  for(const row of rows){agentExpectedRules+=Number(row.n);if(row.running) agentReadyRules+=Number(row.n)}
  return {agentExpectedRules,agentReadyRules};
}

export async function updateHostHeartbeat(id: number, metrics?: Partial<InsertHost>) {
  const db = await getDb();
  if (!db) return;
  const now = nowDate();
  await db.update(hosts).set({ isOnline: true, lastHeartbeat: now, updatedAt: now, ...(metrics ?? {}) }).where(eq(hosts.id, id));
}

/**
 * Refresh only the liveness columns. Presence requests must not write a
 * metric row or carry any runtime reconciliation fields.
 */
export async function touchHostHeartbeat(id: number) {
  const db = await getDb();
  if (!db) return;
  const now = nowDate();
  await db.update(hosts).set({ isOnline: true, lastHeartbeat: now, updatedAt: now }).where(eq(hosts.id, id));
}

export async function getStaleOnlineHosts(timeoutMs = HOST_ONLINE_TTL_MS) {
  const db = await getDb();
  if (!db) return [];
  const cutoffSec = Math.floor((Date.now() - timeoutMs) / 1000);
  return db.select().from(hosts).where(sql`
    ${hosts.isOnline} = ${sqlBool(true)}
    AND ${hosts.lastHeartbeat} IS NOT NULL
    AND ${hosts.lastHeartbeat} < ${cutoffSec}
  `);
}

export async function markHostsOffline(hostIds: number[]) {
  const ids = Array.from(new Set(hostIds.map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0)));
  if (ids.length === 0) return 0;
  const nowSec = Math.floor(Date.now() / 1000);
  const idList = inList(ids);
  await executeRaw(
    `UPDATE ${quoteIdentifier("hosts")}
     SET ${quoteIdentifier("isOnline")} = ?,
         ${quoteIdentifier("updatedAt")} = ?
     WHERE ${quoteIdentifier("id")} IN ${idList.sql}`,
    [boolValue(false), nowSec, ...idList.params],
  );
  return ids.length;
}

/**
 * Atomically transition only hosts whose heartbeat is still stale. The
 * conditional update prevents a presence request racing the sweep from being
 * overwritten, and the returned IDs let callers notify exactly once.
 */
export async function markStaleHostsOffline(hostIds: number[], timeoutMs = HOST_ONLINE_TTL_MS) {
  const ids = Array.from(new Set(hostIds.map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0)));
  if (ids.length === 0) return [] as number[];
  const nowSec = Math.floor(Date.now() / 1000);
  const cutoffSec = Math.floor((Date.now() - timeoutMs) / 1000);
  const transitioned: number[] = [];
  for (const id of ids) {
    const result = await executeRaw(
      `UPDATE ${quoteIdentifier("hosts")}
       SET ${quoteIdentifier("isOnline")} = ?,
           ${quoteIdentifier("updatedAt")} = ?
       WHERE ${quoteIdentifier("id")} = ?
         AND ${quoteIdentifier("isOnline")} = ?
         AND ${quoteIdentifier("lastHeartbeat")} IS NOT NULL
         AND ${quoteIdentifier("lastHeartbeat")} < ?`,
      [boolValue(false), nowSec, id, boolValue(true), cutoffSec],
    );
    if (rawAffectedRows(result) > 0) transitioned.push(id);
  }
  return transitioned;
}

export async function markHostOffline(hostId: number) {
  return markHostsOffline([hostId]);
}

export type UpgradeDependency = { hostId: number; groupId: number; taskId: string };

export async function upgradeEntryMemberships(hostIds: number[]):Promise<Array<{hostId:number|null;groupId:number}>> {
  const db = await getDb();
  if (!db || !hostIds.length) return [];
  return db.select({hostId:forwardGroupMembers.hostId, groupId:forwardGroupMembers.groupId})
    .from(forwardGroupMembers).innerJoin(forwardGroups,eq(forwardGroups.id,forwardGroupMembers.groupId))
    .where(and(inArray(forwardGroupMembers.hostId,hostIds),eq(forwardGroups.groupMode,"entry"),
      eq(forwardGroups.isEnabled,true),eq(forwardGroupMembers.isEnabled,true)));
}

// Waiting tasks survive panel restarts. Only the waiting agent's heartbeat can
// release the gate. Delayed pushes must never bypass it.
export async function releaseWaitingUpgrade(host: any, now: number) {
  const db = await getDb();
  if (!db || !host.agentUpgradeId || !host.agentUpgradeAfter) return false;
  const dependencies: UpgradeDependency[] = JSON.parse(host.agentUpgradeAfter);
  for (const dep of dependencies) {
    const [row] = await db.select({prior:hosts, member:forwardGroupMembers,china:forwardGroups.chinaHealthCheckEnabled})
      .from(forwardGroupMembers).innerJoin(hosts,eq(hosts.id,forwardGroupMembers.hostId))
      .innerJoin(forwardGroups,eq(forwardGroups.id,forwardGroupMembers.groupId))
      .where(and(eq(hosts.id,dep.hostId),eq(forwardGroups.id,dep.groupId))).limit(1);
    if (!row) return false;
    const {prior,member,china}=row;
    const checked = (china ? member.chinaHealthCheckedAt : member.lastCheckedAt)?.getTime() || 0;
    const confirmed = prior.agentUpgradeFinishedAt?.getTime() || 0;
    // Retrying the same target replaces the task ID on this host. Require the
    // replacement to pass the same version, recovery and probe checks.
    const sameTarget = prior.agentUpgradeTargetVersion === host.agentUpgradeTargetVersion;
    if (!prior.agentUpgradeId || (prior.agentUpgradeId !== dep.taskId && !sameTarget)
      || prior.agentUpgradeState !== "confirmed" || !confirmed
      || !isAgentUpgradeTargetSatisfied(prior.agentVersion, host.agentUpgradeTargetVersion, AGENT_VERSION)
      || prior.agentReadyRules == null || prior.agentExpectedRules == null
      || !prior.isOnline || !prior.lastHeartbeat || now-prior.lastHeartbeat.getTime()>HOST_ONLINE_TTL_MS
      || !prior.agentRecoveryCompletedAt || prior.agentRecoveryCompletedAt.getTime()<confirmed
      || prior.agentReadyRules!==prior.agentExpectedRules || prior.agentPendingActions!==0
      || (china ? member.chinaHealthStatus : member.healthStatus)!=="healthy"
      || checked<confirmed || now-checked>300000) return false;
  }
  await db.update(hosts).set({agentUpgradeAfter:null,agentUpgradeState:"requested",agentUpgradeRequestedAt:new Date(now)})
    .where(and(eq(hosts.id,host.id),eq(hosts.agentUpgradeId,host.agentUpgradeId),eq(hosts.agentUpgradeState,"waiting")));
  const current=await getHostById(host.id);
  return current?.agentUpgradeId===host.agentUpgradeId && current?.agentUpgradeState==="requested";
}

export async function requestHostAgentUpgrade(
  hostId: number,
  targetVersion: string | null,
  releaseVersion?: string | null,
  requestedAt?: Date | null,
  after: UpgradeDependency[] = [],
) {
  const db = await getDb();
  if (!db) return;
  const taskId = randomUUID();
  await db.update(hosts).set({
    agentUpgradeId: taskId, agentUpgradeState: after.length ? "waiting" : "requested",
    agentUpgradeAfter: after.length ? JSON.stringify(after) : null, agentUpgradeFinishedAt: null,
    agentUpgradeRequested: true,
    agentUpgradeTargetVersion: targetVersion,
    agentUpgradeReleaseVersion: releaseVersion || null,
    agentUpgradeRequestedAt: requestedAt || nowDate(),
    updatedAt: nowDate(),
  }).where(eq(hosts.id, hostId));
  return taskId;
}

export async function clearHostAgentUpgradeRequest(hostId: number, result: "confirmed"|"cancelled"|"rollback"="cancelled", taskId?: string|null) {
  const db = await getDb();
  if (!db) return;
  await db.update(hosts).set({
    agentUpgradeRequested: false,
    agentUpgradeState: result, agentUpgradeAfter: null, agentUpgradeFinishedAt: nowDate(),
    ...(result==="cancelled" ? {agentUpgradeTargetVersion:null}:{}),
    agentUpgradeReleaseVersion: null,
    updatedAt: nowDate(),
  }).where(and(eq(hosts.id, hostId), taskId ? eq(hosts.agentUpgradeId,taskId) : undefined));
}

export async function clearStaleHostAgentUpgradeRequests(timeoutMs = 10 * 60 * 1000) {
  const db = await getDb();
  if (!db) return;
  const cutoffSec = Math.floor((Date.now() - timeoutMs) / 1000);
  const nowSec = Math.floor(Date.now() / 1000);
  await executeRaw(
    `UPDATE ${quoteIdentifier("hosts")}
     SET ${quoteIdentifier("agentUpgradeRequested")} = ?,
         ${quoteIdentifier("agentUpgradeState")} = 'timeout',
         ${quoteIdentifier("agentUpgradeFinishedAt")} = ?,
         ${quoteIdentifier("agentUpgradeReleaseVersion")} = NULL,
         ${quoteIdentifier("updatedAt")} = ?
     WHERE ${quoteIdentifier("agentUpgradeRequested")} = ?
       AND ${quoteIdentifier("agentUpgradeAfter")} IS NULL
       AND ${quoteIdentifier("agentUpgradeRequestedAt")} IS NOT NULL
       AND ${quoteIdentifier("agentUpgradeRequestedAt")} < ?`,
    [boolValue(false), nowSec, nowSec, boolValue(true), cutoffSec],
  );
}

function dateTimeMs(value: unknown) {
  if (!value) return null;
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) && time > 0 ? time : null;
  }
  const text = String(value).trim();
  const numericText = typeof value === "number" || /^\d+(\.\d+)?$/.test(text);
  const numberValue = Number(value);
  if (numericText) {
    return Number.isFinite(numberValue) && numberValue > 0
      ? (numberValue < 100_000_000_000 ? numberValue * 1000 : numberValue)
      : null;
  }
  const parsed = new Date(text).getTime();
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function hostResetDueToday(host: any, now: Date) {
  const calendar = billingCalendarParts(now);
  const resetDay = Math.min(31, Math.max(1, Math.floor(Number(host?.trafficResetDay || 1))));
  const dueDay = Math.min(resetDay, billingDaysInMonth(calendar.year, calendar.month));
  if (calendar.day < dueDay) return false;

  const nowMs = now.getTime();
  const purchasedAt = dateTimeMs(host?.purchasedAt);
  if (purchasedAt != null && nowMs < purchasedAt) return false;
  const stoppedAt = dateTimeMs(host?.stoppedAt);
  if (stoppedAt != null && nowMs >= stoppedAt) return false;

  const monthStartMs = billingMonthStart(now).getTime();
  const lastResetAt = dateTimeMs(host?.lastTrafficReset);
  return lastResetAt == null || lastResetAt < monthStartMs;
}

export async function getHostsForTrafficAutoReset(now = new Date()) {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.select().from(hosts).where(eq(hosts.trafficAutoReset, true));
  return rows.filter((host: any) => hostResetDueToday(host, now));
}

export async function claimHostTrafficAutoReset(hostId: number, now: Date) {
  const q = quoteIdentifier;
  const date = Math.floor(now.getTime() / 1000);
  const calendar = billingCalendarParts(now);
  const day = calendar.day >= billingDaysInMonth(calendar.year, calendar.month) ? 31 : calendar.day;
  const monthStart = Math.floor(billingMonthStart(now).getTime() / 1000);
  const result = await executeRaw(`UPDATE ${q("hosts")} SET ${q("lastTrafficReset")} = ?, ${q("updatedAt")} = ?
    WHERE ${q("id")} = ? AND ${q("trafficAutoReset")} = ? AND ${q("trafficResetDay")} <= ?
      AND (${q("purchasedAt")} IS NULL OR ${q("purchasedAt")} <= ?)
      AND (${q("stoppedAt")} IS NULL OR ${q("stoppedAt")} > ?)
      AND (${q("lastTrafficReset")} IS NULL OR ${q("lastTrafficReset")} < ?)`,
  [date, date, hostId, true, day, date, date, monthStart]);
  return rawAffectedRows(result) > 0;
}

const HOST_BILLING_CYCLE_MONTHS = new Set([1, 3, 6, 12, 24, 36]);

function hostBillingCycleMonths(value: unknown) {
  const months = Math.floor(Number(value));
  return HOST_BILLING_CYCLE_MONTHS.has(months) ? months : 1;
}

function hostBillingMonth(value: unknown) {
  return Math.min(12, Math.max(1, Math.floor(Number(value) || 1)));
}

function hostBillingDay(value: unknown) {
  return Math.min(31, Math.max(1, Math.floor(Number(value) || 1)));
}

function hostDate(value: unknown) {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
  const text = String(value ?? "").trim();
  const numeric = Number(value);
  const date = text && Number.isFinite(numeric) && /^\d+(?:\.\d+)?$/.test(text)
    ? new Date(numeric < 100_000_000_000 ? numeric * 1000 : numeric)
    : new Date(value as any);
  return Number.isFinite(date.getTime()) ? date : null;
}

/**
 * Calculate the next host expiry while keeping all calendar arithmetic in the
 * panel billing timezone. Monthly/quarterly/half-year cycles advance from the
 * current expiry and use billingDay; annual cycles additionally honour
 * the configured billingMonth. Short cycles retain the original month
 * because a month anchor is not meaningful for a monthly period.
 */
export function nextHostBillingExpiry(
  stoppedAt: Date,
  cycleMonthsValue: unknown,
  billingMonthValue: unknown,
  billingDayValue: unknown,
) {
  const cycleMonths = hostBillingCycleMonths(cycleMonthsValue);
  const billingMonth = hostBillingMonth(billingMonthValue);
  const billingDay = hostBillingDay(billingDayValue);
  const current = billingCalendarParts(stoppedAt);
  let next: Date;

  if (cycleMonths >= 12) {
    const years = Math.max(1, Math.floor(cycleMonths / 12));
    const year = current.year + years;
    const day = Math.min(billingDay, billingDaysInMonth(year, billingMonth));
    next = billingDateTime(year, billingMonth, day, current.hour, current.minute, current.second, stoppedAt.getMilliseconds());
  } else {
    const advanced = billingAddMonthsClamped(stoppedAt, cycleMonths);
    const target = billingCalendarParts(advanced);
    const day = Math.min(billingDay, billingDaysInMonth(target.year, target.month));
    next = billingDateTime(target.year, target.month, day, current.hour, current.minute, current.second, stoppedAt.getMilliseconds());
  }

  // A malformed/legacy anchor must never leave an already expired value in
  // place. Advance until it is strictly in the future (bounded for safety).
  let guard = 0;
  while (next.getTime() <= stoppedAt.getTime() && guard++ < 1200) {
    const previous = next;
    if (cycleMonths >= 12) {
      const nextYear = billingCalendarParts(previous).year + Math.max(1, Math.floor(cycleMonths / 12));
      const day = Math.min(billingDay, billingDaysInMonth(nextYear, billingMonth));
      next = billingDateTime(nextYear, billingMonth, day, current.hour, current.minute, current.second, stoppedAt.getMilliseconds());
    } else {
      const advanced = billingAddMonthsClamped(previous, cycleMonths);
      const target = billingCalendarParts(advanced);
      const day = Math.min(billingDay, billingDaysInMonth(target.year, target.month));
      next = billingDateTime(target.year, target.month, day, current.hour, current.minute, current.second, stoppedAt.getMilliseconds());
    }
  }
  return next;
}

/** Extend hosts whose configured expiry action is cycle-based.
 *
 * The conditional update makes the sweep idempotent across multiple panel
 * instances: if another worker advances the same host first, this update is a
 * no-op. Existing hosts default to `none` and are therefore untouched.
 */
export async function extendDueHostBillingPeriods(now = new Date()) {
  const db = await getDb();
  if (!db) return 0;
  const dueHosts = await db.select().from(hosts).where(and(
    eq(hosts.expiryHandling, "extend_cycle"),
    isNotNull(hosts.stoppedAt),
  ));
  let extended = 0;
  for (const host of dueHosts as any[]) {
    const stoppedAt = hostDate(host.stoppedAt);
    if (!stoppedAt || stoppedAt.getTime() > now.getTime()) continue;
    const next = nextHostBillingExpiry(
      stoppedAt,
      host.billingCycleMonths,
      host.billingMonth,
      host.billingDay,
    );
    // Catch up a host that was offline for several billing periods in one
    // sweep so reminders immediately use the next future expiry.
    let future = next;
    let guard = 0;
    while (future.getTime() <= now.getTime() && guard++ < 1200) {
      future = nextHostBillingExpiry(future, host.billingCycleMonths, host.billingMonth, host.billingDay);
    }
    const result = await db.update(hosts).set({
      stoppedAt: future,
      updatedAt: nowDate(),
    }).where(and(
      eq(hosts.id, Number(host.id)),
      eq(hosts.expiryHandling, "extend_cycle"),
      eq(hosts.stoppedAt, stoppedAt),
    ));
    if (rawAffectedRows(result) > 0) extended += 1;
  }
  return extended;
}

export async function getHostByAgentToken(token: string, installationId?: string) {
  const db = await getDb();
  if (!db) return undefined;
  if (!installationId && await isBatchAgentAuthToken(token)) return undefined;
  const condition = installationId
    ? and(eq(hosts.agentToken, token), eq(hosts.agentInstallationId, installationId))
    : eq(hosts.agentToken, token);
  const r = await db.select().from(hosts).where(condition).orderBy(desc(hosts.id)).limit(1);
  if (r[0] || !installationId) return r[0];
  const tokenRow = await db.select({ registrationMode: agentTokens.registrationMode })
    .from(agentTokens).where(eq(agentTokens.token, token)).limit(1);
  // Batch tokens identify each host by installationId. Never fall through to
  // another host sharing the token when that exact installation is absent.
  if (tokenRow[0]?.registrationMode === "batch") return undefined;
  // A stale installation must resolve to the current owner so callers can
  // return the explicit superseded response instead of a misleading 401.
  const current = await db.select().from(hosts).where(eq(hosts.agentToken, token)).orderBy(desc(hosts.id)).limit(1);
  return current[0];
}

export async function getHostByAgentInstallation(token: string, installationId: string) {
  const db = await getDb();
  if (!db || !installationId) return undefined;
  const rows = await db.select().from(hosts)
    .where(and(eq(hosts.agentToken, token), eq(hosts.agentInstallationId, installationId)))
    .orderBy(desc(hosts.id))
    .limit(1);
  return rows[0];
}

export async function getHostsByAgentToken(token: string) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(hosts).where(eq(hosts.agentToken, token)).orderBy(asc(hosts.id));
}

export async function getHostAgentIdentityByToken(token: string, installationId?: string) {
  const db = await getDb();
  if (!db) return undefined;
  const condition = installationId
    ? and(eq(hosts.agentToken, token), eq(hosts.agentInstallationId, installationId))
    : eq(hosts.agentToken, token);
  const rows = await db.select({ id: hosts.id, name: hosts.name })
    .from(hosts)
    .where(condition)
    .orderBy(desc(hosts.id))
    .limit(1);
  if (rows[0] || !installationId) return rows[0];
  const tokenRow = await db.select({ registrationMode: agentTokens.registrationMode })
    .from(agentTokens).where(eq(agentTokens.token, token)).limit(1);
  if (tokenRow[0]?.registrationMode === "batch") return undefined;
  const current = await db.select({ id: hosts.id, name: hosts.name })
    .from(hosts)
    .where(eq(hosts.agentToken, token))
    .orderBy(desc(hosts.id))
    .limit(1);
  return current[0];
}

export async function getHostAgentPresenceById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  const rows = await db.select({
    id: hosts.id,
    name: hosts.name,
    ip: hosts.ip,
    ipv4: hosts.ipv4,
    ipv6: hosts.ipv6,
    isOnline: hosts.isOnline,
    lastHeartbeat: hosts.lastHeartbeat,
  })
    .from(hosts)
    .where(eq(hosts.id, id))
    .limit(1);
  return rows[0];
}

export async function getHostRuleDeleteBlockers(hostId: number) {
  const db = await getDb();
  if (!db) return {
    ruleCount: 0,
    ruleOwners: [],
    managedRuleCount: 0,
    managedRuleOwners: [],
    pendingCleanupCount: 0,
  };
  await repairPortForwardRuleHostReferences();
  await repairForwardGroupRuleIntegrity(hostId);
  const managedRuleSql = sql`
    ${forwardRules.forwardGroupId} IS NOT NULL
    OR ${forwardRules.forwardGroupRuleId} IS NOT NULL
    OR ${forwardRules.forwardGroupMemberId} IS NOT NULL
    OR ${forwardRules.isForwardGroupTemplate} = ${sqlBool(true)}
    OR ${forwardRules.id} IN (SELECT ${forwardGroupMembers.ruleId} FROM ${forwardGroupMembers} WHERE ${forwardGroupMembers.ruleId} IS NOT NULL)
  `;
  const [ruleOwnerRows, managedOwnerRows, pendingRows] = await Promise.all([
    db.select({
      userId: forwardRules.userId,
      username: users.username,
      name: users.name,
      count: sqlCountAll(),
    })
      .from(forwardRules)
      .leftJoin(users, eq(users.id, forwardRules.userId))
      .where(sql`
        ${forwardRules.hostId} = ${hostId}
        AND ${forwardRules.pendingDelete} = ${sqlBool(false)}
        AND NOT (${managedRuleSql})
      `)
      .groupBy(forwardRules.userId, users.username, users.name),
    db.select({
      userId: forwardRules.userId,
      username: users.username,
      name: users.name,
      count: sqlCountAll(),
    })
      .from(forwardRules)
      .leftJoin(users, eq(users.id, forwardRules.userId))
      .where(sql`
        ${forwardRules.hostId} = ${hostId}
        AND ${forwardRules.pendingDelete} = ${sqlBool(false)}
        AND (${managedRuleSql})
      `)
      .groupBy(forwardRules.userId, users.username, users.name),
    db.select({ count: sqlCountAll() }).from(forwardRules).where(sql`
      ${forwardRules.hostId} = ${hostId}
      AND ${forwardRules.pendingDelete} = ${sqlBool(true)}
      AND ${forwardRules.isRunning} = ${sqlBool(true)}
      AND ${forwardRules.isForwardGroupTemplate} = ${sqlBool(false)}
    `),
  ]);
  const normalizeOwners = (rows: any[]) => rows
    .map((row: any) => ({
      userId: Number(row.userId) || 0,
      username: String(row.username || "").trim() || null,
      name: String(row.name || "").trim() || null,
      ruleCount: Number(row.count) || 0,
    }))
    .filter((owner) => owner.ruleCount > 0)
    .sort((a, b) => b.ruleCount - a.ruleCount || a.userId - b.userId);
  const ruleOwners = normalizeOwners(ruleOwnerRows as any[]);
  const managedRuleOwners = normalizeOwners(managedOwnerRows as any[]);
  return {
    ruleCount: ruleOwners.reduce((total, owner) => total + owner.ruleCount, 0),
    ruleOwners,
    managedRuleCount: managedRuleOwners.reduce((total, owner) => total + owner.ruleCount, 0),
    managedRuleOwners,
    pendingCleanupCount: Number(pendingRows[0]?.count) || 0,
  };
}

export async function releaseHostPendingRuleCleanup(hostId: number) {
  const db = await getDb();
  if (!db) return 0;
  const rows = await db.select({ count: sqlCountAll() }).from(forwardRules).where(sql`
    ${forwardRules.hostId} = ${hostId}
    AND ${forwardRules.pendingDelete} = ${sqlBool(true)}
    AND ${forwardRules.isRunning} = ${sqlBool(true)}
  `);
  const count = Number(rows[0]?.count) || 0;
  if (count <= 0) return 0;
  await db.update(forwardRules).set({
    isEnabled: false,
    isRunning: false,
    updatedAt: nowDate(),
  }).where(sql`
    ${forwardRules.hostId} = ${hostId}
    AND ${forwardRules.pendingDelete} = ${sqlBool(true)}
    AND ${forwardRules.isRunning} = ${sqlBool(true)}
  `);
  return count;
}

/** 获取主机下未删除的转发规则数量 */
export async function getHostRuleCount(hostId: number): Promise<number> {
  const blockers = await getHostRuleDeleteBlockers(hostId);
  return blockers.ruleCount + blockers.managedRuleCount + blockers.pendingCleanupCount;
}
