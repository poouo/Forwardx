import { isForwardRuleProtocolTcpEnabled, isForwardRuleProtocolUdpEnabled } from "../shared/forwardTypes";
import { hasRuleAccessLimits } from "../shared/ruleLimits";
import { setBoundedMapValue } from "./boundedCache";

type LimitField = "maxIPs" | "maxConnections";
type Scope = { userId: number; ruleId?: number; tcpPorts: number[]; udpPorts: number[] };
export type AccessLimitSpec<K extends LimitField> = Scope & Record<K, number>;

// One snapshot per entry host. Keep account-wide and logical-rule quotas
// separate: taking the smaller value per port would break the account total.
export function accessLimitSpecs<K extends LimitField>(
  rules: any[], limitsForUser: (id: number) => Partial<Record<K, number>>, field: K,
): AccessLimitSpec<K>[] {
  const scopes = new Map<string, AccessLimitSpec<K>>();
  for (const rule of rules) {
    const userId = Number(rule.userId), port = Number(rule.sourcePort);
    if (!Number.isSafeInteger(userId) || userId <= 0 || !Number.isInteger(port) || port < 1 || port > 65535) continue;
    const add = (value: unknown, ruleId?: number) => {
      const limit = Math.floor(Number(value));
      if (!Number.isSafeInteger(limit) || limit <= 0) return;
      const key = ruleId ? `rule:${ruleId}` : `user:${userId}`;
      let spec = scopes.get(key);
      if (!spec) {
        spec = { userId, ...(ruleId ? { ruleId } : {}), ...({ [field]: limit } as Record<K, number>), tcpPorts: [], udpPorts: [] };
        scopes.set(key, spec);
      }
      if (isForwardRuleProtocolTcpEnabled(rule.protocol)) spec.tcpPorts.push(port);
      if (isForwardRuleProtocolUdpEnabled(rule.protocol)) spec.udpPorts.push(port);
    };
    add(limitsForUser(userId)[field]);
    const ruleId = Number(rule.forwardGroupRuleId || rule.id);
    if (Number.isSafeInteger(ruleId) && ruleId > 0) add(rule[field], ruleId);
  }
  const sorted = (ports: number[]) => [...new Set(ports)].sort((a, b) => a - b);
  return [...scopes.values()].filter(s => s.tcpPorts.length || s.udpPorts.length)
    .sort((a, b) => a.userId - b.userId || (a.ruleId || 0) - (b.ruleId || 0))
    .map(s => ({ ...s, tcpPorts: sorted(s.tcpPorts), udpPorts: sorted(s.udpPorts) }));
}

// Old Agents ignore ruleId and would merge or reject two policies for the
// same account. Remember recent negative reports for an actionable save error.
const unsupportedHosts = new Map<number, number>();
export function recordRuleAccessSupport(hostId: number, supported: boolean) {
  if (supported) unsupportedHosts.delete(hostId);
  else setBoundedMapValue(unsupportedHosts, hostId, Date.now(), 50_000);
}

export function lacksRuleAccessSupport(hostId: number) {
  return Date.now() - (unsupportedHosts.get(hostId) || 0) < 300_000;
}

// A downgrade or a new entry-group member can bypass the save-time check.
// Suppress only affected entry listeners until that Agent is upgraded.
export function gateRuleAccessLimits<T extends Record<string, any>>(rules: T[], supported: boolean, entryIds?: Set<number>): T[] {
  if (supported) return rules;
  return rules.map(rule => (!entryIds || entryIds.has(Number(rule.id))) && hasRuleAccessLimits(rule)
    ? { ...rule, isEnabled: false, resourceAccessDenied: true }
    : rule);
}
