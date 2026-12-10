import { exitGroupUsesMultipleExits, normalizeExitGroupStrategy, orderedTunnelProbeExtraExits } from "@shared/exitStrategy";
import { hostPolicyBool } from "../shared/hostTrafficPolicy";
import { isTunnelRelayFailover } from "../shared/tunnelRelay";

export type ExitGroupTunnelMember = {
  hostId?: number | null;
  connectHost?: string | null;
  priority?: number | null;
  isEnabled?: boolean | number | string | null;
};

export type TunnelExitEndpointSnapshot = {
  hostId?: number | null;
  listenPort?: number | null;
  mimicPort?: number | null;
  connectHost?: string | null;
};

export type PlannedTunnelExitEndpoint = {
  hostId: number;
  listenPort: number;
  mimicPort: number;
  connectHost: string | null;
};

function memberEnabled(value: unknown) {
  // SQLite/MySQL adapters may expose a boolean column as a number or string.
  // In particular, the string "0" is truthy in JavaScript and must not make
  // a disabled exit participate in endpoint planning.  Missing values retain
  // the schema's enabled-by-default behaviour.
  if (value === undefined || value === null || value === "") return true;
  if (value === false || value === 0) return false;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "0" || normalized === "false") return false;
  }
  return true;
}

/** The last relay can reach any of these exits through the same chain prefix. */
export function chainTunnelExitProbeBranches<T extends TunnelExitEndpointSnapshot & {
  seq?: number | null;
  isEnabled?: boolean | number | string | null;
}>(tunnel: any, hops: T[], exitNodes: T[]) {
  if (hops.length < 3 || isTunnelRelayFailover(tunnel, hops)
    || !["true", "1"].includes(String(tunnel?.loadBalanceEnabled).trim().toLowerCase())
    || !exitGroupUsesMultipleExits(tunnel?.loadBalanceStrategy)) return [];
  const backups = orderedTunnelProbeExtraExits(exitNodes);
  if (backups.length === 0) return [];
  return [
    { key: "primary", label: "主出口", endpoint: hops[hops.length - 1] },
    ...backups.map((endpoint, index) => ({ key: `exit-${index + 2}`, label: `出口 ${index + 2}`, endpoint })),
  ];
}

export function planExitGroupTunnelEndpoints(
  members: ExitGroupTunnelMember[],
  existingEndpoints: TunnelExitEndpointSnapshot[],
): PlannedTunnelExitEndpoint[] {
  const existingByHostId = new Map<number, TunnelExitEndpointSnapshot>();
  for (const endpoint of existingEndpoints) {
    const hostId = Number(endpoint?.hostId || 0);
    if (hostId > 0 && !existingByHostId.has(hostId)) existingByHostId.set(hostId, endpoint);
  }

  const seen = new Set<number>();
  return [...members]
    .sort((left, right) => Number(left.priority || 0) - Number(right.priority || 0))
    .filter((member) => memberEnabled(member.isEnabled))
    .map((member) => ({ ...member, hostId: Number(member.hostId || 0) }))
    .filter((member) => {
      if (member.hostId <= 0 || seen.has(member.hostId)) return false;
      seen.add(member.hostId);
      return true;
    })
    .map((member) => {
      const existing = existingByHostId.get(member.hostId);
      return {
        hostId: member.hostId,
        listenPort: Number(existing?.listenPort || 0),
        mimicPort: Number(existing?.mimicPort || 0),
        connectHost: String(member.connectHost || "").trim() || null,
      };
    });
}

export function forwardXExitStrategy(value: unknown) {
  const strategy = normalizeExitGroupStrategy(value);
  return strategy === "none" ? "round_robin" : strategy;
}

export function usesFallbackTunnelExits(tunnel: { loadBalanceEnabled?: unknown; loadBalanceStrategy?: unknown }) {
  return hostPolicyBool(tunnel.loadBalanceEnabled)
    && normalizeExitGroupStrategy(tunnel.loadBalanceStrategy) === "fallback";
}

export function selectFallbackTunnelDialExits<T>(exits: T[], hostId: (exit: T) => number, online: ReadonlyMap<number, boolean>): T[] {
  // Agent connectivity can fail independently of the tunnel. Keep trying the
  // configured endpoints when the panel has no confirmed online alternative.
  if (exits.length < 2 || !exits.some((exit) => online.get(hostId(exit)) === true)) return exits;
  return exits.filter((exit) => online.get(hostId(exit)) !== false);
}

/**
 * A failed multi-exit dial must not wait on the runtime's longer default
 * timeout before the handler retries another exit. Relay failover uses the
 * same fast path even when it has no exit group.
 */
export function shouldUseFastTunnelFailover(exitCandidateCount: number, relayFailover = false) {
  return relayFailover || Number(exitCandidateCount) > 1;
}

export function gostExitSelector(value: unknown) {
  const strategy = normalizeExitGroupStrategy(value);
  return {
    strategy: strategy === "fallback" ? "fifo" : strategy === "random" ? "random" : strategy === "ip_hash" ? "hash" : "round",
    maxFails: 1,
    failTimeout: strategy === "fallback" ? "5s" : "15s",
  };
}
