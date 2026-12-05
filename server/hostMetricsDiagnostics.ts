import type { Request, RequestHandler } from "express";
import { HOST_NETWORK_SAMPLE_MAX_AGE_MS } from "../shared/hostNetworkSpeed";
import { appendPanelLog } from "./_core/panelLogger";
import { isDatabaseBusyError } from "./databaseHealthState";
import { getDatabaseKind, observeSqliteConnection } from "./dbRuntime";
import { displayQueries, type DisplayQueryCacheStatus } from "./displayQueryCache";

const slowRequestMs = 500;
const slowSqliteWaitMs = 100;
const primaryRoutes = new Set([
  "hosts.listPage", "hosts.summary", "hosts.latestMetricsSummary", "hosts.publicMonitor",
]);
const knownBatchRoutes = new Set([
  ...primaryRoutes,
  "hosts.probeServices", "hosts.statusSummary", "hosts.trafficSummary", "hosts.hostGroups",
  "hosts.managementCounts", "system.checkUpdate", "announcements.upgradePopup",
]);
const httpRequests = new WeakMap<Request, { id: number; startedAt: number }>();
const lastLogged = new Map<string, number>();
let nextRequestId = 0;

function logDiagnostic(route: string, reason: string, fields: Record<string, unknown>) {
  const key = `${route}:${reason}`;
  const now = performance.now();
  const intervalMs = reason === "sampleUnavailable" ? 120_000 : 60_000;
  if (now - (lastLogged.get(key) ?? -Infinity) < intervalMs) return;
  lastLogged.set(key, now);
  try {
    appendPanelLog(reason === "sampleUnavailable" ? "info" : "warn",
      `[HostMetrics] route=${route} reason=${reason}`, fields);
  } catch {
    process.stderr.write("[HostMetrics] unable to write panel diagnostic log\n");
  }
}

export const observeHostMetricsHttp: RequestHandler = (req, res, next) => {
  // Mounted at /api/trpc. The path contains only procedure names, while inputs
  // and credentials travel separately and are never collected here.
  const paths = req.path.slice(1).split(",");
  if (!paths.some(path => primaryRoutes.has(path))) return next();
  const request = { id: ++nextRequestId, startedAt: performance.now() };
  httpRequests.set(req, request);
  res.once("finish", () => {
    const durationMs = Math.round(performance.now() - request.startedAt);
    if (durationMs < slowRequestMs && res.statusCode !== 503) return;
    logDiagnostic("http", res.statusCode === 503 ? "busy" : "slow", {
      requestId: request.id, durationMs, status: res.statusCode,
      batchSize: paths.length, procedures: paths.filter(path => knownBatchRoutes.has(path)).slice(0, 16),
    });
  });
  next();
};

type HostMetric = {
  hostId: number;
  networkSampleAgeMs: number | null;
  networkRecordedAt: unknown;
  networkSpeedIn: number | null;
  networkSpeedOut: number | null;
};

export type HostMetricsDiagnostic = {
  measure: <V>(phase: string, work: () => Promise<V>) => Promise<V>;
  cache: (section: string) => (status: DisplayQueryCacheStatus) => void;
  sample: (metric: HostMetric, online: boolean) => void;
  counts: (hostCount: number, onlineCount?: number, measuredCount?: number) => void;
};

export async function observeHostMetrics<T>(
  route: "hosts.latestMetricsSummary" | "hosts.publicMonitor" | "hosts.summary" | "hosts.listPage" | "hosts.probeServices",
  req: Request,
  run: (diagnostic: HostMetricsDiagnostic) => Promise<T>,
) {
  const start = performance.now();
  const request = httpRequests.get(req);
  const database = getDatabaseKind();
  const phaseMs: Record<string, number> = {};
  const cacheStatus: Record<string, DisplayQueryCacheStatus> = {};
  const displayQueueAtStart = displayQueries.stats().queued;
  const sqlite = { operations: 0, maxWaitMs: 0, maxHoldMs: 0 };
  const samples = { missing: 0, stale: 0, noRate: 0, live: 0, maxAgeMs: 0 };
  const unavailableHosts: { id: number; ageMs: number | null; source: string }[] = [];
  let hosts: number | undefined;
  let onlineHosts: number | undefined;
  let measuredHosts: number | undefined;
  let busy = false;
  let finished = false;
  const execute = () => run({
    async measure(phase, work) {
      const startedAt = performance.now();
      try { return await work(); }
      finally { phaseMs[phase] = Math.round(performance.now() - startedAt); }
    },
    cache: section => status => { cacheStatus[section] = status; },
    sample(metric, online) {
      if (!online) return;
      const ageMs = metric.networkSampleAgeMs;
      const live = !!metric.networkRecordedAt;
      if (live) samples.live++;
      if (ageMs !== null) samples.maxAgeMs = Math.max(samples.maxAgeMs, ageMs);
      if (metric.networkSpeedIn !== null || metric.networkSpeedOut !== null) {
        measuredHosts = (measuredHosts ?? 0) + 1;
        return;
      }
      if (ageMs === null) samples.missing++;
      else if (ageMs > HOST_NETWORK_SAMPLE_MAX_AGE_MS) samples.stale++;
      else samples.noRate++;
      if (unavailableHosts.length < 5) {
        unavailableHosts.push({ id: metric.hostId, ageMs, source: live ? "live" : ageMs === null ? "none" : "stored" });
      }
    },
    counts(hostCount, onlineCount, measuredCount) {
      hosts = hostCount;
      onlineHosts = onlineCount;
      if (measuredCount !== undefined) measuredHosts = measuredCount;
    },
  });
  try {
    if (database !== "sqlite") return await execute();
    return await observeSqliteConnection((waitMs, holdMs) => {
      if (finished) return;
      sqlite.operations++;
      sqlite.maxWaitMs = Math.max(sqlite.maxWaitMs, waitMs);
      sqlite.maxHoldMs = Math.max(sqlite.maxHoldMs, holdMs);
    }, execute);
  } catch (error) {
    busy = (error as { code?: string } | null)?.code === "SERVICE_UNAVAILABLE" || isDatabaseBusyError(error);
    throw error;
  } finally {
    finished = true;
    const durationMs = Math.round(performance.now() - start);
    const reason = busy ? "busy"
      : durationMs >= slowRequestMs || sqlite.maxWaitMs >= slowSqliteWaitMs ? "slow"
      : (onlineHosts ?? 0) > (measuredHosts ?? 0) ? "sampleUnavailable" : null;
    if (reason) logDiagnostic(route, reason, {
      requestId: request?.id,
      beforeProcedureMs: request && Math.round(start - request.startedAt),
      durationMs, database, phaseMs, cacheStatus,
      displayQueueAtStart, displayQueueAtEnd: displayQueries.stats().queued,
      ...(database === "sqlite" ? { sqlite } : {}),
      hosts, onlineHosts, measuredHosts: onlineHosts === undefined ? undefined : measuredHosts ?? 0,
      ...(route === "hosts.latestMetricsSummary" || route === "hosts.publicMonitor" ? { samples, unavailableHosts } : {}),
    });
  }
}
