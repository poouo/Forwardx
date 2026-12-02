import { t as translateText } from "@/i18n";
import { LinkSpeedTestButton } from "@/components/LinkSpeedTest";
import { useMotionEnabled } from "@/components/MotionPolicy";
import { manualProbeDeadline } from "@/lib/manualProbe";
import DashboardLayout from "@/components/DashboardLayout";
import { useAuth } from "@/_core/hooks/useAuth";
import AnimatedStatValue from "@/components/AnimatedStatValue";
import { ResourceTrafficSummary } from "@/components/ResourceTrafficSummary";
import { TunnelCardLatency, TunnelCardRoute } from "@/components/TunnelCardSummary";
import { LatencyRating } from "@/components/LatencyRating";
import { LatencyPeakCutToggle } from "@/components/LatencyPeakCutToggle";
import { LatencyChartDialogHeader } from "@/components/LatencyChartDialogHeader";
import { LatencyStabilityStats } from "@/components/LatencyStabilityStats";
import { LatencyHistoryDayStrip, LatencyHistoryTodayButton, useLatencyHistoryDays } from "@/components/LatencyHistoryDays";
import {
  DEFAULT_LATENCY_TIME_RANGE_HOURS,
  latencyTimeRangeLabel,
  LatencyTimeRangeSelect,
  type LatencyTimeRangeHours,
} from "@/components/LatencyTimeRangeSelect";
import type { LinkCreateType } from "@/components/LinkCreateTypeSelector";
import { getLinkTestDetailEndpointIds, LinkTestProbeView, getLinkTestTotalLatency, hasPendingLinkTestDetails, parseLinkTestMessage, type LinkTestPlannedSegment } from "@/components/LinkTestLatencySummary";
import { PersistentPagination, usePersistentPageRequest, useServerPagination } from "@/components/PersistentPagination";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { segmentedControlClassName, segmentedIconClassName, segmentedOptionClassName } from "@/components/ui/segmented";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { OptimisticSwitch, Switch } from "@/components/ui/switch";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import { LinkSectionTabs, LINK_SECTIONS as TUNNEL_SECTIONS, type LinkSection as TunnelSection } from "@/components/LinkSectionTabs";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Skeleton } from "@/components/ui/skeleton";
import DataSectionLoading from "@/components/DataSectionLoading";
import { SortableDragHandle, SortableItem, SortableReorderContext, useOptimisticSortableOrder, useSortableReorder } from "@/components/SortableDragHandle";
import { countryFeatureHasCode, normalizeCountryCode, type CountryFeatureLike } from "@/lib/countryFeatures";
import { applyLatencyPeakCut, clipLatencyForChart, getLatencyStabilityStats, getLatencyYAxisMax, getLatencyYAxisTicks, isLatencySeriesCacheFresh, normalizeLatencyProbeCounts } from "@/lib/latencyChart";
import { useUrlTab } from "@/hooks/useUrlTab";
import { addHostNodeMeta, addTunnelHostNodeMeta, hostAddressCandidates, hostDisplayName } from "@/lib/linkTestNodeMeta";
import { buildLinkAvailabilityIndex, type LinkAvailabilityResult } from "@/lib/linkAvailability";
import { MAX_NGINX_PEM_FILES, MAX_NGINX_PEM_UPLOAD_BYTES, parseNginxPemFiles } from "@/lib/nginxPemFiles";
import { pollingInterval } from "@/lib/polling";
import { adaptivePollingInterval } from "@/lib/queryPolicy";
import { hasQuerySnapshotAfter } from "@/lib/manualTestCache";
import { getTunnelCardRouteSummary, getTunnelExitNames, getTunnelHopIds, getTunnelRouteText, tunnelHopHostName, tunnelTestIndicatesTimeout } from "@/lib/tunnelDisplay";
import { trpc } from "@/lib/trpc";
import { MAX_FORWARD_GROUP_MEMBERS } from "@shared/forwardGroup";
import { isReverseTunnel, supportsReverseTunnel } from "@shared/tunnelDirection";
import { cn } from "@/lib/utils";
import {
  Activity,
  ChevronRight,
  Filter,
  Globe,
  LayoutGrid,
  List,
  Loader2,
  Network,
  Server,
  Pencil,
  Plus,
  Route,
  Search,
  ShieldCheck,
  Stethoscope,
  Trash2,
  Upload,
  XCircle,
} from "lucide-react";
import type { GlobeMethods } from "react-globe.gl";
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from "react";
import { toast } from "@/lib/localizedToast";
import {
  FORWARD_PROTOCOL_LABELS,
  FORWARD_TYPE_LABELS,
  FORWARD_TYPES,
  TUNNEL_PROTOCOLS,
  normalizeForwardXVersion,
  normalizeForwardProtocolSettings,
  normalizeWireGuardVariant,
  type ForwardProtocolKey,
  type ForwardType,
  type TunnelProtocol,
  type WireGuardVariant,
} from "@shared/forwardTypes";
import {
  trafficMultiplierFromInput,
  trafficMultiplierToInputValue,
} from "@shared/trafficMultiplier";
import {
  normalizeTunnelRelayMode,
  isTunnelRelayFailover,
  tunnelRelayFailoverSupported,
  type TunnelRelayMode,
} from "@shared/tunnelRelay";
import {
  EXIT_GROUP_STRATEGY_LABELS,
  normalizeExitGroupStrategy,
} from "@shared/exitStrategy";
import { ContentTransition } from "@/components/ui/content-transition";
import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip as RTooltip,
  XAxis,
  YAxis,
} from "recharts";
import MultiHopEditor from "@/components/MultiHopEditor";
import { ForwardGroupsContent } from "@/pages/ForwardGroups";

const loadReactGlobe = () => import("react-globe.gl");
const ReactGlobe = lazy(loadReactGlobe) as typeof import("react-globe.gl").default;

function TunnelSectionTransition({
  transitionKey,
  children,
}: {
  transitionKey: string;
  children: ReactNode;
}) {
  return <ContentTransition transitionKey={transitionKey}>{children}</ContentTransition>;
}

type TunnelForm = {
  name: string;
  entryGroupId: number | null;
  entryHostId: number | null;
  exitHostId: number | null;
  hopHostIds: number[];
  hopConnectHosts: Array<string | null>;
  mode: TunnelProtocol;
  relayMode: TunnelRelayMode;
  forwardxVersion: "v1" | "v2" | "v3";
  wireguardVariant: WireGuardVariant;
  connectionDirection: "forward" | "reverse";
  reverseConnectHost: string;
  reverseListenPort: number;
  v3Transport: "http" | "ws" | "tls";
  v3Host: string;
  v3Path: string;
  v3UserAgent: string;
  v3ServerName: string;
  v3Multiplex: boolean;
  certDomain: string;
  certPem: string;
  certKeyPem: string;
  listenPort: number;
  mimicPort: number;
  rateLimitMbps: number;
  trafficMultiplier: number;
  networkType: "public" | "private";
  connectHost: string;
  proxyProtocolReceive: boolean;
  proxyProtocolSend: boolean;
  proxyProtocolExitReceive: boolean;
  proxyProtocolExitSend: boolean;
  proxyProtocolVersion: 1 | 2;
  tcpFastOpen: boolean;
  udpOverTcp: boolean;
  loadBalanceEnabled: boolean;
  loadBalanceStrategy: "none" | "round_robin" | "random" | "least_conn" | "ip_hash" | "fallback" | "latency";
  loadBalanceExits: Array<{ hostId: number | null; connectHost: string }>;
  exitGroupId: number | null;
  blockHttp: boolean;
  blockSocks: boolean;
  blockTls: boolean;
};

type ChainCreateForm = {
  name: string;
  entryGroupId: number | null;
  hopHostIds: number[];
  hopConnectHosts: Array<string | null>;
  forwardType: ForwardType;
  proxyProtocolReceive: boolean;
  proxyProtocolSend: boolean;
  proxyProtocolVersion: 1 | 2;
  tcpFastOpen: boolean;
  zeroCopy: boolean;
  trafficMultiplier: number;
  isEnabled: boolean;
};

type TunnelLatencyPoint = {
  label: string;
  fullLabel: string;
  [key: string]: string | number | boolean | null | undefined;
};

function normalizePemText(value: unknown) {
  return String(value || "").replace(/\r\n/g, "\n").trim();
}

type TunnelLatencySeriesDatum = {
  minLatencyMs?: number | null;
  maxLatencyMs?: number | null;
  recordedAt: string | Date;
  latencyMs?: number | null;
  isTimeout?: boolean | null;
  seriesKey?: string | null;
  seriesLabel?: string | null;
  probeCount?: number | null;
  probeSuccesses?: number | null;
};

type TunnelLatencySeriesMeta = {
  key: string;
  dataKey: string;
  rawKey: string;
  timeoutKey: string;
  label: string;
  color: string;
};

type TunnelGlobeHostPoint = {
  pointKind?: "host";
  host: any;
  id: number;
  name: string;
  lat: number;
  lng: number;
  regionText: string;
};

type TunnelGlobeLink = {
  id: string;
  kind: "tunnel" | "chain";
  item: any;
  name: string;
  routeText: string;
  routeHosts: TunnelGlobeHostPoint[];
  statusText: string;
  latencyText: string;
  color: string;
  trackColor: string;
  glowColor: string;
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

type TunnelGlobeCountryFeature = CountryFeatureLike & {
  type: "Feature";
  geometry: {
    type: string;
    coordinates: unknown;
  };
};

const tunnelLatencyColors = [
  "var(--color-chart-2)",
  "var(--color-chart-1)",
  "var(--color-chart-3)",
  "var(--color-chart-4)",
  "var(--color-chart-5)",
  "var(--color-primary)",
  "#f97316",
];

function normalizeTunnelLatencySeriesKey(value: unknown) {
  const key = String(value || "").trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return key || "total";
}

function tunnelLatencySeriesDisplayName(key: string, label?: string | null) {
  const cleanLabel = String(label || "").trim();
  if (cleanLabel) return cleanLabel;
  if (key === "total") return translateText("总延迟");
  if (key === "primary") return translateText("主出口");
  return key.replace(/^exit-/, `${translateText("出口")} `);
}
const tunnelLatencyAnimatedKeys = new Set<number>();
const TUNNEL_GLOBE_EARTH_IMAGE_URL = "/globe/earth-dark.jpg";
const TUNNEL_GLOBE_COUNTRIES_URL = "/globe/ne_110m_admin_0_countries.geojson";
const TUNNEL_GLOBE_PATH_SURFACE_ALTITUDE = 0.026;
const TUNNEL_GLOBE_PATH_MIN_ALTITUDE = 0.038;
const TUNNEL_GLOBE_PATH_MAX_ALTITUDE = 0.082;
const TUNNEL_GLOBE_PATH_LAYER_ALTITUDE_STEP = 0.005;
const TUNNEL_GLOBE_PATH_LAYER_ALTITUDE_MAX = 0.014;
let reactGlobePrefetchStarted = false;

const defaultForm: TunnelForm = {
  name: "",
  entryGroupId: null,
  entryHostId: null,
  exitHostId: null,
  hopHostIds: [],
  hopConnectHosts: [],
  mode: "forwardx",
  relayMode: "chain",
  forwardxVersion: "v1",
  wireguardVariant: "standard",
  connectionDirection: "forward",
  reverseConnectHost: "",
  reverseListenPort: 0,
  v3Transport: "ws",
  v3Host: "",
  v3Path: "",
  v3UserAgent: "",
  v3ServerName: "",
  v3Multiplex: true,
  certDomain: "",
  certPem: "",
  certKeyPem: "",
  listenPort: 0,
  mimicPort: 0,
  rateLimitMbps: 0,
  trafficMultiplier: 1,
  networkType: "public",
  connectHost: "",
  proxyProtocolReceive: false,
  proxyProtocolSend: false,
  proxyProtocolExitReceive: false,
  proxyProtocolExitSend: false,
  proxyProtocolVersion: 1,
  tcpFastOpen: false,
  udpOverTcp: false,
  loadBalanceEnabled: false,
  loadBalanceStrategy: "round_robin",
  loadBalanceExits: [],
  exitGroupId: null,
  blockHttp: false,
  blockSocks: false,
  blockTls: false,
};

const defaultChainCreateForm: ChainCreateForm = {
  name: "",
  entryGroupId: null,
  hopHostIds: [],
  hopConnectHosts: [],
  forwardType: "iptables",
  proxyProtocolReceive: false,
  proxyProtocolSend: false,
  proxyProtocolVersion: 1,
  tcpFastOpen: false,
  zeroCopy: false,
  trafficMultiplier: 1,
  isEnabled: true,
};

function isValidPort(port: number, allowZero = false) {
  return Number.isInteger(port) && port >= (allowZero ? 0 : 1) && port <= 65535;
}

function isValidConnectHost(value: string) {
  // 接受 IP 地址或域名。简单验证：非空，不含危险字符。
  const v = value.trim();
  if (!v) return false;
  // Quick sanity: reject strings with obviously invalid characters
  if (/[\s'"<>]/.test(v)) return false;
  if (v.length > 253) return false;
  return true;
}

function sameNumberArray(a: number[], b: number[]) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameNullableStringArray(a: Array<string | null>, b: Array<string | null>) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if ((a[i] || null) !== (b[i] || null)) return false;
  }
  return true;
}

function addressKey(value: unknown) {
  const text = String(value || "").trim();
  const unwrapped = text.startsWith("[") && text.endsWith("]") ? text.slice(1, -1).trim() : text;
  return unwrapped.toLowerCase();
}

function sameAddress(a: unknown, b: unknown) {
  const left = addressKey(a);
  const right = addressKey(b);
  return !!left && !!right && left === right;
}

function normalizeHopConnectHosts(
  raw: Array<string | null>,
  hostCount: number,
): Array<string | null> {
  const next = [...raw].slice(0, Math.max(0, hostCount));
  while (next.length < hostCount) next.push(null);
  if (hostCount > 0) next[0] = null;
  return next;
}

function hostPublicAddress(host: any) {
  return String(host?.entryIp || host?.ipv4 || host?.ipv6 || host?.ip || "").trim();
}

function hostPrivateAddress(host: any) {
  return String(host?.tunnelEntryIp || "").trim();
}

function hostIpv6Address(host: any) {
  return String(host?.ipv6 || "").trim();
}

function normalizeConnectHostForHost(value: unknown, host: any, fallback: string | null = null) {
  const text = String(value || "").trim();
  if (!text) return fallback;
  const privateAddr = hostPrivateAddress(host);
  const ipv6Addr = hostIpv6Address(host);
  if (privateAddr && sameAddress(text, privateAddr)) return privateAddr;
  if (ipv6Addr && sameAddress(text, ipv6Addr)) return ipv6Addr;
  return fallback;
}

function normalizeHopConnectHostsForHosts(
  raw: Array<string | null>,
  hopHostIds: number[],
  hosts: any[] | undefined,
  externalEntry = false,
): Array<string | null> {
  const base = normalizeHopConnectHosts(raw, hopHostIds.length);
  if (externalEntry && hopHostIds.length > 0) base[0] = raw[0] || null;
  const hostById = new Map((hosts || []).map((host: any) => [Number(host.id), host]));
  return base.map((value, idx) => {
    if (idx === 0 && !externalEntry) return null;
    const host = hostById.get(Number(hopHostIds[idx] || 0));
    // null is meaningful here: it keeps the address selector disabled and
    // lets the runtime resolve the host's current public/entry address.
    return normalizeConnectHostForHost(value, host, null);
  });
}

function normalizeChainConnectHostsForHosts(
  raw: Array<string | null>,
  hopHostIds: number[],
  hosts: any[] | undefined,
  externalEntry = false,
): Array<string | null> {
  const base = normalizeHopConnectHosts(raw, hopHostIds.length);
  if (externalEntry && hopHostIds.length > 0) base[0] = raw[0] || null;
  const hostById = new Map((hosts || []).map((host: any) => [Number(host.id), host]));
  return base.map((value, idx) => {
    if (idx === 0 && !externalEntry) return null;
    const host = hostById.get(Number(hopHostIds[idx] || 0));
    return normalizeConnectHostForHost(value, host, null);
  });
}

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

function formatGlobeLatency(value: unknown, timeout?: unknown) {
  if (timeout) return translateText("超时");
  const latency = Number(value);
  return Number.isFinite(latency) && latency >= 0 ? `${Math.round(latency)}ms` : translateText("未测试");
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

function tunnelSeriesLatencyEntries(tunnel: any) {
  if (!Array.isArray(tunnel?.latestLatencySeries)) return [];
  return tunnel.latestLatencySeries
    .map((item: any) => ({
      key: normalizeTunnelLatencySeriesKey(item?.seriesKey),
      label: tunnelLatencySeriesDisplayName(normalizeTunnelLatencySeriesKey(item?.seriesKey), item?.seriesLabel),
      latencyMs: typeof item?.latencyMs === "number" && Number.isFinite(item.latencyMs) ? Number(item.latencyMs) : null,
      isTimeout: !!item?.isTimeout,
    }))
    .filter((item: any) => item.key !== "total");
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

function tunnelDisplayLatencyList(tunnel: any) {
  const entries = tunnelSeriesLatencyEntries(tunnel);
  if (entries.length === 0) {
    const value = tunnelDisplayLatencyMs(tunnel);
    return typeof value === "number" && Number.isFinite(value)
      ? [{ label: translateText("总延迟"), latencyMs: value, isTimeout: false, key: "total" }]
      : tunnelLatencyIsTimeout(tunnel)
        ? [{ label: translateText("总延迟"), latencyMs: null, isTimeout: true, key: "total" }]
        : [];
  }
  const total = tunnel?.latestLatencyMs;
  const totalEntry = typeof total === "number" && Number.isFinite(total)
    ? [{ label: translateText("总延迟"), latencyMs: Number(total), isTimeout: !!tunnel?.latestLatencyIsTimeout, key: "total" }]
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
  const midLng = normalizeLongitude(path.startLng + dLng / 2);
  const lngScale = Math.max(0.35, Math.cos((midLat * Math.PI) / 180));
  const projectedLng = dLng * lngScale;
  const distance = Math.sqrt(dLat * dLat + projectedLng * projectedLng);
  const layerOffset = path.layerIndex - (path.layerCount - 1) / 2;
  const sideSpacing = path.layerCount > 1 ? Math.min(7.5, Math.max(1.8, globeDistanceDegrees(path) / 24)) : 0;
  const offset = layerOffset * sideSpacing;
  const offsetLat = distance > 0 ? (projectedLng / distance) * offset : 0;
  const offsetLng = distance > 0 ? (-dLat / (distance * lngScale)) * offset : 0;

  return [
    { lat: path.startLat, lng: path.startLng, alt: TUNNEL_GLOBE_PATH_SURFACE_ALTITUDE },
    { lat: Math.max(-85, Math.min(85, midLat + offsetLat)), lng: normalizeLongitude(midLng + offsetLng), alt: path.altitude },
    { lat: path.endLat, lng: path.endLng, alt: TUNNEL_GLOBE_PATH_SURFACE_ALTITUDE },
  ];
}

function renderTunnelGlobeLinkTooltip(link: TunnelGlobeLink) {
  const routeNodes = link.routeHosts.map((host, index) => `${index + 1}. ${host.name}`).join(" -> ");
  const rows = [
    { label: translateText("类型"), value: link.kind === "tunnel" ? translateText("隧道链路") : translateText("转发链") },
    { label: translateText("状态"), value: link.statusText },
    { label: translateText("延迟"), value: link.latencyText },
    { label: translateText("链路"), value: link.routeText },
    { label: translateText("节点"), value: routeNodes },
  ];
  return `
    <div style="min-width:280px;max-width:360px;border:1px solid rgba(255,255,255,.14);border-radius:8px;background:rgba(8,13,24,.94);box-shadow:0 18px 44px rgba(0,0,0,.42);backdrop-filter:blur(10px);color:#f8fafc;padding:12px;font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:10px;">
        <div style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:14px;font-weight:700;">${escapeTooltipHtml(link.name)}</div>
        <div style="display:flex;align-items:center;gap:6px;color:#cbd5e1;font-size:12px;">
          <span style="width:8px;height:8px;border-radius:999px;background:${link.color};box-shadow:0 0 14px ${link.glowColor};"></span>
          ${escapeTooltipHtml(link.kind === "tunnel" ? translateText("隧道") : translateText("转发链"))}
        </div>
      </div>
      ${rows.map((row) => `
        <div style="display:grid;grid-template-columns:42px minmax(0,1fr);gap:8px;align-items:start;margin-top:6px;font-size:12px;line-height:1.45;">
          <span style="color:#94a3b8;">${escapeTooltipHtml(row.label)}</span>
          <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;color:#e2e8f0;">${escapeTooltipHtml(row.value)}</span>
        </div>
      `).join("")}
      <div style="margin-top:10px;color:#93c5fd;font-size:12px;">${escapeTooltipHtml(translateText("点击编辑"))}</div>
    </div>
  `;
}

function renderTunnelGlobeHostTooltip(point: TunnelGlobeHostPoint) {
  return `
    <div style="min-width:220px;border:1px solid rgba(255,255,255,.14);border-radius:8px;background:rgba(8,13,24,.94);box-shadow:0 18px 44px rgba(0,0,0,.42);color:#f8fafc;padding:10px;font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
      <div style="font-size:13px;font-weight:700;">${escapeTooltipHtml(point.name)}</div>
      <div style="margin-top:6px;color:#cbd5e1;font-size:12px;">${escapeTooltipHtml(point.regionText || translateText("地区获取中"))}</div>
    </div>
  `;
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
      [...(group?.members || [])]
        .sort((a: any, b: any) => Number(a?.priority || 0) - Number(b?.priority || 0))
        .map((member: any) => `${Number(member?.hostId || 0)}:${Number(member?.priority || 0)}`)
        .join(">"),
    ].join(":"))
    .sort();
  return [hostParts.join("|"), tunnelParts.join("|"), chainParts.join("|")].join("\n");
}

const tunnelModeLabels: Record<TunnelForm["mode"], string> = {
  forwardx: "ForwardX",
  tls: "TLS",
  wss: "WSS",
  tcp: "TCP",
  mtls: "MTLS",
  mwss: "MWSS",
  mtcp: "MTCP",
  nginx_stream: "Stream",
};

const gostTunnelModes: TunnelForm["mode"][] = ["tls", "wss", "tcp", "mtls", "mwss", "mtcp"];
const nginxTunnelModes: TunnelForm["mode"][] = ["nginx_stream"];
const unsupportedProtocolTitle = translateText("该隧道协议已被管理员停用");

function isNginxTunnelModeValue(mode: unknown) {
  return String(mode || "").toLowerCase() === "nginx_stream";
}

function isTunnelProxyProtocolSupported(mode: unknown) {
  const normalized = normalizeTunnelModeForForm(mode);
  return normalized === "forwardx" || gostTunnelModes.includes(normalized);
}

function isTunnelTransportTuningSupported(mode: unknown) {
  return normalizeTunnelModeForForm(mode) === "forwardx";
}

function normalizeTunnelModeForForm(mode: unknown): TunnelForm["mode"] {
  const normalized = String(mode || "").toLowerCase();
  return (TUNNEL_PROTOCOLS as readonly string[]).includes(normalized)
    ? normalized as TunnelForm["mode"]
    : "forwardx";
}

function normalizeForwardXV3TransportForForm(value: unknown): TunnelForm["v3Transport"] {
  const normalized = String(value || "").trim().toLowerCase();
  return normalized === "http" || normalized === "tls" ? normalized : "ws";
}

// A missing multiplex flag means the runtime default (enabled).
function forwardXV3MultiplexForForm(value: unknown) {
  if (value === undefined || value === null || value === "") return true;
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  return true;
}

function getTunnelModeDisplay(mode: unknown, showNginxLabel = true, forwardxVersion: unknown = "v1") {
  const normalized = String(mode || "").toLowerCase() as TunnelForm["mode"];
  const label = tunnelModeLabels[normalized] || String(mode || "").toUpperCase();
  if (isNginxTunnelModeValue(normalized)) return showNginxLabel ? "Nginx" : "Stream";
  if (normalized === "forwardx") {
    const version = normalizeForwardXVersion(forwardxVersion);
    if (version === "v3") return "ForwardX V3";
    return version === "v2" ? "ForwardX V2" : "ForwardX V1";
  }
  return gostTunnelModes.includes(normalized) ? `GOST ${label}` : label;
}

type TunnelViewMode = "card" | "table" | "globe";
type TunnelGroupMode = "port" | "failover" | "entry" | "exit";

const TUNNEL_SECTION_STORAGE_KEY = "forwardx.tunnels.section";
const TUNNEL_VIEW_MODE_STORAGE_KEY = "forwardx.tunnels.viewMode";
const CHAIN_VIEW_MODE_STORAGE_KEY = "forwardx.forwardGroups.viewMode";
const MAX_TUNNEL_HOPS = 10;
const MAX_EXTRA_TUNNEL_EXITS = 4;

function getStoredTunnelViewMode(): TunnelViewMode {
  if (typeof window === "undefined") return "card";
  try {
    const value = window.localStorage.getItem(TUNNEL_VIEW_MODE_STORAGE_KEY);
    return value === "table" || value === "globe" ? value : "card";
  } catch {
    return "card";
  }
}

function storeTunnelViewMode(viewMode: TunnelViewMode) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(TUNNEL_VIEW_MODE_STORAGE_KEY, viewMode);
  } catch {
    // Ignore storage failures so the page still works in restricted browsers.
  }
}

function getStoredChainViewMode(): TunnelViewMode {
  if (typeof window === "undefined") return "card";
  try {
    const value = window.localStorage.getItem(CHAIN_VIEW_MODE_STORAGE_KEY);
    return value === "table" || value === "globe" ? value : "card";
  } catch {
    return "card";
  }
}

function storeChainViewMode(viewMode: TunnelViewMode) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(CHAIN_VIEW_MODE_STORAGE_KEY, viewMode);
  } catch {
    // Ignore storage failures so the page still works in restricted browsers.
  }
}


function prefetchReactGlobe() {
  if (reactGlobePrefetchStarted || typeof window === "undefined") return;
  reactGlobePrefetchStarted = true;
  const startPrefetch = () => {
    loadReactGlobe().catch(() => {
      reactGlobePrefetchStarted = false;
    });
  };
  if ("requestIdleCallback" in window) {
    window.requestIdleCallback(startPrefetch, { timeout: 2200 });
  } else {
    globalThis.setTimeout(startPrefetch, 700);
  }
}

function formatTunnelLatencyTime(value: string | Date) {
  const d = new Date(value);
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  const hour = String(d.getHours()).padStart(2, "0");
  const minute = String(d.getMinutes()).padStart(2, "0");
  return `${month}/${day} ${hour}:${minute}`;
}

