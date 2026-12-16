import { normalizeAgentProbeCounts } from "../../shared/agentDtos";
import type { ProbeHistorySettings } from "../../shared/probeHistory";
import { deflateSync, inflateSync } from "node:zlib";
import { quoteIdentifier as q, inList } from "../dbCompat";
import { executeRaw, queryRaw, rawAffectedRows, withDatabaseTransaction } from "../dbRuntime";
import { seamlessBackgroundPaused } from "../seamlessMigrationState";

const HOUR_SECONDS = 3600;
export const MAX_BLOCK_SECONDS = 4 * HOUR_SECONDS;
const MAX_SAMPLES = 1024;
type Sample = { id: number; recordedAt: number; latencyMs: number | null; isTimeout: boolean; probeCount: number; probeSuccesses: number;
  latencySum?: number; min?: number; max?: number };
type SourceRow = Sample & { hostId: number; serviceId: number };

// Versioned zlib stream (including checksum). Delta coding also preserves the
// original order and row IDs when several results arrive in the same second.
export function encodeProbeBlock(samples: Sample[], deep = false) {
  let id = 0, time = 0;
  const tuples = samples.map(row => {
    const tuple = [row.id - id, row.recordedAt - time, row.latencyMs, row.isTimeout ? 1 : 0, row.probeCount, row.probeSuccesses];
    if (row.latencySum != null) tuple.push(row.latencySum, row.min!, row.max!);
    id = row.id;
    time = row.recordedAt;
    return tuple;
  });
  return "1:" + deflateSync(JSON.stringify(tuples), { level: deep ? 9 : 3 }).toString("base64");
}

export function decodeProbeBlock(payload: string): Sample[] {
  if (!payload.startsWith("1:")) throw new Error("Unknown probe history block version");
  const tuples = JSON.parse(inflateSync(Buffer.from(payload.slice(2), "base64"), { maxOutputLength: 128 * 1024 }).toString());
  if (!Array.isArray(tuples) || !tuples.length || tuples.length > MAX_SAMPLES) throw new Error("Invalid probe block size");
  let id = 0, recordedAt = 0;
  return tuples.map(([delta, elapsed, latencyMs, timeout, probeCount, probeSuccesses, latencySum, min, max]) => {
    id += delta;
    recordedAt += elapsed;
    const sample = { id, recordedAt, latencyMs, isTimeout: timeout === 1, probeCount, probeSuccesses };
    return latencySum == null ? sample : { ...sample, latencySum, min, max };
  });
}

// Guard entire five-minute windows on either side of loss, a gap, or
// jitter. Protect both ends of every batch too, even when the adjacent
// hour or part of the same hour is handled by a different worker.
function compressStableWindows(rows: SourceRow[], interval: number) {
  const windows = new Map<number, SourceRow[]>();
  const protectedWindows = new Set<number>();
  const protect = (key: number) => {
    for (let i = key - 1; i <= key + 1; i++) protectedWindows.add(i);
  };
  const tolerance = (latency: number) => Math.min(10, Math.max(3, latency * 0.08));
  for (const [i, row] of rows.entries()) {
    const key = Math.floor(row.recordedAt / 300);
    const window = windows.get(key);
    if (window) window.push(row);
    else windows.set(key, [row]);
    if (row.isTimeout || row.latencyMs == null || row.latencyMs <= 0 || row.probeCount < 1
        || row.probeSuccesses !== row.probeCount || row.probeCount > 1024) protect(key);
    const prev = rows[i - 1];
    if (prev && (row.recordedAt - prev.recordedAt > interval * 1.5
        || Math.abs(Number(row.latencyMs) - Number(prev.latencyMs)) > tolerance(Math.min(Number(row.latencyMs), Number(prev.latencyMs))))) {
      protect(key);
      protect(Math.floor(prev.recordedAt / 300));
    }
  }
  for (const [key, window] of windows) {
    const latencies = window.map(row => Number(row.latencyMs));
    const min = Math.min(...latencies);
    if (Math.max(...latencies) - min > tolerance(min)) protect(key);
  }
  const result: SourceRow[] = [];
  for (const [key, window] of windows) {
    if (protectedWindows.has(key) || key * 300 < rows[0].recordedAt + 300
        || (key + 1) * 300 > rows[rows.length - 1].recordedAt - 300) {
      result.push(...window);
      continue;
    }
    const count = window.reduce((total, row) => total + row.probeCount, 0);
    if (window.length < 3 || count > 1024) {
      result.push(...window);
      continue;
    }
    // Keep the exact numerator, not a rounded average. Summaries cover only
    // complete five-minute chart bins; all incident windows stay verbatim.
    const latencySum = window.reduce((total, row) => total + row.latencyMs! * row.probeCount, 0);
    const latencies = window.map(row => row.latencyMs!);
    result.push({ ...window[0], recordedAt: key * 300, latencyMs: Math.round(latencySum / count),
      probeCount: count, probeSuccesses: count, latencySum,
      min: Math.min(...latencies), max: Math.max(...latencies) });
  }
  return result;
}

