import { and, asc, desc, eq, or, isNull, notInArray, sql } from "drizzle-orm";
import {
  hostMetrics, InsertHostMetric,
  trafficStats, InsertTrafficStat,
  forwardRules,
  forwardGroups,
  forwardGroupMembers,
  hosts,
  tunnels,
  forwardTests, InsertForwardTest,
  tcpingStats, InsertTcpingStat,
  tunnelLatencyStats, InsertTunnelLatencyStat,
  forwardGroupLatencyStats, InsertForwardGroupLatencyStat,
} from "../../drizzle/schema";
import { afterDatabaseCommit, executeRaw, getDb, getDatabaseKind, nowDate, queryRaw, rawAffectedRows, withDatabaseTransaction } from "../dbRuntime";
import { boolLiteral, bucketExpression, limitOffset, quoteIdentifier } from "../dbCompat";
import { clampPositiveInt, epochSeconds, sqlBool } from "./repositoryUtils";
import { getSetting, setSetting } from "./settingsRepository";
import { appendPanelLog } from "../_core/panelLogger";
import { notifyTunnelLatencyRefresh } from "../tunnelLatencyRefresh";
import { normalizeAgentProbeCounts } from "../../shared/agentDtos";
import { reconcileHostTrafficPolicy } from "../hostTrafficPolicy";
import { getProbeCounterStatistics } from "./probeCounterRepository";
import { SELF_TEST_MAX_LIFETIME_SECONDS } from "../selfTestTiming";
import { LATENCY_HISTORY_HOURS } from "../../shared/latencyHistory";
import { deleteExpiredHistoryRows } from "./historyRetention";
import { mapLatencyChartBucket, queryLatencyChartBuckets, queryLatestHistoryRows } from "./latencyHistoryRepository";
import { scopedTrafficSource } from "./trafficQueryScope";
import { dashboardSummaries } from "../backgroundSummaryCache";
import { billingStartOfCalendarDay } from "../../shared/billingTime";
import { writeMysqlTrafficCounters } from "../mysqlTrafficCounters";
import { hostNetworkSpeed } from "../../shared/hostNetworkSpeed";
import { hostNetworkLive } from "../hostNetworkLive";

const TRAFFIC_BUCKET_MINUTES = 30;
const TRAFFIC_BUCKET_SECONDS = TRAFFIC_BUCKET_MINUTES * 60;
const TRAFFIC_BUCKET_RETENTION_HOURS = 72;
const LEGACY_TRAFFIC_REPORT_RETENTION_HOURS = 7 * 24;
const LATEST_METRIC_HOST_BATCH_SIZE = 100;
// v3 repairs bucket gaps left by older best-effort writes. Current traffic
// writes update raw rows, counters and buckets in one transaction.
const TRAFFIC_BUCKET_BACKFILL_MARKER = "v3";
const TRAFFIC_BUCKET_BACKFILL_SETTING = "trafficStatBucketsBackfilled";
const TRAFFIC_BILLING_RULE_USAGE_BACKFILL_SETTING = "traffic-billing-rule-usage-v1";
const USER_TRAFFIC_COUNTER_BACKFILL_SETTING = "user-traffic-counters-v2";
const USER_TRAFFIC_COUNTER_BACKFILL_MARKER = "v2";
let trafficBucketUpsertWarned = false;
let userTrafficCounterUpsertWarned = false;

function managedParentRuleJoin(childAlias: string, parentAlias = "parent") {
  const q = quoteIdentifier;
  return `LEFT JOIN ${q("forward_rules")} ${parentAlias}
          ON ${parentAlias}.${q("id")} = ${childAlias}.${q("forwardGroupRuleId")}
         AND ${parentAlias}.${q("forwardGroupId")} = ${childAlias}.${q("forwardGroupId")}
         AND ${parentAlias}.${q("isForwardGroupTemplate")} = ${boolLiteral(true)}`;
}

function rowDate(value: unknown) {
  if (value instanceof Date) return value;
  const n = Number(value || 0);
  return new Date(n * 1000);
}

function rowBool(value: unknown) {
  return value === true || value === 1 || value === "1" || String(value).toLowerCase() === "true";
}

function numeric(value: unknown) {
  return Number(value) || 0;
}

function trafficBucketFor(seconds: number, bucketSeconds: number) {
  return Math.floor(seconds / bucketSeconds) * bucketSeconds;
}

function bucketStartFor(seconds: number) {
  return trafficBucketFor(seconds, TRAFFIC_BUCKET_SECONDS);
}

function bucketExprSql(alias: string, bucketSec: number) {
  return bucketExpression(alias, "recordedAt", bucketSec);
}

function rawBoolSql(value: boolean) {
  return boolLiteral(value);
}

function warnTrafficBucketOnce(error: unknown, context?: { ruleId?: number; hostId?: number; userId?: number }) {
  if (trafficBucketUpsertWarned) return;
  trafficBucketUpsertWarned = true;
  const details = [
    context?.ruleId ? `rule=${context.ruleId}` : "",
    context?.hostId ? `host=${context.hostId}` : "",
    context?.userId ? `user=${context.userId}` : "",
  ].filter(Boolean).join(" ");
  console.warn(`[TrafficSummary] Bucket update failed${details ? ` ${details}` : ""}; report will retry:`, error instanceof Error ? error.message : String(error));
}

function warnUserTrafficCounterOnce(error: unknown, context?: { ruleId?: number; userId?: number }) {
  if (userTrafficCounterUpsertWarned) return;
  userTrafficCounterUpsertWarned = true;
  const details = [
    context?.ruleId ? `rule=${context.ruleId}` : "",
    context?.userId ? `user=${context.userId}` : "",
  ].filter(Boolean).join(" ");
  console.warn(`[TrafficCounter] User counter update failed${details ? ` ${details}` : ""}; report will retry:`, error instanceof Error ? error.message : String(error));
}

function retentionCutoffSeconds(retainHours: number) {
  const hours = Math.max(1, Math.floor(Number(retainHours) || 0));
  return Math.floor((Date.now() - hours * 60 * 60 * 1000) / 1000);
}

function withProbeCounts<T extends { isTimeout?: unknown; probeCount?: unknown; probeSuccesses?: unknown }>(stat: T) {
  // This is a write boundary.  An explicitly supplied zero-success sample
  // must remain a failure even when its legacy timeout flag is inconsistent;
  // the compatibility fallback belongs only on read paths for old rows.
  const probeCounts = normalizeAgentProbeCounts(stat, { legacyZeroAsSuccess: false });
  return {
    ...stat,
    ...probeCounts,
    // Counters are authoritative for the sample-level timeout flag. This
    // also makes partially successful rows written by older Agents readable
    // without hiding their latency behind `isTimeout=true`.
    isTimeout: probeCounts.probeSuccesses <= 0,
  };
}

function mappedProbeCounts(row: { isTimeout?: unknown; probeCount?: unknown; probeSuccesses?: unknown }) {
  return normalizeAgentProbeCounts({ ...row, isTimeout: rowBool(row.isTimeout) });
}

async function queryLatestHostMetricRows(
  hostIds: number[],
  columns: readonly string[],
) {
  const q = quoteIdentifier;

  // Seek the last two samples per host on every dialect. Window-ranking the
  // entire retained history makes a tiny live summary grow with history size.
  const sortedHostIds = [...hostIds].sort((a, b) => a - b);
  const rows: any[] = [];
  for (let offset = 0; offset < sortedHostIds.length; offset += LATEST_METRIC_HOST_BATCH_SIZE) {
    const batch = sortedHostIds.slice(offset, offset + LATEST_METRIC_HOST_BATCH_SIZE);
    const innerColumns = columns.map((column) => q(column)).join(", ");
    const outerColumns = columns.map((column) => `recent.${q(column)}`).join(", ");
    const perHostQueries = batch.map(() => (
      `SELECT ${outerColumns}
         FROM (
           SELECT ${innerColumns}
             FROM ${q("host_metrics")}
            WHERE ${q("hostId")} = ?
            ORDER BY ${q("recordedAt")} DESC, ${q("id")} DESC
            LIMIT 2
         ) recent`
    ));
    const batchRows = await queryRaw<any>(
      `SELECT combined.*
         FROM (${perHostQueries.join("\nUNION ALL\n")}) combined
        ORDER BY combined.${q("hostId")} ASC,
                 combined.${q("recordedAt")} DESC,
                 combined.${q("id")} DESC`,
      batch,
    );
    rows.push(...batchRows);
  }

  let previousHostId = 0;
  let rank = 0;
  return rows.map((row) => {
    const hostId = Number(row?.hostId || 0);
    if (hostId !== previousHostId) {
      previousHostId = hostId;
      rank = 0;
    }
    rank += 1;
    return { ...row, rn: rank };
  });
}

function canUseTrafficBuckets(since?: Date) {
  if (!since) return false;
  return epochSeconds(since) >= retentionCutoffSeconds(TRAFFIC_BUCKET_RETENTION_HOURS);
}

// ==================== Host Metrics Queries ====================

export async function insertHostMetric(metric: InsertHostMetric) {
  const db = await getDb();
  if (!db) return;
  await db.insert(hostMetrics).values(metric);
}

async function latestHostMetricIds() {
  const q = quoteIdentifier;
  const rows = await queryRaw<any>(
    `SELECT (
       SELECT latest.${q("id")} FROM ${q("host_metrics")} latest
       WHERE latest.${q("hostId")} = h.${q("id")}
       ORDER BY latest.${q("recordedAt")} DESC, latest.${q("id")} DESC
       LIMIT 1
     ) AS ${q("keepId")}
     FROM ${q("hosts")} h`,
  );
  return (rows as any[])
    .map((row) => Number(row?.keepId))
    .filter((id) => Number.isInteger(id) && id > 0);
}

export async function cleanOldHostMetrics(retainHours: number = 72) {
  const db = await getDb();
  if (!db) return;
  const cutoff = retentionCutoffSeconds(retainHours);
  const q = quoteIdentifier;
  // Keep one sample for each existing host even after its chart history expires.
  // Resolve those ids once per pass instead of evaluating correlated latest and
  // host-exists subqueries for every expired row. Together with the
  // (recordedAt, id) index, each bounded DELETE now walks an index prefix in
  // order and only touches the rows it removes.
  const keepIds = await latestHostMetricIds();
  await deleteExpiredHistoryRows("host_metrics", "recordedAt", cutoff, {
    whereSql: keepIds.length > 0 ? `${q("id")} NOT IN (${keepIds.map(() => "?").join(", ")})` : undefined,
    whereParams: keepIds,
  });
}

export async function getLatestHostMetrics(hostId: number, limit = 60) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(hostMetrics).where(eq(hostMetrics.hostId, hostId))
    .orderBy(desc(hostMetrics.recordedAt), desc(hostMetrics.id)).limit(limit);
}

export async function getLatestHostMetricRows(hostIds?: number[], { includeLive = true } = {}) {
  const db = await getDb();
  if (!db) return [];
  const ids = Array.from(new Set((hostIds || [])
    .map((id) => Number(id))
    .filter((id) => Number.isInteger(id) && id > 0)));
  if (ids.length === 0) return [];
  const rows = await queryLatestHostMetricRows(ids, [
    "id", "hostId", "cpuUsage", "load1", "load5", "load15", "memoryUsage", "memoryUsed", "swapUsage",
    "swapUsed", "swapTotal", "networkIn", "networkOut", "diskUsage",
    "diskUsed", "diskTotal", "uptime", "recordedAt",
  ]).catch(() => []);
  const mapped = (rows as any[])
    .map((row) => ({
      id: Number(row?.id || 0),
      hostId: Number(row?.hostId || 0),
      cpuUsage: row?.cpuUsage == null ? null : numeric(row.cpuUsage),
      load1: row?.load1 == null ? null : numeric(row.load1),
      load5: row?.load5 == null ? null : numeric(row.load5),
      load15: row?.load15 == null ? null : numeric(row.load15),
      memoryUsage: row?.memoryUsage == null ? null : numeric(row.memoryUsage),
      memoryUsed: row?.memoryUsed == null ? null : numeric(row.memoryUsed),
      swapUsage: row?.swapUsage == null ? null : numeric(row.swapUsage),
      swapUsed: row?.swapUsed == null ? null : numeric(row.swapUsed),
      swapTotal: row?.swapTotal == null ? null : numeric(row.swapTotal),
      networkIn: row?.networkIn == null ? null : numeric(row.networkIn),
      networkOut: row?.networkOut == null ? null : numeric(row.networkOut),
      diskUsage: row?.diskUsage == null ? null : numeric(row.diskUsage),
      diskUsed: row?.diskUsed == null ? null : numeric(row.diskUsed),
      diskTotal: row?.diskTotal == null ? null : numeric(row.diskTotal),
      uptime: row?.uptime == null ? null : numeric(row.uptime),
      recordedAt: rowDate(row?.recordedAt),
      rn: Math.max(1, Math.floor(Number(row?.rn || 0))),
    }))
    .filter((row) => row.hostId > 0);
  const byHost = new Map<number, typeof mapped>();
  for (const row of mapped) {
    const bucket = byHost.get(row.hostId);
    if (bucket) bucket.push(row);
    else byHost.set(row.hostId, [row]);
  }
  return Array.from(byHost.values()).map((bucket) => {
    const sorted = bucket.sort((a, b) => a.rn - b.rn);
    const latest = sorted[0];
    const previous = sorted[1];
    if (!latest) return null;
    const speed = hostNetworkSpeed(latest, previous);
    const metric = {
      ...latest,
      networkSpeedIn: speed.in,
      networkSpeedOut: speed.out,
    };
    return includeLive ? hostNetworkLive.merge(metric) : metric;
  }).filter(row => row !== null);
}

type LatestHostMetricSnapshot = {
  id: number;
  hostId: number;
  networkIn: number | null;
  networkOut: number | null;
  uptime?: number | null;
  recordedAt: Date;
  rn: number;
};

function mapLatestHostMetricSnapshot(row: any): LatestHostMetricSnapshot {
  return {
    id: Number(row?.id || 0),
    hostId: Number(row?.hostId || 0),
    networkIn: row?.networkIn == null ? null : numeric(row.networkIn),
    networkOut: row?.networkOut == null ? null : numeric(row.networkOut),
    uptime: row?.uptime == null ? null : numeric(row.uptime),
    recordedAt: rowDate(row?.recordedAt),
    rn: Math.max(1, Math.floor(Number(row?.rn || 0))),
  };
}

export async function getLatestHostMetricSnapshots(hostIds?: number[], { includeLive = true } = {}) {
  const db = await getDb();
  if (!db) return [] as LatestHostMetricSnapshot[];
  const ids = Array.from(new Set((hostIds || [])
    .map((id) => Number(id))
    .filter((id) => Number.isInteger(id) && id > 0)));
  if (ids.length === 0) return [];
  const rows = await queryLatestHostMetricRows(
    ids,
    ["id", "hostId", "networkIn", "networkOut", "uptime", "recordedAt"],
  ).catch(() => []);
  const mapped = (rows as any[]).map(mapLatestHostMetricSnapshot).filter((row) => row.hostId > 0);
  const snapshots = includeLive ? withLiveHostMetricSnapshots(ids, mapped) : mapped;
  return snapshots.sort((a, b) => a.hostId - b.hostId || a.rn - b.rn);
}

export function withLiveHostMetricSnapshots(hostIds: number[], rows: LatestHostMetricSnapshot[]) {
  const live = new Map<number, LatestHostMetricSnapshot[]>();
  for (const hostId of hostIds) {
    const samples = hostNetworkLive.snapshots(hostId);
    if (samples) live.set(hostId, samples);
  }
  for (const row of rows) {
    const samples = live.get(row.hostId);
    if (samples && row.recordedAt > samples[0].recordedAt) live.delete(row.hostId);
  }
  return [
    ...rows.filter(row => !live.has(row.hostId)),
    ...Array.from(live.values()).flat(),
  ];
}

export function summarizeHostInstantTraffic(rows: LatestHostMetricSnapshot[]) {
  const byHost = new Map<number, LatestHostMetricSnapshot[]>();
  for (const row of rows) {
    const bucket = byHost.get(row.hostId);
    if (bucket) {
      bucket.push(row);
    } else {
      byHost.set(row.hostId, [row]);
    }
  }

  let currentTrafficIn = 0;
  let currentTrafficOut = 0;
  let measuredHosts = 0;
  let measuredIn = 0;
  let measuredOut = 0;

  for (const bucket of byHost.values()) {
    if (bucket.length < 2) continue;
    const [latest, previous] = bucket.sort((a, b) => b.recordedAt.getTime() - a.recordedAt.getTime() || b.id - a.id);
    const speed = hostNetworkSpeed(latest, previous);
    currentTrafficIn += speed.in ?? 0;
    currentTrafficOut += speed.out ?? 0;
    if (speed.in !== null) measuredIn += 1;
    if (speed.out !== null) measuredOut += 1;
    if (speed.in !== null || speed.out !== null) measuredHosts += 1;
  }

  return {
    currentTrafficIn: measuredIn ? currentTrafficIn : null,
    currentTrafficOut: measuredOut ? currentTrafficOut : null,
    currentTrafficTotal: measuredHosts ? currentTrafficIn + currentTrafficOut : null,
    measuredHosts,
  };
}


type HostTrafficSample = {
  bytesIn?: number;
  bytesOut?: number;
  reportedAt?: Date;
};

export type HostTrafficMeasureMode = "outbound" | "both" | "max";

const hostTrafficBaselineCache = new Map<number, { bytesIn: number; bytesOut: number }>();

function nonNegativeCounter(value: unknown) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.floor(n), Number.MAX_SAFE_INTEGER);
}

export function allocateHostTrafficCorrection(
  current: { bytesIn?: unknown; bytesOut?: unknown },
  usedBytes: unknown,
  measureMode: HostTrafficMeasureMode,
) {
  const bytesIn = nonNegativeCounter(current?.bytesIn);
  const bytesOut = nonNegativeCounter(current?.bytesOut);
  const target = nonNegativeCounter(usedBytes);

  if (measureMode === "outbound") {
    return { bytesIn, bytesOut: target };
  }

  if (measureMode === "max") {
    const currentMax = Math.max(bytesIn, bytesOut);
    if (currentMax === 0) return { bytesIn: 0, bytesOut: target };
    if (bytesIn >= bytesOut) {
      return { bytesIn: target, bytesOut: Math.min(target, Math.floor(target * (bytesOut / bytesIn))) };
    }
    return { bytesIn: Math.min(target, Math.floor(target * (bytesIn / bytesOut))), bytesOut: target };
  }

  const currentTotal = bytesIn + bytesOut;
  if (currentTotal === 0) return { bytesIn: 0, bytesOut: target };
  const correctedIn = Math.min(target, Math.floor(target * (bytesIn / currentTotal)));
  return { bytesIn: correctedIn, bytesOut: target - correctedIn };
}

function nullableRowDate(value: unknown) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (value instanceof Date) return value;
  return new Date(n * 1000);
}

function zeroHostTraffic(hostId: number) {
  return {
    id: 0,
    hostId,
    bytesIn: 0,
    bytesOut: 0,
    lastSystemIn: null as number | null,
    lastSystemOut: null as number | null,
    lastDeltaIn: 0,
    lastDeltaOut: 0,
    lastReportedAt: null as Date | null,
    resetAt: null as Date | null,
    createdAt: null as Date | null,
    updatedAt: null as Date | null,
  };
}

function mapHostTrafficRow(row: any, fallbackHostId = 0) {
  const hostId = Number(row?.hostId || fallbackHostId || 0);
  return {
    id: Number(row?.id || 0),
    hostId,
    bytesIn: nonNegativeCounter(row?.bytesIn),
    bytesOut: nonNegativeCounter(row?.bytesOut),
    lastSystemIn: row?.lastSystemIn === null || row?.lastSystemIn === undefined ? null : nonNegativeCounter(row.lastSystemIn),
    lastSystemOut: row?.lastSystemOut === null || row?.lastSystemOut === undefined ? null : nonNegativeCounter(row.lastSystemOut),
    lastDeltaIn: nonNegativeCounter(row?.lastDeltaIn),
    lastDeltaOut: nonNegativeCounter(row?.lastDeltaOut),
    lastReportedAt: nullableRowDate(row?.lastReportedAt),
    resetAt: nullableRowDate(row?.resetAt),
    createdAt: nullableRowDate(row?.createdAt),
    updatedAt: nullableRowDate(row?.updatedAt),
  };
}

async function getHostTrafficRow(hostId: number) {
  const q = quoteIdentifier;
  const rows = await queryRaw<any>(
    `SELECT ${q("id")}, ${q("hostId")}, ${q("bytesIn")}, ${q("bytesOut")}, ${q("lastSystemIn")}, ${q("lastSystemOut")}, ${q("lastDeltaIn")}, ${q("lastDeltaOut")}, ${q("lastReportedAt")}, ${q("resetAt")}, ${q("createdAt")}, ${q("updatedAt")}
       FROM ${q("host_traffic_counters")}
      WHERE ${q("hostId")} = ?
      LIMIT 1`,
    [hostId],
  ).catch(() => []);
  return rows[0] || null;
}

