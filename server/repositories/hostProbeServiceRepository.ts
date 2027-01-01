import { asc, desc, eq } from "drizzle-orm";
import {
  hostProbeServices,
  hostProbeServiceStats,
  hostProbeServiceBlocks,
  type InsertHostProbeService,
  type InsertHostProbeServiceStat,
} from "../../drizzle/schema";
import { executeRaw, getDatabaseKind, getDb, insertAndGetId, nowDate, queryRaw } from "../dbRuntime";
import { boolLiteral, bucketExpression, inList, quoteIdentifier } from "../dbCompat";
import { clampPositiveInt, epochSeconds } from "./repositoryUtils";
import { normalizeAgentProbeCounts } from "../../shared/agentDtos";
import { LATENCY_HISTORY_HOURS } from "../../shared/latencyHistory";
import { deleteExpiredHistoryRows, deleteRowsInBatches } from "./historyRetention";
import { latencyDayBucketExpression, queryLatestHistoryRows } from "./latencyHistoryRepository";
import { normalizeHostProbeMethod, type HostProbeMethod } from "../../shared/urlProbe";
import { MAX_BLOCK_SECONDS, mergeProbeBuckets, type ProbeBucket } from "./probeHistoryBlocks";
import { urlProbeKey } from "../urlProbe";

export type { HostProbeMethod } from "../../shared/urlProbe";
export type HostProbeScope = "all" | "exclude" | "specific";

export type HostProbeServiceInput = {
  name: string;
  method: HostProbeMethod;
  targetIp: string;
  targetPort?: number | null;
  targetUrl?: string | null;
  timeoutSeconds?: number;
  expectedStatus?: number;
  hostScope: HostProbeScope;
  hostIds?: number[];
  excludeHostIds?: number[];
  intervalSeconds?: number;
  isEnabled?: boolean;
  sortOrder?: number;
  userId: number;
};

function rowDate(value: unknown) {
  if (value instanceof Date) return value;
  const n = Number(value || 0);
  return new Date(n * 1000);
}

function rowBool(value: unknown) {
  return value === true || value === 1 || value === "1" || String(value).toLowerCase() === "true";
}

function serializeIds(ids: number[] | undefined) {
  const normalized = Array.from(new Set((ids || [])
    .map((id) => Math.floor(Number(id)))
    .filter((id) => Number.isInteger(id) && id > 0)))
    .sort((a, b) => a - b);
  return normalized.length > 0 ? normalized.join(",") : null;
}

function parseIds(value: unknown) {
  return String(value || "")
    .split(",")
    .map((item) => Math.floor(Number(item.trim())))
    .filter((id) => Number.isInteger(id) && id > 0);
}

function normalizeIntervalSeconds(value: unknown) {
  return Math.max(5, Math.floor(Number(value) || 30));
}

function normalizeSortOrder(value: unknown) {
  return Math.max(0, Math.floor(Number(value) || 0));
}

function normalizeServiceInput(input: HostProbeServiceInput): InsertHostProbeService {
  const method = normalizeHostProbeMethod(input.method);
  const hostScope = input.hostScope === "exclude" || input.hostScope === "specific" ? input.hostScope : "all";
  const payload = {
    name: input.name.trim(),
    method,
    targetIp: input.targetIp.trim(),
    targetPort: method === "tcping" ? Number(input.targetPort) : null,
    targetUrl: method === "url" ? input.targetUrl?.trim() || null : null,
    timeoutSeconds: input.timeoutSeconds ?? 5,
    expectedStatus: input.expectedStatus ?? 200,
    hostScope,
    hostIds: hostScope === "specific" ? serializeIds(input.hostIds) : null,
    excludeHostIds: hostScope === "exclude" ? serializeIds(input.excludeHostIds) : null,
    intervalSeconds: normalizeIntervalSeconds(input.intervalSeconds),
    isEnabled: input.isEnabled !== false,
    userId: input.userId,
    createdAt: nowDate(),
    updatedAt: nowDate(),
  } as InsertHostProbeService;
  if (input.sortOrder !== undefined) (payload as any).sortOrder = normalizeSortOrder(input.sortOrder);
  return payload;
}

