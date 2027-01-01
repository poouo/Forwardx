import { forwardChainSegments } from "@shared/forwardGroup";
import { t as translateText } from "@/i18n";
import { getLinkTestTotalLatency, parseLinkTestMessage } from "@/components/LinkTestLatencySummary";
import { Card, CardContent } from "@/components/ui/card";
import { type LinkSection as TunnelSection } from "@/components/LinkSectionTabs";
import { normalizeCountryCode } from "@/lib/countryFeatures";
import { type LinkAvailabilityResult } from "@/lib/linkAvailability";
import { getTunnelHopIds, getTunnelRouteText, tunnelLatencyDetailEntries, tunnelTestIndicatesTimeout } from "@/lib/tunnelDisplay";
import { Loader2 } from "lucide-react";
import { GlobeWorkspace, globeTooltip, useGlobeCountries, useGlobeScene } from "@/components/GlobeWorkspace";
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

const ThreeGlobe = lazy(() => import("@/components/ThreeGlobe"));

type TunnelGlobeHostPoint = {
  host: any;
  id: number;
  name: string;
  lat: number;
  lng: number;
  regionText: string;
};

export type TunnelGlobeLink = {
  id: string;
  kind: "tunnel" | "chain";
  item: any;
  name: string;
  routeText: string;
  routeHosts: TunnelGlobeHostPoint[];
  branches?: { start: TunnelGlobeHostPoint; end: TunnelGlobeHostPoint }[];
  statusText: string;
  latencyText: string;
  color: string;
  available: boolean;
};

export type TunnelMapEditor = {
  key: string;
  kind: TunnelGlobeLink["kind"];
  id: number;
  name: string;
  section: TunnelSection;
  request: number;
  error?: string;
};

type TunnelGlobePath = {
  link: TunnelGlobeLink;
  segmentIndex: number;
  layerIndex: number;
  layerCount: number;
  startLat: number;
  startLng: number;
  endLat: number;
  endLng: number;
  altitude: number;
  coords: Array<{ lat: number; lng: number; alt: number }>;
};
const TUNNEL_GLOBE_PATH_SURFACE_ALTITUDE = 0.026;
const TUNNEL_GLOBE_PATH_MIN_ALTITUDE = 0.038;
const TUNNEL_GLOBE_PATH_MAX_ALTITUDE = 0.082;
const TUNNEL_GLOBE_PATH_LAYER_ALTITUDE_STEP = 0.005;
const TUNNEL_GLOBE_PATH_LAYER_ALTITUDE_MAX = 0.014;

function hostGeoCoordinate(host: any) {
  if (host?.geoLatitudeMicro == null || host?.geoLongitudeMicro == null) return null;
  const lat = Number(host.geoLatitudeMicro) / 1_000_000;
  const lng = Number(host.geoLongitudeMicro) / 1_000_000;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  return { lat, lng };
}

function hostRegionText(host: any) {
  return [host?.geoCountryName || host?.geoCountryCode, host?.geoRegion]
    .map((value) => String(value || "").trim())
    .filter(Boolean)
    .join(" / ");
}

function hostCountryCode(host: any) {
  return normalizeCountryCode(host?.geoCountryCode);
}

function createTunnelGlobeHostPoint(host: any): TunnelGlobeHostPoint | null {
  const coord = hostGeoCoordinate(host);
  if (!coord) return null;
  const name = String(host?.name || host?.ip || `主机 #${host?.id || "-"}`).trim();
  return {
    host,
    id: Number(host.id),
    name,
    lat: coord.lat,
    lng: coord.lng,
    regionText: hostRegionText(host),
  };
}

function formatGlobeLatency(value: unknown, timeout?: unknown) {
  if (timeout) return translateText("超时");
  const latency = Number(value);
  return value != null && Number.isFinite(latency) && latency >= 0 ? `${Math.round(latency)}ms` : translateText("未测试");
}