export async function recordHostTrafficSample(hostId: number, sample: HostTrafficSample) {
  const db = await getDb();
  if (!db) return null;
  const id = Number(hostId);
  if (!Number.isFinite(id) || id <= 0) return null;

  const systemIn = nonNegativeCounter(sample.bytesIn);
  const systemOut = nonNegativeCounter(sample.bytesOut);
  const now = sample.reportedAt || nowDate();
  const nowSec = epochSeconds(now);
  const q = quoteIdentifier;
  const table = q("host_traffic_counters");
  const previous = hostTrafficBaselineCache.get(id);
  const counterReset = !!previous && (systemIn < previous.bytesIn || systemOut < previous.bytesOut);
  if (counterReset) {
    appendPanelLog(
      "warn",
      `[HostTraffic] counter baseline reset host=${id} prevIn=${previous?.bytesIn ?? "-"} nextIn=${systemIn} prevOut=${previous?.bytesOut ?? "-"} nextOut=${systemOut}`,
    );
  }
  hostTrafficBaselineCache.set(id, { bytesIn: systemIn, bytesOut: systemOut });

  const cols = ["hostId", "bytesIn", "bytesOut", "lastSystemIn", "lastSystemOut", "lastDeltaIn", "lastDeltaOut", "lastReportedAt", "createdAt", "updatedAt"];
  const values = [id, 0, 0, systemIn, systemOut, 0, 0, nowSec, nowSec, nowSec];
  const kind = getDatabaseKind();
  if (kind === "mysql") {
    const incomingIn = `VALUES(${q("lastSystemIn")})`;
    const incomingOut = `VALUES(${q("lastSystemOut")})`;
    const deltaIn = `CASE WHEN ${q("lastSystemIn")} IS NOT NULL AND ${incomingIn} >= ${q("lastSystemIn")} THEN ${incomingIn} - ${q("lastSystemIn")} ELSE 0 END`;
    const deltaOut = `CASE WHEN ${q("lastSystemOut")} IS NOT NULL AND ${incomingOut} >= ${q("lastSystemOut")} THEN ${incomingOut} - ${q("lastSystemOut")} ELSE 0 END`;
    await executeRaw(
      `INSERT INTO ${table} (${cols.map(q).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})
       ON DUPLICATE KEY UPDATE
         ${q("bytesIn")} = ${q("bytesIn")} + ${deltaIn},
         ${q("bytesOut")} = ${q("bytesOut")} + ${deltaOut},
         ${q("lastDeltaIn")} = ${deltaIn},
         ${q("lastDeltaOut")} = ${deltaOut},
         ${q("lastSystemIn")} = ${incomingIn},
         ${q("lastSystemOut")} = ${incomingOut},
         ${q("lastReportedAt")} = VALUES(${q("lastReportedAt")}),
         ${q("updatedAt")} = VALUES(${q("updatedAt")})`,
      values,
    );
    await reconcileHostTrafficPolicy(id);
    return null;
  }

  const excluded = kind === "postgresql" ? "EXCLUDED" : "excluded";
  const current = (column: string) => kind === "postgresql" ? `${q("host_traffic_counters")}.${q(column)}` : q(column);
  const incoming = (column: string) => `${excluded}.${q(column)}`;
  const delta = (column: "In" | "Out") => (
    `CASE WHEN ${current(`lastSystem${column}`)} IS NOT NULL AND ${incoming(`lastSystem${column}`)} >= ${current(`lastSystem${column}`)}`
      + ` THEN ${incoming(`lastSystem${column}`)} - ${current(`lastSystem${column}`)} ELSE 0 END`
  );
  await executeRaw(
    `INSERT INTO ${table} (${cols.map(q).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})
     ON CONFLICT (${q("hostId")}) DO UPDATE SET
       ${q("bytesIn")} = ${current("bytesIn")} + ${delta("In")},
       ${q("bytesOut")} = ${current("bytesOut")} + ${delta("Out")},
       ${q("lastDeltaIn")} = ${delta("In")},
       ${q("lastDeltaOut")} = ${delta("Out")},
       ${q("lastSystemIn")} = ${incoming("lastSystemIn")},
       ${q("lastSystemOut")} = ${incoming("lastSystemOut")},
       ${q("lastReportedAt")} = ${incoming("lastReportedAt")},
       ${q("updatedAt")} = ${incoming("updatedAt")}`,
    values,
  );
  await reconcileHostTrafficPolicy(id);
  return null;
}

export async function getHostTraffic(hostId: number) {
  const db = await getDb();
  if (!db) return zeroHostTraffic(Number(hostId) || 0);
  const id = Number(hostId);
  if (!Number.isFinite(id) || id <= 0) return zeroHostTraffic(0);
  const row = await getHostTrafficRow(id);
  return row ? mapHostTrafficRow(row, id) : zeroHostTraffic(id);
}

export async function getHostTrafficSummary(hostIds?: number[]) {
  const db = await getDb();
  if (!db) return [];
  const hasHostFilter = Array.isArray(hostIds);
  const ids = Array.from(new Set((hostIds || [])
    .map((id) => Number(id))
    .filter((id) => Number.isInteger(id) && id > 0)));
  if (hasHostFilter && ids.length === 0) return [];
  const q = quoteIdentifier;
  const where = hasHostFilter ? `WHERE ${q("hostId")} IN (${ids.map(() => "?").join(",")})` : "";
  const rows = await queryRaw<any>(
    `SELECT ${q("id")}, ${q("hostId")}, ${q("bytesIn")}, ${q("bytesOut")}, ${q("lastSystemIn")}, ${q("lastSystemOut")}, ${q("lastDeltaIn")}, ${q("lastDeltaOut")}, ${q("lastReportedAt")}, ${q("resetAt")}, ${q("createdAt")}, ${q("updatedAt")}
       FROM ${q("host_traffic_counters")}
      ${where}
      ORDER BY ${q("hostId")} ASC`,
    ids,
  ).catch(() => []);
  const mapped = (rows as any[]).map((row) => mapHostTrafficRow(row));
  if (!hasHostFilter) return mapped;
  const byHost = new Map(mapped.map((row) => [row.hostId, row]));
  return ids.map((id) => byHost.get(id) || zeroHostTraffic(id));
}

export async function resetHostTraffic(hostId: number) {
  if (!await getDb()) return zeroHostTraffic(Number(hostId) || 0);
  return withDatabaseTransaction(() => resetHostTrafficImpl(hostId));
}

