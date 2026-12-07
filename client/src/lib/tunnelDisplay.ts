import { t as translateText } from "@/i18n";
import { exitGroupUsesMultipleExits, normalizeExitGroupStrategy, orderedTunnelProbeExtraExits } from "@shared/exitStrategy";

type TunnelLatencySample = {
  seriesKey?: string | null;
  seriesLabel?: string | null;
  latencyMs?: number | null;
  isTimeout?: boolean | null;
  recordedAt?: string | Date | null;
};

export type TunnelLatencyItem = { key: string; label: string; latencyMs: number | null; isTimeout: boolean };

export function normalizeTunnelLatencySeriesKey(value: unknown) {
  return String(value || "").trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "total";
}

export function tunnelLatencySeriesDisplayName(key: string, label?: string | null) {
  if (label?.trim()) return label.trim();
  if (key === "total") return translateText("总延迟");
  if (key === "primary") return translateText("主出口");
  return key.replace(/^exit-/, `${translateText("出口")} `);
}

export function tunnelLatencyDetailEntries(tunnel: any, hosts?: any[]) {
  if (!Array.isArray(tunnel?.latestLatencySeries)) return [];
  const samples: TunnelLatencySample[] = tunnel.latestLatencySeries;
  const primaryHostId = Number(tunnel?.exitHostId);
  const multiExit = !!tunnel?.loadBalanceEnabled && exitGroupUsesMultipleExits(tunnel?.loadBalanceStrategy);
  const extraExits = multiExit ? orderedTunnelProbeExtraExits<any>(tunnel.loadBalanceExits || []) : [];
  const exitByKey = new Map<string, number>();
  if (primaryHostId > 0) exitByKey.set("primary", primaryHostId);
  for (const [index, exit] of extraExits.entries()) exitByKey.set(`exit-${index + 2}`, Number(exit.hostId));
  const exitKeyByHost = new Map(Array.from(exitByKey, ([key, id]) => [id, key]));
  const entryMembers = (tunnel?.entryGroup?.members || []).filter((member: any) => member.isEnabled !== false);
  const entryIds = new Set([Number(tunnel?.entryHostId), ...entryMembers.map((member: any) => Number(member.hostId))]
    .filter((id) => id > 0));
  const knownHosts = [...(hosts || []), ...extraExits.map((exit) => exit.host),
    ...entryMembers.map((member: any) => member.host)].filter(Boolean);
  const hostName = (id: number) => tunnelHopHostName(tunnel, id, knownHosts);
  const direct = getTunnelHopIds(tunnel).length <= 2;
  const singleEntryId = direct && entryIds.size === 1 ? Number(tunnel?.entryHostId) : 0;
  const paths = new Map<string, { at: number; item: TunnelLatencyItem }>();
  const coveredExits = new Set<string>();
  const otherItems: TunnelLatencyItem[] = [];
  for (const sample of samples) {
    const key = normalizeTunnelLatencySeriesKey(sample.seriesKey);
    if (key === "total") continue;
    const exitId = exitByKey.get(key);
    const item: TunnelLatencyItem = {
      key,
      label: exitId ? hostName(exitId) : tunnelLatencySeriesDisplayName(key, sample.seriesLabel),
      latencyMs: typeof sample.latencyMs === "number" && Number.isFinite(sample.latencyMs) ? sample.latencyMs : null,
      isTimeout: !!sample.isTimeout,
    };
    const entry = /^entry-(\d+)(?:-(primary|exit-\d+))?$/.exec(key);
    const hop = /^hop-(\d+)-(\d+)$/.exec(key);
    const branch = entry ? entry[2] || "primary" : hop && direct ? exitKeyByHost.get(Number(hop[2])) : undefined;
    const from = Number(entry?.[1] ?? hop?.[1] ?? (exitId ? singleEntryId : 0));
    const to = Number(hop?.[2] ?? (branch && exitByKey.get(branch)) ?? exitId);
    if (!(from > 0 && to > 0)) {
      otherItems.push(item);
      continue;
    }
    item.label = `${hostName(from)} → ${hostName(to)}`;
    if (branch && (entry || entryIds.has(from))) coveredExits.add(branch);
    // For direct tunnels a manual hop and an automatic entry result measure the same path.
    const pathKey = direct ? `${from}-${to}` : key;
    const at = sample.recordedAt ? new Date(sample.recordedAt).getTime() || 0 : 0;
    const previous = paths.get(pathKey);
    if (!previous || previous.at < at) paths.set(pathKey, { at, item });
  }

  return [...Array.from(paths.values(), ({ item }) => item), ...otherItems.filter((item) => !coveredExits.has(item.key))];
}

export function tunnelEndpointName(tunnel: any | null | undefined, role: "entry" | "exit", hosts: any[] | undefined) {
  const hostId = Number(role === "entry" ? tunnel?.entryHostId : tunnel?.exitHostId);
  const fromList = hosts?.find((host: any) => Number(host.id) === hostId);
  const fromTunnel = role === "entry" ? tunnel?.entryHost : tunnel?.exitHost;
  return fromList?.name || fromTunnel?.name || translateText("主机 #{0}", [hostId]);
}

