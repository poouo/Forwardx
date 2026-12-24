import { setBoundedMapValue } from "./boundedCache";

type TargetIssue = {
  ruleId: number;
  target: string;
  port: number;
  entry: boolean;
  reason: "invalid" | "dns" | "cached";
};

type RuleIdentity = { id: number; targetIp: string; targetPort: number; tunnelId?: number | null; hostId?: number; forwardType?: string };
type VerifiedIssue = TargetIssue & { identity: string };
const snapshots = new Map<number, { signature: string; updated: number; issues: VerifiedIssue[] }>();
const ttl = 15 * 60_000;
const identity = (rule: RuleIdentity) => JSON.stringify([
  rule.hostId, rule.tunnelId, rule.forwardType, rule.targetIp.trim().toLowerCase(), rule.targetPort,
]);

// Unchanged snapshots may use the fast heartbeat path. Only a changed
// snapshot needs the node's current rule assignments to authorize it.
export function receiveNginxIssues(hostId: number, input: unknown, now = Date.now()) {
  if (!Array.isArray(input)) return;
  const reports: TargetIssue[] = [];
  for (const item of input.slice(0, 512)) {
    if (!Number.isSafeInteger(item?.ruleId) || item.ruleId <= 0
      || typeof item.target !== "string" || !/^[a-zA-Z0-9_.:-]{1,253}$/.test(item.target)
      || !Number.isInteger(item.port) || item.port <= 0 || item.port > 65535
      || !["invalid", "dns", "cached"].includes(item.reason)) continue;
    reports.push({ ruleId: item.ruleId, target: item.target.toLowerCase(), port: item.port, entry: item.entry === true, reason: item.reason });
  }
  if (!reports.length) {
    snapshots.delete(hostId);
    return;
  }
  const signature = JSON.stringify(reports);
  const previous = snapshots.get(hostId);
  if (previous?.signature === signature && now - previous.updated < ttl) {
    previous.updated = now;
    return;
  }
  return (assigned: (id: number, entry: boolean) => RuleIdentity | undefined) => {
    const issues: VerifiedIssue[] = [];
    for (const report of reports) {
      const rule = assigned(report.ruleId, report.entry);
      if (!rule || (!report.entry && (report.target !== rule.targetIp.trim().toLowerCase() || report.port !== rule.targetPort))) continue;
      issues.push({ ...report, identity: identity(rule) });
    }
    setBoundedMapValue(snapshots, hostId, { signature, updated: now, issues }, 1024);
    return issues;
  };
}

export function nginxIssuesForRules(rules: RuleIdentity[], now = Date.now()) {
  const warnings = new Map<number, string>();
  if (!snapshots.size) return warnings;
  const byId = new Map(rules.map(rule => [rule.id, rule]));
  for (const [hostId, snapshot] of snapshots) {
    if (now - snapshot.updated >= ttl) {
      snapshots.delete(hostId);
      continue;
    }
    for (const issue of snapshot.issues) {
      const rule = byId.get(issue.ruleId);
      if (!rule || identity(rule) !== issue.identity) continue;
      if (issue.reason === "cached" && warnings.has(rule.id)) continue;
      // Never include an internal tunnel endpoint in a user's rule response.
      warnings.set(rule.id, issue.entry && issue.reason !== "cached" ? "entry" : issue.reason);
    }
  }
  return warnings;
}