export function mapHostProbeService(row: any) {
  return {
    ...row,
    id: Number(row?.id || 0),
    targetPort: row?.targetPort == null ? null : Number(row.targetPort),
    timeoutSeconds: Number(row?.timeoutSeconds ?? 5),
    expectedStatus: Number(row?.expectedStatus ?? 200),
    intervalSeconds: normalizeIntervalSeconds(row?.intervalSeconds),
    isEnabled: rowBool(row?.isEnabled),
    sortOrder: normalizeSortOrder(row?.sortOrder),
    userId: Number(row?.userId || 0),
    hostIds: parseIds(row?.hostIds),
    excludeHostIds: parseIds(row?.excludeHostIds),
    createdAt: rowDate(row?.createdAt),
    updatedAt: rowDate(row?.updatedAt),
  };
}

export async function getHostProbeServices(userId?: number) {
  const db = await getDb();
  if (!db) return [];
  const rows = userId
    ? await db.select().from(hostProbeServices).where(eq(hostProbeServices.userId, userId)).orderBy(asc(hostProbeServices.sortOrder), desc(hostProbeServices.createdAt), desc(hostProbeServices.id))
    : await db.select().from(hostProbeServices).orderBy(asc(hostProbeServices.sortOrder), desc(hostProbeServices.createdAt), desc(hostProbeServices.id));
  return rows.map(mapHostProbeService);
}

export async function getHostProbeServiceById(id: number) {
  const db = await getDb();
  if (!db) return null;
  const rows = await db.select().from(hostProbeServices).where(eq(hostProbeServices.id, id)).limit(1);
  return rows[0] ? mapHostProbeService(rows[0]) : null;
}

export async function createHostProbeService(input: HostProbeServiceInput) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  return insertAndGetId("host_probe_services", normalizeServiceInput(input) as any);
}

export async function updateHostProbeService(id: number, input: Omit<HostProbeServiceInput, "userId">) {
  const db = await getDb();
  if (!db) return;
  const payload = normalizeServiceInput({ ...input, userId: 0 });
  delete (payload as any).userId;
  delete (payload as any).createdAt;
  await db.update(hostProbeServices).set({ ...payload, updatedAt: nowDate() }).where(eq(hostProbeServices.id, id));
}

export async function deleteHostProbeService(id: number) {
  const db = await getDb();
  if (!db) return;
  await executeRaw(`DELETE FROM ${quoteIdentifier("host_probe_health")} WHERE ${quoteIdentifier("serviceId")} = ?`, [id]);
  await deleteRowsInBatches("host_probe_service_stats", `${quoteIdentifier("serviceId")} = ?`, [id]);
  await deleteRowsInBatches("host_probe_service_blocks", `${quoteIdentifier("serviceId")} = ?`, [id]);
  await db.delete(hostProbeServices).where(eq(hostProbeServices.id, id));
}

export async function reorderHostProbeServices(ids: number[], userId?: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const orderedIds = Array.from(ids || [])
    .map((id) => Math.floor(Number(id)))
    .filter((id) => Number.isInteger(id) && id > 0);
  if (orderedIds.length === 0 || new Set(orderedIds).size !== orderedIds.length) throw new Error("排序数据无效");
  const q = quoteIdentifier;
  const list = inList(orderedIds);
  const params: any[] = [...list.params];
  let userWhere = "";
  if (userId) {
    userWhere = ` AND ${q("userId")} = ?`;
    params.push(userId);
  }
  const rows = await queryRaw<{ id: number }>(
    `SELECT ${q("id")} FROM ${q("host_probe_services")} WHERE ${q("id")} IN ${list.sql}${userWhere}`,
    params,
  );
  if (rows.length !== orderedIds.length) throw new Error("排序中包含无权操作或不存在的服务");
  const now = Math.floor(Date.now() / 1000);
  for (const [index, id] of orderedIds.entries()) {
    await executeRaw(
      `UPDATE ${q("host_probe_services")}
          SET ${q("sortOrder")} = ?, ${q("updatedAt")} = ?
        WHERE ${q("id")} = ?`,
      [index, now, id],
    );
  }
}

function serviceAppliesToHost(service: any, hostId: number) {
  const id = Number(hostId);
  if (!id || !service?.isEnabled) return false;
  const scope = String(service.hostScope || "all");
  if (scope === "specific") return parseIds(service.hostIds).includes(id);
  if (scope === "exclude") return !parseIds(service.excludeHostIds).includes(id);
  return true;
}