function hasLatestTunnelLatency(tunnel: any) {
  return tunnel?.latestLatencyAt != null
    || tunnel?.latestLatencyMs != null
    || tunnel?.latestLatencyIsTimeout === true;
}

function tunnelManualTestLatencyMs(tunnel: any) {
  const value = tunnel?.lastLatencyMs;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Number(value) : null;
}

function tunnelLatestStatLatencyMs(tunnel: any) {
  const value = tunnel?.latestLatencyMs;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Number(value) : null;
}

function hasStructuredTunnelTestMessage(parsed: ReturnType<typeof parseLinkTestMessage>) {
  return !!parsed?.details?.length || typeof parsed?.totalLatencyMs === "number";
}

function tunnelDisplayLatencyMs(tunnel: any) {
  const parsed = parseLinkTestMessage(tunnel?.lastTestMessage);
  const structuredMessage = hasStructuredTunnelTestMessage(parsed);
  const manualFallback = tunnelManualTestLatencyMs(tunnel);
  const latestFallback = tunnelLatestStatLatencyMs(tunnel);
  const status = String(tunnel?.lastTestStatus || "");
  const isSuccess = status === "success";
  const isFailed = status === "failed";
  const latency = getLinkTestTotalLatency({
    parsed,
    fallbackLatencyMs: manualFallback,
    isSuccess: isSuccess || (!structuredMessage && !isFailed && manualFallback !== null),
  });
  if (structuredMessage || isSuccess || isFailed || latency !== null) return latency;
  if (latestFallback !== null) return latestFallback;
  return manualFallback;
}

export function tunnelDisplayLatencyList(tunnel: any, hosts?: any[]) {
  const entries = tunnelLatencyDetailEntries(tunnel, hosts);
  if (entries.length === 0) {
    const value = tunnelDisplayLatencyMs(tunnel);
    return typeof value === "number" && Number.isFinite(value)
      ? [{ label: translateText("总延迟"), latencyMs: value, isTimeout: false, key: "total" }]
      : tunnelLatencyIsTimeout(tunnel)
        ? [{ label: translateText("总延迟"), latencyMs: null, isTimeout: true, key: "total" }]
        : [];
  }
  const total = tunnel?.latestLatencyMs;
  const totalLatency = typeof total === "number" && Number.isFinite(total) ? total : null;
  const totalEntry = totalLatency !== null || tunnel?.latestLatencyIsTimeout === true
    ? [{ label: translateText("总延迟"), latencyMs: totalLatency, isTimeout: !!tunnel?.latestLatencyIsTimeout, key: "total" }]
    : [];
  return [...totalEntry, ...entries];
}

function tunnelLatencyIsTimeout(tunnel: any) {
  const value = tunnelDisplayLatencyMs(tunnel);
  const hasLatency = typeof value === "number" && Number.isFinite(value) && value >= 0;
  if (hasLatency) return false;
  const parsed = parseLinkTestMessage(tunnel?.lastTestMessage);
  return tunnelTestIndicatesTimeout({
    status: tunnel?.lastTestStatus,
    details: parsed.details,
    latestLatencyIsTimeout: hasLatestTunnelLatency(tunnel) ? tunnel?.latestLatencyIsTimeout : false,
  });
}
function normalizeLongitude(lng: number) {
  if (lng < -180) return lng + 360;
  if (lng > 180) return lng - 360;
  return lng;
}

function longitudeDeltaDegrees(from: number, to: number) {
  let delta = to - from;
  if (delta > 180) delta -= 360;
  if (delta < -180) delta += 360;
  return delta;
}

function globeDistanceDegrees(start: Pick<TunnelGlobePath, "startLat" | "startLng" | "endLat" | "endLng">) {
  const toRad = (value: number) => (value * Math.PI) / 180;
  const lat1 = toRad(start.startLat);
  const lat2 = toRad(start.endLat);
  const lng1 = toRad(start.startLng);
  const lng2 = toRad(start.endLng);
  const angle = Math.acos(Math.min(1, Math.max(-1, Math.sin(lat1) * Math.sin(lat2) + Math.cos(lat1) * Math.cos(lat2) * Math.cos(lng2 - lng1))));
  return (angle * 180) / Math.PI;
}

