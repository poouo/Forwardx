import { MIN_RUNTIME_AGENT_VERSION, isAgentVersionAtLeast } from "./agentRouteUtils";
import { normalizeForwardRuleProtocol } from "@shared/forwardTypes";
import { type ForwardXRuntimeTransportVersion } from "./agentRuntimeRuleState";

/**
 * Normalize boolean values read from the database before they participate in
 * runtime planning.  SQLite adapters normally return 0/1, while some MySQL
 * drivers (and legacy rows) expose those values as strings.  JavaScript's
 * truthiness would otherwise treat the string "0" as enabled and could make
 * the Agent create listeners for disabled tunnels or exit nodes.
 *
 * Unknown values are returned unchanged so this helper is safe to use on
 * optional columns whose historical default is represented by `undefined`.
 */
export function normalizeAgentRuntimeBoolean(value: unknown): unknown {
  if (value === true || value === false) return value;
  if (value === 1 || value === "1") return true;
  if (value === 0 || value === "0") return false;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true") return true;
    if (normalized === "false") return false;
  }
  return value;
}

export function runtimeBool(value: unknown, fallback = false): boolean {
  const normalized = normalizeAgentRuntimeBoolean(value);
  if (normalized === undefined || normalized === null || normalized === "") return fallback;
  if (normalized === true || normalized === false) return normalized;
  // Preserve the caller's historical default for malformed/legacy values.
  // In particular, fields that used to be checked with `value !== false`
  // pass `fallback=true` so an absent/unknown optional flag remains enabled.
  return fallback;
}
export const AGENT_RATE_LIMIT_GUARD_VERSION = MIN_RUNTIME_AGENT_VERSION;
export const RATE_LIMIT_GUARD_FORWARD_TYPES = new Set(["iptables", "nftables", "realm", "socat", "nginx"]);
const BYTES_PER_MEGABIT = 1_000_000 / 8;
const GOST_UDP_LISTENER_METADATA = {
  keepalive: true,
  ttl: "30s",
  // GOST v3.2.6 GetInt ignores JSON numbers decoded as float64, so integer metadata stays string-encoded.
  readBufferSize: "8192",
  readQueueSize: "64",
  backlog: "128",
} as const;

export function buildGostRuleListener(protocol: "tcp" | "udp") {
  return protocol === "udp"
    ? { type: protocol, metadata: { ...GOST_UDP_LISTENER_METADATA } }
    : { type: protocol };
}

export function forwardXUDPTargetAddress(rule: any): string {
  return String(rule?.targetIp || rule?._originalTargetIp || "").trim();
}
export const agentLocalRuntimeStateCache = new Map<number, { signature: string; state: AgentLocalRuntimeState; updatedAt: number }>();
export type AgentLocalRuntimeRuleState = {
  listenFamily?:string;
  port: number;
  ruleId: number;
  tunnelId?: number;
  forwardType: string;
  targetIp?: string;
  targetPort?: number;
  protocol?: string;
  transportVersion?: ForwardXRuntimeTransportVersion;
  ready?: boolean;
};
export type AgentLocalRuntimeTunnelState = {
  port: number;
  tunnelId: number;
  forwardType: string;
  transportVersion?: ForwardXRuntimeTransportVersion;
  ready?: boolean;
};
export type AgentLocalRuntimeServiceState = {
  name: string;
  active: boolean;
  hasWork: boolean;
  status?: string;
  message?: string;
  hooksReady?: boolean;
  connectionState?: string;
};
export type AgentLocalRuntimeState = {
  rules: AgentLocalRuntimeRuleState[];
  tunnels: AgentLocalRuntimeTunnelState[];
  services: AgentLocalRuntimeServiceState[];
};

export function selectForwardChainListenerPort(
  childRules: any[],
  memberIdValue: unknown,
  hostIdValue: unknown,
  fallbackPortValue: unknown,
) {
  const memberId = Number(memberIdValue || 0);
  const hostId = Number(hostIdValue || 0);
  const fallbackPort = Number(fallbackPortValue || 0);
  const child = childRules.find((candidate: any) => {
    const pendingDelete = candidate?.pendingDelete === true
      || candidate?.pendingDelete === 1
      || candidate?.pendingDelete === "1"
      || String(candidate?.pendingDelete || "").toLowerCase() === "true";
    return !pendingDelete
      && Number(candidate?.forwardGroupMemberId || 0) === memberId
      && Number(candidate?.hostId || 0) === hostId;
  });
  const port = Number(child?.sourcePort || 0);
  return port > 0 ? port : fallbackPort;
}

