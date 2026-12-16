import { t as translateText } from "@/i18n";
import { formatBytes, formatAddressWithPort, type RuleTargetGeo, normalizeAddressKey, ruleGlobeRouteHostIds } from "@/lib/ruleDisplay";
import { Card, CardContent } from "@/components/ui/card";
import { Loader2 } from "lucide-react";
import { RuleGlobeSidebar } from "@/components/rules/RuleGlobeSidebar";
import { GlobeWorkspace, globeTooltip, useGlobeCountries, useGlobeScene } from "@/components/GlobeWorkspace";
import { Fragment, lazy, Suspense, useState, useMemo, useEffect, useRef, type ReactNode } from "react";
import { normalizeCountryCode } from "@/lib/countryFeatures";

const ThreeGlobe = lazy(() => import("@/components/ThreeGlobe"));

const RULE_GLOBE_PATH_SURFACE_ALTITUDE = 0.028;
const RULE_GLOBE_PATH_MIN_ALTITUDE = 0.04;
const RULE_GLOBE_PATH_MAX_ALTITUDE = 0.11;
const RULE_GLOBE_PATH_LAYER_ALTITUDE_STEP = 0.006;
const RULE_GLOBE_PATH_LAYER_ALTITUDE_MAX = 0.018;
const RULE_GLOBE_TARGET_OFFSET_DEGREES = 5.8;
const RULE_GLOBE_COLORS = ["#67e8f9", "#4ade80", "#ffce66", "#fb7185", "#2dd4bf", "#ff9654", "#b4f759", "#c4b5fd", "#f472b6", "#5eead4"];

type RuleTrafficSummary = {
  bytesIn: number;
  bytesOut: number;
  connections: number;
  latestLatencyMs?: number | null;
  latestLatencyIsTimeout?: boolean;
  latestLatencyAt?: Date | string | null;
};

type RuleGlobePoint = {
  id: string;
  kind: "host" | "target";
  name: string;
  lat: number;
  lng: number;
  color: string;
  regionText: string;
  addressText: string;
  countryCode: string;
  targetText?: string;
  note?: string;
  rule?: any;
};

type RuleGlobePath = {
  id: string;
  variant: "track" | "flow";
  rule: any;
  color: string;
  routeText: string;
  finalHopText: string;
  targetText: string;
  bytesIn: number;
  bytesOut: number;
  connections: number;
  totalBytes: number;
  stroke: number;
  dashInitialGap: number;
  dashAnimateTime: number;
  coords: Array<{ lat: number; lng: number; alt: number }>;
};

function escapeTooltipHtml(value: unknown) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      case "'":
        return "&#39;";
      default:
        return char;
    }
  });
}