export type ProbeBucket = {
  hostId: number; serviceId: number; bucketStart: number;
  probeCount: number; probeSuccesses: number; timeoutCount: number;
  sampleCount: number; latencySum: number; minLatencyMs: number | null; maxLatencyMs: number | null;
};

export async function mergeProbeBuckets(buckets: Map<string, ProbeBucket>, rows: Record<string, any>[],
  start: number, end: number, width: number, days?: number[]) {
  let processed = 0;
  for (const row of rows) {
    const serviceId = Number(row.serviceId), hostId = Number(row.hostId);
    const bucket = (bucketStart: number) => {
      const key = `${serviceId}:${hostId}:${bucketStart}`;
      let current = buckets.get(key);
      if (!current) {
        current = { serviceId, hostId, bucketStart, probeCount: 0, probeSuccesses: 0, timeoutCount: 0,
          sampleCount: 0, latencySum: 0, minLatencyMs: null, maxLatencyMs: null };
        buckets.set(key, current);
      }
      return current;
    };
    if (row.payload == null) {
      const target = bucket(Number(row.bucketStart));
      target.probeCount += Number(row.probeCount);
      target.probeSuccesses += Number(row.probeSuccesses);
      target.timeoutCount += Number(row.timeoutCount);
      target.sampleCount += Number(row.sampleCount);
      target.latencySum += Number(row.latencySum);
      if (row.minLatencyMs != null) target.minLatencyMs = Math.min(target.minLatencyMs ?? Infinity, Number(row.minLatencyMs));
      if (row.maxLatencyMs != null) target.maxLatencyMs = Math.max(target.maxLatencyMs ?? -Infinity, Number(row.maxLatencyMs));
      continue;
    }
    let day = 0;
    for (const sample of decodeProbeBlock(row.payload)) {
      const at = sample.recordedAt;
      if (at < start || at >= end) continue;
      if (days) while (day < days.length - 2 && days[day + 1] <= at) day++;
      const target = bucket(days ? days[day] : Math.floor(at / width) * width);
      const { probeCount, probeSuccesses } = normalizeAgentProbeCounts(sample);
      target.probeCount += probeCount;
      target.probeSuccesses += probeSuccesses;
      target.timeoutCount += probeCount - probeSuccesses;
      if (probeSuccesses > 0 && sample.latencyMs != null) {
        target.sampleCount += probeSuccesses;
        target.latencySum += sample.latencySum ?? sample.latencyMs * probeSuccesses;
        target.minLatencyMs = Math.min(target.minLatencyMs ?? Infinity, sample.min ?? sample.latencyMs);
        target.maxLatencyMs = Math.max(target.maxLatencyMs ?? -Infinity, sample.max ?? sample.latencyMs);
      }
    }
    if (++processed % 64 === 0) await new Promise<void>(resolve => setImmediate(resolve));
  }
}

function pack(source: SourceRow[], interval: number | undefined, deep: boolean) {
  const rows = interval ? compressStableWindows(source, interval) : source;
  const payload = encodeProbeBlock(rows, deep);
  const check = decodeProbeBlock(payload);
  if (check.length !== rows.length || rows.some((row, i) => {
    const copy = check[i];
    return copy.id !== row.id || copy.recordedAt !== row.recordedAt || copy.latencyMs !== row.latencyMs
      || copy.latencySum !== row.latencySum || copy.min !== row.min || copy.max !== row.max
      || copy.isTimeout !== row.isTimeout || copy.probeCount !== row.probeCount || copy.probeSuccesses !== row.probeSuccesses;
  })) throw new Error("Probe history block verification failed");
  const first = rows[0];
  return { ids: source.map(row => row.id), values: [first.serviceId, first.hostId, first.recordedAt, rows[rows.length - 1].recordedAt, payload] };
}

