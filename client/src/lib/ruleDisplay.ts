import { forwardGroupRouteMembers } from "@shared/forwardGroup";
import { getTunnelHopIds } from "./tunnelDisplay";

export function formatBytes(n: number): string {
  if (!n || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(v >= 100 || i === 0 ? 0 : 2)} ${units[i]}`;
}

export function formatAddressWithPort(address: string, port: number | string): string {
  const value = String(address || "").trim();
  if (!value) return "";
  if (value.includes(":") && !value.startsWith("[") && !value.endsWith("]")) {
    return `[${value}]:${port}`;
  }
  return `${value}:${port}`;
}

export function normalizeForwardGroupModeForRule(group: any | null | undefined) {
  const mode = String(group?.groupMode || "failover");
  return mode === "port" || mode === "chain" || mode === "entry" || mode === "exit" ? mode : "failover";
}

export function isForwardChainGroup(group: any | null | undefined) {
  return normalizeForwardGroupModeForRule(group) === "chain";
}

export type RuleTargetGeo = {
  address: string;
  resolvedAddress: string;
  geoCountryCode: string;
  geoCountryName: string | null;
  geoRegion: string | null;
  geoEmoji: string | null;
  geoLatitudeMicro: number | null;
  geoLongitudeMicro: number | null;
};

export function normalizeAddressKey(value: unknown) {
  return String(value || "")
    .trim()
    .replace(/^\[/, "")
    .replace(/\]$/, "")
    .toLowerCase();
}

export function ruleGlobeRouteHostIds(rule: any, tunnelById: Map<number, any>, forwardGroupById: Map<number, any>) {
  const group = rule.forwardGroupId ? forwardGroupById.get(Number(rule.forwardGroupId)) : null;
  if (group && isForwardChainGroup(group)) {
    return [...(group.members || [])]
      .filter((member: any) => member.memberType !== "tunnel" && member.isEnabled !== false)
      .sort((a: any, b: any) => Number(a.priority) - Number(b.priority))
      .map((member: any) => Number(member.hostId || 0))
      .filter((id: number) => Number.isFinite(id) && id > 0);
  }
  if (rule.forwardType === "gost" && rule.tunnelId) {
    return getTunnelHopIds(tunnelById.get(Number(rule.tunnelId)));
  }
  if (group && group.groupType === "tunnel") {
    const member = forwardGroupRouteMembers(group)
      .find((item: any) => Number(item.tunnelId || 0) > 0);
    const tunnel = member ? tunnelById.get(Number(member.tunnelId)) : null;
    const hopIds = getTunnelHopIds(tunnel);
    if (hopIds.length > 0) return hopIds;
  }
  if (group && group.groupType !== "tunnel") {
    const member = forwardGroupRouteMembers(group)
      .find((item: any) => item.memberType !== "tunnel" && Number(item.hostId || 0) > 0);
    if (member) return [Number(member.hostId)];
  }
  return [Number(rule.hostId || 0)].filter((id) => id > 0);
}
