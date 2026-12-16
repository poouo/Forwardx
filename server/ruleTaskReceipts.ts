import { createHash } from "node:crypto";
import type { RuleTaskResult, RuleTaskSnapshot } from "../shared/ruleTaskQueue";
import { quoteIdentifier as q, placeholders } from "./dbCompat";
import { executeRaw, queryRaw } from "./dbRuntime";
import { RuleTaskConflictError } from "./ruleTaskQueue";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const HEADER = -1, CANCEL = -2;
let nextCleanup = 0;

// Store only receipts. Session credentials and executable inputs stay in memory.
function append(task: RuleTaskSnapshot, owner: number, seq: number, payload: unknown) {
  const columns = ["owner", "task", "request", "seq", "payload", "recorded"].map(q).join(", ");
  return executeRaw(`INSERT INTO rule_task_receipts (${columns}) VALUES (?, ?, ?, ?, ?, ?)`,
    [owner, task.id, digest(task.requestId), seq, JSON.stringify(payload), Date.now()]);
}

export async function recordAdmission(task: RuleTaskSnapshot, owner: number, input: unknown, pending: string[]) {
  const now = Date.now();
  if (now >= nextCleanup) {
    nextCleanup = now + 60_000;
    // Delete whole jobs only. A partially purged header would defeat deduplication.
    const expired = await queryRaw<{ task: string }>(
      `SELECT task FROM rule_task_receipts GROUP BY task HAVING MAX(recorded) < ? LIMIT 500`, [now - 86_400_000]);
    const ids = expired.map(row => row.task).filter(id => !pending.includes(id));
    if (ids.length) await executeRaw(`DELETE FROM rule_task_receipts WHERE task IN (${placeholders(ids.length)})`, ids);
  }
  await append(task, owner, HEADER, { task, hash: digest(JSON.stringify(input)) });
}

export async function recordResult(task: RuleTaskSnapshot, owner: number, result: RuleTaskResult) {
  await append(task, owner, result.index, result);
}

export async function recordCancellation(task: RuleTaskSnapshot, owner: number) {
  await append(task, owner, CANCEL, task.completed);
}

// Only call on a live-queue miss. At most one action per job can have an
// unknown commit outcome, because each result is flushed before advancing.
export async function recoverTask(owner: number, key: { id: string } | { requestId: string }, input?: unknown) {
  const byId = "id" in key;
  const rows = await queryRaw<{ seq: number; payload: string; recorded: number | string }>(
    `SELECT seq, payload, recorded FROM rule_task_receipts WHERE ${q("owner")} = ? AND ${q(byId ? "task" : "request")} = ? ORDER BY seq`,
    [owner, byId ? key.id : digest(key.requestId)]);
  const header = rows.find(row => row.seq === HEADER);
  if (!header) return null;
  const { task, hash }: { task: RuleTaskSnapshot; hash: string } = JSON.parse(header.payload);
  if (input && hash !== digest(JSON.stringify(input))) throw new RuleTaskConflictError("同一提交标识不能用于不同任务");
  const results: RuleTaskResult[] = [];
  let cancelledFrom = task.total;
  for (const row of rows) {
    if (row.seq === CANCEL) cancelledFrom = JSON.parse(row.payload);
    if (row.seq < 0) continue;
    if (row.seq !== results.length) throw Error("任务记录不完整，请核对规则后再操作");
    const result: RuleTaskResult = JSON.parse(row.payload);
    results.push(result);
    task[result.status]++;
  }
  if (results.length < cancelledFrom) {
    results.push({ index: results.length, status: "failed", error: "任务中断，执行结果未知，请核对规则后再操作" });
    task.failed++;
  }
  task.cancelled = task.total - results.length;
  while (results.length < task.total) results.push({ index: results.length, status: "cancelled" });
  task.completed = task.total;
  task.state = task.cancelled ? "cancelled" : "completed";
  task.finishedAt = rows.reduce((latest, row) => Math.max(latest, Number(row.recorded)), task.createdAt);
  return { ...task, recovered: true, results };
}