export function tunnelHopHostName(tunnel: any | null | undefined, hostId: number, hosts: any[] | undefined) {
  const id = Number(hostId);
  const fromList = hosts?.find((host: any) => Number(host.id) === id);
  const fromTunnel = Array.isArray(tunnel?.hopHosts)
    ? tunnel.hopHosts.find((host: any) => Number(host?.id) === id)
    : null;
  if (fromList?.name || fromTunnel?.name) return fromList?.name || fromTunnel?.name;
  if (Number(tunnel?.entryHostId) === id) return tunnelEndpointName(tunnel, "entry", hosts);
  if (Number(tunnel?.exitHostId) === id) return tunnelEndpointName(tunnel, "exit", hosts);
  return translateText("主机 #{0}", [id]);
}

export function getTunnelLoadBalanceExitNames(tunnel: any | null | undefined, hosts: any[] | undefined) {
  if (normalizeExitGroupStrategy(tunnel?.loadBalanceStrategy) === "none") return [];
  if (!Array.isArray(tunnel?.loadBalanceExits)) return [];
  const names = tunnel.loadBalanceExits
    .map((exit: any) => Number(exit?.hostId || 0))
    .filter((hostId: number) => hostId > 0)
    .map((hostId: number) => tunnelHopHostName(tunnel, hostId, hosts))
    .map((name: string) => String(name || "").trim())
    .filter(Boolean);
  return Array.from(new Set(names));
}

export function getTunnelExitNames(tunnel: any | null | undefined, hosts: any[] | undefined) {
  const primaryExitId = Number(tunnel?.exitHostId || 0);
  const primaryName = primaryExitId > 0 ? tunnelHopHostName(tunnel, primaryExitId, hosts) : "";
  const names = [
    String(primaryName || "").trim(),
    ...getTunnelLoadBalanceExitNames(tunnel, hosts),
  ].filter(Boolean);
  return Array.from(new Set(names));
}

export function getTunnelHopIds(tunnel: any | null | undefined) {
  const hopIds = Array.isArray(tunnel?.hopHostIds)
    ? tunnel.hopHostIds.map((id: any) => Number(id)).filter((id: number) => Number.isFinite(id) && id > 0)
    : [];
  if (hopIds.length >= 2) return hopIds;
  return [Number(tunnel?.entryHostId || 0), Number(tunnel?.exitHostId || 0)].filter((id) => id > 0);
}

/** Card overview only; full member names and route details belong in the dialog. */
export function getTunnelCardRouteSummary(tunnel: any, hosts: any[] | undefined, entryGroupName?: string | null, exitGroupName?: string | null) {
  const hops = getTunnelHopIds(tunnel);
  const entry = String(entryGroupName || "").trim() || tunnelEndpointName(tunnel, "entry", hosts);
  const exits = getTunnelExitNames(tunnel, hosts);
  const exit = String(exitGroupName || "").trim() || (exits.length > 1
    ? translateText("{0} 个出口", [exits.length])
    : tunnelEndpointName(tunnel, "exit", hosts));
  return [entry, ...(hops.length > 2 ? [translateText("{0} 个中转", [hops.length - 2])] : []), exit].join(" → ");
}

export function getTunnelRouteText(
  tunnel: any | null | undefined,
  hosts: any[] | undefined,
  exitGroupName?: string | null,
) {
  const hopNames = getTunnelHopIds(tunnel)
    .map((hostId: number) => tunnelHopHostName(tunnel, hostId, hosts))
    .map((name: string) => String(name || "").trim())
    .filter(Boolean);
  if (hopNames.length === 0) return "-";
  const normalizedExitGroupName = String(exitGroupName || "").trim();
  if (normalizedExitGroupName) {
    hopNames[hopNames.length - 1] = normalizedExitGroupName;
    const exitNames = getTunnelExitNames(tunnel, hosts);
    const routeText = String(tunnel?.relayMode || "").toLowerCase() === "failover" && hopNames.length >= 4
      ? translateText("{0} -> 中转：{1} -> {2}", [hopNames[0], hopNames.slice(1, -1).join(" / "), hopNames[hopNames.length - 1]])
      : hopNames.join(" -> ");
    return exitNames.length > 0 ? translateText("{0}；出口：{1}", [routeText, exitNames.join(" / ")]) : routeText;
  }
  const routeText = String(tunnel?.relayMode || "").toLowerCase() === "failover" && hopNames.length >= 4
    ? translateText("{0} -> 中转：{1} -> {2}", [hopNames[0], hopNames.slice(1, -1).join(" / "), hopNames[hopNames.length - 1]])
    : hopNames.join(" -> ");
  const extraExitNames = getTunnelLoadBalanceExitNames(tunnel, hosts)
    .filter((name) => !hopNames.includes(name));
  if (extraExitNames.length > 0) {
    return translateText("{0}；出口：{1}", [routeText, getTunnelExitNames(tunnel, hosts).join(" / ")]);
  }
  return routeText;
}

export function tunnelTestIndicatesTimeout(input: {
  status?: unknown;
  details?: Array<{ success?: unknown; pending?: unknown; message?: unknown; latencyMs?: unknown }>;
  latestLatencyIsTimeout?: unknown;
}) {
  const status = String(input.status || "").toLowerCase();
  if (status === "success") return false;
  if (status === "failed") return true;
  if (status === "pending" || status === "running") return false;

  const details = (input.details || []).filter((detail) => (
    detail.pending
    || detail.success
    || detail.message
    || (typeof detail.latencyMs === "number" && Number.isFinite(detail.latencyMs))
  ));
  if (details.some((detail) => detail.pending)) return false;
  if (details.length > 0) return !details.some((detail) => detail.success === true);
  return input.latestLatencyIsTimeout === true;
}