export async function getHostProbeTasksForHost(hostId: number) {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.select().from(hostProbeServices).where(eq(hostProbeServices.isEnabled, true)).orderBy(asc(hostProbeServices.sortOrder), desc(hostProbeServices.createdAt), desc(hostProbeServices.id));
  return rows
    .map(mapHostProbeService)
    .filter((service: any) => serviceAppliesToHost(service, hostId))
    .map((service: any) => ({
      serviceId: service.id,
      method: normalizeHostProbeMethod(service.method),
      targetIp: service.targetIp,
      targetPort: service.method === "tcping" ? Number(service.targetPort || 0) : 0,
      ...(service.method === "url" ? {
        targetUrl: service.targetUrl,
        timeoutSeconds: service.timeoutSeconds,
        expectedStatus: service.expectedStatus,
        probeKey: urlProbeKey({ serviceId: service.id, ...service }),
      } : {}),
      intervalSeconds: service.intervalSeconds,
    }))
    .filter((task: any) => task.serviceId > 0 && task.targetIp && (task.method === "url" ? !!task.targetUrl : task.method === "ping" || task.targetPort > 0));
}

export async function insertHostProbeServiceStats(stats: InsertHostProbeServiceStat[]) {
  const db = await getDb();
  if (!db || stats.length === 0) return;
  await db.insert(hostProbeServiceStats).values(stats.map((stat) => {
    // Preserve an explicit zero-success report at the write boundary.  Read
    // paths retain the legacy compatibility behavior for pre-counter rows.
    const probeCounts = normalizeAgentProbeCounts(stat, { legacyZeroAsSuccess: false });
    return {
      ...stat,
      ...probeCounts,
      isTimeout: probeCounts.probeSuccesses <= 0,
    };
  }) as InsertHostProbeServiceStat[]);
}

export async function getLatestHostProbeServiceStats(serviceIds: number[], hostId?: number) {
  const ids = Array.from(new Set(serviceIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0)));
  if (ids.length === 0) return new Map<number, any>();
  const scopedHostId = Number(hostId || 0);
  // One index seek per service, rather than grouping all of its month-long
  // history on every host-list refresh. The outer lookup uses the primary key.
  const rows = await queryLatestHistoryRows("host_probe_service_stats", "serviceId", ids,
    { hostId: Number.isInteger(scopedHostId) && scopedHostId > 0 ? scopedHostId : undefined });
  const latest = new Map<number, any>();
  for (const row of rows) {
    const storedTimeout = rowBool(row.isTimeout);
    const probeCounts = normalizeAgentProbeCounts({ ...row, isTimeout: storedTimeout });
    latest.set(Number(row.serviceId), {
      serviceId: Number(row.serviceId),
      hostId: Number(row.hostId),
      latencyMs: row.latencyMs == null ? null : Number(row.latencyMs),
      isTimeout: probeCounts.probeSuccesses <= 0,
      ...probeCounts,
      recordedAt: rowDate(row.recordedAt),
    });
  }
  return latest;
}

// better-sqlite3 executes synchronously. Measure a slice with a short index
// walk, independent of reporting frequency. Keep all rows in the boundary
// second together and never LIMIT the actual chart data.
async function* probeReadWindows(start: number, until: number, hostId: number, step: number) {
  const sqlite = getDatabaseKind() === "sqlite";
  const q = quoteIdentifier;
  const scoped = Number.isInteger(hostId) && hostId > 0;
  const boundarySql = `SELECT ${q("recordedAt")} AS boundary FROM ${q("host_probe_service_stats")}
    WHERE ${scoped ? `${q("hostId")} = ? AND ` : ""}${q("recordedAt")} >= ? AND ${q("recordedAt")} < ?
    ORDER BY ${q("recordedAt")} LIMIT 1 OFFSET 8192`;
  while (start < until) {
    let end = Math.min(until, start + step);
    if (sqlite) {
      const [row] = await queryRaw(boundarySql, scoped ? [hostId, start, end] : [start, end]);
      if (row) end = Math.max(start + 1, Number(row.boundary));
    }
    yield { start, end };
    start = end;
    // An uncontended chain of resolved promises can still starve HTTP and
    // heartbeat timers. Yield only after the SQL operation releases its lock.
    if (sqlite && start < until) await new Promise<void>(resolve => setImmediate(resolve));
  }
}