async function archiveBatch(blocks: ReturnType<typeof pack>[]) {
  const ids = blocks.flatMap(block => block.ids);
  await withDatabaseTransaction(async () => {
    const inserted = await executeRaw(`INSERT INTO ${q("host_probe_service_blocks")}
      (${["serviceId", "hostId", "recordedAt", "endAt", "payload"].map(q).join(", ")})
      VALUES ${blocks.map(() => "(?, ?, ?, ?, ?)").join(", ")}`, blocks.flatMap(block => block.values));
    if (rawAffectedRows(inserted) !== blocks.length) throw new Error("Incomplete probe history insert");
    // If cleanup, another worker or a service deletion won the race, roll
    // back the entire batch. Never delete by time range or reuse stale IDs.
    for (let offset = 0; offset < ids.length; offset += 800) {
      const list = inList(ids.slice(offset, offset + 800));
      const deleted = await executeRaw(`DELETE FROM ${q("host_probe_service_stats")} WHERE ${q("id")} IN ${list.sql}`, list.params);
      if (rawAffectedRows(deleted) !== list.params.length) throw new Error("Probe history changed while archiving");
    }
  });
  return ids.length;
}

// Drain the oldest indexed rows first. A committed batch disappears from
// the next scan, so restarts and late arrivals need no persistent cursor.
export async function archiveProbeHistory({ precision, retentionDays }: ProbeHistorySettings, now = Math.floor(Date.now() / 1000)) {
  if (precision === "raw") return 0;
  const deep = precision === "deep";
  const blockSeconds = deep ? MAX_BLOCK_SECONDS : HOUR_SECONDS;
  const intervals = new Map<number, number>();
  if (precision === "lossy" || deep) {
    const services = await queryRaw(`SELECT ${q("id")}, ${q("intervalSeconds")} FROM ${q("host_probe_services")}`);
    for (const service of services) intervals.set(Number(service.id), Number(service.intervalSeconds));
  }
  const start = now - retentionDays * 86400;
  const end = Math.floor((now - 86400) / blockSeconds) * blockSeconds;
  const deadline = Date.now() + 2000;
  let archived = 0;
  const eligible = `FROM ${q("host_probe_service_stats")} s
      WHERE s.${q("recordedAt")} >= ? AND s.${q("recordedAt")} < ?
        AND s.${q("id")} < (SELECT latest.${q("id")} FROM ${q("host_probe_service_stats")} latest
          WHERE latest.${q("serviceId")} = s.${q("serviceId")} AND latest.${q("hostId")} = s.${q("hostId")}
          ORDER BY latest.${q("id")} DESC LIMIT 1)`;
  while (archived < 48000 && Date.now() < deadline && !seamlessBackgroundPaused()) {
    // A global 24k-row slice can cover barely an hour on a busy panel.
    // Use the service/time index to keep deep blocks together within the same budget.
    const params = [start, end];
    if (deep) {
      const [oldest] = await queryRaw(`SELECT s.${q("serviceId")} ${eligible} ORDER BY s.${q("recordedAt")} LIMIT 1`, params);
      if (!oldest) break;
      params.push(Number(oldest.serviceId));
    }
    const rows = await queryRaw<SourceRow>(`SELECT s.* ${eligible}
      ${deep ? `AND s.${q("serviceId")} = ?` : ""}
      ORDER BY s.${q("recordedAt")} LIMIT 24000`, params);
    if (!rows.length) break;
    const groups = new Map<string, SourceRow[]>();
    for (const row of rows) {
      row.id = Number(row.id);
      row.recordedAt = Number(row.recordedAt);
      row.isTimeout = row.isTimeout === true || Number(row.isTimeout) === 1;
      const key = `${row.hostId}:${row.serviceId}:${Math.floor(row.recordedAt / blockSeconds)}`;
      const group = groups.get(key);
      if (group) group.push(row);
      else groups.set(key, [row]);
    }
    let batch: ReturnType<typeof pack>[] = [], count = 0;
    for (const group of groups.values()) {
      group.sort((a, b) => a.recordedAt - b.recordedAt || a.id - b.id);
      for (let i = 0; i < group.length; i += MAX_SAMPLES) {
        const block = pack(group.slice(i, i + MAX_SAMPLES), intervals.get(Number(group[i].serviceId)), deep);
        batch.push(block);
        count += block.ids.length;
        if (count >= 2000 || batch.length >= 120) {
          archived += await archiveBatch(batch);
          batch = [];
          count = 0;
          await new Promise<void>(resolve => setImmediate(resolve));
          if (Date.now() >= deadline || seamlessBackgroundPaused()) return archived;
        }
      }
    }
    if (batch.length) archived += await archiveBatch(batch);
    if (!deep && rows.length < 24000) break;
  }
  return archived;
}