function hashText(value: unknown) {
  const text = String(value ?? "");
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function ruleGlobeColor(rule: any) {
  return RULE_GLOBE_COLORS[hashText(`${rule?.id}:${rule?.name}`) % RULE_GLOBE_COLORS.length];
}

function hostAddressCandidates(host: any | null | undefined) {
  return [host?.entryIp, host?.ipv4, host?.ipv6, host?.ip, host?.tunnelEntryIp]
    .map((value) => String(value || "").trim())
    .filter(Boolean);
}

function hostGeoCoordinate(host: any | null | undefined) {
  if (host?.geoLatitudeMicro == null || host?.geoLongitudeMicro == null) return null;
  const lat = Number(host.geoLatitudeMicro) / 1_000_000;
  const lng = Number(host.geoLongitudeMicro) / 1_000_000;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  return { lat, lng };
}

function microGeoCoordinate(geo: Pick<RuleTargetGeo, "geoLatitudeMicro" | "geoLongitudeMicro"> | null | undefined) {
  if (geo?.geoLatitudeMicro == null || geo?.geoLongitudeMicro == null) return null;
  const lat = Number(geo.geoLatitudeMicro) / 1_000_000;
  const lng = Number(geo.geoLongitudeMicro) / 1_000_000;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  return { lat, lng };
}

function hostRegionText(host: any | null | undefined) {
  return [host?.geoCountryName || host?.geoCountryCode, host?.geoRegion]
    .map((value) => String(value || "").trim())
    .filter(Boolean)
    .join(" / ");
}

function hostCountryCode(host: any | null | undefined) {
  return normalizeCountryCode(host?.geoCountryCode);
}

function targetGeoRegionText(geo: RuleTargetGeo | null | undefined) {
  return [geo?.geoCountryName || geo?.geoCountryCode, geo?.geoRegion]
    .map((value) => String(value || "").trim())
    .filter(Boolean)
    .join(" / ");
}

function targetGeoCountryCode(geo: RuleTargetGeo | null | undefined) {
  return normalizeCountryCode(geo?.geoCountryCode);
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

function globeDistanceDegrees(start: Pick<RuleGlobePoint, "lat" | "lng">, end: Pick<RuleGlobePoint, "lat" | "lng">) {
  const toRad = (value: number) => (value * Math.PI) / 180;
  const lat1 = toRad(start.lat);
  const lat2 = toRad(end.lat);
  const lng1 = toRad(start.lng);
  const lng2 = toRad(end.lng);
  const angle = Math.acos(Math.min(1, Math.max(-1, Math.sin(lat1) * Math.sin(lat2) + Math.cos(lat1) * Math.cos(lat2) * Math.cos(lng2 - lng1))));
  return (angle * 180) / Math.PI;
}

function createRuleGlobeSegmentCoords(
  start: Pick<RuleGlobePoint, "lat" | "lng">,
  end: Pick<RuleGlobePoint, "lat" | "lng">,
  altitude: number,
  layerIndex: number,
  layerCount: number,
) {
  const dLat = end.lat - start.lat;
  const dLng = longitudeDeltaDegrees(start.lng, end.lng);
  const midLat = (start.lat + end.lat) / 2;
  const lngScale = Math.max(0.35, Math.cos((midLat * Math.PI) / 180));
  const projectedLng = dLng * lngScale;
  const distance = Math.sqrt(dLat * dLat + projectedLng * projectedLng);
  const greatCircleDistance = globeDistanceDegrees(start, end);
  const layerOffset = layerIndex - (layerCount - 1) / 2;
  const sideSpacing = layerCount > 1 ? Math.min(8, Math.max(1.8, greatCircleDistance / 24)) : 0;
  const offset = layerOffset * sideSpacing;
  const offsetLat = distance > 0 ? (projectedLng / distance) * offset : 0;
  const offsetLng = distance > 0 ? (-dLat / (distance * lngScale)) * offset : 0;
  const controlLat = Math.max(-85, Math.min(85, midLat + offsetLat));
  const controlLng = start.lng + dLng / 2 + offsetLng;
  const shortHopLift = greatCircleDistance < 18 ? (1 - greatCircleDistance / 18) * 0.026 : 0;
  const controlAlt = Math.min(0.16, altitude + shortHopLift);
  const steps = Math.max(12, Math.min(32, Math.ceil(greatCircleDistance / 3.2)));
  const coords: Array<{ lat: number; lng: number; alt: number }> = [];
  for (let step = 0; step <= steps; step += 1) {
    const t = step / steps;
    const inv = 1 - t;
    const lat = inv * inv * start.lat + 2 * inv * t * controlLat + t * t * end.lat;
    const lng = inv * inv * start.lng + 2 * inv * t * controlLng + t * t * (start.lng + dLng);
    const alt = inv * inv * RULE_GLOBE_PATH_SURFACE_ALTITUDE + 2 * inv * t * controlAlt + t * t * RULE_GLOBE_PATH_SURFACE_ALTITUDE;
    coords.push({ lat: Math.max(-85, Math.min(85, lat)), lng: normalizeLongitude(lng), alt });
  }
  return coords;
}

function createRuleGlobeRouteCoords(routePoints: RuleGlobePoint[], layerIndex: number, layerCount: number, totalBytes: number) {
  const maxDistance = Math.max(0, ...routePoints.slice(0, -1).map((point, index) => globeDistanceDegrees(point, routePoints[index + 1])));
  const trafficLift = totalBytes > 0 ? Math.min(0.018, Math.log10(totalBytes + 1) / 420) : 0;
  const baseAltitude = Math.max(RULE_GLOBE_PATH_MIN_ALTITUDE, Math.min(RULE_GLOBE_PATH_MAX_ALTITUDE, 0.034 + maxDistance / 2100 + trafficLift));
  const altitude = baseAltitude + Math.min(RULE_GLOBE_PATH_LAYER_ALTITUDE_MAX, Math.abs(layerIndex - (layerCount - 1) / 2) * RULE_GLOBE_PATH_LAYER_ALTITUDE_STEP);
  const coords: Array<{ lat: number; lng: number; alt: number }> = [];
  routePoints.slice(0, -1).forEach((point, index) => {
    const segment = createRuleGlobeSegmentCoords(point, routePoints[index + 1], altitude, layerIndex, layerCount);
    if (coords.length > 0) segment.shift();
    coords.push(...segment);
  });
  return coords;
}

function ruleGlobeTargetOffset(anchor: RuleGlobePoint, rule: any, targetText: string) {
  const hash = hashText(`${rule?.id}:${targetText}`);
  const angle = ((hash % 360) * Math.PI) / 180;
  const ring = Math.floor((hash / 360) % 3);
  const distance = RULE_GLOBE_TARGET_OFFSET_DEGREES + ring * 1.6;
  const lat = Math.max(-82, Math.min(82, anchor.lat + Math.sin(angle) * distance));
  const lngScale = Math.max(0.45, Math.cos((anchor.lat * Math.PI) / 180));
  const lng = normalizeLongitude(anchor.lng + (Math.cos(angle) * distance) / lngScale);
  return { lat, lng };
}

function renderRuleGlobePointTooltip(point: RuleGlobePoint) {
  return globeTooltip({
    title: point.name,
    color: point.color,
    rows: [
      { label: translateText("类型"), value: point.kind === "target" ? translateText("目标端口") : translateText("转发节点") },
      { label: translateText("地址"), value: point.addressText || "-" },
      { label: translateText("地区"), value: point.regionText || translateText("未定位") },
      ...(point.targetText ? [{ label: translateText("目标"), value: point.targetText }] : []),
      ...(point.note ? [{ label: translateText("说明"), value: point.note }] : []),
    ],
  });
}

function renderRuleGlobePathTooltip(path: RuleGlobePath) {
  return globeTooltip({
    title: path.rule?.name || translateText("规则 #{0}", [path.rule?.id]),
    color: path.color,
    status: formatBytes(path.totalBytes),
    rows: [
      { label: translateText("入口"), value: `:${path.rule?.sourcePort || "-"}` },
      { label: translateText("目标"), value: path.targetText },
      { label: translateText("路径"), value: path.routeText },
      { label: translateText("末跳"), value: path.finalHopText },
      { label: translateText("入向"), value: formatBytes(path.bytesIn) },
      { label: translateText("出向"), value: formatBytes(path.bytesOut) },
      { label: translateText("连接"), value: String(path.connections || 0) },
    ],
    action: translateText("点击编辑规则"),
  });
}

function buildRuleGlobeData(
  rules: any[],
  hosts: any[],
  tunnels: any[],
  forwardGroups: any[],
  trafficByRule: Map<number, RuleTrafficSummary>,
  targetGeoByAddress: Map<string, RuleTargetGeo>,
  targetGeoLookupReady: boolean,
) {
  const hostById = new Map<number, any>((hosts || []).map((host: any) => [Number(host.id), host]));
  const tunnelById = new Map<number, any>((tunnels || []).map((tunnel: any) => [Number(tunnel.id), tunnel]));
  const forwardGroupById = new Map<number, any>((forwardGroups || []).map((group: any) => [Number(group.id), group]));
  (forwardGroups || []).forEach((group: any) => {
    const entryGroup = group?.entryGroup;
    const entryGroupId = Number(entryGroup?.id || group?.entryGroupId || 0);
    if (entryGroupId > 0 && entryGroup && !forwardGroupById.has(entryGroupId)) {
      forwardGroupById.set(entryGroupId, entryGroup);
    }
  });
  const hostPointById = new Map<number, RuleGlobePoint>();
  const hostByAddress = new Map<string, RuleGlobePoint>();

  const pointForHostId = (hostId: number) => {
    if (hostPointById.has(hostId)) return hostPointById.get(hostId) || null;
    const host = hostById.get(hostId);
    const coord = hostGeoCoordinate(host);
    if (!host || !coord) return null;
    const point: RuleGlobePoint = {
      id: `host:${hostId}`,
      kind: "host",
      name: String(host.name || `主机 #${hostId}`),
      lat: coord.lat,
      lng: coord.lng,
      color: "#e0f2fe",
      regionText: hostRegionText(host),
      addressText: hostAddressCandidates(host).join(" / "),
      countryCode: hostCountryCode(host),
    };
    hostPointById.set(hostId, point);
    hostAddressCandidates(host).forEach((address) => {
      hostByAddress.set(normalizeAddressKey(address), point);
    });
    return point;
  };

  (hosts || []).forEach((host: any) => {
    const point = pointForHostId(Number(host.id));
    if (!point) return;
  });

  const rawRoutes: Array<{
    rule: any;
    color: string;
    routePoints: RuleGlobePoint[];
    targetPoint: RuleGlobePoint;
    targetText: string;
    routeText: string;
    finalHopText: string;
    bytesIn: number;
    bytesOut: number;
    connections: number;
    totalBytes: number;
  }> = [];
  let skipped = 0;

  (rules || []).forEach((rule: any) => {
    const chainGroup = rule.forwardGroupId ? forwardGroupById.get(Number(rule.forwardGroupId)) : null;
    const routeHostIds = ruleGlobeRouteHostIds(rule, tunnelById, forwardGroupById);
    const routePoints = routeHostIds.map((hostId: number) => pointForHostId(hostId)).filter(Boolean) as RuleGlobePoint[];
    if (routePoints.length === 0) {
      skipped += 1;
      return;
    }
    const targetText = formatAddressWithPort(String(rule.targetIp || "-"), Number(rule.targetPort || 0) || "-");
    const color = ruleGlobeColor(rule);
    const targetHostPoint = hostByAddress.get(normalizeAddressKey(rule.targetIp));
    const lastRoutePoint = routePoints[routePoints.length - 1];
    const targetGeo = targetGeoByAddress.get(normalizeAddressKey(rule.targetIp));
    const targetGeoCoord = microGeoCoordinate(targetGeo);
    const shouldOffsetTargetHost = !!targetHostPoint && targetHostPoint.id === lastRoutePoint.id;
    if (!targetHostPoint && !targetGeoCoord && !targetGeoLookupReady) {
      skipped += 1;
      return;
    }
    const targetCoord = shouldOffsetTargetHost
      ? ruleGlobeTargetOffset(lastRoutePoint, rule, targetText)
      : targetHostPoint
      ? { lat: targetHostPoint.lat, lng: targetHostPoint.lng }
      : targetGeoCoord
      ? targetGeoCoord
      : ruleGlobeTargetOffset(lastRoutePoint, rule, targetText);
    const targetRegionText = shouldOffsetTargetHost
      ? lastRoutePoint.regionText
      : targetHostPoint
      ? targetHostPoint.regionText
      : targetGeoCoord
      ? targetGeoRegionText(targetGeo)
      : "";
    const targetCountryCode = shouldOffsetTargetHost
      ? lastRoutePoint.countryCode
      : targetHostPoint
      ? targetHostPoint.countryCode
      : targetGeoCoord
      ? targetGeoCountryCode(targetGeo)
      : "";
    const targetNote = shouldOffsetTargetHost
      ? translateText("目标端口位于出口节点，已偏移显示末跳")
      : targetHostPoint
      ? translateText("目标地址匹配已登记主机")
      : targetGeoCoord
      ? translateText("目标地址已定位{0}", [targetGeo?.resolvedAddress && normalizeAddressKey(targetGeo.resolvedAddress) !== normalizeAddressKey(rule.targetIp) ? translateText("，解析到 {0}", [targetGeo.resolvedAddress]) : ""])
      : translateText("目标地址未定位，临时放置在出口附近");
    const targetPoint: RuleGlobePoint = {
      id: `target:${rule.id}`,
      kind: "target",
      name: translateText("目标 {0}", [targetText]),
      lat: targetCoord.lat,
      lng: targetCoord.lng,
      color,
      regionText: targetRegionText,
      addressText: targetText,
      countryCode: targetCountryCode,
      targetText,
      note: targetNote,
      rule,
    };
    const traffic = trafficByRule.get(Number(rule.id));
    const bytesIn = Number(traffic?.bytesIn || 0);
    const bytesOut = Number(traffic?.bytesOut || 0);
    const routeWithTarget = [...routePoints, targetPoint];
    const exitPoint = routePoints[routePoints.length - 1];
    const finalHopText = `${exitPoint.name} -> ${targetText}`;
    rawRoutes.push({
      rule,
      color,
      routePoints: routeWithTarget,
      targetPoint,
      targetText,
      routeText: routeWithTarget.map((point) => point.kind === "target" ? targetText : point.name).join(" -> "),
      finalHopText,
      bytesIn,
      bytesOut,
      connections: Number(traffic?.connections || 0),
      totalBytes: bytesIn + bytesOut,
    });
  });

  const layerCounts = new Map<string, number>();
  rawRoutes.forEach((route) => {
    const start = route.routePoints[0];
    const end = route.routePoints[route.routePoints.length - 1];
    const key = `${start.lat.toFixed(2)}:${start.lng.toFixed(2)}|${end.lat.toFixed(2)}:${end.lng.toFixed(2)}`;
    layerCounts.set(key, (layerCounts.get(key) || 0) + 1);
  });
  const usedLayers = new Map<string, number>();
  const paths: RuleGlobePath[] = [];
  rawRoutes.forEach((route) => {
    const start = route.routePoints[0];
    const end = route.routePoints[route.routePoints.length - 1];
    const layerKey = `${start.lat.toFixed(2)}:${start.lng.toFixed(2)}|${end.lat.toFixed(2)}:${end.lng.toFixed(2)}`;
    const layerIndex = usedLayers.get(layerKey) || 0;
    usedLayers.set(layerKey, layerIndex + 1);
    const layerCount = layerCounts.get(layerKey) || 1;
    const coords = createRuleGlobeRouteCoords(route.routePoints, layerIndex, layerCount, route.totalBytes);
    const trafficScale = route.totalBytes > 0 ? Math.log10(route.totalBytes + 1) : 0;
    const stroke = 1.25 + Math.min(2.3, trafficScale / 2.4);
    const dashAnimateTime = Math.max(900, 3200 - Math.min(1900, trafficScale * 190));
    const base: Omit<RuleGlobePath, "id" | "variant" | "dashAnimateTime"> = {
      rule: route.rule,
      color: route.color,
      routeText: route.routeText,
      finalHopText: route.finalHopText,
      targetText: route.targetText,
      bytesIn: route.bytesIn,
      bytesOut: route.bytesOut,
      connections: route.connections,
      totalBytes: route.totalBytes,
      stroke,
      dashInitialGap: (hashText(route.rule.id) % 100) / 100,
      coords,
    };
    paths.push({
      ...base,
      id: `track:${route.rule.id}`,
      variant: "track",
      dashAnimateTime: 0,
    });
    if (route.totalBytes > 0) {
      paths.push({
        ...base,
        id: `flow:${route.rule.id}`,
        variant: "flow",
        dashAnimateTime,
      });
    }
  });

  const sortedRoutes = rawRoutes
    .slice()
    .sort((a, b) => b.totalBytes - a.totalBytes || Number(a.rule.id || 0) - Number(b.rule.id || 0));

  return {
    paths,
    points: [
      ...Array.from(hostPointById.values()),
      ...rawRoutes.map((route) => route.targetPoint),
    ],
    summaries: sortedRoutes,
    skipped,
  };
}

export function RuleTrafficGlobe({
  rules,
  hosts,
  tunnels,
  forwardGroups,
  trafficByRule,
  trafficRangeLabel = "24h",
  targetGeoByAddress,
  targetGeoLookupReady,
  onEditRule,
  editor,
  editorRuleId,
}: {
  rules: any[];
  hosts: any[];
  tunnels: any[];
  forwardGroups: any[];
  trafficByRule: Map<number, RuleTrafficSummary>;
  trafficRangeLabel?: string;
  targetGeoByAddress: Map<string, RuleTargetGeo>;
  targetGeoLookupReady: boolean;
  onEditRule: (rule: any) => void;
  editor?: (summary: ReactNode) => ReactNode;
  editorRuleId?: number | null;
}) {
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const scene = useGlobeScene(hoveredKey !== null, !!editor);
  const editRule = useRef(onEditRule);
  useEffect(() => { editRule.current = onEditRule; }, [onEditRule]);
  const countries = useGlobeCountries();
  const globeData = useMemo(
    () => buildRuleGlobeData(rules, hosts, tunnels, forwardGroups, trafficByRule, targetGeoByAddress, targetGeoLookupReady),
    [forwardGroups, hosts, rules, targetGeoByAddress, targetGeoLookupReady, trafficByRule, tunnels],
  );
  const countryCodes = useMemo(() => [...new Set(globeData.points.map(point => normalizeCountryCode(point.countryCode)).filter(Boolean))].sort().join(","), [globeData.points]);
  const markers = useMemo(() => globeData.points.map(point => ({
    key: point.rule ? `rule:${point.rule.id}` : point.id,
    lat: point.lat, lng: point.lng, color: point.color,
    alt: point.kind === "target" ? 0.046 : 0.034,
    size: point.kind === "target" ? 0.011 : 0.008,
    tooltip: () => renderRuleGlobePointTooltip(point),
    onClick: point.rule ? () => editRule.current(point.rule) : undefined,
  })), [globeData.points]);
  const paths = useMemo(() => globeData.paths.map(path => ({
    key: `rule:${path.rule.id}`, coords: path.coords, color: path.color,
    opacity: path.variant === "track" ? (path.totalBytes > 0 ? 0.36 : 0.58) : 0.88,
    width: path.variant === "track" ? Math.max(1.1, path.stroke - 0.45) : path.stroke,
    flowMs: path.dashAnimateTime, phase: path.dashInitialGap,
    tooltip: path.variant === "track" ? () => renderRuleGlobePathTooltip(path) : undefined,
    onClick: () => editRule.current(path.rule),
  })), [globeData.paths]);
  const selectedRoute = editor ? globeData.summaries.find(item => Number(item.rule.id) === Number(editorRuleId)) : undefined;
  const activeKey = editorRuleId && editor ? `rule:${editorRuleId}` : hoveredKey?.startsWith("rule:") ? hoveredKey : null;
  const totalTraffic = globeData.summaries.reduce((sum, item) => sum + item.totalBytes, 0);
  const focusPath = globeData.paths.find(path => path.variant === "track" && Number(path.rule.id) === editorRuleId)?.coords;
  const focusPoint = focusPath?.[Math.floor(focusPath.length / 2)] ?? selectedRoute?.routePoints[0];
  const lat = focusPoint?.lat;
  const lng = focusPoint?.lng;
  const { focus, ready } = scene;
  useEffect(() => {
    if (editorRuleId && ready && lat !== undefined && lng !== undefined) focus({ lat, lng });
  }, [editorRuleId, focus, ready, lat, lng]);
  const openRoute = (ruleId: number | string) => {
    const route = globeData.summaries.find(item => item.rule.id === ruleId);
    if (route) onEditRule(route.rule);
  };

  return (
    <>
      <GlobeWorkspace scene={scene} title={translateText("流量转发图")} subtitle={translateText("全球链路 · 流量与节点分布")}
        stats={[{ label: translateText("已定位"), value: `${globeData.summaries.length} / ${rules.length}` }, { label: trafficRangeLabel, value: formatBytes(totalTraffic) }, { label: translateText("待定位"), value: globeData.skipped, tone: globeData.skipped ? "warning" : undefined }]}
        empty={globeData.summaries.length === 0 ? translateText("暂无可定位转发路径") : undefined}
        legend={<><span className="flex items-center gap-1.5"><span className="h-1.5 w-4 rounded-full bg-cyan-300" />{translateText("流量路径")}</span><span className="flex items-center gap-1.5"><span className="h-2 w-2 rounded-full bg-sky-400" />{translateText("转发节点")}</span></>}
        sidebar={<RuleGlobeSidebar routes={globeData.summaries} highlightedKey={activeKey} trafficRangeLabel={trafficRangeLabel}
          formatBytes={formatBytes} onPreview={setHoveredKey} onSelect={openRoute} />}
        editor={editor?.(selectedRoute && <div className="mt-2 space-y-1.5 text-xs text-muted-foreground">
          <div className="flex flex-wrap gap-x-3 gap-y-1 tabular-nums">
            <span>{trafficRangeLabel}</span>
            <span>{translateText("入向")} {formatBytes(selectedRoute.bytesIn)}</span>
            <span>{translateText("出向")} {formatBytes(selectedRoute.bytesOut)}</span>
          </div>
          <div className="flex max-h-14 flex-wrap items-center gap-1 overflow-y-auto">
            {selectedRoute.routePoints.map((point, index) => <Fragment key={`${point.id}:${index}`}>
              {index > 0 && <span aria-hidden>→</span>}
              <button type="button" className="min-w-0 max-w-full break-all rounded bg-muted/50 px-1.5 py-0.5 text-left text-foreground hover:bg-accent" onClick={() => scene.focus(point)}>
                {point.kind === "target" ? selectedRoute.targetText : point.name}
              </button>
            </Fragment>)}
          </div>
        </div>)}
      >
          <Suspense
            fallback={
              <div className="absolute inset-0 flex items-center justify-center text-sm text-muted-foreground">
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />{translateText("正在加载流量转发图")}</div>
            }
          >
            <ThreeGlobe
              viewRef={scene.globeRef}
              size={scene.size}
              countries={countries}
              countryCodes={countryCodes}
              primary={scene.primary}
              dark={scene.dark}
              markers={markers}
              paths={paths}
              activeKey={activeKey}
              animated={scene.motionEnabled}
              autoRotate={scene.autoRotate}
              onHover={setHoveredKey}
              onReady={scene.setReady}
            />
          </Suspense>

      </GlobeWorkspace>
      <Card className="border-border/40 bg-card/60 md:hidden">
        <CardContent className="p-6 text-center text-sm text-muted-foreground">{translateText("3D 流量转发图仅在 PC 端显示。")}</CardContent>
      </Card>
    </>
  );
}