export type ProtocolGuardPortPlan = {
  guardListenPort: number;
  failoverProxyPort: number;
  guardBackendPort: number;
};

const PROTOCOL_GUARD_PORT_MIN = 20000;
const PROTOCOL_GUARD_PORT_MAX = 65535;
const PROTOCOL_GUARD_LEGACY_SPAN = 20000;
export const PROTOCOL_GUARD_PROCESS_BACKENDS = new Set(["gost", "realm", "socat", "nginx"]);

export function shouldReconcileProtocolGuardBackend(useRuleGuard: boolean, forwardType: unknown) {
  // A saved isRunning flag describes the old forwarding engine, not the
  // in-process Guard lost on Agent restart. Kernel rules need reconciliation
  // too, even before the first local runtime snapshot has arrived.
  const type = String(forwardType || "");
  return useRuleGuard && (PROTOCOL_GUARD_PROCESS_BACKENDS.has(type) || RATE_LIMIT_GUARD_FORWARD_TYPES.has(type));
}

export function allocateProtocolGuardPorts(
  rules: Array<{ id?: unknown; sourcePort?: unknown; targetPort?: unknown }>,
  reservedPorts: Iterable<unknown> = [],
): Map<number, ProtocolGuardPortPlan> {
  const used = new Set<number>();
  const reserve = (value: unknown) => {
    const port = Number(value || 0);
    if (Number.isInteger(port) && port > 0 && port <= PROTOCOL_GUARD_PORT_MAX) used.add(port);
  };
  for (const port of reservedPorts) reserve(port);
  for (const rule of rules) {
    reserve(rule?.sourcePort);
    // A target may be a service on this Agent. Reserving every target port is
    // conservative, but prevents a loopback Guard backend from taking over a
    // real local service before the target address has been resolved.
    reserve(rule?.targetPort);
  }

  const ruleIds = Array.from(new Set(rules
    .map((rule) => Number(rule?.id || 0))
    .filter((id) => Number.isInteger(id) && id > 0)))
    .sort((left, right) => left - right);
  const poolSize = PROTOCOL_GUARD_PORT_MAX - PROTOCOL_GUARD_PORT_MIN + 1;
  const allocate = (preferredPort: number) => {
    const preferredOffset = preferredPort - PROTOCOL_GUARD_PORT_MIN;
    for (let offset = 0; offset < poolSize; offset += 1) {
      const port = PROTOCOL_GUARD_PORT_MIN + ((preferredOffset + offset) % poolSize);
      if (used.has(port)) continue;
      used.add(port);
      return port;
    }
    throw new Error("No free protocol guard internal port is available");
  };

  const plans = new Map<number, ProtocolGuardPortPlan>();
  for (const ruleId of ruleIds) {
    const legacyOffset = ruleId % PROTOCOL_GUARD_LEGACY_SPAN;
    plans.set(ruleId, {
      guardListenPort: allocate(39000 + legacyOffset),
      failoverProxyPort: allocate(41000 + legacyOffset),
      guardBackendPort: allocate(43000 + legacyOffset),
    });
  }
  return plans;
}

function normalizeRateLimitMbps(value: unknown) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.max(0, Math.floor(num));
}

export function userForwardRateLimitMbps(user: any) {
  const base = Math.max(
    normalizeRateLimitMbps(user?.gostRateLimitIn),
    normalizeRateLimitMbps(user?.gostRateLimitOut),
  );
  const dynamic = user?.dynamicRateLimitActive
    ? normalizeRateLimitMbps(user?.dynamicRateLimitMbps)
    : 0;
  return dynamic > 0 ? (base > 0 ? Math.min(base, dynamic) : dynamic) : base;
}

export function tunnelRateLimitMbps(tunnel: any) {
  return normalizeRateLimitMbps(tunnel?.rateLimitMbps);
}

export function forwardGroupRateLimitMbps(group: any) {
  return normalizeRateLimitMbps(group?.rateLimitMbps);
}

export function hasReportedRuleGuard(rule: { id: unknown; sourcePort: unknown; protocol?: unknown }, reportedRules: AgentLocalRuntimeRuleState[] = []) {
  return reportedRules.some(local => (
    local.forwardType === "guard"
    && Number(local.ruleId) === Number(rule.id)
    && Number(local.port) === Number(rule.sourcePort)
    && normalizeForwardRuleProtocol(local.protocol, "both") === normalizeForwardRuleProtocol(rule.protocol, "both")
  ));
}