export async function getHostProbeServiceSeries(opts: { serviceIds?: number[]; hostId?: number; hours?: number; since?: Date; until?: Date; dayBoundaries?: Date[]; limit?: number } = {}) {
  const ids = Array.from(new Set((opts.serviceIds || []).map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0)));
  const hostId = Number(opts.hostId || 0);
  const requestedHours = Number(opts.hours);
  const hours = Number.isFinite(requestedHours) && requestedHours > 0
    ? Math.max(0.5, Math.min(requestedHours, LATENCY_HISTORY_HOURS))
    : 24;
  const limit = clampPositiveInt(opts.limit, 20_000, 100_000);
  const since = opts.since ?? new Date(Date.now() - hours * 3600 * 1000);
  const q = quoteIdentifier;
  const conditions = [`s.${q("recordedAt")} >= ?`, `s.${q("recordedAt")} < ?`];
  const params: any[] = [epochSeconds(since), Math.min(epochSeconds(opts.until ?? new Date(Date.now() + 1000)), Math.floor(Date.now() / 1000) + 1)];
  if (ids.length > 0) {
    const list = inList(ids);
    conditions.push(`s.${q("serviceId")} IN ${list.sql}`);
    params.push(...list.params);
  }
  if (Number.isInteger(hostId) && hostId > 0) {
    conditions.push(`s.${q("hostId")} = ?`);
    params.push(hostId);
  }
  // Bound the index scan by the longest supported block, even after switching modes.
  const blockConditions = [`s.${q("endAt")} >= ?`, `s.${q("endAt")} < ?`, `s.${q("recordedAt")} < ?`, ...conditions.slice(2)];
  const blockParams = (start: number, end: number) => [start, end + MAX_BLOCK_SECONDS - 1, end, ...params.slice(2)];
  // The client already renders one point per minute.  Coarser buckets for
  // longer ranges keep a busy panel from returning millions of raw probes,
  // while retaining the complete requested time window.
  const baseBucketSeconds = hours <= 1
    ? 60
    : hours <= 6
      ? 120
      : hours <= 24
        ? 300
        : 600;
  // `limit` used to be applied to the raw rows globally, which made a 24h
  // request contain only the last few hours when several services reported
  // frequently. Use it to choose a safe bucket width instead. Host-scoped
  // requests with explicit services can be estimated directly; for all other
  // calls count the actual service/host series so the response stays bounded
  // without truncating the beginning of the requested window.
  let seriesCount = hostId > 0 && ids.length > 0 ? ids.length : 0;
  if (seriesCount === 0) {
    const pairsSql = `SELECT s.${q("serviceId")}, s.${q("hostId")}
             FROM ${q("host_probe_service_stats")} s
            WHERE ${conditions.join(" AND ")}
            UNION
           SELECT s.${q("serviceId")}, s.${q("hostId")}
             FROM ${q("host_probe_service_blocks")} s
            WHERE ${blockConditions.join(" AND ")}`;
    if (getDatabaseKind() === "sqlite") {
      const pairs = new Set<string>();
      for await (const { start, end } of probeReadWindows(params[0], params[1], hostId, 86400)) {
        const rows = await queryRaw(pairsSql, [start, end, ...params.slice(2), ...blockParams(start, end)]);
        for (const row of rows) pairs.add(`${row.serviceId}:${row.hostId}`);
      }
      seriesCount = Math.max(1, pairs.size);
    } else {
      const [row] = await queryRaw(`SELECT COUNT(*) AS ${q("count")} FROM (${pairsSql}) series_scope`,
        [...params, ...blockParams(params[0], params[1])]);
      seriesCount = Math.max(1, Number(row?.count) || 1);
    }
  }
  const maxBucketsPerSeries = Math.max(1, Math.floor(limit / seriesCount));
  const durationSeconds = hours * 3600;
  const bucketForLimit = Math.ceil(durationSeconds / Math.max(1, maxBucketsPerSeries - 1));
  // Longer chart bins must never split stable five-minute summaries.
  const quantum = baseBucketSeconds >= 300 ? 300 : 60;
  const bucketSeconds = Math.max(baseBucketSeconds, Math.ceil(bucketForLimit / quantum) * quantum);
  const bucketExpr = opts.dayBoundaries ? latencyDayBucketExpression(opts.dayBoundaries, `s.${q("recordedAt")}`) : bucketExpression("s", "recordedAt", bucketSeconds);
  const timedOut = boolLiteral(true);
  const effectiveProbeCount = `CASE WHEN s.${q("probeCount")} BETWEEN 1 AND 1024 THEN s.${q("probeCount")} ELSE 1 END`;
  const effectiveProbeSuccesses = `CASE
              WHEN s.${q("isTimeout")} = ${timedOut}
                   AND (s.${q("probeSuccesses")} IS NULL OR s.${q("probeSuccesses")} <= 0) THEN 0
              WHEN s.${q("probeSuccesses")} > 0 THEN
                CASE WHEN s.${q("probeSuccesses")} > (${effectiveProbeCount})
                     THEN (${effectiveProbeCount}) ELSE s.${q("probeSuccesses")} END
              WHEN s.${q("isTimeout")} = ${timedOut} THEN 0
              -- A successful row from an older Agent has the new column's
              -- zero default. Preserve all represented probes, just as the
              -- read-side normalizer does.
              ELSE (${effectiveProbeCount})
            END`;
  // Group by time first so SQLite does not prefer serviceId ordering over
  // the host/time index when the chart requests many services on one host.
  // A single statement sees either side of an archive commit, never both.
  // Bound the number of compressed blocks in memory on wide queries.
  const sql = `SELECT s.${q("serviceId")},
            s.${q("hostId")},
            ${bucketExpr} AS ${q("bucketStart")},
            SUM(CASE WHEN (${effectiveProbeSuccesses}) > 0
                          AND s.${q("latencyMs")} IS NOT NULL
                     THEN s.${q("latencyMs")} * (${effectiveProbeSuccesses}) ELSE 0 END) AS ${q("latencySum")},
            SUM(CASE WHEN (${effectiveProbeSuccesses}) > 0
                          AND s.${q("latencyMs")} IS NOT NULL
                     THEN (${effectiveProbeSuccesses}) ELSE 0 END) AS ${q("sampleCount")},
            SUM((${effectiveProbeCount}) - (${effectiveProbeSuccesses})) AS ${q("timeoutCount")}
            ,SUM(${effectiveProbeCount}) AS ${q("probeCount")}
            ,SUM(${effectiveProbeSuccesses}) AS ${q("probeSuccesses")}
            ,MIN(CASE WHEN (${effectiveProbeSuccesses}) > 0 THEN s.${q("latencyMs")} END) AS ${q("minLatencyMs")}
            ,MAX(CASE WHEN (${effectiveProbeSuccesses}) > 0 THEN s.${q("latencyMs")} END) AS ${q("maxLatencyMs")}, NULL AS ${q("payload")}
       FROM ${q("host_probe_service_stats")} s
      WHERE ${conditions.join(" AND ")}
      GROUP BY ${bucketExpr}, s.${q("serviceId")}, s.${q("hostId")}
      UNION ALL
      SELECT s.${q("serviceId")}, s.${q("hostId")}, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, s.${q("payload")}
        FROM ${q("host_probe_service_blocks")} s WHERE ${blockConditions.join(" AND ")}`;
  const buckets = new Map<string, ProbeBucket>();
  const days = opts.dayBoundaries?.map(epochSeconds);
  const step = Math.max(3600, Math.floor(4096 / seriesCount) * 3600);
  for await (const { start, end } of probeReadWindows(params[0], params[1], hostId, step)) {
    const rows = await queryRaw(sql, [start, end, ...params.slice(2), ...blockParams(start, end)]);
    await mergeProbeBuckets(buckets, rows, start, end, bucketSeconds, days);
  }
  return Array.from(buckets.values()).sort((a, b) => a.bucketStart - b.bucketStart || a.serviceId - b.serviceId || a.hostId - b.hostId).map((row) => {
    const sampleCount = Number(row.sampleCount) || 0;
    const timeoutCount = Number(row.timeoutCount) || 0;
    const probeCount = Math.max(1, Number(row.probeCount) || sampleCount + timeoutCount || 1);
    const probeSuccesses = Math.max(0, Math.min(probeCount, Number(row.probeSuccesses) || 0));
    const hasLatency = sampleCount > 0;
    return {
      serviceId: Number(row.serviceId),
      hostId: Number(row.hostId),
      latencyMs: hasLatency ? Math.round(row.latencySum / sampleCount) : null,
      // A bucket is a timeout only when it has no successful latency sample.
      // This keeps a single transient timeout from hiding otherwise good data.
      isTimeout: !hasLatency && timeoutCount > 0,
      probeCount,
      probeSuccesses,
      recordedAt: rowDate(Math.max(Number(row.bucketStart), epochSeconds(since))),
      dayStart: Number(row.bucketStart) * 1000,
      minLatencyMs: row.minLatencyMs == null ? null : Number(row.minLatencyMs),
      maxLatencyMs: row.maxLatencyMs == null ? null : Number(row.maxLatencyMs),
    };
  });
}
export async function cleanOldHostProbeServiceStats(retainHours = LATENCY_HISTORY_HOURS) {
  const cutoff = Math.floor((Date.now() - retainHours * 3600 * 1000) / 1000);
  await deleteExpiredHistoryRows("host_probe_service_stats", "recordedAt", cutoff);
  await deleteExpiredHistoryRows("host_probe_service_blocks", "endAt", cutoff);
}
