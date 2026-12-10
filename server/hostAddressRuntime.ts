import * as db from "./db";
import { pushAgentRefresh } from "./agentEvents";
import * as hopRepo from "./repositories/tunnelRepository";
import { clearTunnelRuntimeStatusForHost } from "./tunnelRuntimeStatus";
import { scheduleHostDdnsUpdate } from "./hostDdns";
import { usesFallbackTunnelExits } from "./tunnelExitStrategy";
import { hostPolicyBool } from "../shared/hostTrafficPolicy";

export function hostIngressAddress(hostLike: any) {
  return String(hostLike?.entryIp || hostLike?.ipv4 || hostLike?.ipv6 || hostLike?.ip || "").trim();
}

export function hostUsesAutomaticIngress(hostLike: any) {
  return !String(hostLike?.entryIp || "").trim();
}

export async function refreshAgentsAffectedByHostAddress(hostId: number, reason: string) {
  return refreshAgentsAffectedByHostTunnels(hostId, reason, false);
}

export async function refreshAgentsAffectedByTunnelExitLiveness(hostId: number) {
  return refreshAgentsAffectedByHostTunnels(hostId, "tunnel-exit-liveness-changed", true);
}

async function refreshAgentsAffectedByHostTunnels(hostId: number, reason: string, fallbackExitOnly: boolean) {
  const affected = new Set<number>();
  const id = Number(hostId);
  if (!Number.isInteger(id) || id <= 0) return;
  if (!fallbackExitOnly) affected.add(id);

  const tunnels = await db.getTunnelsByHost(id);
  await Promise.all((tunnels as any[]).map(async (tunnel: any) => {
    const entryHostId = Number(tunnel?.entryHostId || 0);
    const exitHostId = Number(tunnel?.exitHostId || 0);
    if (fallbackExitOnly && (!hostPolicyBool(tunnel.isEnabled) || !usesFallbackTunnelExits(tunnel))) return;
    const exits: Array<{ hostId?: unknown; listenPort?: unknown; isEnabled?: unknown }> =
      await hopRepo.getTunnelExitNodes(Number(tunnel.id));
    if (fallbackExitOnly) {
      const backups = exits.filter((exit) => hostPolicyBool(exit.isEnabled ?? true) && Number(exit.listenPort) > 0);
      if (backups.length === 0 || (exitHostId !== id && !backups.some((exit) => Number(exit.hostId) === id))) return;
    }
    if (entryHostId > 0) affected.add(entryHostId);
    if (!fallbackExitOnly && exitHostId > 0) affected.add(exitHostId);

    if (Number(tunnel.entryGroupId) > 0) {
      const group = await db.getForwardGroupById(Number(tunnel.entryGroupId));
      for (const member of (group as any)?.members || []) {
        if ((member.isEnabled === true || Number(member.isEnabled) === 1) && Number(member.hostId) > 0) affected.add(Number(member.hostId));
      }
    }

    const hops = await hopRepo.getTunnelHops(Number(tunnel?.id || 0));
    for (const hop of hops || []) {
      const hopHostId = Number((hop as any)?.hostId || 0);
      if (hopHostId > 0 && (!fallbackExitOnly || hopHostId !== exitHostId)) affected.add(hopHostId);
    }

    // Exit liveness changes only the dial lists at entries and relays.
    if (fallbackExitOnly) return;
    for (const exit of exits || []) {
      const exitHostId = Number((exit as any)?.hostId || 0);
      if (exitHostId > 0) affected.add(exitHostId);
    }
  }));

  for (const affectedHostId of affected) {
    pushAgentRefresh(affectedHostId, reason, { urgent: true });
  }
}

export async function refreshHostAddressRuntime(hostId: number, previousHost: any, reason: string) {
  await db.syncForwardChainsForHost(hostId, previousHost);
  await db.syncTunnelsForHostAddress(hostId, previousHost);
  await db.resetAgentRuntimeStateForHost(hostId);
  clearTunnelRuntimeStatusForHost(hostId);
  await refreshAgentsAffectedByHostAddress(hostId, reason);
}

export async function handleHostAddressChanged(hostId: number, currentHost: any, previousHost: any, reason: string, options: { forceRuntimeRefresh?: boolean; retryDdnsFailures?: boolean } = {}) {
  // Host DNS has its own per-host deduplication and retry scheduler. Do not
  // block forwarding recovery on a slow DNS provider.
  scheduleHostDdnsUpdate(currentHost, reason);
  if (options.forceRuntimeRefresh || hostUsesAutomaticIngress(previousHost)) {
    await refreshHostAddressRuntime(hostId, previousHost, reason);
  }
  // Refresh dependent resources before evaluating their group DNS. A failed
  // DNS request must not prevent the forwarding runtime from receiving its IP.
  await db.runForwardGroupsForHostAddressChange(hostId, reason).catch((error) => {
    console.warn(`[HostAddress] Forward group DDNS refresh failed host=${hostId}: ${error instanceof Error ? error.message : String(error)}`);
    if (options.retryDdnsFailures) throw error;
  });
}
