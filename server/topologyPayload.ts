import { isManagedForwardGroupChildRule } from "../shared/topology";
import { isTunnelRelayFailover } from "../shared/tunnelRelay";
import { canUseForwardRuleResource, filterTunnelFieldsForUser, visibleForwardGroupMemberIds, type LinkAccessScope } from "./linkAccessView";

export type TopologyUser = { id: number; role: string };

export function canViewRuleTopology(
  user: TopologyUser,
  rule: { userId?: number | null; pendingDelete?: boolean | null; forwardGroupRuleId?: number | null; forwardGroupMemberId?: number | null } | null | undefined,
) {
  return !!rule && !rule.pendingDelete && (user.role === "admin" || (rule.userId === user.id && !isManagedForwardGroupChildRule(rule)));
}

function hostSummary(host: { id: number; name?: string | null; isOnline?: boolean | null } | null | undefined) {
  return host ? { id: host.id, name: host.name, isOnline: host.isOnline } : null;
}

function topologyEnabled(value: unknown) {
  return value !== false && value !== 0 && value !== "0" && value !== "false";
}

function ruleAlternateTargets(raw: unknown): Array<{ targetIp: string; targetPort: number }> {
  let values = raw;
  if (typeof raw === "string") {
    try { values = JSON.parse(raw); } catch { return []; }
  }
  if (!Array.isArray(values)) return [];
  return values.flatMap((item) => {
    const targetIp = typeof item?.targetIp === "string" ? item.targetIp.trim() : "";
    const targetPort = Number(item?.targetPort);
    return targetIp && Number.isInteger(targetPort) && targetPort > 0 && targetPort <= 65535 ? [{ targetIp, targetPort }] : [];
  }).slice(0, 10);
}

// The graph needs display metadata, never credentials or probe diagnostics.
export function buildTunnelTopologyPayload(tunnel: any, scope: LinkAccessScope | null) {
  const visible = scope ? filterTunnelFieldsForUser(tunnel, scope) : tunnel;
  const groupSummary = (group?: { id: number; name?: string | null } | null) => group ? { id: group.id, name: group.name } : null;
  const exits = topologyEnabled(visible.loadBalanceEnabled ?? false) && !visible.exitGroup
    ? (visible.loadBalanceExits || []).filter((exit: { isEnabled?: boolean }) => topologyEnabled(exit.isEnabled))
    : [];
  const primary = hostSummary(visible.exitHost);
  const loadBalanceExits = exits.map((exit: any) => ({
    id: Number(exit.id), hostId: Number(exit.hostId), host: hostSummary(exit.host), listenPort: exit.listenPort as number | null,
  }));
  // Hydration supplies configured extra exits separately from the main exit.
  if (primary && loadBalanceExits.length && !loadBalanceExits.some((exit: {hostId: number; listenPort: number | null}) =>
    exit.hostId === primary.id && exit.listenPort === visible.listenPort)) {
    loadBalanceExits.unshift({ id: 0, hostId: primary.id, host: primary, listenPort: visible.listenPort ?? null });
  }
  return {
    id: Number(visible.id),
    name: visible.name as string,
    relayMode: isTunnelRelayFailover(tunnel, tunnel.hopHostIds ?? []) ? "failover" : "chain",
    connectionDirection: visible.connectionDirection as string | null,
    latestLatencyMs: visible.latestLatencyMs as number | null,
    latestLatencyIsTimeout: Boolean(visible.latestLatencyIsTimeout),
    latestLatencyAt: visible.latestLatencyAt as Date | null,
    entryHost: hostSummary(visible.entryHost),
    exitHost: hostSummary(visible.exitHost),
    entryGroup: groupSummary(visible.entryGroup),
    exitGroup: groupSummary(visible.exitGroup),
    pathLimited: Boolean(scope && (
      tunnel.hopHostIds?.length > visible.hopHostIds.length
      || (tunnel.entryHost && !visible.entryHost && !visible.entryGroup)
      || (tunnel.exitHost && !visible.exitHost && !visible.exitGroup)
    )),
    hopHostIds: (visible.hopHostIds || []) as number[],
    hopHosts: (visible.hopHosts || []).flatMap((host: Parameters<typeof hostSummary>[0]) => hostSummary(host) || []),
    loadBalanceExits,
  };
}

function groupTopology(group: any, scope: LinkAccessScope | null) {
  if (!group || (scope && !scope.groupIds.has(Number(group.id)))) return null;
  const visibleMemberIds = new Set(visibleForwardGroupMemberIds(group, scope));
  return {
    id: Number(group.id), name: group.name as string, groupMode: group.groupMode as string,
    activeMemberId: visibleMemberIds.has(Number(group.activeMemberId)) ? Number(group.activeMemberId) : null,
    members: (group.members || []).filter((member: any) => visibleMemberIds.has(Number(member.id))).map((member: any) => ({
      id: Number(member.id), memberType: member.memberType as string,
      hostId: member.hostId as number | null, tunnelId: member.tunnelId as number | null,
      priority: member.priority as number | null, isEnabled: member.isEnabled as boolean | null,
      ...(member.isChainExit ? { isChainExit: true } : {}),
      lastLatencyMs: member.lastLatencyMs as number | null, host: hostSummary(member.host),
      tunnel: member.tunnel ? { id: Number(member.tunnel.id), name: member.tunnel.name as string } : null,
    })),
  };
}

type RuleRow = NonNullable<Awaited<ReturnType<typeof import("./db").getForwardRuleById>>>;

export function buildRuleTopologyPayload(input: {
  user: TopologyUser;
  rule: RuleRow | null | undefined;
  tunnel: unknown;
  group: unknown;
  scope: LinkAccessScope | null;
  summary?: { latestLatencyMs: number | null; latestLatencyIsTimeout: boolean; latestLatencyAt: Date | null; bytesIn: number; bytesOut: number };
}) {
  const { user, rule, scope } = input;
  if (!rule || !canViewRuleTopology(user, rule) || (user.role !== "admin" && !scope)) return null;
  return {
    rule: {
      id: rule.id, name: rule.name, hostId: rule.hostId, sourcePort: rule.sourcePort, protocol: rule.protocol,
      forwardType: rule.forwardType, tunnelId: rule.tunnelId, forwardGroupId: rule.forwardGroupId,
      targetIp: rule.targetIp, targetPort: rule.targetPort, gostRelayHost: rule.gostRelayHost, gostRelayPort: rule.gostRelayPort,
      failoverEnabled: !!rule.failoverEnabled, failoverStrategy: rule.failoverStrategy,
      failoverTargets: rule.failoverEnabled ? ruleAlternateTargets(rule.failoverTargets) : [],
      isEnabled: rule.isEnabled && canUseForwardRuleResource(rule, scope), isRunning: rule.isRunning, disabledByUser: rule.disabledByUser,
      disabledByTunnel: rule.disabledByTunnel, disabledByGroup: rule.disabledByGroup,
      protocolBlockReason: rule.protocolBlockReason,
    },
    tunnel: input.tunnel ? buildTunnelTopologyPayload(input.tunnel, scope) : rule.tunnelId ? { hidden: true as const } : null,
    group: groupTopology(input.group, scope),
    summary: input.summary ? {
      latencyMs: input.summary.latestLatencyMs,
      isTimeout: input.summary.latestLatencyIsTimeout,
      recordedAt: input.summary.latestLatencyAt,
      bytesIn: input.summary.bytesIn,
      bytesOut: input.summary.bytesOut,
    } : null,
  };
}