export function selectEffectiveForwardRateLimit(options: {
  userId: number;
  hostId: number;
  userLimitMbps?: unknown;
  tunnelId?: unknown;
  tunnelLimitMbps?: unknown;
  forwardGroupId?: unknown;
  forwardGroupLimitMbps?: unknown;
  ruleId?: unknown;
  ruleLimitMbps?: unknown;
}) {
  const hostId = Math.max(0, Number(options.hostId) || 0);
  const tunnelId = Math.max(0, Number(options.tunnelId) || 0);
  const forwardGroupId = Math.max(0, Number(options.forwardGroupId) || 0);
  const candidates = [
    {
      mbps: normalizeRateLimitMbps(options.userLimitMbps),
    },
    {
      mbps: normalizeRateLimitMbps(options.tunnelLimitMbps),
      enabled: tunnelId > 0,
    },
    {
      mbps: normalizeRateLimitMbps(options.forwardGroupLimitMbps),
      enabled: forwardGroupId > 0,
    },
    {
      mbps: normalizeRateLimitMbps(options.ruleLimitMbps),
      enabled: Number(options.ruleId) > 0,
    },
  ].filter((candidate) => candidate.enabled !== false && candidate.mbps > 0);
  if (candidates.length === 0) return { mbps: 0, scope: "" };
  const selected = candidates.reduce((current, candidate) => (
    candidate.mbps < current.mbps ? candidate : current
  ));
  // Plans and resources supply a per-rule ceiling. Every engine must use the
  // same rule identity so unrelated listeners never consume one another's rate.
  return { mbps: selected.mbps, scope: `rule-${Number(options.ruleId) || 0}-host-${hostId}` };
}

export function mbpsToBytesPerSecond(mbps: unknown) {
  return Math.max(0, Math.floor(normalizeRateLimitMbps(mbps) * BYTES_PER_MEGABIT));
}

export function selectProtocolGuardRateLimit(options: {
  agentVersion: string;
  hostId: number;
  rule: { forwardType?: unknown; tunnelId?: unknown; userId?: unknown; tunnelMode?: unknown; tunnelEntry?: unknown };
  limitIn: number;
  limitOut: number;
  rateLimitScope?: unknown;
}) {
  const forwardType = String(options.rule?.forwardType || "").trim();
  const tunnelId = Number(options.rule?.tunnelId || 0);
  const nginxTunnelEntry = tunnelId > 0
    && String(options.rule?.tunnelMode || "").trim().toLowerCase() === "nginx_stream"
    && options.rule?.tunnelEntry === true;
  const userId = Number(options.rule?.userId || 0);
  const limitIn = Math.max(0, Math.floor(Number(options.limitIn) || 0));
  const limitOut = Math.max(0, Math.floor(Number(options.limitOut) || 0));
  if (
    !isAgentVersionAtLeast(options.agentVersion, AGENT_RATE_LIMIT_GUARD_VERSION)
    || (tunnelId > 0 && !nginxTunnelEntry)
    || (!RATE_LIMIT_GUARD_FORWARD_TYPES.has(forwardType) && !nginxTunnelEntry)
    || (nginxTunnelEntry && forwardType !== "gost")
    || userId <= 0
    || (limitIn <= 0 && limitOut <= 0)
  ) {
    return { rateLimitScope: "", limitIn: 0, limitOut: 0 };
  }
  return {
    rateLimitScope: String(options.rateLimitScope || "").trim() || (nginxTunnelEntry
      ? `user-${userId}-host-${Math.max(0, Number(options.hostId) || 0)}-tunnel-${tunnelId}`
      : `user-${userId}-host-${Math.max(0, Number(options.hostId) || 0)}`),
    limitIn,
    limitOut,
  };
}

export function selectProtocolGuardProxyProtocol(options: {
  backendPort: number;
  backendForwardType?: unknown;
  receive: boolean;
  send: boolean;
}) {
  const receive = options.receive === true;
  const send = options.send === true;
  const backendForwardType = String(options.backendForwardType || "").trim().toLowerCase();
  const backendConsumesProxyProtocol = Number(options.backendPort) > 0
    && (backendForwardType === "gost" || backendForwardType === "realm");
  return {
    proxyProtocolReceive: receive,
    // GOST and Realm consume the Guard's internal PROXY header before applying
    // their own send setting. Transparent backends such as Nginx must only see
    // a header when the user explicitly enabled sending it downstream.
    proxyProtocolSend: send || (receive && backendConsumesProxyProtocol),
  };
}