function tunnelGlobeArcLayerKey(start: TunnelGlobeHostPoint, end: TunnelGlobeHostPoint) {
  const a = `${start.id}:${start.lat.toFixed(3)}:${start.lng.toFixed(3)}`;
  const b = `${end.id}:${end.lat.toFixed(3)}:${end.lng.toFixed(3)}`;
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

function createTunnelGlobePathCoords(path: Pick<TunnelGlobePath, "startLat" | "startLng" | "endLat" | "endLng" | "altitude" | "layerIndex" | "layerCount">) {
  const dLat = path.endLat - path.startLat;
  const dLng = longitudeDeltaDegrees(path.startLng, path.endLng);
  const midLat = (path.startLat + path.endLat) / 2;
  const lngScale = Math.max(0.35, Math.cos((midLat * Math.PI) / 180));
  const projectedLng = dLng * lngScale;
  const distance = Math.sqrt(dLat * dLat + projectedLng * projectedLng);
  const layerOffset = path.layerIndex - (path.layerCount - 1) / 2;
  const sideSpacing = path.layerCount > 1 ? Math.min(7.5, Math.max(1.8, globeDistanceDegrees(path) / 24)) : 0;
  const offset = layerOffset * sideSpacing;
  const offsetLat = distance > 0 ? (projectedLng / distance) * offset : 0;
  const offsetLng = distance > 0 ? (-dLat / (distance * lngScale)) * offset : 0;

  const steps = Math.max(12, Math.ceil(Math.max(distance, Math.abs(dLng)) / 1.5));
  return Array.from({ length: steps + 1 }, (_, index) => {
    const progress = index / steps;
    const lift = Math.sin(Math.PI * progress);
    return {
      lat: Math.max(-90, Math.min(90, path.startLat + dLat * progress + offsetLat * lift)),
      lng: normalizeLongitude(path.startLng + dLng * progress + offsetLng * lift),
      alt: TUNNEL_GLOBE_PATH_SURFACE_ALTITUDE + (path.altitude - TUNNEL_GLOBE_PATH_SURFACE_ALTITUDE) * lift,
    };
  });
}

function renderTunnelGlobeLinkTooltip(link: TunnelGlobeLink) {
  return globeTooltip({
    title: link.name,
    color: link.color,
    status: link.statusText,
    rows: [
      { label: translateText("类型"), value: translateText(link.kind === "tunnel" ? "隧道链路" : "转发链") },
      { label: translateText("延迟"), value: link.latencyText },
      { label: translateText("链路"), value: link.routeText },
    ],
    action: translateText("点击编辑"),
  });
}

function buildTunnelGlobeDataKey(
  tunnels: any[],
  chainGroups: any[],
  hosts: any[],
  isTunnelSupported: (tunnel: any) => boolean,
  tunnelAvailabilityById: Map<number, LinkAvailabilityResult>,
  groupAvailabilityById: Map<number, LinkAvailabilityResult>,
) {
  const hostParts = (hosts || [])
    .map((host: any) => [
      Number(host?.id || 0),
      host?.name || "",
      host?.ip || "",
      host?.geoLatitudeMicro ?? "",
      host?.geoLongitudeMicro ?? "",
      host?.geoCountryCode || "",
      host?.geoCountryName || "",
      host?.geoRegion || "",
    ].join(":"))
    .sort();
  const tunnelParts = (tunnels || [])
    .map((tunnel: any) => [
      Number(tunnel?.id || 0),
      tunnel?.name || "",
      tunnel?.mode || "",
      Number(!!isTunnelSupported(tunnel)),
      tunnelAvailabilityById.get(Number(tunnel?.id || 0))?.status || "",
      Number(!!tunnel?.isEnabled),
      getTunnelHopIds(tunnel).join(">"),
    ].join(":"))
    .sort();
  const chainParts = (chainGroups || [])
    .map((group: any) => [
      Number(group?.id || 0),
      group?.name || "",
      groupAvailabilityById.get(Number(group?.id || 0))?.status || "",
      Number(!!group?.isEnabled),
      Number(group?.exitGroupId || 0),
      [...(group?.entryGroup?.members || []), ...(group?.members || [])]
        .sort((a: any, b: any) => Number(a?.priority || 0) - Number(b?.priority || 0))
        .map((member: any) => `${Number(member?.hostId || 0)}:${Number(member?.priority || 0)}:${Number(!!member.isChainExit)}:${Number(!!member.isEnabled)}`)
        .join(">"),
    ].join(":"))
    .sort();
  return [hostParts.join("|"), tunnelParts.join("|"), chainParts.join("|")].join("\n");
}

export function TunnelWorldGlobe({
  tunnels,
  chainGroups,
  hosts,
  isTunnelSupported,
  tunnelAvailabilityById,
  groupAvailabilityById,
  editor,
  editorKey,
  onEditLink,
}: {
  tunnels: any[];
  chainGroups: any[];
  hosts: any[];
  isTunnelSupported: (tunnel: any) => boolean;
  tunnelAvailabilityById: Map<number, LinkAvailabilityResult>;
  groupAvailabilityById: Map<number, LinkAvailabilityResult>;
  editor?: ReactNode;
  editorKey?: string;
  onEditLink: (link: TunnelGlobeLink) => void;
}) {
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const scene = useGlobeScene(hoveredKey !== null, !!editor);
  const countries = useGlobeCountries();
  const globeDataKey = useMemo(
    () => buildTunnelGlobeDataKey(tunnels, chainGroups, hosts, isTunnelSupported, tunnelAvailabilityById, groupAvailabilityById),
    [chainGroups, groupAvailabilityById, hosts, isTunnelSupported, tunnelAvailabilityById, tunnels]
  );

  const globeAvailabilityStyle = (state: LinkAvailabilityResult | undefined, enabled: boolean) => {
    if (!enabled || state?.status === "disabled") {
      return { statusText: translateText("已停用"), color: "#94a3b8", available: false };
    }
    if (state?.status === "available") {
      return { statusText: translateText("可用"), color: "#16a36b", available: true };
    }
    if (state?.status === "degraded" || state?.status === "pending") {
      return { statusText: state.status === "degraded" ? translateText("部分可用") : translateText("检测中"), color: "#d68a0a", available: false };
    }
    return { statusText: translateText("不可用"), color: "#e05275", available: false };
  };

  const globeData = useMemo(() => {
    const hostById = new Map<number, any>((hosts || []).map((host: any) => [Number(host.id), host]));
    const hostPointById = new Map<number, TunnelGlobeHostPoint>();
    const pointForHostId = (hostId: number) => {
      if (hostPointById.has(hostId)) return hostPointById.get(hostId) || null;
      const point = createTunnelGlobeHostPoint(hostById.get(hostId));
      if (point) hostPointById.set(hostId, point);
      return point;
    };

    const links: TunnelGlobeLink[] = [];
    let skipped = 0;

    (tunnels || []).forEach((tunnel: any) => {
      const routeHosts = getTunnelHopIds(tunnel)
        .map((hostId: number) => pointForHostId(Number(hostId)))
        .filter(Boolean) as TunnelGlobeHostPoint[];
      if (routeHosts.length < 2) {
        skipped += 1;
        return;
      }
      const supported = isTunnelSupported(tunnel);
      const enabled = supported && !!tunnel.isEnabled;
      const style = globeAvailabilityStyle(tunnelAvailabilityById.get(Number(tunnel.id)), enabled);
      links.push({
        id: `tunnel:${tunnel.id}`,
        kind: "tunnel",
        item: tunnel,
        name: String(tunnel.name || translateText("隧道 #{0}", [tunnel.id])),
        routeText: getTunnelRouteText(tunnel, hosts),
        routeHosts,
        statusText: !supported ? translateText("协议未启用") : style.statusText,
        latencyText: formatGlobeLatency(tunnelDisplayLatencyMs(tunnel), tunnelLatencyIsTimeout(tunnel)),
        color: style.color,
        available: style.available,
      });
    });

    (chainGroups || []).forEach((group: any) => {
      const members = [...(group.members || [])].sort((a: any, b: any) => Number(a.priority) - Number(b.priority));
      const entries = (group.entryGroup?.members || []).filter((m: any) => m.isEnabled !== false);
      const branches = group.exitGroupId ? forwardChainSegments(members, entries).flatMap(edge => {
        const start = pointForHostId(edge.fromHostId);
        const end = pointForHostId(edge.toHostId);
        return start && end ? [{ start, end }] : [];
      }) : undefined;
      const routeHosts = [...entries, ...members]
        .map((member: any) => pointForHostId(Number(member.hostId || 0)))
        .filter(Boolean) as TunnelGlobeHostPoint[];
      if (routeHosts.length < 2) {
        skipped += 1;
        return;
      }
      const enabled = !!group.isEnabled;
      const style = globeAvailabilityStyle(groupAvailabilityById.get(Number(group.id)), enabled);
      links.push({
        id: `chain:${group.id}`,
        kind: "chain",
        item: group,
        name: String(group.name || translateText("转发链 #{0}", [group.id])),
        branches,
        routeText: branches ? branches.map(edge => edge.start.name + " → " + edge.end.name).join(" / ") : routeHosts.map((host) => host.name).join(" -> "),
        routeHosts,
        statusText: style.statusText,
        latencyText: formatGlobeLatency(group.latestLatencyMs, group.latestLatencyIsTimeout),
        color: style.color,
        available: style.available,
      });
    });

    const rawSegments = links.flatMap(link => {
      const edges = link.branches ?? link.routeHosts.slice(0, -1).map((start, index) => ({ start, end: link.routeHosts[index + 1] }));
      return edges.map(({ start, end }, segmentIndex) => ({
        link, segmentIndex, start, end, layerKey: tunnelGlobeArcLayerKey(start, end),
      }));
    });
    const totalLayersByKey = rawSegments.reduce((acc, segment) => {
      acc.set(segment.layerKey, (acc.get(segment.layerKey) || 0) + 1);
      return acc;
    }, new Map<string, number>());
    const usedLayersByKey = new Map<string, number>();
    const routePaths = rawSegments.map((segment) => {
      const { link, start, end, segmentIndex, layerKey } = segment;
      const layerIndex = usedLayersByKey.get(layerKey) || 0;
      usedLayersByKey.set(layerKey, layerIndex + 1);
      const layerCount = totalLayersByKey.get(layerKey) || 1;
      const path: TunnelGlobePath = {
        link,
        segmentIndex,
        layerIndex,
        layerCount,
        startLat: start.lat,
        startLng: start.lng,
        endLat: end.lat,
        endLng: end.lng,
        altitude: TUNNEL_GLOBE_PATH_MIN_ALTITUDE,
        coords: [],
      };
      const distance = globeDistanceDegrees(path);
      const baseAltitude = Math.max(TUNNEL_GLOBE_PATH_MIN_ALTITUDE, Math.min(TUNNEL_GLOBE_PATH_MAX_ALTITUDE, 0.032 + distance / 2300));
      path.altitude = baseAltitude + Math.min(TUNNEL_GLOBE_PATH_LAYER_ALTITUDE_MAX, Math.abs(layerIndex - (layerCount - 1) / 2) * TUNNEL_GLOBE_PATH_LAYER_ALTITUDE_STEP);
      path.coords = createTunnelGlobePathCoords(path);
      return path;
    });

    return {
      links,
      paths: routePaths,
      hostPoints: Array.from(hostPointById.values()),
      skipped,
    };
  }, [globeDataKey]);

  const countryCodes = useMemo(() => [...new Set(globeData.hostPoints
    .map(point => hostCountryCode(point.host)).filter(Boolean))].sort().join(","), [globeData.hostPoints]);
  const latestLinkById = useMemo(() => {
    const tunnelById = new Map<number, any>((tunnels || []).map((tunnel: any) => [Number(tunnel.id), tunnel]));
    const chainById = new Map<number, any>((chainGroups || []).map((group: any) => [Number(group.id), group]));
    const map = new Map<string, TunnelGlobeLink>();
    globeData.links.forEach((link) => {
      if (link.kind === "tunnel") {
        const id = Number(link.item?.id || String(link.id).split(":")[1] || 0);
        const tunnel = tunnelById.get(id);
        if (!tunnel) {
          map.set(link.id, link);
          return;
        }
        const supported = isTunnelSupported(tunnel);
        const enabled = supported && !!tunnel.isEnabled;
        const style = globeAvailabilityStyle(tunnelAvailabilityById.get(Number(tunnel.id)), enabled);
        map.set(link.id, {
          ...link,
          item: tunnel,
          name: String(tunnel.name || translateText("隧道 #{0}", [tunnel.id])),
          routeText: getTunnelRouteText(tunnel, hosts),
          statusText: !supported ? translateText("协议未启用") : style.statusText,
          latencyText: formatGlobeLatency(tunnelDisplayLatencyMs(tunnel), tunnelLatencyIsTimeout(tunnel)),
          color: style.color,
          available: style.available,
        });
        return;
      }
      const id = Number(link.item?.id || String(link.id).split(":")[1] || 0);
      const group = chainById.get(id);
      if (!group) {
        map.set(link.id, link);
        return;
      }
      const enabled = !!group.isEnabled;
      const style = globeAvailabilityStyle(groupAvailabilityById.get(Number(group.id)), enabled);
      map.set(link.id, {
        ...link,
        item: group,
        name: String(group.name || translateText("转发链 #{0}", [group.id])),
        statusText: style.statusText,
        latencyText: formatGlobeLatency(group.latestLatencyMs, group.latestLatencyIsTimeout),
        color: style.color,
        available: style.available,
      });
    });
    return map;
  }, [chainGroups, globeData.links, groupAvailabilityById, isTunnelSupported, tunnelAvailabilityById, tunnels]);
  const actions = useRef({ latestLinkById, onEditLink });
  useEffect(() => { actions.current = { latestLinkById, onEditLink }; }, [latestLinkById, onEditLink]);
  const openLink = (link: TunnelGlobeLink) => {
    const { latestLinkById, onEditLink } = actions.current;
    onEditLink(latestLinkById.get(link.id) ?? link);
  };
  const selectedPaths = editorKey ? globeData.paths.filter(path => path.link.id === editorKey) : [];
  const middlePath = selectedPaths[Math.floor(selectedPaths.length / 2)]?.coords;
  const focusPoint = middlePath?.[Math.floor(middlePath.length / 2)];
  const { focus, ready } = scene;
  const lat = focusPoint?.lat;
  const lng = focusPoint?.lng;
  useEffect(() => {
    if (editorKey && ready && lat !== undefined && lng !== undefined) focus({ lat, lng });
  }, [editorKey, focus, ready, lat, lng]);
  const markers = useMemo(() => globeData.hostPoints.map(point => ({
    key: `host:${point.id}`, lat: point.lat, lng: point.lng, alt: TUNNEL_GLOBE_PATH_SURFACE_ALTITUDE,
    color: "#54a6dc", size: 0.010,
    tooltip: () => globeTooltip({
      title: point.name,
      color: "#54a6dc",
      rows: [{ label: translateText("地区"), value: point.regionText || translateText("未定位") }],
    }),
  })), [globeData.hostPoints]);
  const paths = useMemo(() => globeData.paths.flatMap(({ link, coords }) => {
    const track = {
      key: link.id, coords, color: link.color, width: 2.0, opacity: 0.66,
      onClick: () => openLink(link),
      tooltip: () => renderTunnelGlobeLinkTooltip(actions.current.latestLinkById.get(link.id) ?? link),
    };
    return link.available ? [track, { ...track, width: 2.5, opacity: 0.95, flowMs: 2300, tooltip: undefined }] : [track];
  }), [globeData.paths]);

  return (
    <>
      <GlobeWorkspace scene={scene} editor={editor} title={translateText("全球链路地球")} subtitle={translateText("隧道与转发链")}
        stats={[
          { label: translateText("隧道链路"), value: tunnels.length },
          { label: translateText("转发链"), value: chainGroups.length },
          { label: translateText("已定位"), value: globeData.links.length },
          { label: translateText("待定位"), value: globeData.skipped, tone: globeData.skipped ? "warning" : undefined },
        ]}
        empty={globeData.links.length ? undefined : translateText("暂无可定位链路")}
        legend={<>
          <span className="flex items-center gap-1.5"><span className="h-1.5 w-4 rounded-full bg-[#16a36b]" />{translateText("可用")}</span>
          <span className="flex items-center gap-1.5"><span className="h-1.5 w-4 rounded-full bg-[#d68a0a]" />{translateText("部分可用")} / {translateText("检测中")}</span>
          <span className="flex items-center gap-1.5"><span className="h-1.5 w-4 rounded-full bg-[#e05275]" />{translateText("不可用")}</span>
          <span className="flex items-center gap-1.5"><span className="h-1.5 w-4 rounded-full bg-[#94a3b8]" />{translateText("已停用")}</span>
        </>}
        sidebar={<>
          <h4 className="border-b border-border/50 px-4 py-3 text-sm font-semibold">{translateText("链路列表")}</h4>
          <div className="min-h-0 flex-1 space-y-1 overflow-y-auto overscroll-contain p-2">
            {globeData.links.map(link => {
              const current = latestLinkById.get(link.id) ?? link;
              return <button key={link.id} type="button" className="globe-list-row" data-active={hoveredKey === link.id}
                onPointerEnter={() => setHoveredKey(link.id)} onPointerLeave={() => setHoveredKey(null)}
                onFocus={() => setHoveredKey(link.id)} onBlur={() => setHoveredKey(null)} onClick={() => openLink(link)}>
                <span className="flex min-w-0 items-center gap-2">
                  <span aria-hidden className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: current.color }} />
                  <span className="min-w-0 flex-1 truncate text-xs font-medium">{current.name}</span>
                  <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">{current.latencyText}</span>
                </span>
                <span className="mt-1 flex items-center gap-1.5 pl-4 text-[11px] text-muted-foreground">
                  {translateText(current.kind === "tunnel" ? "隧道链路" : "转发链")} · {current.statusText}
                </span>
                <span className="mt-1 block truncate pl-4 text-[11px] text-muted-foreground" title={current.routeText}>{current.routeText}</span>
              </button>;
            })}
            {globeData.links.length === 0 && <p className="py-6 text-center text-xs text-muted-foreground">{translateText("暂无可定位链路")}</p>}
          </div>
        </>}
      >
        <Suspense fallback={<div className="absolute inset-0 flex items-center justify-center text-sm text-muted-foreground">
          <Loader2 className="mr-2 h-4 w-4 animate-spin" />{translateText("正在加载链路地球")}
        </div>}>
          <ThreeGlobe viewRef={scene.globeRef} size={scene.size} countries={countries} countryCodes={countryCodes}
            primary={scene.primary} dark={scene.dark} markers={markers} paths={paths}
            activeKey={editorKey ?? hoveredKey} animated={scene.motionEnabled} autoRotate={scene.autoRotate}
            onHover={setHoveredKey} onReady={scene.setReady} />
        </Suspense>
      </GlobeWorkspace>
      <Card className="border-border/40 bg-card/60 md:hidden">
        <CardContent className="p-6 text-center text-sm text-muted-foreground">{translateText("3D 地球视图仅支持桌面端。")}</CardContent>
      </Card>
    </>
  );
}