function TunnelWorldGlobe({
  tunnels,
  chainGroups,
  hosts,
  isTunnelSupported,
  tunnelAvailabilityById,
  groupAvailabilityById,
  onEditTunnel,
  onEditChain,
}: {
  tunnels: any[];
  chainGroups: any[];
  hosts: any[];
  isTunnelSupported: (tunnel: any) => boolean;
  tunnelAvailabilityById: Map<number, LinkAvailabilityResult>;
  groupAvailabilityById: Map<number, LinkAvailabilityResult>;
  onEditTunnel: (tunnel: any) => void;
  onEditChain: (group: any) => void;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const globeRef = useRef<GlobeMethods | undefined>(undefined);
  const [globeReady, setGlobeReady] = useState(false);
  const [size, setSize] = useState({ width: 1400, height: 780 });
  const [hoveredLink, setHoveredLink] = useState<TunnelGlobeLink | null>(null);
  const [hoveredPoint, setHoveredPoint] = useState<TunnelGlobeHostPoint | null>(null);
  const [countries, setCountries] = useState<TunnelGlobeCountryFeature[]>([]);
  const globeDataKey = useMemo(
    () => buildTunnelGlobeDataKey(tunnels, chainGroups, hosts, isTunnelSupported, tunnelAvailabilityById, groupAvailabilityById),
    [chainGroups, groupAvailabilityById, hosts, isTunnelSupported, tunnelAvailabilityById, tunnels]
  );

  const globeAvailabilityStyle = (state: LinkAvailabilityResult | undefined, enabled: boolean) => {
    if (!enabled || state?.status === "disabled") {
      return { statusText: translateText("已停用"), color: "#94a3b8", trackColor: "#475569", glowColor: "rgba(148,163,184,.6)" };
    }
    if (state?.status === "available") {
      return { statusText: translateText("可用"), color: "#4ade80", trackColor: "#15803d", glowColor: "rgba(74,222,128,.85)" };
    }
    if (state?.status === "degraded" || state?.status === "pending") {
      return { statusText: state.status === "degraded" ? translateText("部分可用") : translateText("检测中"), color: "#fbbf24", trackColor: "#92400e", glowColor: "rgba(251,191,36,.78)" };
    }
    return { statusText: translateText("不可用"), color: "#fb7185", trackColor: "#9f1239", glowColor: "rgba(251,113,133,.76)" };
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
        trackColor: style.trackColor,
        glowColor: style.glowColor,
      });
    });

    (chainGroups || []).forEach((group: any) => {
      const members = [...(group.members || [])].sort((a: any, b: any) => Number(a.priority) - Number(b.priority));
      const routeHosts = members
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
        routeText: routeHosts.map((host) => host.name).join(" -> "),
        routeHosts,
        statusText: style.statusText,
        latencyText: formatGlobeLatency(group.latestLatencyMs, group.latestLatencyIsTimeout),
        color: style.color,
        trackColor: style.trackColor,
        glowColor: style.glowColor,
      });
    });

    const rawSegments = links.flatMap((link) => link.routeHosts.slice(0, -1).map((start, index) => ({
      link,
      segmentIndex: index,
      start,
      end: link.routeHosts[index + 1],
      layerKey: tunnelGlobeArcLayerKey(start, link.routeHosts[index + 1]),
    })));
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

  const hostCountryCodes = useMemo(() => {
    const codes = new Set<string>();
    globeData.hostPoints.forEach((point) => {
      const code = hostCountryCode(point.host);
      if (code) codes.add(code);
    });
    return codes;
  }, [globeData.hostPoints]);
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
          trackColor: style.trackColor,
          glowColor: style.glowColor,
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
        trackColor: style.trackColor,
        glowColor: style.glowColor,
      });
    });
    return map;
  }, [chainGroups, globeData.links, groupAvailabilityById, isTunnelSupported, tunnelAvailabilityById, tunnels]);
  const latestGlobeLink = (link: TunnelGlobeLink) => latestLinkById.get(link.id) || link;

  useEffect(() => {
    if (!globeReady) return;
    let cancelled = false;
    fetch(TUNNEL_GLOBE_COUNTRIES_URL)
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => {
        if (cancelled || !Array.isArray(data?.features)) return;
        setCountries(data.features as TunnelGlobeCountryFeature[]);
      })
      .catch(() => {
        if (!cancelled) setCountries([]);
      });
    return () => {
      cancelled = true;
    };
  }, [globeReady]);

  useEffect(() => {
    const element = containerRef.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const updateSize = () => {
      const rect = element.getBoundingClientRect();
      const viewportHeight = typeof window === "undefined" ? 900 : window.innerHeight;
      const width = Math.max(900, Math.round(rect.width));
      setSize({
        width,
        height: Math.max(720, Math.min(980, Math.round(Math.max(viewportHeight - 240, width * 0.52)))),
      });
    };
    updateSize();
    const observer = new ResizeObserver(updateSize);
    observer.observe(element);
    window.addEventListener("resize", updateSize);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", updateSize);
    };
  }, []);

  useEffect(() => {
    if (!globeReady || !globeRef.current) return;
    const globe = globeRef.current;
    const controls = globe.controls();
    controls.autoRotate = true;
    controls.autoRotateSpeed = 0.36;
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.enablePan = false;
    controls.rotateSpeed = 0.58;
    controls.zoomSpeed = 0.85;
    controls.minDistance = 105;
    controls.maxDistance = 500;
    globe.pointOfView({ lat: 18, lng: 108, altitude: 1.24 }, 0);
  }, [globeReady]);

  useEffect(() => {
    const controls = globeRef.current?.controls();
    if (!controls) return;
    controls.autoRotate = !(hoveredLink || hoveredPoint);
  }, [hoveredLink, hoveredPoint]);

  const handleLinkEdit = (link: TunnelGlobeLink) => {
    if (link.kind === "tunnel") onEditTunnel(link.item);
    else onEditChain(link.item);
  };

  return (
    <>
      <div className="hidden overflow-hidden rounded-md border border-border/40 bg-[#030712] shadow-sm md:block">
        <div
          ref={containerRef}
          className="relative min-h-[720px] w-full overflow-hidden"
          style={{ height: size.height }}
        >
          <Suspense
            fallback={
              <div className="absolute inset-0 flex items-center justify-center bg-[#030712] text-sm text-white/70">
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />{translateText("正在加载链路地球")}</div>
            }
          >
            <ReactGlobe
              ref={globeRef}
              width={size.width}
              height={size.height}
              backgroundColor="rgba(3,7,18,1)"
              globeImageUrl={TUNNEL_GLOBE_EARTH_IMAGE_URL}
              showAtmosphere
              atmosphereColor="#64748b"
              atmosphereAltitude={0.22}
              showGraticules={false}
              globeCurvatureResolution={4}
              polygonsData={countries}
              polygonGeoJsonGeometry="geometry"
              polygonAltitude={(country) => countryFeatureHasCode(country as TunnelGlobeCountryFeature, hostCountryCodes) ? 0.014 : 0.004}
              polygonCapColor={(country) => countryFeatureHasCode(country as TunnelGlobeCountryFeature, hostCountryCodes) ? "rgba(20,184,166,.36)" : "rgba(15,23,42,.05)"}
              polygonSideColor={(country) => countryFeatureHasCode(country as TunnelGlobeCountryFeature, hostCountryCodes) ? "rgba(20,184,166,.22)" : "rgba(2,6,23,.14)"}
              polygonStrokeColor={(country) => countryFeatureHasCode(country as TunnelGlobeCountryFeature, hostCountryCodes) ? "rgba(94,234,212,.86)" : "rgba(148,163,184,.22)"}
              polygonCapCurvatureResolution={4}
              polygonsTransitionDuration={0}
              pointsData={globeData.hostPoints}
              pointLat="lat"
              pointLng="lng"
              pointAltitude={0.035}
              pointRadius={0.28}
              pointResolution={24}
              pointColor={() => "#e0f2fe"}
              pointLabel={(point) => renderTunnelGlobeHostTooltip(point as TunnelGlobeHostPoint)}
              onPointHover={(point) => {
                setHoveredPoint(point as TunnelGlobeHostPoint | null);
                if (!point) setHoveredLink(null);
              }}
              pathsData={globeData.paths}
              pathPoints="coords"
              pathPointLat="lat"
              pathPointLng="lng"
              pathPointAlt="alt"
              pathResolution={4}
              pathColor={(path: object) => {
                const item = path as TunnelGlobePath;
                const link = latestGlobeLink(item.link);
                return hoveredLink?.id === link.id ? link.color : link.trackColor;
              }}
              pathStroke={(path: object) => {
                const item = path as TunnelGlobePath;
                const hovered = hoveredLink?.id === item.link.id;
                return hovered ? 3.05 : 2.1;
              }}
              pathTransitionDuration={0}
              pathLabel={(path) => renderTunnelGlobeLinkTooltip(latestGlobeLink((path as TunnelGlobePath).link))}
              onPathHover={(path) => setHoveredLink(path ? latestGlobeLink((path as TunnelGlobePath).link) : null)}
              onPathClick={(path) => {
                const link = path ? latestGlobeLink((path as TunnelGlobePath).link) : null;
                if (link) handleLinkEdit(link);
              }}
              showPointerCursor={(objectType) => objectType === "path" || objectType === "point"}
              enablePointerInteraction
              onGlobeReady={() => setGlobeReady(true)}
            />
          </Suspense>
          <div className="pointer-events-none absolute left-4 top-4 rounded-md border border-white/10 bg-black/35 px-3 py-2 text-xs text-white shadow-lg backdrop-blur-md">
            <div className="font-medium">{translateText("全球链路地球")}</div>
            <div className="mt-1 text-white/70">{translateText("隧道 ")}{tunnels.length}{translateText(" 条 · 转发链 ")}{chainGroups.length}{translateText(" 条 · 已定位 ")}{globeData.links.length}{translateText(" 条")}</div>
            {globeData.skipped > 0 && (
              <div className="mt-1 text-amber-200/85">{translateText("待定位 ")}{globeData.skipped}{translateText(" 条")}</div>
            )}
          </div>
          <div className="pointer-events-none absolute right-4 top-4 flex flex-col gap-2 text-xs text-white">
            <div className="inline-flex items-center gap-2 rounded-md border border-white/10 bg-black/35 px-3 py-2 shadow-lg backdrop-blur-md">
              <span className="h-2 w-6 rounded-full bg-[#4ade80]" />{translateText("运行中隧道")}</div>
            <div className="inline-flex items-center gap-2 rounded-md border border-white/10 bg-black/35 px-3 py-2 shadow-lg backdrop-blur-md">
              <span className="h-2 w-6 rounded-full bg-[#14b8a6]" />{translateText("转发链")}</div>
          </div>
          {globeData.links.length === 0 && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center px-6 text-center">
              <div className="rounded-md border border-white/10 bg-black/35 px-4 py-3 text-sm text-white/80 shadow-lg backdrop-blur-md">{translateText("暂无可定位链路")}</div>
            </div>
          )}
        </div>
      </div>
      <Card className="border-border/40 bg-card/60 md:hidden">
        <CardContent className="p-6 text-center text-sm text-muted-foreground">{translateText("3D 地球视图仅支持桌面端。")}</CardContent>
      </Card>
    </>
  );
}