async function resetHostTrafficImpl(hostId: number) {
  const db = await getDb();
  if (!db) return zeroHostTraffic(Number(hostId) || 0);
  const id = Number(hostId);
  if (!Number.isFinite(id) || id <= 0) return zeroHostTraffic(0);
  const nowSec = epochSeconds(nowDate());
  const q = quoteIdentifier;
  const table = q("host_traffic_counters");
  const existing = await getHostTrafficRow(id);
  await executeRaw(`UPDATE ${q("hosts")} SET ${q("trafficShutdownTriggered")} = ${boolLiteral(false)} WHERE ${q("id")} = ?`, [id]);
  if (existing) {
    await executeRaw(
      `UPDATE ${table}
          SET ${q("bytesIn")} = 0,
              ${q("bytesOut")} = 0,
              ${q("lastDeltaIn")} = 0,
              ${q("lastDeltaOut")} = 0,
              ${q("resetAt")} = ?,
              ${q("updatedAt")} = ?
        WHERE ${q("hostId")} = ?`,
      [nowSec, nowSec, id],
    );
    await reconcileHostTrafficPolicy(id);
    return getHostTraffic(id);
  }
  const cols = ["hostId", "bytesIn", "bytesOut", "lastDeltaIn", "lastDeltaOut", "resetAt", "createdAt", "updatedAt"];
  await executeRaw(
    `INSERT INTO ${table} (${cols.map(q).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
    [id, 0, 0, 0, 0, nowSec, nowSec, nowSec],
  ).catch(() => undefined);
  await reconcileHostTrafficPolicy(id);
  return getHostTraffic(id);
}

export async function correctHostTraffic(
  hostId: number,
  usedBytes: number,
  measureMode: HostTrafficMeasureMode,
) {
  const db = await getDb();
  if (!db) return zeroHostTraffic(Number(hostId) || 0);
  const id = Number(hostId);
  if (!Number.isFinite(id) || id <= 0) return zeroHostTraffic(0);

  const existing = await getHostTrafficRow(id);
  const corrected = allocateHostTrafficCorrection(existing || {}, usedBytes, measureMode);
  const nowSec = epochSeconds(nowDate());
  const q = quoteIdentifier;
  const table = q("host_traffic_counters");
  const columns = ["hostId", "bytesIn", "bytesOut", "lastDeltaIn", "lastDeltaOut", "createdAt", "updatedAt"];
  const values = [id, corrected.bytesIn, corrected.bytesOut, 0, 0, nowSec, nowSec];
  const kind = getDatabaseKind();

  if (kind === "mysql") {
    await executeRaw(
      `INSERT INTO ${table} (${columns.map(q).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})
       ON DUPLICATE KEY UPDATE
         ${q("bytesIn")} = VALUES(${q("bytesIn")}),
         ${q("bytesOut")} = VALUES(${q("bytesOut")}),
         ${q("lastDeltaIn")} = 0,
         ${q("lastDeltaOut")} = 0,
         ${q("updatedAt")} = VALUES(${q("updatedAt")})`,
      values,
    );
  } else {
    const excluded = kind === "postgresql" ? "EXCLUDED" : "excluded";
    await executeRaw(
      `INSERT INTO ${table} (${columns.map(q).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})
       ON CONFLICT (${q("hostId")}) DO UPDATE SET
         ${q("bytesIn")} = ${excluded}.${q("bytesIn")},
         ${q("bytesOut")} = ${excluded}.${q("bytesOut")},
         ${q("lastDeltaIn")} = 0,
         ${q("lastDeltaOut")} = 0,
         ${q("updatedAt")} = ${excluded}.${q("updatedAt")}`,
      values,
    );
  }

  await reconcileHostTrafficPolicy(id);
  return getHostTraffic(id);
}
// ==================== Traffic Stats Queries ====================

export type TrafficStatBatchItem = {
  stat: InsertTrafficStat;
  userId: number;
};

const TRAFFIC_WRITE_BATCH_ROWS = 64;

function rowBatches<T>(rows: T[]) {
  const batches: T[][] = [];
  for (let index = 0; index < rows.length; index += TRAFFIC_WRITE_BATCH_ROWS) {
    batches.push(rows.slice(index, index + TRAFFIC_WRITE_BATCH_ROWS));
  }
  return batches;
}

async function executeBulkRows(tableName: string, columns: string[], rows: any[][], suffix = "") {
  if (rows.length === 0) return;
  const q = quoteIdentifier;
  for (const batch of rowBatches(rows)) {
    const placeholders = batch
      .map(() => `(${columns.map(() => "?").join(", ")})`)
      .join(", ");
    await executeRaw(
      `INSERT INTO ${q(tableName)} (${columns.map(q).join(", ")}) VALUES ${placeholders}${suffix}`,
      batch.flat(),
    );
  }
}

type AggregatedTrafficRow = {
  ruleId: number;
  hostId: number;
  userId: number;
  bytesIn: number;
  bytesOut: number;
  connections: number;
  recordedAt: Date;
};

function aggregateTrafficBatch(items: TrafficStatBatchItem[]) {
  const rawRows: AggregatedTrafficRow[] = [];
  const countersByRuleHost = new Map<string, AggregatedTrafficRow>();
  const now = nowDate();
  for (const item of items) {
    const ruleId = Math.floor(Number(item.stat.ruleId || 0));
    const hostId = Math.floor(Number(item.stat.hostId || 0));
    if (ruleId <= 0 || hostId <= 0) continue;
    const row: AggregatedTrafficRow = {
      ruleId,
      hostId,
      userId: Math.max(0, Math.floor(Number(item.userId || 0))),
      bytesIn: nonNegativeCounter(item.stat.bytesIn),
      bytesOut: nonNegativeCounter(item.stat.bytesOut),
      connections: Math.max(0, Math.floor(numeric(item.stat.connections))),
      recordedAt: item.stat.recordedAt instanceof Date ? item.stat.recordedAt : now,
    };
    rawRows.push(row);
    if (row.userId <= 0 || (row.bytesIn <= 0 && row.bytesOut <= 0 && row.connections <= 0)) continue;
    const key = `${row.ruleId}:${row.hostId}`;
    const aggregate = countersByRuleHost.get(key);
    if (aggregate) {
      aggregate.userId = row.userId;
      aggregate.bytesIn += row.bytesIn;
      aggregate.bytesOut += row.bytesOut;
      aggregate.connections += row.connections;
      if (row.recordedAt > aggregate.recordedAt) aggregate.recordedAt = row.recordedAt;
    } else {
      countersByRuleHost.set(key, { ...row });
    }
  }
  return { rawRows, counterRows: Array.from(countersByRuleHost.values()) };
}

async function upsertUserTrafficCountersBatch(rows: AggregatedTrafficRow[]) {
  const byUser = new Map<number, { userId: number; bytesIn: number; bytesOut: number; connections: number }>();
  for (const row of rows) {
    const aggregate = byUser.get(row.userId) || { userId: row.userId, bytesIn: 0, bytesOut: 0, connections: 0 };
    aggregate.bytesIn += row.bytesIn;
    aggregate.bytesOut += row.bytesOut;
    aggregate.connections += row.connections;
    byUser.set(row.userId, aggregate);
  }
  const values = Array.from(byUser.values()).sort((left, right) => left.userId - right.userId);
  if (values.length === 0) return;
  const q = quoteIdentifier;
  const nowSec = epochSeconds(nowDate());
  const columns = ["userId", "bytesIn", "bytesOut", "connections", "createdAt", "updatedAt"];
  const kind = getDatabaseKind();
  if (kind === "mysql") {
    await writeMysqlTrafficCounters({ table: "user_traffic_counters", columns, keys: ["userId"],
      rows: values.map(row => [row.userId, row.bytesIn, row.bytesOut, row.connections, nowSec, nowSec]),
      add: ["bytesIn", "bytesOut", "connections"], replace: ["updatedAt"],
    }, { query: queryRaw, execute: executeRaw });
    return;
  }
  const suffix = ` ON CONFLICT (${q("userId")}) DO UPDATE SET
         ${q("bytesIn")} = ${kind === "postgresql" ? `${q("user_traffic_counters")}.${q("bytesIn")}` : q("bytesIn")} + ${kind === "postgresql" ? "EXCLUDED" : "excluded"}.${q("bytesIn")},
         ${q("bytesOut")} = ${kind === "postgresql" ? `${q("user_traffic_counters")}.${q("bytesOut")}` : q("bytesOut")} + ${kind === "postgresql" ? "EXCLUDED" : "excluded"}.${q("bytesOut")},
         ${q("connections")} = ${kind === "postgresql" ? `${q("user_traffic_counters")}.${q("connections")}` : q("connections")} + ${kind === "postgresql" ? "EXCLUDED" : "excluded"}.${q("connections")},
         ${q("updatedAt")} = ${kind === "postgresql" ? "EXCLUDED" : "excluded"}.${q("updatedAt")}`;
  await executeBulkRows("user_traffic_counters", columns, values.map((row) => [
    row.userId,
    row.bytesIn,
    row.bytesOut,
    row.connections,
    nowSec,
    nowSec,
  ]), suffix);
}

async function upsertForwardRuleTrafficCountersBatch(rows: AggregatedTrafficRow[]) {
  if (rows.length === 0) return;
  const q = quoteIdentifier;
  const nowSec = epochSeconds(nowDate());
  const columns = ["ruleId", "hostId", "userId", "bytesIn", "bytesOut", "connections", "createdAt", "updatedAt"];
  const kind = getDatabaseKind();
  if (kind === "mysql") {
    await writeMysqlTrafficCounters({ table: "forward_rule_traffic_counters", columns, keys: ["ruleId", "hostId"],
      rows: rows.map(row => [row.ruleId, row.hostId, row.userId, row.bytesIn, row.bytesOut, row.connections, nowSec, nowSec]),
      add: ["bytesIn", "bytesOut", "connections"], replace: ["userId", "updatedAt"],
    }, { query: queryRaw, execute: executeRaw });
    return;
  }
  const excluded = kind === "postgresql" ? "EXCLUDED" : "excluded";
  const current = (column: string) => kind === "postgresql" ? `${q("forward_rule_traffic_counters")}.${q(column)}` : q(column);
  const suffix = ` ON CONFLICT (${q("ruleId")}, ${q("hostId")}) DO UPDATE SET
         ${q("userId")} = ${excluded}.${q("userId")},
         ${q("bytesIn")} = ${current("bytesIn")} + ${excluded}.${q("bytesIn")},
         ${q("bytesOut")} = ${current("bytesOut")} + ${excluded}.${q("bytesOut")},
         ${q("connections")} = ${current("connections")} + ${excluded}.${q("connections")},
         ${q("updatedAt")} = ${excluded}.${q("updatedAt")}`;
  await executeBulkRows("forward_rule_traffic_counters", columns, rows.map((row) => [
    row.ruleId,
    row.hostId,
    row.userId,
    row.bytesIn,
    row.bytesOut,
    row.connections,
    nowSec,
    nowSec,
  ]), suffix);
}

async function upsertTrafficStatBucketsBatch(rows: AggregatedTrafficRow[]) {
  if (rows.length === 0) return;
  const byBucket = new Map<string, AggregatedTrafficRow & { bucketStart: number }>();
  for (const row of rows) {
    const bucketStart = bucketStartFor(epochSeconds(row.recordedAt));
    const key = `${bucketStart}:${row.ruleId}:${row.hostId}`;
    const aggregate = byBucket.get(key);
    if (aggregate) {
      aggregate.userId = row.userId;
      aggregate.bytesIn += row.bytesIn;
      aggregate.bytesOut += row.bytesOut;
      aggregate.connections += row.connections;
    } else {
      byBucket.set(key, { ...row, bucketStart });
    }
  }
  const q = quoteIdentifier;
  const nowSec = epochSeconds(nowDate());
  const columns = ["bucketStart", "bucketMinutes", "userId", "ruleId", "hostId", "bytesIn", "bytesOut", "connections", "updatedAt"];
  const kind = getDatabaseKind();
  if (kind === "mysql") {
    await writeMysqlTrafficCounters({ table: "traffic_stat_buckets", columns, keys: ["bucketStart", "bucketMinutes", "ruleId", "hostId"],
      rows: Array.from(byBucket.values()).map(row => [row.bucketStart, TRAFFIC_BUCKET_MINUTES, row.userId, row.ruleId, row.hostId, row.bytesIn, row.bytesOut, row.connections, nowSec]),
      add: ["bytesIn", "bytesOut", "connections"], replace: ["userId", "updatedAt"],
    }, { query: queryRaw, execute: executeRaw });
    return;
  }
  const excluded = kind === "postgresql" ? "EXCLUDED" : "excluded";
  const current = (column: string) => kind === "postgresql" ? `${q("traffic_stat_buckets")}.${q(column)}` : q(column);
  const suffix = ` ON CONFLICT (${q("bucketStart")}, ${q("bucketMinutes")}, ${q("ruleId")}, ${q("hostId")}) DO UPDATE SET
         ${q("userId")} = ${excluded}.${q("userId")},
         ${q("bytesIn")} = ${current("bytesIn")} + ${excluded}.${q("bytesIn")},
         ${q("bytesOut")} = ${current("bytesOut")} + ${excluded}.${q("bytesOut")},
         ${q("connections")} = ${current("connections")} + ${excluded}.${q("connections")},
         ${q("updatedAt")} = ${excluded}.${q("updatedAt")}`;
  await executeBulkRows("traffic_stat_buckets", columns, Array.from(byBucket.values()).map((row) => [
    row.bucketStart,
    TRAFFIC_BUCKET_MINUTES,
    row.userId,
    row.ruleId,
    row.hostId,
    row.bytesIn,
    row.bytesOut,
    row.connections,
    nowSec,
  ]), suffix);
}

export async function insertTrafficStatsBatch(items: TrafficStatBatchItem[]) {
  const db = await getDb();
  if (!db || items.length === 0) return { samples: 0, counters: 0, users: 0 };
  const { rawRows, counterRows } = aggregateTrafficBatch(items);
  if (rawRows.length === 0) return { samples: 0, counters: 0, users: 0 };
  await executeBulkRows("traffic_stats", ["ruleId", "hostId", "bytesIn", "bytesOut", "connections", "recordedAt"], rawRows.map((row) => [
    row.ruleId,
    row.hostId,
    row.bytesIn,
    row.bytesOut,
    row.connections,
    row.recordedAt,
  ]));
  try {
    await upsertUserTrafficCountersBatch(counterRows);
    await upsertForwardRuleTrafficCountersBatch(counterRows);
  } catch (error) {
    const first = counterRows[0];
    warnUserTrafficCounterOnce(error, { ruleId: first?.ruleId, userId: first?.userId });
    throw error;
  }
  try {
    await upsertTrafficStatBucketsBatch(counterRows);
  } catch (error) {
    const first = counterRows[0];
    warnTrafficBucketOnce(error, { ruleId: first?.ruleId, hostId: first?.hostId, userId: first?.userId });
    throw error;
  }
  return {
    samples: rawRows.length,
    counters: counterRows.length,
    users: new Set(counterRows.map((row) => row.userId)).size,
  };
}

/** Claim a traffic report once per producer so network retries cannot bill it twice. */
export async function claimAgentTrafficReport(hostId: number, reportId: string, producerId = "") {
  const id = Math.floor(Number(hostId) || 0);
  const key = String(reportId || "").trim().slice(0, 128);
  const producer = String(producerId || "").trim().slice(0, 128);
  if (id <= 0 || !key) return true;
  const q = quoteIdentifier;
  const nowSec = epochSeconds(nowDate());
  const kind = getDatabaseKind();
  if (!producer) {
    // Compatibility for the short-lived reportId-only protocol. Released
    // Agents before idempotent reporting do not send a reportId at all.
    const legacySql = kind === "mysql"
      ? `INSERT IGNORE INTO ${q("agent_traffic_reports")} (${q("hostId")}, ${q("reportId")}, ${q("receivedAt")}) VALUES (?, ?, ?)`
      : `INSERT INTO ${q("agent_traffic_reports")} (${q("hostId")}, ${q("reportId")}, ${q("receivedAt")}) VALUES (?, ?, ?)
         ON CONFLICT (${q("hostId")}, ${q("reportId")}) DO NOTHING`;
    const inserted = rawAffectedRows(await executeRaw(legacySql, [id, key, nowSec])) > 0;
    if (!inserted) {
      await executeRaw(
        `UPDATE ${q("agent_traffic_reports")} SET ${q("receivedAt")} = ? WHERE ${q("hostId")} = ? AND ${q("reportId")} = ?`,
        [nowSec, id, key],
      );
    }
    return inserted;
  }

  const insertSql = kind === "mysql"
    ? `INSERT IGNORE INTO ${q("agent_traffic_reports")} (${q("hostId")}, ${q("producerId")}, ${q("reportId")}, ${q("receivedAt")}) VALUES (?, ?, ?, ?)`
    : `INSERT INTO ${q("agent_traffic_reports")} (${q("hostId")}, ${q("producerId")}, ${q("reportId")}, ${q("receivedAt")}) VALUES (?, ?, ?, ?)
       ON CONFLICT DO NOTHING`;
  const inserted = await executeRaw(insertSql, [id, producer, key, nowSec]);
  if (rawAffectedRows(inserted) > 0) return true;

  // Producers send one frozen batch at a time. Replacing the producer head is
  // therefore a new batch; the same ID (including a concurrent retry) is a
  // duplicate. The conditional update keeps that decision atomic on every DB.
  const updated = await executeRaw(
    `UPDATE ${q("agent_traffic_reports")}
        SET ${q("reportId")} = ?, ${q("receivedAt")} = ?
      WHERE ${q("hostId")} = ? AND ${q("producerId")} = ? AND ${q("reportId")} <> ?`,
    [key, nowSec, id, producer, key],
  );
  if (rawAffectedRows(updated) > 0) return true;
  await executeRaw(
    `UPDATE ${q("agent_traffic_reports")} SET ${q("receivedAt")} = ? WHERE ${q("hostId")} = ? AND ${q("producerId")} = ? AND ${q("reportId")} = ?`,
    [nowSec, id, producer, key],
  );
  return false;
}

export async function insertTrafficStat(stat: InsertTrafficStat, options: { userId?: number } = {}) {
  const ruleId = Number(stat.ruleId);
  let userId = Number(options.userId || 0) || 0;
  if (userId <= 0) userId = await getRuleUserId(ruleId);
  await insertTrafficStatsBatch([{ stat, userId }]);
}

export async function cleanOldTrafficStats(retainHours: number = 72) {
  const db = await getDb();
  if (!db) return;
  const cutoff = retentionCutoffSeconds(retainHours);
  const reportCutoff = retentionCutoffSeconds(Math.max(retainHours, LEGACY_TRAFFIC_REPORT_RETENTION_HOURS));
  await deleteExpiredHistoryRows("agent_traffic_reports", "receivedAt", reportCutoff, {
    whereSql: `${quoteIdentifier("producerId")} IS NULL`,
  }).catch(() => undefined);
  const billingBackfilled = await getSetting(TRAFFIC_BILLING_RULE_USAGE_BACKFILL_SETTING).catch(() => null);
  if (!billingBackfilled) return;
  await deleteExpiredHistoryRows("traffic_stats", "recordedAt", cutoff);
}

async function tableRowCount(tableName: string) {
  const q = quoteIdentifier;
  const rows = await queryRaw<any>(
    `SELECT COUNT(*) AS ${q("count")} FROM ${q(tableName)}`,
  ).catch(() => []);
  return Number(rows[0]?.count || 0);
}

async function getCounterUserIdsForRuleIds(ruleIds: number[]) {
  const ids = Array.from(new Set(ruleIds
    .map((id) => Number(id))
    .filter((id) => Number.isInteger(id) && id > 0)));
  const result = new Set<number>();
  if (ids.length === 0) return [];
  const q = quoteIdentifier;
  for (let index = 0; index < ids.length; index += 500) {
    const batch = ids.slice(index, index + 500);
    const rows = await queryRaw<any>(
      `SELECT DISTINCT ${q("userId")} FROM ${q("forward_rule_traffic_counters")}
        WHERE ${q("ruleId")} IN (${batch.map(() => "?").join(",")})`,
      batch,
    ).catch(() => []);
    for (const row of rows as any[]) {
      const userId = Number(row.userId || 0);
      if (Number.isInteger(userId) && userId > 0) result.add(userId);
    }
  }
  return Array.from(result);
}

async function rebuildUserTrafficCountersFromRuleCounters(userIds?: number[]) {
  const ids = Array.from(new Set((userIds || [])
    .map((id) => Number(id))
    .filter((id) => Number.isInteger(id) && id > 0)));
  const q = quoteIdentifier;
  const nowSec = epochSeconds(nowDate());
  if (ids.length > 0) {
    await executeRaw(
      `DELETE FROM ${q("user_traffic_counters")}
        WHERE ${q("userId")} IN (${ids.map(() => "?").join(",")})`,
      ids,
    );
  } else {
    await executeRaw(`DELETE FROM ${q("user_traffic_counters")}`);
  }
  const where = ids.length > 0
    ? `WHERE ${q("userId")} IN (${ids.map(() => "?").join(",")})`
    : "";
  const result = await executeRaw(
    `INSERT INTO ${q("user_traffic_counters")}
       (${q("userId")}, ${q("bytesIn")}, ${q("bytesOut")}, ${q("connections")}, ${q("createdAt")}, ${q("updatedAt")})
     SELECT ${q("userId")} AS ${q("userId")},
            COALESCE(SUM(${q("bytesIn")}), 0) AS ${q("bytesIn")},
            COALESCE(SUM(${q("bytesOut")}), 0) AS ${q("bytesOut")},
            COALESCE(SUM(${q("connections")}), 0) AS ${q("connections")},
            ? AS ${q("createdAt")},
            ? AS ${q("updatedAt")}
       FROM ${q("forward_rule_traffic_counters")}
      ${where}
      GROUP BY ${q("userId")}`,
    [nowSec, nowSec, ...ids],
  );
  return rawAffectedRows(result);
}

async function repairTrafficCounterOwnership() {
  const db = await getDb();
  if (!db) return { counterRows: 0, bucketRows: 0 };
  const ruleRows = await db.select({
    id: forwardRules.id,
    userId: forwardRules.userId,
    groupId: forwardRules.forwardGroupId,
    parentRuleId: forwardRules.forwardGroupRuleId,
    isTemplate: forwardRules.isForwardGroupTemplate,
  }).from(forwardRules);
  const ruleById = new Map<number, { userId: number; groupId: number; isTemplate: boolean }>();
  for (const row of ruleRows as any[]) {
    const id = Number(row.id || 0);
    const userId = Number(row.userId || 0);
    if (id > 0 && userId > 0) {
      ruleById.set(id, {
        userId,
        groupId: Number(row.groupId || 0),
        isTemplate: row.isTemplate === true || row.isTemplate === 1 || row.isTemplate === "1",
      });
    }
  }

  const ruleIdsByOwner = new Map<number, number[]>();
  for (const row of ruleRows as any[]) {
    const ruleId = Number(row.id || 0);
    const parentRuleId = Number(row.parentRuleId || 0);
    const groupId = Number(row.groupId || 0);
    const parent = ruleById.get(parentRuleId);
    const ownerId = parent?.isTemplate && parent.groupId > 0 && parent.groupId === groupId
      ? parent.userId
      : Number(row.userId || 0);
    if (ruleId <= 0 || ownerId <= 0) continue;
    const ids = ruleIdsByOwner.get(ownerId) || [];
    ids.push(ruleId);
    ruleIdsByOwner.set(ownerId, ids);
  }

  const q = quoteIdentifier;
  let counterRows = 0;
  let bucketRows = 0;
  for (const [ownerId, ruleIds] of ruleIdsByOwner) {
    for (let index = 0; index < ruleIds.length; index += 500) {
      const batch = ruleIds.slice(index, index + 500);
      const placeholders = batch.map(() => "?").join(",");
      const params = [ownerId, ...batch, ownerId];
      counterRows += rawAffectedRows(await executeRaw(
        `UPDATE ${q("forward_rule_traffic_counters")}
            SET ${q("userId")} = ?
          WHERE ${q("ruleId")} IN (${placeholders}) AND ${q("userId")} <> ?`,
        params,
      ));
      bucketRows += rawAffectedRows(await executeRaw(
        `UPDATE ${q("traffic_stat_buckets")}
            SET ${q("userId")} = ?
          WHERE ${q("ruleId")} IN (${placeholders}) AND ${q("userId")} <> ?`,
        params,
      ));
    }
  }
  return { counterRows, bucketRows };
}

export async function getTrafficStats(ruleId: number, limit = 60) {
  const db = await getDb();
  if (!db) return [];
  const rule = await getRuleWithCreatedAt(ruleId);
  const { queryRuleIds, parentByChildRuleId } = await expandTrafficQueryRuleIds([ruleId]);
  const effectiveRuleIds = queryRuleIds.length > 0 ? queryRuleIds : [ruleId];
  const q = quoteIdentifier;
  const conditions = [`${q("ruleId")} IN (${effectiveRuleIds.map(() => "?").join(",")})`];
  const params: any[] = [...effectiveRuleIds];
  if (rule?.createdAt) {
    conditions.push(`${q("recordedAt")} >= ?`);
    params.push(epochSeconds(rule.createdAt));
  }
  const limitSql = limitOffset(clampPositiveInt(limit, 60, 500));
  const rows = await queryRaw<any>(
    `SELECT ${q("id")}, ${q("ruleId")}, ${q("hostId")}, ${q("bytesIn")}, ${q("bytesOut")}, ${q("connections")}, ${q("recordedAt")}
       FROM ${q("traffic_stats")}
      WHERE ${conditions.join(" AND ")}
      ORDER BY ${q("recordedAt")} DESC
      ${limitSql.sql}`,
    [...params, ...limitSql.params],
  );
  return rows.map((row) => ({
    ...row,
    ruleId: parentByChildRuleId.get(Number(row.ruleId)) || Number(row.ruleId),
    recordedAt: rowDate(row.recordedAt),
  }));
}

export async function resetRuleTrafficStats(ruleIds: number[]) {
  const db = await getDb();
  if (!db) return { requestedRuleIds: [], clearedRuleIds: [], deletedStats: 0, deletedBuckets: 0, deletedCounters: 0, deletedTcping: 0, deletedForwardTests: 0, deletedGroupLatency: 0 };
  const requestedRuleIds = Array.from(new Set(ruleIds
    .map((id) => Number(id))
    .filter((id) => Number.isInteger(id) && id > 0)));
  if (requestedRuleIds.length === 0) {
    return { requestedRuleIds: [], clearedRuleIds: [], deletedStats: 0, deletedBuckets: 0, deletedCounters: 0, deletedTcping: 0, deletedForwardTests: 0, deletedGroupLatency: 0 };
  }
  const { queryRuleIds } = await expandTrafficQueryRuleIds(requestedRuleIds);
  const clearedRuleIds = queryRuleIds.length > 0 ? queryRuleIds : requestedRuleIds;
  const q = quoteIdentifier;
  const affectedCounterUserIds = await getCounterUserIdsForRuleIds(clearedRuleIds);
  let deletedStats = 0;
  let deletedBuckets = 0;
  let deletedCounters = 0;
  let deletedTcping = 0;
  let deletedForwardTests = 0;
  let deletedGroupLatency = 0;
  for (let index = 0; index < clearedRuleIds.length; index += 500) {
    const batch = clearedRuleIds.slice(index, index + 500);
    const placeholders = batch.map(() => "?").join(",");
    const statsResult = await executeRaw(
      `DELETE FROM ${q("traffic_stats")} WHERE ${q("ruleId")} IN (${placeholders})`,
      batch,
    );
    const bucketsResult = await executeRaw(
      `DELETE FROM ${q("traffic_stat_buckets")} WHERE ${q("ruleId")} IN (${placeholders})`,
      batch,
    );
    const countersResult = await executeRaw(
      `DELETE FROM ${q("forward_rule_traffic_counters")} WHERE ${q("ruleId")} IN (${placeholders})`,
      batch,
    );
    // Resource display offsets must not hide new traffic after a rule reset.
    await executeRaw(`DELETE FROM ${q("resource_traffic_baselines")} WHERE ${q("ruleId")} IN (${placeholders})`, batch);
    const tcpingResult = await executeRaw(
      `DELETE FROM ${q("tcping_stats")} WHERE ${q("ruleId")} IN (${placeholders})`,
      batch,
    );
    const forwardTestsResult = await executeRaw(
      `DELETE FROM ${q("forward_tests")} WHERE ${q("ruleId")} IN (${placeholders})`,
      batch,
    );
    deletedStats += rawAffectedRows(statsResult);
    deletedBuckets += rawAffectedRows(bucketsResult);
    deletedCounters += rawAffectedRows(countersResult);
    deletedTcping += rawAffectedRows(tcpingResult);
    deletedForwardTests += rawAffectedRows(forwardTestsResult);
  }
  if (affectedCounterUserIds.length > 0) {
    await rebuildUserTrafficCountersFromRuleCounters(affectedCounterUserIds).catch((error) => {
      console.warn("[TrafficCounter] User counter rebuild after rule reset skipped:", error instanceof Error ? error.message : String(error));
    });
  }
  if (clearedRuleIds.length > 0) {
    const forwardGroupIds = Array.from(new Set((await queryRaw<any>(
      `SELECT DISTINCT ${q("forwardGroupId")} AS ${q("forwardGroupId")}
         FROM ${q("forward_rules")}
        WHERE ${q("id")} IN (${clearedRuleIds.map(() => "?").join(",")})
          AND ${q("forwardGroupId")} IS NOT NULL`,
      clearedRuleIds,
    )).map((row: any) => Number(row.forwardGroupId)).filter((id: number) => Number.isInteger(id) && id > 0)));
    for (let index = 0; index < forwardGroupIds.length; index += 500) {
      const batch = forwardGroupIds.slice(index, index + 500);
      if (batch.length === 0) continue;
      const placeholders = batch.map(() => "?").join(",");
      const groupLatencyResult = await executeRaw(
        `DELETE FROM ${q("forward_group_latency_stats")} WHERE ${q("groupId")} IN (${placeholders})`,
        batch,
      );
      deletedGroupLatency += rawAffectedRows(groupLatencyResult);
    }
  }
  await afterDatabaseCommit(() => dashboardSummaries.clear(affectedCounterUserIds));
  return {
    requestedRuleIds,
    clearedRuleIds,
    deletedStats,
    deletedBuckets,
    deletedCounters,
    deletedTcping,
    deletedForwardTests,
    deletedGroupLatency,
  };
}

async function getRuleIdsByUser(userId: number): Promise<number[]> {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.select({ id: forwardRules.id }).from(forwardRules).where(eq(forwardRules.userId, userId));
  return rows.map((r: { id: unknown }) => Number(r.id));
}

async function getRuleWithCreatedAt(ruleId: number): Promise<{ id: number; createdAt: Date } | null> {
  const db = await getDb();
  if (!db) return null;
  const rows = await db
    .select({ id: forwardRules.id, createdAt: forwardRules.createdAt })
    .from(forwardRules)
    .where(eq(forwardRules.id, ruleId))
    .limit(1);
  const row = rows[0] as any;
  return row ? { id: Number(row.id), createdAt: row.createdAt } : null;
}

async function getRuleUserId(ruleId: number) {
  const q = quoteIdentifier;
  const rows = await queryRaw<{ userId: number }>(
    `SELECT COALESCE(parent.${q("userId")}, fr.${q("userId")}) AS ${q("userId")}
       FROM ${q("forward_rules")} fr
       ${managedParentRuleJoin("fr")}
      WHERE fr.${q("id")} = ?`,
    [ruleId],
  );
  return Number((rows[0] as any)?.userId || 0);
}

let trafficBucketsReadyState: boolean | null = null;

async function trafficBucketsReady() {
  if (trafficBucketsReadyState !== null) return trafficBucketsReadyState;
  trafficBucketsReadyState = (await getSetting(TRAFFIC_BUCKET_BACKFILL_SETTING).catch(() => null)) === TRAFFIC_BUCKET_BACKFILL_MARKER;
  return trafficBucketsReadyState;
}

export async function cleanOldTrafficStatBuckets(retainHours: number = 72) {
  const db = await getDb();
  if (!db) return;
  const cutoff = retentionCutoffSeconds(retainHours);
  const safeCutoff = Math.max(0, cutoff - TRAFFIC_BUCKET_SECONDS);
  await deleteExpiredHistoryRows("traffic_stat_buckets", "bucketStart", safeCutoff, {
    whereSql: `${quoteIdentifier("bucketMinutes")} = ?`,
    whereParams: [TRAFFIC_BUCKET_MINUTES],
  });
}

export async function ensureTrafficStatBucketsBackfilled(options: {
  force?: boolean;
  preserveExisting?: boolean;
  logger?: Pick<typeof console, "info" | "warn">;
} = {}) {
  const db = await getDb();
  const logger = options.logger ?? console;
  if (!db) return { skipped: true, rows: 0 };
  if (options.preserveExisting) {
    const existingRows = await tableRowCount("traffic_stat_buckets");
    if (existingRows > 0) {
      await setSetting(TRAFFIC_BUCKET_BACKFILL_SETTING, TRAFFIC_BUCKET_BACKFILL_MARKER);
      await setSetting("trafficStatBucketsBackfilledAt", String(epochSeconds(nowDate())));
      trafficBucketsReadyState = true;
      logger.info?.(`[TrafficSummary] Imported buckets preserved rows=${existingRows}`);
      return { skipped: true, rows: existingRows };
    }
  }
  const marker = await getSetting(TRAFFIC_BUCKET_BACKFILL_SETTING).catch(() => null);
  if (!options.force && marker === TRAFFIC_BUCKET_BACKFILL_MARKER) {
    trafficBucketsReadyState = true;
    logger.info?.(`[TrafficSummary] Bucket backfill already completed marker=${TRAFFIC_BUCKET_BACKFILL_MARKER}; skipping`);
    return { skipped: true, rows: 0 };
  }
  const startedAt = Date.now();
  const q = quoteIdentifier;
  const bucketSql = bucketExprSql("ts", TRAFFIC_BUCKET_SECONDS);
  await executeRaw(`DELETE FROM ${q("traffic_stat_buckets")}`);
  const result = await executeRaw(
    `INSERT INTO ${q("traffic_stat_buckets")}
       (${q("bucketStart")}, ${q("bucketMinutes")}, ${q("userId")}, ${q("ruleId")}, ${q("hostId")}, ${q("bytesIn")}, ${q("bytesOut")}, ${q("connections")}, ${q("updatedAt")})
     SELECT ${bucketSql} AS ${q("bucketStart")},
            ? AS ${q("bucketMinutes")},
             COALESCE(parent.${q("userId")}, fr.${q("userId")}) AS ${q("userId")},
            ts.${q("ruleId")} AS ${q("ruleId")},
            ts.${q("hostId")} AS ${q("hostId")},
            COALESCE(SUM(ts.${q("bytesIn")}), 0) AS ${q("bytesIn")},
            COALESCE(SUM(ts.${q("bytesOut")}), 0) AS ${q("bytesOut")},
            COALESCE(SUM(ts.${q("connections")}), 0) AS ${q("connections")},
            ? AS ${q("updatedAt")}
       FROM ${q("traffic_stats")} ts
       INNER JOIN ${q("forward_rules")} fr ON fr.${q("id")} = ts.${q("ruleId")}
       ${managedParentRuleJoin("fr")}
      GROUP BY ${bucketSql}, COALESCE(parent.${q("userId")}, fr.${q("userId")}), ts.${q("ruleId")}, ts.${q("hostId")}`,
    [TRAFFIC_BUCKET_MINUTES, epochSeconds(nowDate())],
  );
  const rows = rawAffectedRows(result);
  await setSetting(TRAFFIC_BUCKET_BACKFILL_SETTING, TRAFFIC_BUCKET_BACKFILL_MARKER);
  await setSetting("trafficStatBucketsBackfilledAt", String(epochSeconds(nowDate())));
  trafficBucketsReadyState = true;
  logger.info?.(`[TrafficSummary] Bucket backfill complete marker=${TRAFFIC_BUCKET_BACKFILL_MARKER} rows=${rows} elapsedMs=${Date.now() - startedAt}`);
  return { skipped: false, rows };
}

export async function ensureUserTrafficCountersBackfilled(options: {
  force?: boolean;
  preserveExisting?: boolean;
  logger?: Pick<typeof console, "info" | "warn">;
} = {}) {
  const db = await getDb();
  const logger = options.logger ?? console;
  if (!db) return { skipped: true, rows: 0 };
  if (options.preserveExisting) {
    const [ruleRows, userRows] = await Promise.all([
      tableRowCount("forward_rule_traffic_counters"),
      tableRowCount("user_traffic_counters"),
    ]);
    if (ruleRows > 0 || userRows > 0) {
      const repaired = await withDatabaseTransaction(async () => {
        const ownership = await repairTrafficCounterOwnership();
        const rebuiltUserRows = ruleRows > 0 ? await rebuildUserTrafficCountersFromRuleCounters() : userRows;
        return { ...ownership, rebuiltUserRows };
      });
      await setSetting(USER_TRAFFIC_COUNTER_BACKFILL_SETTING, USER_TRAFFIC_COUNTER_BACKFILL_MARKER);
      logger.info?.(`[TrafficCounter] Imported cumulative counters preserved ruleRows=${ruleRows} userRows=${userRows} repairedRules=${repaired.counterRows} repairedBuckets=${repaired.bucketRows}`);
      return { skipped: true, rows: ruleRows + repaired.rebuiltUserRows };
    }
  }
  const marker = await getSetting(USER_TRAFFIC_COUNTER_BACKFILL_SETTING).catch(() => null);
  if (!options.force && marker === USER_TRAFFIC_COUNTER_BACKFILL_MARKER) {
    logger.info?.("[TrafficCounter] User/rule counter backfill already completed; skipping");
    return { skipped: true, rows: 0 };
  }
  const existingCounterRows = await tableRowCount("forward_rule_traffic_counters");
  if (!options.force && existingCounterRows > 0) {
    const repaired = await withDatabaseTransaction(async () => {
      const ownership = await repairTrafficCounterOwnership();
      const rebuiltUserRows = await rebuildUserTrafficCountersFromRuleCounters();
      return { ...ownership, rebuiltUserRows };
    });
    await setSetting(USER_TRAFFIC_COUNTER_BACKFILL_SETTING, USER_TRAFFIC_COUNTER_BACKFILL_MARKER);
    logger.info?.(`[TrafficCounter] Existing cumulative counters detected rows=${existingCounterRows}; preserving repairedRules=${repaired.counterRows} repairedBuckets=${repaired.bucketRows}`);
    return { skipped: true, rows: existingCounterRows + repaired.rebuiltUserRows };
  }

  const startedAt = Date.now();
  const q = quoteIdentifier;
  const rebuilt = await withDatabaseTransaction(async () => {
    const nowSec = epochSeconds(nowDate());
    await executeRaw(`DELETE FROM ${q("forward_rule_traffic_counters")}`);
    await executeRaw(`DELETE FROM ${q("user_traffic_counters")}`);

    let ruleRows = 0;
    const statRows = await tableRowCount("traffic_stats");
    if (statRows > 0) {
      const result = await executeRaw(
        `INSERT INTO ${q("forward_rule_traffic_counters")}
           (${q("ruleId")}, ${q("hostId")}, ${q("userId")}, ${q("bytesIn")}, ${q("bytesOut")}, ${q("connections")}, ${q("createdAt")}, ${q("updatedAt")})
         SELECT ts.${q("ruleId")} AS ${q("ruleId")},
                ts.${q("hostId")} AS ${q("hostId")},
                COALESCE(parent.${q("userId")}, fr.${q("userId")}) AS ${q("userId")},
                COALESCE(SUM(ts.${q("bytesIn")}), 0) AS ${q("bytesIn")},
                COALESCE(SUM(ts.${q("bytesOut")}), 0) AS ${q("bytesOut")},
                COALESCE(SUM(ts.${q("connections")}), 0) AS ${q("connections")},
                ? AS ${q("createdAt")},
                ? AS ${q("updatedAt")}
           FROM ${q("traffic_stats")} ts
           INNER JOIN ${q("forward_rules")} fr ON fr.${q("id")} = ts.${q("ruleId")}
           ${managedParentRuleJoin("fr")}
          GROUP BY ts.${q("ruleId")}, ts.${q("hostId")}, COALESCE(parent.${q("userId")}, fr.${q("userId")})`,
        [nowSec, nowSec],
      );
      ruleRows = rawAffectedRows(result);
    } else {
      const bucketRows = await tableRowCount("traffic_stat_buckets");
      if (bucketRows > 0) {
        const result = await executeRaw(
          `INSERT INTO ${q("forward_rule_traffic_counters")}
             (${q("ruleId")}, ${q("hostId")}, ${q("userId")}, ${q("bytesIn")}, ${q("bytesOut")}, ${q("connections")}, ${q("createdAt")}, ${q("updatedAt")})
           SELECT b.${q("ruleId")} AS ${q("ruleId")},
                  b.${q("hostId")} AS ${q("hostId")},
                  COALESCE(parent.${q("userId")}, fr.${q("userId")}, b.${q("userId")}) AS ${q("userId")},
                  COALESCE(SUM(b.${q("bytesIn")}), 0) AS ${q("bytesIn")},
                  COALESCE(SUM(b.${q("bytesOut")}), 0) AS ${q("bytesOut")},
                  COALESCE(SUM(b.${q("connections")}), 0) AS ${q("connections")},
                  ? AS ${q("createdAt")},
                  ? AS ${q("updatedAt")}
             FROM ${q("traffic_stat_buckets")} b
             LEFT JOIN ${q("forward_rules")} fr ON fr.${q("id")} = b.${q("ruleId")}
             ${managedParentRuleJoin("fr")}
            WHERE b.${q("bucketMinutes")} = ?
            GROUP BY b.${q("ruleId")}, b.${q("hostId")}, COALESCE(parent.${q("userId")}, fr.${q("userId")}, b.${q("userId")})`,
          [nowSec, nowSec, TRAFFIC_BUCKET_MINUTES],
        );
        ruleRows = rawAffectedRows(result);
      }
    }
    const repaired = await repairTrafficCounterOwnership();
    const userRows = await rebuildUserTrafficCountersFromRuleCounters();
    return { ...repaired, ruleRows, userRows };
  });
  await setSetting(USER_TRAFFIC_COUNTER_BACKFILL_SETTING, USER_TRAFFIC_COUNTER_BACKFILL_MARKER);
  await setSetting("userTrafficCountersBackfilledAt", String(epochSeconds(nowDate())));
  logger.info?.(`[TrafficCounter] User/rule counter backfill complete ruleRows=${rebuilt.ruleRows} userRows=${rebuilt.userRows} repairedRules=${rebuilt.counterRows} repairedBuckets=${rebuilt.bucketRows} elapsedMs=${Date.now() - startedAt}`);
  return { skipped: false, rows: rebuilt.ruleRows + rebuilt.userRows };
}

type RuleTrafficIdentity = {
  id: number;
  hostId: number;
  sourcePort: number;
  userId: number;
};

type TrafficSummaryRow = {
  ruleId: number;
  hostId: number;
  bytesIn: number;
  bytesOut: number;
  connections: number;
};

function mapTrafficSummaryRows(rows: any[]): TrafficSummaryRow[] {
  return rows.map((r: any) => ({
    ruleId: Number(r.ruleId),
    hostId: Number(r.hostId),
    bytesIn: numeric(r.bytesIn),
    bytesOut: numeric(r.bytesOut),
    connections: numeric(r.connections),
  })).filter((row) => row.ruleId > 0 && row.hostId > 0);
}

async function getTrafficSummaryRowsFromBuckets(opts: {
  userId?: number;
  hostId?: number;
  since?: Date;
  ruleIds?: number[];
}) {
  if (!await trafficBucketsReady()) return null;
  if (opts.since && !canUseTrafficBuckets(opts.since)) return null;
  const q = quoteIdentifier;
  const source = scopedTrafficSource("traffic_stat_buckets", "b", opts.userId, true);
  const conditions = [`b.${q("bucketMinutes")} = ?`];
  const params: any[] = [TRAFFIC_BUCKET_MINUTES];
  if (opts.hostId) {
    conditions.push(`b.${q("hostId")} = ?`);
    params.push(opts.hostId);
  }
  if (opts.since) {
    conditions.push(`b.${q("bucketStart")} >= ?`);
    params.push(bucketStartFor(epochSeconds(opts.since)));
  }
  if (opts.userId) {
    conditions.push(`COALESCE(parent.${q("userId")}, fr.${q("userId")}, b.${q("userId")}) = ?`);
    params.push(opts.userId);
  }
  if (opts.ruleIds?.length) {
    conditions.push(`b.${q("ruleId")} IN (${opts.ruleIds.map(() => "?").join(",")})`);
    params.push(...opts.ruleIds);
  }
  const rows = await queryRaw<TrafficSummaryRow>(
    `SELECT b.${q("ruleId")} AS ${q("ruleId")},
            b.${q("hostId")} AS ${q("hostId")},
            COALESCE(SUM(b.${q("bytesIn")}), 0) AS ${q("bytesIn")},
            COALESCE(SUM(b.${q("bytesOut")}), 0) AS ${q("bytesOut")},
            COALESCE(SUM(b.${q("connections")}), 0) AS ${q("connections")}
       FROM ${source.sql}
       ${opts.userId ? `LEFT JOIN ${q("forward_rules")} fr ON fr.${q("id")} = b.${q("ruleId")}
       ${managedParentRuleJoin("fr")}` : ""}
      WHERE ${conditions.join(" AND ")}
      GROUP BY b.${q("ruleId")}, b.${q("hostId")}`,
    [...source.params, ...params],
  ).catch(() => null);
  if (!rows) return null;
  const mapped = mapTrafficSummaryRows(rows as any[]);
  return mapped.length > 0 ? mapped : null;
}

async function getTrafficSummaryRowsFromStats(opts: {
  userId?: number;
  hostId?: number;
  since?: Date;
  ruleIds?: number[];
}) {
  const q = quoteIdentifier;
  const source = scopedTrafficSource("traffic_stats", "ts", opts.userId);
  const conditions: string[] = [];
  const params: any[] = [];
  if (opts.hostId) {
    conditions.push(`ts.${q("hostId")} = ?`);
    params.push(opts.hostId);
  }
  if (opts.since) {
    conditions.push(`ts.${q("recordedAt")} >= ?`);
    params.push(epochSeconds(opts.since));
  }
  if (opts.userId) {
    conditions.push(`COALESCE(parent.${q("userId")}, fr.${q("userId")}) = ?`);
    params.push(opts.userId);
  }
  if (opts.ruleIds?.length) {
    conditions.push(`ts.${q("ruleId")} IN (${opts.ruleIds.map(() => "?").join(",")})`);
    params.push(...opts.ruleIds);
  }
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const rows = await queryRaw<TrafficSummaryRow>(
    `SELECT ts.${q("ruleId")} AS ${q("ruleId")},
            ts.${q("hostId")} AS ${q("hostId")},
            COALESCE(SUM(ts.${q("bytesIn")}), 0) AS ${q("bytesIn")},
            COALESCE(SUM(ts.${q("bytesOut")}), 0) AS ${q("bytesOut")},
            COALESCE(SUM(ts.${q("connections")}), 0) AS ${q("connections")}
       FROM ${source.sql}
       INNER JOIN ${q("forward_rules")} fr ON fr.${q("id")} = ts.${q("ruleId")}
       ${managedParentRuleJoin("fr")}
      ${where}
      GROUP BY ts.${q("ruleId")}, ts.${q("hostId")}`,
    [...source.params, ...params],
  );
  return mapTrafficSummaryRows(rows as any[]);
}

function ruleTrafficIdentityKey(rule: RuleTrafficIdentity | undefined | null) {
  if (!rule) return "";
  return `${Number(rule.userId) || 0}:${Number(rule.hostId) || 0}:${Number(rule.sourcePort) || 0}`;
}

function mergeTrafficSummaryRows(rows: TrafficSummaryRow[]) {
  const merged = new Map<string, TrafficSummaryRow>();
  for (const item of rows) {
    const key = `${item.ruleId}:${item.hostId}`;
    const prev = merged.get(key);
    if (prev) {
      prev.bytesIn += item.bytesIn;
      prev.bytesOut += item.bytesOut;
      prev.connections += item.connections;
    } else {
      merged.set(key, { ...item });
    }
  }
  return Array.from(merged.values());
}

function fillMissingTrafficSummaryRows(primary: TrafficSummaryRow[], fallback: TrafficSummaryRow[]) {
  const keys = new Set(primary.map((item) => `${item.ruleId}:${item.hostId}`));
  return [
    ...primary,
    ...fallback.filter((item) => !keys.has(`${item.ruleId}:${item.hostId}`)),
  ];
}

async function getForwardGroupModeMap(groupIds: number[]) {
  const db = await getDb();
  const ids = Array.from(new Set(groupIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0)));
  const map = new Map<number, string>();
  if (!db || ids.length === 0) return map;
  const rows = await db
    .select({
      id: forwardGroups.id,
      groupMode: forwardGroups.groupMode,
    })
    .from(forwardGroups)
    .where(sql`${forwardGroups.id} IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`);
  for (const row of rows as any[]) {
    map.set(Number(row.id), String(row.groupMode || "failover"));
  }
  return map;
}

async function getChainGroupIdForTemplateRule(ruleId: number) {
  const db = await getDb();
  const id = Number(ruleId || 0);
  if (!db || !Number.isInteger(id) || id <= 0) return null;
  const rows = await db
    .select({
      forwardGroupId: forwardRules.forwardGroupId,
      groupMode: forwardGroups.groupMode,
    })
    .from(forwardRules)
    .innerJoin(forwardGroups, eq(forwardGroups.id, forwardRules.forwardGroupId))
    .where(and(
      eq(forwardRules.id, id),
      eq(forwardRules.pendingDelete, false),
      eq(forwardGroups.groupMode, "chain"),
    ))
    .limit(1);
  const groupId = Number((rows as any[])[0]?.forwardGroupId || 0);
  return groupId > 0 ? groupId : null;
}

type ForwardGroupTrafficChildRow = {
  id: number;
  parentId: number;
  groupId: number;
  memberId: number;
  hostId: number;
};

type ForwardGroupLatencyChildRow = {
  id: number;
  groupId: number;
  memberId: number;
};

function selectPreferredForwardGroupLatencyChild(
  childRows: ForwardGroupLatencyChildRow[],
  preferredMemberIds: number[],
  fallbackHasData?: (row: ForwardGroupLatencyChildRow) => boolean,
) {
  for (const memberId of preferredMemberIds) {
    const normalizedMemberId = Number(memberId || 0);
    if (normalizedMemberId <= 0) continue;
    const matched = childRows.find((row) => Number(row.memberId) === normalizedMemberId);
    if (matched) return matched;
  }
  if (fallbackHasData) {
    const matched = childRows.find(fallbackHasData);
    if (matched) return matched;
  }
  return childRows[0];
}

async function getFirstEnabledMemberByGroup(groupIds: number[]) {
  const db = await getDb();
  const ids = Array.from(new Set(groupIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0)));
  const map = new Map<number, { id: number; hostId: number; priority: number }>();
  if (!db || ids.length === 0) return map;
  const rows = await db
    .select({
      id: forwardGroupMembers.id,
      groupId: forwardGroupMembers.groupId,
      hostId: forwardGroupMembers.hostId,
      priority: forwardGroupMembers.priority,
    })
    .from(forwardGroupMembers)
    .where(sql`${forwardGroupMembers.groupId} IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)}) AND ${forwardGroupMembers.isEnabled} = ${sqlBool(true)}`);
  for (const row of rows as any[]) {
    const groupId = Number(row.groupId || 0);
    const id = Number(row.id || 0);
    if (groupId <= 0 || id <= 0) continue;
    const priority = Number(row.priority || 0);
    const prev = map.get(groupId);
    if (!prev || priority < prev.priority || (priority === prev.priority && id < prev.id)) {
      map.set(groupId, { id, hostId: Number(row.hostId || 0), priority });
    }
  }
  return map;
}

async function getActiveMemberByGroup(groupIds: number[]) {
  const db = await getDb();
  const ids = Array.from(new Set(groupIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0)));
  const map = new Map<number, number>();
  if (!db || ids.length === 0) return map;
  const rows = await db
    .select({
      id: forwardGroups.id,
      activeMemberId: forwardGroups.activeMemberId,
    })
    .from(forwardGroups)
    .where(sql`${forwardGroups.id} IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`);
  for (const row of rows as any[]) {
    const groupId = Number(row.id || 0);
    const activeMemberId = Number(row.activeMemberId || 0);
    if (groupId > 0 && activeMemberId > 0) map.set(groupId, activeMemberId);
  }
  return map;
}

async function getForwardGroupTrafficChildRows(parentRuleIds: number[]) {
  const db = await getDb();
  const parentIds = Array.from(new Set(parentRuleIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0)));
  if (!db || parentIds.length === 0) return [] as ForwardGroupTrafficChildRow[];
  const rows = await db
    .select({
      id: forwardRules.id,
      parentId: forwardRules.forwardGroupRuleId,
      groupId: forwardRules.forwardGroupId,
      memberId: forwardRules.forwardGroupMemberId,
      hostId: forwardRules.hostId,
    })
    .from(forwardRules)
    .where(sql`${forwardRules.forwardGroupRuleId} IS NOT NULL AND ${forwardRules.forwardGroupRuleId} IN (${sql.join(parentIds.map((id) => sql`${id}`), sql`, `)}) AND (
      ${forwardRules.pendingDelete} = ${sqlBool(false)} OR EXISTS (
        SELECT 1 FROM ${forwardGroups} WHERE ${forwardGroups.id} = ${forwardRules.forwardGroupId}
          AND ${forwardGroups.groupMode} = 'port'))`);
  const childRows = (rows as any[]).map((row) => ({
    id: Number(row.id || 0),
    parentId: Number(row.parentId || 0),
    groupId: Number(row.groupId || 0),
    memberId: Number(row.memberId || 0),
    hostId: Number(row.hostId || 0),
  })).filter((row) => row.id > 0 && row.parentId > 0);
  const groupModeById = await getForwardGroupModeMap(childRows.map((row) => row.groupId));
  const chainGroupIds = childRows
    .filter((row) => groupModeById.get(row.groupId) === "chain")
    .map((row) => row.groupId);
  const firstMemberByGroup = await getFirstEnabledMemberByGroup(chainGroupIds);
  return childRows.filter((row) => {
    if (groupModeById.get(row.groupId) !== "chain") return true;
    const firstMember = firstMemberByGroup.get(row.groupId);
    return Number(firstMember?.id || 0) === row.memberId
      && (!Number(firstMember?.hostId || 0) || Number(firstMember?.hostId || 0) === row.hostId);
  });
}

async function expandTrafficQueryRuleIds(ruleIds: number[]) {
  const requestedRuleIds = Array.from(new Set(ruleIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0)));
  if (requestedRuleIds.length === 0) {
    return { queryRuleIds: [] as number[], parentByChildRuleId: new Map<number, number>() };
  }
  const childRows = await getForwardGroupTrafficChildRows(requestedRuleIds);
  const parentByChildRuleId = new Map<number, number>();
  for (const row of childRows) {
    parentByChildRuleId.set(row.id, row.parentId);
  }
  return {
    queryRuleIds: Array.from(new Set([...requestedRuleIds, ...childRows.map((row) => row.id)])),
    parentByChildRuleId,
  };
}

async function getTrafficSummaryRowsFromCounters(opts: {
  userId?: number;
  hostId?: number;
  ruleIds?: number[];
}) {
  const q = quoteIdentifier;
  const source = scopedTrafficSource("forward_rule_traffic_counters", "c", opts.userId, true);
  const conditions: string[] = [];
  const params: any[] = [];
  if (opts.hostId) {
    conditions.push(`c.${q("hostId")} = ?`);
    params.push(opts.hostId);
  }
  if (opts.userId) {
    conditions.push(`COALESCE(parent.${q("userId")}, fr.${q("userId")}, c.${q("userId")}) = ?`);
    params.push(opts.userId);
  }
  if (opts.ruleIds?.length) {
    conditions.push(`c.${q("ruleId")} IN (${opts.ruleIds.map(() => "?").join(",")})`);
    params.push(...opts.ruleIds);
  }
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const rows = await queryRaw<TrafficSummaryRow>(
    `SELECT c.${q("ruleId")} AS ${q("ruleId")},
            c.${q("hostId")} AS ${q("hostId")},
            COALESCE(SUM(c.${q("bytesIn")}), 0) AS ${q("bytesIn")},
            COALESCE(SUM(c.${q("bytesOut")}), 0) AS ${q("bytesOut")},
            COALESCE(SUM(c.${q("connections")}), 0) AS ${q("connections")}
       FROM ${source.sql}
       ${opts.userId ? `LEFT JOIN ${q("forward_rules")} fr ON fr.${q("id")} = c.${q("ruleId")}
       ${managedParentRuleJoin("fr")}` : ""}
      ${where}
      GROUP BY c.${q("ruleId")}, c.${q("hostId")}`,
    [...source.params, ...params],
  ).catch(() => [] as TrafficSummaryRow[]);
  return mapTrafficSummaryRows(rows as any[]);
}

async function normalizeTrafficSummaryRowsForRules(
  rows: TrafficSummaryRow[],
  opts: { userId?: number; hostId?: number },
  requestedRuleIds: number[],
) {
  const db = await getDb();
  if (!db) return rows;
  let result = rows;
  const groupChildIds = Array.from(new Set(result.map((r) => r.ruleId)));
  if (groupChildIds.length > 0) {
    const childRows = await db
      .select({
        id: forwardRules.id,
        parentId: forwardRules.forwardGroupRuleId,
        groupId: forwardRules.forwardGroupId,
        memberId: forwardRules.forwardGroupMemberId,
        hostId: forwardRules.hostId,
      })
      .from(forwardRules)
      .where(sql`${forwardRules.id} IN (${sql.join(groupChildIds.map(id => sql`${id}`), sql`, `)}) AND ${forwardRules.forwardGroupRuleId} IS NOT NULL`);
    const groupModeById = await getForwardGroupModeMap((childRows as any[]).map((row: any) => Number(row.groupId || 0)));
    const chainMemberRows = (childRows as any[]).filter((row: any) => groupModeById.get(Number(row.groupId || 0)) === "chain");
    const firstChainMemberByGroup = new Map<number, { id: number; hostId: number; priority: number }>();
    if (chainMemberRows.length > 0) {
      const groupIds = Array.from(new Set(chainMemberRows.map((row: any) => Number(row.groupId || 0)).filter((id: number) => id > 0)));
      if (groupIds.length > 0) {
        const memberRows = await db
          .select({
            id: forwardGroupMembers.id,
            groupId: forwardGroupMembers.groupId,
            hostId: forwardGroupMembers.hostId,
            priority: forwardGroupMembers.priority,
            isEnabled: forwardGroupMembers.isEnabled,
          })
          .from(forwardGroupMembers)
          .where(sql`${forwardGroupMembers.groupId} IN (${sql.join(groupIds.map((id) => sql`${id}`), sql`, `)})`);
        for (const row of memberRows as any[]) {
          if (!rowBool((row as any).isEnabled)) continue;
          const groupId = Number((row as any).groupId || 0);
          const previous = firstChainMemberByGroup.get(groupId);
          const candidate = {
            id: Number(row.id),
            hostId: Number(row.hostId || 0),
            priority: Number(row.priority || 0),
          };
          if (!previous) {
            firstChainMemberByGroup.set(groupId, candidate);
            continue;
          }
          if (candidate.priority < previous.priority || (candidate.priority === previous.priority && candidate.id < previous.id)) {
            firstChainMemberByGroup.set(groupId, candidate);
          }
        }
      }
    }
    const parentByChild = new Map<number, { parentId: number; hostId: number }>();
    for (const row of childRows as any[]) {
      const groupMode = groupModeById.get(Number(row.groupId || 0));
      if (groupMode === "chain") {
        const firstMember = firstChainMemberByGroup.get(Number(row.groupId || 0));
        if (Number(firstMember?.id || 0) !== Number(row.memberId || 0)
          || (Number(firstMember?.hostId || 0) > 0 && Number(firstMember?.hostId || 0) !== Number(row.hostId || 0))) {
          continue;
        }
      }
      parentByChild.set(Number(row.id), { parentId: Number(row.parentId), hostId: Number(row.hostId) });
    }
    if (parentByChild.size > 0) {
      const merged = new Map<string, TrafficSummaryRow>();
      for (const item of result) {
        const parent = parentByChild.get(item.ruleId);
        const ruleId = parent?.parentId || item.ruleId;
        const hostId = parent?.hostId || item.hostId;
        const key = `${ruleId}:${hostId}`;
        const prev = merged.get(key);
        if (prev) {
          prev.bytesIn += item.bytesIn;
          prev.bytesOut += item.bytesOut;
          prev.connections += item.connections;
        } else {
          merged.set(key, { ...item, ruleId, hostId });
        }
      }
      result = Array.from(merged.values());
    }
  }

  if (opts.userId) {
    const ruleIds = await getRuleIdsByUser(opts.userId);
    const ok = new Set(ruleIds);
    result = result.filter((r) => ok.has(r.ruleId));
  }

  let visibleRequestedRows: RuleTrafficIdentity[] = [];
  if (requestedRuleIds.length > 0) {
    const requestedConds: any[] = [
      sql`${forwardRules.id} IN (${sql.join(requestedRuleIds.map(id => sql`${id}`), sql`, `)})`,
      eq(forwardRules.pendingDelete, false),
    ];
    if (opts.userId) requestedConds.push(eq(forwardRules.userId, opts.userId));
    if (opts.hostId) requestedConds.push(eq(forwardRules.hostId, opts.hostId));
    const requestedRows = await db
      .select({
        id: forwardRules.id,
        hostId: forwardRules.hostId,
        sourcePort: forwardRules.sourcePort,
        userId: forwardRules.userId,
      })
      .from(forwardRules)
      .where(and(...requestedConds));
    visibleRequestedRows = (requestedRows as any[]).map((row) => ({
      id: Number(row.id),
      hostId: Number(row.hostId),
      sourcePort: Number(row.sourcePort),
      userId: Number(row.userId),
    }));
    const visibleRequestedIds = new Set(visibleRequestedRows.map((row) => row.id));
    // Deleted/recreated rules get new IDs; fold preserved same-entry traffic into the visible rule.
    const requestedByIdentity = new Map<string, RuleTrafficIdentity>();
    for (const row of visibleRequestedRows) {
      const key = ruleTrafficIdentityKey(row);
      if (key) requestedByIdentity.set(key, row);
    }
    const resultRuleIds = Array.from(new Set(result.map((item) => item.ruleId).filter((id) => id > 0)));
    const resultRuleRows = resultRuleIds.length > 0
      ? await db
        .select({
          id: forwardRules.id,
          hostId: forwardRules.hostId,
          sourcePort: forwardRules.sourcePort,
          userId: forwardRules.userId,
        })
        .from(forwardRules)
        .where(sql`${forwardRules.id} IN (${sql.join(resultRuleIds.map(id => sql`${id}`), sql`, `)})`)
      : [];
    const identityByRuleId = new Map<number, RuleTrafficIdentity>();
    for (const row of resultRuleRows as any[]) {
      identityByRuleId.set(Number(row.id), {
        id: Number(row.id),
        hostId: Number(row.hostId),
        sourcePort: Number(row.sourcePort),
        userId: Number(row.userId),
      });
    }
    result = result.map((item) => {
      if (visibleRequestedIds.has(item.ruleId)) return item;
      const currentRule = requestedByIdentity.get(ruleTrafficIdentityKey(identityByRuleId.get(item.ruleId)));
      if (!currentRule) return item;
      return {
        ...item,
        ruleId: currentRule.id,
        hostId: currentRule.hostId,
      };
    });
    result = mergeTrafficSummaryRows(result);
    result = result.filter((item) => visibleRequestedIds.has(item.ruleId));
    const existingKeys = new Set(result.map((item) => `${item.ruleId}:${item.hostId}`));
    for (const row of visibleRequestedRows) {
      const key = `${row.id}:${row.hostId}`;
      if (!existingKeys.has(key)) {
        result.push({
          ruleId: row.id,
          hostId: row.hostId,
          bytesIn: 0,
          bytesOut: 0,
          connections: 0,
        });
        existingKeys.add(key);
      }
    }
  }

  return result;
}

function withEmptyTrafficLatency(rows: TrafficSummaryRow[]) {
  return rows.map((item) => ({
    ...item,
    latestLatencyMs: null as number | null,
    latestLatencyIsTimeout: false,
    latestLatencyAt: null as Date | null,
  }));
}

export function shouldUseLatencyCandidate(
  current: { recordedAt?: Date | string | null } | null | undefined,
  candidate: { recordedAt?: Date | string | null },
) {
  const currentAt = current?.recordedAt ? new Date(current.recordedAt).getTime() : 0;
  const candidateAt = candidate.recordedAt ? new Date(candidate.recordedAt).getTime() : 0;
  if (!Number.isFinite(candidateAt) || candidateAt <= 0) return currentAt <= 0;
  return !Number.isFinite(currentAt) || candidateAt >= currentAt;
}

export async function getTotalTraffic(userId?: number) {
  const db = await getDb();
  if (!db) return { totalIn: 0, totalOut: 0 };
  const q = quoteIdentifier;
  if (userId) {
    const rows = await queryRaw<any>(
      `SELECT COALESCE(SUM(${q("bytesIn")}), 0) AS ${q("totalIn")},
              COALESCE(SUM(${q("bytesOut")}), 0) AS ${q("totalOut")}
         FROM ${q("user_traffic_counters")}
        WHERE ${q("userId")} = ?`,
      [userId],
    ).catch(() => []);
    const row = rows[0];
    return {
      totalIn: Number(row?.totalIn) || 0,
      totalOut: Number(row?.totalOut) || 0,
    };
  }

  const rows = await queryRaw<any>(
    `SELECT COALESCE(SUM(${q("bytesIn")}), 0) AS ${q("totalIn")},
            COALESCE(SUM(${q("bytesOut")}), 0) AS ${q("totalOut")}
       FROM ${q("user_traffic_counters")}`,
  ).catch(() => []);
  const row = rows[0];
  return {
    totalIn: Number(row?.totalIn) || 0,
    totalOut: Number(row?.totalOut) || 0,
  };
}


/** Resource totals use logical-rule counters, never host/interface totals or hop sums.
 * Only requested resources are hydrated; period queries are bounded to today
 * and requested rules, never a per-card query or an unfiltered history scan.
 * A shared resource exposes only the caller's own rule usage to non-admins.
 */
export async function getForwardGroupTrafficSummaries(groupIds: number[], userId?: number) {
  return getResourceTrafficSummaries("group", groupIds, userId);
}

export async function getTunnelTrafficSummaries(tunnelIds: number[], userId?: number) {
  return getResourceTrafficSummaries("tunnel", tunnelIds, userId);
}

type ResourceTrafficBaseline = {
  groupId: number; ruleId: number; hostId: number;
  bytesIn: number; bytesOut: number; dailyIn: number; dailyOut: number; resetDay: number;
};

/** Reset only this resource's presentation, never quota/billing/history or Agent counters. */
export async function resetPortForwardResourceTraffic(groupId: number) {
  return withDatabaseTransaction(async () => {
    const q = quoteIdentifier;
    const groups = await queryRaw<{ groupMode: string }>(`SELECT ${q("groupMode")} FROM ${q("forward_groups")} WHERE ${q("id")} = ?`, [groupId]);
    if (!groups[0]) throw new Error("转发资源不存在");
    if (groups[0].groupMode !== "port") throw new Error("仅端口转发资源支持重置统计流量");
    const snapshot = new Map<string, ResourceTrafficBaseline>();
    await getResourceTrafficSummaries("group", [groupId], undefined, snapshot);
    await executeRaw(`DELETE FROM ${q("resource_traffic_baselines")} WHERE ${q("groupId")} = ?`, [groupId]);
    const resetAt = epochSeconds(nowDate());
    const columns = ["groupId", "ruleId", "hostId", "bytesIn", "bytesOut", "dailyIn", "dailyOut", "resetDay", "resetAt"] as const;
    const rows = Array.from(snapshot.values());
    for (let offset = 0; offset < rows.length; offset += 100) {
      const batch = rows.slice(offset, offset + 100);
      await executeRaw(`INSERT INTO ${q("resource_traffic_baselines")} (${columns.map(q).join(",")}) VALUES ${batch.map(() => `(${columns.map(() => "?").join(",")})`).join(",")}`,
        batch.flatMap((row) => columns.map((column) => column === "resetAt" ? resetAt : row[column])));
    }
    return { success: true, ruleCount: new Set(rows.map((row) => row.ruleId)).size };
  });
}

async function getResourceTrafficSummaries(kind: "group" | "tunnel", resourceIds: number[], userId?: number, snapshot?: Map<string, ResourceTrafficBaseline>) {
  const ids = Array.from(new Set(resourceIds.map(Number).filter((id) => Number.isInteger(id) && id > 0)));
  const totals = new Map(ids.map((id) => [id, {
    bytesIn: 0, bytesOut: 0, totalBytes: 0, ruleCount: 0,
    daily: { bytesIn: 0, bytesOut: 0, totalBytes: 0 },
  }]));
  const db = await getDb();
  if (!db || ids.length === 0) return totals;
  const q = quoteIdentifier;
  const placeholders = ids.map(() => "?").join(",");
  const baselineRows = kind === "group" && !snapshot
    ? await queryRaw<ResourceTrafficBaseline>(`SELECT * FROM ${q("resource_traffic_baselines")} WHERE ${q("groupId")} IN (${placeholders})`, ids)
    : [];
  const baselineKey = (groupId: number, ruleId: number, hostId: number) => `${groupId}:${ruleId}:${hostId}`;
  const baselines = new Map(baselineRows.map((row) => [baselineKey(Number(row.groupId), Number(row.ruleId), Number(row.hostId)), row]));
  // Include direct references and live managed tunnel children. The latter
  // attribute only their own counters to a tunnel, never the entire template's
  // traffic across other tunnel members. Ownership always comes from the parent.
  const rules = await queryRaw<{
    id: number; logicalRuleId: number; groupId: number | null; groupEntryId: number | null; groupExitId: number | null; tunnelId: number | null;
    tunnelEntryId: number | null; tunnelExitId: number | null;
  }>(
    `SELECT r.${q("id")}, COALESCE(p.${q("id")}, r.${q("id")}) AS ${q("logicalRuleId")},
            r.${q("forwardGroupId")} AS ${q("groupId")}, r.${q("tunnelId")} AS ${q("tunnelId")},
            g.${q("entryGroupId")} AS ${q("groupEntryId")}, g.${q("exitGroupId")} AS ${q("groupExitId")},
            t.${q("entryGroupId")} AS ${q("tunnelEntryId")},
            t.${q("exitGroupId")} AS ${q("tunnelExitId")}
       FROM ${q("forward_rules")} r
       LEFT JOIN ${q("forward_rules")} p ON p.${q("id")} = r.${q("forwardGroupRuleId")}
         AND p.${q("forwardGroupId")} = r.${q("forwardGroupId")}
         AND p.${q("isForwardGroupTemplate")} = ${boolLiteral(true)}
         AND p.${q("pendingDelete")} = ${boolLiteral(false)}
       LEFT JOIN ${q("forward_groups")} g ON g.${q("id")} = r.${q("forwardGroupId")}
       LEFT JOIN ${q("forward_group_members")} m ON m.${q("id")} = r.${q("forwardGroupMemberId")}
         AND m.${q("groupId")} = r.${q("forwardGroupId")}
         AND m.${q("memberType")} = 'tunnel' AND m.${q("tunnelId")} = r.${q("tunnelId")}
       LEFT JOIN ${q("tunnels")} t ON t.${q("id")} = r.${q("tunnelId")}
      WHERE r.${q("pendingDelete")} = ${boolLiteral(false)}
        AND (r.${q("forwardGroupRuleId")} IS NULL OR (p.${q("id")} IS NOT NULL AND m.${q("id")} IS NOT NULL))
        ${userId !== undefined ? `AND COALESCE(p.${q("userId")}, r.${q("userId")}) = ?` : ""}
        AND ${kind === "tunnel" ? `r.${q("tunnelId")} IN (${placeholders})` : `(
          (r.${q("forwardGroupRuleId")} IS NULL AND (
            r.${q("forwardGroupId")} IN (${placeholders}) OR g.${q("entryGroupId")} IN (${placeholders}) OR g.${q("exitGroupId")} IN (${placeholders})))
          OR t.${q("entryGroupId")} IN (${placeholders}) OR t.${q("exitGroupId")} IN (${placeholders}))`}`,
    [...(userId !== undefined ? [userId] : []), ...ids, ...(kind === "group" ? [...ids, ...ids, ...ids, ...ids] : [])],
  );
  const resourcesByRule = new Map<number, { logicalRuleId: number; resourceIds: number[] }>();
  for (const rule of rules) {
    const isRoot = Number(rule.id) === Number(rule.logicalRuleId);
    const linkedIds = kind === "tunnel" ? [rule.tunnelId] : [
      ...(isRoot ? [rule.groupId, rule.groupEntryId, rule.groupExitId] : []), rule.tunnelEntryId, rule.tunnelExitId,
    ];
    resourcesByRule.set(Number(rule.id), {
      logicalRuleId: Number(rule.logicalRuleId),
      resourceIds: Array.from(new Set(linkedIds.map(Number).filter((id) => totals.has(id)))),
    });
  }
  const logicalRulesByResource = new Map(ids.map((id) => [id, new Set<number>()]));
  for (const [ruleId, link] of resourcesByRule) {
    if (ruleId !== link.logicalRuleId) {
      // A direct logical-rule summary already expands all its children.
      const rootResources = resourcesByRule.get(link.logicalRuleId)?.resourceIds || [];
      link.resourceIds = link.resourceIds.filter((id) => !rootResources.includes(id));
    }
    for (const id of link.resourceIds) logicalRulesByResource.get(id)!.add(link.logicalRuleId);
  }
  // Reference counts describe saved configuration, not successful runtime
  // materialization: an unused/disabled tunnel may have no child rule yet.
  const configuredReferences = await queryRaw<{
    logicalRuleId: number; tunnelId: number; tunnelEntryId: number | null; tunnelExitId: number | null;
  }>(
    `SELECT DISTINCT r.${q("id")} AS ${q("logicalRuleId")}, t.${q("id")} AS ${q("tunnelId")},
            t.${q("entryGroupId")} AS ${q("tunnelEntryId")}, t.${q("exitGroupId")} AS ${q("tunnelExitId")}
       FROM ${q("forward_rules")} r
       JOIN ${q("forward_group_members")} m ON m.${q("groupId")} = r.${q("forwardGroupId")}
         AND m.${q("memberType")} = 'tunnel'
       JOIN ${q("tunnels")} t ON t.${q("id")} = m.${q("tunnelId")}
      WHERE r.${q("pendingDelete")} = ${boolLiteral(false)} AND r.${q("forwardGroupRuleId")} IS NULL
        AND r.${q("isForwardGroupTemplate")} = ${boolLiteral(true)}
        ${userId !== undefined ? `AND r.${q("userId")} = ?` : ""}
        AND ${kind === "tunnel" ? `t.${q("id")} IN (${placeholders})` : `(
          t.${q("entryGroupId")} IN (${placeholders}) OR t.${q("exitGroupId")} IN (${placeholders}))`}`,
    [...(userId !== undefined ? [userId] : []), ...ids, ...(kind === "group" ? ids : [])],
  );
  for (const link of configuredReferences) {
    const linkedIds = kind === "tunnel" ? [link.tunnelId] : [link.tunnelEntryId, link.tunnelExitId];
    for (const id of linkedIds.map(Number)) logicalRulesByResource.get(id)?.add(Number(link.logicalRuleId));
  }
  for (const [id, logicalIds] of logicalRulesByResource) totals.get(id)!.ruleCount = logicalIds.size;
  // Bound the size of SQL IN lists for large resources. Guard the empty case:
  // the existing counter API intentionally treats [] as an unfiltered request.
  const since = billingStartOfCalendarDay(nowDate());
  const resetDay = epochSeconds(since);
  const capture = (groupId: number, ruleId: number, hostId: number) => {
    const key = baselineKey(groupId, ruleId, hostId);
    let row = snapshot?.get(key);
    if (snapshot && !row) {
      row = { groupId, ruleId, hostId, bytesIn: 0, bytesOut: 0, dailyIn: 0, dailyOut: 0, resetDay };
      snapshot.set(key, row);
    }
    return row;
  };
  for (const managedChildren of [false, true]) {
    const ruleIds = Array.from(resourcesByRule)
      .filter(([id, link]) => (id !== link.logicalRuleId) === managedChildren && link.resourceIds.length > 0)
      .map(([id]) => id);
    for (let offset = 0; offset < ruleIds.length; offset += 200) {
      const opts = { ruleIds: ruleIds.slice(offset, offset + 200), userId };
      const rows = managedChildren
        ? await getTrafficSummaryRowsFromCounters(opts)
        : await getTrafficCounterSummaryByRule(opts);
      for (const row of rows) {
        for (const id of resourcesByRule.get(row.ruleId)?.resourceIds || []) {
          const total = totals.get(id)!;
          const captured = capture(id, row.ruleId, row.hostId);
          if (captured) { captured.bytesIn += row.bytesIn; captured.bytesOut += row.bytesOut; }
          const baseline = baselines.get(baselineKey(id, row.ruleId, row.hostId));
          const bytesIn = Math.max(0, row.bytesIn - Number(baseline?.bytesIn || 0));
          const bytesOut = Math.max(0, row.bytesOut - Number(baseline?.bytesOut || 0));
          total.bytesIn += bytesIn;
          total.bytesOut += bytesOut;
          total.totalBytes += bytesIn + bytesOut;
        }
      }
      // Tunnel children keep their own traffic attribution; normalizing them
      // to the parent would mix traffic from other tunnels in that group.
      const dailyRows = managedChildren
        ? await getTrafficSummaryRowsForPeriod({ ...opts, since })
        : await getTrafficSummaryByRule({ ...opts, since, includeLatency: false });
      for (const row of dailyRows) {
        for (const id of resourcesByRule.get(row.ruleId)?.resourceIds || []) {
          const daily = totals.get(id)!.daily;
          const captured = capture(id, row.ruleId, row.hostId);
          if (captured) { captured.dailyIn += row.bytesIn; captured.dailyOut += row.bytesOut; }
          const baseline = baselines.get(baselineKey(id, row.ruleId, row.hostId));
          const sameDay = Number(baseline?.resetDay) === resetDay;
          const bytesIn = Math.max(0, row.bytesIn - (sameDay ? Number(baseline?.dailyIn || 0) : 0));
          const bytesOut = Math.max(0, row.bytesOut - (sameDay ? Number(baseline?.dailyOut || 0) : 0));
          daily.bytesIn += bytesIn;
          daily.bytesOut += bytesOut;
          daily.totalBytes += bytesIn + bytesOut;
        }
      }
    }
  }
  return totals;
}

/** Summarize cumulative traffic by rule from bounded counter rows. */
export async function getTrafficCounterSummaryByRule(opts: {
  userId?: number;
  hostId?: number;
  ruleIds?: number[];
  includeLatency?: boolean;
} = {}) {
  const db = await getDb();
  if (!db) return [] as Array<{ ruleId: number; hostId: number; bytesIn: number; bytesOut: number; connections: number; latestLatencyMs: number | null; latestLatencyIsTimeout: boolean; latestLatencyAt: Date | null }>;
  const requestedRuleIds = Array.from(new Set((opts.ruleIds || [])
    .map((id) => Number(id))
    .filter((id) => Number.isInteger(id) && id > 0)));
  const expandedRuleIds = requestedRuleIds.length > 0
    ? (await expandTrafficQueryRuleIds(requestedRuleIds)).queryRuleIds
    : requestedRuleIds;
  const rows = await getTrafficSummaryRowsFromCounters({ ...opts, ruleIds: expandedRuleIds });
  const result = await normalizeTrafficSummaryRowsForRules(rows, opts, requestedRuleIds);
  const output = withEmptyTrafficLatency(result);
  if (!opts.includeLatency || output.length === 0) return output;
  const latencyRuleIds = requestedRuleIds.length > 0
    ? requestedRuleIds
    : Array.from(new Set(output.map((row) => row.ruleId).filter((id) => id > 0)));
  if (latencyRuleIds.length === 0) return output;
  const latencyRows = await getTrafficSummaryByRule({
    userId: opts.userId,
    hostId: opts.hostId,
    ruleIds: latencyRuleIds,
    includeLatency: true,
  }).catch(() => [] as any[]);
  const latestByRuleId = new Map<number, { latestLatencyMs: number | null; latestLatencyIsTimeout: boolean; latestLatencyAt: Date | string | null }>();
  for (const row of latencyRows as any[]) {
    const ruleId = Number(row.ruleId || 0);
    if (ruleId <= 0) continue;
    const prev = latestByRuleId.get(ruleId);
    const prevAt = prev?.latestLatencyAt ? new Date(prev.latestLatencyAt).getTime() : 0;
    const nextAt = row.latestLatencyAt ? new Date(row.latestLatencyAt).getTime() : 0;
    if (!prev || nextAt >= prevAt) {
      latestByRuleId.set(ruleId, {
        latestLatencyMs: row.latestLatencyMs === null || row.latestLatencyMs === undefined ? null : Number(row.latestLatencyMs),
        latestLatencyIsTimeout: !!row.latestLatencyIsTimeout,
        latestLatencyAt: row.latestLatencyAt || null,
      });
    }
  }
  return output.map((row) => {
    const latency = latestByRuleId.get(row.ruleId);
    return latency ? { ...row, ...latency } : row;
  });
}

async function getTrafficSummaryRowsForPeriod(queryOpts: {
  userId?: number; hostId?: number; since: Date; ruleIds?: number[];
}) {
  const bucketRows = await getTrafficSummaryRowsFromBuckets(queryOpts);
  if (!bucketRows) return getTrafficSummaryRowsFromStats(queryOpts);
  // Raw samples are authoritative within retention; buckets fill missing
  // rule/host pairs, including historical versions with partial bucket writes.
  const rawRows = await getTrafficSummaryRowsFromStats(queryOpts).catch(() => null);
  return rawRows ? fillMissingTrafficSummaryRows(rawRows, bucketRows) : bucketRows;
}

/** Summarize traffic by rule. */
export async function getTrafficSummaryByRule(opts: {
  userId?: number;
  hostId?: number;
  since?: Date;
  ruleIds?: number[];
  includeLatency?: boolean;
} = {}) {
  const db = await getDb();
  if (!db) return [] as Array<{ ruleId: number; hostId: number; bytesIn: number; bytesOut: number; connections: number; latestLatencyMs: number | null; latestLatencyIsTimeout: boolean; latestLatencyAt: Date | null }>;
  const requestedRuleIds = Array.from(new Set((opts.ruleIds || [])
    .map((id) => Number(id))
    .filter((id) => Number.isInteger(id) && id > 0)));
  const expandedRuleIds = requestedRuleIds.length > 0
    ? (await expandTrafficQueryRuleIds(requestedRuleIds)).queryRuleIds
    : requestedRuleIds;
  const since = opts.since ?? new Date(Date.now() - TRAFFIC_BUCKET_RETENTION_HOURS * 60 * 60 * 1000);
  const queryOpts = { ...opts, since, ruleIds: expandedRuleIds };
  let result = await getTrafficSummaryRowsForPeriod(queryOpts);
  result = await normalizeTrafficSummaryRowsForRules(result, opts, requestedRuleIds);

  if (result.length === 0) return withEmptyTrafficLatency(result);
  if (opts.includeLatency === false) {
    return withEmptyTrafficLatency(result);
  }

  const ruleIds = Array.from(new Set(result.map((r) => r.ruleId)));
  const ruleLatencyRows = ruleIds.length > 0
    ? await db
      .select({
        id: forwardRules.id,
        tunnelId: forwardRules.tunnelId,
      })
      .from(forwardRules)
      .where(sql`${forwardRules.id} IN (${sql.join(ruleIds.map(id => sql`${id}`), sql`, `)}) AND ${forwardRules.pendingDelete} = ${sqlBool(false)}`)
    : [];
  const tunnelRuleIds = new Set((ruleLatencyRows as any[])
    .filter((row: any) => Number(row.tunnelId || 0) > 0)
    .map((row: any) => Number(row.id)));
  const childLatencyRows = ruleIds.length > 0
    ? await db
      .select({
        id: forwardRules.id,
        groupId: forwardRules.forwardGroupId,
        parentId: forwardRules.forwardGroupRuleId,
        memberId: forwardRules.forwardGroupMemberId,
      })
      .from(forwardRules)
      .where(sql`${forwardRules.forwardGroupRuleId} IS NOT NULL AND ${forwardRules.forwardGroupRuleId} IN (${sql.join(ruleIds.map(id => sql`${id}`), sql`, `)}) AND ${forwardRules.pendingDelete} = ${sqlBool(false)}`)
    : [];
  const latencyGroupModeById = await getForwardGroupModeMap((childLatencyRows as any[]).map((row: any) => Number(row.groupId || 0)));
  const parentChainChildren = new Map<number, number[]>();
  const parentFailoverChildren = new Map<number, number[]>();
  const parentFailoverChildRows = new Map<number, ForwardGroupLatencyChildRow[]>();
  const parentByChildRule = new Map<number, number>();
  const chainParentRuleIds = new Set<number>();
  for (const row of childLatencyRows as any[]) {
    const childId = Number(row.id);
    const parentId = Number(row.parentId);
    const groupId = Number(row.groupId || 0);
    const memberId = Number(row.memberId || 0);
    if (childId <= 0 || parentId <= 0) continue;
    if (latencyGroupModeById.get(groupId) === "chain") {
      chainParentRuleIds.add(parentId);
      const children = parentChainChildren.get(parentId) || [];
      children.push(childId);
      parentChainChildren.set(parentId, children);
      continue;
    }
    parentByChildRule.set(childId, parentId);
    const children = parentFailoverChildren.get(parentId) || [];
    children.push(childId);
    parentFailoverChildren.set(parentId, children);
    const childRows = parentFailoverChildRows.get(parentId) || [];
    childRows.push({ id: childId, groupId, memberId });
    parentFailoverChildRows.set(parentId, childRows);
  }
  const latencyRuleIds = Array.from(new Set([
    ...ruleIds,
    ...Array.from(parentByChildRule.keys()),
    ...Array.from(parentChainChildren.values()).flat(),
  ]));
  const q = quoteIdentifier;
  const latestRows = await queryLatestHistoryRows("tcping_stats", "ruleId", latencyRuleIds, { orderByTime: true });
  latestRows.sort((a, b) => Number(b.recordedAt) - Number(a.recordedAt));
  const latestByRule = new Map<number, any>();
  for (const row of latestRows as any[]) {
    row.isTimeout = rowBool(row.isTimeout);
    row.recordedAt = rowDate(row.recordedAt);
    const rowRuleId = Number(row.ruleId);
    const parentId = parentByChildRule.get(rowRuleId) || 0;
    if (!parentId && parentFailoverChildren.has(rowRuleId)) continue;
    if (parentId && parentFailoverChildren.has(parentId)) continue;
    const ruleId = parentId || rowRuleId;
    if (!latestByRule.has(ruleId)) latestByRule.set(ruleId, row);
  }
  const latestByRawRule = new Map<number, any>();
  for (const row of latestRows as any[]) {
    const rowRuleId = Number(row.ruleId);
    if (!latestByRawRule.has(rowRuleId)) latestByRawRule.set(rowRuleId, row);
  }
  const failoverGroupIds = Array.from(new Set(Array.from(parentFailoverChildRows.values())
    .flat()
    .map((row) => row.groupId)
    .filter((id) => Number.isInteger(id) && id > 0)));
  const [activeMemberByGroup, firstMemberByGroup] = await Promise.all([
    getActiveMemberByGroup(failoverGroupIds),
    getFirstEnabledMemberByGroup(failoverGroupIds),
  ]);
  for (const [parentId, childRows] of parentFailoverChildRows.entries()) {
    const groupId = Number(childRows.find((row) => row.groupId > 0)?.groupId || 0);
    const preferredMemberIds = Array.from(new Set([
      Number(activeMemberByGroup.get(groupId) || 0),
      Number(firstMemberByGroup.get(groupId)?.id || 0),
    ].filter((id) => Number.isInteger(id) && id > 0)));
    const selectedChild = selectPreferredForwardGroupLatencyChild(
      childRows,
      preferredMemberIds,
      (row) => latestByRawRule.has(row.id),
    );
    const latest = selectedChild ? latestByRawRule.get(selectedChild.id) : null;
    if (latest) {
      latestByRule.set(parentId, {
        ruleId: parentId,
        latencyMs: latest.isTimeout || latest.latencyMs === null || latest.latencyMs === undefined ? null : Number(latest.latencyMs),
        isTimeout: !!latest.isTimeout,
        recordedAt: latest.recordedAt,
      });
    } else {
      latestByRule.delete(parentId);
    }
  }
  for (const [parentId, childIds] of parentChainChildren.entries()) {
    let latencySum = 0;
    let recordedAt: Date | null = null;
    let isTimeout = childIds.length === 0;
    let hasLatency = false;
    for (const childId of childIds) {
      const latest = latestByRawRule.get(childId);
      if (!latest) {
        isTimeout = true;
        continue;
      }
      if (!recordedAt || new Date(latest.recordedAt).getTime() > new Date(recordedAt).getTime()) {
        recordedAt = latest.recordedAt;
      }
      if (latest.isTimeout || latest.latencyMs === null || latest.latencyMs === undefined) {
        isTimeout = true;
        continue;
      }
      latencySum += Number(latest.latencyMs) || 0;
      hasLatency = true;
    }
    latestByRule.set(parentId, {
      ruleId: parentId,
      latencyMs: !isTimeout && hasLatency ? latencySum : null,
      isTimeout,
      recordedAt,
    });
  }
  const chainParentIds = Array.from(chainParentRuleIds);
  const latestChainTestRows = chainParentIds.length > 0
    ? await queryRaw<any>(
      `SELECT ft.${q("ruleId")} AS ${q("ruleId")},
              ft.${q("latencyMs")} AS ${q("latencyMs")},
              ft.${q("status")} AS ${q("status")},
              ft.${q("updatedAt")} AS ${q("updatedAt")},
              ft.${q("createdAt")} AS ${q("createdAt")}
         FROM ${q("forward_tests")} ft
         INNER JOIN (
           SELECT ${q("ruleId")}, MAX(${q("updatedAt")}) AS ${q("updatedAt")}
             FROM ${q("forward_tests")}
            WHERE ${q("ruleId")} IN (${chainParentIds.map(() => "?").join(",")})
              AND ${q("status")} IN ('success', 'failed', 'timeout')
            GROUP BY ${q("ruleId")}
         ) latest ON latest.${q("ruleId")} = ft.${q("ruleId")} AND latest.${q("updatedAt")} = ft.${q("updatedAt")}
        ORDER BY ft.${q("updatedAt")} DESC, CASE WHEN ft.${q("message")} LIKE '%forward-chain-hop-summary%' THEN 0 ELSE 1 END, ft.${q("createdAt")} DESC`,
      chainParentIds,
    )
    : [];
  for (const row of latestChainTestRows as any[]) {
    const ruleId = Number(row.ruleId);
    if (!chainParentRuleIds.has(ruleId) || latestByRule.get(ruleId)?.source === "forward_test") continue;
    const status = String(row.status || "").toLowerCase();
    const candidate = {
      ruleId,
      latencyMs: status === "success" && row.latencyMs !== null && row.latencyMs !== undefined ? Number(row.latencyMs) : null,
      isTimeout: status !== "success",
      recordedAt: rowDate(row.updatedAt || row.createdAt),
      source: "forward_test",
    };
    if (shouldUseLatencyCandidate(latestByRule.get(ruleId), candidate)) {
      latestByRule.set(ruleId, candidate);
    }
  }
  const tunnelRuleIdsForTests = Array.from(tunnelRuleIds);
  const latestTunnelTestRows = tunnelRuleIdsForTests.length > 0
    ? await queryRaw<any>(
      `SELECT ft.${q("ruleId")} AS ${q("ruleId")},
              ft.${q("latencyMs")} AS ${q("latencyMs")},
              ft.${q("status")} AS ${q("status")},
              ft.${q("updatedAt")} AS ${q("updatedAt")},
              ft.${q("createdAt")} AS ${q("createdAt")}
         FROM ${q("forward_tests")} ft
         INNER JOIN (
           SELECT ${q("ruleId")}, MAX(${q("updatedAt")}) AS ${q("updatedAt")}
             FROM ${q("forward_tests")}
            WHERE ${q("ruleId")} IN (${tunnelRuleIdsForTests.map(() => "?").join(",")})
              AND ${q("status")} IN ('success', 'failed', 'timeout')
              AND ${q("message")} LIKE '%"kind":"forward-via-tunnel"%'
            GROUP BY ${q("ruleId")}
         ) latest ON latest.${q("ruleId")} = ft.${q("ruleId")} AND latest.${q("updatedAt")} = ft.${q("updatedAt")}
        WHERE ft.${q("status")} IN ('success', 'failed', 'timeout')
          AND ft.${q("message")} LIKE '%"kind":"forward-via-tunnel"%'
        ORDER BY ft.${q("updatedAt")} DESC, ft.${q("createdAt")} DESC`,
      tunnelRuleIdsForTests,
    )
    : [];
  for (const row of latestTunnelTestRows as any[]) {
    const ruleId = Number(row.ruleId);
    if (!tunnelRuleIds.has(ruleId) || latestByRule.get(ruleId)?.source === "forward_test") continue;
    const status = String(row.status || "").toLowerCase();
    const candidate = {
      ruleId,
      latencyMs: status === "success" && row.latencyMs !== null && row.latencyMs !== undefined ? Number(row.latencyMs) : null,
      isTimeout: status !== "success",
      recordedAt: rowDate(row.updatedAt || row.createdAt),
      source: "forward_test",
    };
    if (shouldUseLatencyCandidate(latestByRule.get(ruleId), candidate)) {
      latestByRule.set(ruleId, candidate);
    }
  }
  return result.map((item) => {
    const latest = latestByRule.get(item.ruleId);
    return {
      ...item,
      latestLatencyMs: latest && latest.isTimeout ? null : latest?.latencyMs ?? null,
      latestLatencyIsTimeout: !!latest?.isTimeout,
      latestLatencyAt: latest?.recordedAt ?? null,
    };
  });
}

/** Aggregate traffic series for one rule by time bucket. */
export async function getTrafficSeriesByRule(
  ruleId: number,
  opts: { bucketMinutes?: number; since?: Date } = {}
) {
  const db = await getDb();
  if (!db) return [] as Array<{ bucket: Date; bytesIn: number; bytesOut: number; connections: number }>;
  const bucket = clampPositiveInt(opts.bucketMinutes, 1, 60);
  const since = opts.since ?? new Date(Date.now() - 60 * 60 * 1000);
  const rule = await getRuleWithCreatedAt(ruleId);
  const effectiveSince = rule?.createdAt && rule.createdAt > since ? rule.createdAt : since;
  const sinceSec = Math.floor(effectiveSince.getTime() / 1000);
  const bucketSec = bucket * 60;
  const { queryRuleIds } = await expandTrafficQueryRuleIds([ruleId]);
  const effectiveRuleIds = queryRuleIds.length > 0 ? queryRuleIds : [ruleId];

  const q = quoteIdentifier;
  const useBuckets = bucket === TRAFFIC_BUCKET_MINUTES && await trafficBucketsReady() && canUseTrafficBuckets(since);
  const bucketRows = useBuckets
    ? await queryRaw<{ bucket: number; bytesIn: number; bytesOut: number; connections: number }>(
      `SELECT b.${q("bucketStart")} AS ${q("bucket")},
              COALESCE(SUM(b.${q("bytesIn")}), 0) AS ${q("bytesIn")},
              COALESCE(SUM(b.${q("bytesOut")}), 0) AS ${q("bytesOut")},
              COALESCE(SUM(b.${q("connections")}), 0) AS ${q("connections")}
         FROM ${q("traffic_stat_buckets")} b
        WHERE b.${q("bucketMinutes")} = ?
          AND b.${q("ruleId")} IN (${effectiveRuleIds.map(() => "?").join(",")})
          AND b.${q("bucketStart")} >= ?
        GROUP BY b.${q("bucketStart")}
        ORDER BY b.${q("bucketStart")} ASC`,
      [TRAFFIC_BUCKET_MINUTES, ...effectiveRuleIds, bucketStartFor(sinceSec)],
    ).catch(() => null)
    : null;
  const rows = bucketRows && bucketRows.length > 0 ? bucketRows : await queryRaw<{ bucket: number; bytesIn: number; bytesOut: number; connections: number }>(
      `SELECT ${bucketExprSql("ts", bucketSec)} AS ${q("bucket")},
              COALESCE(SUM(ts.${q("bytesIn")}), 0) AS ${q("bytesIn")},
              COALESCE(SUM(ts.${q("bytesOut")}), 0) AS ${q("bytesOut")},
              COALESCE(SUM(ts.${q("connections")}), 0) AS ${q("connections")}
         FROM ${q("traffic_stats")} ts
        WHERE ts.${q("ruleId")} IN (${effectiveRuleIds.map(() => "?").join(",")})
          AND ts.${q("recordedAt")} >= ?
        GROUP BY ${bucketExprSql("ts", bucketSec)}
        ORDER BY ${q("bucket")} ASC`,
      [...effectiveRuleIds, sinceSec],
    );

  return rows.map((r: any) => ({
    bucket: new Date(Number(r.bucket) * 1000),
    bytesIn: Number(r.bytesIn) || 0,
    bytesOut: Number(r.bytesOut) || 0,
    connections: Number(r.connections) || 0,
  })).filter((r: { bucket: Date }) => r.bucket.getTime() / 1000 >= sinceSec);
}

/** Aggregate global traffic trend by time bucket for the dashboard. */
export async function getGlobalTrafficSeries(opts: { bucketMinutes?: number; since?: Date; userId?: number } = {}) {
  const db = await getDb();
  if (!db) return [] as Array<{ bucket: Date; bytesIn: number; bytesOut: number }>;
  const bucket = clampPositiveInt(opts.bucketMinutes, 5, 60);
  const since = opts.since ?? new Date(Date.now() - 24 * 60 * 60 * 1000);
  const bucketSec = bucket * 60;
  const sinceSec = epochSeconds(since);
  const nowSec = epochSeconds(nowDate());
  const startBucketSec = Math.floor(sinceSec / bucketSec) * bucketSec;
  const endBucketSec = Math.floor(nowSec / bucketSec) * bucketSec;
  const q = quoteIdentifier;
  const trafficTable = q("traffic_stats");
  const rulesTable = q("forward_rules");
  const userRawSource = scopedTrafficSource("traffic_stats", "ts", opts.userId);
  const userBucketSource = scopedTrafficSource("traffic_stat_buckets", "b", opts.userId, true);
  const canUseBuckets = bucket === TRAFFIC_BUCKET_MINUTES && await trafficBucketsReady() && canUseTrafficBuckets(since);
  const bucketRows = canUseBuckets
    ? await queryRaw<{ bucket: number; bytesIn: number; bytesOut: number }>(
      `SELECT b.${q("bucketStart")} AS ${q("bucket")},
              COALESCE(SUM(b.${q("bytesIn")}), 0) AS ${q("bytesIn")},
              COALESCE(SUM(b.${q("bytesOut")}), 0) AS ${q("bytesOut")}
       FROM ${userBucketSource.sql}
       ${opts.userId ? `LEFT JOIN ${rulesTable} fr ON fr.${q("id")} = b.${q("ruleId")}
       ${managedParentRuleJoin("fr")}` : ""}
      WHERE b.${q("bucketMinutes")} = ?
        AND b.${q("bucketStart")} >= ?
          ${opts.userId ? `AND COALESCE(parent.${q("userId")}, fr.${q("userId")}, b.${q("userId")}) = ?` : ""}
        GROUP BY b.${q("bucketStart")}
        ORDER BY b.${q("bucketStart")} ASC`,
      [...userBucketSource.params, ...(opts.userId ? [TRAFFIC_BUCKET_MINUTES, startBucketSec, opts.userId] : [TRAFFIC_BUCKET_MINUTES, startBucketSec])],
    ).catch(() => null)
    : null;
  const rows = bucketRows && bucketRows.length > 0 ? bucketRows : (opts.userId
    ? await queryRaw<{ bucket: number; bytesIn: number; bytesOut: number }>(
        `SELECT ${bucketExprSql("ts", bucketSec)} AS ${q("bucket")},
                COALESCE(SUM(ts.${q("bytesIn")}), 0) AS ${q("bytesIn")},
                COALESCE(SUM(ts.${q("bytesOut")}), 0) AS ${q("bytesOut")}
           FROM ${userRawSource.sql}
           INNER JOIN ${rulesTable} fr ON fr.${q("id")} = ts.${q("ruleId")}
           ${managedParentRuleJoin("fr")}
          WHERE ts.${q("recordedAt")} >= ? AND COALESCE(parent.${q("userId")}, fr.${q("userId")}) = ?
          GROUP BY ${bucketExprSql("ts", bucketSec)}
          ORDER BY ${q("bucket")} ASC`,
        [...userRawSource.params, sinceSec, opts.userId],
      )
    : await queryRaw<{ bucket: number; bytesIn: number; bytesOut: number }>(
        `SELECT ${bucketExprSql("ts", bucketSec)} AS ${q("bucket")},
                COALESCE(SUM(ts.${q("bytesIn")}), 0) AS ${q("bytesIn")},
                COALESCE(SUM(ts.${q("bytesOut")}), 0) AS ${q("bytesOut")}
           FROM ${trafficTable} ts
          WHERE ts.${q("recordedAt")} >= ?
          GROUP BY ${bucketExprSql("ts", bucketSec)}
          ORDER BY ${q("bucket")} ASC`,
        [sinceSec],
      ));

  if (rows.length === 0) return [];

  const byBucket = new Map<number, { bytesIn: number; bytesOut: number }>();
  for (const row of rows as any[]) {
    const bucketValue = Number(row.bucket);
    if (!Number.isFinite(bucketValue)) continue;
    byBucket.set(bucketValue, {
      bytesIn: Number(row.bytesIn) || 0,
      bytesOut: Number(row.bytesOut) || 0,
    });
  }

  const result: Array<{ bucket: Date; bytesIn: number; bytesOut: number }> = [];
  for (let bucketValue = startBucketSec; bucketValue <= endBucketSec; bucketValue += bucketSec) {
    const point = byBucket.get(bucketValue);
    result.push({
      bucket: new Date(bucketValue * 1000),
      bytesIn: point?.bytesIn ?? 0,
      bytesOut: point?.bytesOut ?? 0,
    });
  }
  return result;
}

// ==================== TCPing Stats ====================

export async function insertTcpingStat(stat: InsertTcpingStat) {
  const db = await getDb();
  if (!db) return;
  await db.insert(tcpingStats).values(withProbeCounts(stat) as InsertTcpingStat);
}

export async function insertTcpingStats(stats: InsertTcpingStat[]) {
  const db = await getDb();
  if (!db) return;
  if (stats.length === 0) return;
  await db.insert(tcpingStats).values(stats.map((stat) => withProbeCounts(stat)) as InsertTcpingStat[]);
}

/** Refresh incomplete automatic details without inventing a latency/history row. */
export async function updateTunnelAutoProbeMessage(tunnelId: number, message: string) {
  const db = await getDb();
  if (!db) return;
  // Use the same atomic guard as periodic samples: never overwrite a manual
  // probe that was queued while this automatic report was being processed.
  await db.update(tunnels).set({ lastTestMessage: message }).where(and(
    eq(tunnels.id, tunnelId),
    or(isNull(tunnels.lastTestStatus), notInArray(tunnels.lastTestStatus, ["pending", "running"])),
  ));
}

/** Insert a tunnel latency sample and update latest tunnel test state. */
export async function insertTunnelLatencyStat(
  stat: InsertTunnelLatencyStat,
  options: { message?: string | null; preserveMessage?: boolean; updateTunnel?: boolean } = {},
) {
  const db = await getDb();
  if (!db) return;
  const normalizedStat = withProbeCounts(stat) as InsertTunnelLatencyStat;
  await db.insert(tunnelLatencyStats).values(normalizedStat);
  const seriesKey = String((stat as any).seriesKey || "").trim().toLowerCase();
  if (!seriesKey || seriesKey === "total") notifyTunnelLatencyRefresh(stat.tunnelId);
  if (options.updateTunnel === false) return;
  // Use the normalized counters for the live tunnel status as well as for the
  // stored row. Otherwise an explicit 0/N sample could be persisted as a
  // timeout while the tunnel summary was still updated to "success".
  const status = normalizedStat.isTimeout ? "failed" : "success";
  const now = nowDate();
  const updates: any = {
    lastLatencyMs: normalizedStat.isTimeout ? null : (normalizedStat.latencyMs ?? null),
    lastTestStatus: status,
    lastTestAt: now,
    updatedAt: now,
  };
  if (options.message !== undefined) {
    updates.lastTestMessage = options.message;
  } else if (!options.preserveMessage) {
    updates.lastTestMessage = null;
  }
  // Periodic health samples remain in history, but cannot complete a manual
  // batch or leave its pending details attached to a periodic "success".
  await db.update(tunnels).set(updates).where(and(
    eq(tunnels.id, stat.tunnelId),
    ...(options.preserveMessage ? [or(isNull(tunnels.lastTestStatus), notInArray(tunnels.lastTestStatus, ["pending", "running"]))] : []),
  ));
}

export async function getLatestTunnelLatencies(tunnelIds: number[]) {
  const db = await getDb();
  const ids = Array.from(new Set(tunnelIds
    .map((id) => Number(id))
    .filter((id) => Number.isFinite(id) && id > 0)));
  if (!db || ids.length === 0) {
    return new Map<number, { latencyMs: number | null; isTimeout: boolean; recordedAt: Date }>();
  }
  const q = quoteIdentifier;
  const rows = await queryRaw<{ tunnelId: number; latencyMs: number | null; isTimeout: unknown; probeCount: unknown; probeSuccesses: unknown; recordedAt: unknown; seriesKey: string | null }>(
    `SELECT s.${q("tunnelId")} AS ${q("tunnelId")},
            s.${q("latencyMs")} AS ${q("latencyMs")},
            s.${q("isTimeout")} AS ${q("isTimeout")},
            s.${q("probeCount")} AS ${q("probeCount")},
            s.${q("probeSuccesses")} AS ${q("probeSuccesses")},
            s.${q("recordedAt")} AS ${q("recordedAt")},
            s.${q("seriesKey")} AS ${q("seriesKey")}
       FROM ${q("tunnel_latency_stats")} s
       INNER JOIN (
         SELECT ${q("tunnelId")},
                MAX(CASE WHEN ${q("seriesKey")} IS NULL OR ${q("seriesKey")} = '' OR ${q("seriesKey")} = 'total' THEN ${q("id")} ELSE NULL END) AS ${q("id")}
           FROM ${q("tunnel_latency_stats")}
          WHERE ${q("tunnelId")} IN (${ids.map(() => "?").join(",")})
          GROUP BY ${q("tunnelId")}
       ) latest ON latest.${q("tunnelId")} = s.${q("tunnelId")} AND latest.${q("id")} = s.${q("id")}`,
    ids,
  );
  const latest = new Map<number, { latencyMs: number | null; isTimeout: boolean; probeCount: number; probeSuccesses: number; recordedAt: Date }>();
  for (const row of rows) {
    latest.set(Number(row.tunnelId), {
      latencyMs: row.latencyMs === null || row.latencyMs === undefined ? null : Number(row.latencyMs),
      isTimeout: rowBool(row.isTimeout),
      ...mappedProbeCounts(row),
      recordedAt: rowDate(row.recordedAt),
    });
  }
  return latest;
}

function normalizeTunnelLatencySeriesKey(value: unknown) {
  const key = String(value || "").trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return key || "total";
}

function tunnelLatencySeriesSortRank(key: string) {
  if (key === "total") return [0, 0];
  if (key === "primary") return [1, 0];
  const match = key.match(/^exit-(\d+)$/);
  if (match) return [2, Number(match[1]) || 0];
  return [3, 0];
}

export async function getLatestTunnelLatencySeries(tunnelIds: number[]) {
  const db = await getDb();
  const ids = Array.from(new Set(tunnelIds
    .map((id) => Number(id))
    .filter((id) => Number.isFinite(id) && id > 0)));
  if (!db || ids.length === 0) {
    return new Map<number, Array<{ seriesKey: string; seriesLabel: string | null; latencyMs: number | null; isTimeout: boolean; recordedAt: Date }>>();
  }
  const q = quoteIdentifier;
  const seriesExpr = `COALESCE(NULLIF(s.${q("seriesKey")}, ''), 'total')`;
  const rows = await queryRaw<{ tunnelId: number; seriesKey: string | null; seriesLabel: string | null; latencyMs: number | null; isTimeout: unknown; probeCount: unknown; probeSuccesses: unknown; recordedAt: unknown }>(
    `SELECT s.${q("tunnelId")} AS ${q("tunnelId")},
            ${seriesExpr} AS ${q("seriesKey")},
            s.${q("seriesLabel")} AS ${q("seriesLabel")},
            s.${q("latencyMs")} AS ${q("latencyMs")},
            s.${q("isTimeout")} AS ${q("isTimeout")},
            s.${q("probeCount")} AS ${q("probeCount")},
            s.${q("probeSuccesses")} AS ${q("probeSuccesses")},
            s.${q("recordedAt")} AS ${q("recordedAt")}
       FROM ${q("tunnel_latency_stats")} s
       INNER JOIN (
         SELECT ${q("tunnelId")},
                COALESCE(NULLIF(${q("seriesKey")}, ''), 'total') AS ${q("seriesKey")},
                MAX(${q("id")}) AS ${q("id")}
           FROM ${q("tunnel_latency_stats")}
          WHERE ${q("tunnelId")} IN (${ids.map(() => "?").join(",")})
          GROUP BY ${q("tunnelId")}, COALESCE(NULLIF(${q("seriesKey")}, ''), 'total')
       ) latest ON latest.${q("tunnelId")} = s.${q("tunnelId")} AND latest.${q("id")} = s.${q("id")}` ,
    ids,
  );
  const grouped = new Map<number, Array<{ seriesKey: string; seriesLabel: string | null; latencyMs: number | null; isTimeout: boolean; probeCount: number; probeSuccesses: number; recordedAt: Date }>>();
  for (const row of rows) {
    const tunnelId = Number(row.tunnelId);
    if (!Number.isFinite(tunnelId) || tunnelId <= 0) continue;
    const seriesKey = normalizeTunnelLatencySeriesKey(row.seriesKey);
    const series = grouped.get(tunnelId) || [];
    series.push({
      seriesKey,
      seriesLabel: row.seriesLabel ? String(row.seriesLabel) : null,
      latencyMs: row.latencyMs === null || row.latencyMs === undefined ? null : Number(row.latencyMs),
      isTimeout: rowBool(row.isTimeout),
      ...mappedProbeCounts(row),
      recordedAt: rowDate(row.recordedAt),
    });
    grouped.set(tunnelId, series);
  }
  for (const series of grouped.values()) {
    series.sort((a, b) => {
      const [rankA, tieA] = tunnelLatencySeriesSortRank(a.seriesKey);
      const [rankB, tieB] = tunnelLatencySeriesSortRank(b.seriesKey);
      if (rankA !== rankB) return rankA - rankB;
      if (tieA !== tieB) return tieA - tieB;
      return a.seriesKey.localeCompare(b.seriesKey, "en");
    });
  }
  return grouped;
}

export async function getTunnelLatencyBranchSeriesForTotal(tunnelId: number, totalId: number) {
  const db = await getDb();
  const normalizedTunnelId = Number(tunnelId);
  const normalizedTotalId = Number(totalId);
  if (
    !db
    || !Number.isInteger(normalizedTunnelId)
    || normalizedTunnelId <= 0
    || !Number.isInteger(normalizedTotalId)
    || normalizedTotalId <= 0
  ) {
    return [] as Array<{ seriesKey: string; seriesLabel: string | null; latencyMs: number | null; isTimeout: boolean; recordedAt: Date }>;
  }
  const q = quoteIdentifier;
  const totalSeries = `(s.${q("seriesKey")} IS NULL OR s.${q("seriesKey")} = '' OR s.${q("seriesKey")} = 'total')`;
  const previousTotalSeries = `(previous.${q("seriesKey")} IS NULL OR previous.${q("seriesKey")} = '' OR previous.${q("seriesKey")} = 'total')`;
  const rows = await queryRaw<{ seriesKey: string | null; seriesLabel: string | null; latencyMs: number | null; isTimeout: unknown; probeCount: unknown; probeSuccesses: unknown; recordedAt: unknown }>(
    `SELECT s.${q("seriesKey")} AS ${q("seriesKey")},
            s.${q("seriesLabel")} AS ${q("seriesLabel")},
            s.${q("latencyMs")} AS ${q("latencyMs")},
            s.${q("isTimeout")} AS ${q("isTimeout")},
            s.${q("probeCount")} AS ${q("probeCount")},
            s.${q("probeSuccesses")} AS ${q("probeSuccesses")},
            s.${q("recordedAt")} AS ${q("recordedAt")}
       FROM ${q("tunnel_latency_stats")} s
      WHERE s.${q("tunnelId")} = ?
        AND s.${q("id")} > COALESCE((
          SELECT MAX(previous.${q("id")})
            FROM ${q("tunnel_latency_stats")} previous
           WHERE previous.${q("tunnelId")} = ?
             AND previous.${q("id")} < ?
             AND ${previousTotalSeries}
        ), 0)
        AND s.${q("id")} < ?
        AND NOT ${totalSeries}
        AND EXISTS (
          SELECT 1
            FROM ${q("tunnel_latency_stats")} current_total
           WHERE current_total.${q("id")} = ?
             AND current_total.${q("tunnelId")} = ?
             AND (current_total.${q("seriesKey")} IS NULL OR current_total.${q("seriesKey")} = '' OR current_total.${q("seriesKey")} = 'total')
        )
      ORDER BY s.${q("id")} ASC`,
    [normalizedTunnelId, normalizedTunnelId, normalizedTotalId, normalizedTotalId, normalizedTotalId, normalizedTunnelId],
  );
  return rows.map((row) => ({
    ...mappedProbeCounts(row),
    seriesKey: normalizeTunnelLatencySeriesKey(row.seriesKey),
    seriesLabel: row.seriesLabel ? String(row.seriesLabel) : null,
    latencyMs: row.latencyMs === null || row.latencyMs === undefined ? null : Number(row.latencyMs),
    isTimeout: rowBool(row.isTimeout),
    recordedAt: rowDate(row.recordedAt),
  }));
}

export async function getTunnelLatencySeries(
  tunnelId: number,
  opts: { since?: Date; until?: Date; limit?: number; bucketSeconds?: number; dayBoundaries?: Date[]; includeTrend?: boolean } = {}
) {
  const db = await getDb();
  if (!db) return [] as Array<{ latencyMs: number | null; isTimeout: boolean; probeCount: number; probeSuccesses: number; recordedAt: Date; seriesKey: string; seriesLabel: string | null }>;
  const since = opts.since ?? new Date(Date.now() - 24 * 60 * 60 * 1000);
  if (opts.bucketSeconds) {
    const rows = await queryLatencyChartBuckets("tunnel_latency_stats", "tunnelId", [tunnelId], since, opts.bucketSeconds, opts.until, opts.dayBoundaries, opts.includeTrend);
    return rows.reverse().map((row) => ({
      ...mapLatencyChartBucket(row),
      seriesKey: String(row.seriesKey || "total"),
      seriesLabel: row.seriesLabel ? String(row.seriesLabel) : null,
    }));
  }
  const limit = clampPositiveInt(opts.limit, 20_000, 50_000);
  const q = quoteIdentifier;
  const startedAt = Date.now();
  const page = limitOffset(limit);
  const rows = await queryRaw<{ latencyMs: number | null; isTimeout: unknown; probeCount: unknown; probeSuccesses: unknown; recordedAt: unknown; seriesKey: string | null; seriesLabel: string | null }>(
    `SELECT ${q("latencyMs")}, ${q("isTimeout")}, ${q("probeCount")}, ${q("probeSuccesses")}, ${q("recordedAt")}, ${q("seriesKey")}, ${q("seriesLabel")}
       FROM ${q("tunnel_latency_stats")}
      WHERE ${q("tunnelId")} = ? AND ${q("recordedAt")} >= ?
      ORDER BY ${q("recordedAt")} DESC, ${q("id")} DESC
      ${page.sql}`,
    [tunnelId, epochSeconds(since), ...page.params],
  );
  const elapsedMs = Date.now() - startedAt;
  if (elapsedMs > 800) {
    console.warn(`[TunnelLatency] slow tunnel=${tunnelId} rows=${rows.length} elapsedMs=${elapsedMs}`);
  }
  return rows.reverse().map((row) => {
    const key = String(row.seriesKey || "").trim();
    return {
      latencyMs: row.latencyMs === null || row.latencyMs === undefined ? null : Number(row.latencyMs),
      isTimeout: rowBool(row.isTimeout),
      ...mappedProbeCounts(row),
      recordedAt: rowDate(row.recordedAt),
      seriesKey: key || "total",
      seriesLabel: row.seriesLabel ? String(row.seriesLabel) : null,
    };
  });
}

export async function insertForwardGroupLatencyStat(stat: InsertForwardGroupLatencyStat) {
  const db = await getDb();
  if (!db) return;
  await db.insert(forwardGroupLatencyStats).values(withProbeCounts(stat) as InsertForwardGroupLatencyStat);
}

export async function getForwardGroupLatencySeries(
  groupId: number,
  opts: { since?: Date; until?: Date; limit?: number; bucketSeconds?: number; dayBoundaries?: Date[]; includeTrend?: boolean } = {}
) {
  const db = await getDb();
  if (!db) return [] as Array<{ latencyMs: number | null; isTimeout: boolean; probeCount: number; probeSuccesses: number; recordedAt: Date }>;
  const since = opts.since ?? new Date(Date.now() - 24 * 60 * 60 * 1000);
  if (opts.bucketSeconds) {
    const rows = await queryLatencyChartBuckets("forward_group_latency_stats", "groupId", [groupId], since, opts.bucketSeconds, opts.until, opts.dayBoundaries, opts.includeTrend);
    return rows.reverse().map(mapLatencyChartBucket);
  }
  const limit = clampPositiveInt(opts.limit, 2880, 10_000);
  const q = quoteIdentifier;
  const startedAt = Date.now();
  const page = limitOffset(limit);
  const rows = await queryRaw<{ latencyMs: number | null; isTimeout: unknown; probeCount: unknown; probeSuccesses: unknown; recordedAt: unknown }>(
    `SELECT ${q("latencyMs")}, ${q("isTimeout")}, ${q("probeCount")}, ${q("probeSuccesses")}, ${q("recordedAt")}
       FROM ${q("forward_group_latency_stats")}
      WHERE ${q("groupId")} = ? AND ${q("recordedAt")} >= ?
      ORDER BY ${q("recordedAt")} DESC, ${q("id")} DESC
      ${page.sql}`,
    [groupId, epochSeconds(since), ...page.params],
  );
  const elapsedMs = Date.now() - startedAt;
  if (elapsedMs > 800) {
    console.warn(`[ForwardGroupLatency] slow group=${groupId} rows=${rows.length} elapsedMs=${elapsedMs}`);
  }
  return rows.reverse().map((row) => ({
    latencyMs: row.latencyMs === null || row.latencyMs === undefined ? null : Number(row.latencyMs),
    isTimeout: rowBool(row.isTimeout),
    ...mappedProbeCounts(row),
    recordedAt: rowDate(row.recordedAt),
  }));
}

export async function getTcpingSeriesByRule(
  ruleId: number,
  opts: { since?: Date; until?: Date; limit?: number; bucketSeconds?: number; dayBoundaries?: Date[]; includeTrend?: boolean } = {}
) {
  const db = await getDb();
  if (!db) return [] as Array<{ latencyMs: number | null; isTimeout: boolean; probeCount: number; probeSuccesses: number; recordedAt: Date }>;
  const since = opts.since ?? new Date(Date.now() - 24 * 60 * 60 * 1000);
  const limit = clampPositiveInt(opts.limit, 2880, 10_000); // 24h * 120 per hour max
  const q = quoteIdentifier;
  let seriesRuleId = ruleId;
  const chainGroupId = await getChainGroupIdForTemplateRule(ruleId);
  if (chainGroupId) {
    const groupSeries = await getForwardGroupLatencySeries(chainGroupId, { since, until: opts.until, limit, bucketSeconds: opts.bucketSeconds, dayBoundaries: opts.dayBoundaries, includeTrend: opts.includeTrend });
    if (groupSeries.length > 0) return groupSeries;
  }
  const childRows = await db
    .select({
      id: forwardRules.id,
      groupId: forwardRules.forwardGroupId,
      parentId: forwardRules.forwardGroupRuleId,
      memberId: forwardRules.forwardGroupMemberId,
    })
    .from(forwardRules)
    .where(and(eq(forwardRules.forwardGroupRuleId, ruleId), eq(forwardRules.pendingDelete, false)))
    .orderBy(asc(forwardRules.id));
  if (childRows.length > 0) {
    const groupModeById = await getForwardGroupModeMap((childRows as any[]).map((row: any) => Number(row.groupId || 0)));
    const chainChildren = (childRows as any[]).filter((row: any) => groupModeById.get(Number(row.groupId || 0)) === "chain");
    if (chainChildren.length > 0) {
      const childIds = chainChildren.map((row: any) => Number(row.id)).filter((id: number) => id > 0);
      const page = limitOffset(Math.max(limit * childIds.length, limit));
      const rawRows = opts.bucketSeconds
        ? (await queryLatencyChartBuckets("tcping_stats", "ruleId", childIds, since, opts.bucketSeconds, opts.until, opts.dayBoundaries, opts.includeTrend))
          .map((row) => ({ ...row, isTimeout: Number(row.probeSuccesses) <= 0 }))
        : await queryRaw<any>(
        `SELECT ${q("ruleId")}, ${q("latencyMs")}, ${q("isTimeout")}, ${q("probeCount")}, ${q("probeSuccesses")}, ${q("recordedAt")}
           FROM ${q("tcping_stats")}
         WHERE ${q("ruleId")} IN (${childIds.map(() => "?").join(",")})
           AND ${q("recordedAt")} >= ?
          ORDER BY ${q("recordedAt")} DESC, ${q("id")} DESC
          ${page.sql}`,
        [...childIds, epochSeconds(since), ...page.params],
      );
      const bucketMs = opts.bucketSeconds ? opts.bucketSeconds * 1000 : 30_000;
      const byBucket = new Map<number, {
        latencyMs: number;
        timeoutCount: number;
        count: number;
        probeCount: number;
        probeSuccesses: number;
        recordedAt: Date;
        minLatencyMs: number | null;
        maxLatencyMs: number | null;
        dayStart?: number;
      }>();
      for (const row of (rawRows as any[]).reverse()) {
        const at = rowDate(row.recordedAt);
        const key = opts.bucketSeconds ? Number(row.bucketStart) * 1000 : Math.floor(at.getTime() / bucketMs) * bucketMs;
        const prev = byBucket.get(key) || {
          latencyMs: 0,
          timeoutCount: 0,
          count: 0,
          probeCount: 0,
          probeSuccesses: 0,
          recordedAt: at,
          minLatencyMs: null,
          maxLatencyMs: null,
          dayStart: row.dayStart == null ? undefined : Number(row.dayStart) * 1000,
        };
        // Child rows may represent a multi-packet ping. Preserve those
        // counters while retaining the historical chain latency aggregation.
        const rawProbeCount = Number(row.probeCount);
        const probeCount = Number.isSafeInteger(rawProbeCount) && rawProbeCount >= 1 && rawProbeCount <= (opts.bucketSeconds ? 1_000_000_000 : 1024)
          ? rawProbeCount
          : 1;
        const rawProbeSuccesses = Number(row.probeSuccesses);
        let probeSuccesses = Number.isInteger(rawProbeSuccesses)
          ? Math.max(0, Math.min(probeCount, rawProbeSuccesses))
          : (rowBool(row.isTimeout) ? 0 : probeCount);
        // Rows written before the counters existed (or by an older panel
        // after the columns were added) have a zero success default while
        // still carrying isTimeout=false. Treat those as one successful
        // sample for backwards compatibility.
        if (!rowBool(row.isTimeout) && probeSuccesses === 0) probeSuccesses = probeCount;
        prev.probeCount += probeCount;
        prev.probeSuccesses += probeSuccesses;
        if (probeSuccesses <= 0 || row.latencyMs === null || row.latencyMs === undefined) {
          prev.timeoutCount += probeCount;
        } else {
          prev.latencyMs += Number(row.latencyMs) || 0;
          prev.minLatencyMs = (prev.minLatencyMs ?? 0) + Number(row.minLatencyMs ?? row.latencyMs);
          prev.maxLatencyMs = (prev.maxLatencyMs ?? 0) + Number(row.maxLatencyMs ?? row.latencyMs);
        }
        prev.count += 1;
        if (at.getTime() > new Date(prev.recordedAt).getTime()) prev.recordedAt = at;
        byBucket.set(key, prev);
      }
      return Array.from(byBucket.entries())
        .sort((a, b) => a[0] - b[0])
        .slice(-limit)
        .map(([key, bucket]) => {
          // A bucket is a timeout only when every represented packet failed.
          // Partial packet loss must remain a valid latency sample so the
          // chart can calculate a non-zero loss rate from the counters.
          // A child that did not report in this bucket is retained as one
          // failed attempt, matching the pre-counter chain semantics.
          const missingChildAttempts = Math.max(0, childIds.length - bucket.count);
          const totalProbeCount = Math.max(1, bucket.probeCount + missingChildAttempts);
          const probeSuccesses = Math.max(0, Math.min(totalProbeCount, bucket.probeSuccesses));
          const isTimeout = probeSuccesses <= 0;
          return {
            latencyMs: isTimeout ? null : bucket.latencyMs,
            isTimeout,
            probeCount: totalProbeCount,
            probeSuccesses,
            recordedAt: bucket.recordedAt,
            dayStart: opts.dayBoundaries ? bucket.dayStart ?? Number(key) : undefined,
            minLatencyMs: bucket.minLatencyMs,
            maxLatencyMs: bucket.maxLatencyMs,
          };
        });
    }
    const nonChainChildren = (childRows as any[])
      .map((row: any) => ({
        id: Number(row.id || 0),
        groupId: Number(row.groupId || 0),
        memberId: Number(row.memberId || 0),
      }))
      .filter((row: ForwardGroupLatencyChildRow) => row.id > 0 && groupModeById.get(row.groupId) !== "chain");
    if (nonChainChildren.length > 0) {
      const groupId = Number(nonChainChildren[0].groupId || 0);
      const groupChildren = nonChainChildren.filter((row: ForwardGroupLatencyChildRow) => row.groupId === groupId);
      const [activeMemberByGroup, firstMemberByGroup] = await Promise.all([
        getActiveMemberByGroup([groupId]),
        getFirstEnabledMemberByGroup([groupId]),
      ]);
      const selectedChild = selectPreferredForwardGroupLatencyChild(groupChildren, [
        Number(activeMemberByGroup.get(groupId) || 0),
        Number(firstMemberByGroup.get(groupId)?.id || 0),
      ]);
      if (selectedChild) seriesRuleId = selectedChild.id;
    }
  }
  if (opts.bucketSeconds) {
    const rows = await queryLatencyChartBuckets("tcping_stats", "ruleId", [seriesRuleId], since, opts.bucketSeconds, opts.until, opts.dayBoundaries, opts.includeTrend);
    return rows.reverse().map(mapLatencyChartBucket);
  }
  const page = limitOffset(limit);
  const rows = await queryRaw<any>(
    `SELECT ${q("latencyMs")}, ${q("isTimeout")}, ${q("probeCount")}, ${q("probeSuccesses")}, ${q("recordedAt")}
       FROM ${q("tcping_stats")}
      WHERE ${q("ruleId")} = ? AND ${q("recordedAt")} >= ?
      ORDER BY ${q("recordedAt")} DESC, ${q("id")} DESC
      ${page.sql}`,
    [seriesRuleId, epochSeconds(since), ...page.params],
  );
  return rows.reverse().map((row) => ({
    latencyMs: row.latencyMs === null || row.latencyMs === undefined ? null : Number(row.latencyMs),
    isTimeout: rowBool(row.isTimeout),
    ...mappedProbeCounts(row),
    recordedAt: rowDate(row.recordedAt),
  }));
}

/** Aggregate global TCPing latency trend by time bucket. */
export async function getGlobalTcpingSeries(opts: { bucketMinutes?: number; since?: Date; userId?: number } = {}) {
  const db = await getDb();
  if (!db) return [] as Array<{ bucket: Date; avgLatency: number; maxLatency: number; minLatency: number; timeoutCount: number; totalCount: number }>;
  const bucket = clampPositiveInt(opts.bucketMinutes, 1, 60);
  const since = opts.since ?? new Date(Date.now() - 24 * 60 * 60 * 1000);
  const bucketSec = bucket * 60;
  const q = quoteIdentifier;
  const conditions = [`s.${q("recordedAt")} >= ?`];
  const params: any[] = [epochSeconds(since)];
  if (opts.userId) {
    const ruleIds = await getRuleIdsByUser(opts.userId);
    if (ruleIds.length === 0) return [];
    conditions.push(`s.${q("ruleId")} IN (${ruleIds.map(() => "?").join(",")})`);
    params.push(...ruleIds);
  }
  const bucketExpr = bucketExprSql("s", bucketSec);
  const effectiveProbeCount = `CASE WHEN s.${q("probeCount")} BETWEEN 1 AND 1024 THEN s.${q("probeCount")} ELSE 1 END`;
  const effectiveProbeSuccesses = `CASE
      WHEN s.${q("isTimeout")} = ${rawBoolSql(true)}
           AND (s.${q("probeSuccesses")} IS NULL OR s.${q("probeSuccesses")} <= 0) THEN 0
      WHEN s.${q("probeSuccesses")} > 0 THEN
        CASE WHEN s.${q("probeSuccesses")} > (${effectiveProbeCount})
             THEN (${effectiveProbeCount}) ELSE s.${q("probeSuccesses")} END
      WHEN s.${q("isTimeout")} = ${rawBoolSql(true)} THEN 0
      ELSE (${effectiveProbeCount})
    END`;
  const rows = await queryRaw<any>(
    `SELECT ${bucketExpr} AS ${q("bucket")},
            COALESCE(AVG(CASE WHEN (${effectiveProbeSuccesses}) > 0 AND s.${q("latencyMs")} IS NOT NULL THEN s.${q("latencyMs")} END), 0) AS ${q("avgLatency")},
            COALESCE(MAX(CASE WHEN (${effectiveProbeSuccesses}) > 0 AND s.${q("latencyMs")} IS NOT NULL THEN s.${q("latencyMs")} END), 0) AS ${q("maxLatency")},
            COALESCE(MIN(CASE WHEN (${effectiveProbeSuccesses}) > 0 AND s.${q("latencyMs")} IS NOT NULL THEN s.${q("latencyMs")} END), 0) AS ${q("minLatency")},
            SUM((${effectiveProbeCount}) - (${effectiveProbeSuccesses})) AS ${q("timeoutCount")},
            SUM(${effectiveProbeCount}) AS ${q("totalCount")}
       FROM ${q("tcping_stats")} s
      WHERE ${conditions.join(" AND ")}
      GROUP BY ${bucketExpr}
      ORDER BY ${q("bucket")} ASC`,
    params,
  );

  return rows.map((r: any) => ({
    bucket: new Date(Number(r.bucket) * 1000),
    avgLatency: Math.round(Number(r.avgLatency) || 0),
    maxLatency: Number(r.maxLatency) || 0,
    minLatency: Number(r.minLatency) || 0,
    timeoutCount: Number(r.timeoutCount) || 0,
    totalCount: Number(r.totalCount) || 0,
  }));
}

/** Resolve the same active series as the latency chart, without manufacturing
 * failed probes for unreported child rules or reusing cached tunnel samples. */
export async function getTcpingProbeStatisticsByRule(ruleId: number, since: Date, until?: Date) {
  const db = await getDb();
  if (!db) return getProbeCounterStatistics("rule", [], since, until);
  const chainGroupId = await getChainGroupIdForTemplateRule(ruleId);
  if (chainGroupId) return getProbeCounterStatistics("forwardGroup", chainGroupId, since, until);
  const children = await db.select({
    id: forwardRules.id, groupId: forwardRules.forwardGroupId,
    parentId: forwardRules.forwardGroupRuleId, memberId: forwardRules.forwardGroupMemberId,
  }).from(forwardRules).where(and(eq(forwardRules.forwardGroupRuleId, ruleId), eq(forwardRules.pendingDelete, false)))
    .orderBy(asc(forwardRules.id));
  if (!children.length) return getProbeCounterStatistics("rule", ruleId, since, until);
  const modes = await getForwardGroupModeMap(children.map((row: any) => Number(row.groupId || 0)));
  const chain = children.filter((row: any) => modes.get(Number(row.groupId)) === "chain");
  if (chain.length) return getProbeCounterStatistics("forwardGroup", Number(chain[0].groupId), since, until);
  const groupId = Number(children[0].groupId);
  const [active, first] = await Promise.all([getActiveMemberByGroup([groupId]), getFirstEnabledMemberByGroup([groupId])]);
  const selected = selectPreferredForwardGroupLatencyChild(children.map((row: any) => ({
    id: Number(row.id), groupId: Number(row.groupId), memberId: Number(row.memberId),
  })), [Number(active.get(groupId) || 0), Number(first.get(groupId)?.id || 0)]);
  return getProbeCounterStatistics("rule", selected?.id || ruleId, since, until);
}

/** Clean expired TCPing data, keeping the most recent N hours. */
export async function cleanOldTcpingStats(retainHours: number = LATENCY_HISTORY_HOURS) {
  const db = await getDb();
  if (!db) return;
  const cutoff = retentionCutoffSeconds(retainHours);
  await deleteExpiredHistoryRows("tcping_stats", "recordedAt", cutoff);
  await deleteExpiredHistoryRows("forward_group_latency_stats", "recordedAt", cutoff);
  await deleteExpiredHistoryRows("probe_counter_snapshots", "recordedAt", cutoff);
}

export async function cleanOldTunnelLatencyStats(retainHours: number = LATENCY_HISTORY_HOURS) {
  const db = await getDb();
  if (!db) return;
  const cutoff = retentionCutoffSeconds(retainHours);
  await deleteExpiredHistoryRows("tunnel_latency_stats", "recordedAt", cutoff);
}

export type TimedOutForwardTest = {
  id: number;
  ruleId: number;
  hostId: number;
  message: string | null;
  requestMessage?: string | null;
  batchId?: string | null;
  timeoutSeconds?: number;
};

type ActiveForwardTestCandidate = TimedOutForwardTest & {
  status: string;
  createdAt: number;
  updatedAt: number;
  firstDispatchedAt?: number | null;
};

export async function timeoutStaleForwardTests(
  ttlSeconds: number = 60,
  timeoutForTest?: (test: TimedOutForwardTest) => number,
): Promise<TimedOutForwardTest[]> {
  const db = await getDb();
  if (!db) return [];
  const baseTimeoutSeconds = Math.max(1, Math.floor(Number(ttlSeconds) || 60));
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const baseCutoffSec = Math.floor((nowMs - baseTimeoutSeconds * 1000) / 1000);
  const candidates = await queryRaw<ActiveForwardTestCandidate>(
    `SELECT ${quoteIdentifier("id")}, ${quoteIdentifier("ruleId")}, ${quoteIdentifier("hostId")}, ${quoteIdentifier("message")},
            ${quoteIdentifier("requestMessage")}, ${quoteIdentifier("batchId")}, ${quoteIdentifier("firstDispatchedAt")},
            ${quoteIdentifier("status")}, ${quoteIdentifier("createdAt")}, ${quoteIdentifier("updatedAt")}
     FROM ${quoteIdentifier("forward_tests")}
     WHERE (${quoteIdentifier("status")} = 'pending' AND ${quoteIdentifier("createdAt")} < ?)
        OR (${quoteIdentifier("status")} = 'running' AND COALESCE(${quoteIdentifier("firstDispatchedAt")}, ${quoteIdentifier("updatedAt")}) < ?)
        OR (${quoteIdentifier("status")} IN ('pending', 'running') AND ${quoteIdentifier("createdAt")} < ?)`,
    [baseCutoffSec, baseCutoffSec, nowSec - SELF_TEST_MAX_LIFETIME_SECONDS],
  );
  if (candidates.length === 0) return [];

  const timeoutById = new Map<number, number>();
  for (const candidate of candidates) {
    const id = Number(candidate.id);
    if (!Number.isFinite(id) || id <= 0) continue;
    const requestedTimeout = Number(timeoutForTest?.(candidate));
    const effectiveTimeout = Number.isFinite(requestedTimeout) && requestedTimeout > 0
      ? Math.max(baseTimeoutSeconds, Math.floor(requestedTimeout))
      : baseTimeoutSeconds;
    const referenceSec = String(candidate.status) === "running"
      ? Number(candidate.firstDispatchedAt ?? candidate.updatedAt)
      : Number(candidate.createdAt);
    const cutoffSec = Math.floor((nowMs - effectiveTimeout * 1000) / 1000);
    const lifetimeExceeded = Number(candidate.createdAt) < nowSec - SELF_TEST_MAX_LIFETIME_SECONDS;
    if (!lifetimeExceeded && (!Number.isFinite(referenceSec) || referenceSec >= cutoffSec)) continue;
    timeoutById.set(id, effectiveTimeout);
  }
  if (timeoutById.size === 0) return [];

  const kind = getDatabaseKind();
  const messageExpr = kind === "mysql"
    ? "CONCAT('自测超时：Agent 未在', ?, '秒内上报结果，请检查 Agent 是否在线或已升级到最新版本')"
    : "('自测超时：Agent 未在' || ? || '秒内上报结果，请检查 Agent 是否在线或已升级到最新版本')";
  const changedIds: number[] = [];
  for (const [id, effectiveTimeout] of timeoutById.entries()) {
    const cutoffSec = Math.floor((nowMs - effectiveTimeout * 1000) / 1000);
    const info: any = await executeRaw(
      `UPDATE ${quoteIdentifier("forward_tests")}
       SET ${quoteIdentifier("status")} = 'timeout',
           ${quoteIdentifier("message")} = COALESCE(NULLIF(${quoteIdentifier("message")}, ''), ${messageExpr}),
           ${quoteIdentifier("updatedAt")} = ?
       WHERE ${quoteIdentifier("id")} = ?
         AND ((${quoteIdentifier("status")} = 'pending' AND ${quoteIdentifier("createdAt")} < ?)
           OR (${quoteIdentifier("status")} = 'running' AND COALESCE(${quoteIdentifier("firstDispatchedAt")}, ${quoteIdentifier("updatedAt")}) < ?)
           OR (${quoteIdentifier("status")} IN ('pending', 'running') AND ${quoteIdentifier("createdAt")} < ?))`,
      [effectiveTimeout, nowSec, id, cutoffSec, cutoffSec, nowSec - SELF_TEST_MAX_LIFETIME_SECONDS],
    );
    if (rawAffectedRows(info) > 0) changedIds.push(id);
  }
  if (changedIds.length === 0) return [];
  const placeholders = changedIds.map(() => "?").join(", ");
  const timedOut = await queryRaw<TimedOutForwardTest>(
    `SELECT ${quoteIdentifier("id")}, ${quoteIdentifier("ruleId")}, ${quoteIdentifier("hostId")}, ${quoteIdentifier("message")}, ${quoteIdentifier("requestMessage")}, ${quoteIdentifier("batchId")}
     FROM ${quoteIdentifier("forward_tests")}
     WHERE ${quoteIdentifier("id")} IN (${placeholders})
       AND ${quoteIdentifier("status")} = 'timeout'
       AND ${quoteIdentifier("updatedAt")} = ?`,
    [...changedIds, nowSec],
  );
  return timedOut.map((test) => ({
    ...test,
    timeoutSeconds: timeoutById.get(Number(test.id)) || baseTimeoutSeconds,
  }));
}