function TunnelLatencyDialog({
  tunnelId,
  tunnelName,
  open,
  onOpenChange,
}: {
  tunnelId: number;
  tunnelName: string;
  open: boolean;
  onOpenChange: (v: boolean) => void;
}) {
  const [peakCutEnabled, setPeakCutEnabled] = useState(false);
  const [timeRangeHours, setTimeRangeHours] = useState<LatencyTimeRangeHours>(DEFAULT_LATENCY_TIME_RANGE_HOURS);
  const history = useLatencyHistoryDays(timeRangeHours, open, pollingInterval("slow", open));
  const { data, isLoading, isFetching } = trpc.tunnels.latencySeries.useQuery(
    { tunnelId, ...history.input },
    { enabled: open, refetchInterval: history.refetchInterval, refetchOnMount: "always", refetchOnWindowFocus: false }
  );
  const { data: counterStatistics } = trpc.tunnels.probeStatistics.useQuery(
    { tunnelId, ...history.input },
    { enabled: open, refetchInterval: history.refetchInterval, refetchOnMount: "always", refetchOnWindowFocus: false },
  );
  const daily = trpc.tunnels.latencySeries.useQuery({ tunnelId, ...history.summaryInput },
    { enabled: open, staleTime: 60_000, refetchInterval: open ? 300_000 : false, refetchOnWindowFocus: false });
  const rawSeriesData = data as TunnelLatencySeriesDatum[] | undefined;
  const waitForFreshSeries = open && isFetching && !isLatencySeriesCacheFresh(rawSeriesData);
  const seriesData = waitForFreshSeries ? undefined : rawSeriesData;
  const rangedSeriesData = useMemo(
    () => history.filter(seriesData),
    [seriesData, timeRangeHours, history.selectedDay],
  );
  const showInitialLoading = (isLoading || waitForFreshSeries) && !seriesData;

  const seriesMeta = useMemo<TunnelLatencySeriesMeta[]>(() => {
    if (rangedSeriesData.length === 0) return [];
    const byKey = new Map<string, TunnelLatencySeriesMeta>();
    for (const item of rangedSeriesData) {
      const key = normalizeTunnelLatencySeriesKey(item.seriesKey);
      if (byKey.has(key)) continue;
      byKey.set(key, {
        key,
        dataKey: `${key}ChartLatency`,
        rawKey: `${key}Latency`,
        timeoutKey: `${key}Timeout`,
        label: tunnelLatencySeriesDisplayName(key, item.seriesLabel),
        color: tunnelLatencyColors[byKey.size % tunnelLatencyColors.length],
      });
    }
    return Array.from(byKey.values()).sort((a, b) => {
      if (a.key === "total") return -1;
      if (b.key === "total") return 1;
      if (a.key === "primary") return -1;
      if (b.key === "primary") return 1;
      return a.label.localeCompare(b.label, "zh-CN");
    });
  }, [rangedSeriesData]);

  const rawChartData = useMemo<TunnelLatencyPoint[]>(() => {
    if (rangedSeriesData.length === 0) return [];
    const byTime = new Map<number, TunnelLatencyPoint>();
    for (const item of rangedSeriesData) {
      const at = new Date(item.recordedAt);
      const time = Number.isFinite(at.getTime()) ? at.getTime() : Date.now();
      const point = byTime.get(time) || {
        label: formatTunnelLatencyTime(at),
        fullLabel: formatTunnelLatencyTime(at),
      };
      const key = normalizeTunnelLatencySeriesKey(item.seriesKey);
      const counts = normalizeLatencyProbeCounts(item);
      const isTimeout = counts.isTimeout;
      const latency = isTimeout ? 0 : (Number(item.latencyMs) || 0);
      point[`${key}Latency`] = latency;
      point[`${key}ChartLatency`] = isTimeout ? 0 : clipLatencyForChart(latency);
      point[`${key}Timeout`] = isTimeout;
      point[`${key}ProbeCount`] = counts.probeCount;
      point[`${key}ProbeSuccesses`] = counts.probeSuccesses;
      point[`${key}MinLatencyMs`] = item.minLatencyMs;
      point[`${key}MaxLatencyMs`] = item.maxLatencyMs;
      byTime.set(time, point);
    }
    return Array.from(byTime.entries()).sort((a, b) => a[0] - b[0]).map((entry) => entry[1]);
  }, [rangedSeriesData]);
  const chartData = useMemo<TunnelLatencyPoint[]>(() => {
    if (!peakCutEnabled || seriesMeta.length === 0) return rawChartData;
    return applyLatencyPeakCut(
      rawChartData,
      seriesMeta.flatMap((meta) => [
        { dataKey: meta.rawKey, timeoutKey: meta.timeoutKey },
        { dataKey: meta.dataKey, timeoutKey: meta.timeoutKey },
      ]),
    ) as TunnelLatencyPoint[];
  }, [peakCutEnabled, rawChartData, seriesMeta]);
  const statsSeries = useMemo(() => {
    if (seriesMeta.length === 0 || rawChartData.length === 0) return [];
    const meta = seriesMeta.find((item) => item.key === "total") || seriesMeta[0];
    return rawChartData
      .filter((point) => point[meta.rawKey] !== undefined || point[meta.timeoutKey] !== undefined)
      .map((point) => ({
        latency: Number(point[meta.rawKey] || 0),
        isTimeout: !!point[meta.timeoutKey],
        probeCount: Number(point[`${meta.key}ProbeCount`] || 1),
        probeSuccesses: Number(point[`${meta.key}ProbeSuccesses`]),
        minLatencyMs: point[`${meta.key}MinLatencyMs`] == null ? null : Number(point[`${meta.key}MinLatencyMs`]),
        maxLatencyMs: point[`${meta.key}MaxLatencyMs`] == null ? null : Number(point[`${meta.key}MaxLatencyMs`]),
      }));
  }, [rawChartData, seriesMeta]);

  const stats = useMemo(() => {
    return getLatencyStabilityStats(statsSeries, counterStatistics ?? null);
  }, [statsSeries, counterStatistics]);
  const yMax = useMemo(() => {
    if (chartData.length === 0 || seriesMeta.length === 0) return 120;
    const values = chartData.flatMap((point) => seriesMeta.map((meta) => Number(point[meta.dataKey] || 0))).filter((value) => value > 0);
    const maxVal = values.length > 0 ? Math.max(...values) : 0;
    return getLatencyYAxisMax(maxVal, 120);
  }, [chartData, seriesMeta]);
  const yTicks = useMemo(() => {
    return getLatencyYAxisTicks(yMax);
  }, [yMax]);
  const motionEnabled = useMotionEnabled();
  const shouldAnimateChart = motionEnabled && open && chartData.length > 0 && !tunnelLatencyAnimatedKeys.has(tunnelId);

  useEffect(() => {
    if (shouldAnimateChart) {
      tunnelLatencyAnimatedKeys.add(tunnelId);
    }
  }, [shouldAnimateChart, tunnelId]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[96svh] w-[calc(100vw-0.75rem)] max-w-[95vw] flex-col gap-3 overflow-hidden p-3 sm:max-w-3xl sm:p-6">
        <LatencyChartDialogHeader
          title={<>{translateText("隧道链路延迟 - ")}{tunnelName}</>}
          description={history.selectedDay ? translateText("{0} 延迟与探测统计。", [history.label]) : translateText("最近 {0} 路径延迟与逐跳连接探测统计。", [latencyTimeRangeLabel(timeRangeHours)])}
        >
          <LatencyTimeRangeSelect value={timeRangeHours} daySelected={!!history.selectedDay} onChange={(hours) => { setTimeRangeHours(hours); history.setSelectedDay(null); }} />
          <LatencyHistoryTodayButton onClick={history.today} />
          <LatencyPeakCutToggle id={`tunnel-peak-cut-${tunnelId}`} checked={peakCutEnabled} onCheckedChange={setPeakCutEnabled} className="shrink-0" />
        </LatencyChartDialogHeader>
        <div className="dialog-scroll-area min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain pr-1">
        <div className="h-[42svh] min-h-[220px] w-full sm:h-72">
          {showInitialLoading ? (
            <Skeleton className="h-full w-full" />
          ) : chartData.length === 0 ? (
            <div className="flex h-full items-center justify-center text-sm text-muted-foreground">{translateText("暂无隧道链路延迟数据")}</div>
          ) : (
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={chartData} margin={{ top: 8, right: 10, left: -8, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border)" />
                <XAxis dataKey="label" tick={{ fontSize: 9 }} minTickGap={60} interval="preserveStartEnd" />
                <YAxis tick={{ fontSize: 9 }} tickFormatter={(v) => `${v}ms`} width={50} domain={[0, yMax]} ticks={yTicks} allowDecimals={false} />
                <RTooltip
                  cursor={{ stroke: "var(--color-muted-foreground)", strokeDasharray: "3 3" }}
                  offset={12}
                  wrapperStyle={{ pointerEvents: "none" }}
                  content={({ active, payload }: any) => {
                    if (!active || !payload?.length) return null;
                    const item = payload[0].payload;
                    return (
                      <div className="min-w-40 rounded-lg border border-border bg-card px-3 py-2 shadow-md">
                        <p className="mb-2 text-xs text-muted-foreground">{item.fullLabel}</p>
                        <div className="space-y-1">
                          {seriesMeta.map((meta) => {
                            const hasValue = item[meta.rawKey] !== undefined || item[meta.timeoutKey] !== undefined;
                            if (!hasValue) return null;
                            const timeout = !!item[meta.timeoutKey];
                            return (
                              <div key={meta.key} className="flex items-center justify-between gap-4 text-xs">
                                <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                                  <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: timeout ? "var(--color-destructive)" : meta.color }} />
                                  <span className="truncate">{meta.label}</span>
                                </span>
                                <span className="text-right">
                                  <span className={timeout ? "font-semibold text-destructive" : "font-semibold tabular-nums"}>
                                    {timeout ? translateText("超时") : `${Number(item[meta.rawKey] || 0)}ms`}
                                  </span>
                                  {Number(item[`${meta.key}ProbeCount`]) > 1 && Number(item[`${meta.key}ProbeSuccesses`]) < Number(item[`${meta.key}ProbeCount`]) ? (
                                    <span className="block text-[11px] font-normal text-muted-foreground">{translateText("路径健康样本失败 ")}{Number(item[`${meta.key}ProbeCount`]) - Number(item[`${meta.key}ProbeSuccesses`])}/{Number(item[`${meta.key}ProbeCount`])}{translateText("（非独立探测次数）")}</span>
                                  ) : null}
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  }}
                />
                {seriesMeta.map((meta) => (
                  <Line
                    key={meta.key}
                    type="monotone"
                    dataKey={meta.dataKey}
                    stroke={meta.color}
                    strokeWidth={meta.key === "total" ? 1.8 : 1.35}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    dot={(props: any) => props?.payload?.[meta.timeoutKey] ? (
                      <circle cx={props.cx} cy={props.cy} r={3} fill="var(--color-destructive)" stroke="var(--color-background)" strokeWidth={1.5} />
                    ) : (
                      <circle cx={props.cx} cy={props.cy} r={0} fill="transparent" />
                    )}
                    activeDot={{ r: 4, fill: meta.color, stroke: "var(--color-background)", strokeWidth: 2 }}
                    connectNulls={false}
                    isAnimationActive={shouldAnimateChart}
                    animationDuration={shouldAnimateChart ? 500 : 0}
                  />
                ))}
              </LineChart>
            </ResponsiveContainer>
          )}
        </div>
        {seriesMeta.length > 1 ? (
          <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
            {seriesMeta.map((meta) => (
              <span key={meta.key} className="inline-flex max-w-[180px] items-center gap-1.5 truncate">
                <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: meta.color }} />
                <span className="truncate">{meta.label}</span>
              </span>
            ))}
          </div>
        ) : null}
        <LatencyHistoryDayStrip days={history.days} selectedDay={history.selectedDay} onSelect={history.setSelectedDay} samples={daily.data} loading={daily.isLoading} error={daily.isError} />
        <LatencyStabilityStats stats={stats} sampleLabel={translateText("逐跳探测次数")} failureLabel={translateText("逐跳连接失败率")} counterStatistics={counterStatistics ?? null}
          description={translateText("统计各跳实际连接探测，包含已上报的备用入口/出口，不等于可用路径的业务丢包；旧 Agent 或未上报的探测不计入。延迟为路径健康样本，稳定性仅供参考。")} />
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>{translateText("关闭")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
function TunnelSelfTestDialog({
  tunnelId,
  tunnelName,
  hosts,
  entryGroups,
  open,
  onOpenChange,
}: {
  tunnelId: number;
  tunnelName: string;
  hosts?: any[];
  entryGroups?: any[];
  open: boolean;
  onOpenChange: (v: boolean) => void;
}) {
  const utils = trpc.useUtils();
  const tunnelQuery = trpc.tunnels.getById.useQuery({ id: tunnelId }, {
    enabled: open,
    refetchInterval: adaptivePollingInterval(pollingInterval("interactive", open)),
    refetchOnWindowFocus: false,
  });
  const { data: tunnel } = tunnelQuery;
  const [probeStartedAt, setProbeStartedAt] = useState(0);
  const [probeClock, setProbeClock] = useState(Date.now());
  const [probeRequestError, setProbeRequestError] = useState("");
  useEffect(() => {
    if (!open) return;
    const timer = setInterval(() => setProbeClock(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [open]);
  const [optimisticTesting, setOptimisticTesting] = useState(false);
  const [startedLastTestAt, setStartedLastTestAt] = useState<string | null>(null);
  const [sawServerTesting, setSawServerTesting] = useState(false);
  const [postMutationQueryBaseline, setPostMutationQueryBaseline] = useState<number | null>(null);
  const manualTestRef = useRef(false);
  const manualTestBaselineAtRef = useRef("");
  const manualTestResultObservedRef = useRef(false);
  const tunnelQueryUpdatedAtRef = useRef(tunnelQuery.dataUpdatedAt);
  useEffect(() => {
    tunnelQueryUpdatedAtRef.current = tunnelQuery.dataUpdatedAt;
  }, [tunnelQuery.dataUpdatedAt]);
  const testMutation = trpc.tunnels.test.useMutation({
    onSuccess: async () => {
      setPostMutationQueryBaseline(tunnelQueryUpdatedAtRef.current);
      await utils.tunnels.getById.invalidate({ id: tunnelId });
      void Promise.all([
        utils.tunnels.list.invalidate(),
        utils.tunnels.options.invalidate(),
        utils.tunnels.listPage.invalidate(),
        utils.tunnels.mapItems.invalidate(),
      ]).catch(() => undefined);
    },
    onError: (e) => {
      setProbeRequestError(translateText("探测请求失败，请检查面板连接后重试。"));
      setOptimisticTesting(false);
      setStartedLastTestAt(null);
      setSawServerTesting(false);
      setPostMutationQueryBaseline(null);
      manualTestRef.current = false;
      manualTestBaselineAtRef.current = "";
      manualTestResultObservedRef.current = false;
      toast.error(e.message || translateText("测试失败"));
    },
  });

  const status = tunnel?.lastTestStatus as string | undefined;
  const lastTestAt = tunnel?.lastTestAt ? String(tunnel.lastTestAt) : "";
  const isServerTesting = status === "pending" || status === "running";
  const isTesting = testMutation.isPending || optimisticTesting || (manualTestRef.current && isServerTesting);
  const isSuccess = status === "success";
  const isFailed = status === "failed";
  const latencyMs = tunnel?.lastLatencyMs;
  const displayingPreviousResult = isServerTesting && !manualTestRef.current
    && !String(tunnel?.lastTestMessage || "").includes('"batchId":"tp-');
  const waitingForManualResult = manualTestRef.current && !manualTestResultObservedRef.current;
  const displaySuccess = displayingPreviousResult
    ? typeof latencyMs === "number" && Number.isFinite(latencyMs)
    : isSuccess;
  const lastFailureToastKey = useRef("");
  const rawParsedMessage = useMemo(
    () => parseLinkTestMessage(displayingPreviousResult || waitingForManualResult ? null : tunnel?.lastTestMessage),
    [displayingPreviousResult, tunnel?.lastTestMessage, waitingForManualResult],
  );
  const hasPendingDetails = hasPendingLinkTestDetails(rawParsedMessage);
  const deadline = manualProbeDeadline(tunnel?.lastTestMessage, probeStartedAt);
  const probeExpired = (isTesting || hasPendingDetails) && deadline > 0 && probeClock >= deadline;
  const parsedMessage = useMemo(() => probeExpired ? {
    ...rawParsedMessage, tunnelProbeTimedOut: true, totalLatencyMs: null,
    message: translateText("未在截止时间内取得完整探测结果，请检查 Agent 在线状态及面板连接后重试。"),
    details: rawParsedMessage.details.map(detail => detail.pending
      ? { ...detail, pending: false, success: false, latencyMs: null, message: translateText("探测超时") } : detail),
  } : rawParsedMessage, [probeExpired, rawParsedMessage]);
  const displayTesting = !probeExpired && (isTesting || hasPendingDetails);
  const linkTestNodeData = useMemo(() => {
    const meta: Record<string, any> = {};
    const nodeTooltips: Record<string, ReactNode> = {};
    const hostById = addTunnelHostNodeMeta(meta, tunnel, hosts);
    const hopIds = getTunnelHopIds(tunnel);
    const hostForId = (hostId: number) => hostById.get(Number(hostId));
    const entryGroup = (entryGroups || []).find((group: any) => Number(group?.id || 0) === Number(tunnel?.entryGroupId || 0));
    const entryGroupMembers = enabledHostGroupMembers(entryGroup);
    const entryGroupMemberByHostId = new Map<number, any>();
    entryGroupMembers.forEach((member: any) => {
      const hostId = Number(member?.hostId || 0);
      if (hostId > 0) entryGroupMemberByHostId.set(hostId, member);
    });
    const labelForHostId = (hostId: number) => {
      const host = hostForId(hostId);
      const member = entryGroupMemberByHostId.get(Number(hostId));
      return hostDisplayName(host)
        || String(member?.name || member?.remark || "").trim()
        || tunnelHopHostName(tunnel, hostId, hosts)
        || translateText("主机 #{0}", [hostId]);
    };
    const exitDisplayAddressFor = (hostId: number, connectHost?: string | null) => {
      const configured = String(connectHost || "").trim();
      if (configured) return configured;
      return hostAddressCandidates(hostForId(hostId)).join(" / ");
    };
    const putNodeMetaAlias = (key: unknown, nodeMeta: any) => {
      const text = String(key || "").trim();
      if (!text) return;
      meta[text] = nodeMeta;
      meta[text.toLowerCase()] = nodeMeta;
    };
    const addExitNodeMetaForHostId = (hostId: number, connectHost?: string | null, aliases: Array<unknown> = []) => {
      const host = hostForId(hostId);
      const label = labelForHostId(hostId);
      const configuredAddress = String(connectHost || "").trim();
      addHostNodeMeta(meta, host, [label, configuredAddress, ...aliases]);
      const baseMeta = meta[hostDisplayName(host)] || meta[String(hostId)] || undefined;
      if (!baseMeta) return;
      const addressParts = [
        configuredAddress,
        ...String(baseMeta.address || "").split(" / "),
        ...hostAddressCandidates(host),
      ].map((value) => String(value || "").trim()).filter(Boolean);
      const nextMeta = {
        ...baseMeta,
        label: label || baseMeta.label,
        address: Array.from(new Set(addressParts)).join(" / ") || baseMeta.address || null,
      };
      [
        label,
        hostDisplayName(host),
        hostId,
        `主机${hostId}`,
        `主机 #${hostId}`,
        configuredAddress,
        ...hostAddressCandidates(host),
        ...aliases,
      ].forEach((alias) => putNodeMetaAlias(alias, nextMeta));
    };
    const addNodeMetaForHostId = (hostId: number) => {
      const host = hostForId(hostId);
      addHostNodeMeta(meta, host, [
        labelForHostId(hostId),
        String(entryGroupMemberByHostId.get(Number(hostId))?.entryAddress || "").trim(),
        `主机${hostId}`,
        `主机 #${hostId}`,
        tunnelHopHostName(tunnel, hostId, hosts),
        hostDisplayName(host),
        `主机${hostId}`,
        `主机 #${hostId}`,
      ]);
    };
    hopIds.forEach((hostId: number) => addNodeMetaForHostId(hostId));
    entryGroupMembers.forEach((member: any) => {
      const hostId = Number(member?.hostId || 0);
      if (hostId > 0) addNodeMetaForHostId(hostId);
    });
    const firstHostId = Number(hopIds[0] || 0);
    const lastHostId = Number(hopIds[hopIds.length - 1] || 0);
    const hopCount = Math.max(0, hopIds.length - 1);
    const nodeMetaFor = (host: any, hostId: number) => meta[hostDisplayName(host)] || meta[String(hostId)] || undefined;
    let plannedSegments: LinkTestPlannedSegment[] = hopIds.slice(0, -1).map((hostId: number, index: number) => {
      const nextHostId = Number(hopIds[index + 1] || 0);
      const fromHost = hostForId(Number(hostId));
      const toHost = hostForId(nextHostId);
      return {
        from: labelForHostId(Number(hostId)),
        to: labelForHostId(nextHostId),
        fromHostId: Number(hostId) || null,
        toHostId: nextHostId || null,
        hopIndex: index,
        hopCount,
        fromMeta: nodeMetaFor(fromHost, Number(hostId)),
        toMeta: nodeMetaFor(toHost, nextHostId),
      };
    }).filter((segment: LinkTestPlannedSegment) => segment.from && segment.to);
    const entryHostIds = Array.from(new Set<number>((
      entryGroupMembers.length > 0
        ? entryGroupMembers.map((member: any) => Number(member?.hostId || 0))
        : [firstHostId]
    ).filter((hostId: number) => Number.isFinite(hostId) && hostId > 0)));
    if (entryHostIds.length > 1) {
      const restHopIds = hopIds.slice(1).filter((hostId: number) => Number.isFinite(Number(hostId)) && Number(hostId) > 0);
      const nextHostId = Number(restHopIds[0] || lastHostId || tunnel?.exitHostId || 0);
      const nextHost = hostForId(nextHostId);
      const nextLabel = labelForHostId(nextHostId);
      const entrySegments: LinkTestPlannedSegment[] = entryHostIds.map((entryHostId: number) => {
        const entryHost = hostForId(entryHostId);
        return {
          from: labelForHostId(entryHostId),
          to: nextLabel,
          fromHostId: entryHostId || null,
          toHostId: nextHostId || null,
          hopIndex: 0,
          hopCount,
          fromMeta: nodeMetaFor(entryHost, entryHostId),
          toMeta: nodeMetaFor(nextHost, nextHostId),
        };
      });
      const restSegments: LinkTestPlannedSegment[] = restHopIds.slice(0, -1).map((hostId: number, index: number) => {
        const nextRestHostId = Number(restHopIds[index + 1] || 0);
        const fromHost = hostForId(Number(hostId));
        const toHost = hostForId(nextRestHostId);
        return {
          from: labelForHostId(Number(hostId)),
          to: labelForHostId(nextRestHostId),
          fromHostId: Number(hostId) || null,
          toHostId: nextRestHostId || null,
          hopIndex: index + 1,
          hopCount,
          fromMeta: nodeMetaFor(fromHost, Number(hostId)),
          toMeta: nodeMetaFor(toHost, nextRestHostId),
        };
      });
      plannedSegments = [...entrySegments, ...restSegments].filter((segment: LinkTestPlannedSegment) => segment.from && segment.to);
    }
    const extraExits = Array.isArray(tunnel?.loadBalanceExits)
      ? tunnel.loadBalanceExits
        .filter((exit: any) => Number(exit?.hostId || 0) > 0 && (exit.isEnabled == null || exit.isEnabled === true || Number(exit.isEnabled) === 1))
        .sort((a: any, b: any) => Number(a?.seq || 0) - Number(b?.seq || 0))
      : [];
    const primaryExitLabel = lastHostId ? labelForHostId(lastHostId) : "";
    if (primaryExitLabel && extraExits.length > 0) {
      const entryReferenceLabel = entryHostIds.length > 1
        ? translateText("入口组")
        : firstHostId
          ? labelForHostId(firstHostId)
          : translateText("入口");
      const exitRows = [
        {
          hostId: lastHostId,
          label: primaryExitLabel,
          role: translateText("主出口"),
          connectHost: String(tunnel?.connectHost || "").trim(),
          listenPort: Number(tunnel?.listenPort || 0) || null,
        },
        ...extraExits.map((exit: any, index: number) => {
          const hostId = Number(exit?.hostId || 0);
          return {
            hostId,
            label: labelForHostId(hostId),
            role: translateText("备用出口 {0}", [index + 1]),
            connectHost: String(exit?.connectHost || "").trim(),
            listenPort: Number(exit?.listenPort || 0) || null,
          };
        }),
      ].filter((row) => row.hostId > 0);
      exitRows.forEach((row) => addExitNodeMetaForHostId(row.hostId, row.connectHost, [row.label, row.role]));
      const exitRowByLabel = new Map(exitRows.map((row) => [row.label, row]));
      plannedSegments = plannedSegments.map((segment) => {
        const fromRow = exitRowByLabel.get(segment.from);
        const toRow = exitRowByLabel.get(segment.to);
        if (!fromRow && !toRow) return segment;
        return {
          ...segment,
          fromMeta: fromRow ? (meta[fromRow.label] || segment.fromMeta) : segment.fromMeta,
          toMeta: toRow ? (meta[toRow.label] || segment.toMeta) : segment.toMeta,
        };
      });
      const detailByTarget = new Map<string, any>();
      const detailByHostId = new Map<number, any>();
      (parsedMessage.details || []).forEach((detail: any, index: number) => {
        const route = String(detail?.routeLabel || detail?.hopLabel || "").trim();
        const match = route.match(/->\s*(.+)$/);
        const target = String(match?.[1] || "").trim();
        if (target) detailByTarget.set(target.toLowerCase(), { detail, index });
        const targetHostId = Number(getLinkTestDetailEndpointIds(detail).toHostId || 0);
        if (targetHostId > 0) detailByHostId.set(targetHostId, { detail, index });
      });
      const latestSeries = Array.isArray(tunnel?.latestLatencySeries) ? tunnel.latestLatencySeries : [];
      const latestSeriesByKey = new Map<string, any>();
      latestSeries.forEach((item: any) => {
        const key = String(item?.seriesKey || "").trim().toLowerCase();
        if (key) latestSeriesByKey.set(key, item);
      });
      const detailForExitRow = (row: { hostId: number; label: string }) => (
        detailByHostId.get(row.hostId)
        || detailByTarget.get(row.label.toLowerCase())
        || null
      );
      const latestForExitRow = (index: number) => (
        latestSeriesByKey.get(index === 0 ? "primary" : `exit-${index + 1}`)
        || null
      );
      const tooltip = (
        <div className="min-w-[240px] space-y-2">
          <div>
            <div className="text-sm font-semibold">{translateText("出口组")}</div>
            <div className="text-[11px] text-muted-foreground">{translateText("主图仅展示主出口，备用出口在此查看。相对入口：")}{entryReferenceLabel}</div>
          </div>
          <div className="space-y-1.5">
            {exitRows.map((row, index) => {
              const detailRecord = detailForExitRow(row);
              const detail = detailRecord?.detail;
              const latest = latestForExitRow(index);
              const latestLatency = typeof latest?.latencyMs === "number" && Number.isFinite(latest.latencyMs) ? Number(latest.latencyMs) : null;
              const latestTimeout = latest?.isTimeout === true;
              const pending = detail?.pending === true || (!detail && displayTesting);
              const failed = !pending && (detail ? detail.success === false : latestTimeout);
              const success = pending || !failed;
              const latency = typeof detail?.latencyMs === "number" && Number.isFinite(detail.latencyMs)
                ? `${detail.latencyMs}ms`
                : pending
                  ? "探测中"
                  : detail
                    ? "失败"
                    : latestLatency !== null
                      ? `${latestLatency}ms`
                      : latestTimeout
                        ? "失败"
                        : "--";
              const displayAddress = exitDisplayAddressFor(row.hostId, row.connectHost);
              const addressText = [displayAddress, row.listenPort ? `:${row.listenPort}` : ""].filter(Boolean).join("") || translateText("默认连接地址");
              return (
                <div key={`${row.role}-${row.hostId}`} className="rounded border border-border/60 bg-background/70 px-2 py-1.5">
                  <div className="flex min-w-0 items-center justify-between gap-3">
                    <span className="min-w-0 truncate font-medium">{row.label}</span>
                    <span className={success ? "shrink-0 text-emerald-600 dark:text-emerald-400" : "shrink-0 text-destructive"}>{latency}</span>
                  </div>
                  <div className="mt-1 flex min-w-0 items-center justify-between gap-3 text-[11px] text-muted-foreground">
                    <span>{row.role}</span>
                    <span className="min-w-0 truncate" title={addressText}>{addressText}</span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      );
      [
        primaryExitLabel,
        primaryExitLabel.toLowerCase(),
        meta[primaryExitLabel]?.label,
        meta[primaryExitLabel]?.label?.toLowerCase(),
      ].filter(Boolean).forEach((key: any) => {
        nodeTooltips[String(key)] = tooltip;
      });
    }
    if (entryHostIds.length <= 1 && hopIds.length === 2 && tunnel?.loadBalanceEnabled && extraExits.length > 0) {
      const entryHost = hostForId(firstHostId);
      const entryLabel = hostDisplayName(entryHost) || (firstHostId ? tunnelHopHostName(tunnel, firstHostId, hosts) : tunnelName);
      const branchGroupKey = `tunnel-${tunnel?.id || tunnelName}-load-balance`;
      const primaryExitHost = hostForId(lastHostId);
      const branchSegments: LinkTestPlannedSegment[] = [{
        from: entryLabel,
        to: hostDisplayName(primaryExitHost) || (lastHostId ? tunnelHopHostName(tunnel, lastHostId, hosts) : tunnelName),
        fromHostId: firstHostId || null,
        toHostId: lastHostId || null,
        hopIndex: 0,
        hopCount: 1,
        fromMeta: meta[hostDisplayName(entryHost)] || meta[String(firstHostId)] || undefined,
        toMeta: meta[hostDisplayName(primaryExitHost)] || meta[String(lastHostId)] || undefined,
        groupKey: branchGroupKey,
        groupLabel: translateText("多出口负载"),
      }];
      for (const exit of extraExits) {
        const exitHostId = Number(exit?.hostId || 0);
        const exitHost = hostForId(exitHostId);
        addExitNodeMetaForHostId(exitHostId, String(exit?.connectHost || "").trim(), [hostDisplayName(exitHost), `主机${exitHostId}`, `主机 #${exitHostId}`]);
        branchSegments.push({
          from: entryLabel,
          to: hostDisplayName(exitHost) || `主机${exitHostId}`,
          fromHostId: firstHostId || null,
          toHostId: exitHostId || null,
          hopIndex: 0,
          hopCount: 1,
          fromMeta: meta[hostDisplayName(entryHost)] || meta[String(firstHostId)] || undefined,
          toMeta: meta[hostDisplayName(exitHost)] || meta[String(exitHostId)] || undefined,
          groupKey: branchGroupKey,
          groupLabel: translateText("多出口负载"),
        });
      }
      plannedSegments = branchSegments.slice(0, 1).filter((segment: LinkTestPlannedSegment) => segment.from && segment.to);
    }
    if (isTunnelRelayFailover(tunnel, hopIds)) {
      plannedSegments = hopIds.slice(1, -1).flatMap((relayId: number) => [
        ...entryHostIds.map(entryId => ({
          from: labelForHostId(entryId), to: labelForHostId(relayId),
          fromHostId: entryId, toHostId: relayId, hopIndex: 0, hopCount: 2,
          fromMeta: nodeMetaFor(hostForId(entryId), entryId), toMeta: nodeMetaFor(hostForId(relayId), relayId),
        })),
        { from: labelForHostId(relayId), to: labelForHostId(lastHostId),
          fromHostId: relayId, toHostId: lastHostId, hopIndex: 1, hopCount: 2,
          fromMeta: nodeMetaFor(hostForId(relayId), relayId), toMeta: nodeMetaFor(hostForId(lastHostId), lastHostId) },
      ]);
    }
    return {
      nodeMeta: meta,
      nodeTooltips,
      sourceLabel: firstHostId ? labelForHostId(firstHostId) : tunnelName,
      targetLabel: lastHostId ? labelForHostId(lastHostId) : tunnelName,
      plannedSegments,
    };
  }, [displayTesting, entryGroups, hosts, parsedMessage.details, tunnel, tunnelName]);

  useEffect(() => {
    setProbeStartedAt(0);
    setProbeRequestError("");
    setOptimisticTesting(false);
    setStartedLastTestAt(null);
    setSawServerTesting(false);
    setPostMutationQueryBaseline(null);
    manualTestRef.current = false;
    manualTestBaselineAtRef.current = "";
    manualTestResultObservedRef.current = false;
  }, [open, tunnelId]);

  useEffect(() => {
    if (isServerTesting && manualTestRef.current) {
      manualTestResultObservedRef.current = true;
      setSawServerTesting(true);
    }
  }, [isServerTesting]);

  useEffect(() => {
    const hasNewTestTimestamp = startedLastTestAt === "__none__"
      ? !!lastTestAt
      : !!lastTestAt && lastTestAt !== startedLastTestAt;
    const hasPostMutationQuerySnapshot = hasQuerySnapshotAfter(
      postMutationQueryBaseline,
      tunnelQuery.dataUpdatedAt,
    );
    if (manualTestRef.current && (isServerTesting || hasNewTestTimestamp || hasPostMutationQuerySnapshot)) {
      manualTestResultObservedRef.current = true;
    }
    if (!optimisticTesting || isServerTesting) return;
    if (sawServerTesting || hasNewTestTimestamp || hasPostMutationQuerySnapshot) {
      setOptimisticTesting(false);
      setStartedLastTestAt(null);
      setSawServerTesting(false);
      setPostMutationQueryBaseline(null);
    }
  }, [
    isServerTesting,
    lastTestAt,
    optimisticTesting,
    postMutationQueryBaseline,
    sawServerTesting,
    startedLastTestAt,
    tunnelQuery.dataUpdatedAt,
  ]);

  useEffect(() => {
    if (!open) {
      lastFailureToastKey.current = "";
      return;
    }
    const message = parsedMessage.message.trim();
    const messageLooksSuccessful = /测试成功|检测成功/.test(message) && !/失败|超时|不可达|异常/.test(message);
    const baselineAt = manualTestBaselineAtRef.current;
    const hasFreshResult = manualTestResultObservedRef.current
      || !baselineAt
      || (tunnel?.lastTestAt && String(tunnel.lastTestAt) !== baselineAt);
    if (!displayTesting && isFailed && message && !messageLooksSuccessful && manualTestRef.current && hasFreshResult) {
      const key = `${tunnelId}:${status}:${tunnel?.lastTestAt || ""}:${message}`;
      if (lastFailureToastKey.current !== key) {
        lastFailureToastKey.current = key;
        manualTestRef.current = false;
        toast.error(translateText("隧道链路自测失败"), {
          description: message,
          duration: 12000,
        });
      }
    }
    if (!displayTesting && isSuccess) {
      manualTestRef.current = false;
    }
  }, [open, displayTesting, isFailed, isSuccess, status, tunnel?.lastTestAt, parsedMessage.message, tunnelId]);

  const plannedSegmentCount = linkTestNodeData.plannedSegments?.length || 0;
  const probeDialogSizeClass = plannedSegmentCount >= 3 ? "sm:max-w-4xl" : plannedSegmentCount >= 2 ? "sm:max-w-3xl" : "sm:max-w-xl";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={`${probeDialogSizeClass} min-w-0`}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Activity className="h-5 w-5" />{translateText("延迟探测")}</DialogTitle>
          <DialogDescription>{tunnelName}</DialogDescription>
        </DialogHeader>

        <p className="text-xs text-muted-foreground">{translateText("TCP 探测仅验证端口连接，不验证隧道认证或业务协议握手。")}</p>
        {(probeExpired || probeRequestError || tunnelQuery.isError) && (
          <p role="alert" className="break-words text-sm text-destructive">
            {probeExpired ? parsedMessage.message : probeRequestError || translateText("探测结果刷新失败，正在重试；请检查面板连接。")}
          </p>
        )}

        <LinkTestProbeView
          parsed={parsedMessage}
          fallbackLatencyMs={probeExpired ? null : latencyMs}
          isSuccess={displaySuccess && !probeExpired}
          isTesting={displayTesting}
          sourceLabel={linkTestNodeData.sourceLabel}
          targetLabel={linkTestNodeData.targetLabel}
          nodeMeta={linkTestNodeData.nodeMeta}
          nodeTooltips={linkTestNodeData.nodeTooltips}
          plannedSegments={linkTestNodeData.plannedSegments}
        />

        <DialogFooter className="gap-2">
          <Button
            onClick={() => {
              setProbeStartedAt(Date.now());
              setProbeClock(Date.now());
              setProbeRequestError("");
              lastFailureToastKey.current = "";
              manualTestRef.current = true;
              manualTestBaselineAtRef.current = lastTestAt || "";
              manualTestResultObservedRef.current = false;
              setStartedLastTestAt(lastTestAt || "__none__");
              setSawServerTesting(false);
              setPostMutationQueryBaseline(null);
              setOptimisticTesting(true);
              testMutation.mutate({ id: tunnelId });
            }}
            disabled={displayTesting}
            className="w-full min-w-0 gap-2 sm:w-auto sm:min-w-[112px]"
          >
            {displayTesting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Activity className="h-4 w-4" />}
            {displayTesting ? translateText("探测中...") : translateText("链路测试")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function normalizeForwardGroupMode(mode: unknown) {
  const value = String(mode || "failover");
  return value === "port" || value === "chain" || value === "entry" || value === "exit" ? value : "failover";
}

function enabledHostGroupMembers(group: any) {
  return (group?.members || [])
    .filter((member: any) => member?.memberType === "host" && Number(member?.hostId || 0) > 0 && member?.isEnabled !== false)
    .sort((a: any, b: any) => Number(a?.priority || 0) - Number(b?.priority || 0));
}

function groupMemberHostName(member: any, hosts: any[] | undefined) {
  const hostId = Number(member?.hostId || 0);
  return (hosts || []).find((host: any) => Number(host.id) === hostId)?.name || translateText("主机 #{0}", [hostId]);
}

function groupMemberConnectLabel(member: any, hosts: any[] | undefined) {
  const connectHost = String(member?.connectHost || "").trim();
  if (!connectHost) return "";
  const hostId = Number(member?.hostId || 0);
  const host = (hosts || []).find((item: any) => Number(item.id) === hostId);
  if (hostPrivateAddress(host) && sameAddress(connectHost, hostPrivateAddress(host))) return translateText("内网");
  if (hostIpv6Address(host) && sameAddress(connectHost, hostIpv6Address(host))) return "IPv6";
  return translateText("指定地址");
}

function groupHostSummary(group: any, hosts: any[] | undefined) {
  const members = enabledHostGroupMembers(group);
  if (members.length === 0) return translateText("无可用主机");
  return members.map((member: any) => {
    const connectLabel = groupMemberConnectLabel(member, hosts);
    return `${groupMemberHostName(member, hosts)}${connectLabel ? `(${connectLabel})` : ""}`;
  }).join("、");
}

function normalizeLinkSearchText(value: unknown) {
  return String(value ?? "").trim().toLowerCase();
}

function linkSearchMatches(parts: unknown[], query: string) {
  const needle = normalizeLinkSearchText(query);
  if (!needle) return true;
  return parts.some((part) => normalizeLinkSearchText(part).includes(needle));
}

function linkHostSearchParts(host: any | null | undefined) {
  if (!host) return [];
  return [
    host.id,
    host.name,
    host.hostname,
    host.ip,
    host.ipv4,
    host.ipv6,
    host.publicIp,
    host.entryIp,
    host.tunnelEntryIp,
    host.ddnsDomain,
    host.region,
    host.country,
    host.os,
    host.system,
    host.agentVersion,
  ];
}

function linkForwardGroupSearchParts(
  group: any,
  hosts: any[] | undefined,
  tunnels: any[] | undefined,
  entryGroupById?: Map<number, any>,
) {
  const hostById = new Map((hosts || []).map((host: any) => [Number(host.id), host]));
  const tunnelById = new Map((tunnels || []).map((tunnel: any) => [Number(tunnel.id), tunnel]));
  const mode = normalizeForwardGroupMode(group?.groupMode);
  const entryGroup = Number(group?.entryGroupId || 0) > 0 ? entryGroupById?.get(Number(group.entryGroupId)) : null;
  const modeLabels: Record<string, string[]> = {
    port: ["端口转发", "port"],
    chain: ["转发链", "端口转发链", "chain"],
    failover: ["转发组", "故障转移", "failover"],
    entry: ["入口组", "entry"],
    exit: ["出口组", "exit"],
  };
  const memberParts = (Array.isArray(group?.members) ? group.members : []).flatMap((member: any) => {
    if (member?.memberType === "tunnel") {
      const tunnel = tunnelById.get(Number(member.tunnelId || 0));
      return [
        member.id,
        member.tunnelId,
        member.entryAddress,
        member.connectHost,
        tunnel?.id,
        tunnel?.name,
        tunnel?.listenPort,
        getTunnelModeDisplay(tunnel?.mode, true, tunnel?.forwardxVersion),
        getTunnelRouteText(tunnel, hosts),
      ];
    }
    const host = hostById.get(Number(member?.hostId || 0));
    return [
      member?.id,
      member?.hostId,
      member?.entryAddress,
      member?.connectHost,
      groupMemberConnectLabel(member, hosts),
      groupMemberHostName(member, hosts),
      ...linkHostSearchParts(host),
    ];
  });
  return [
    group?.id,
    group?.name,
    group?.domain,
    group?.recordType,
    group?.lastDdnsValue,
    group?.lastStatus,
    group?.lastMessage,
    group?.protocol,
    FORWARD_PROTOCOL_LABELS[group?.protocol as ForwardProtocolKey],
    group?.forwardType,
    FORWARD_TYPE_LABELS[group?.forwardType as ForwardType],
    group?.groupType,
    group?.failoverStrategy,
    group?.trafficMultiplier,
    ...(modeLabels[mode] || []),
    entryGroup?.id,
    entryGroup?.name,
    entryGroup?.domain,
    groupHostSummary(group, hosts),
    ...memberParts,
  ];
}

function linkForwardGroupMatchesSearch(
  group: any,
  query: string,
  hosts: any[] | undefined,
  tunnels: any[] | undefined,
  entryGroupById?: Map<number, any>,
) {
  return linkSearchMatches(linkForwardGroupSearchParts(group, hosts, tunnels, entryGroupById), query);
}

function tunnelMatchesLinkSearch(
  tunnel: any,
  query: string,
  hosts: any[] | undefined,
  nginxTunnelEnabled: boolean,
  entryGroupById: Map<number, any>,
  exitGroupById: Map<number, any>,
) {
  const hostById = new Map((hosts || []).map((host: any) => [Number(host.id), host]));
  const hopIds = getTunnelHopIds(tunnel);
  const entryGroup = Number(tunnel?.entryGroupId || 0) > 0 ? entryGroupById.get(Number(tunnel.entryGroupId)) : null;
  const exitGroup = Number(tunnel?.exitGroupId || 0) > 0 ? exitGroupById.get(Number(tunnel.exitGroupId)) : null;
  const loadBalanceExitParts = (Array.isArray(tunnel?.loadBalanceExits) ? tunnel.loadBalanceExits : []).flatMap((exit: any) => [
    exit?.hostId,
    exit?.connectHost,
    ...linkHostSearchParts(hostById.get(Number(exit?.hostId || 0))),
  ]);
  const groupParts = [
    entryGroup?.id,
    entryGroup?.name,
    entryGroup?.domain,
    groupHostSummary(entryGroup, hosts),
    exitGroup?.id,
    exitGroup?.name,
    groupHostSummary(exitGroup, hosts),
  ];
  return linkSearchMatches([
    tunnel?.id,
    tunnel?.name,
    tunnel?.mode,
    getTunnelModeDisplay(tunnel?.mode, nginxTunnelEnabled, tunnel?.forwardxVersion),
    tunnel?.listenPort,
    tunnel?.rateLimitMbps,
    tunnel?.trafficMultiplier,
    tunnel?.networkType,
    tunnel?.connectHost,
    tunnel?.certDomain,
    getTunnelRouteText(tunnel, hosts),
    ...groupParts,
    ...hopIds.flatMap((hostId: number) => [hostId, ...linkHostSearchParts(hostById.get(Number(hostId)))]),
    ...loadBalanceExitParts,
  ], query);
}

function TunnelsContent() {
  const { user, loading: authLoading } = useAuth();
  const utils = trpc.useUtils();
  // The compact options query is preferred for the editors. Keep the older
  // list query as a same-scope fallback: an options failure must not make the
  // create action look like the account has no hosts.
  const hostsOptionsQuery = trpc.hosts.options.useQuery(undefined, {
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const useHostsFallback = hostsOptionsQuery.isError
    || (hostsOptionsQuery.isFetched && (hostsOptionsQuery.data?.length ?? 0) === 0);
  const hostsFallbackQuery = trpc.hosts.list.useQuery(undefined, {
    enabled: useHostsFallback,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const hosts = (hostsOptionsQuery.data?.length ?? 0) > 0
    ? hostsOptionsQuery.data
    : hostsFallbackQuery.data ?? hostsOptionsQuery.data;
  const hasResolvedHosts = hostsFallbackQuery.data !== undefined
    || (hostsOptionsQuery.data !== undefined && !useHostsFallback)
    || (hostsOptionsQuery.data?.length ?? 0) > 0;
  const hostsQueryLoading = !hasResolvedHosts
    && (hostsOptionsQuery.isLoading || (useHostsFallback && hostsFallbackQuery.isLoading));
  const hostsQueryFailed = hostsFallbackQuery.isError && (hosts?.length ?? 0) === 0;
  // Wait for the session query before loading settings.  The server deliberately
  // hides developer-only capabilities from anonymous requests; starting this
  // query at the same time as auth can otherwise cache the anonymous response
  // (globalEnabled=false) for the whole page lifetime.
  const { data: systemSettings } = trpc.system.getSettings.useQuery(undefined, {
    enabled: !authLoading,
    // The response is role-sensitive: an anonymous request intentionally
    // returns globalEnabled=false. Always refresh once this page has a
    // resolved session so a cached anonymous response cannot hide the admin
    // ForwardX V1 option.
    staleTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
  });
  const [showDialog, setShowDialog] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [form, setForm] = useState<TunnelForm>(defaultForm);
  const [listenPortExplicit, setListenPortExplicit] = useState(false);
  const nginxCertFileInputRef = useRef<HTMLInputElement | null>(null);
  const nginxCertDragDepthRef = useRef(0);
  const nginxCertImportRequestRef = useRef(0);
  const [nginxCertDragActive, setNginxCertDragActive] = useState(false);
  const [tunnelProxyPanelOpen, setTunnelProxyPanelOpen] = useState(false);
  const [tunnelAdvancedOpen, setTunnelAdvancedOpen] = useState(false);
  const [latencyTunnel, setLatencyTunnel] = useState<{ id: number; name: string } | null>(null);
  const [testTunnel, setTestTunnel] = useState<{ id: number; name: string } | null>(null);
  const [viewMode, setViewMode] = useState<TunnelViewMode>(() => getStoredTunnelViewMode());
  const [chainViewMode, setChainViewMode] = useState<TunnelViewMode>(() => getStoredChainViewMode());
  const [activeSection, setActiveSection] = useUrlTab<TunnelSection>({
    values: TUNNEL_SECTIONS,
    defaultValue: "tunnels",
    storageKey: TUNNEL_SECTION_STORAGE_KEY,
  });
  const [linkSearchQuery, setLinkSearchQuery] = useState("");
  const sectionCountsQuery = trpc.tunnels.sectionCounts.useQuery({ search: linkSearchQuery }, {
    enabled: !!user,
    staleTime: 10_000,
    refetchInterval: adaptivePollingInterval(pollingInterval("normal")),
    refetchOnWindowFocus: false,
    placeholderData: previous => previous,
  });
  const [showCreateTypeDialog, setShowCreateTypeDialog] = useState(false);
  const [selectedCreateType, setSelectedCreateType] = useState<LinkCreateType>("chain");
  const [chainCreateForm, setChainCreateForm] = useState<ChainCreateForm>(defaultChainCreateForm);
  const [chainAdvancedOpen, setChainAdvancedOpen] = useState(false);
  const [chainEditRequest, setChainEditRequest] = useState<{ id: number; requestKey: number } | null>(null);
  const [groupCreateRequest, setGroupCreateRequest] = useState<{ mode: TunnelGroupMode; requestKey: number } | null>(null);
  const [deleteTunnel, setDeleteTunnel] = useState<any | null>(null);
  useEffect(() => {
    if (showDialog || showCreateTypeDialog) return;
    nginxCertImportRequestRef.current += 1;
    nginxCertDragDepthRef.current = 0;
    setNginxCertDragActive(false);
  }, [showCreateTypeDialog, showDialog]);
  const tunnelPageRequest = usePersistentPageRequest("forwardx.tunnels.page");
  const tunnelPageFilterKey = linkSearchQuery.trim();
  const previousTunnelPageFilterKey = useRef(tunnelPageFilterKey);
  useEffect(() => {
    if (previousTunnelPageFilterKey.current === tunnelPageFilterKey) return;
    previousTunnelPageFilterKey.current = tunnelPageFilterKey;
    tunnelPageRequest.setPage(1);
  }, [tunnelPageFilterKey, tunnelPageRequest.setPage]);
  const tunnelPageInput = {
    page: tunnelPageRequest.page,
    pageSize: 12,
    search: linkSearchQuery,
  };
  const tunnelPageQuery = trpc.tunnels.listPage.useQuery(tunnelPageInput, {
    enabled: activeSection === "tunnels",
    refetchInterval: adaptivePollingInterval(pollingInterval("active")),
    staleTime: 10_000,
    refetchOnWindowFocus: false,
    placeholderData: (previousData) => previousData,
  });
  const isTunnelGlobeView = activeSection === "tunnels" && viewMode === "globe";
  const tunnelMapQuery = trpc.tunnels.mapItems.useInfiniteQuery({
    limit: 100,
    search: linkSearchQuery,
  }, {
    enabled: isTunnelGlobeView,
    initialCursor: 0,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    staleTime: 10_000,
    refetchOnWindowFocus: false,
    placeholderData: (previousData) => previousData,
  });
  const mapTunnels = useMemo<any[]>(
    () => tunnelMapQuery.data?.pages.flatMap((page) => page.items as any[]) || [],
    [tunnelMapQuery.data?.pages],
  );
  useEffect(() => {
    if (!isTunnelGlobeView || !tunnelMapQuery.hasNextPage || tunnelMapQuery.isFetchingNextPage) return;
    const loadNextPage = () => void tunnelMapQuery.fetchNextPage();
    let idleHandle: number | undefined;
    let timeoutHandle: ReturnType<typeof globalThis.setTimeout> | undefined;
    if ("requestIdleCallback" in window) {
      idleHandle = window.requestIdleCallback(loadNextPage, { timeout: 1_500 });
    } else {
      timeoutHandle = globalThis.setTimeout(loadNextPage, 120);
    }
    return () => {
      if (idleHandle !== undefined && "cancelIdleCallback" in window) window.cancelIdleCallback(idleHandle);
      if (timeoutHandle !== undefined) globalThis.clearTimeout(timeoutHandle);
    };
  }, [isTunnelGlobeView, tunnelMapQuery.fetchNextPage, tunnelMapQuery.hasNextPage, tunnelMapQuery.isFetchingNextPage]);
  const needsFullTunnelList = activeSection !== "tunnels";
  const fullTunnelQuery = trpc.tunnels.options.useQuery(undefined, {
    enabled: needsFullTunnelList,
    refetchInterval: adaptivePollingInterval(pollingInterval("active")),
    staleTime: 10_000,
    refetchOnWindowFocus: false,
  });
  const tunnels = (isTunnelGlobeView
    ? mapTunnels
    : needsFullTunnelList
      ? fullTunnelQuery.data || tunnelPageQuery.data?.items
      : tunnelPageQuery.data?.items) as any[] | undefined;
  const isLoading = isTunnelGlobeView
    ? tunnelMapQuery.isLoading
    : needsFullTunnelList
      ? fullTunnelQuery.isLoading
      : tunnelPageQuery.isLoading;
  const activeForwardGroupMode = activeSection === "ports"
    ? "port"
    : activeSection === "chains"
      ? "chain"
      : activeSection === "groups"
        ? "failover"
        : activeSection === "entries"
          ? "entry"
          : activeSection === "exits"
            ? "exit"
            : null;
  const forwardGroupSummaryQuery = trpc.forwardGroups.listPage.useQuery({
    page: 1,
    pageSize: 1,
    groupMode: activeForwardGroupMode || "failover",
    search: linkSearchQuery,
  }, {
    enabled: activeForwardGroupMode !== null,
    refetchInterval: adaptivePollingInterval(pollingInterval("normal")),
    staleTime: 10_000,
    refetchOnWindowFocus: false,
    placeholderData: (previousData) => previousData,
  });
  const isChainGlobeView = activeSection === "chains" && chainViewMode === "globe";
  const needsFullForwardGroupList = showDialog || showCreateTypeDialog || isChainGlobeView;
  const fullForwardGroupQuery = trpc.forwardGroups.options.useQuery(undefined, {
    enabled: needsFullForwardGroupList,
    refetchInterval: adaptivePollingInterval(pollingInterval("normal")),
    staleTime: 10_000,
    refetchOnWindowFocus: false,
  });
  const relatedTunnelGroups = useMemo<any[]>(() => {
    const source = isTunnelGlobeView
      ? tunnelMapQuery.data?.pages.flatMap((page) => page.relatedGroups as any[]) || []
      : (tunnelPageQuery.data?.relatedGroups || []) as any[];
    return Array.from(new Map(source.map((group: any) => [Number(group.id), group])).values());
  }, [isTunnelGlobeView, tunnelMapQuery.data?.pages, tunnelPageQuery.data?.relatedGroups]);
  const forwardGroups = (fullForwardGroupQuery.data || relatedTunnelGroups) as any[];
  const forwardGroupsLoading = needsFullForwardGroupList
    ? fullForwardGroupQuery.isLoading
    : activeForwardGroupMode !== null
      ? forwardGroupSummaryQuery.isLoading
      : isTunnelGlobeView
        ? tunnelMapQuery.isLoading
        : tunnelPageQuery.isLoading;
  const deleteImpactQuery = trpc.tunnels.deleteImpact.useQuery(
    { id: Number(deleteTunnel?.id || 0) },
    { enabled: !!deleteTunnel },
  );

  useEffect(() => {
    prefetchReactGlobe();
  }, []);

  const forwardProtocolSettings = useMemo(
    () => normalizeForwardProtocolSettings(systemSettings?.forwardProtocols),
    [systemSettings?.forwardProtocols]
  );
  const allowedForwardTypes = useMemo<ForwardType[]>(() => {
    const all = [...FORWARD_TYPES];
    if (!user || user.role === "admin") return all;
    const raw = (user as any).allowedForwardTypes as string | null | undefined;
    if (!raw || !raw.trim()) return all;
    const allowed = new Set(raw.split(",").map((item: string) => item.trim()).filter(Boolean));
    const filtered = all.filter((type) => allowed.has(type));
    return filtered.length > 0 ? filtered : all;
  }, [user]);
  const availableChainForwardTypes = useMemo<ForwardType[]>(
    () => allowedForwardTypes.filter((type) => forwardProtocolSettings[type] !== false),
    [allowedForwardTypes, forwardProtocolSettings]
  );
  const defaultChainForwardType = availableChainForwardTypes[0] || "iptables";
  const nginxTunnelEnabled = useMemo(
    () => forwardProtocolSettings.nginx_stream !== false,
    [forwardProtocolSettings.nginx_stream]
  );
  const tunnelProtocolLabel = (protocolKey: ForwardProtocolKey | null | undefined) => {
    const genericLabel = translateText("该协议");
    if (!protocolKey) return genericLabel;
    if (!nginxTunnelEnabled && protocolKey === "nginx_stream") return genericLabel;
    return FORWARD_PROTOCOL_LABELS[protocolKey] || genericLabel;
  };

  const getTunnelProtocolKey = (tunnel: any | null | undefined): ForwardProtocolKey | null => {
    const mode = String(tunnel?.mode || "").toLowerCase();
    return (TUNNEL_PROTOCOLS as readonly string[]).includes(mode)
      ? mode as ForwardProtocolKey
      : null;
  };
  const isTunnelSupported = (tunnel: any | null | undefined) => {
    const key = getTunnelProtocolKey(tunnel);
    return key !== null && forwardProtocolSettings[key] !== false;
  };
  const enabledGostTunnelModes = useMemo(
    () => gostTunnelModes.filter((mode) => forwardProtocolSettings[mode] !== false),
    [forwardProtocolSettings]
  );
  const enabledNginxTunnelModes = useMemo(
    () => nginxTunnelEnabled ? nginxTunnelModes.filter((mode) => forwardProtocolSettings[mode] !== false) : [],
    [forwardProtocolSettings, nginxTunnelEnabled]
  );
  const resolveDefaultTunnelMode = () => {
    return forwardProtocolSettings.forwardx !== false
      ? "forwardx"
      : (enabledGostTunnelModes[0] || enabledNginxTunnelModes[0] || "forwardx");
  };
  const chainGroups = useMemo(() => (forwardGroups || []).filter((group: any) => normalizeForwardGroupMode(group.groupMode) === "chain"), [forwardGroups]);
  const entryGroups = useMemo(() => (forwardGroups || []).filter((group: any) => normalizeForwardGroupMode(group.groupMode) === "entry"), [forwardGroups]);
  const exitGroups = useMemo(() => (forwardGroups || []).filter((group: any) => normalizeForwardGroupMode(group.groupMode) === "exit"), [forwardGroups]);
  const usableEntryGroups = useMemo(() => entryGroups.filter((group: any) => group.isEnabled && String(group.domain || "").trim()), [entryGroups]);
  const usableExitGroups = useMemo(() => exitGroups.filter((group: any) => group.isEnabled && enabledHostGroupMembers(group).length > 0), [exitGroups]);
  const entryGroupById = useMemo(() => new Map<number, any>(entryGroups.map((group: any) => [Number(group.id), group])), [entryGroups]);
  const exitGroupById = useMemo(() => new Map<number, any>(exitGroups.map((group: any) => [Number(group.id), group])), [exitGroups]);
  const linkAvailabilityIndex = useMemo(() => buildLinkAvailabilityIndex({
    hosts,
    tunnels,
    groups: forwardGroups,
    isTunnelSupported: (tunnel: any) => {
      const key = String(tunnel?.mode || "").toLowerCase();
      return (TUNNEL_PROTOCOLS as readonly string[]).includes(key)
        && forwardProtocolSettings[key as keyof typeof forwardProtocolSettings] !== false;
    },
  }), [forwardGroups, forwardProtocolSettings, hosts, tunnels]);
  const tunnelAvailabilityById = linkAvailabilityIndex.tunnelAvailabilityById;
  const groupAvailabilityById = linkAvailabilityIndex.groupAvailabilityById;
  const isAvailableState = (state: LinkAvailabilityResult | undefined) => !!state?.available;
  const activeCount = useMemo(
    () => (tunnels || []).filter((tunnel: any) => isAvailableState(tunnelAvailabilityById.get(Number(tunnel.id)))).length,
    [tunnelAvailabilityById, tunnels],
  );
  const activeChainCount = useMemo(() => chainGroups.filter((group: any) => isAvailableState(groupAvailabilityById.get(Number(group.id)))).length, [chainGroups, groupAvailabilityById]);
  const entryMembersForGroup = (groupId: number | null | undefined) => {
    const group = groupId ? entryGroupById.get(Number(groupId)) : null;
    return enabledHostGroupMembers(group);
  };
  const exitMembersForGroup = (groupId: number | null | undefined) => {
    const group = groupId ? exitGroupById.get(Number(groupId)) : null;
    return enabledHostGroupMembers(group);
  };
  const primaryEntryHostIdForGroup = (groupId: number | null | undefined) => Number(entryMembersForGroup(groupId)[0]?.hostId || 0) || null;
  const primaryExitHostIdForGroup = (groupId: number | null | undefined) => Number(exitMembersForGroup(groupId)[0]?.hostId || 0) || null;
  const memberHostIdsForGroup = (members: any[]) => members.map((member: any) => Number(member.hostId || 0)).filter((id: number) => id > 0);
  const externalTunnelHostIds = (entryGroupId: number | null | undefined, exitGroupId: number | null | undefined) => [
    ...memberHostIdsForGroup(entryMembersForGroup(entryGroupId)),
    ...memberHostIdsForGroup(exitMembersForGroup(exitGroupId)),
  ];
  const externalChainEntryHostIds = (entryGroupId: number | null | undefined) => memberHostIdsForGroup(entryMembersForGroup(entryGroupId));
  const stripExternalTunnelHosts = (
    hopIds: number[],
    connectHosts: Array<string | null>,
    entryGroupId: number | null | undefined,
    exitGroupId: number | null | undefined,
  ) => {
    const entryIds = new Set(entryMembersForGroup(entryGroupId).map((member: any) => Number(member.hostId || 0)).filter((id: number) => id > 0));
    const exitIds = new Set(exitMembersForGroup(exitGroupId).map((member: any) => Number(member.hostId || 0)).filter((id: number) => id > 0));
    const nextIds: number[] = [];
    const nextConnectHosts: Array<string | null> = [];
    hopIds.forEach((hostId, index) => {
      const id = Number(hostId || 0);
      if (!id || entryIds.has(id) || exitIds.has(id)) return;
      nextIds.push(id);
      nextConnectHosts.push(connectHosts[index] || null);
    });
    return {
      hopHostIds: nextIds,
      hopConnectHosts: normalizeHopConnectHostsForHosts(nextConnectHosts, nextIds, hosts, !!entryGroupId),
    };
  };
  const stripExternalChainHosts = (
    hopIds: number[],
    connectHosts: Array<string | null>,
    entryGroupId: number | null | undefined,
  ) => {
    const entryIds = new Set(externalChainEntryHostIds(entryGroupId));
    const nextIds: number[] = [];
    const nextConnectHosts: Array<string | null> = [];
    hopIds.forEach((hostId, index) => {
      const id = Number(hostId || 0);
      if (!id || entryIds.has(id)) return;
      nextIds.push(id);
      nextConnectHosts.push(connectHosts[index] || null);
    });
    return {
      hopHostIds: nextIds,
      hopConnectHosts: normalizeChainConnectHostsForHosts(nextConnectHosts, nextIds, hosts, !!entryGroupId),
    };
  };
  const applyEntryGroupToTunnelForm = (prev: TunnelForm, entryGroupId: number | null): TunnelForm => {
    const stripped = stripExternalTunnelHosts(prev.hopHostIds, prev.hopConnectHosts, entryGroupId, prev.exitGroupId);
    return {
      ...prev,
      entryGroupId,
      entryHostId: entryGroupId ? (primaryEntryHostIdForGroup(entryGroupId) || prev.entryHostId) : (stripped.hopHostIds[0] ?? null),
      hopHostIds: stripped.hopHostIds,
      hopConnectHosts: stripped.hopConnectHosts,
    };
  };
  const applyEntryGroupToChainCreateForm = (prev: ChainCreateForm, entryGroupId: number | null): ChainCreateForm => {
    const stripped = stripExternalChainHosts(prev.hopHostIds, prev.hopConnectHosts, entryGroupId);
    return {
      ...prev,
      entryGroupId,
      hopHostIds: stripped.hopHostIds,
      hopConnectHosts: stripped.hopConnectHosts,
    };
  };
  const buildActualTunnelRoute = (source: TunnelForm) => {
    const displayRoute = stripExternalTunnelHosts(source.hopHostIds, source.hopConnectHosts, source.entryGroupId, source.exitGroupId);
    const entryGroupHostId = primaryEntryHostIdForGroup(source.entryGroupId);
    const exitGroupHostId = primaryExitHostIdForGroup(source.exitGroupId);
    const actualIds = [
      entryGroupHostId || null,
      ...displayRoute.hopHostIds,
      exitGroupHostId || null,
    ].filter((id): id is number => Number(id || 0) > 0);
    const fallbackIds = actualIds.length > 0 ? actualIds : source.hopHostIds.filter((id) => Number(id || 0) > 0);
    const connectHostByHostId = new Map(displayRoute.hopHostIds.map((hostId, index) => [Number(hostId || 0), displayRoute.hopConnectHosts[index] || null]));
    const exitGroupConnectHost = source.exitGroupId ? String(exitMembersForGroup(source.exitGroupId)[0]?.connectHost || "").trim() || null : null;
    const rawConnectHosts = fallbackIds.map((hostId, index) => {
      if (index === 0) return null;
      if (exitGroupHostId && Number(hostId) === Number(exitGroupHostId)) return exitGroupConnectHost;
      return connectHostByHostId.get(Number(hostId)) || null;
    });
    return {
      hopHostIds: fallbackIds,
      hopConnectHosts: normalizeHopConnectHostsForHosts(rawConnectHosts, fallbackIds, hosts),
    };
  };
  const applyExitGroupToForm = (prev: TunnelForm, exitGroupId: number | null): TunnelForm => {
    if (!exitGroupId) return { ...prev, exitGroupId: null, loadBalanceEnabled: false, loadBalanceExits: [] };
    const members = exitMembersForGroup(exitGroupId);
    if (members.length === 0) return { ...prev, exitGroupId, loadBalanceEnabled: false, loadBalanceExits: [] };
    const primaryExitHostId = Number(members[0]?.hostId || 0);
    const exitGroup = exitGroupById.get(Number(exitGroupId));
    const exitStrategy = normalizeExitGroupStrategy(exitGroup?.exitStrategy);
    const stripped = stripExternalTunnelHosts(prev.hopHostIds, prev.hopConnectHosts, prev.entryGroupId, exitGroupId);
    return {
      ...prev,
      exitGroupId,
      exitHostId: primaryExitHostId || prev.exitHostId,
      hopHostIds: stripped.hopHostIds,
      hopConnectHosts: stripped.hopConnectHosts,
      loadBalanceEnabled: members.length > 1,
      loadBalanceStrategy: exitStrategy,
      loadBalanceExits: members.slice(1).map((member: any) => ({
        hostId: Number(member.hostId || 0) || null,
        connectHost: String(member.connectHost || "").trim(),
      })),
    };
  };
  const normalizedLinkSearchQuery = linkSearchQuery.trim().toLowerCase();
  const isLinkSearchFiltered = normalizedLinkSearchQuery.length > 0;
  const rawTunnelItems = tunnels || [];
  const tunnelItems = useMemo(() => {
    if (!normalizedLinkSearchQuery) return rawTunnelItems;
    return rawTunnelItems.filter((tunnel: any) => tunnelMatchesLinkSearch(
      tunnel,
      normalizedLinkSearchQuery,
      hosts,
      nginxTunnelEnabled,
      entryGroupById,
      exitGroupById,
    ));
  }, [entryGroupById, exitGroupById, hosts, nginxTunnelEnabled, normalizedLinkSearchQuery, rawTunnelItems]);
  const tunnelOrder = useOptimisticSortableOrder({
    items: tunnelItems,
    getId: (tunnel: any) => Number(tunnel.id),
  });
  const orderedTunnelItems = tunnelOrder.items;
  const filteredChainGroups = useMemo(() => {
    if (!normalizedLinkSearchQuery) return chainGroups;
    return chainGroups.filter((group: any) => linkForwardGroupMatchesSearch(group, normalizedLinkSearchQuery, hosts, tunnels, entryGroupById));
  }, [chainGroups, entryGroupById, hosts, normalizedLinkSearchQuery, tunnels]);
  const tunnelPagination = useServerPagination(
    needsFullTunnelList || isTunnelGlobeView ? [] : orderedTunnelItems,
    Number(tunnelPageQuery.data?.totalItems || 0),
    tunnelPageRequest,
    {
      pageSize: 12,
      isReady: !isLoading && !!tunnelPageQuery.data,
    },
  );
  const pagedTunnels = tunnelPagination.items;
  const renderTunnelStatusDot = (tunnel: any, supported = true) => {
    if (!supported) return <span title={translateText("当前转发协议未启用")} className="h-2.5 w-2.5 rounded-full bg-destructive/60" />;
    const state = tunnelAvailabilityById.get(Number(tunnel?.id || 0));
    if (state?.status === "available") return <span title={state.message} className="h-2.5 w-2.5 rounded-full bg-chart-2 shadow-sm shadow-chart-2/50 animate-pulse" />;
    if (state?.status === "degraded" || state?.status === "pending") return <span title={state.message} className="h-2.5 w-2.5 rounded-full bg-amber-400 shadow-sm shadow-amber-400/50" />;
    if (state?.status === "unavailable") return <span title={state.message} className="h-2.5 w-2.5 rounded-full bg-destructive/70 shadow-sm shadow-destructive/40" />;
    return <span title={state?.message || translateText("隧道已停用")} className="h-2.5 w-2.5 rounded-full bg-muted-foreground/30" />;
  };
  const renderReverseTunnelStatus = (tunnel: any, supported: boolean) => {
    if (!isReverseTunnel(tunnel)) return null;
    const status = tunnel.reverseConnectionStatus;
    const statusLabel = status === "connected" ? "已连接" : status === "reconnecting" ? "重连中" : "等待出口连接";
    return (
      <div className="mt-1 flex flex-wrap items-center gap-1.5">
        <Badge variant="outline" className="h-5 px-1.5 text-[11px]">{translateText("反向")}</Badge>
        {supported && tunnel.isEnabled && (
          <span className={cn("text-xs", status === "connected" ? "text-chart-2" : "text-muted-foreground")}>
            {translateText(statusLabel)}
          </span>
        )}
      </div>
    );
  };
  const renderTunnelRoute = (tunnel: any) => {
    const hopIds = getTunnelHopIds(tunnel);
    const entryGroup = Number(tunnel?.entryGroupId || 0) > 0 ? entryGroupById.get(Number(tunnel.entryGroupId)) : null;
    const exitGroup = Number(tunnel?.exitGroupId || 0) > 0 ? exitGroupById.get(Number(tunnel.exitGroupId)) : null;
    const entries = entryGroup ? entryMembersForGroup(entryGroup.id).map((member: any) => Number(member.hostId)) : [hopIds[0]];
    const exits = exitGroup ? exitMembersForGroup(exitGroup.id).map((member: any) => Number(member.hostId)) : [];
    const externalIds = new Set([...entries, ...exits]);
    const relays = hopIds.slice(1, -1).filter((id: number) => !externalIds.has(id));
    const sections = [
      { label: entryGroup ? translateText("入口组") : translateText("入口"), group: entryGroup, names: entries.map((id: number) => tunnelHopHostName(tunnel, id, hosts)) },
      ...(relays.length ? [{ label: translateText("中转"), group: null, names: relays.map((id: number) => tunnelHopHostName(tunnel, id, hosts)) }] : []),
      { label: exitGroup ? translateText("出口组") : translateText("出口"), group: exitGroup, names: exits.length ? exits.map((id: number) => tunnelHopHostName(tunnel, id, hosts)) : getTunnelExitNames(tunnel, hosts) },
    ];
    return <div className="space-y-3">{sections.map(section => <section key={section.label} className="min-w-0 space-y-2 rounded-lg border border-border/50 bg-muted/20 p-3">
      <h3 className="text-xs text-muted-foreground">{section.label}</h3>
      {section.group && <div className="space-y-1 text-sm font-medium [overflow-wrap:anywhere]">
        <p>{section.group.name}</p>
        {section.group.domain && <p className="text-xs font-normal text-muted-foreground">{section.group.domain}</p>}
      </div>}
      <div className="space-y-1.5 text-sm [overflow-wrap:anywhere]">{section.names.map((name: string, index: number) => <p key={index}>{name}</p>)}</div>
    </section>)}</div>;
  };
  const tunnelCardRouteSummary = (tunnel: any) => getTunnelCardRouteSummary(tunnel, hosts,
    entryGroupById.get(Number(tunnel?.entryGroupId))?.name,
    exitGroupById.get(Number(tunnel?.exitGroupId))?.name,
  );
  const resetForm = () => {
    const fallbackMode = resolveDefaultTunnelMode();
    setForm({ ...defaultForm, mode: fallbackMode });
    setTunnelProxyPanelOpen(false);
    setTunnelAdvancedOpen(false);
    setEditingId(null);
    setListenPortExplicit(false);
  };

  const resetChainCreateForm = () => {
    setChainCreateForm({ ...defaultChainCreateForm, forwardType: defaultChainForwardType });
    setChainAdvancedOpen(false);
  };

  const resetTunnelCreateForm = () => {
    resetForm();
    const fallbackMode = resolveDefaultTunnelMode();
    setForm({
      ...defaultForm,
      mode: fallbackMode,
      entryGroupId: null,
      entryHostId: null,
      exitHostId: null,
      hopHostIds: [],
      hopConnectHosts: [],
      loadBalanceEnabled: false,
      loadBalanceExits: [],
      exitGroupId: null,
    });
    setListenPortExplicit(false);
    setTunnelAdvancedOpen(false);
  };

  const openEdit = (tunnel: any) => {
    if (!isTunnelSupported(tunnel)) return;
    const hopHostIds = Array.isArray(tunnel.hopHostIds) && tunnel.hopHostIds.length >= 2
      ? tunnel.hopHostIds
      : [tunnel.entryHostId, tunnel.exitHostId];
    const hopConnectHosts = Array.isArray(tunnel.hopConnectHosts) && tunnel.hopConnectHosts.length >= 2
      ? tunnel.hopConnectHosts
      : [null, tunnel.connectHost || null];
    const loadBalanceExits = Array.isArray(tunnel.loadBalanceExits)
      ? tunnel.loadBalanceExits.map((exit: any) => {
        const hostId = Number(exit.hostId) || null;
        const host = hosts?.find((item: any) => Number(item.id) === Number(hostId));
        const privateAddr = hostPrivateAddress(host);
        const ipv6Addr = hostIpv6Address(host);
        const connectHost = String(exit.connectHost || "").trim();
        return {
          hostId,
          connectHost: (privateAddr && sameAddress(connectHost, privateAddr)) || (ipv6Addr && sameAddress(connectHost, ipv6Addr)) ? connectHost : "",
        };
      }).slice(0, MAX_EXTRA_TUNNEL_EXITS)
      : [];
    const entryGroupId = tunnel.entryGroupId ? Number(tunnel.entryGroupId) : null;
    // A direct exit can intentionally use the same hosts as an exit group.
    // Only the persisted reference determines whether this tunnel uses a group.
    const exitGroupId = Number(tunnel?.exitGroupId || 0) > 0 ? Number(tunnel.exitGroupId) : null;
    const displayRoute = stripExternalTunnelHosts(hopHostIds, hopConnectHosts, entryGroupId, exitGroupId);
    const mode = normalizeTunnelModeForForm(tunnel.mode || "tls");
    const proxySupported = isTunnelProxyProtocolSupported(mode);
    const transportTuningSupported = isTunnelTransportTuningSupported(mode);
    const proxyAnyEnabled = proxySupported && (
      !!tunnel.proxyProtocolReceive ||
      !!tunnel.proxyProtocolSend ||
      !!tunnel.proxyProtocolExitReceive ||
      !!tunnel.proxyProtocolExitSend
    );
    const nextForm: TunnelForm = {
      name: tunnel.name,
      entryGroupId,
      entryHostId: tunnel.entryHostId,
      exitHostId: tunnel.exitHostId,
      hopHostIds: displayRoute.hopHostIds,
      hopConnectHosts: displayRoute.hopConnectHosts,
      mode,
      relayMode: tunnelRelayFailoverSupported(mode) ? normalizeTunnelRelayMode(tunnel.relayMode) : "chain",
      forwardxVersion: normalizeForwardXVersion(tunnel.forwardxVersion),
      wireguardVariant: normalizeWireGuardVariant(tunnel.wireguardVariant),
      connectionDirection: isReverseTunnel(tunnel) ? "reverse" : "forward",
      reverseConnectHost: String(tunnel.reverseConnectHost || ""),
      reverseListenPort: Number(tunnel.reverseListenPort || 0),
      v3Transport: normalizeForwardXV3TransportForForm(tunnel.v3Transport),
      v3Host: String(tunnel.v3Host || ""),
      v3Path: String(tunnel.v3Path || ""),
      v3UserAgent: String(tunnel.v3UserAgent || ""),
      v3ServerName: String(tunnel.v3ServerName || ""),
      v3Multiplex: forwardXV3MultiplexForForm(tunnel.v3Multiplex),
      certDomain: String(tunnel.certDomain || ""),
      certPem: String(tunnel.certPem || ""),
      certKeyPem: String(tunnel.certKeyPem || ""),
      listenPort: isReverseTunnel(tunnel) ? 0 : tunnel.listenPort,
      mimicPort: Number(tunnel.mimicPort || 0),
      rateLimitMbps: Number(tunnel.rateLimitMbps || 0),
      trafficMultiplier: trafficMultiplierToInputValue((tunnel as any).trafficMultiplier),
      networkType: tunnel.networkType === "private" ? "private" : "public",
      connectHost: tunnel.connectHost || "",
      proxyProtocolReceive: proxySupported && !!tunnel.proxyProtocolReceive,
      proxyProtocolSend: proxySupported && !!tunnel.proxyProtocolSend,
      proxyProtocolExitReceive: proxySupported && !!tunnel.proxyProtocolExitReceive,
      proxyProtocolExitSend: proxySupported && !!tunnel.proxyProtocolExitSend,
      proxyProtocolVersion: Number(tunnel.proxyProtocolVersion) === 2 ? 2 : 1,
      tcpFastOpen: transportTuningSupported && !!tunnel.tcpFastOpen,
      udpOverTcp: transportTuningSupported && !!tunnel.udpOverTcp,
      loadBalanceEnabled: exitGroupId ? !!tunnel.loadBalanceEnabled : false,
      loadBalanceStrategy: (["none", "round_robin", "random", "least_conn", "ip_hash", "fallback", "latency"].includes(String(tunnel.loadBalanceStrategy || ""))
        ? tunnel.loadBalanceStrategy
        : "round_robin") as TunnelForm["loadBalanceStrategy"],
      loadBalanceExits: exitGroupId ? loadBalanceExits : [],
      exitGroupId,
      blockHttp: false,
      blockSocks: false,
      blockTls: false,
    };
    setForm(exitGroupId ? applyExitGroupToForm(nextForm, exitGroupId) : nextForm);
    setTunnelProxyPanelOpen(proxyAnyEnabled);
    setTunnelAdvancedOpen(false);
    setEditingId(tunnel.id);
    setListenPortExplicit(false);
    setShowDialog(true);
  };

  const openingMapTunnelIds = useRef(new Set<number>());
  const openMapTunnelEdit = async (tunnel: any) => {
    const tunnelId = Number(tunnel?.id);
    if (!Number.isInteger(tunnelId) || tunnelId <= 0 || openingMapTunnelIds.current.has(tunnelId)) return;
    openingMapTunnelIds.current.add(tunnelId);
    try {
      const fullTunnel = await utils.tunnels.getById.fetch({ id: tunnelId });
      if (!fullTunnel) {
        toast.error(translateText("隧道不存在或当前账号无权访问"));
        return;
      }
      openEdit(fullTunnel);
    } catch (error: any) {
      toast.error(error?.message || translateText("获取隧道详情失败"));
    } finally {
      openingMapTunnelIds.current.delete(tunnelId);
    }
  };

  const createMutation = trpc.tunnels.create.useMutation({
    onSuccess: () => {
      utils.tunnels.sectionCounts.invalidate();
      utils.tunnels.list.invalidate();
      utils.tunnels.options.invalidate();
      utils.tunnels.listPage.invalidate();
      utils.tunnels.mapItems.invalidate();
      setShowDialog(false);
      setShowCreateTypeDialog(false);
      setActiveSection("tunnels");
      resetForm();
      toast.success(translateText("隧道已创建"));
    },
    onError: (e) => toast.error(e.message || translateText("创建失败")),
  });

  useEffect(() => {
    if (availableChainForwardTypes.length === 0) return;
    if (availableChainForwardTypes.includes(chainCreateForm.forwardType)) return;
    setChainCreateForm((prev) => ({ ...prev, forwardType: availableChainForwardTypes[0] }));
  }, [availableChainForwardTypes, chainCreateForm.forwardType]);

  const createChainMutation = trpc.forwardGroups.create.useMutation({
    onSuccess: () => {
      utils.tunnels.sectionCounts.invalidate();
      utils.forwardGroups.options.invalidate();
      utils.rules.list.invalidate();
      setShowCreateTypeDialog(false);
      setActiveSection("chains");
      resetChainCreateForm();
      toast.success(translateText("转发链已创建"));
    },
    onError: (e) => toast.error(e.message || translateText("创建失败")),
  });

  const updateMutation = trpc.tunnels.update.useMutation({
    onSuccess: async (result: any) => {
      void utils.tunnels.sectionCounts.invalidate();
      const updatedTunnel = result?.tunnel;
      const patchTunnelCache = (items: any[] | undefined) => items?.map((tunnel: any) => (
        Number(tunnel.id) === Number(updatedTunnel?.id) ? { ...tunnel, ...updatedTunnel } : tunnel
      ));
      if (updatedTunnel) {
        const cachedTunnels = utils.tunnels.list.getData();
        const cachedAllTunnels = utils.tunnels.listAll.getData();
        if (cachedTunnels) utils.tunnels.list.setData(undefined, patchTunnelCache(cachedTunnels) as any);
        if (cachedAllTunnels) utils.tunnels.listAll.setData(undefined, patchTunnelCache(cachedAllTunnels) as any);
      }
      setShowDialog(false);
      resetForm();
      const syncedRuleCount = Number(result?.syncedRuleCount || 0);
      toast.success(syncedRuleCount > 0 ? translateText("隧道已更新，已同步 {0} 条引用规则", [syncedRuleCount]) : translateText("隧道已更新"));
      await Promise.all([
        utils.tunnels.list.invalidate(),
        utils.tunnels.options.invalidate(),
        utils.tunnels.listPage.invalidate(),
        utils.tunnels.mapItems.invalidate(),
        utils.tunnels.listAll.invalidate(),
        utils.forwardGroups.options.invalidate(),
        utils.forwardGroups.listPage.invalidate(),
        utils.rules.list.invalidate(),
        utils.rules.listPage.invalidate(),
        utils.rules.mapItems.invalidate(),
        utils.rules.listSummary.invalidate(),
        utils.trafficBilling.configs.invalidate(),
        utils.trafficBilling.storeResources.invalidate(),
      ]);
    },
    onError: (e) => toast.error(e.message || translateText("更新失败")),
  });

  const toggleTunnelMutation = trpc.tunnels.update.useMutation({
    onSuccess: async () => {
      await Promise.all([
        utils.tunnels.list.invalidate(),
        utils.tunnels.options.invalidate(),
        utils.tunnels.listPage.invalidate(),
        utils.tunnels.mapItems.invalidate(),
        utils.tunnels.listAll.invalidate(),
        utils.forwardGroups.options.invalidate(),
        utils.forwardGroups.listPage.invalidate(),
        utils.rules.list.invalidate(),
        utils.rules.listPage.invalidate(),
        utils.rules.mapItems.invalidate(),
        utils.rules.listSummary.invalidate(),
        utils.trafficBilling.configs.invalidate(),
        utils.trafficBilling.storeResources.invalidate(),
      ]);
    },
  });

  const renderTunnelEnabledSwitch = (tunnel: any) => {
    const enabled = !!tunnel?.isEnabled;
    return (
      <OptimisticSwitch
        checked={enabled}
        onCheckedChangeAsync={(checked) => toggleTunnelMutation.mutateAsync({ id: tunnel.id, isEnabled: checked })}
        onToggleSuccess={(checked) => toast.success(checked ? translateText("隧道已开启") : translateText("隧道已关闭"))}
        onToggleError={(error) => toast.error(error instanceof Error ? error.message : translateText("切换隧道状态失败"))}
        className="scale-75"
        title={enabled ? translateText("关闭后该隧道将停止下发和转发") : translateText("开启后该隧道将重新下发并恢复转发")}
        aria-label={translateText("{0}隧道 {1}", [enabled ? translateText("停用") : translateText("启用"), tunnel?.name || ""])}
      />
    );
  };

  const deleteMutation = trpc.tunnels.delete.useMutation({
    onSuccess: () => {
      utils.tunnels.sectionCounts.invalidate();
      utils.tunnels.list.invalidate();
      utils.tunnels.options.invalidate();
      utils.tunnels.listPage.invalidate();
      utils.tunnels.mapItems.invalidate();
      utils.rules.list.invalidate();
      setDeleteTunnel(null);
      toast.success(translateText("隧道已删除"));
    },
    onError: (e) => toast.error(e.message || translateText("删除失败")),
  });

  const reorderTunnelsMutation = trpc.tunnels.reorder.useMutation({
    onError: (e) => toast.error(e.message || translateText("排序保存失败")),
  });
  const tunnelReorderPending = reorderTunnelsMutation.isPending;
  const tunnelSortable = useSortableReorder({
    items: pagedTunnels,
    getId: (tunnel: any) => Number(tunnel.id),
    disabled: tunnelPageQuery.isPlaceholderData
      || isLinkSearchFiltered
      || tunnelReorderPending
      || pagedTunnels.length < 2,
    onReorder: (nextTunnels) => {
      const requestId = tunnelOrder.begin(nextTunnels);
      reorderTunnelsMutation.mutate({
        ids: nextTunnels.map((tunnel: any) => Number(tunnel.id)),
        startIndex: (tunnelPagination.currentPage - 1) * tunnelPagination.pageSize,
      }, {
        onError: () => tunnelOrder.release(requestId),
        onSettled: () => tunnelOrder.resync(requestId, () => Promise.all([
          utils.tunnels.list.invalidate(),
          utils.tunnels.options.invalidate(),
          utils.tunnels.listPage.invalidate(),
          utils.tunnels.mapItems.invalidate(),
        ])),
      });
    },
  });

  const handleSubmit = () => {
    const selectedExitMembers = form.exitGroupId ? exitMembersForGroup(form.exitGroupId) : [];
    const selectedEntryMembers = form.entryGroupId ? entryMembersForGroup(form.entryGroupId) : [];
    if (form.entryGroupId && selectedEntryMembers.length === 0) {
      toast.error(translateText("请选择可用的入口组"));
      return;
    }
    if (form.exitGroupId && selectedExitMembers.length === 0) {
      toast.error(translateText("请选择可用的出口组"));
      return;
    }
    const submitForm = form.exitGroupId ? applyExitGroupToForm(form, form.exitGroupId) : form;
    const actualRoute = buildActualTunnelRoute(submitForm);
    if (!submitForm.name || actualRoute.hopHostIds.length < 2) {
      toast.error(translateText("请填写隧道名称并至少选择入口主机和出口组"));
      return;
    }
    if (actualRoute.hopHostIds.length > MAX_TUNNEL_HOPS) {
      toast.error(translateText("多级隧道最多支持 {0} 级", [MAX_TUNNEL_HOPS]));
      return;
    }
    const orderedHopHostIds = [...actualRoute.hopHostIds];
    const orderedHopConnectHosts = [...actualRoute.hopConnectHosts];
    const reverse = isReverseTunnel(submitForm);
    const entryHostId = orderedHopHostIds[0] || 0;
    const exitHostId = orderedHopHostIds[orderedHopHostIds.length - 1] || 0;
    if (!entryHostId || !exitHostId || entryHostId === exitHostId) {
      toast.error(translateText("请确保入口与出口主机有效且不同"));
      return;
    }
    if (new Set(orderedHopHostIds).size !== orderedHopHostIds.length) {
      toast.error(translateText("主机链路中的主机不能重复"));
      return;
    }
    if (reverse && (submitForm.entryGroupId || submitForm.exitGroupId || orderedHopHostIds.length !== 2 || submitForm.loadBalanceEnabled)) {
      toast.error(translateText("反向隧道仅支持单入口和单出口"));
      return;
    }
    if (reverse && (!isValidPort(submitForm.reverseListenPort, true)
      || (submitForm.reverseConnectHost.trim() && !isValidConnectHost(submitForm.reverseConnectHost.trim())))) {
      toast.error(translateText("请检查入口连接地址和隧道端口"));
      return;
    }
    if (!reverse && !isValidPort(submitForm.listenPort, true)) {
      toast.error(translateText("出口监听端口必须为 0 或 1-65535，0 表示自动分配"));
      return;
    }
    const certDomain = String(submitForm.certDomain || "").trim();
    const certPem = normalizePemText(submitForm.certPem);
    const certKeyPem = normalizePemText(submitForm.certKeyPem);
    if (isNginxTunnelModeValue(submitForm.mode) && certDomain && !isValidConnectHost(certDomain)) {
      toast.error(translateText("证书域名格式无效"));
      return;
    }
    if (isNginxTunnelModeValue(submitForm.mode) && ((certPem && !certKeyPem) || (!certPem && certKeyPem))) {
      toast.error(translateText("Nginx 自定义证书和私钥需要同时填写"));
      return;
    }
    const rateLimitMbps = Number(submitForm.rateLimitMbps) || 0;
    if (!Number.isInteger(rateLimitMbps) || rateLimitMbps < 0 || rateLimitMbps > 1_000_000) {
      toast.error(translateText("隧道限速必须为 0 或正整数 Mbps，0 表示不限速"));
      return;
    }
    const trafficMultiplierValue = Number(submitForm.trafficMultiplier);
    if (!Number.isFinite(trafficMultiplierValue) || trafficMultiplierValue < 0.01 || trafficMultiplierValue > 50) {
      toast.error(translateText("流量倍率必须在 0.01 - 50 之间"));
      return;
    }
    const trafficMultiplier = trafficMultiplierFromInput(trafficMultiplierValue);
    const forwardxVersion = submitForm.mode === "forwardx" ? submitForm.forwardxVersion : "v1";
    if (!isTunnelSupported(submitForm)) {
      toast.error(unsupportedProtocolTitle);
      return;
    }
    let hasPrivateHop = false;
    for (let i = 1; i < orderedHopConnectHosts.length; i++) {
      const value = String(orderedHopConnectHosts[i] || "").trim();
      if (value && !isValidConnectHost(value)) {
        toast.error(translateText("第 {0} 跳指定地址格式无效", [i + 1]));
        return;
      }
      if (!value) continue;
      const hopHostId = Number(orderedHopHostIds[i] || 0);
      const hopHost = hosts?.find((h: any) => Number(h.id) === hopHostId);
      const privateAddr = hostPrivateAddress(hopHost);
      if (privateAddr && sameAddress(value, privateAddr)) {
        hasPrivateHop = true;
        continue;
      }
      const ipv6Addr = hostIpv6Address(hopHost);
      if (ipv6Addr && sameAddress(value, ipv6Addr)) continue;
      const publicAddr = hostPublicAddress(hopHost);
      if (publicAddr && sameAddress(value, publicAddr)) continue;
      toast.error(translateText("第 {0} 跳只能使用入口地址、内网IP或IPv6地址", [i + 1]));
      return;
    }
    const isMultiHopTunnel = orderedHopHostIds.length >= 3;
    const exitHost = hosts?.find((h: any) => Number(h.id) === exitHostId);
    const exitPrivateAddr = hostPrivateAddress(exitHost);
    const exitIpv6Addr = hostIpv6Address(exitHost);
    const regularConnectHost = String(orderedHopConnectHosts[1] || "").trim();
    const regularPrivateConnectHost = !isMultiHopTunnel && exitPrivateAddr && regularConnectHost === exitPrivateAddr
      ? exitPrivateAddr
      : null;
    const regularIpv6ConnectHost = !isMultiHopTunnel && exitIpv6Addr && regularConnectHost === exitIpv6Addr
      ? exitIpv6Addr
      : null;
    const loadBalanceExits = submitForm.loadBalanceExits
      .map((exit) => ({ hostId: Number(exit.hostId || 0), connectHost: String(exit.connectHost || "").trim() }))
      .filter((exit) => exit.hostId > 0 || exit.connectHost);
    const loadBalanceEnabled = !!submitForm.loadBalanceEnabled && loadBalanceExits.length > 0;
    if (loadBalanceEnabled) {
      if (loadBalanceExits.length > MAX_EXTRA_TUNNEL_EXITS) {
        toast.error(translateText("最多额外添加 {0} 个出口", [MAX_EXTRA_TUNNEL_EXITS]));
        return;
      }
      const usedExitIds = new Set<number>(orderedHopHostIds.map((id) => Number(id)).filter((id) => id > 0));
      for (const exit of loadBalanceExits) {
        if (!exit.hostId) {
          toast.error(translateText("出口组包含无效出口 Agent"));
          return;
        }
        if (usedExitIds.has(exit.hostId)) {
          toast.error(translateText("出口组成员不能与主机链路中的主机重复"));
          return;
        }
        usedExitIds.add(exit.hostId);
        const exitHost = hosts?.find((h: any) => Number(h.id) === exit.hostId);
        if (exit.connectHost && !normalizeConnectHostForHost(exit.connectHost, exitHost, null)) {
          toast.error(translateText("出口组连接地址只能使用内网IP或IPv6地址"));
          return;
        }
        if (exit.connectHost && !isValidConnectHost(exit.connectHost)) {
          toast.error(translateText("出口组连接地址格式无效"));
          return;
        }
      }
    }
    const proxySupported = isTunnelProxyProtocolSupported(submitForm.mode);
    const proxyAnyEnabled = proxySupported && (
      submitForm.proxyProtocolReceive ||
      submitForm.proxyProtocolSend ||
      submitForm.proxyProtocolExitReceive ||
      submitForm.proxyProtocolExitSend
    );
    const transportTuningSupported = isTunnelTransportTuningSupported(submitForm.mode);
    // V3 options are only sent for ForwardX tunnels; the API clears the
    // persisted columns when the tunnel is not a v3 ForwardX tunnel.
    const forwardXV3Fields = submitForm.mode === "forwardx"
      ? forwardxVersion === "v3"
        ? {
          v3Transport: submitForm.v3Transport,
          v3Host: submitForm.v3Host.trim() || null,
          v3Path: submitForm.v3Path.trim() || null,
          v3UserAgent: submitForm.v3UserAgent.trim() || null,
          v3ServerName: submitForm.v3Transport === "tls" ? (submitForm.v3ServerName.trim() || null) : null,
          v3Multiplex: submitForm.v3Multiplex,
        }
        : {
          v3Transport: null,
          v3Host: null,
          v3Path: null,
          v3UserAgent: null,
          v3ServerName: null,
          v3Multiplex: null,
        }
      : {};
    if (forwardxVersion === "v3" && submitForm.mode === "forwardx") {
      if (!submitForm.v3Transport) {
        toast.error(translateText("V3 隧道必须选择 http、ws 或 tls 传输方式"));
        return;
      }
      if (/[\s\0]/.test(submitForm.v3Host.trim()) || /[\s\0]/.test(submitForm.v3Path.trim())) {
        toast.error(translateText("V3 Host 和路径不能包含空白字符"));
        return;
      }
      if (submitForm.v3Transport === "tls" && /[\s\0]/.test(submitForm.v3ServerName.trim())) {
        toast.error(translateText("TLS SNI 服务器名称不能包含空白字符"));
        return;
      }
    }
    const payload: any = {
      name: submitForm.name,
      mode: normalizeTunnelModeForForm(submitForm.mode),
      relayMode: orderedHopHostIds.length >= 4 && tunnelRelayFailoverSupported(submitForm.mode)
        ? submitForm.relayMode
        : "chain",
      forwardxVersion,
      wireguardVariant: forwardxVersion === "v2" ? submitForm.wireguardVariant : "standard" as const,
      ...forwardXV3Fields,
      certDomain: isNginxTunnelModeValue(submitForm.mode) ? certDomain || null : null,
      certPem: isNginxTunnelModeValue(submitForm.mode) ? certPem || null : null,
      certKeyPem: isNginxTunnelModeValue(submitForm.mode) ? certKeyPem || null : null,
      connectionDirection: submitForm.connectionDirection,
      ...(reverse ? {
        reverseConnectHost: submitForm.reverseConnectHost.trim() || null,
        reverseListenPort: submitForm.reverseListenPort,
      } : { listenPort: submitForm.listenPort }),
      mimicPort: !reverse && transportTuningSupported && (submitForm.udpOverTcp || submitForm.forwardxVersion === "v2") ? submitForm.mimicPort : 0,
      rateLimitMbps,
      trafficMultiplier,
      networkType: reverse ? "public" : isMultiHopTunnel
        ? (hasPrivateHop ? "private" : "public")
        : (regularPrivateConnectHost ? "private" : "public"),
      connectHost: reverse || isMultiHopTunnel ? null : (regularPrivateConnectHost || regularIpv6ConnectHost),
      proxyProtocolReceive: proxySupported && submitForm.proxyProtocolReceive,
      proxyProtocolSend: proxySupported && submitForm.proxyProtocolSend,
      proxyProtocolExitReceive: proxySupported && submitForm.proxyProtocolExitReceive,
      proxyProtocolExitSend: proxySupported && submitForm.proxyProtocolExitSend,
      proxyProtocolVersion: proxyAnyEnabled ? submitForm.proxyProtocolVersion : 1,
      tcpFastOpen: transportTuningSupported && submitForm.tcpFastOpen,
      udpOverTcp: !reverse && transportTuningSupported && submitForm.udpOverTcp,
      entryGroupId: submitForm.entryGroupId || null,
      exitGroupId: submitForm.exitGroupId || null,
      entryHostId,
      exitHostId,
      hopHostIds: orderedHopHostIds,
      hopConnectHosts: orderedHopConnectHosts.map((value) => {
        const text = String(value || "").trim();
        return text ? text : null;
      }),
      loadBalanceEnabled,
      loadBalanceStrategy: loadBalanceEnabled ? submitForm.loadBalanceStrategy : "round_robin",
      loadBalanceExits: loadBalanceEnabled
        ? loadBalanceExits.map((exit) => ({
          hostId: exit.hostId,
          connectHost: exit.connectHost || null,
        }))
        : [],
      listenPortExplicit: !reverse && (editingId ? listenPortExplicit : true),
    };
    if (editingId) updateMutation.mutate({ id: editingId, ...payload });
    else createMutation.mutate(payload);
  };

  const handleChainCreateSubmit = () => {
    const name = chainCreateForm.name.trim();
    const minChainHops = chainCreateForm.entryGroupId ? 1 : 2;
    if (!name || chainCreateForm.hopHostIds.length < minChainHops) {
      toast.error(chainCreateForm.entryGroupId ? translateText("请填写转发链名称并至少选择一台主机") : translateText("请填写转发链名称并至少选择两台主机"));
      return;
    }
    if (chainCreateForm.hopHostIds.length > MAX_FORWARD_GROUP_MEMBERS) {
      toast.error(translateText("转发链最多支持 {0} 台主机", [MAX_FORWARD_GROUP_MEMBERS]));
      return;
    }
    const normalizedConnectHosts = normalizeChainConnectHostsForHosts(
      chainCreateForm.hopConnectHosts,
      chainCreateForm.hopHostIds,
      hosts,
      !!chainCreateForm.entryGroupId,
    );
    const trafficMultiplierValue = Number(chainCreateForm.trafficMultiplier);
    if (!Number.isFinite(trafficMultiplierValue) || trafficMultiplierValue < 0.01 || trafficMultiplierValue > 50) {
      toast.error(translateText("流量倍率必须在 0.01 - 50 之间"));
      return;
    }
    const trafficMultiplier = trafficMultiplierFromInput(trafficMultiplierValue);
    if (!availableChainForwardTypes.includes(chainCreateForm.forwardType)) {
      toast.error(translateText("请选择可用的转发工具"));
      return;
    }
    const chainProxyProtocolSupported = chainCreateForm.forwardType === "gost" || chainCreateForm.forwardType === "realm";
    createChainMutation.mutate({
      name,
      entryGroupId: chainCreateForm.entryGroupId || null,
      groupMode: "chain",
      groupType: "host",
      forwardType: chainCreateForm.forwardType,
      proxyProtocolReceive: chainProxyProtocolSupported && chainCreateForm.proxyProtocolReceive,
      proxyProtocolSend: chainProxyProtocolSupported && chainCreateForm.proxyProtocolSend,
      proxyProtocolVersion: chainProxyProtocolSupported && Number(chainCreateForm.proxyProtocolVersion) === 2 ? 2 : 1,
      // Realm 2.9.x removed its legacy fast_open/zero_copy options.
      tcpFastOpen: false,
      zeroCopy: false,
      domain: null,
      recordType: "A",
      failoverSeconds: 60,
      recoverSeconds: 120,
      trafficMultiplier,
      autoFailback: true,
      isEnabled: chainCreateForm.isEnabled,
      members: chainCreateForm.hopHostIds.map((hostId, index) => ({
        memberType: "host",
        hostId,
        tunnelId: null,
        connectHost: normalizedConnectHosts[index] || null,
        isEnabled: true,
        priority: index,
      })),
    });
  };

  const isPending = createMutation.isPending || updateMutation.isPending;
  const isCreateTypePending = selectedCreateType === "chain" ? createChainMutation.isPending : createMutation.isPending;
  const gostRuntimeDisabled = enabledGostTunnelModes.length === 0;
  const forwardxRuntimeDisabled = forwardProtocolSettings.forwardx === false;
  const setChainForwardType = (forwardType: ForwardType) => {
    const proxySupported = forwardType === "gost" || forwardType === "realm";
    setChainCreateForm((prev) => ({
      ...prev,
      forwardType,
      proxyProtocolReceive: proxySupported ? prev.proxyProtocolReceive : false,
      proxyProtocolSend: proxySupported ? prev.proxyProtocolSend : false,
      proxyProtocolVersion: proxySupported ? prev.proxyProtocolVersion : 1,
      tcpFastOpen: false,
      zeroCopy: false,
    }));
  };
  const setTunnelMode = (mode: TunnelForm["mode"]) => {
    const nextMode = normalizeTunnelModeForForm(mode);
    const proxySupported = isTunnelProxyProtocolSupported(nextMode);
    const transportTuningSupported = isTunnelTransportTuningSupported(nextMode);
    if (!proxySupported) setTunnelProxyPanelOpen(false);
    setForm((prev) => ({
      ...prev,
      mode: nextMode,
      connectionDirection: supportsReverseTunnel(nextMode, prev.forwardxVersion) ? prev.connectionDirection : "forward",
      relayMode: tunnelRelayFailoverSupported(nextMode) ? prev.relayMode : "chain",
      proxyProtocolReceive: proxySupported ? prev.proxyProtocolReceive : false,
      proxyProtocolSend: proxySupported ? prev.proxyProtocolSend : false,
      proxyProtocolExitReceive: proxySupported ? prev.proxyProtocolExitReceive : false,
      proxyProtocolExitSend: proxySupported ? prev.proxyProtocolExitSend : false,
      proxyProtocolVersion: proxySupported ? prev.proxyProtocolVersion : 1,
      tcpFastOpen: transportTuningSupported ? prev.tcpFastOpen : false,
      udpOverTcp: transportTuningSupported ? prev.udpOverTcp : false,
    }));
  };
  const importNginxPemFiles = async (files: readonly File[]) => {
    if (files.length === 0) return;
    const requestId = ++nginxCertImportRequestRef.current;
    try {
      if (files.length > MAX_NGINX_PEM_FILES) throw new Error(translateText("一次最多选择一个证书链文件和一个私钥文件"));
      const totalBytes = files.reduce((total, file) => total + file.size, 0);
      if (totalBytes > MAX_NGINX_PEM_UPLOAD_BYTES) throw new Error(translateText("所选文件总大小不能超过 128KB"));
      const parsed = parseNginxPemFiles(await Promise.all(files.map(async (file) => ({
        name: file.name,
        content: await file.text(),
      }))));
      if (requestId !== nginxCertImportRequestRef.current) return;
      setForm((current) => ({
        ...current,
        certPem: parsed.certPem ?? current.certPem,
        certKeyPem: parsed.certKeyPem ?? current.certKeyPem,
      }));
      if (parsed.certPem && parsed.certKeyPem) {
        toast.success(parsed.certificateCount > 1 ? translateText("已读取 {0} 张证书和私钥", [parsed.certificateCount]) : translateText("已读取证书和私钥"));
      } else if (parsed.certPem) {
        toast.success(parsed.certificateCount > 1 ? translateText("已读取 {0} 张证书", [parsed.certificateCount]) : translateText("已读取证书"));
      } else {
        toast.success(translateText("已读取私钥"));
      }
    } catch (error: any) {
      if (requestId !== nginxCertImportRequestRef.current) return;
      toast.error(error?.message || translateText("读取证书文件失败"));
    }
  };
  const nginxCertDragHasFiles = (event: DragEvent<HTMLDivElement>) => (
    Array.from(event.dataTransfer.types).some((type) => type.toLowerCase() === "files")
    || Array.from(event.dataTransfer.items).some((item) => item.kind === "file")
    || event.dataTransfer.files.length > 0
  );
  const handleNginxCertDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (!nginxCertDragHasFiles(event)) return;
    event.preventDefault();
    event.stopPropagation();
    nginxCertDragDepthRef.current += 1;
    setNginxCertDragActive(true);
  };
  const handleNginxCertDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!nginxCertDragHasFiles(event)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "copy";
  };
  const handleNginxCertDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (nginxCertDragDepthRef.current === 0) return;
    event.preventDefault();
    event.stopPropagation();
    nginxCertDragDepthRef.current = Math.max(0, nginxCertDragDepthRef.current - 1);
    if (nginxCertDragDepthRef.current === 0) setNginxCertDragActive(false);
  };
  const handleNginxCertDrop = (event: DragEvent<HTMLDivElement>) => {
    const files = Array.from(event.dataTransfer.files);
    if (!nginxCertDragHasFiles(event) && nginxCertDragDepthRef.current === 0) return;
    event.preventDefault();
    event.stopPropagation();
    nginxCertDragDepthRef.current = 0;
    setNginxCertDragActive(false);
    void importNginxPemFiles(files);
  };
  const renderNginxCertFields = () => (
    <div
      className={cn(
        "space-y-3 rounded-lg border border-border/60 bg-muted/20 p-3 transition-colors",
        nginxCertDragActive && "border-primary bg-primary/5 ring-2 ring-primary/15",
      )}
      onDragEnter={handleNginxCertDragEnter}
      onDragOver={handleNginxCertDragOver}
      onDragLeave={handleNginxCertDragLeave}
      onDrop={handleNginxCertDrop}
    >
      <div className="space-y-2">
        <Label>{translateText("证书域名 / SNI")}</Label>
        <Input value={form.certDomain} onChange={(e) => setForm({ ...form, certDomain: e.target.value })} placeholder="example.com" />
      </div>
      <input
        ref={nginxCertFileInputRef}
        type="file"
        accept=".pem,.crt,.cer,.key,application/x-pem-file"
        multiple
        className="hidden"
        onChange={(event) => {
          const files = Array.from(event.target.files || []);
          event.target.value = "";
          void importNginxPemFiles(files);
        }}
      />
      <button
        type="button"
        className={cn(
          "flex min-h-16 w-full items-center gap-3 rounded-md border border-dashed border-border/70 bg-background/60 px-3 py-2.5 text-left transition-colors hover:border-primary/50 hover:bg-primary/[0.03] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          nginxCertDragActive && "border-primary bg-primary/10",
        )}
        onClick={() => nginxCertFileInputRef.current?.click()}
      >
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-border/60 bg-muted/40 text-muted-foreground">
          <Upload className="h-4 w-4" />
        </span>
        <span className="min-w-0">
          <span className="block text-sm font-medium">{nginxCertDragActive ? translateText("松开以读取证书文件") : translateText("拖放或选择证书文件")}</span>
          <span className="mt-0.5 block text-xs text-muted-foreground">{translateText("支持 PEM 编码的 .pem、.crt、.cer、.key；证书链与私钥可同时选择")}</span>
        </span>
      </button>
      <div className="grid gap-3 lg:grid-cols-2">
        <div className="space-y-2">
          <Label>{translateText("自定义证书 PEM")}</Label>
          <Textarea
            value={form.certPem}
            onChange={(e) => setForm({ ...form, certPem: e.target.value })}
            placeholder={"-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----"}
            className="min-h-[132px] font-mono text-xs"
          />
        </div>
        <div className="space-y-2">
          <Label>{translateText("私钥 PEM")}</Label>
          <Textarea
            value={form.certKeyPem}
            onChange={(e) => setForm({ ...form, certKeyPem: e.target.value })}
            placeholder={"-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----"}
            className="min-h-[132px] font-mono text-xs"
          />
        </div>
      </div>
      <p className="text-xs text-muted-foreground">{translateText("证书和私钥必须同时填写。填写后 TCP 使用 TLS，UDP 仍使用 Stream 转发。")}</p>
    </div>
  );
  const renderChainRuntimeOptions = () => {
    const proxySupported = chainCreateForm.forwardType === "gost" || chainCreateForm.forwardType === "realm";
    const advancedConfigured = proxySupported
      && (chainCreateForm.proxyProtocolReceive || chainCreateForm.proxyProtocolSend);
    return (
      <div className="rounded-lg border border-border/60 bg-muted/20">
        <button
          type="button"
          aria-expanded={chainAdvancedOpen}
          className="flex w-full items-center justify-between gap-3 px-3 py-2.5 text-left"
          onClick={() => setChainAdvancedOpen((open) => !open)}
        >
          <div className="min-w-0">
            <div className="text-sm font-medium">{translateText("高级设置")}</div>
            <div className="hidden text-xs text-muted-foreground sm:block">PROXY Protocol</div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Badge variant={advancedConfigured ? "secondary" : "outline"} className="h-5 px-1.5 text-[11px] font-normal">
              {advancedConfigured ? translateText("已配置") : translateText("可选")}
            </Badge>
            <ChevronRight className={`h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-200 ${chainAdvancedOpen ? "rotate-90" : ""}`} />
          </div>
        </button>
        {chainAdvancedOpen && (
          <div className="space-y-3 border-t border-border/45 px-3 pb-3 pt-2">
            <div className="space-y-2">
              <div className="flex min-w-0 items-center justify-between gap-3">
                <Label className="text-sm">PROXY Protocol</Label>
                <Select
                  value={String(chainCreateForm.proxyProtocolVersion)}
                  disabled={!proxySupported}
                  onValueChange={(value) => setChainCreateForm((prev) => ({ ...prev, proxyProtocolVersion: Number(value) === 2 ? 2 : 1 }))}
                >
                  <SelectTrigger className="h-8 w-24"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="1">V1</SelectItem>
                    <SelectItem value="2">V2</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="grid min-w-0 grid-cols-2 gap-2 [&>*]:min-w-0 [&_button]:shrink-0">
                <label className="flex min-h-10 items-center justify-between gap-2 rounded-md border border-border/50 bg-background/60 px-2.5 py-2" title={!proxySupported ? translateText("仅 GOST 和 Realm 支持") : undefined}>
                  <span className="min-w-0 text-sm">{translateText("接收 PROXY")}</span>
                  <Switch
                    checked={proxySupported && chainCreateForm.proxyProtocolReceive}
                    disabled={!proxySupported}
                    onCheckedChange={(proxyProtocolReceive) => setChainCreateForm((prev) => ({ ...prev, proxyProtocolReceive }))}
                  />
                </label>
                <label className="flex min-h-10 items-center justify-between gap-2 rounded-md border border-border/50 bg-background/60 px-2.5 py-2" title={!proxySupported ? translateText("仅 GOST 和 Realm 支持") : undefined}>
                  <span className="min-w-0 text-sm">{translateText("发送 PROXY")}</span>
                  <Switch
                    checked={proxySupported && chainCreateForm.proxyProtocolSend}
                    disabled={!proxySupported}
                    onCheckedChange={(proxyProtocolSend) => setChainCreateForm((prev) => ({ ...prev, proxyProtocolSend }))}
                  />
                </label>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  };
  const renderTunnelDirection = () => {
    if (user?.role !== "admin" || !supportsReverseTunnel(form.mode, form.forwardxVersion)) return null;
    const v2 = form.mode === "forwardx" && form.forwardxVersion === "v2";
    const incompatibleTopology = !!(form.entryGroupId || form.exitGroupId || form.hopHostIds.length > 2 || form.loadBalanceEnabled);
    const reverse = isReverseTunnel(form);
    const entry = hosts?.find((host: any) => Number(host.id) === Number(form.entryHostId));
    return (
      <div className="space-y-2">
        <div className={v2 ? "grid grid-cols-2 gap-3" : undefined}>
          <div className="min-w-0 space-y-2">
            <Label htmlFor="tunnel-direction">{translateText("连接方向")}</Label>
            <Select value={form.connectionDirection} onValueChange={(value: "forward" | "reverse") => {
              setForm((prev) => ({
                ...prev,
                connectionDirection: value,
                udpOverTcp: value === "reverse" ? false : prev.udpOverTcp,
              }));
            }}>
              <SelectTrigger id="tunnel-direction">
                <SelectValue>
                  <span className="block truncate sm:hidden">{reverse ? translateText("反向") : translateText("正向")}</span>
                  <span className="hidden truncate sm:block">
                    {reverse ? translateText("反向 · 出口主动连接入口") : translateText("正向 · 入口主动连接出口")}
                  </span>
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="forward">{translateText("正向 · 入口主动连接出口")}</SelectItem>
                <SelectItem value="reverse" disabled={incompatibleTopology}>{translateText("反向 · 出口主动连接入口")}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {v2 && (
            <div className="min-w-0 space-y-2">
              <Label htmlFor="tunnel-wireguard-variant">{translateText("WireGuard 版本")}</Label>
              <Select value={form.wireguardVariant} onValueChange={(value: WireGuardVariant) => {
                setForm((prev) => ({ ...prev, wireguardVariant: value }));
              }}>
                <SelectTrigger id="tunnel-wireguard-variant">
                  <SelectValue>
                    {form.wireguardVariant === "forwardxwg" ? "ForwardxWG" : translateText("WireGuard 原版")}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="standard">{translateText("WireGuard 原版")}</SelectItem>
                  <SelectItem value="forwardxwg">{translateText("ForwardxWG 混淆版")}</SelectItem>
                </SelectContent>
              </Select>
            </div>
          )}
        </div>
        {v2 && form.wireguardVariant === "forwardxwg" && (
          <p className="text-xs text-muted-foreground">{translateText("ForwardxWG 需要链路内所有节点运行 Agent 2.2.217 或更高版本")}</p>
        )}
        {incompatibleTopology && <p className="text-xs text-muted-foreground">{translateText("反向隧道仅支持单入口和单出口")}</p>}
        {reverse && (
          <>
            <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_10rem]">
              <label className="space-y-2">
                <Label asChild><span>{translateText("入口连接地址")}</span></Label>
                <Input
                  value={form.reverseConnectHost}
                  onChange={(event) => setForm((prev) => ({ ...prev, reverseConnectHost: event.target.value }))}
                  placeholder={String(entry?.entryIp || entry?.ipv4 || entry?.ipv6 || entry?.ip || translateText("默认连接地址"))}
                />
              </label>
              <label className="space-y-2">
                <Label asChild><span>{translateText("入口隧道端口")}</span></Label>
                <Input
                  type="number" min={0} max={65535} step={1}
                  value={form.reverseListenPort || ""}
                  onChange={(event) => setForm((prev) => ({ ...prev, reverseListenPort: Number(event.target.value) || 0 }))}
                  placeholder={translateText("自动分配")}
                />
              </label>
            </div>
            <p className="text-xs text-muted-foreground">{translateText("出口 Agent 会主动连接入口。用户仍访问入口的业务端口")}</p>
            <p className="text-xs text-muted-foreground">
              {form.mode === "tls"
                ? translateText("在入口放行隧道 TCP 端口")
                : translateText("在入口放行隧道 UDP 端口")}
            </p>
          </>
        )}
      </div>
    );
  };
  const renderForwardXVersionOptions = () => {
    if (form.mode !== "forwardx") return null;
    const versions = [
      { value: "v1", label: "V1", transport: "AES-GCM", icon: ShieldCheck, description: translateText("FXP 认证加密传输，兼容现有链路") },
      { value: "v2", label: "V2", transport: "WireGuard", icon: Network, description: translateText("内置 UDP 通道（无需安装系统 WireGuard）") },
      { value: "v3", label: "V3", transport: "HTTP/WS/TLS", icon: Globe, description: translateText("伪装为常规 HTTP、WebSocket 或 TLS 流量") },
    ] as const;
    return (
      <>
        <div className="min-w-0 space-y-2">
          <Label>{translateText("隧道版本")}</Label>
          <div className={`${segmentedControlClassName} grid min-w-0 grid-cols-3 gap-1`}>
            {versions.map(({ value, label, transport, icon: Icon, description }) => {
              const active = form.forwardxVersion === value;
              return (
                <button
                  key={value}
                  type="button"
                  aria-pressed={active}
                  className={segmentedOptionClassName(active, false, "h-10 gap-1.5 px-2 sm:h-auto sm:min-h-16 sm:items-start sm:justify-start sm:gap-2 sm:px-3 sm:py-2 sm:text-left")}
                  onClick={() => setForm((prev) => ({
                    ...prev,
                    forwardxVersion: value,
                    connectionDirection: value === "v2" ? prev.connectionDirection : "forward",
                    mimicPort: value === "v1" && !prev.udpOverTcp ? 0 : prev.mimicPort,
                  }))}
                >
                  <Icon aria-hidden="true" className={segmentedIconClassName(active, "sm:mt-0.5")} />
                  <span className="min-w-0">
                    <span className="block break-words text-sm font-medium">{label}<span className="hidden sm:inline"> {transport}</span></span>
                    <span className="mt-0.5 hidden whitespace-normal break-words text-[11px] font-normal leading-4 text-muted-foreground sm:block">{description}</span>
                  </span>
                </button>
              );
            })}
          </div>
        </div>
        {renderTunnelDirection()}
        {form.forwardxVersion === "v2" && !isReverseTunnel(form) && (
          <div className="space-y-2">
            <Label>{translateText("WireGuard UDP 端口")}</Label>
            <Input
              type="number"
              min={1}
              max={65535}
              inputMode="numeric"
              value={form.mimicPort > 0 ? form.mimicPort : ""}
              placeholder={translateText("自动分配")}
              onChange={(event) => {
                const value = event.target.value;
                setForm((prev) => ({ ...prev, mimicPort: value === "" ? 0 : Number.parseInt(value, 10) || 0 }));
              }}
            />
          </div>
        )}
        {form.forwardxVersion === "v3" && (
          <div className="space-y-2">
            <Label>{translateText("V3 外层传输")}</Label>
            <Select
              value={form.v3Transport}
              onValueChange={(value) => setForm((prev) => ({
                ...prev,
                v3Transport: normalizeForwardXV3TransportForForm(value),
                v3ServerName: value === "tls" ? prev.v3ServerName : "",
              }))}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="http">HTTP</SelectItem>
                <SelectItem value="ws">WebSocket</SelectItem>
                <SelectItem value="tls">TLS</SelectItem>
              </SelectContent>
            </Select>
            <Input
              value={form.v3Host}
              placeholder={translateText("Host（可选，例如 www.example.com）")}
              onChange={(event) => setForm((prev) => ({ ...prev, v3Host: event.target.value }))}
            />
            <Input
              value={form.v3Path}
              placeholder={translateText("路径（可选，例如 /stream）")}
              onChange={(event) => setForm((prev) => ({ ...prev, v3Path: event.target.value }))}
            />
            <Input
              value={form.v3UserAgent}
              placeholder={translateText("User-Agent（可选）")}
              onChange={(event) => setForm((prev) => ({ ...prev, v3UserAgent: event.target.value }))}
            />
            {form.v3Transport === "tls" && (
              <Input
                value={form.v3ServerName}
                placeholder={translateText("TLS SNI（可选）")}
                onChange={(event) => setForm((prev) => ({ ...prev, v3ServerName: event.target.value }))}
              />
            )}
            <label className="flex min-h-10 items-center justify-between gap-2 rounded-md border border-border/50 bg-background/60 px-2.5 py-2">
              <span className="min-w-0 truncate text-sm">{translateText("多路复用")}</span>
              <Switch
                checked={form.v3Multiplex}
                onCheckedChange={(v3Multiplex) => setForm((prev) => ({ ...prev, v3Multiplex }))}
              />
            </label>
            <p className="text-[11px] leading-4 text-muted-foreground">
              {translateText("同一条隧道的所有入口规则必须使用完全相同的 V3 选项。")}
            </p>
          </div>
        )}
      </>
    );
  };
  const renderTunnelRuntimeOptions = () => {
    const proxySupported = isTunnelProxyProtocolSupported(form.mode);
    const transportTuningSupported = isTunnelTransportTuningSupported(form.mode);
    if (!proxySupported && !transportTuningSupported) return null;
    const proxyAnyEnabled = form.proxyProtocolReceive || form.proxyProtocolSend || form.proxyProtocolExitReceive || form.proxyProtocolExitSend;
    const advancedConfigured = proxyAnyEnabled || form.tcpFastOpen || form.udpOverTcp;
    const renderProxySwitch = (label: string, field: "proxyProtocolReceive" | "proxyProtocolSend" | "proxyProtocolExitReceive" | "proxyProtocolExitSend") => (
      <label className="flex min-h-10 items-center justify-between gap-2 rounded-md border border-border/50 bg-background/60 px-2.5 py-2">
        <span className="min-w-0 break-words text-sm">{label}</span>
        <Switch
          checked={form[field]}
          onCheckedChange={(checked) => setForm((prev) => ({ ...prev, [field]: checked }))}
        />
      </label>
    );
    const proxyOptions = proxySupported ? (
      <div className="space-y-2">
        <div className="flex min-w-0 items-center justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
            <Label className="text-sm">PROXY Protocol</Label>
            <span className={`rounded-full border px-2 py-0.5 text-[11px] leading-none ${proxyAnyEnabled ? "border-primary/25 bg-primary/10 text-primary" : "border-border/50 bg-background/60 text-muted-foreground"}`}>
              {proxyAnyEnabled ? translateText("已配置 V{0}", [form.proxyProtocolVersion]) : tunnelProxyPanelOpen ? translateText("待配置") : translateText("关闭")}
            </span>
          </div>
          <Switch
            checked={tunnelProxyPanelOpen}
            onCheckedChange={(checked) => {
              setTunnelProxyPanelOpen(checked);
              if (!checked) {
                setForm((prev) => ({
                  ...prev,
                  proxyProtocolReceive: false,
                  proxyProtocolSend: false,
                  proxyProtocolExitReceive: false,
                  proxyProtocolExitSend: false,
                  proxyProtocolVersion: 1,
                }));
              }
            }}
          />
        </div>
        {tunnelProxyPanelOpen && (
          <div className="space-y-2 border-t border-border/45 pt-2">
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground">{translateText("入口和出口独立配置")}</span>
              <div className={segmentedControlClassName}>
                <div className="grid grid-cols-2 gap-1">
                  {([1, 2] as const).map((version) => (
                    <button
                      key={version}
                      type="button"
                      className={segmentedOptionClassName(form.proxyProtocolVersion === version)}
                      disabled={!proxyAnyEnabled}
                      onClick={() => setForm((prev) => ({ ...prev, proxyProtocolVersion: version }))}
                      title={!proxyAnyEnabled ? translateText("开启任一 PROXY Protocol 开关后可选择版本") : undefined}
                    >
                      V{version}
                    </button>
                  ))}
                </div>
              </div>
            </div>
            <div className="grid min-w-0 grid-cols-2 gap-2 [&>*]:min-w-0">
              {renderProxySwitch(translateText("入口接收上游"), "proxyProtocolReceive")}
              {renderProxySwitch(translateText("入口发送到出口"), "proxyProtocolSend")}
              {renderProxySwitch(translateText("出口接收入口"), "proxyProtocolExitReceive")}
              {renderProxySwitch(translateText("出口发送到目标"), "proxyProtocolExitSend")}
            </div>
          </div>
        )}
      </div>
    ) : null;
    const renderTransportSwitch = (
      title: string,
      description: string,
      checked: boolean,
      onCheckedChange: (checked: boolean) => void,
      tooltip?: string,
    ) => {
      const control = (
        <Switch
          checked={checked}
          onCheckedChange={onCheckedChange}
        />
      );
      return (
        <label className={cn(
          "flex min-h-12 items-center justify-between gap-2 rounded-md border px-3 py-2 transition-colors",
          checked ? "border-primary/35 bg-primary/5" : "border-border/50 bg-background/60",
        )}>
          <span className="min-w-0">
            <span className="block truncate text-sm font-medium">{title}</span>
            <span className="block truncate text-xs text-muted-foreground">{description}</span>
          </span>
          {tooltip ? (
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="shrink-0">{control}</span>
                </TooltipTrigger>
                <TooltipContent className="max-w-72">{tooltip}</TooltipContent>
              </Tooltip>
            </TooltipProvider>
          ) : (
            <span className="shrink-0">{control}</span>
          )}
        </label>
      );
    };
    const transportOptions = transportTuningSupported ? (
      <div className="space-y-2 border-t border-border/45 pt-2 first:border-t-0 first:pt-0">
        <Label className="text-sm">{translateText("传输优化")}</Label>
        <div className="grid gap-2 sm:grid-cols-2">
          {renderTransportSwitch(
            "TCP Fast Open",
            translateText("降低 TCP 建连等待"),
            form.tcpFastOpen,
            (tcpFastOpen) => setForm((prev) => ({ ...prev, tcpFastOpen })),
          )}
          {!isReverseTunnel(form) && renderTransportSwitch(
            translateText("mimic UDP 混淆"),
            translateText("ForwardX UDP 外观混淆"),
            form.udpOverTcp,
            (udpOverTcp) => setForm((prev) => ({ ...prev, udpOverTcp })),
            translateText("需要安装 mimic/mimic-dkms。UDP 丢包时可将业务 MTU 调整为 1200-1300。"),
          )}
        </div>
        {form.udpOverTcp && form.forwardxVersion !== "v2" && (
          <label className="flex min-h-12 items-center justify-between gap-3 rounded-md border border-primary/25 bg-primary/5 px-3 py-2">
            <span className="min-w-0">
              <span className="block text-sm font-medium">{translateText("mimic UDP 线路端口")}</span>
              <span className="block truncate text-xs text-muted-foreground">{translateText("留空后由系统随机分配")}</span>
            </span>
            <Input
              type="number"
              min={1}
              max={65535}
              inputMode="numeric"
              className="h-9 w-32 shrink-0 text-right tabular-nums"
              value={form.mimicPort > 0 ? form.mimicPort : ""}
              placeholder={translateText("自动")}
              aria-label={translateText("mimic UDP 线路端口")}
              onChange={(event) => {
                const rawValue = event.target.value;
                const mimicPort = rawValue === "" ? 0 : Number.parseInt(rawValue, 10) || 0;
                setForm((prev) => ({ ...prev, mimicPort }));
              }}
            />
          </label>
        )}
      </div>
    ) : null;
    return (
      <div className="rounded-lg border border-border/60 bg-muted/20">
        <button
          type="button"
          aria-expanded={tunnelAdvancedOpen}
          className="flex w-full items-center justify-between gap-3 px-3 py-2.5 text-left"
          onClick={() => setTunnelAdvancedOpen((open) => !open)}
        >
          <div className="min-w-0">
            <div className="text-sm font-medium">{translateText("高级设置")}</div>
            <div className="hidden text-xs text-muted-foreground sm:block">
              {proxySupported && transportTuningSupported ? translateText("PROXY Protocol、传输优化")
                : proxySupported ? "PROXY Protocol" : translateText("传输优化")}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Badge variant={advancedConfigured ? "secondary" : "outline"} className="h-5 px-1.5 text-[11px] font-normal">
              {advancedConfigured ? translateText("已配置") : translateText("可选")}
            </Badge>
            <ChevronRight className={`h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-200 ${tunnelAdvancedOpen ? "rotate-90" : ""}`} />
          </div>
        </button>
        {tunnelAdvancedOpen && (
          <div className="space-y-2 border-t border-border/45 px-3 pb-3 pt-2">
            {proxyOptions}
            {transportOptions}
          </div>
        )}
      </div>
    );
  };
  const groupViewMode: "card" | "table" = chainViewMode === "table" ? "table" : "card";
  const handleViewModeChange = (nextViewMode: TunnelViewMode) => {
    setViewMode(nextViewMode);
    storeTunnelViewMode(nextViewMode);
  };
  const handleChainViewModeChange = (nextViewMode: TunnelViewMode) => {
    setChainViewMode(nextViewMode);
    storeChainViewMode(nextViewMode);
  };
  const activeViewMode = activeSection === "tunnels"
    ? viewMode
    : activeSection === "chains"
      ? chainViewMode
      : groupViewMode;
  const handleActiveViewModeChange = (nextViewMode: TunnelViewMode) => {
    if (activeSection === "tunnels") handleViewModeChange(nextViewMode);
    else if (activeSection === "chains") handleChainViewModeChange(nextViewMode);
    else if (nextViewMode !== "globe") handleChainViewModeChange(nextViewMode);
  };
  const activeSectionTransitionKey = `${activeSection}-${activeViewMode}-${normalizedLinkSearchQuery || "all"}`;
  const headerStat = activeSection === "chains"
    ? { value: `${isChainGlobeView ? activeChainCount : Number(forwardGroupSummaryQuery.data?.enabledItems || 0)} / ${isChainGlobeView ? chainGroups.length : Number(forwardGroupSummaryQuery.data?.totalItems || 0)} ${translateText(isChainGlobeView ? "可用" : "已启用")}`, loading: forwardGroupsLoading, cacheKey: "tunnels.header.chainsActive", fallback: `0 / 0 ${translateText(isChainGlobeView ? "可用" : "已启用")}`, iconClass: "text-primary" }
    : activeSection === "ports"
      ? { value: `${Number(forwardGroupSummaryQuery.data?.enabledItems || 0)} / ${Number(forwardGroupSummaryQuery.data?.totalItems || 0)} ${translateText("已启用")}`, loading: forwardGroupsLoading, cacheKey: "tunnels.header.portsActive", fallback: `0 / 0 ${translateText("已启用")}`, iconClass: "text-primary" }
      : activeSection === "groups"
        ? { value: `${Number(forwardGroupSummaryQuery.data?.enabledItems || 0)} / ${Number(forwardGroupSummaryQuery.data?.totalItems || 0)} ${translateText("已启用")}`, loading: forwardGroupsLoading, cacheKey: "tunnels.header.forwardGroupsActive", fallback: `0 / 0 ${translateText("已启用")}`, iconClass: "text-primary" }
        : activeSection === "entries"
          ? { value: `${Number(forwardGroupSummaryQuery.data?.enabledItems || 0)} / ${Number(forwardGroupSummaryQuery.data?.totalItems || 0)} ${translateText("已启用")}`, loading: forwardGroupsLoading, cacheKey: "tunnels.header.entryGroupsActive", fallback: `0 / 0 ${translateText("已启用")}`, iconClass: "text-emerald-500" }
          : activeSection === "exits"
            ? { value: `${Number(forwardGroupSummaryQuery.data?.enabledItems || 0)} / ${Number(forwardGroupSummaryQuery.data?.totalItems || 0)} ${translateText("已启用")}`, loading: forwardGroupsLoading, cacheKey: "tunnels.header.exitGroupsActive", fallback: `0 / 0 ${translateText("已启用")}`, iconClass: "text-primary" }
            : {
                value: `${isTunnelGlobeView
                  ? Number(tunnelMapQuery.data?.pages[0]?.availableItems || 0)
                  : needsFullTunnelList
                    ? activeCount
                    : Number(tunnelPageQuery.data?.availableItems || 0)} / ${isTunnelGlobeView
                  ? Number(tunnelMapQuery.data?.pages[0]?.totalItems || 0)
                  : tunnelPageQuery.data?.totalItems ?? tunnels?.length ?? 0} ${translateText("可用")}`,
                loading: isLoading || !tunnels,
                cacheKey: "tunnels.header.active",
                fallback: `0 / 0 ${translateText("可用")}`,
                iconClass: "text-chart-2",
              };
  const linkSearchStats = activeSection === "ports"
    ? { filtered: Number(forwardGroupSummaryQuery.data?.totalItems || 0), total: Number(forwardGroupSummaryQuery.data?.scopeTotalItems || 0), unit: translateText("条") }
    : activeSection === "chains"
      ? { filtered: Number(forwardGroupSummaryQuery.data?.totalItems || 0), total: Number(forwardGroupSummaryQuery.data?.scopeTotalItems || 0), unit: translateText("条") }
      : activeSection === "groups"
        ? { filtered: Number(forwardGroupSummaryQuery.data?.totalItems || 0), total: Number(forwardGroupSummaryQuery.data?.scopeTotalItems || 0), unit: translateText("个") }
        : activeSection === "entries"
          ? { filtered: Number(forwardGroupSummaryQuery.data?.totalItems || 0), total: Number(forwardGroupSummaryQuery.data?.scopeTotalItems || 0), unit: translateText("个") }
          : activeSection === "exits"
            ? { filtered: Number(forwardGroupSummaryQuery.data?.totalItems || 0), total: Number(forwardGroupSummaryQuery.data?.scopeTotalItems || 0), unit: translateText("个") }
            : {
                filtered: Number(tunnelPageQuery.data?.totalItems ?? tunnelItems.length),
                total: Number(tunnelPageQuery.data?.scopeTotalItems ?? rawTunnelItems.length),
                unit: translateText("条"),
              };
  const handleGlobeChainEdit = (group: any) => {
    const groupId = Number(group?.id || 0);
    if (!groupId) return;
    setActiveSection("chains");
    handleChainViewModeChange("globe");
    setChainEditRequest({ id: groupId, requestKey: Date.now() });
  };
  const canCreateTunnel = !!hosts?.length
    && hosts.length >= 2
    && (forwardProtocolSettings.forwardx !== false || enabledGostTunnelModes.length > 0 || enabledNginxTunnelModes.length > 0);
  const canCreatePort = !!hosts?.length && allowedForwardTypes.some((type) => forwardProtocolSettings[type] !== false);
  const canCreateChain = !!hosts?.length && hosts.length >= 2 && availableChainForwardTypes.length > 0;
  const canCreateGroup = !!hosts?.length && hosts.length >= 1;
  const activeSectionCreatesGroup = activeSection === "ports" || activeSection === "groups" || activeSection === "entries" || activeSection === "exits";
  const canCreateActive = activeSection === "tunnels"
    ? canCreateTunnel
    : activeSection === "chains"
      ? canCreateChain
      : activeSection === "ports"
        ? canCreatePort
        : activeSectionCreatesGroup
          ? canCreateGroup
          : false;
  const createDisabledTitle = hostsQueryFailed
    ? translateText("主机列表加载失败，请重试后再创建")
    : hostsQueryLoading
      ? translateText("正在加载主机列表")
      : !canCreateActive
        ? (activeSection === "ports" ? (!hosts?.length ? translateText("至少需要 1 台主机") : translateText("暂无可用端口转发协议")) : activeSectionCreatesGroup ? translateText("至少需要 1 台主机") : translateText("当前页签缺少可用主机或转发协议"))
    : !canCreateTunnel && activeSection === "tunnels"
      ? translateText("暂无可用隧道协议")
      : !canCreateChain && activeSection === "chains"
        ? (availableChainForwardTypes.length === 0 ? translateText("暂无可用转发工具") : translateText("当前主机或转发工具不支持转发链"))
        : undefined;

  const openCreateTypeDialog = () => {
    if (activeSectionCreatesGroup) {
      if (activeSection === "ports" ? !canCreatePort : !canCreateGroup) return;
      setGroupCreateRequest({
        mode: activeSection === "ports" ? "port" : activeSection === "entries" ? "entry" : activeSection === "exits" ? "exit" : "failover",
        requestKey: Date.now(),
      });
      return;
    }
    if (activeSection === "tunnels") {
      if (!canCreateTunnel) return;
      resetTunnelCreateForm();
      setShowDialog(true);
      return;
    }
    if (activeSection === "chains") {
      if (!canCreateChain) return;
      setSelectedCreateType("chain");
      resetChainCreateForm();
      setShowCreateTypeDialog(true);
    }
  };
  const selectedCreateDisabled = selectedCreateType === "tunnel" ? !canCreateTunnel : !canCreateChain;
  const renderUnsupportedHint = (children: ReactNode) => (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>{children}</TooltipTrigger>
        <TooltipContent>{unsupportedProtocolTitle}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );

  const renderTunnelLatencyBreakdown = (tunnel: any, compact = false, maxItems?: number) => {
    const items = tunnelDisplayLatencyList(tunnel);
    if (items.length === 0) {
      return <span className={compact ? "text-xs text-muted-foreground" : "text-muted-foreground"}>{translateText("未测试")}</span>;
    }
    const visibleItems = maxItems ? items.slice(0, maxItems) : items;
    const hiddenCount = maxItems ? Math.max(0, items.length - maxItems) : 0;
    return (
      <div className={cn("space-y-1", maxItems && "max-h-[2.35rem] overflow-hidden")}>
        {visibleItems.map((item) => (
          <div key={item.key} className="flex min-w-0 items-center justify-between gap-2 whitespace-nowrap text-xs">
            <span className="min-w-0 truncate text-muted-foreground">{item.label}</span>
            <LatencyRating
              latencyMs={item.latencyMs}
              isTimeout={item.isTimeout}
              icon="none"
              timeoutText={translateText("超时")}
              className={compact ? "shrink-0 text-[11px]" : "shrink-0"}
            />
          </div>
        ))}
        {hiddenCount > 0 && (
          <div className="text-[11px] leading-none text-muted-foreground">{translateText("还有 ")}{hiddenCount}{translateText(" 条延迟明细")}</div>
        )}
      </div>
    );
  };
  const tunnelTableRouteText = (tunnel: any) => {
    const route = getTunnelRouteText(tunnel, hosts);
    const entryGroup = Number(tunnel?.entryGroupId || 0) > 0 ? entryGroupById.get(Number(tunnel.entryGroupId)) : null;
    const entryGroupLabel = entryGroup ? String(entryGroup.name || translateText("入口组")).trim() : "";
    return [entryGroupLabel ? translateText("入口组 {0}", [entryGroupLabel]) : "", route].filter(Boolean).join(" ｜ ");
  };

  return (
    <div className="space-y-6">
      <div className="pearl-page-header flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold tracking-tight">{translateText("链路管理")}</h1>
        </div>
        <div className="responsive-actions grid min-w-0 w-full grid-cols-2 gap-2 sm:flex sm:w-auto sm:flex-wrap sm:items-center sm:justify-end">
          <Badge variant="outline" className="justify-center gap-1.5 px-3 py-1.5 text-xs">
            <Activity className="h-3 w-3 text-current" />
            <AnimatedStatValue
              value={headerStat.value}
              loading={headerStat.loading}
              cacheKey={headerStat.cacheKey}
              fallbackValue={headerStat.fallback}
            />
          </Badge>
          <div className="hidden items-center overflow-hidden rounded-md border border-border/40 sm:flex">
            <Button
              variant={activeViewMode === "card" ? "secondary" : "ghost"}
              size="icon"
              className="h-8 w-8 rounded-none"
              onClick={() => handleActiveViewModeChange("card")}
              title={translateText("卡片视图")}
              aria-label={translateText("卡片视图")}
              aria-pressed={activeViewMode === "card"}
            >
              <LayoutGrid className="h-4 w-4" />
            </Button>
            <Button
              variant={activeViewMode === "table" ? "secondary" : "ghost"}
              size="icon"
              className="h-8 w-8 rounded-none"
              onClick={() => handleActiveViewModeChange("table")}
              title={translateText("列表视图")}
              aria-label={translateText("列表视图")}
              aria-pressed={activeViewMode === "table"}
            >
              <List className="h-4 w-4" />
            </Button>
            {(activeSection === "tunnels" || activeSection === "chains") && <Button
              variant={activeViewMode === "globe" ? "secondary" : "ghost"}
              size="icon"
              className="h-8 w-8 rounded-none"
              title={translateText("3D 地球视图")}
              aria-label={translateText("3D 地球视图")}
              aria-pressed={activeViewMode === "globe"}
              onClick={() => handleActiveViewModeChange("globe")}
            >
              <Globe className="h-4 w-4" />
            </Button>}
          </div>
          <Button
            className="gap-2"
            disabled={!canCreateActive}
            title={createDisabledTitle}
            onClick={openCreateTypeDialog}
          >
            <Plus className="h-4 w-4" />{translateText("新增")}</Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 sm:gap-3">
        <div className="hidden items-center gap-2 sm:flex">
          <Filter className="h-4 w-4 text-muted-foreground" />
          <span className="text-sm text-muted-foreground">{translateText("筛选：")}</span>
        </div>
        <div className="relative min-w-0 flex-1 sm:w-[260px] sm:flex-none lg:w-[320px]">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={linkSearchQuery}
            onChange={(event) => setLinkSearchQuery(event.target.value)}
            placeholder={translateText("搜索链路、主机、IP、工具或端口")}
            className="h-8 w-full pl-8 pr-8 text-xs"
          />
          {linkSearchQuery ? (
            <button
              type="button"
              aria-label={translateText("清空搜索")}
              className="absolute right-2 top-1/2 inline-flex h-4 w-4 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              onClick={() => setLinkSearchQuery("")}
            >
              <XCircle className="h-3.5 w-3.5" />
            </button>
          ) : null}
        </div>
        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
          {linkSearchStats.filtered} / {linkSearchStats.total} {linkSearchStats.unit}
        </span>
      </div>

      <Tabs value={activeSection} onValueChange={(value) => setActiveSection(value as TunnelSection)} className="space-y-4">
        <LinkSectionTabs counts={sectionCountsQuery.data} activeSection={activeSection} onSectionChange={setActiveSection} />

        <TabsContent value="tunnels" className="space-y-4">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold tracking-tight sm:text-xl">{translateText("隧道链路")}</h2>
            <p className="mt-1 text-xs text-muted-foreground sm:text-sm">{translateText("管理 GOST、ForwardX 和 Nginx 隧道。")}</p>
          </div>
          <TunnelSectionTransition transitionKey={activeSectionTransitionKey}>
      {viewMode === "globe" ? (
        (isLoading || forwardGroupsLoading || !tunnels || !forwardGroups || !hosts) ? (
          <DataSectionLoading label={translateText("正在加载全球链路地图")} />
        ) : (
          <TunnelWorldGlobe
            tunnels={tunnelItems}
            chainGroups={filteredChainGroups}
            hosts={hosts || []}
            isTunnelSupported={isTunnelSupported}
            tunnelAvailabilityById={tunnelAvailabilityById}
            groupAvailabilityById={groupAvailabilityById}
            onEditTunnel={openMapTunnelEdit}
            onEditChain={handleGlobeChainEdit}
          />
        )
      ) : isLoading ? (
        <DataSectionLoading label={translateText("正在加载隧道数据")} />
      ) : tunnels && tunnelItems.length > 0 ? (
        <>
        {viewMode === "card" ? (
          <SortableReorderContext sortable={tunnelSortable} ids={pagedTunnels.map((tunnel: any) => Number(tunnel.id))} strategy="rect">
          <div className="standard-card-grid gap-4">
            {pagedTunnels.map((tunnel: any) => {
              const supported = isTunnelSupported(tunnel);
              const protocolKey = getTunnelProtocolKey(tunnel);
              return (
                <SortableItem key={tunnel.id} id={Number(tunnel.id)} disabled={tunnelSortable.disabled}>
                {({ itemProps, handleProps, isDragging, isDropTarget }) => (
                  <Card
                    {...itemProps}
                    interactive={!isDragging}
                    className={cn(
                      "group/sortable relative action-card border-border/40 bg-card/60 backdrop-blur-md transition-[box-shadow,opacity]",
                      !supported && "opacity-70",
                      isDragging && "opacity-55 ring-1 ring-primary/35",
                      isDropTarget && "ring-1 ring-primary/45",
                    )}
                    title={!supported ? unsupportedProtocolTitle : undefined}
                  >
                    <CardContent className="action-card-content space-y-3 p-4">
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex min-w-0 items-start gap-2">
                        <div className="mt-1 flex h-4 w-4 shrink-0 items-center justify-center">
                          {renderTunnelStatusDot(tunnel, supported)}
                        </div>
                        <div className="min-w-0">
                          <p className="truncate font-medium">{tunnel.name}</p>
                          {renderReverseTunnelStatus(tunnel, supported)}
                          {!supported && (
                            <p className="mt-1 text-[11px] text-destructive">
                              {tunnelProtocolLabel(protocolKey)}{translateText(" 当前不支持")}</p>
                          )}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <SortableDragHandle
                          dragHandleProps={handleProps}
                          visible={isDragging}
                          busy={tunnelReorderPending}
                          className="bg-card/70"
                        />
                        {supported ? (
                          renderTunnelEnabledSwitch(tunnel)
                        ) : (
                          renderUnsupportedHint(<span className="inline-flex"><Switch checked={false} disabled className="scale-75" /></span>)
                        )}
                      </div>
                    </div>

                    <TunnelCardRoute summary={tunnelCardRouteSummary(tunnel)} name={tunnel.name} mode={getTunnelModeDisplay(tunnel.mode, nginxTunnelEnabled, tunnel.forwardxVersion)}>{renderTunnelRoute(tunnel)}</TunnelCardRoute>

                    <TunnelCardLatency items={tunnelDisplayLatencyList(tunnel)} />

                    <ResourceTrafficSummary summary={tunnel.trafficSummary} />

                    <div className="action-card-footer flex justify-end gap-1 border-t border-border/40 pt-2">
                      {supported && (
                        <>
                          {(!isReverseTunnel(tunnel) || tunnel.mode !== "tls") && (
                            <LinkSpeedTestButton resourceType="tunnel" resourceId={tunnel.id} name={tunnel.name} />
                          )}
                          <Button variant="ghost" size="icon" className="h-8 w-8" title={translateText("查看延迟")} onClick={() => setLatencyTunnel({ id: tunnel.id, name: tunnel.name })}>
                            <Activity className="h-3.5 w-3.5" />
                          </Button>
                          <Button variant="ghost" size="icon" className="h-8 w-8" title={translateText("测试延迟")} onClick={() => setTestTunnel({ id: tunnel.id, name: tunnel.name })}>
                            <Stethoscope className="h-3.5 w-3.5" />
                          </Button>
                          <Button variant="ghost" size="icon" className="h-8 w-8" onClick={() => openEdit(tunnel)}>
                            <Pencil className="h-3.5 w-3.5" />
                          </Button>
                        </>
                      )}
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8 text-destructive hover:text-destructive"
                        title={!supported ? unsupportedProtocolTitle : undefined}
                        onClick={() => setDeleteTunnel(tunnel)}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                    </CardContent>
                  </Card>
                )}
                </SortableItem>
              );
            })}
          </div>
          </SortableReorderContext>
        ) : (
          <>
          <SortableReorderContext sortable={tunnelSortable} ids={pagedTunnels.map((tunnel: any) => Number(tunnel.id))} strategy="vertical" restrictToList>
          <div className="grid gap-3 sm:hidden">
            {pagedTunnels.map((tunnel: any) => {
              const supported = isTunnelSupported(tunnel);
              const protocolKey = getTunnelProtocolKey(tunnel);
              return (
                <SortableItem key={tunnel.id} id={Number(tunnel.id)} disabled={tunnelSortable.disabled}>
                {({ itemProps, handleProps, isDragging, isDropTarget }) => (
                  <Card
                    {...itemProps}
                    interactive={!isDragging}
                    className={cn(
                      "group/sortable relative action-card border-border/40 bg-card/60 backdrop-blur-md transition-[box-shadow,opacity]",
                      !supported && "opacity-70",
                      isDragging && "opacity-55 ring-1 ring-primary/35",
                      isDropTarget && "ring-1 ring-primary/45",
                    )}
                    title={!supported ? unsupportedProtocolTitle : undefined}
                  >
                    <CardContent className="action-card-content space-y-3 p-4">
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex min-w-0 items-start gap-2">
                        <div className="mt-1 flex h-4 w-4 shrink-0 items-center justify-center">
                          {renderTunnelStatusDot(tunnel, supported)}
                        </div>
                        <div className="min-w-0">
                          <p className="truncate font-medium">{tunnel.name}</p>
                          {renderReverseTunnelStatus(tunnel, supported)}
                          {!supported && (
                            <p className="mt-1 text-[11px] text-destructive">
                              {tunnelProtocolLabel(protocolKey)}{translateText(" 当前不支持")}</p>
                          )}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <SortableDragHandle
                          dragHandleProps={handleProps}
                          visible={isDragging}
                          busy={tunnelReorderPending}
                          className="bg-card/70"
                        />
                        {supported ? (
                          renderTunnelEnabledSwitch(tunnel)
                        ) : (
                          renderUnsupportedHint(<span className="inline-flex"><Switch checked={false} disabled className="scale-75" /></span>)
                        )}
                      </div>
                    </div>

                    <TunnelCardRoute summary={tunnelCardRouteSummary(tunnel)} name={tunnel.name} mode={getTunnelModeDisplay(tunnel.mode, nginxTunnelEnabled, tunnel.forwardxVersion)}>{renderTunnelRoute(tunnel)}</TunnelCardRoute>

                    <TunnelCardLatency items={tunnelDisplayLatencyList(tunnel)} />

                    <ResourceTrafficSummary summary={tunnel.trafficSummary} />

                    <div className="action-card-footer flex justify-end gap-1 border-t border-border/40 pt-2">
                      {supported && (
                        <>
                          {(!isReverseTunnel(tunnel) || tunnel.mode !== "tls") && (
                            <LinkSpeedTestButton resourceType="tunnel" resourceId={tunnel.id} name={tunnel.name} />
                          )}
                          <Button variant="ghost" size="icon" className="h-8 w-8" title={translateText("查看延迟")} onClick={() => setLatencyTunnel({ id: tunnel.id, name: tunnel.name })}>
                            <Activity className="h-3.5 w-3.5" />
                          </Button>
                          <Button variant="ghost" size="icon" className="h-8 w-8" title={translateText("测试延迟")} onClick={() => setTestTunnel({ id: tunnel.id, name: tunnel.name })}>
                            <Stethoscope className="h-3.5 w-3.5" />
                          </Button>
                          <Button variant="ghost" size="icon" className="h-8 w-8" onClick={() => openEdit(tunnel)}>
                            <Pencil className="h-3.5 w-3.5" />
                          </Button>
                        </>
                      )}
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8 text-destructive hover:text-destructive"
                        title={!supported ? unsupportedProtocolTitle : undefined}
                        onClick={() => setDeleteTunnel(tunnel)}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                    </CardContent>
                  </Card>
                )}
                </SortableItem>
              );
            })}
          </div>
          </SortableReorderContext>
          <Card className="hidden border-border/40 bg-card/60 backdrop-blur-md sm:block">
          <CardContent className="p-0">
            <div className="overflow-x-auto">
              <Table floatingScrollbar>
                <TableHeader>
                  <TableRow className="hover:bg-transparent">
                    <TableHead className="w-[44px] px-2" aria-label={translateText("排序")} />
                    <TableHead className="w-[72px] whitespace-nowrap text-center">{translateText("状态")}</TableHead>
                    <TableHead>{translateText("隧道名称")}</TableHead>
                    <TableHead>{translateText("链路")}</TableHead>
                    <TableHead className="hidden md:table-cell">{translateText("模式")}</TableHead>
                    <TableHead className="hidden md:table-cell">{translateText("延迟")}</TableHead>
                    <TableHead>{translateText("引用规则与流量")}</TableHead>
                    <TableHead>{translateText("开关")}</TableHead>
                    <TableHead className="text-right">{translateText("操作")}</TableHead>
                  </TableRow>
                </TableHeader>
                <SortableReorderContext sortable={tunnelSortable} ids={pagedTunnels.map((tunnel: any) => Number(tunnel.id))} strategy="vertical" restrictToList>
                <TableBody>
                  {pagedTunnels.map((tunnel: any) => {
                    const supported = isTunnelSupported(tunnel);
                    const protocolKey = getTunnelProtocolKey(tunnel);
                    return (
                    <SortableItem key={tunnel.id} id={Number(tunnel.id)} disabled={tunnelSortable.disabled} itemKind="row">
                    {({ itemProps, handleProps, isDragging, isDropTarget }) => (
                    <TableRow
                      {...itemProps}
                      className={cn(
                        "group/sortable h-[72px]",
                        !supported && "opacity-70",
                        isDragging && "opacity-55",
                        isDropTarget && "bg-primary/5",
                      )}
                      title={!supported ? unsupportedProtocolTitle : undefined}
                    >
                      <TableCell className="w-[44px] px-2">
                        <SortableDragHandle
                          dragHandleProps={handleProps}
                          visible={isDragging}
                          busy={tunnelReorderPending}
                          className="mx-auto"
                        />
                      </TableCell>
                      <TableCell className="py-3">
                        <div className="flex items-center justify-center">
                          {renderTunnelStatusDot(tunnel, supported)}
                        </div>
                      </TableCell>
                      <TableCell className="max-w-[11rem] py-3">
                        <span className="line-clamp-2 font-medium leading-snug">{tunnel.name}</span>
                        {renderReverseTunnelStatus(tunnel, supported)}
                        {!supported && (
                          <span className="mt-1 block text-[11px] text-destructive">
                            {tunnelProtocolLabel(protocolKey)}{translateText(" 当前不支持")}</span>
                        )}
                      </TableCell>
                      <TableCell className="py-3">
                        <div className="line-clamp-2 max-w-[25rem] text-xs leading-5 text-muted-foreground" title={tunnelTableRouteText(tunnel)}>
                          {tunnelTableRouteText(tunnel)}
                        </div>
                      </TableCell>
                      <TableCell className="hidden py-3 md:table-cell">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant="outline" className="text-[11px]">
                            {getTunnelModeDisplay(tunnel.mode, nginxTunnelEnabled, tunnel.forwardxVersion)}
                          </Badge>
                        </div>
                      </TableCell>
                      <TableCell className="hidden py-3 md:table-cell">
                        {renderTunnelLatencyBreakdown(tunnel, true, 2)}
                      </TableCell>
                      <TableCell className="py-3"><ResourceTrafficSummary summary={tunnel.trafficSummary} compact table /></TableCell>
                      <TableCell className="py-3">
                        {supported ? (
                          renderTunnelEnabledSwitch(tunnel)
                        ) : (
                          renderUnsupportedHint(<span className="inline-flex"><Switch checked={false} disabled className="scale-75" /></span>)
                        )}
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="flex items-center justify-end gap-1">
                          {supported && (
                            <>
                              {(!isReverseTunnel(tunnel) || tunnel.mode !== "tls") && (
                                <LinkSpeedTestButton resourceType="tunnel" resourceId={tunnel.id} name={tunnel.name} />
                              )}
                              <Button
                                variant="ghost"
                                size="icon"
                                className="h-8 w-8"
                                title={translateText("查看入口到出口延迟")}
                                onClick={() => setLatencyTunnel({ id: tunnel.id, name: tunnel.name })}
                              >
                                <Activity className="h-3.5 w-3.5" />
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon"
                                className="h-8 w-8"
                                title={translateText("测试入口到出口延迟")}
                                onClick={() => setTestTunnel({ id: tunnel.id, name: tunnel.name })}
                              >
                                <Stethoscope className="h-3.5 w-3.5" />
                              </Button>
                              <Button variant="ghost" size="icon" className="h-8 w-8" onClick={() => openEdit(tunnel)}>
                                <Pencil className="h-3.5 w-3.5" />
                              </Button>
                            </>
                          )}
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-8 w-8 text-destructive hover:text-destructive"
                            title={!supported ? unsupportedProtocolTitle : undefined}
                            onClick={() => setDeleteTunnel(tunnel)}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                    )}
                    </SortableItem>
                    );
                  })}
                </TableBody>
                </SortableReorderContext>
              </Table>
            </div>
          </CardContent>
        </Card>
          </>
        )}
          <PersistentPagination pagination={tunnelPagination} itemName={translateText("条隧道")} />
        </>
      ) : (
        <Card className="border-border/40 bg-card/60 backdrop-blur-md">
          <CardContent className="p-0">
            <div className="flex flex-col items-center justify-center py-20 text-muted-foreground">
              <div className="mb-4 flex h-16 w-16 items-center justify-center rounded-2xl bg-muted/30">
                <Network className="h-8 w-8 opacity-40" />
              </div>
              <p className="text-lg font-medium">{translateText("暂无隧道")}</p>
              <p className="mt-1 text-sm text-muted-foreground/80">{translateText("选择两台 Agent 创建第一条隧道")}</p>
            </div>
          </CardContent>
        </Card>
      )}
          </TunnelSectionTransition>
        </TabsContent>

        <TabsContent value="ports" className="space-y-4">
          <TunnelSectionTransition transitionKey={activeSectionTransitionKey}>
            <ForwardGroupsContent
              mode="port"
              embedded
              viewMode={groupViewMode}
              onViewModeChange={(nextViewMode) => handleChainViewModeChange(nextViewMode)}
              hideHeaderActions
              searchQuery={normalizedLinkSearchQuery}
              createRequestKey={groupCreateRequest?.mode === "port" ? groupCreateRequest.requestKey : undefined}
            />
          </TunnelSectionTransition>
        </TabsContent>
        <TabsContent value="chains" className="space-y-4">
          <TunnelSectionTransition transitionKey={activeSectionTransitionKey}>
          {chainViewMode === "globe" ? (
            <>
              {(isLoading || forwardGroupsLoading || !tunnels || !forwardGroups || !hosts) ? (
                <DataSectionLoading label={translateText("正在加载全球链路地图")} />
              ) : (
                <TunnelWorldGlobe
                  tunnels={tunnelItems}
                  chainGroups={filteredChainGroups}
                  hosts={hosts || []}
                  isTunnelSupported={isTunnelSupported}
                  tunnelAvailabilityById={tunnelAvailabilityById}
                  groupAvailabilityById={groupAvailabilityById}
                  onEditTunnel={openMapTunnelEdit}
                  onEditChain={handleGlobeChainEdit}
                />
              )}
              <div className="hidden" aria-hidden>
                <ForwardGroupsContent
                  mode="chain"
                  embedded
                  viewMode="card"
                  hideHeaderActions
                  searchQuery={normalizedLinkSearchQuery}
                  editRequest={chainEditRequest}
                  onEditRequestConsumed={() => setChainEditRequest(null)}
                />
              </div>
            </>
          ) : (
            <ForwardGroupsContent
              mode="chain"
              embedded
              viewMode={chainViewMode}
              onViewModeChange={handleChainViewModeChange}
              hideHeaderActions
              searchQuery={normalizedLinkSearchQuery}
              editRequest={chainEditRequest}
              onEditRequestConsumed={() => setChainEditRequest(null)}
            />
          )}
          </TunnelSectionTransition>
        </TabsContent>

        <TabsContent value="groups" className="space-y-4">
          <TunnelSectionTransition transitionKey={activeSectionTransitionKey}>
            <ForwardGroupsContent
              mode="failover"
              embedded
              viewMode={groupViewMode}
              onViewModeChange={(nextViewMode) => handleChainViewModeChange(nextViewMode)}
              hideHeaderActions
              searchQuery={normalizedLinkSearchQuery}
              createRequestKey={groupCreateRequest?.mode === "failover" ? groupCreateRequest.requestKey : undefined}
            />
          </TunnelSectionTransition>
        </TabsContent>

        <TabsContent value="entries" className="space-y-4">
          <TunnelSectionTransition transitionKey={activeSectionTransitionKey}>
            <ForwardGroupsContent
              mode="entry"
              embedded
              viewMode={groupViewMode}
              onViewModeChange={(nextViewMode) => handleChainViewModeChange(nextViewMode)}
              hideHeaderActions
              searchQuery={normalizedLinkSearchQuery}
              createRequestKey={groupCreateRequest?.mode === "entry" ? groupCreateRequest.requestKey : undefined}
            />
          </TunnelSectionTransition>
        </TabsContent>

        <TabsContent value="exits" className="space-y-4">
          <TunnelSectionTransition transitionKey={activeSectionTransitionKey}>
            <ForwardGroupsContent
              mode="exit"
              embedded
              viewMode={groupViewMode}
              onViewModeChange={(nextViewMode) => handleChainViewModeChange(nextViewMode)}
              hideHeaderActions
              searchQuery={normalizedLinkSearchQuery}
              createRequestKey={groupCreateRequest?.mode === "exit" ? groupCreateRequest.requestKey : undefined}
            />
          </TunnelSectionTransition>
        </TabsContent>
      </Tabs>

      {latencyTunnel && (
        <TunnelLatencyDialog
          tunnelId={latencyTunnel.id}
          tunnelName={latencyTunnel.name}
          open={!!latencyTunnel}
          onOpenChange={(open) => !open && setLatencyTunnel(null)}
        />
      )}
      {testTunnel && (
        <TunnelSelfTestDialog
          tunnelId={testTunnel.id}
          tunnelName={testTunnel.name}
          hosts={hosts || []}
          entryGroups={entryGroups}
          open={!!testTunnel}
          onOpenChange={(open) => !open && setTestTunnel(null)}
        />
      )}

      <Dialog open={!!deleteTunnel} onOpenChange={(open) => !open && setDeleteTunnel(null)}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{translateText("删除链路")}</DialogTitle>
            <DialogDescription>{translateText("确认删除 \"")}{deleteTunnel?.name}{translateText("\"？此操作会解除关联转发规则的隧道绑定，并停止这些规则的运行状态。")}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            {deleteImpactQuery.isLoading ? (
              <div className="rounded-lg border border-border/40 bg-muted/20 p-3 text-sm text-muted-foreground">{translateText("正在检查关联转发规则...")}</div>
            ) : deleteImpactQuery.data?.forwardRuleCount ? (
              <div className="rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-sm">
                <p className="font-medium text-destructive">{translateText("当前链路仍关联 ")}{deleteImpactQuery.data.forwardRuleCount}{translateText(" 条转发规则")}</p>
                <div className="mt-2 max-h-44 space-y-1 overflow-auto text-xs text-muted-foreground">
                  {(deleteImpactQuery.data.forwardRules || []).map((rule: any) => (
                    <div key={rule.id} className="rounded border border-border/40 bg-background/60 px-2 py-1">
                      <span className="font-medium text-foreground">{rule.name}</span>
                      <span className="ml-2">:{rule.sourcePort} -&gt; {rule.targetIp}:{rule.targetPort}</span>
                    </div>
                  ))}
                  {deleteImpactQuery.data.forwardRuleCount > (deleteImpactQuery.data.forwardRules || []).length && (
                    <p>{translateText("还有 ")}{deleteImpactQuery.data.forwardRuleCount - (deleteImpactQuery.data.forwardRules || []).length}{translateText(" 条未显示。")}</p>
                  )}
                </div>
              </div>
            ) : (
              <div className="rounded-lg border border-border/40 bg-muted/20 p-3 text-sm text-muted-foreground">{translateText("未发现关联转发规则。")}</div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleteTunnel(null)}>{translateText("取消")}</Button>
            <Button
              variant="destructive"
              disabled={!deleteTunnel || deleteMutation.isPending || deleteImpactQuery.isLoading}
              onClick={() => deleteTunnel && deleteMutation.mutate({ id: deleteTunnel.id, confirmRules: true })}
            >
              {deleteMutation.isPending ? translateText("删除中...") : translateText("确认删除")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={showCreateTypeDialog} onOpenChange={setShowCreateTypeDialog}>
        <DialogContent className="h-[min(92svh,48rem)] w-[calc(100vw-1rem)] max-w-[95vw] grid-cols-1 grid-rows-[auto_minmax(0,1fr)_auto] gap-0 overflow-hidden p-0 sm:max-w-xl sm:p-0">
          <DialogHeader className="shrink-0 px-3.5 pb-2 pt-3.5 pr-12 sm:px-4 sm:pr-12 sm:pt-4">
            <DialogTitle>{translateText("新增链路")}</DialogTitle>
          </DialogHeader>
          <div className="dialog-scroll-area min-h-0 min-w-0 touch-pan-y space-y-2.5 overflow-y-auto overscroll-contain px-3.5 py-2.5 sm:px-4">
                {selectedCreateType === "tunnel" ? (
                  <>
                    <div className="space-y-2">
                      <Label>{translateText("隧道名称")}</Label>
                      <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder={translateText("例如: 华东-香港隧道")} />
                    </div>
                    <div className="space-y-2">
                      <Label>{translateText("入口组")}</Label>
                      <Select
                        value={form.entryGroupId ? String(form.entryGroupId) : "none"}
                        disabled={isReverseTunnel(form)}
                        onValueChange={(value) => setForm((prev) => applyEntryGroupToTunnelForm(prev, value === "none" ? null : Number(value)))}
                      >
                        <SelectTrigger>
                          <SelectValue placeholder={translateText("选择已保存入口组")} />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="none">{translateText("不使用入口组")}</SelectItem>
                          {usableEntryGroups.length === 0 ? (
                            <div className="px-2 py-4 text-center text-xs text-muted-foreground">{translateText("暂无可用入口组")}</div>
                          ) : usableEntryGroups.map((group: any) => (
                            <SelectItem key={group.id} value={String(group.id)} textValue={group.name}>
                              <span className="inline-flex min-w-0 flex-col">
                                <span className="truncate">{group.name}</span>
                                <span className="truncate text-xs text-muted-foreground">{String(group.domain || "-")}</span>
                              </span>
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <p className="text-xs text-muted-foreground">
                        {form.entryGroupId ? translateText("入口组提供入口，下方主机从中转或出口开始配置。") : translateText("未使用入口组时，下方第一台主机作为入口。")}
                      </p>
                    </div>
                    <div className="space-y-2">
                      <MultiHopEditor
                        hosts={hosts || []}
                        headerLabel={translateText("主机链路")}
                        initialHopIds={form.hopHostIds}
                        initialHopConnectHosts={form.hopConnectHosts}
                        maxHops={isReverseTunnel(form) ? 2 : MAX_TUNNEL_HOPS}
                        hideConnectOptions={isReverseTunnel(form)}
                        externalEntry={!!form.entryGroupId}
                        externalExit={!!form.exitGroupId}
                        relayMode={form.relayMode}
                        relayModeSupported={tunnelRelayFailoverSupported(form.mode)}
                        onRelayModeChange={(relayMode) => setForm((prev) => ({ ...prev, relayMode }))}
                        fixedExitHostIds={form.exitGroupId ? exitMembersForGroup(form.exitGroupId).map((member: any) => Number(member.hostId || 0)).filter((id: number) => id > 0) : []}
                        excludedHostIds={externalTunnelHostIds(form.entryGroupId, form.exitGroupId)}
                        onChange={(ids) => {
                          setForm((prev) => {
                            const normalizedConnectHosts = normalizeHopConnectHostsForHosts(prev.hopConnectHosts, ids, hosts, !!prev.entryGroupId);
                            const nextEntry = prev.entryGroupId ? prev.entryHostId : (ids[0] ?? null);
                            const nextExit = prev.exitGroupId ? prev.exitHostId : (ids.length > 1 ? ids[ids.length - 1] : null);
                            if (
                              sameNumberArray(prev.hopHostIds, ids)
                              && prev.entryHostId === nextEntry
                              && prev.exitHostId === nextExit
                              && sameNullableStringArray(prev.hopConnectHosts, normalizedConnectHosts)
                            ) {
                              return prev;
                            }
                            const nextForm = {
                              ...prev,
                              hopHostIds: ids,
                              entryHostId: nextEntry,
                              exitHostId: nextExit,
                              hopConnectHosts: normalizedConnectHosts,
                              loadBalanceExits: prev.exitGroupId ? prev.loadBalanceExits : prev.loadBalanceExits.filter((exit) => !ids.includes(Number(exit.hostId || 0))),
                            };
                            return prev.exitGroupId ? applyExitGroupToForm(nextForm, prev.exitGroupId) : nextForm;
                          });
                        }}
                        onConnectHostsChange={(hopConnectHosts) => {
                          setForm((prev) => {
                            const normalizedConnectHosts = normalizeHopConnectHostsForHosts(hopConnectHosts, prev.hopHostIds, hosts, !!prev.entryGroupId);
                            if (sameNullableStringArray(prev.hopConnectHosts, normalizedConnectHosts)) return prev;
                            const nextForm = { ...prev, hopConnectHosts: normalizedConnectHosts };
                            return prev.exitGroupId ? applyExitGroupToForm(nextForm, prev.exitGroupId) : nextForm;
                          });
                        }}
                      />
                    </div>
                    <div className="space-y-2">
                      <Label>{translateText("出口组")}</Label>
                      <Select
                        value={form.exitGroupId ? String(form.exitGroupId) : "none"}
                        disabled={isReverseTunnel(form)}
                        onValueChange={(value) => setForm((prev) => applyExitGroupToForm(prev, value === "none" ? null : Number(value)))}
                      >
                        <SelectTrigger>
                          <SelectValue placeholder={translateText("选择已保存出口组")} />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="none">{translateText("不使用出口组")}</SelectItem>
                          {usableExitGroups.length === 0 ? (
                            <div className="px-2 py-4 text-center text-xs text-muted-foreground">{translateText("暂无可用出口组")}</div>
                          ) : usableExitGroups.map((group: any) => (
                            <SelectItem key={group.id} value={String(group.id)} textValue={group.name}>
                              <span className="inline-flex min-w-0 flex-col">
                                <span className="truncate">{group.name}</span>
                                <span className="truncate text-xs text-muted-foreground">{groupHostSummary(group, hosts)}</span>
                              </span>
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      {form.exitGroupId ? (
                        <p className="text-xs text-muted-foreground">{translateText("出口组固定为隧道出口；策略：")}{EXIT_GROUP_STRATEGY_LABELS[normalizeExitGroupStrategy(exitGroupById.get(Number(form.exitGroupId))?.exitStrategy)]}。
                        </p>
                      ) : (
                        <p className="text-xs text-muted-foreground">{translateText("按出口组顺序使用成员，首个成员为主出口。")}</p>
                      )}
                    </div>
                    <div className="space-y-2">
                      <Label>{translateText("隧道类型")}</Label>
                      <div className={`${segmentedControlClassName} grid ${nginxTunnelEnabled ? "grid-cols-3" : "grid-cols-2"} gap-1`}>
                        <button
                          type="button"
                          onClick={() => {
                            const nextMode = enabledGostTunnelModes.includes(form.mode) ? form.mode : enabledGostTunnelModes[0];
                            if (nextMode) setTunnelMode(nextMode);
                          }}
                          disabled={gostRuntimeDisabled}
                          title={enabledGostTunnelModes.length === 0 ? unsupportedProtocolTitle : undefined}
                          aria-pressed={gostTunnelModes.includes(form.mode)}
                          className={segmentedOptionClassName(gostTunnelModes.includes(form.mode), gostRuntimeDisabled, "px-2")}
                        >
                          <Network className={segmentedIconClassName(gostTunnelModes.includes(form.mode))} />
                          <span className="truncate">GOST</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => setTunnelMode("forwardx")}
                          disabled={forwardxRuntimeDisabled}
                          title={forwardProtocolSettings.forwardx === false ? unsupportedProtocolTitle : undefined}
                          aria-pressed={form.mode === "forwardx"}
                          className={segmentedOptionClassName(form.mode === "forwardx", forwardxRuntimeDisabled, "px-2")}
                        >
                          <ShieldCheck className={segmentedIconClassName(form.mode === "forwardx")} />
                          <span className="truncate">ForwardX</span>
                        </button>
                        {nginxTunnelEnabled && <button
                          type="button"
                          onClick={() => setTunnelMode("nginx_stream")}
                          aria-pressed={isNginxTunnelModeValue(form.mode)}
                          className={segmentedOptionClassName(isNginxTunnelModeValue(form.mode), false, "px-2")}
                        >
                          <Server className={segmentedIconClassName(isNginxTunnelModeValue(form.mode))} />
                          <span className="truncate">Nginx</span>
                        </button>}
                      </div>
                    </div>
                    {gostTunnelModes.includes(form.mode) && enabledGostTunnelModes.length === 0 && (
                      <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-600">
                        {unsupportedProtocolTitle}
                      </p>
                    )}
                    {gostTunnelModes.includes(form.mode) && (
                      <div className="space-y-2">
                        <Label>{translateText("GOST 协议")}</Label>
                        <Select value={form.mode} onValueChange={(v) => setTunnelMode(v as TunnelForm["mode"])}>
                          <SelectTrigger><SelectValue /></SelectTrigger>
                          <SelectContent>
                            {enabledGostTunnelModes.map((mode) => (
                              <SelectItem key={mode} value={mode}>{tunnelModeLabels[mode]}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    )}
                    {nginxTunnelEnabled && isNginxTunnelModeValue(form.mode) && renderNginxCertFields()}
                    {form.mode !== "forwardx" && renderTunnelDirection()}
                    {renderForwardXVersionOptions()}
                    <div className="grid min-w-0 grid-cols-2 gap-3 sm:grid-cols-3 [&>*]:min-w-0">
                      {!isReverseTunnel(form) && <div className="space-y-2">
                        <Label>{translateText("出口监听端口")}</Label>
                        <Input type="number" min={0} max={65535} step={1} value={form.listenPort || ""} onChange={(e) => { setListenPortExplicit(true); setForm({ ...form, listenPort: Number(e.target.value) || 0 }); }} placeholder={translateText("自动分配")} />
                      </div>}
                      <div className="space-y-2">
                        <Label>{translateText("隧道限速 (Mbps)")}</Label>
                        <Input type="number" min={0} max={1000000} step={1} value={form.rateLimitMbps || ""} onChange={(e) => setForm({ ...form, rateLimitMbps: Number(e.target.value) || 0 })} placeholder={translateText("不限速")} />
                      </div>
                      <div className="space-y-2">
                        <Label>{translateText("流量倍率")}</Label>
                        <Input type="number" min={0.01} max={50} step={0.01} value={form.trafficMultiplier || ""} onChange={(e) => setForm({ ...form, trafficMultiplier: Number(e.target.value) || 1 })} placeholder="1" />
                      </div>
                    </div>
                    {renderTunnelRuntimeOptions()}
                  </>
                ) : (
                  <>
                    <div className="space-y-2">
                      <Label>{translateText("转发链名称")}</Label>
                      <Input
                        value={chainCreateForm.name}
                        onChange={(e) => setChainCreateForm({ ...chainCreateForm, name: e.target.value })}
                        placeholder={translateText("例如: 华东-香港转发链")}
                      />
                    </div>
                    <div className="grid min-w-0 grid-cols-2 gap-3 sm:grid-cols-[minmax(0,1fr)_120px_110px] [&>*]:min-w-0">
                      <div className="col-span-2 space-y-2 sm:col-span-1">
                        <Label>{translateText("转发工具")}</Label>
                        <Select
                          value={chainCreateForm.forwardType}
                          disabled={availableChainForwardTypes.length === 0}
                          onValueChange={(value) => setChainForwardType(value as ForwardType)}
                        >
                          <SelectTrigger><SelectValue placeholder={translateText("选择转发工具")} /></SelectTrigger>
                          <SelectContent>
                            {availableChainForwardTypes.map((type) => (
                              <SelectItem key={type} value={type}>{FORWARD_TYPE_LABELS[type]}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                      <div className="space-y-2">
                        <Label>{translateText("流量倍率")}</Label>
                        <Input type="number" min={0.01} max={50} step={0.01} value={chainCreateForm.trafficMultiplier || ""} onChange={(e) => setChainCreateForm({ ...chainCreateForm, trafficMultiplier: Number(e.target.value) || 1 })} placeholder="1" />
                      </div>
                      <div className="flex items-end">
                        <label className="flex h-10 w-full items-center justify-between rounded-md border border-border/60 px-3">
                          <span className="text-sm">{translateText("启用")}</span>
                          <Switch
                            checked={chainCreateForm.isEnabled}
                            onCheckedChange={(isEnabled) => setChainCreateForm({ ...chainCreateForm, isEnabled })}
                          />
                        </label>
                      </div>
                    </div>
                    <div className="space-y-2">
                      <Label>{translateText("入口组")}</Label>
                      <Select
                        value={chainCreateForm.entryGroupId ? String(chainCreateForm.entryGroupId) : "none"}
                        onValueChange={(value) => setChainCreateForm((prev) => applyEntryGroupToChainCreateForm(prev, value === "none" ? null : Number(value)))}
                      >
                        <SelectTrigger>
                          <SelectValue placeholder={translateText("选择已保存入口组")} />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="none">{translateText("不使用入口组")}</SelectItem>
                          {usableEntryGroups.length === 0 ? (
                            <div className="px-2 py-4 text-center text-xs text-muted-foreground">{translateText("暂无可用入口组")}</div>
                          ) : usableEntryGroups.map((group: any) => (
                            <SelectItem key={group.id} value={String(group.id)} textValue={group.name}>
                              <span className="inline-flex min-w-0 flex-col">
                                <span className="truncate">{group.name}</span>
                                <span className="truncate text-xs text-muted-foreground">{String(group.domain || "-")}</span>
                              </span>
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <p className="text-xs text-muted-foreground">
                        {chainCreateForm.entryGroupId ? translateText("入口组提供入口，下方主机从中转或出口开始配置。") : translateText("未使用入口组时，下方第一台主机作为入口。")}
                      </p>
                    </div>
                    <div className="space-y-2">
                      <Label>{translateText("链路主机顺序")}</Label>
                      <MultiHopEditor
                        hosts={hosts || []}
                        initialHopIds={chainCreateForm.hopHostIds}
                        initialHopConnectHosts={chainCreateForm.hopConnectHosts}
                        maxHops={MAX_FORWARD_GROUP_MEMBERS}
                        externalEntry={!!chainCreateForm.entryGroupId}
                        excludedHostIds={externalChainEntryHostIds(chainCreateForm.entryGroupId)}
                        onChange={(ids) => {
                          setChainCreateForm((prev) => {
                            const normalizedConnectHosts = normalizeChainConnectHostsForHosts(prev.hopConnectHosts, ids, hosts, !!prev.entryGroupId);
                            if (
                              sameNumberArray(prev.hopHostIds, ids)
                              && sameNullableStringArray(prev.hopConnectHosts, normalizedConnectHosts)
                            ) {
                              return prev;
                            }
                            return {
                              ...prev,
                              hopHostIds: ids,
                              hopConnectHosts: normalizedConnectHosts,
                            };
                          });
                        }}
                        onConnectHostsChange={(hopConnectHosts) => {
                          setChainCreateForm((prev) => {
                            const normalizedConnectHosts = normalizeChainConnectHostsForHosts(hopConnectHosts, prev.hopHostIds, hosts, !!prev.entryGroupId);
                            if (sameNullableStringArray(prev.hopConnectHosts, normalizedConnectHosts)) return prev;
                            return { ...prev, hopConnectHosts: normalizedConnectHosts };
                          });
                        }}
                      />
                    </div>
                    {renderChainRuntimeOptions()}
                  </>
                )}
          </div>
          <DialogFooter className="shrink-0 gap-2 border-t border-border/60 bg-background/95 px-3.5 py-3 sm:px-4">
            <Button variant="outline" onClick={() => setShowCreateTypeDialog(false)}>{translateText("取消")}</Button>
            <Button
              disabled={selectedCreateDisabled || isCreateTypePending || (selectedCreateType === "tunnel" && !isTunnelSupported(form))}
              onClick={selectedCreateType === "chain" ? handleChainCreateSubmit : handleSubmit}
            >
              {isCreateTypePending ? translateText("保存中...") : translateText("创建")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={showDialog} onOpenChange={setShowDialog}>
        <DialogContent className="h-[min(92svh,48rem)] w-[calc(100vw-1rem)] max-w-[95vw] grid-cols-1 grid-rows-[auto_minmax(0,1fr)_auto] gap-0 overflow-hidden p-0 sm:max-w-xl sm:p-0">
          <DialogHeader className="shrink-0 px-3.5 pb-2 pt-3.5 pr-12 sm:px-4 sm:pr-12 sm:pt-4">
            <DialogTitle>{editingId ? translateText("编辑隧道") : translateText("添加链路")}</DialogTitle>
          </DialogHeader>
          <div className="dialog-scroll-area min-h-0 min-w-0 touch-pan-y space-y-2.5 overflow-y-auto overscroll-contain px-3.5 py-2.5 sm:px-4">
            <div className="space-y-2">
              <Label>{translateText("隧道名称")}</Label>
              <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder={translateText("例如: 华东-香港隧道")} />
            </div>
            <div className="space-y-2">
              <Label>{translateText("入口组")}</Label>
              <Select
                value={form.entryGroupId ? String(form.entryGroupId) : "none"}
                disabled={isReverseTunnel(form)}
                onValueChange={(value) => setForm((prev) => applyEntryGroupToTunnelForm(prev, value === "none" ? null : Number(value)))}
              >
                <SelectTrigger>
                  <SelectValue placeholder={translateText("选择已保存入口组")} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">{translateText("不使用入口组")}</SelectItem>
                  {usableEntryGroups.length === 0 ? (
                    <div className="px-2 py-4 text-center text-xs text-muted-foreground">{translateText("暂无可用入口组")}</div>
                  ) : usableEntryGroups.map((group: any) => (
                    <SelectItem key={group.id} value={String(group.id)} textValue={group.name}>
                      <span className="inline-flex min-w-0 flex-col">
                        <span className="truncate">{group.name}</span>
                        <span className="truncate text-xs text-muted-foreground">{String(group.domain || "-")}</span>
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                {form.entryGroupId ? translateText("入口组提供入口，下方主机从中转或出口开始配置。") : translateText("未使用入口组时，下方第一台主机作为入口。")}
              </p>
            </div>
            <div className="space-y-2">
              <MultiHopEditor
                hosts={hosts || []}
                headerLabel={translateText("主机链路")}
                initialHopIds={form.hopHostIds}
                initialHopConnectHosts={form.hopConnectHosts}
                maxHops={isReverseTunnel(form) ? 2 : MAX_TUNNEL_HOPS}
                hideConnectOptions={isReverseTunnel(form)}
                externalEntry={!!form.entryGroupId}
                externalExit={!!form.exitGroupId}
                relayMode={form.relayMode}
                relayModeSupported={tunnelRelayFailoverSupported(form.mode)}
                onRelayModeChange={(relayMode) => setForm((prev) => ({ ...prev, relayMode }))}
                fixedExitHostIds={form.exitGroupId ? exitMembersForGroup(form.exitGroupId).map((member: any) => Number(member.hostId || 0)).filter((id: number) => id > 0) : []}
                excludedHostIds={externalTunnelHostIds(form.entryGroupId, form.exitGroupId)}
                onChange={(ids) => {
                  setForm((prev) => {
                    const normalizedConnectHosts = normalizeHopConnectHostsForHosts(prev.hopConnectHosts, ids, hosts, !!prev.entryGroupId);
                    const nextEntry = prev.entryGroupId ? prev.entryHostId : (ids[0] ?? null);
                    const nextExit = prev.exitGroupId ? prev.exitHostId : (ids.length > 1 ? ids[ids.length - 1] : null);
                    if (
                      sameNumberArray(prev.hopHostIds, ids)
                      && prev.entryHostId === nextEntry
                      && prev.exitHostId === nextExit
                      && sameNullableStringArray(prev.hopConnectHosts, normalizedConnectHosts)
                    ) {
                      return prev;
                    }
                    const nextForm = {
                      ...prev,
                      hopHostIds: ids,
                      entryHostId: nextEntry,
                      exitHostId: nextExit,
                      hopConnectHosts: normalizedConnectHosts,
                      loadBalanceExits: prev.exitGroupId ? prev.loadBalanceExits : prev.loadBalanceExits.filter((exit) => !ids.includes(Number(exit.hostId || 0))),
                    };
                    return prev.exitGroupId ? applyExitGroupToForm(nextForm, prev.exitGroupId) : nextForm;
                  });
                }}
                onConnectHostsChange={(hopConnectHosts) => {
                  setForm((prev) => {
                    const normalizedConnectHosts = normalizeHopConnectHostsForHosts(hopConnectHosts, prev.hopHostIds, hosts, !!prev.entryGroupId);
                    if (sameNullableStringArray(prev.hopConnectHosts, normalizedConnectHosts)) return prev;
                    const nextForm = { ...prev, hopConnectHosts: normalizedConnectHosts };
                    return prev.exitGroupId ? applyExitGroupToForm(nextForm, prev.exitGroupId) : nextForm;
                  });
                }}
              />
            </div>
            <div className="space-y-2">
              <Label>{translateText("出口组")}</Label>
              <Select
                value={form.exitGroupId ? String(form.exitGroupId) : "none"}
                disabled={isReverseTunnel(form)}
                onValueChange={(value) => setForm((prev) => applyExitGroupToForm(prev, value === "none" ? null : Number(value)))}
              >
                <SelectTrigger>
                  <SelectValue placeholder={translateText("选择已保存出口组")} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">{translateText("不使用出口组")}</SelectItem>
                  {usableExitGroups.length === 0 ? (
                    <div className="px-2 py-4 text-center text-xs text-muted-foreground">{translateText("暂无可用出口组")}</div>
                  ) : usableExitGroups.map((group: any) => (
                    <SelectItem key={group.id} value={String(group.id)} textValue={group.name}>
                      <span className="inline-flex min-w-0 flex-col">
                        <span className="truncate">{group.name}</span>
                        <span className="truncate text-xs text-muted-foreground">{groupHostSummary(group, hosts)}</span>
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {form.exitGroupId ? (
                <p className="text-xs text-muted-foreground">{translateText("出口组固定为隧道出口；策略：")}{EXIT_GROUP_STRATEGY_LABELS[normalizeExitGroupStrategy(exitGroupById.get(Number(form.exitGroupId))?.exitStrategy)]}。
                </p>
              ) : (
                <p className="text-xs text-muted-foreground">{translateText("按出口组顺序使用成员，首个成员为主出口。")}</p>
              )}
            </div>
            <div className="space-y-2">
              <Label>{translateText("隧道类型")}</Label>
              <div className={`${segmentedControlClassName} grid ${nginxTunnelEnabled ? "grid-cols-3" : "grid-cols-2"} gap-1`}>
                <button
                  type="button"
                  onClick={() => {
                    const nextMode = enabledGostTunnelModes.includes(form.mode) ? form.mode : enabledGostTunnelModes[0];
                    if (nextMode) setTunnelMode(nextMode);
                  }}
                  disabled={gostRuntimeDisabled}
                  title={enabledGostTunnelModes.length === 0 ? unsupportedProtocolTitle : undefined}
                  aria-pressed={gostTunnelModes.includes(form.mode)}
                  className={segmentedOptionClassName(gostTunnelModes.includes(form.mode), gostRuntimeDisabled, "px-2")}
                >
                  <Network className={segmentedIconClassName(gostTunnelModes.includes(form.mode))} />
                  <span className="truncate">GOST</span>
                </button>
                <button
                  type="button"
                  onClick={() => setTunnelMode("forwardx")}
                  disabled={forwardxRuntimeDisabled}
                  title={forwardProtocolSettings.forwardx === false ? unsupportedProtocolTitle : undefined}
                  aria-pressed={form.mode === "forwardx"}
                  className={segmentedOptionClassName(form.mode === "forwardx", forwardxRuntimeDisabled, "px-2")}
                >
                  <ShieldCheck className={segmentedIconClassName(form.mode === "forwardx")} />
                  <span className="truncate">ForwardX</span>
                </button>
                {nginxTunnelEnabled && <button
                  type="button"
                  onClick={() => setTunnelMode("nginx_stream")}
                  aria-pressed={isNginxTunnelModeValue(form.mode)}
                  className={segmentedOptionClassName(isNginxTunnelModeValue(form.mode), false, "px-2")}
                >
                  <Server className={segmentedIconClassName(isNginxTunnelModeValue(form.mode))} />
                  <span className="truncate">Nginx</span>
                </button>}
              </div>
            </div>
            {gostTunnelModes.includes(form.mode) && enabledGostTunnelModes.length === 0 && (
              <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-600">
                {unsupportedProtocolTitle}
              </p>
            )}
            {gostTunnelModes.includes(form.mode) && (
              <div className="space-y-2">
                <Label>{translateText("GOST 协议")}</Label>
                <Select value={form.mode} onValueChange={(v) => setTunnelMode(v as TunnelForm["mode"])}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {enabledGostTunnelModes.map((mode) => (
                      <SelectItem key={mode} value={mode}>{tunnelModeLabels[mode]}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
            {nginxTunnelEnabled && isNginxTunnelModeValue(form.mode) && renderNginxCertFields()}
            {form.mode !== "forwardx" && renderTunnelDirection()}
            {renderForwardXVersionOptions()}
            <div className="grid min-w-0 grid-cols-2 gap-3 sm:grid-cols-3 [&>*]:min-w-0">
              {!isReverseTunnel(form) && <div className="space-y-2">
                <Label>{translateText("出口监听端口")}</Label>
                <Input type="number" min={0} max={65535} step={1} value={form.listenPort || ""} onChange={(e) => { setListenPortExplicit(true); setForm({ ...form, listenPort: Number(e.target.value) || 0 }); }} placeholder={translateText("自动分配")} />
              </div>}
              <div className="space-y-2">
                <Label>{translateText("隧道限速 (Mbps)")}</Label>
                <Input type="number" min={0} max={1000000} step={1} value={form.rateLimitMbps || ""} onChange={(e) => setForm({ ...form, rateLimitMbps: Number(e.target.value) || 0 })} placeholder={translateText("不限速")} />
              </div>
              <div className="space-y-2">
                <Label>{translateText("流量倍率")}</Label>
                <Input type="number" min={0.01} max={50} step={0.01} value={form.trafficMultiplier || ""} onChange={(e) => setForm({ ...form, trafficMultiplier: Number(e.target.value) || 1 })} placeholder="1" />
              </div>
            </div>
            {renderTunnelRuntimeOptions()}
          </div>
          <DialogFooter className="shrink-0 gap-2 border-t border-border/60 bg-background/95 px-3.5 py-3 sm:px-4">
            <Button variant="outline" onClick={() => setShowDialog(false)}>{translateText("取消")}</Button>
            <Button onClick={handleSubmit} disabled={isPending || !isTunnelSupported(form)}>{isPending ? translateText("保存中...") : editingId ? translateText("保存") : translateText("创建")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default function TunnelsPage() {
  return (
    <DashboardLayout>
      <TunnelsContent />
    </DashboardLayout>
  );
}


