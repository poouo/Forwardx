import { MapPagination } from "@/components/MapPagination";
import { getFormatLocale } from "@/i18n";
import { hostNetworkSpeed, stampHostNetworkMetrics } from "@shared/hostNetworkSpeed";
import { t as translateText } from "@/i18n";
import { HintSwitch } from "@/components/ui/hint-switch";
import { useAuth } from "@/_core/hooks/useAuth";
import AnimatedStatValue from "@/components/AnimatedStatValue";
import AgentTokenManager, { type AgentTokenViewMode } from "@/components/AgentTokenManager";
import AutoAnimateContainer from "@/components/AutoAnimateContainer";
import DashboardLayout from "@/components/DashboardLayout";
import { MetricReadout } from "@/components/MetricReadout";
import HostViewSelect from "@/components/hosts/HostViewSelect";
import ListSettings from "@/components/ListSettings";
import ColumnResizeHandle from "@/components/ColumnResizeHandle";
import { useHostTableLayout } from "@/hooks/useHostTableLayout";
import type { HostTableColumnId } from "@shared/hostTableLayout";
import { isOpenWrtAgentHost, isWindowsAgentHost } from "@shared/agentPlatform";
import { DEFAULT_HOST_RENEWAL_CURRENCY, HOST_RENEWAL_CURRENCIES, hostRenewalCostSchema, type HostRenewalCost } from "@shared/hostRenewalCost";
import DateTimePickerInput, {
  formatDateInputValue as formatDateTimeLocal,
  parseDateInputValue as parseDateTimeLocal,
} from "@/components/DatePickerInput";
import HostCard, { HostActionButtons } from "@/components/hosts/HostCard";
import ThemeBlocks, { themeColumnStyles } from "@/components/themes/ThemeBlocks";
import { useThemeDefinition } from "@/lib/themeRuntime";
import { themeText } from "@shared/themeViews";
import type { ThemeValues } from "@shared/themeFields";
import { getLanguage } from "@/i18n";
import HostLoad from "@/components/hosts/HostLoad";
import HostConnectionCount from "@/components/hosts/HostConnectionCount";
import HostDeleteDialog from "@/components/hosts/HostDeleteDialog";
import HostStatusNotificationSetting from "@/components/hosts/HostStatusNotificationSetting";
import HostAgentPanelUrlSetting from "@/components/hosts/HostAgentPanelUrlSetting";
import { normalizeAgentPanelUrl } from "@shared/agentPanelUrl";
import { normalizeHostCountryOverride } from "@shared/hostCountry";
import { HOST_PORT_ALLOWLIST_ERROR, parseHostPortAllowlist } from "@shared/hostPortAllowlist";
import HostReminderSettings from "@/components/hosts/HostReminderSettings";
import HostTrafficShutdownSetting from "@/components/hosts/HostTrafficShutdownSetting";
import HostAddressSelectors from "@/components/hosts/HostAddressSelectors";
import { normalizeHostDdnsIpVersion, type HostDdnsIpVersion } from "@shared/hostAddresses";
import HostGroupManager, { compareHostGroupDisplayOrder, type HostGroupView, type HostGroupViewMode } from "@/components/hosts/HostGroupManager";
import HostProbeServiceManager, { type HostProbeServiceViewMode } from "@/components/hosts/HostProbeServiceManager";
import { ProbeHistorySettingsButton } from "@/components/hosts/ProbeHistorySettingsButton";
import HostProbeServiceLatencyDialog from "@/components/hosts/HostProbeServiceLatencyDialog";
import HostStreamUnlockDialog from "@/components/hosts/HostStreamUnlockDialog";
import {
  compareVersions,
  formatBytes,
  formatHostRenewalCost,
  formatUptime,
  hostAddressText,
  hostPrimaryAddressText,
  HostRegionBadge,
  hostRegionText,
  AgentUpgradeProgress,
  isAgentUpgradeTimedOut,
  isAgentVersionBehind,
  metricUsageProgressClass,
} from "@/components/hosts/hostDisplay";
import { PersistentPagination, usePersistentPageRequest, useServerPagination } from "@/components/PersistentPagination";
import { SortableDragHandle, SortableItem, SortableReorderContext, useSortableReorder } from "@/components/SortableDragHandle";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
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
import { Progress } from "@/components/ui/progress";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { SlidingTabsList, type SlidingTabItem } from "@/components/ui/sliding-tabs";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import DataSectionLoading from "@/components/DataSectionLoading";
import { normalizeCountryCode } from "@/lib/countryFeatures";
import { normalizeForwardProtocolSettings } from "@shared/forwardTypes";
import { useUrlTab } from "@/hooks/useUrlTab";
import { pollingInterval, visiblePollingInterval } from "@/lib/polling";
import { adaptivePollingInterval } from "@/lib/queryPolicy";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import { MobileFilterToggle, mobileFilterPanelClass } from "@/components/MobileFilterToggle";
import { SummaryToggle, useSummaryCollapsed } from "@/components/SummaryToggle";
import {
  Activity,
  ArrowDown,
  ArrowDownToLine,
  ArrowUp,
  ArrowUpFromLine,
  ArrowRightLeft,
  CalendarDays,
  Clock,
  Cpu,
  Plus,
  Server,
  HardDrive,
  LayoutGrid,
  List,
  Globe,
  RadioTower,
  Download,
  Gauge,
  AlertTriangle,
  Filter,
  FolderOpen,
  Loader2,
  MemoryStick,
  RefreshCw,
  Search,
  Key,
  Rows3,
  RotateCcw,
  XCircle,
  ActivitySquare,
  FolderKanban,
} from "lucide-react";
import { GlobeEditor, GlobeWorkspace, globeTooltip, useGlobeCountries, useGlobeScene } from "@/components/GlobeWorkspace";
import { useIsMobile } from "@/hooks/useMobile";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { toast } from "@/lib/localizedToast";
const ThreeGlobe = lazy(() => import("@/components/ThreeGlobe"));
const HostFlatMap = lazy(() => import("@/components/HostFlatMap"));
const HOST_GLOBE_CLUSTER_DISTANCE_DEGREES = 2.4;
const HOST_GLOBE_LABEL_PULL_DEGREES = 8.2;
const HOST_GLOBE_LABEL_ROW_DEGREES = 3.8;
const HOST_GLOBE_MAX_LABELS_PER_COLUMN = 6;

function usePageVisible() {
  const [visible, setVisible] = useState(() => typeof document === "undefined" || document.visibilityState === "visible");
  useEffect(() => {
    const onVisibilityChange = () => setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, []);
  return visible;
}

function hostGeoCoordinate(host: any) {
  if (host?.geoLatitudeMicro == null || host?.geoLongitudeMicro == null) return null;
  const lat = Number(host.geoLatitudeMicro) / 1_000_000;
  const lng = Number(host.geoLongitudeMicro) / 1_000_000;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  return { lat, lng };
}

type HostGlobePoint = {
  host: any;
  lat: number;
  lng: number;
  displayLat: number;
  displayLng: number;
  color: string;
  glowColor: string;
  statusText: string;
  regionText: string;
  addressText: string;
  countryCode: string;
  flagUrl: string;
  label: string;
};

type HostGlobeLeaderPath = {
  point: HostGlobePoint;
  coords: Array<{ lat: number; lng: number; alt: number }>;
};

type HostGlobeCluster = {
  centerLat: number;
  centerLng: number;
  points: HostGlobePoint[];
};

function clampLatitude(lat: number) {
  return Math.max(-85, Math.min(85, lat));
}

function normalizeLongitude(lng: number) {
  if (lng < -180) return lng + 360;
  if (lng > 180) return lng - 360;
  return lng;
}

function longitudeDistanceDegrees(a: number, b: number) {
  const diff = Math.abs(a - b);
  return Math.min(diff, 360 - diff);
}

function hostCountryCode(host: any) {
  return normalizeCountryCode(host?.geoCountryCode);
}

function hostFlagUrl(host: any) {
  const countryCode = hostCountryCode(host).toLowerCase();
  return /^[a-z]{2}$/.test(countryCode) ? `https://flagcdn.com/24x18/${countryCode}.png` : "";
}

function hostGlobeLabel(host: any) {
  const name = String(host?.name || hostAddressText(host) || "-").trim();
  return name;
}

function hostGlobePointPulledOut(point: HostGlobePoint) {
  return Math.abs(point.lat - point.displayLat) > 0.01 || Math.abs(point.lng - point.displayLng) > 0.01;
}

function hostGlobeClusterDistance(point: HostGlobePoint, cluster: HostGlobeCluster) {
  const latDiff = point.lat - cluster.centerLat;
  const lngScale = Math.max(0.35, Math.cos((((point.lat + cluster.centerLat) / 2) * Math.PI) / 180));
  const lngDiff = longitudeDistanceDegrees(point.lng, cluster.centerLng) * lngScale;
  return Math.sqrt(latDiff * latDiff + lngDiff * lngDiff);
}

function buildHostGlobeClusters(points: HostGlobePoint[]) {
  const clusters: HostGlobeCluster[] = [];
  points
    .slice()
    .sort((a, b) => a.lng - b.lng || a.lat - b.lat)
    .forEach((point) => {
      const cluster = clusters.find((item) => hostGlobeClusterDistance(point, item) <= HOST_GLOBE_CLUSTER_DISTANCE_DEGREES);
      if (!cluster) {
        clusters.push({ centerLat: point.lat, centerLng: point.lng, points: [point] });
        return;
      }
      cluster.points.push(point);
      cluster.centerLat = cluster.points.reduce((sum, item) => sum + item.lat, 0) / cluster.points.length;
      cluster.centerLng = cluster.points.reduce((sum, item) => sum + item.lng, 0) / cluster.points.length;
    });
  return clusters;
}

function spreadHostGlobePoints(points: HostGlobePoint[]) {
  return buildHostGlobeClusters(points).flatMap((cluster) => {
    if (cluster.points.length <= 1) return cluster.points;
    const sorted = cluster.points.slice().sort((a, b) => String(a.host.name || "").localeCompare(String(b.host.name || "")) || Number(a.host.id || 0) - Number(b.host.id || 0));
    const lngScale = Math.max(0.36, Math.cos((cluster.centerLat * Math.PI) / 180));
    const pullLng = HOST_GLOBE_LABEL_PULL_DEGREES + Math.min(6, sorted.length * 0.55);
    const rowStep = Math.max(HOST_GLOBE_LABEL_ROW_DEGREES, Math.min(6.2, 3.2 + sorted.length * 0.35));
    return sorted.map((point, index) => {
      const column = Math.floor(index / HOST_GLOBE_MAX_LABELS_PER_COLUMN);
      const row = index % HOST_GLOBE_MAX_LABELS_PER_COLUMN;
      const columnSize = Math.min(HOST_GLOBE_MAX_LABELS_PER_COLUMN, sorted.length - column * HOST_GLOBE_MAX_LABELS_PER_COLUMN);
      const rowOffset = row - (columnSize - 1) / 2;
      return {
        ...point,
        displayLat: clampLatitude(cluster.centerLat + rowOffset * rowStep),
        displayLng: normalizeLongitude(cluster.centerLng + (pullLng + column * 6.8) / lngScale),
      };
    });
  });
}

function createHostGlobeLeaderPaths(points: HostGlobePoint[]): HostGlobeLeaderPath[] {
  return points
    .filter(hostGlobePointPulledOut)
    .map((point) => ({
      point,
      coords: [
        { lat: point.lat, lng: point.lng, alt: 0.052 },
        { lat: point.displayLat, lng: point.displayLng, alt: 0.118 },
      ],
    }));
}

function createHostGlobeLabelElement(
  point: HostGlobePoint,
  onEdit: (host: any) => void,
  onHoverChange: (point: HostGlobePoint | null) => void
) {
  const element = document.createElement("div");
  element.className = "globe-host-label";
  element.innerHTML = `
    <span style="width:7px;height:7px;flex:0 0 auto;border-radius:999px;background:${point.color};box-shadow:0 0 10px ${point.glowColor};"></span>
    <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;">${escapeTooltipHtml(point.label)}</span>
  `;
  element.title = `${point.host.name || point.label} · ${point.regionText || translateText("地区获取中")}`;
  element.addEventListener("pointerenter", () => onHoverChange(point));
  element.addEventListener("pointerleave", () => onHoverChange(null));
  element.addEventListener("mouseenter", () => onHoverChange(point));
  element.addEventListener("mouseleave", () => onHoverChange(null));
  element.addEventListener("pointerdown", (event) => event.stopPropagation());
  element.addEventListener("click", (event) => {
    event.stopPropagation();
    onHoverChange(null);
    onEdit(point.host);
  });
  return element;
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

function renderHostGlobeTooltip(point: HostGlobePoint) {
  return globeTooltip({
    title: point.host.name || "-",
    color: point.color,
    status: point.statusText,
    rows: [
      { label: translateText("地址"), value: point.addressText },
      { label: translateText("地区"), value: point.host.geoLocationApproximate
        ? `${point.regionText} · ${translateText("国家或地区级近似位置")}`
        : point.regionText || translateText("地区获取中") },
      { label: translateText("系统"), value: point.host.osInfo || translateText("系统信息未上报") },
      { label: "Agent", value: point.host.agentVersion ? `v${point.host.agentVersion}` : translateText("未上报") },
    ],
    action: translateText("点击编辑主机"),
  });
}

function HostWorldMap({
  hosts,
  flat = false,
  onEdit,
  editor,
  editorHostId,
  totalHosts = hosts.length,
  isLoadingMore = false,
}: {
  hosts: any[];
  flat?: boolean;
  onEdit: (host: any) => void;
  editor?: ReactNode;
  editorHostId?: number;
  totalHosts?: number;
  isLoadingMore?: boolean;
}) {
  const [hovered, setHovered] = useState(false);
  const [search, setSearch] = useState("");
  const scene = useGlobeScene(hovered, !!editor, flat);
  const countries = useGlobeCountries();
  const editHost = useRef(onEdit);
  useEffect(() => { editHost.current = onEdit; }, [onEdit]);

  const points = useMemo(() => {
    const rawPoints = hosts.map((host) => {
      const coord = hostGeoCoordinate(host);
      if (!coord) return null;
      const isOnline = !!host.isOnline;
      return {
        host,
        lat: coord.lat,
        lng: coord.lng,
        displayLat: coord.lat,
        displayLng: coord.lng,
        color: isOnline ? "#4ade80" : "#fbbf24",
        glowColor: isOnline ? "rgba(74,222,128,.9)" : "rgba(251,191,36,.82)",
        statusText: isOnline ? translateText("在线") : translateText("离线"),
        regionText: hostRegionText(host),
        addressText: hostAddressText(host),
        countryCode: hostCountryCode(host),
        flagUrl: hostFlagUrl(host),
        label: hostGlobeLabel(host),
      };
    })
    .filter(Boolean) as HostGlobePoint[];
    return flat ? rawPoints : spreadHostGlobePoints(rawPoints);
  }, [hosts, flat]);

  const missingCount = Math.max(0, hosts.length - points.length);
  const onlinePoints = useMemo(() => points.filter((point) => point.host.isOnline), [points]);
  const selectedPoint = editor ? points.find(point => Number(point.host.id) === editorHostId) : undefined;
  const { focus, ready } = scene;
  const lat = selectedPoint?.lat;
  const lng = selectedPoint?.lng;
  useEffect(() => {
    if (editorHostId && ready && lat !== undefined && lng !== undefined) focus({ lat, lng });
  }, [editorHostId, focus, ready, lat, lng]);
  const visiblePoints = useMemo(() => {
    const query = search.trim().toLowerCase();
    return points.filter((point) => !query || `${point.host.name} ${point.addressText} ${point.regionText}`.toLowerCase().includes(query))
      .sort((a, b) => Number(b.host.isOnline) - Number(a.host.isOnline) || String(a.host.name).localeCompare(String(b.host.name)));
  }, [points, search]);
  const labelPoints = useMemo(() => selectedPoint ? [selectedPoint] : points.slice(0, 48), [points, selectedPoint]);
  const globeLabels = useMemo(() => labelPoints.map(point => ({
    lat: point.displayLat, lng: point.displayLng, alt: 0.12,
    element: () => createHostGlobeLabelElement(point, host => editHost.current(host), value => setHovered(!!value)),
  })), [labelPoints]);
  const leaderPaths = useMemo(() => createHostGlobeLeaderPaths(labelPoints).map(({ point, coords }) => ({
    key: String(point.host.id), coords, color: point.color, opacity: 0.62, width: 1.25,
  })), [labelPoints]);
  const markers = useMemo(() => {
    const pulsing = new Set(selectedPoint ? [selectedPoint] : onlinePoints.slice(0, 80));
    return points.map(point => ({
      key: String(point.host.id), lat: point.lat, lng: point.lng, color: point.color,
      alt: point.host.isOnline ? 0.044 : 0.032, size: point === selectedPoint ? 0.014 : 0.008,
      pulse: pulsing.has(point), tooltip: () => renderHostGlobeTooltip(point), onClick: () => editHost.current(point.host),
    }));
  }, [points, onlinePoints, selectedPoint]);
  const flatMarkers = useMemo(() => flat ? points.map(point => ({
    id: Number(point.host.id), lat: point.lat, lng: point.lng,
    name: String(point.host.name || point.addressText), color: point.color,
    tooltip: () => renderHostGlobeTooltip(point), onClick: () => editHost.current(point.host),
  })) : [], [flat, points]);
  const countryCodes = useMemo(() => [...new Set(hosts.map(hostCountryCode).filter(Boolean))].sort().join(","), [hosts]);

  return (
    <GlobeWorkspace scene={scene} flat={flat} editor={editor} title={translateText(flat ? "平面主机地图" : "全球主机地图")} subtitle={translateText("节点分布 · 在线状态一览")}
      stats={[{ label: translateText("在线"), value: hosts.filter((host) => host.isOnline).length, tone: "success" }, { label: translateText("已定位"), value: `${points.length} / ${Math.max(totalHosts, hosts.length)}` }, { label: translateText("待定位"), value: missingCount, tone: missingCount ? "warning" : undefined }]}
      empty={points.length === 0 ? translateText("暂无可定位主机") : undefined}
      legend={<><span className="flex items-center gap-1.5"><span className="h-2 w-2 rounded-full bg-emerald-500" />{translateText("在线")}</span><span className="flex items-center gap-1.5"><span className="h-2 w-2 rounded-full bg-amber-400" />{translateText("离线")}</span></>}
      sidebar={<>
        <div className="space-y-3 border-b border-border/50 px-4 py-3"><div className="flex justify-between gap-2 text-xs"><h4 className="font-semibold">{translateText("节点列表")}</h4><span className="tabular-nums text-muted-foreground">{search.trim() ? visiblePoints.length + " / " : ""}{points.length}</span></div><Input className="h-8 text-xs" aria-label={translateText("搜索节点")} placeholder={translateText("搜索名称、IP 或地区")} value={search} onChange={(event) => setSearch(event.target.value)} /></div>
        <div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
          {visiblePoints.slice(0, 60).map((point) => <button type="button" key={point.host.id} className="globe-list-row" title={point.host.name} data-online={point.host.isOnline} data-active={selectedPoint?.host.id === point.host.id} aria-pressed={selectedPoint?.host.id === point.host.id} onClick={() => onEdit(point.host)}>
            <div className="flex min-w-0 items-center gap-2"><span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: point.color }} /><span className="min-w-0 flex-1 truncate text-xs font-medium">{point.host.name}</span><span className="globe-node-status shrink-0 text-[11px]">{point.statusText}</span></div><div className="ml-4 mt-1 truncate text-[11px] text-muted-foreground">{point.regionText || point.addressText}</div>
          </button>)}
          {visiblePoints.length === 0 && <p className="py-8 text-center text-xs text-muted-foreground">{translateText("暂无匹配节点")}</p>}
        </div>
        {(isLoadingMore || visiblePoints.length > 60) && <div className="border-t border-border/50 px-4 py-3 text-[11px] text-muted-foreground">{isLoadingMore ? translateText("正在补充节点") : translateText("显示前 {0} 项", [60])}</div>}
      </>}
    >
        <Suspense
          fallback={
            <div className="absolute inset-0 flex items-center justify-center text-sm text-muted-foreground">
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />{translateText(flat ? "正在加载平面地图" : "正在加载地球视图")}</div>
          }
        >
          {flat ? <HostFlatMap viewRef={scene.globeRef} size={scene.size} countries={countries} countryCodes={countryCodes}
            markers={flatMarkers} selectedId={editorHostId} animated={scene.motionEnabled} onReady={scene.setReady} /> : <ThreeGlobe
            viewRef={scene.globeRef}
            size={scene.size}
            countries={countries}
            countryCodes={countryCodes}
            primary={scene.primary}
            dark={scene.dark}
            markers={markers}
            labels={globeLabels}
            paths={leaderPaths}
            animated={scene.motionEnabled}
            autoRotate={scene.autoRotate}
            onHover={key => setHovered(key !== null)}
            onReady={scene.setReady}
          />}
        </Suspense>
    </GlobeWorkspace>
  );
}

type HostTrafficMeasureMode = "outbound" | "both" | "max";
type HostBillingCycleMonths = 1 | 3 | 6 | 12 | 24 | 36;
type HostExpiryAction = "none" | "extend_cycle";

const HOST_TRAFFIC_GB_BYTES = 1024 ** 3;

type HostFormData = {
  agentPanelUrlEnabled: boolean;
  agentPanelUrl: string;
  name: string;
  ip: string;
  countryOverrideEnabled: boolean;
  countryOverrideCode: string;
  hostType: "master" | "slave";
  networkInterface: string;
  entryIp: string;
  tunnelEntryIp: string;
  portRangeStart: number | null;
  portRangeEnd: number | null;
  portAllowlist: string;
  purchasedAt: string;
  stoppedAt: string;
  renewalAmount: string;
  renewalCurrency: HostRenewalCost["currency"];
  trafficLimitGb: string;
  trafficMeasureMode: HostTrafficMeasureMode;
  trafficFailoverEnabled: boolean;
  trafficFailoverThresholdPercent: number;
  trafficShutdownEnabled: boolean;
  trafficShutdownThresholdPercent: number;
  billingCycleMonths: HostBillingCycleMonths;
  billingMonth: number;
  billingDay: number;
  expiryHandling: HostExpiryAction;
  hostStatusNotifyEnabled: boolean;
  telegramTrafficAlertEnabled: boolean;
  trafficAlertThresholdPercent: number;
  telegramRenewalReminderEnabled: boolean;
  renewalReminderDays: number;
  trafficAutoReset: boolean;
  trafficResetDay: number;
  ddnsEnabled: boolean;
  ddnsIpVersion: HostDdnsIpVersion;
  ddnsAddressMode: "primary" | "all";
  preferredIpv4: string;
  preferredIpv6: string;
  ddnsDomain: string;
  blockHttp: boolean;
  blockSocks: boolean;
  blockTls: boolean;
};

const defaultFormData: HostFormData = {
  agentPanelUrlEnabled: false,
  agentPanelUrl: "",
  name: "",
  ip: "",
  countryOverrideEnabled: false,
  countryOverrideCode: "",
  hostType: "slave",
  networkInterface: "",
  entryIp: "",
  tunnelEntryIp: "",
  portRangeStart: null,
  portRangeEnd: null,
  portAllowlist: "",
  purchasedAt: "",
  stoppedAt: "",
  renewalAmount: "",
  renewalCurrency: DEFAULT_HOST_RENEWAL_CURRENCY,
  trafficLimitGb: "",
  trafficMeasureMode: "both",
  trafficFailoverEnabled: false,
  trafficFailoverThresholdPercent: 100,
  trafficShutdownEnabled: false,
  trafficShutdownThresholdPercent: 100,
  billingCycleMonths: 1,
  billingMonth: 1,
  billingDay: 1,
  expiryHandling: "none",
  hostStatusNotifyEnabled: true,
  telegramTrafficAlertEnabled: false,
  trafficAlertThresholdPercent: 20,
  telegramRenewalReminderEnabled: false,
  renewalReminderDays: 3,
  trafficAutoReset: false,
  trafficResetDay: 1,
  ddnsEnabled: false,
  ddnsIpVersion: "ipv4",
  ddnsAddressMode: "primary",
  preferredIpv4: "",
  preferredIpv6: "",
  ddnsDomain: "",
  blockHttp: false,
  blockSocks: false,
  blockTls: false,
};

function clampMonthlyResetDay(value: number) {
  return Math.min(31, Math.max(1, Math.floor(Number(value) || 1)));
}

function normalizeHostBillingCycleMonths(value: unknown): HostBillingCycleMonths {
  const months = Math.floor(Number(value));
  if (months === 3 || months === 6 || months === 12 || months === 24 || months === 36) return months;
  return 1;
}

function clampBillingMonth(value: number) {
  return Math.min(12, Math.max(1, Math.floor(Number(value) || 1)));
}

function clampBillingDay(value: number) {
  return Math.min(31, Math.max(1, Math.floor(Number(value) || 1)));
}

function normalizeHostExpiryAction(value: unknown): HostExpiryAction {
  return value === "extend_cycle" ? "extend_cycle" : "none";
}

function clampTrafficAlertThresholdPercent(value: number) {
  return Math.min(99, Math.max(1, Math.floor(Number(value) || 20)));
}

function clampRenewalReminderDays(value: number) {
  return Math.min(365, Math.max(1, Math.floor(Number(value) || 3)));
}

function normalizeHostTrafficMeasureMode(value: unknown): HostTrafficMeasureMode {
  if (value === "outbound" || value === "max") return value;
  return "both";
}

function hostTrafficMeasureModeLabel(value: unknown) {
  const mode = normalizeHostTrafficMeasureMode(value);
  if (mode === "outbound") return translateText("仅出向");
  if (mode === "max") return translateText("取最大值");
  return translateText("双向合计");
}

function hostTrafficUsedBytes(host: any, traffic: any) {
  const bytesIn = Math.max(0, Number(traffic?.bytesIn) || 0);
  const bytesOut = Math.max(0, Number(traffic?.bytesOut) || 0);
  const mode = normalizeHostTrafficMeasureMode(host?.trafficMeasureMode);
  if (mode === "outbound") return bytesOut;
  if (mode === "max") return Math.max(bytesIn, bytesOut);
  return bytesIn + bytesOut;
}

function formatTrafficCorrectionGbInput(bytes: number) {
  const gb = Math.max(0, Number(bytes) || 0) / HOST_TRAFFIC_GB_BYTES;
  if (gb === 0) return "0";
  return String(Number(gb.toFixed(6)));
}

function formatTrafficLimitGbInput(value: unknown) {
  const bytes = Number(value || 0);
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  const gb = bytes / HOST_TRAFFIC_GB_BYTES;
  return Number.isInteger(gb) ? String(gb) : String(Number(gb.toFixed(3)));
}

function formatBytesPerSecond(value: unknown) {
  const bytes = Number(value || 0);
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B/s";
  return `${formatBytes(bytes)}/s`;
}

function formatOptionalBytesPerSecond(value: unknown) {
  if (value === null || value === undefined) return "--";
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes < 0) return "--";
  return formatBytesPerSecond(bytes);
}

function formatOptionalBytes(value: unknown) {
  if (value === null || value === undefined) return "--";
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes < 0) return "--";
  return formatBytes(bytes);
}

function metricBytesOrNull(value: unknown) {
  if (value === null || value === undefined) return null;
  const bytes = Number(value);
  return Number.isFinite(bytes) ? Math.max(0, bytes) : null;
}


function systemNetworkTotalTitle(metric: any) {
  const bytesIn = metricBytesOrNull(metric?.networkIn);
  const bytesOut = metricBytesOrNull(metric?.networkOut);
  const total = bytesIn === null && bytesOut === null ? null : (bytesIn ?? 0) + (bytesOut ?? 0);
  return [
    translateText("\u7cfb\u7edf\u7d2f\u8ba1\u6d41\u91cf\uff08\u7cfb\u7edf\u91cd\u542f\u540e\u91cd\u7f6e\uff09"),
    translateText("入向 {0}", [formatOptionalBytes(bytesIn)]),
    translateText("出向 {0}", [formatOptionalBytes(bytesOut)]),
    translateText("合计 {0}", [formatOptionalBytes(total)]),
  ].join("\n");
}
function clampPercent(value: unknown) {
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return Math.max(0, Math.min(100, Math.round(num)));
}

function formatUsagePercent(value: unknown) {
  const percent = clampPercent(value);
  return percent === null ? "--" : `${percent}%`;
}

function formatMetricSizeDetail(used: unknown, total: unknown) {
  const usedBytes = Number(used);
  const totalBytes = Number(total);
  if (!Number.isFinite(usedBytes) || usedBytes <= 0) return "";
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return formatBytes(usedBytes);
  return `${formatBytes(usedBytes)} / ${formatBytes(totalBytes)}`;
}

const hostListDayMs = 24 * 60 * 60 * 1000;

function parseHostDateTime(value: unknown) {
  if (!value) return null;
  const ms = value instanceof Date
    ? value.getTime()
    : typeof value === "number"
      ? value
      : Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

function formatHostDateTimeText(value: unknown) {
  const ms = parseHostDateTime(value);
  if (ms === null) return "--";
  return new Date(ms).toLocaleString(getFormatLocale(), { hour12: false });
}

function formatHostRemainingDays(purchasedAt: unknown, stoppedAt: unknown) {
  const purchasedMs = parseHostDateTime(purchasedAt);
  const stoppedMs = parseHostDateTime(stoppedAt);
  if (purchasedMs === null || stoppedMs === null || stoppedMs <= purchasedMs) return "--";
  const remainingMs = stoppedMs - Date.now();
  if (remainingMs <= 0) return translateText("已到期");
  if (remainingMs < hostListDayMs) return translateText("不足1天");
  return translateText("{0}天", [Math.ceil(remainingMs / hostListDayMs)]);
}

function formatHostUptimeTitle(uptime: unknown, uptimeText: string) {
  const seconds = Number(uptime);
  if (!Number.isFinite(seconds) || seconds < 0) return translateText("运行时间：--");
  const startedAt = new Date(Date.now() - seconds * 1000);
  return translateText("运行时间：{0}\n启动时间：{1}", [uptimeText, startedAt.toLocaleString(getFormatLocale(), { hour12: false })]);
}

function formatHostExpiryTitle(stoppedAt: unknown, remainingDays: string) {
  const stoppedAtText = formatHostDateTimeText(stoppedAt);
  if (stoppedAtText === "--") return translateText("到期时间：--");
  return translateText("到期时间：{0}\n剩余时间：{1}", [stoppedAtText, remainingDays]);
}

function hostRemainingClass(value: string) {
  if (value === translateText("已到期")) return "text-destructive";
  if (value === translateText("不足1天")) return "text-amber-500";
  if (value === "--") return "text-muted-foreground";
  return "text-emerald-500";
}

function HostListResourceRow({
  icon: Icon,
  label,
  value,
  detail,
  isOnline,
}: {
  icon: typeof ActivitySquare;
  label: string;
  value: unknown;
  detail?: string;
  isOnline: boolean;
}) {
  const percent = clampPercent(value);
  const progressValue = percent ?? 0;
  const progressClass = percent === null
    ? "h-1.5 bg-muted [&>div]:bg-muted-foreground/20"
    : metricUsageProgressClass(progressValue, isOnline);
  const tooltip = [
    `${label}: ${formatUsagePercent(value)}`,
    detail,
  ].filter(Boolean).join("\n");
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <div className="min-w-0 cursor-help rounded-sm px-1 py-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50" tabIndex={0} aria-label={tooltip}>
          <div className="flex min-w-0 items-center justify-between gap-1.5">
            <div className="flex min-w-0 items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
              <Icon className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">{label}</span>
            </div>
            <span className="shrink-0 text-right text-[11px] font-semibold tabular-nums text-foreground">{formatUsagePercent(value)}</span>
          </div>
          <Progress value={progressValue} className={cn(progressClass, "mt-1.5 w-full min-w-0")} />
        </div>
      </TooltipTrigger>
      <TooltipContent collisionPadding={12} className="max-w-[260px] whitespace-pre-line text-xs">
        {tooltip || `${label}: --`}
      </TooltipContent>
    </Tooltip>
  );
}

function HostListFlowPair({
  inValue,
  outValue,
  inTitle,
  outTitle,
}: {
  inValue: string;
  outValue: string;
  inTitle?: string;
  outTitle?: string;
}) {
  return (
    <div
      className="mx-auto grid w-[96px] max-w-full grid-cols-[12px_minmax(0,1fr)] items-center gap-x-1.5 gap-y-1 text-xs tabular-nums"
      title={`${inTitle || inValue}\n${outTitle || outValue}`}
    >
      <ArrowDown className="h-3 w-3 text-emerald-500" />
      <span className="min-w-0 truncate text-right font-medium text-emerald-500">{inValue}</span>
      <ArrowUp className="h-3 w-3 text-muted-foreground" />
      <span className="min-w-0 truncate text-right font-medium text-foreground">{outValue}</span>
    </div>
  );
}

function HostListStatusBadge({ host }: { host: any }) {
  const online = !!host?.isOnline;
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[11px] font-medium leading-none"
      title={online ? translateText("Agent 在线") : translateText("Agent 离线")}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${online ? "bg-emerald-500" : "bg-destructive"}`} />
      <span className={online ? "text-emerald-500" : "text-destructive"}>{online ? translateText("在线") : translateText("离线")}</span>
    </span>
  );
}

function HostSummaryCard({
  title,
  value,
  subtitle,
  icon: Icon,
  loading,
  cacheKey,
  className,
}: {
  title: string;
  value: string;
  subtitle?: string;
  icon: typeof ActivitySquare;
  loading?: boolean;
  cacheKey: string;
  className?: string;
}) {
  return (
    <Card hoverable disableEnterAnimation className={`h-full border-border/60 ${className || ""}`.trim()}>
      <CardContent className="h-full p-4">
        <MetricReadout title={title} icon={Icon} value={
            <AnimatedStatValue
              as="span"
              value={value}
              loading={loading}
              cacheKey={cacheKey}
              fallbackValue="0"
              className="block truncate"
              title={value}
            />
        } hint={subtitle} />
      </CardContent>
    </Card>
  );
}

function HostTrafficDirectionStat({
  label,
  value,
  icon: Icon,
  direction,
  loading,
  cacheKey,
  animated = true,
  className,
}: {
  label: string;
  value: string;
  icon: typeof ActivitySquare;
  direction: "inbound" | "outbound";
  loading?: boolean;
  cacheKey: string;
  animated?: boolean;
  className?: string;
}) {
  return (
    <div className={`min-w-0 ${className || ""}`.trim()}>
      <div className="flex items-center gap-2">
        <Icon aria-hidden="true" strokeWidth={1.5} className={cn("h-4 w-4 shrink-0", direction === "inbound" ? "text-chart-1" : "text-chart-2")} />
        <div className="min-w-0 flex-1">
          <p className="text-xs text-muted-foreground">{label}</p>
          {animated ? (
            <AnimatedStatValue
              as="p"
              value={value}
              loading={loading}
              cacheKey={cacheKey}
              fallbackValue="0 B/s"
              className="mt-1 block truncate text-base font-semibold leading-tight tabular-nums sm:text-lg"
              title={value}
            />
          ) : (
            <p
              className="mt-1 truncate text-base font-semibold leading-tight tabular-nums sm:text-lg"
              title={value}
            >
              {value}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

function HostTrafficSummaryCard({
  title,
  inValue,
  outValue,
  icon: Icon,
  loading,
  cacheKey,
  animated = true,
  className,
}: {
  title: string;
  inValue: string;
  outValue: string;
  icon: typeof ActivitySquare;
  loading?: boolean;
  cacheKey: string;
  animated?: boolean;
  className?: string;
}) {
  return (
    <Card hoverable disableEnterAnimation className={`h-full border-border/60 ${className || ""}`.trim()}>
      <CardContent className="h-full p-3 sm:p-4">
        <div className="pearl-metric-heading">
          <p className="pearl-metric-label">{title}</p>
          <span aria-hidden="true" className="pearl-metric-icon"><Icon className="h-4 w-4" strokeWidth={1.5} /></span>
        </div>
        <div className="mt-2 grid gap-2 sm:grid-cols-2 sm:gap-3">
          <HostTrafficDirectionStat
            label={translateText("入向")}
            value={inValue}
            loading={loading}
            cacheKey={`${cacheKey}.in`}
            animated={animated}
            icon={ArrowDownToLine}
            direction="inbound"
          />
          <HostTrafficDirectionStat
            label={translateText("出向")}
            value={outValue}
            loading={loading}
            cacheKey={`${cacheKey}.out`}
            animated={animated}
            icon={ArrowUpFromLine}
            direction="outbound"
          />
        </div>
      </CardContent>
    </Card>
  );
}

type HostViewMode = "card" | "compact-card" | "table" | "map" | "flat-map";
type HostPageSize = 12 | 24 | 36 | 48;
type HostManageTab = "hosts" | "groups" | "services" | "tokens";
type HostManageFilterStats = { filtered: number; total: number };
type HostDialogTab = "basic" | "other";

const HOST_MANAGE_TABS_ADMIN = ["hosts", "groups", "tokens", "services"] as const;
const HOST_MANAGE_TABS_USER = ["hosts"] as const;
const HOST_MANAGE_TAB_ITEMS_ADMIN = [
  { value: "hosts", label: translateText("主机管理"), icon: Server },
  { value: "groups", label: translateText("分组管理"), icon: FolderKanban },
  { value: "tokens", label: translateText("Agent 管理"), icon: Key },
  { value: "services", label: translateText("服务管理"), icon: Rows3 },
] as const satisfies readonly SlidingTabItem<HostManageTab>[];
const HOST_MANAGE_TAB_ITEMS_USER = [
  { value: "hosts", label: translateText("主机管理"), icon: Server },
] as const satisfies readonly SlidingTabItem<HostManageTab>[];

const HOST_MANAGE_FILTER_CONFIG: Record<HostManageTab, { placeholder: string; unit: string }> = {
  hosts: { placeholder: translateText("搜索主机 / IP / 系统 / Agent 版本"), unit: translateText("台") },
  groups: { placeholder: translateText("搜索分组 / 主机名称 / 状态"), unit: translateText("组") },
  tokens: { placeholder: translateText("搜索 Agent / Token / 备注 / 状态 / 关联主机"), unit: translateText("个") },
  services: { placeholder: translateText("搜索服务 / 目标地址 / 类型 / 主机范围"), unit: translateText("项") },
};

const HOST_DIALOG_TABS = [
  { value: "basic", label: translateText("基础信息"), icon: Server },
  { value: "other", label: translateText("其他配置"), icon: Gauge },
] as const;

const HOST_MANAGE_TAB_STORAGE_KEY = "forwardx.hosts.manageTab";
const HOST_VIEW_MODE_STORAGE_KEY = "forwardx.hosts.viewMode";
const HOST_PAGE_SIZE_STORAGE_KEY = "forwardx.hosts.pageSize";
const HOST_PAGE_SIZE_OPTIONS: HostPageSize[] = [12, 24, 36, 48];
const AGENT_TOKEN_VIEW_MODE_STORAGE_KEY = "forwardx.agentTokens.viewMode";
const HOST_PROBE_SERVICE_VIEW_MODE_STORAGE_KEY = "forwardx.hostProbeServices.viewMode";
const HOST_GROUP_VIEW_MODE_STORAGE_KEY = "forwardx.hostGroups.viewMode";

function getStoredHostPageSize(fallback: HostPageSize = 12): HostPageSize {
  if (typeof window === "undefined") return fallback;
  try {
    const value = Number(window.localStorage.getItem(HOST_PAGE_SIZE_STORAGE_KEY)) as HostPageSize;
    return HOST_PAGE_SIZE_OPTIONS.includes(value) ? value : fallback;
  } catch {
    return fallback;
  }
}

function storeHostPageSize(pageSize: HostPageSize) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(HOST_PAGE_SIZE_STORAGE_KEY, String(pageSize));
  } catch {
    // The selection still works when browser storage is unavailable.
  }
}

function getStoredHostViewMode(): HostViewMode {
  if (typeof window === "undefined") return "card";
  try {
    const value = window.localStorage.getItem(HOST_VIEW_MODE_STORAGE_KEY);
    return value === "compact-card" || value === "table" || value === "map" || value === "flat-map" ? value : "card";
  } catch {
    return "card";
  }
}

function storeHostViewMode(viewMode: HostViewMode) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(HOST_VIEW_MODE_STORAGE_KEY, viewMode);
  } catch {
    // Ignore storage failures so the page still works in restricted browsers.
  }
}

function getStoredAgentTokenViewMode(): AgentTokenViewMode {
  if (typeof window === "undefined") return "card";
  try {
    const value = window.localStorage.getItem(AGENT_TOKEN_VIEW_MODE_STORAGE_KEY);
    return value === "table" ? "table" : "card";
  } catch {
    return "card";
  }
}

function storeAgentTokenViewMode(viewMode: AgentTokenViewMode) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(AGENT_TOKEN_VIEW_MODE_STORAGE_KEY, viewMode);
  } catch {
    // Ignore storage failures so the page still works in restricted browsers.
  }
}

function getStoredHostProbeServiceViewMode(): HostProbeServiceViewMode {
  if (typeof window === "undefined") return "card";
  try {
    const value = window.localStorage.getItem(HOST_PROBE_SERVICE_VIEW_MODE_STORAGE_KEY);
    return value === "table" ? "table" : "card";
  } catch {
    return "card";
  }
}

function storeHostProbeServiceViewMode(viewMode: HostProbeServiceViewMode) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(HOST_PROBE_SERVICE_VIEW_MODE_STORAGE_KEY, viewMode);
  } catch {
    // Ignore storage failures so the page still works in restricted browsers.
  }
}

function getStoredHostGroupViewMode(): HostGroupViewMode {
  if (typeof window === "undefined") return "card";
  try {
    const value = window.localStorage.getItem(HOST_GROUP_VIEW_MODE_STORAGE_KEY);
    return value === "table" ? "table" : "card";
  } catch {
    return "card";
  }
}

function storeHostGroupViewMode(viewMode: HostGroupViewMode) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(HOST_GROUP_VIEW_MODE_STORAGE_KEY, viewMode);
  } catch {
    // Ignore storage failures so the page still works in restricted browsers.
  }
}

function hostGroupHostIds(group: HostGroupView | null | undefined) {
  if (!group) return [];
  const rawIds = Array.isArray(group.hostIds)
    ? group.hostIds
    : (group.members || []).map((member) => member.hostId);
  return Array.from(new Set(rawIds
    .map((id) => Math.floor(Number(id)))
    .filter((id) => Number.isInteger(id) && id > 0)));
}

function hostMatchesTextFilter(host: any, query: string) {
  const tokens = query
    .toLowerCase()
    .split(/\s+/)
    .map((token) => token.trim())
    .filter(Boolean);
  if (tokens.length === 0) return true;
  const haystack = [
    host?.id,
    host?.name,
    host?.ip,
    host?.ipv4,
    host?.ipv6,
    host?.entryIp,
    host?.tunnelEntryIp,
    host?.osInfo,
    host?.cpuInfo,
    host?.agentVersion,
    host?.hostType,
  ].map((value) => String(value || "").toLowerCase()).join(" ");
  return tokens.every((token) => haystack.includes(token));
}

type HostCategory = "offline" | "ungrouped";
type HostGroupFilter = number | "all" | HostCategory;

function HostGroupFilterBar({
  groups,
  totalHosts,
  groupCounts,
  categoryCounts,
  selectedGroupId,
  onSelectGroup,
}: {
  groups: HostGroupView[];
  totalHosts: number;
  groupCounts: Record<number, number>;
  categoryCounts?: Record<HostCategory, number>;
  selectedGroupId: HostGroupFilter;
  onSelectGroup: (groupId: HostGroupFilter) => void;
}) {
  const chipClass = (active: boolean) => [
    "inline-flex h-9 shrink-0 items-center gap-2 rounded-md border px-3 text-sm transition-colors",
    active
      ? "border-chart-1/35 bg-chart-1/10 text-chart-1 shadow-sm"
      : "border-border/45 bg-card/60 text-muted-foreground hover:bg-muted/45 hover:text-foreground",
  ].join(" ");
  const filters = [
    { id: "all" as const, label: translateText("全部"), count: totalHosts, icon: Server },
    ...groups.map((group) => ({ id: Number(group.id), label: group.name, count: groupCounts[Number(group.id)] ?? 0, icon: FolderKanban })),
    { id: "offline" as const, label: translateText("离线"), count: categoryCounts?.offline, icon: XCircle },
    { id: "ungrouped" as const, label: translateText("未分组"), count: categoryCounts?.ungrouped, icon: FolderOpen },
  ];

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2 rounded-lg border border-border/40 bg-card/50 p-2 backdrop-blur-md">
      {filters.map(({ id, label, count, icon: Icon }) => {
        const active = selectedGroupId === id;
        return (
          <button key={id} type="button" aria-pressed={active} className={chipClass(active)} onClick={() => onSelectGroup(id)} title={label}>
            <Icon aria-hidden="true" className="h-3.5 w-3.5" />
            <span className="max-w-[160px] truncate">{label}</span>
            {count !== undefined && <span className={cn("rounded px-1.5 py-0.5 text-[11px] tabular-nums", active ? "bg-chart-1/15 text-chart-1" : "bg-background/70 text-muted-foreground")}>{count}</span>}
          </button>
        );
      })}
    </div>
  );
}

function HostsContent() {
  const isMobile = useIsMobile();
  const { user } = useAuth();
  const managedTheme = useThemeDefinition();
  const themeHosts = managedTheme?.manifest.views?.hosts;
  const tableLayout = useHostTableLayout(user);
  const utils = trpc.useUtils();
  const pageVisible = usePageVisible();
  const [viewMode, setViewMode] = useState<HostViewMode>(() => getStoredHostViewMode());
  useEffect(() => {
    setViewMode(themeHosts?.defaultView || getStoredHostViewMode());
  }, [managedTheme?.revision]);
  const [activeManageTab, setActiveManageTab] = useUrlTab<HostManageTab>({
    values: user?.role === "admin" ? HOST_MANAGE_TABS_ADMIN : HOST_MANAGE_TABS_USER,
    defaultValue: "hosts",
    storageKey: HOST_MANAGE_TAB_STORAGE_KEY,
  });
  const [selectedHostGroupId, setSelectedHostGroupId] = useState<HostGroupFilter>("all");
  const [hostGroupCreateSignal, setHostGroupCreateSignal] = useState(0);
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const [summaryCollapsed, setSummaryCollapsed] = useSummaryCollapsed("hosts");
  const [manageSearchQueries, setManageSearchQueries] = useState<Record<HostManageTab, string>>({
    hosts: "",
    groups: "",
    tokens: "",
    services: "",
  });
  const [bulkUpgradeDialogOpen, setBulkUpgradeDialogOpen] = useState(false);
  const [hostSearchQuery, setHostSearchQuery] = useState("");
  useEffect(() => {
    const text = manageSearchQueries.hosts.trim();
    if (!text) { setHostSearchQuery(""); return; }
    const timer = setTimeout(() => setHostSearchQuery(text), 200);
    return () => clearTimeout(timer);
  }, [manageSearchQueries.hosts]);
  const [hostPageSize, setHostPageSize] = useState<HostPageSize>(() => getStoredHostPageSize());
  const hostPageRequest = usePersistentPageRequest("forwardx.hosts.page");
  const handleHostPageSizeChange = (value: string) => {
    const nextPageSize = Number(value) as HostPageSize;
    if (!HOST_PAGE_SIZE_OPTIONS.includes(nextPageSize) || nextPageSize === hostPageSize) return;
    hostPageRequest.setPage(1);
    setHostPageSize(nextPageSize);
    storeHostPageSize(nextPageSize);
  };
  const hostGroupId = typeof selectedHostGroupId === "number" ? selectedHostGroupId : null;
  const hostCategory = typeof selectedHostGroupId === "string" && selectedHostGroupId !== "all" ? selectedHostGroupId : undefined;
  const hostFilter = { search: hostSearchQuery, groupId: hostGroupId, category: hostCategory };
  const hostListRefreshInterval = visiblePollingInterval(hostCategory === "offline" ? "fast" : "slow", pageVisible);
  const managementCountsQuery = trpc.hosts.managementCounts.useQuery(undefined, {
    enabled: user?.role === "admin",
    staleTime: 25_000,
    refetchInterval: adaptivePollingInterval(hostListRefreshInterval),
    refetchOnWindowFocus: true,
  });
  const hostPageFilterKey = JSON.stringify([selectedHostGroupId, hostSearchQuery]);
  const previousHostPageFilterKey = useRef(hostPageFilterKey);
  const hostPageQuery = trpc.hosts.listPage.useQuery({
    ...hostFilter,
    page: previousHostPageFilterKey.current === hostPageFilterKey ? hostPageRequest.page : 1,
    pageSize: hostPageSize,
  }, {
    enabled: activeManageTab === "hosts",
    refetchInterval: adaptivePollingInterval(hostListRefreshInterval),
    refetchOnWindowFocus: true,
    staleTime: 25_000,
    placeholderData: (previousData) => previousData,
  });
  const isHostCategoryLoading = !!hostCategory && hostPageQuery.isPlaceholderData;
  useEffect(() => {
    if (previousHostPageFilterKey.current === hostPageFilterKey) return;
    previousHostPageFilterKey.current = hostPageFilterKey;
    hostPageRequest.setPage(1);
  }, [hostPageFilterKey, hostPageRequest.setPage]);

  const isHostMapView = activeManageTab === "hosts" && (viewMode === "map" || viewMode === "flat-map");
  const hostMapQuery = trpc.hosts.mapPoints.useInfiniteQuery({
    ...hostFilter,
    limit: 100,
  }, {
    enabled: isHostMapView,
    initialCursor: 0,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    staleTime: 25_000,
    refetchOnWindowFocus: false,
    refetchInterval: adaptivePollingInterval(hostCategory === "offline" ? hostListRefreshInterval : false),
    placeholderData: (previousData) => hostCategory ? undefined : previousData,
  });
  const mapHosts = useMemo<any[]>(
    () => hostMapQuery.data?.pages.flatMap((page) => page.items as any[]) || [],
    [hostMapQuery.data?.pages],
  );
  const mapHostTotal = Number(hostMapQuery.data?.pages[0]?.totalItems || 0);


  const needsFullHostList = activeManageTab === "groups";
  const fullHostQuery = trpc.hosts.options.useQuery(undefined, {
    enabled: needsFullHostList,
    staleTime: 25_000,
    refetchOnWindowFocus: false,
    placeholderData: (previousData: any) => previousData,
  });
  const usesFullHostDisplay = isHostMapView || needsFullHostList;
  const hosts = (isHostMapView
    ? mapHosts
    : needsFullHostList
      ? fullHostQuery.data
      : isHostCategoryLoading ? undefined : hostPageQuery.data?.items) as any[] | undefined;
  const isLoading = isHostMapView
    ? hostMapQuery.isLoading
    : needsFullHostList
      ? fullHostQuery.isLoading
      : hostPageQuery.isLoading || isHostCategoryLoading;
  const isError = isHostMapView
    ? hostMapQuery.isError && !hostMapQuery.isFetchNextPageError
    : needsFullHostList
      ? fullHostQuery.isError
      : hostPageQuery.isError;
  const error = isHostMapView ? hostMapQuery.error : needsFullHostList ? fullHostQuery.error : hostPageQuery.error;
  const refetch = () => isHostMapView
    ? hostMapQuery.refetch()
    : needsFullHostList
      ? fullHostQuery.refetch()
      : hostPageQuery.refetch();
  // Shared hosts can have a per-user API order which intentionally differs
  // from the global host sortOrder.
  const baseDisplayHosts = useMemo<any[]>(() => [...((hosts || []) as any[])], [hosts]);
  const { data: systemSettings } = trpc.system.getSettings.useQuery();
  const forwardProtocolSettings = useMemo(
    () => normalizeForwardProtocolSettings(systemSettings?.forwardProtocols),
    [systemSettings?.forwardProtocols]
  );
  const nginxFeatureEnabled = forwardProtocolSettings.nginx !== false || forwardProtocolSettings.nginx_stream !== false;
  const latestAgentVersion = useMemo(
    () => systemSettings?.agentVersion || "",
    [systemSettings?.agentVersion]
  );
  const ddnsProviderEnabled = Boolean(systemSettings?.ddns?.enabled && systemSettings?.ddns?.provider && systemSettings.ddns.provider !== "disabled");
  const notificationConfig = systemSettings?.notificationChannel === "discord" ? systemSettings.discord : systemSettings?.telegram;
  const telegramBotReady = Boolean(notificationConfig?.enabled && notificationConfig?.configured);
  const telegramBotSettingsLoaded = Boolean(systemSettings?.telegram);
  const upgradingHosts = useRef<Map<number, string | null>>(new Map());

  const [showDialog, setShowDialog] = useState(false);
  const [globeHost, setGlobeHost] = useState<{ id: number; name: string; address: string } | null>(null);
  const globeHostRequest = useRef<symbol | null>(null);
  const [hostDialogTab, setHostDialogTab] = useState<HostDialogTab>("basic");
  const [upgradeHost, setUpgradeHost] = useState<any>(null);
  const [probeLatencyHost, setProbeLatencyHost] = useState<any>(null);
  const [streamUnlockHost, setStreamUnlockHost] = useState<any>(null);
  const [resetTrafficHost, setResetTrafficHost] = useState<any>(null);
  const [resetTrafficHostId, setResetTrafficHostId] = useState<number | null>(null);
  const [trafficCorrectionHost, setTrafficCorrectionHost] = useState<any>(null);
  const [trafficCorrectionInput, setTrafficCorrectionInput] = useState("0");
  const [trafficCorrectionCurrentBytes, setTrafficCorrectionCurrentBytes] = useState(0);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [deletingHostId, setDeletingHostId] = useState<number | null>(null);
  const [hostCardModeTransitionKey, setHostCardModeTransitionKey] = useState(0);
  const [tokenViewMode, setTokenViewMode] = useState<AgentTokenViewMode>(() => getStoredAgentTokenViewMode());
  const [serviceViewMode, setServiceViewMode] = useState<HostProbeServiceViewMode>(() => getStoredHostProbeServiceViewMode());
  const [hostGroupViewMode, setHostGroupViewMode] = useState<HostGroupViewMode>(() => getStoredHostGroupViewMode());
  const hostManageTabItems = (user?.role === "admin" ? HOST_MANAGE_TAB_ITEMS_ADMIN : HOST_MANAGE_TAB_ITEMS_USER).map(item => ({
    ...item,
    badge: user?.role === "admin" ? managementCountsQuery.data?.[item.value] ?? null : hostPageQuery.data?.scopeTotalItems ?? null,
  }));
  const hostLiveRefreshInterval = visiblePollingInterval("live", pageVisible && activeManageTab === "hosts");
  // Sorted, because the ids travel as a query input: keeping the visual order here
  // would give every reorder a brand-new query key and refetch the whole summary.
  const currentPageHostIds = useMemo(
    () => (hostPageQuery.data?.items || [])
      .map((host: any) => Number(host.id))
      .filter((id: number) => Number.isInteger(id) && id > 0)
      .sort((a: number, b: number) => a - b),
    [hostPageQuery.data?.items],
  );
  const { data: hostStatusRows = [] } = trpc.hosts.statusSummary.useQuery({ hostIds: currentPageHostIds }, {
    enabled: !isHostMapView && !needsFullHostList && !!hostLiveRefreshInterval && currentPageHostIds.length > 0,
    refetchInterval: adaptivePollingInterval(hostLiveRefreshInterval),
    refetchOnWindowFocus: false,
    placeholderData: (previousData: any) => previousData,
  });
  const hostStatusById = useMemo(() => {
    const map = new Map<number, any>();
    for (const row of hostStatusRows as any[]) {
      const hostId = Number(row?.id);
      if (Number.isInteger(hostId) && hostId > 0) map.set(hostId, row);
    }
    return map;
  }, [hostStatusRows]);
  // Drag-to-reorder used to wait for the server: the mutation invalidated the host
  // page query and the list only moved once the refetch landed, so the dropped card
  // snapped back to its old slot and the whole list visibly refreshed. Holding the
  // dropped order until the refetched order arrives keeps the drop itself the only
  // movement the user sees.
  const [optimisticHostOrder, setOptimisticHostOrder] = useState<number[] | null>(null);
  const displayHosts = useMemo<any[]>(() => {
    const merged = baseDisplayHosts.map((host: any) => {
      const status = hostCategory === "offline" ? undefined : hostStatusById.get(Number(host?.id));
      return status ? { ...host, ...status } : host;
    });
    if (!optimisticHostOrder) return merged;
    const rank = new Map(optimisticHostOrder.map((hostId, index) => [hostId, index]));
    // Ignore an override that no longer describes exactly this page (paging or
    // filtering moved on) so it can never hide or duplicate a row.
    if (merged.length !== rank.size || merged.some((host: any) => !rank.has(Number(host.id)))) return merged;
    return merged.sort((a: any, b: any) => Number(rank.get(Number(a.id))) - Number(rank.get(Number(b.id))));
  }, [baseDisplayHosts, hostCategory, hostStatusById, optimisticHostOrder]);
  const hasDisplayHosts = displayHosts.length > 0 || Number(hostPageQuery.data?.totalItems || 0) > 0;
  const isInitialLoadingWithoutCache = isLoading && (!hasDisplayHosts || !!hostCategory);
  const [manageFilterStats, setManageFilterStats] = useState<Record<HostManageTab, HostManageFilterStats>>({
    hosts: { filtered: 0, total: 0 },
    groups: { filtered: 0, total: 0 },
    tokens: { filtered: 0, total: 0 },
    services: { filtered: 0, total: 0 },
  });
  const updateManageFilterStats = useCallback((tab: HostManageTab, stats: HostManageFilterStats) => {
    setManageFilterStats((current) => {
      const previous = current[tab];
      if (previous.filtered === stats.filtered && previous.total === stats.total) return current;
      return { ...current, [tab]: stats };
    });
  }, []);
  const updateGroupFilterStats = useCallback(
    (stats: HostManageFilterStats) => updateManageFilterStats("groups", stats),
    [updateManageFilterStats],
  );
  const updateTokenFilterStats = useCallback(
    (stats: HostManageFilterStats) => updateManageFilterStats("tokens", stats),
    [updateManageFilterStats],
  );
  const updateServiceFilterStats = useCallback(
    (stats: HostManageFilterStats) => updateManageFilterStats("services", stats),
    [updateManageFilterStats],
  );
  const { data: hostGroups = [], isLoading: isHostGroupsLoading } = trpc.hosts.hostGroups.useQuery(undefined, {
    enabled: user?.role === "admin",
    staleTime: 30_000,
  });
  const enabledHostGroups = useMemo(
    () => [...(hostGroups as HostGroupView[])]
      .filter((group) => group.isEnabled !== false)
      .sort(compareHostGroupDisplayOrder),
    [hostGroups],
  );
  const selectedHostGroup = useMemo(
    () => enabledHostGroups.find((group) => Number(group.id) === hostGroupId) || null,
    [enabledHostGroups, hostGroupId],
  );
  const groupFilteredDisplayHosts = useMemo(() => {
    if (!usesFullHostDisplay || hostCategory) return displayHosts;
    const hostsById = new Map(displayHosts.map((host: any) => [Number(host.id), host]));
    if (selectedHostGroupId !== "all") {
      return hostGroupHostIds(selectedHostGroup)
        .map((hostId) => hostsById.get(hostId))
        .filter(Boolean);
    }
    if (enabledHostGroups.length === 0) return displayHosts;
    const orderedHosts: any[] = [];
    const usedHostIds = new Set<number>();
    for (const group of enabledHostGroups) {
      for (const hostId of hostGroupHostIds(group)) {
        if (usedHostIds.has(hostId)) continue;
        const host = hostsById.get(hostId);
        if (!host) continue;
        usedHostIds.add(hostId);
        orderedHosts.push(host);
      }
    }
    for (const host of displayHosts) {
      const hostId = Number(host.id);
      if (usedHostIds.has(hostId)) continue;
      orderedHosts.push(host);
    }
    return orderedHosts;
  }, [displayHosts, enabledHostGroups, hostCategory, selectedHostGroup, selectedHostGroupId, usesFullHostDisplay]);
  const normalizedHostSearchQuery = hostSearchQuery.trim().toLowerCase();
  const isHostTextFiltered = normalizedHostSearchQuery.length > 0;
  const filteredDisplayHosts = useMemo(() => {
    if (!usesFullHostDisplay || hostCategory) return groupFilteredDisplayHosts;
    if (!normalizedHostSearchQuery) return groupFilteredDisplayHosts;
    return groupFilteredDisplayHosts.filter((host: any) => hostMatchesTextFilter(host, normalizedHostSearchQuery));
  }, [groupFilteredDisplayHosts, hostCategory, normalizedHostSearchQuery, usesFullHostDisplay]);
  const activeManageSearchQuery = manageSearchQueries[activeManageTab];
  const activeManageFilterConfig = HOST_MANAGE_FILTER_CONFIG[activeManageTab];
  const activeManageFilterStats = activeManageTab === "hosts"
    ? {
        filtered: Number(hostPageQuery.data?.totalItems || 0),
        total: Number(hostPageQuery.data?.scopeTotalItems || 0),
      }
    : manageFilterStats[activeManageTab];
  const hasFilteredDisplayHosts = filteredDisplayHosts.length > 0;
  const { data: hostSummary, isLoading: isHostSummaryLoading } = trpc.hosts.summary.useQuery(hostFilter, {
    enabled: activeManageTab === "hosts" && !summaryCollapsed && !!hostPageQuery.data,
    refetchInterval: adaptivePollingInterval(hostLiveRefreshInterval),
    placeholderData: (previousData) => hostCategory ? undefined : previousData,
  });
  const effectiveHostSummary = hostSummary;
  const isEffectiveHostSummaryLoading = isHostSummaryLoading;
  const [tokenCreateSignal, setTokenCreateSignal] = useState(0);
  const [serviceCreateSignal, setServiceCreateSignal] = useState(0);
  const [checkingAgentUpdate, setCheckingAgentUpdate] = useState(false);
  const lastAgentUpdateCheck = useRef(0);
  const [form, setForm] = useState<HostFormData>(defaultFormData);
  const watchMetricsMutation = trpc.hosts.watchMetrics.useMutation();

  useEffect(() => {
    if (!telegramBotSettingsLoaded || telegramBotReady) return;
    setForm((current) => {
      if (!current.telegramTrafficAlertEnabled && !current.telegramRenewalReminderEnabled) return current;
      return {
        ...current,
        telegramTrafficAlertEnabled: false,
        telegramRenewalReminderEnabled: false,
      };
    });
  }, [telegramBotSettingsLoaded, telegramBotReady]);

  const handleViewModeChange = (mode: HostViewMode) => {
    setViewMode((current) => {
      if ((current === "card" || current === "compact-card") && (mode === "card" || mode === "compact-card") && current !== mode) {
        setHostCardModeTransitionKey((value) => value + 1);
      }
      return mode;
    });
    storeHostViewMode(mode);
  };

  const handleTokenViewModeChange = (mode: AgentTokenViewMode) => {
    setTokenViewMode(mode);
    storeAgentTokenViewMode(mode);
  };

  const handleServiceViewModeChange = (mode: HostProbeServiceViewMode) => {
    setServiceViewMode(mode);
    storeHostProbeServiceViewMode(mode);
  };

  const handleHostGroupViewModeChange = (mode: HostGroupViewMode) => {
    setHostGroupViewMode(mode);
    storeHostGroupViewMode(mode);
  };

  useEffect(() => {
    if (user?.role !== "admin" && activeManageTab !== "hosts") setActiveManageTab("hosts");
  }, [activeManageTab, setActiveManageTab, user?.role]);

  useEffect(() => {
    if (hostGroupId === null || isHostGroupsLoading) return;
    const stillVisible = enabledHostGroups.some((group) => Number(group.id) === hostGroupId);
    if (!stillVisible) setSelectedHostGroupId("all");
  }, [enabledHostGroups, hostGroupId, isHostGroupsLoading]);

  const createMutation = trpc.hosts.create.useMutation({
    onSuccess: () => {
      utils.hosts.managementCounts.invalidate();
      utils.hosts.list.invalidate();
      utils.hosts.options.invalidate();
      utils.hosts.listPage.invalidate();
      utils.hosts.mapPoints.invalidate();
      utils.hosts.summary.invalidate();
      setShowDialog(false);
      resetForm();
      toast.success(translateText("主机添加成功"));
    },
    onError: (err) => toast.error(err.message || translateText("添加失败")),
  });

  const updateMutation = trpc.hosts.update.useMutation({
    onSuccess: () => {
      utils.hosts.list.invalidate();
      utils.hosts.options.invalidate();
      utils.hosts.listPage.invalidate();
      utils.hosts.mapPoints.invalidate();
      utils.hosts.getById.invalidate();
      utils.hosts.summary.invalidate();
      setShowDialog(false);
      setGlobeHost(null);
      resetForm();
      toast.success(translateText("主机更新成功"));
    },
    onError: (err) => toast.error(err.message || translateText("更新失败")),
  });

  const deleteMutation = trpc.hosts.delete.useMutation({
    onSettled: () => { void utils.hosts.deleteImpact.invalidate(); },
    onSuccess: () => {
      utils.hosts.managementCounts.invalidate();
      setDeletingHostId(null);
      utils.hosts.list.invalidate();
      utils.hosts.options.invalidate();
      utils.hosts.listPage.invalidate();
      utils.hosts.mapPoints.invalidate();
      utils.hosts.summary.invalidate();
      toast.success(translateText("主机已删除"));
    },
    onError: (err) => toast.error(err.message ? translateText(err.message) : translateText("删除失败")),
  });

  const resetHostTrafficMutation = trpc.hosts.resetTraffic.useMutation({
    onSuccess: () => {
      utils.hosts.trafficSummary.invalidate();
      utils.hosts.summary.invalidate();
      setResetTrafficHost(null);
      toast.success(translateText("流量统计已重置"));
    },
    onError: (err) => toast.error(err.message || translateText("重置流量统计失败")),
    onSettled: () => setResetTrafficHostId(null),
  });

  const correctHostTrafficMutation = trpc.hosts.correctTraffic.useMutation({
    onSuccess: () => {
      utils.hosts.traffic.invalidate();
      utils.hosts.trafficSummary.invalidate();
      utils.hosts.summary.invalidate();
      setTrafficCorrectionHost(null);
      toast.success(translateText("流量用量已修正"));
    },
    onError: (err) => toast.error(err.message || translateText("修正流量用量失败")),
  });

  const upgradeAgentMutation = trpc.hosts.requestAgentUpgrade.useMutation({
    onSuccess: (data) => {
      utils.hosts.list.invalidate();
      utils.hosts.options.invalidate();
      utils.hosts.listPage.invalidate();
      utils.hosts.mapPoints.invalidate();
      setUpgradeHost(null);
      if ((data as any)?.skippedOffline) {
        toast.info(translateText("主机离线，已跳过升级任务"));
        return;
      }
      if ((data as any)?.alreadyLatest) {
        toast.info(translateText("该 Agent 已经是最新版本"));
        return;
      }
      if (data?.skippedWindows) {
        toast.info(translateText("Windows 主机请使用新版 ZIP 安装包升级"));
        return;
      }
      if ((data as any)?.skippedOpenWrt) {
        toast.info(translateText("OpenWrt 插件不支持面板一键升级，请下载新版 IPK 软件包后在路由器上自行升级"));
        return;
      }
      toast.success(data?.pushed ? translateText("Agent 升级任务已推送，正在升级") : translateText("Agent 升级任务已记录，等待 Agent 回连后执行"));
    },
    onError: (err) => toast.error(err.message || translateText("下发升级任务失败")),
  });
  const upgradeAgentsMutation = trpc.hosts.requestAgentUpgradeMany.useMutation({
    onSuccess: (data) => {
      utils.hosts.list.invalidate();
      utils.hosts.options.invalidate();
      utils.hosts.listPage.invalidate();
      utils.hosts.mapPoints.invalidate();
      utils.hosts.upgradeCandidates.invalidate();
      setBulkUpgradeDialogOpen(false);
      const skippedLatest = (data as any)?.skippedLatest || 0;
      const skippedOffline = (data as any)?.skippedOffline || 0;
      const scheduled = (data as any)?.scheduled || 0;
      toast.success(translateText("已安排 {0} 台 Agent 滚动升级，首批推送 {1} 台{2}{3}{4}{5}", [data?.requested || 0, data?.pushed || 0, scheduled ? translateText("，等待后续批次 {0} 台", [scheduled]) : "", skippedLatest ? translateText("，跳过 {0} 台最新版本", [skippedLatest]) : "", skippedOffline ? translateText("，跳过 {0} 台离线主机", [skippedOffline]) : "", data?.skippedOpenWrt ? translateText("，跳过 {0} 台 OpenWrt 主机（请使用 IPK 自行升级）", [data.skippedOpenWrt]) : ""]) + (data?.skippedWindows ? translateText("，跳过 {0} 台 Windows 主机", [data.skippedWindows]) : ""));
    },
    onError: (err) => toast.error(err.message || translateText("批量下发升级任务失败")),
  });

  useEffect(() => {
    if (!displayHosts.length) return;
    const tracked = upgradingHosts.current;
    const currentIds = new Set<number>();
    for (const host of displayHosts as any[]) {
      currentIds.add(host.id);
      if (host.agentUpgradeRequested) {
        tracked.set(host.id, host.agentUpgradeId || null);
        continue;
      }
      if (tracked.has(host.id)) {
        const task=tracked.get(host.id);
        tracked.delete(host.id);
        if(task && task!==host.agentUpgradeId) continue;
        if(host.agentUpgradeState!=="confirmed") {
          toast.warning(translateText("{0} Agent 升级结果未确认",[host.name]));
          continue;
        }
        toast.success(translateText("{0} Agent 升级成功，当前版本 {1}", [host.name, host.agentVersion ? `v${host.agentVersion}` : translateText("已上报")]));
      }
    }
    for (const hostId of Array.from(tracked.keys())) {
      if (!currentIds.has(hostId)) tracked.delete(hostId);
    }
  }, [displayHosts, latestAgentVersion]);

  const resetForm = () => {
    setForm(defaultFormData);
    setEditingId(null);
  };

  const openCreate = () => {
    if (activeManageTab === "services") {
      setServiceCreateSignal((value) => value + 1);
      return;
    }
    if (activeManageTab === "groups") {
      setHostGroupCreateSignal((value) => value + 1);
      return;
    }
    setTokenCreateSignal((value) => value + 1);
  };

  const openEdit = (host: any, fromGlobe = false) => {
    if (!fromGlobe) {
      globeHostRequest.current = null;
      setGlobeHost(null);
    }
    setForm({
      agentPanelUrlEnabled: !!host.agentPanelUrlEnabled,
      agentPanelUrl: host.agentPanelUrl || "",
      name: host.name,
      ip: host.ip,
      countryOverrideEnabled: !!host.geoCountryCodeOverride,
      countryOverrideCode: host.geoCountryCodeOverride || "",
      hostType: host.hostType,
      networkInterface: host.networkInterface || "",
      entryIp: host.entryIp || "",
      tunnelEntryIp: host.tunnelEntryIp || "",
      portRangeStart: host.portRangeStart ?? null,
      portRangeEnd: host.portRangeEnd ?? null,
      portAllowlist: host.portAllowlist || "",
      purchasedAt: formatDateTimeLocal(host.purchasedAt),
      stoppedAt: formatDateTimeLocal(host.stoppedAt),
      renewalAmount: host.renewalCostCents == null ? "" : String(host.renewalCostCents / 100),
      renewalCurrency: HOST_RENEWAL_CURRENCIES.find(currency => currency === host.renewalCurrency) ?? DEFAULT_HOST_RENEWAL_CURRENCY,
      trafficLimitGb: formatTrafficLimitGbInput(host.trafficLimit),
      trafficMeasureMode: normalizeHostTrafficMeasureMode(host.trafficMeasureMode),
      trafficFailoverEnabled: !!host.trafficFailoverEnabled,
      trafficFailoverThresholdPercent: Math.min(100, Math.max(1, Number(host.trafficFailoverThresholdPercent) || 100)),
      trafficShutdownEnabled: !!host.trafficShutdownEnabled,
      trafficShutdownThresholdPercent: Math.min(100, Math.max(1, Number(host.trafficShutdownThresholdPercent) || 100)),
      billingCycleMonths: normalizeHostBillingCycleMonths(host.billingCycleMonths),
      billingMonth: clampBillingMonth(host.billingMonth),
      billingDay: clampBillingDay(host.billingDay),
      expiryHandling: normalizeHostExpiryAction(host.expiryHandling),
      hostStatusNotifyEnabled: host.hostStatusNotifyEnabled ?? true,
      telegramTrafficAlertEnabled: (!telegramBotSettingsLoaded || telegramBotReady) && !!host.telegramTrafficAlertEnabled,
      trafficAlertThresholdPercent: clampTrafficAlertThresholdPercent(host.trafficAlertThresholdPercent),
      telegramRenewalReminderEnabled: (!telegramBotSettingsLoaded || telegramBotReady) && !!host.telegramRenewalReminderEnabled,
      renewalReminderDays: clampRenewalReminderDays(host.renewalReminderDays),
      trafficAutoReset: !!host.trafficAutoReset,
      trafficResetDay: clampMonthlyResetDay(host.trafficResetDay || 1),
      ddnsEnabled: !!host.ddnsEnabled,
      ddnsIpVersion: normalizeHostDdnsIpVersion(host.ddnsIpVersion, host.ddnsRecordType),
      ddnsDomain: host.ddnsDomain || "",
      ddnsAddressMode: host.ddnsAddressMode === "all" ? "all" : "primary",
      preferredIpv4: host.preferredIpv4 || "",
      preferredIpv6: host.preferredIpv6 || "",
      blockHttp: !!host.blockHttp,
      blockSocks: !!host.blockSocks,
      blockTls: !!host.blockTls,
    });
    setEditingId(host.id);
    setHostDialogTab("basic");
    setShowDialog(true);
  };

  const openGlobeHostEdit = async (host: any) => {
    const id = Number(host.id);
    if (showDialog || globeHostRequest.current || !Number.isInteger(id) || id <= 0) return;
    const request = Symbol();
    const selected = { id, name: String(host.name || host.ip), address: hostAddressText(host) };
    globeHostRequest.current = request;
    setGlobeHost(selected);
    try {
      const fullHost = await utils.hosts.getById.fetch({ id });
      if (globeHostRequest.current !== request) return;
      if (!fullHost) {
        setGlobeHost(null);
        toast.error(translateText("主机不存在或当前账号无权访问"));
        return;
      }
      openEdit(fullHost, true);
    } catch (error) {
      if (globeHostRequest.current !== request) return;
      setGlobeHost(null);
      toast.error(error instanceof Error ? error.message : translateText("获取主机详情失败"));
    } finally {
      if (globeHostRequest.current === request) globeHostRequest.current = null;
    }
  };

  const handleSubmit = () => {
    if (form.agentPanelUrlEnabled && !form.agentPanelUrl.trim()) {
      toast.error(translateText("请填写 Agent 面板连接地址")); return;
    }
    if (form.agentPanelUrl.trim() && !normalizeAgentPanelUrl(form.agentPanelUrl)) {
      toast.error(translateText("Agent 面板连接地址须为有效 HTTP/HTTPS 地址，不含账号、查询参数或片段")); return;
    }
    const name = (form.name || "").trim();
    const entry = (form.entryIp || "").trim();
    const tunnelEntry = (form.tunnelEntryIp || "").trim();
    if (!name) { toast.error(translateText("请输入主机名称")); return; }
    const countryOverride = form.countryOverrideEnabled ? normalizeHostCountryOverride(form.countryOverrideCode) : null;
    if (user?.role === "admin" && form.countryOverrideEnabled && !countryOverride) {
      setHostDialogTab("basic");
      toast.error(translateText("请输入有效的两位国家或地区代码"));
      return;
    }
    if (name.length > 128) { toast.error(translateText("主机名称不能超过 128 个字符")); return; }
    if (entry.length > 253) { toast.error(translateText("入口 IP / 域名不能超过 253 个字符")); return; }
    if (tunnelEntry.length > 128) { toast.error(translateText("内网地址不能超过 128 个字符")); return; }

    const ps = form.portRangeStart;
    const pe = form.portRangeEnd;
    if ((ps != null && pe == null) || (ps == null && pe != null)) {
      toast.error(translateText("请同时填写端口区间的起始和结束值，或同时留空")); return;
    }
    if (ps != null && pe != null) {
      if (ps < 1 || ps > 65535 || pe < 1 || pe > 65535) { toast.error(translateText("端口区间必须在 1-65535 之间")); return; }
      if (ps > pe) { toast.error(translateText("端口区间起始值不能大于结束值")); return; }
    }
    const customPorts = parseHostPortAllowlist(form.portAllowlist);
    if (customPorts.invalid) {
      toast.error(translateText(HOST_PORT_ALLOWLIST_ERROR));
      return;
    }

    const ni = (form.networkInterface || "").trim();
    const purchasedAt = parseDateTimeLocal(form.purchasedAt);
    const stoppedAt = parseDateTimeLocal(form.stoppedAt);
    if (form.purchasedAt && !purchasedAt) { toast.error(translateText("机器购买时间格式不正确")); return; }
    if (form.stoppedAt && !stoppedAt) { toast.error(translateText("机器停止时间格式不正确")); return; }
    if (purchasedAt && stoppedAt && stoppedAt.getTime() <= purchasedAt.getTime()) {
      toast.error(translateText("机器停止时间必须晚于购买时间"));
      return;
    }
    const renewalAmount = form.renewalAmount.trim();
    let renewalCost: HostRenewalCost | null = null;
    if (user?.role === "admin" && renewalAmount) {
      const result = hostRenewalCostSchema.safeParse({
        amountCents: Math.round(Number(renewalAmount) * 100),
        currency: form.renewalCurrency,
      });
      if (!/^(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/.test(renewalAmount) || !result.success) {
        toast.error(translateText("请输入有效的续费金额，最多两位小数"));
        setHostDialogTab("other");
        return;
      }
      renewalCost = result.data;
    }
    const trafficLimitGb = Number(String(form.trafficLimitGb || "").trim() || 0);
    if (user?.role === "admin" && (!Number.isFinite(trafficLimitGb) || trafficLimitGb < 0)) {
      toast.error(translateText("套餐流量不能小于 0"));
      return;
    }
    if (user?.role === "admin" && form.ddnsEnabled) {
      if (!ddnsProviderEnabled) {
        toast.error(translateText("请先在系统设置内启用 DDNS 服务商"));
        return;
      }
      if (!form.ddnsDomain.trim()) {
        toast.error(translateText("开启 DDNS 服务需要填写域名"));
        return;
      }
    }
    const trafficLimitBytes = Math.round(trafficLimitGb * HOST_TRAFFIC_GB_BYTES);
    if (user?.role === "admin" && form.trafficFailoverEnabled && trafficLimitBytes <= 0) {
      toast.error(translateText("开启流量故障转移需要设置大于 0 的套餐流量"));
      return;
    }
    const trafficAlertThresholdPercent = clampTrafficAlertThresholdPercent(form.trafficAlertThresholdPercent);
    if (user?.role === "admin" && form.trafficShutdownEnabled && trafficLimitBytes <= 0) {
      toast.error(translateText("开启流量关机需要设置大于 0 的套餐流量"));
      return;
    }
    const renewalReminderDays = clampRenewalReminderDays(form.renewalReminderDays);
    const canSaveTelegramReminder = telegramBotSettingsLoaded ? telegramBotReady : true;
    const trafficConfigPayload = user?.role === "admin"
      ? {
          agentPanelUrlEnabled: form.agentPanelUrlEnabled,
          agentPanelUrl: normalizeAgentPanelUrl(form.agentPanelUrl) || null,
          purchasedAt: purchasedAt ? purchasedAt.toISOString() : null,
          stoppedAt: stoppedAt ? stoppedAt.toISOString() : null,
          renewalCost,
          trafficLimit: trafficLimitBytes,
          trafficMeasureMode: form.trafficMeasureMode,
          trafficFailoverEnabled: form.trafficFailoverEnabled,
          trafficFailoverThresholdPercent: form.trafficFailoverThresholdPercent,
          trafficShutdownEnabled: form.trafficShutdownEnabled,
          trafficShutdownThresholdPercent: form.trafficShutdownThresholdPercent,
          billingCycleMonths: normalizeHostBillingCycleMonths(form.billingCycleMonths),
          billingMonth: clampBillingMonth(form.billingMonth),
          billingDay: clampBillingDay(form.billingDay),
          expiryHandling: normalizeHostExpiryAction(form.expiryHandling),
          hostStatusNotifyEnabled: form.hostStatusNotifyEnabled,
          telegramTrafficAlertEnabled: canSaveTelegramReminder && form.telegramTrafficAlertEnabled,
          trafficAlertThresholdPercent,
          telegramRenewalReminderEnabled: canSaveTelegramReminder && form.telegramRenewalReminderEnabled,
          renewalReminderDays,
          trafficAutoReset: form.trafficAutoReset,
          trafficResetDay: clampMonthlyResetDay(form.trafficResetDay),
          ddnsEnabled: form.ddnsEnabled,
          ddnsDomain: form.ddnsDomain.trim(),
          ddnsIpVersion: form.ddnsIpVersion,
          ddnsRecordType: (form.ddnsIpVersion === "both" ? "BOTH" : form.ddnsIpVersion === "ipv6" ? "AAAA" : "A") as "A" | "AAAA" | "BOTH",
          ddnsAddressMode: form.ddnsAddressMode,
        }
      : {};
    const protocolPolicyPayload = user?.role === "admin"
      ? { blockHttp: form.blockHttp, blockSocks: form.blockSocks, blockTls: form.blockTls }
      : {};

    if (editingId) {
      updateMutation.mutate({
        id: editingId,
        preferredIpv4: form.preferredIpv4 || null,
        preferredIpv6: form.preferredIpv6 || null,
        geoCountryCodeOverride: user?.role === "admin" ? countryOverride : undefined,
        name,
        hostType: form.hostType,
        networkInterface: ni || null,
        entryIp: entry || null,
        tunnelEntryIp: tunnelEntry || null,
        portRangeStart: ps ?? null,
        portRangeEnd: pe ?? null,
        portAllowlist: customPorts.normalized || null,
        ...trafficConfigPayload,
        ...protocolPolicyPayload,
      });
    } else {
      const ip = (form.ip || entry || "unknown").trim();
      createMutation.mutate({
        name,
        ip,
        geoCountryCodeOverride: countryOverride,
        hostType: form.hostType,
        networkInterface: ni || undefined,
        entryIp: entry || undefined,
        tunnelEntryIp: tunnelEntry || undefined,
        portRangeStart: ps ?? null,
        portRangeEnd: pe ?? null,
        portAllowlist: customPorts.normalized || null,
        ...trafficConfigPayload,
        ...protocolPolicyPayload,
      });
    }
  };
  const isPending = createMutation.isPending || updateMutation.isPending;
  const customPortInputState = useMemo(() => parseHostPortAllowlist(form.portAllowlist), [form.portAllowlist]);
  const onlineCount = Number(hostPageQuery.data?.onlineItems ?? filteredDisplayHosts.filter((host: any) => !!host.isOnline).length);
  const displayedHostTotal = Number(hostPageQuery.data?.totalItems ?? (isHostMapView ? mapHostTotal : filteredDisplayHosts.length));
  const updateCount = Number(hostPageQuery.data?.outdatedItems || 0);
  const onlineOutdatedCount = Number(hostPageQuery.data?.onlineOutdatedItems || 0);
  const bulkUpgradeCandidateQuery = trpc.hosts.upgradeCandidates.useQuery(hostFilter, {
    enabled: bulkUpgradeDialogOpen,
    staleTime: 5_000,
    refetchOnWindowFocus: false,
  });
  const bulkUpgradeableHosts = useMemo(
    () => (bulkUpgradeCandidateQuery.data?.ids || []).map((id: number) => ({ id })),
    [bulkUpgradeCandidateQuery.data?.ids],
  );
  const offlineUpgradeableHostCount = Number(
    bulkUpgradeCandidateQuery.data?.offlineItems ?? hostPageQuery.data?.offlineUpgradeableItems ?? 0,
  );
  const windowsUpgradeHostCount = Number(bulkUpgradeCandidateQuery.data?.windowsItems ?? 0);
  const openWrtUpgradeHostCount = Number(bulkUpgradeCandidateQuery.data?.openWrtItems ?? 0);
  const hostPageItems = isHostMapView ? hostPageQuery.data?.items ?? [] : filteredDisplayHosts;
  const hostPagination = useServerPagination<any>(hostPageItems, Number(hostPageQuery.data?.totalItems || 0), hostPageRequest, {
    pageSize: hostPageSize,
    isReady: !hostPageQuery.isLoading && !isHostCategoryLoading && !!hostPageQuery.data,
  });
  const pagedHosts = hostPagination.items;
  const pagedHostIds = useMemo(
    () => pagedHosts.map((host: any) => Number(host.id)).filter((id) => Number.isInteger(id) && id > 0),
    [pagedHosts]
  );
  // The live metric queries are keyed by their input, so handing them the visual
  // order would rebuild the query on every reorder and blank out traffic, network
  // and resource cells until the new request resolved.
  const pagedMetricHostIds = useMemo(() => [...pagedHostIds].sort((a, b) => a - b), [pagedHostIds]);
  const pagedHostIdKey = useMemo(() => pagedMetricHostIds.join(","), [pagedMetricHostIds]);
  const hostOrderRequestRef = useRef(0);
  const beginOptimisticHostOrder = useCallback((hostIds: number[]) => {
    hostOrderRequestRef.current += 1;
    setOptimisticHostOrder(hostIds);
    return hostOrderRequestRef.current;
  }, []);
  const releaseOptimisticHostOrder = useCallback((requestId: number) => {
    // A newer drop already owns the override; that one must stay on screen.
    if (hostOrderRequestRef.current !== requestId) return;
    setOptimisticHostOrder(null);
  }, []);
  const refreshHostOrderQueries = useCallback((includeHostGroups: boolean) => Promise.all([
    utils.hosts.list.invalidate(),
    utils.hosts.options.invalidate(),
    utils.hosts.listPage.invalidate(),
    utils.hosts.mapPoints.invalidate(),
    ...(includeHostGroups ? [utils.hosts.hostGroups.invalidate()] : []),
  ]), [utils]);
  // Resync in the background instead of from `onSettled`: a mutation option is
  // awaited before the pending flag clears, which would keep sorting locked for the
  // whole refetch. The optimistic order is dropped once that refetch has landed, so
  // the list never rewinds to the pre-drop order in between.
  const resyncHostOrder = useCallback((requestId: number, includeHostGroups: boolean) => {
    void refreshHostOrderQueries(includeHostGroups)
      .catch(() => {})
      .finally(() => releaseOptimisticHostOrder(requestId));
  }, [refreshHostOrderQueries, releaseOptimisticHostOrder]);
  const reorderHostsMutation = trpc.hosts.reorder.useMutation({
    onSuccess: () => toast.success(translateText("主机顺序已更新")),
    onError: (err) => toast.error(err.message || translateText("更新主机顺序失败")),
  });
  const reorderHostGroupMembersMutation = trpc.hosts.reorderHostGroupMembers.useMutation({
    onSuccess: () => toast.success(translateText("分组主机顺序已更新")),
    onError: (err) => toast.error(err.message || translateText("更新分组主机顺序失败")),
  });
  const hostReorderPending = reorderHostsMutation.isPending || reorderHostGroupMembersMutation.isPending;
  const hostSortMode: "hosts" | "group" | null = selectedHostGroupId !== "all" && selectedHostGroup
    ? "group"
    : selectedHostGroupId === "all" && enabledHostGroups.length === 0 && !(user?.role === "admin" && isHostGroupsLoading)
      ? "hosts"
      : null;
  // Deliberately independent of the in-flight mutation: gating this on `isPending`
  // swapped the sortable grid for the animated one for the length of the request,
  // which remounted every card and read as a full page refresh after each drop.
  const hostSortingEnabled = !!hostSortMode
    && !isHostTextFiltered
    && viewMode !== "map"
    && viewMode !== "flat-map"
    && filteredDisplayHosts.length > 1;
  const hostSortable = useSortableReorder({
    items: filteredDisplayHosts,
    getId: (host: any) => Number(host.id),
    // One reorder at a time, otherwise two overlapping writes can land out of order.
    disabled: !hostSortingEnabled || hostPageQuery.isPlaceholderData || hostReorderPending,
    onReorder: (nextHosts) => {
      const groupSortId = hostSortMode === "group" ? hostGroupId : null;
      if (!groupSortId && hostSortMode !== "hosts") return;
      const hostIds = nextHosts.map((host: any) => Number(host.id)).filter((id) => Number.isInteger(id) && id > 0);
      const startIndex = (hostPagination.currentPage - 1) * hostPagination.pageSize;
      const requestId = beginOptimisticHostOrder(hostIds);
      const onError = () => releaseOptimisticHostOrder(requestId);
      const onSettled = () => resyncHostOrder(requestId, !!groupSortId);
      if (groupSortId) {
        reorderHostGroupMembersMutation.mutate({ groupId: groupSortId, hostIds, startIndex }, { onError, onSettled });
        return;
      }
      reorderHostsMutation.mutate({ ids: hostIds, startIndex }, { onError, onSettled });
    },
  });
  const hostCardListMotionKey = useMemo(
    () => [
      viewMode,
      hostCardModeTransitionKey,
      normalizedHostSearchQuery || "search-all",
      selectedHostGroupId === "all" ? "all" : `group-${selectedHostGroupId}`,
      hostPagination.currentPage,
      hostPageSize,
    ].join(":"),
    [hostCardModeTransitionKey, hostPagination.currentPage, hostPageSize, normalizedHostSearchQuery, selectedHostGroupId, viewMode],
  );
  useEffect(() => {
    if (!hostLiveRefreshInterval || !pagedMetricHostIds.length) return;
    const hostIds = pagedMetricHostIds;
    if (hostIds.length === 0) return;
    watchMetricsMutation.mutate({ hostIds });
    const timer = window.setInterval(() => {
      watchMetricsMutation.mutate({ hostIds });
    }, hostLiveRefreshInterval);
    return () => window.clearInterval(timer);
  }, [hostLiveRefreshInterval, pagedHostIdKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const { data: probeServices = [] } = trpc.hosts.probeServices.useQuery(undefined, {
    enabled: !!probeLatencyHost, staleTime: 25_000, refetchInterval: adaptivePollingInterval(pollingInterval("slow")),
  });
  const { data: hostTrafficRows = [] } = trpc.hosts.trafficSummary.useQuery(
    { hostIds: pagedMetricHostIds },
    { enabled: !!hostLiveRefreshInterval && pagedMetricHostIds.length > 0, refetchInterval: adaptivePollingInterval(hostLiveRefreshInterval) }
  );
  const hostTrafficById = useMemo(() => {
    const map = new Map<number, any>();
    for (const row of hostTrafficRows as any[]) map.set(Number(row.hostId), row);
    return map;
  }, [hostTrafficRows]);
  const { data: hostLatestMetricResponse = [], dataUpdatedAt: hostMetricReceivedAt } = trpc.hosts.latestMetricsSummary.useQuery(
    { hostIds: pagedMetricHostIds },
    { enabled: !!hostLiveRefreshInterval && pagedMetricHostIds.length > 0, refetchInterval: adaptivePollingInterval(hostLiveRefreshInterval) }
  );
  const hostLatestMetricRows = useMemo(
    () => stampHostNetworkMetrics(hostLatestMetricResponse, hostMetricReceivedAt),
    [hostLatestMetricResponse, hostMetricReceivedAt],
  );
  const hostLatestMetricById = useMemo(() => {
    const map = new Map<number, any>();
    for (const row of hostLatestMetricRows as any[]) map.set(Number(row.hostId), row);
    return map;
  }, [hostLatestMetricRows]);
  const hostLatestMetricSeriesById = useMemo(() => {
    const map = new Map<number, any[]>();
    for (const row of hostLatestMetricRows as any[]) map.set(Number(row.hostId), [row]);
    return map;
  }, [hostLatestMetricRows]);
  const renderHostCard = (host: any, options: { dragHandle?: any; sortableClassName?: string; compact?: boolean } = {}) => (
    <HostCard
      key={host.id}
      host={host}
      onEdit={openEdit}
      onDelete={setDeletingHostId}
      onUpgrade={requestAgentUpgrade}
      canUpgrade={user?.role === "admin"}
      onResetTraffic={user?.role === "admin" ? requestResetHostTraffic : undefined}
      onCorrectTraffic={user?.role === "admin" ? requestCorrectHostTraffic : undefined}
      onViewProbeLatency={setProbeLatencyHost}
      onStreamUnlock={setStreamUnlockHost}
      resetTrafficPending={resetTrafficHostId === host.id && resetHostTrafficMutation.isPending}
      traffic={hostTrafficById.get(host.id)}
      metrics={hostLatestMetricSeriesById.get(host.id) ?? null}
      latestAgentVersion={latestAgentVersion}
      refreshInterval={hostLiveRefreshInterval}
      compact={options.compact ?? viewMode === "compact-card"}
      dragHandle={options.dragHandle}
      sortableClassName={options.sortableClassName}
      theme={themeHosts}
      themeValues={themePageValues}
    />
  );
  const requestResetHostTraffic = (host: any) => {
    const hostId = Number(host?.id);
    if (!Number.isInteger(hostId) || hostId <= 0) return;
    setResetTrafficHost(host);
  };
  const confirmResetHostTraffic = () => {
    const hostId = Number(resetTrafficHost?.id);
    if (!Number.isInteger(hostId) || hostId <= 0) return;
    setResetTrafficHostId(hostId);
    resetHostTrafficMutation.mutate({ hostId });
  };
  const requestCorrectHostTraffic = (host: any) => {
    const hostId = Number(host?.id);
    if (!Number.isInteger(hostId) || hostId <= 0) return;
    const currentBytes = hostTrafficUsedBytes(host, hostTrafficById.get(hostId));
    setTrafficCorrectionHost(host);
    setTrafficCorrectionCurrentBytes(currentBytes);
    setTrafficCorrectionInput(formatTrafficCorrectionGbInput(currentBytes));
  };
  const confirmCorrectHostTraffic = () => {
    const hostId = Number(trafficCorrectionHost?.id);
    if (!Number.isInteger(hostId) || hostId <= 0) return;
    const amountGb = Number(trafficCorrectionInput.trim());
    if (!Number.isFinite(amountGb) || amountGb < 0) {
      toast.error(translateText("请输入不小于 0 的流量用量"));
      return;
    }
    const usedBytes = Math.round(amountGb * HOST_TRAFFIC_GB_BYTES);
    if (!Number.isSafeInteger(usedBytes) || usedBytes < 0) {
      toast.error(translateText("流量用量超出可保存范围"));
      return;
    }
    correctHostTrafficMutation.mutate({ hostId, usedBytes });
  };
  const isAgentLatest = (host: any) => {
    if (!latestAgentVersion || !host?.agentVersion) return false;
    return compareVersions(host.agentVersion, latestAgentVersion) >= 0;
  };
  const requestAgentUpgrade = (host: any) => {
    if (!host?.isOnline) {
      toast.info(translateText("主机离线，无法下发升级任务"));
      return;
    }
    if (isAgentLatest(host)) {
      toast.info(translateText("该 Agent 已经是最新版本"));
      return;
    }
    setUpgradeHost(host);
  };
  const confirmAgentUpgrade = () => {
    if (!upgradeHost) return;
    if (isAgentLatest(upgradeHost)) {
      toast.info(translateText("该 Agent 已经是最新版本"));
      setUpgradeHost(null);
      return;
    }
    upgradeAgentMutation.mutate({ hostId: upgradeHost.id, targetVersion: latestAgentVersion || null });
  };
  const requestAllAgentUpgrades = () => {
    if (onlineOutdatedCount === 0) {
      toast.info(translateText("暂无需要升级的 Agent"));
      return;
    }
    setBulkUpgradeDialogOpen(true);
  };
  const confirmAllAgentUpgrades = () => {
    if (bulkUpgradeableHosts.length === 0) {
      toast.info(translateText("暂无需要升级的 Agent"));
      setBulkUpgradeDialogOpen(false);
      return;
    }
    upgradeAgentsMutation.mutate({
      hostIds: bulkUpgradeableHosts.map((host: any) => Number(host.id)),
      targetVersion: latestAgentVersion || null,
    });
  };

  const handleCheckAgentUpdate = async () => {
    const now = Date.now();
    const cooldownMs = 30 * 1000;
    const waitMs = cooldownMs - (now - lastAgentUpdateCheck.current);
    if (waitMs > 0) {
      toast.info(translateText("请 {0} 秒后重试", [Math.ceil(waitMs / 1000)]));
      return;
    }
    try {
      setCheckingAgentUpdate(true);
      lastAgentUpdateCheck.current = now;
      await utils.system.getSettings.invalidate();
      const latestHosts = await utils.hosts.list.fetch();
      const latestSettings = await utils.system.getSettings.fetch();
      const agentVersion = latestSettings?.agentVersion || "";
      const count = latestHosts.filter((host: any) => isAgentVersionBehind(host.agentVersion, agentVersion)).length;
      toast.success(count > 0 ? translateText("发现 {0} 台 Agent 有新版本", [count]) : translateText("Agent 版本检查完成，暂无新版本"));
    } catch (err: any) {
      toast.error(err?.message || translateText("检查 Agent 更新失败"));
    } finally {
      setCheckingAgentUpdate(false);
    }
  };

  const renderHostTableCell = (host: any, column: HostTableColumnId) => {
    const metric = hostLatestMetricById.get(host.id);
    switch (column) {
      case "name": {
        const title = [
          String(host.name || ""),
          host.agentBootId ? `Boot ID: ${host.agentBootId}` : "",
          host.agentProcessId ? `Agent PID: ${host.agentProcessId}` : "",
          host.agentRecoveryStartedAt ? translateText("恢复开始: {0}", [formatHostDateTimeText(host.agentRecoveryStartedAt)]) : "",
          host.agentRecoveryCompletedAt ? translateText("恢复完成: {0}", [formatHostDateTimeText(host.agentRecoveryCompletedAt)]) : "",
          Number(host.agentRecoveryExpected || 0) > 0 ? translateText("恢复进度: {0}/{1}", [Number(host.agentRecoveryReady || 0), Number(host.agentRecoveryExpected || 0)]) : "",
          host.mimicRuntimeStatus ? `Mimic: ${host.mimicRuntimeStatus}` : "",
          host.mimicRuntimeMessage ? String(host.mimicRuntimeMessage) : "",
        ].filter(Boolean).join("\n");
        return <div className="flex min-w-0 items-center gap-2">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-border/50 bg-muted/20 text-muted-foreground"><Server className="h-3.5 w-3.5" /></span>
          <span className="min-w-0 truncate font-semibold" title={title}>{host.name}</span>
        </div>;
      }
      case "status": return <HostListStatusBadge host={host} />;
      case "region": return <div className="min-w-0 overflow-hidden text-xs"><HostRegionBadge host={host} compact /></div>;
      case "address": return <span className="block truncate font-mono text-xs text-muted-foreground" title={hostPrimaryAddressText(host)}>{hostPrimaryAddressText(host)}</span>;
      case "version": {
        const timedOut = isAgentUpgradeTimedOut(host);
        return <div className="flex min-w-0 flex-wrap items-center gap-1">
          <span className="font-mono text-xs text-muted-foreground">{host.agentVersion ? `v${host.agentVersion}` : "—"}</span>
          <AgentUpgradeProgress host={host} />
          {host.agentUpgradeRequested ? !host.agentUpgradeId && <Badge variant="outline" className={cn("shrink-0 whitespace-nowrap px-1 py-0 text-[11px]", timedOut ? "border-destructive/30 text-destructive" : "border-primary/25 text-primary")}>{timedOut ? translateText("超时未确认") : translateText("升级中")}</Badge>
            : isAgentVersionBehind(host.agentVersion, latestAgentVersion) && <Badge variant="outline" className="shrink-0 whitespace-nowrap border-amber-500/30 px-1 py-0 text-[11px] text-amber-500">{translateText("新版本")}</Badge>}
        </div>;
      }
      case "load": return <HostLoad metric={metric} showLabel={false} className="overflow-hidden" />;
      case "tcpConnections": return <HostConnectionCount snapshot={host.connectionStats} protocol="tcp" isOnline={!!host.isOnline} />;
      case "udpConnections": return <HostConnectionCount snapshot={host.connectionStats} protocol="udp" isOnline={!!host.isOnline} />;
      case "uptime": {
        const text = metric?.uptime == null ? "--" : formatUptime(metric.uptime);
        return <span className="block truncate text-xs tabular-nums text-muted-foreground" title={formatHostUptimeTitle(metric?.uptime, text)}>{text}</span>;
      }
      case "expiry": {
        const remaining = formatHostRemainingDays(host.purchasedAt, host.stoppedAt);
        return <span className={cn("block truncate text-xs font-medium tabular-nums", hostRemainingClass(remaining))} title={formatHostExpiryTitle(host.stoppedAt, remaining)}>{remaining}</span>;
      }
      case "renewalCost": {
        const cost = formatHostRenewalCost(host.renewalCostCents, host.renewalCurrency);
        return <span className="block truncate text-xs tabular-nums" title={cost ?? undefined}>{cost ?? "—"}</span>;
      }
      case "cpu": return <HostListResourceRow icon={Cpu} label="CPU" value={metric?.cpuUsage} detail={host.cpuInfo ? String(host.cpuInfo) : undefined} isOnline={!!host.isOnline} />;
      case "memory": return <HostListResourceRow icon={MemoryStick} label="RAM" value={metric?.memoryUsage} detail={formatMetricSizeDetail(metric?.memoryUsed, host.memoryTotal)} isOnline={!!host.isOnline} />;
      case "disk": return <HostListResourceRow icon={HardDrive} label="Disk" value={metric?.diskUsage} detail={formatMetricSizeDetail(metric?.diskUsed, metric?.diskTotal)} isOnline={!!host.isOnline} />;
      case "total": {
        const traffic = hostTrafficById.get(host.id);
        const inText = formatBytes(Number(traffic?.bytesIn || 0)), outText = formatBytes(Number(traffic?.bytesOut || 0));
        return <HostListFlowPair inValue={inText} outValue={outText} inTitle={translateText("累计入向：{0}", [inText])} outTitle={translateText("累计出向：{0}", [outText])} />;
      }
      case "network": {
        const speed = hostNetworkSpeed(metric, undefined, { isOnline: !!host.isOnline });
        return <HostListFlowPair inValue={formatOptionalBytesPerSecond(speed.in)} outValue={formatOptionalBytesPerSecond(speed.out)} inTitle={translateText("实时入向")} outTitle={translateText("实时出向")} />;
      }
      case "system": return <HostListFlowPair inValue={formatOptionalBytes(metric?.networkIn)} outValue={formatOptionalBytes(metric?.networkOut)} inTitle={systemNetworkTotalTitle(metric)} outTitle={systemNetworkTotalTitle(metric)} />;
      case "actions": return <HostActionButtons
        host={host} onEdit={openEdit} onDelete={setDeletingHostId} onUpgrade={requestAgentUpgrade}
        onResetTraffic={user?.role === "admin" ? requestResetHostTraffic : undefined}
        onCorrectTraffic={user?.role === "admin" ? requestCorrectHostTraffic : undefined}
        onViewProbeLatency={setProbeLatencyHost}
        resetTrafficPending={resetTrafficHostId === host.id && resetHostTrafficMutation.isPending}
        canUpgrade={user?.role === "admin"} className="flex items-center justify-end gap-0.5" buttonClassName="h-8 w-8"
      />;
    }
  };
  const themePageValues: ThemeValues = {
    "site.title": systemSettings?.siteTitle || "ForwardX", "site.version": systemSettings?.version || null,
    "viewer.name": user?.name || user?.username || null, "viewer.role": user?.role || null,
    "fleet.total": effectiveHostSummary?.totalHosts ?? displayedHostTotal,
    "fleet.online": effectiveHostSummary?.onlineHosts ?? onlineCount,
    "fleet.offline": Math.max(0, (effectiveHostSummary?.totalHosts ?? displayedHostTotal) - (effectiveHostSummary?.onlineHosts ?? onlineCount)),
    "fleet.networkInSpeed": effectiveHostSummary?.currentTrafficIn ?? null, "fleet.networkOutSpeed": effectiveHostSummary?.currentTrafficOut ?? null,
    "fleet.trafficIn": effectiveHostSummary?.totalTrafficIn ?? null, "fleet.trafficOut": effectiveHostSummary?.totalTrafficOut ?? null,
  };
  const themeSectionStyle = (section: "intro" | "summary" | "groups" | "list" | "outro") => themeHosts?.sections ? { order: themeHosts.sections.indexOf(section) } : undefined;
  const themeGridConfigured = !!themeHosts && !!(themeHosts.cardLayout || themeHosts.columns || themeHosts.gap !== undefined);
  const themeGridProps = {
    "data-theme-part": "host-grid",
    "data-theme-host-layout": themeHosts?.cardLayout,
    "data-theme-host-grid": themeGridConfigured ? "true" : undefined,
    style: themeGridConfigured ? { ...themeColumnStyles(themeHosts?.cardLayout === "rows" ? { mobile: 1, tablet: 1, desktop: 1 } : themeHosts?.columns), gap: themeHosts?.gap ?? 16 } : undefined,
  };
  const closeHostEditor = () => {
    if (isPending) return;
    globeHostRequest.current = null;
    setGlobeHost(null);
    setShowDialog(false);
  };
  const showGlobeHostEditor = !!globeHost && isHostMapView && !isMobile;

  return (
    <div data-theme-part="hosts" className="space-y-4">
      {/* Header */}
      <div data-theme-part="hosts-toolbar" className="pearl-page-header flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold tracking-tight">{themeText(themeHosts?.title, getLanguage(), translateText("主机管理"))}</h1>
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            <Server className="h-3 w-3 text-chart-2" />
            <AnimatedStatValue
              value={translateText("{0} / {1} 在线", [onlineCount, displayedHostTotal])}
              loading={isInitialLoadingWithoutCache}
              cacheKey="hosts.header.online"
              fallbackValue={translateText("0 / 0 在线")}
            />
          </span>
          {updateCount > 0 && (
            <span className="inline-flex items-center gap-1.5 text-amber-700 dark:text-amber-300">
              <AlertTriangle className="h-3 w-3" />
              {updateCount}{translateText(" 台发现新版本")}</span>
          )}
          </div>
        </div>
        <div className="responsive-actions pearl-toolbar grid min-w-0 w-full grid-cols-2 gap-2 sm:flex sm:w-auto sm:flex-wrap sm:items-center sm:justify-end">
          {activeManageTab === "hosts" && (
            <>
              <div className="col-span-2 grid min-w-0 grid-cols-3 gap-1.5 sm:contents">
                <Button
                  variant="outline"
                  size="sm"
                  className={`h-auto min-h-9 min-w-0 gap-1 px-1.5 text-xs sm:h-9 sm:min-h-0 sm:gap-2 sm:px-3 sm:text-sm ${user?.role === "admin" ? "w-full sm:w-auto" : "col-span-3 w-full sm:col-span-1 sm:w-auto"}`}
                  title={translateText("检查 Agent 更新")}
                  aria-label={translateText("检查 Agent 更新")}
                  disabled={checkingAgentUpdate}
                  onClick={handleCheckAgentUpdate}
                >
                  <RefreshCw className={`h-3.5 w-3.5 shrink-0 ${checkingAgentUpdate ? "animate-spin" : ""}`} />
                  <span className="sm:hidden">{translateText("检查更新")}</span>
                  <span className="hidden sm:inline">{translateText("检查 Agent 更新")}</span>
                </Button>
                {user?.role === "admin" && (
                  <>
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-auto min-h-9 min-w-0 w-full gap-1 px-1.5 text-xs sm:h-9 sm:min-h-0 sm:w-auto sm:gap-2 sm:px-3 sm:text-sm"
                      title={translateText("一键升级 Agent")}
                      aria-label={translateText("一键升级 Agent")}
                      disabled={onlineOutdatedCount === 0 || upgradeAgentsMutation.isPending}
                      onClick={requestAllAgentUpgrades}
                    >
                      {upgradeAgentsMutation.isPending ? <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" /> : <Download className="h-3.5 w-3.5 shrink-0" />}
                      <span className="sm:hidden">{translateText("一键升级")}</span>
                      <span className="hidden sm:inline">{translateText("一键升级 Agent")}</span>
                    </Button>
                    <Button onClick={openCreate} className="h-auto min-h-9 min-w-0 w-full gap-1 px-1.5 text-xs sm:h-9 sm:min-h-0 sm:w-auto sm:gap-2 sm:px-3 sm:text-sm">
                      <Plus className="h-4 w-4 shrink-0" />
                      <span className="sm:hidden">{translateText("添加")}</span>
                      <span className="hidden sm:inline">{translateText("添加主机")}</span>
                    </Button>
                  </>
                )}
              </div>
              <div className="hidden sm:flex">
                <HostViewSelect value={viewMode} onChange={handleViewModeChange} />
              </div>
            </>
          )}
          {activeManageTab === "tokens" && user?.role === "admin" && (
            <div className="hidden items-center overflow-hidden rounded-md border border-border/40 sm:flex">
              <Button
                variant={tokenViewMode === "card" ? "secondary" : "ghost"}
                size="icon"
                className="h-8 w-8 rounded-none"
                title={translateText("卡片视图")}
                onClick={() => handleTokenViewModeChange("card")}
              >
                <LayoutGrid className="h-4 w-4" />
              </Button>
              <Button
                variant={tokenViewMode === "table" ? "secondary" : "ghost"}
                size="icon"
                className="h-8 w-8 rounded-none"
                title={translateText("列表视图")}
                onClick={() => handleTokenViewModeChange("table")}
              >
                <List className="h-4 w-4" />
              </Button>
            </div>
          )}
          {activeManageTab === "groups" && user?.role === "admin" && (
            <div className="hidden items-center overflow-hidden rounded-md border border-border/40 sm:flex">
              <Button
                variant={hostGroupViewMode === "card" ? "secondary" : "ghost"}
                size="icon"
                className="h-8 w-8 rounded-none"
                title={translateText("卡片视图")}
                onClick={() => handleHostGroupViewModeChange("card")}
              >
                <LayoutGrid className="h-4 w-4" />
              </Button>
              <Button
                variant={hostGroupViewMode === "table" ? "secondary" : "ghost"}
                size="icon"
                className="h-8 w-8 rounded-none"
                title={translateText("列表视图")}
                onClick={() => handleHostGroupViewModeChange("table")}
              >
                <List className="h-4 w-4" />
              </Button>
            </div>
          )}
          {activeManageTab === "services" && user?.role === "admin" && (
            <div className="hidden items-center overflow-hidden rounded-md border border-border/40 sm:flex">
              <Button
                variant={serviceViewMode === "card" ? "secondary" : "ghost"}
                size="icon"
                className="h-8 w-8 rounded-none"
                title={translateText("卡片视图")}
                onClick={() => handleServiceViewModeChange("card")}
              >
                <LayoutGrid className="h-4 w-4" />
              </Button>
              <Button
                variant={serviceViewMode === "table" ? "secondary" : "ghost"}
                size="icon"
                className="h-8 w-8 rounded-none"
                title={translateText("列表视图")}
                onClick={() => handleServiceViewModeChange("table")}
              >
                <List className="h-4 w-4" />
              </Button>
            </div>
          )}
          {user?.role === "admin" && activeManageTab === "services" && <ProbeHistorySettingsButton />}
          {user?.role === "admin" && activeManageTab !== "hosts" && (
            <Button onClick={openCreate} className={activeManageTab === "services" ? "w-full gap-2 sm:w-auto" : "col-span-2 w-full gap-2 sm:col-span-1 sm:w-auto"}>
              <Plus className="h-4 w-4" />
              {activeManageTab === "services" ? translateText("添加服务") : activeManageTab === "groups" ? translateText("添加分组") : translateText("添加主机")}
            </Button>
          )}
        </div>
      </div>

      <div className="pearl-toolbar grid gap-2 sm:flex sm:flex-wrap sm:items-center sm:gap-3">
        <div className="hidden items-center gap-2 sm:flex">
          <Filter className="h-4 w-4 text-muted-foreground" />
          <span className="text-sm text-muted-foreground">{translateText("筛选:")}</span>
        </div>
        <div className="flex items-center gap-2 sm:contents">
        <div className="relative min-w-0 flex-1 sm:w-[260px] sm:flex-none lg:w-[320px]">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={activeManageSearchQuery}
            onChange={(event) => {
              const value = event.target.value;
              setManageSearchQueries((current) => ({ ...current, [activeManageTab]: value }));
            }}
            placeholder={activeManageFilterConfig.placeholder}
            className="h-8 w-full pl-8 pr-8 text-xs"
          />
          {activeManageSearchQuery ? (
            <button
              type="button"
              aria-label={translateText("清空搜索")}
              className="absolute right-2 top-1/2 inline-flex h-4 w-4 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              onClick={() => setManageSearchQueries((current) => ({ ...current, [activeManageTab]: "" }))}
            >
              <XCircle className="h-3.5 w-3.5" />
            </button>
          ) : null}
        </div>
        {activeManageTab === "hosts" && !isHostMapView ? (
          <MobileFilterToggle open={mobileFiltersOpen} onOpenChange={setMobileFiltersOpen} />
        ) : (
          <span className="shrink-0 text-xs tabular-nums text-muted-foreground sm:hidden">
            {activeManageFilterStats.filtered} / {activeManageFilterStats.total} {activeManageFilterConfig.unit}
          </span>
        )}
        </div>
        <div className={mobileFilterPanelClass(mobileFiltersOpen && activeManageTab === "hosts" && !isHostMapView)}>
        {activeManageTab === "hosts" && !isHostMapView && (
          <Select value={String(hostPageSize)} onValueChange={handleHostPageSizeChange}>
            <SelectTrigger className="h-9 w-full text-xs sm:w-auto sm:min-w-40" aria-label={translateText("每页数量")}>
              <SelectValue>{translateText("每页 ")}{hostPageSize}{translateText(" 台")}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {HOST_PAGE_SIZE_OPTIONS.map((pageSize) => (
                <SelectItem key={pageSize} value={String(pageSize)}>{translateText("每页 ")}{pageSize}{translateText(" 台")}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
        <span className="text-xs tabular-nums text-muted-foreground">
          {activeManageFilterStats.filtered} / {activeManageFilterStats.total} {activeManageFilterConfig.unit}
        </span>
        {activeManageTab === "hosts" && themeHosts?.showSummary !== false && (
          <SummaryToggle collapsed={summaryCollapsed} onCollapsedChange={setSummaryCollapsed} className="justify-self-start sm:ml-auto" />
        )}
        </div>
      </div>

      <Tabs
        value={activeManageTab}
        onValueChange={(value) => setActiveManageTab(value as HostManageTab)}
        className="space-y-4"
      >
        <SlidingTabsList items={hostManageTabItems} activeValue={activeManageTab} onValueChange={setActiveManageTab} ariaLabel={translateText("主机管理")} minItemWidthRem={7.5} />

        <TabsContent value="hosts" data-theme-part="hosts-page" data-theme-hosts-configured={themeHosts ? "true" : undefined} className="space-y-4">
        {themeHosts?.intro && <div data-theme-part="hosts-intro" style={themeSectionStyle("intro")}><ThemeBlocks node={themeHosts.intro} values={themePageValues} /></div>}
        {themeHosts?.showSummary !== false && <div data-theme-part="hosts-summary" style={themeSectionStyle("summary")} className={cn("grid grid-cols-2 gap-3 xl:grid-cols-3", summaryCollapsed && "hidden")}>
          {/* Phones already show the online count under the page title. */}
          <HostSummaryCard
            className="hidden sm:block"
            title={translateText("在线状态")}
            value={`${effectiveHostSummary?.onlineHosts ?? onlineCount} / ${effectiveHostSummary?.totalHosts ?? filteredDisplayHosts.length}`}
            subtitle={effectiveHostSummary
              ? (() => {
                const total = effectiveHostSummary?.totalHosts ?? filteredDisplayHosts.length;
                const online = effectiveHostSummary?.onlineHosts ?? onlineCount;
                const offlineCount = Math.max(0, total - online);
                return offlineCount > 0 ? translateText("离线 {0} 台", [offlineCount]) : translateText("全部在线");
              })()
              : translateText("暂无统计")}
            icon={Server}
            loading={isEffectiveHostSummaryLoading && !effectiveHostSummary}
            cacheKey="hosts.summary.online"
          />
          <HostTrafficSummaryCard
            title={translateText("当前瞬时流量")}
            inValue={formatBytesPerSecond(effectiveHostSummary?.currentTrafficIn)}
            outValue={formatBytesPerSecond(effectiveHostSummary?.currentTrafficOut)}
            icon={ActivitySquare}
            loading={isEffectiveHostSummaryLoading && !effectiveHostSummary}
            cacheKey="hosts.summary.currentTraffic"
            animated={false}
          />
          <HostTrafficSummaryCard
            title={translateText("累计流量")}
            inValue={formatBytes(effectiveHostSummary?.totalTrafficIn)}
            outValue={formatBytes(effectiveHostSummary?.totalTrafficOut)}
            icon={ArrowRightLeft}
            loading={isEffectiveHostSummaryLoading && !effectiveHostSummary}
            cacheKey="hosts.summary.totalTraffic"
          />
        </div>}
        {user?.role === "admin" && (
          <div data-theme-part="hosts-groups" style={themeSectionStyle("groups")}>
          <HostGroupFilterBar
            groups={enabledHostGroups}
            totalHosts={Number(hostPageQuery.data?.scopeTotalItems || 0)}
            groupCounts={(hostPageQuery.data?.groupCounts || {}) as Record<number, number>}
            categoryCounts={hostPageQuery.data?.categoryCounts}
            selectedGroupId={selectedHostGroupId}
            onSelectGroup={setSelectedHostGroupId}
          />
          </div>
        )}
      {/* Content */}
      <div data-theme-part="hosts-list" className="min-w-0 space-y-4" style={themeSectionStyle("list")}>
      {isHostMapView && (hostMapQuery.data || !hostMapQuery.isError) && <MapPagination query={hostMapQuery} />}
      {!showGlobeHostEditor && isInitialLoadingWithoutCache ? (
        <DataSectionLoading label={translateText("正在加载主机数据")} minHeight="min-h-[260px]" />
      ) : !showGlobeHostEditor && isError ? (
        <Card className="border-border/40 bg-card/60 backdrop-blur-md">
          <CardContent className="p-0">
            <div className="flex flex-col items-center justify-center px-4 py-20 text-center text-muted-foreground">
              <div className="mb-4 flex h-16 w-16 items-center justify-center rounded-2xl bg-destructive/10 text-destructive">
                <AlertTriangle className="h-8 w-8" />
              </div>
              <p className="text-lg font-medium text-foreground">{translateText("主机加载失败")}</p>
              <p className="mt-2 max-w-xl break-words text-sm text-muted-foreground">
                {error?.message || translateText("无法获取主机列表，请稍后重试")}
              </p>
              <Button variant="outline" className="mt-5 gap-2" onClick={() => refetch()}>
                <RefreshCw className="h-4 w-4" />{translateText("重新加载")}</Button>
            </div>
          </CardContent>
        </Card>
      ) : hasFilteredDisplayHosts || showGlobeHostEditor ? (
        <>
        {isHostMapView ? (
          <>
            <HostWorldMap
              key={viewMode}
              flat={viewMode === "flat-map"}
              hosts={filteredDisplayHosts}
              onEdit={openGlobeHostEdit}
              editorHostId={showGlobeHostEditor ? globeHost?.id : undefined}
              editor={showGlobeHostEditor && globeHost ? <GlobeEditor title={translateText("编辑主机")} name={globeHost.name}
                pending={isPending} onClose={closeHostEditor} actions={showDialog ? renderHostFormActions() : undefined}
                summary={<p className="mt-1 break-all font-mono text-xs text-muted-foreground">{globeHost.address}</p>}>
                {showDialog ? renderHostFormBody() : <DataSectionLoading label={translateText("正在加载主机数据")} />}
              </GlobeEditor> : undefined}
              totalHosts={mapHostTotal}
              isLoadingMore={hostMapQuery.isFetchingNextPage}
            />
            <AutoAnimateContainer className="grid grid-cols-1 gap-4 md:hidden">
              {pagedHosts.map((host) => renderHostCard(host, { compact: false }))}
            </AutoAnimateContainer>
            <div className="md:hidden">
              <PersistentPagination pagination={hostPagination} itemName={translateText("台主机")} />
            </div>
          </>
        ) : viewMode === "card" || viewMode === "compact-card" ? (
          /* ========== 卡片式布局 ========== */
          hostSortingEnabled ? (
            <SortableReorderContext sortable={hostSortable} ids={pagedHostIds} strategy="rect">
              <div
                key={`host-card-mode-sortable-${hostCardListMotionKey}`}
                {...themeGridProps}
                className={viewMode === "compact-card" ? "standard-card-grid-compact gap-3" : "standard-card-grid gap-4"}
              >
                {pagedHosts.map((host) => (
                  <SortableItem key={host.id} id={Number(host.id)} disabled={hostSortable.disabled}>
                    {({ itemProps, handleProps, isDragging, isDropTarget }) => (
                      <div {...itemProps}>
                        {renderHostCard(host, {
                          compact: viewMode === "compact-card",
                          dragHandle: <SortableDragHandle dragHandleProps={handleProps} visible={isDragging} busy={hostReorderPending} className="-ml-2" />,
                          sortableClassName: cn(isDragging && "opacity-55 ring-1 ring-primary/35", isDropTarget && "ring-1 ring-primary/45"),
                        })}
                      </div>
                    )}
                  </SortableItem>
                ))}
              </div>
            </SortableReorderContext>
          ) : (
            <AutoAnimateContainer
              key={`host-card-mode-${hostCardListMotionKey}`}
              {...themeGridProps}
              duration={220}
              layout={false}
              className={
                viewMode === "compact-card"
                  ? "standard-card-grid-compact host-card-grid-static host-card-grid-static-compact gap-3"
                  : "standard-card-grid host-card-grid-static host-card-grid-static-standard gap-4"
              }
            >
              {pagedHosts.map((host) => renderHostCard(host, { compact: viewMode === "compact-card" }))}
            </AutoAnimateContainer>
          )
        ) : (
          /* ========== 表格式布局 ========== */
          <>
            {hostSortingEnabled ? (
              <SortableReorderContext sortable={hostSortable} ids={pagedHostIds} strategy="vertical" restrictToList>
                <div className="grid grid-cols-1 gap-3 sm:hidden">
                  {pagedHosts.map((host) => (
                    <SortableItem key={host.id} id={Number(host.id)} disabled={hostSortable.disabled}>
                      {({ itemProps, handleProps, isDragging, isDropTarget }) => (
                        <div {...itemProps}>
                          {renderHostCard(host, {
                            compact: false,
                            dragHandle: <SortableDragHandle dragHandleProps={handleProps} visible={isDragging} busy={hostReorderPending} className="-ml-2" />,
                            sortableClassName: cn(isDragging && "opacity-55 ring-1 ring-primary/35", isDropTarget && "ring-1 ring-primary/45"),
                          })}
                        </div>
                      )}
                    </SortableItem>
                  ))}
                </div>
              </SortableReorderContext>
            ) : (
              <AutoAnimateContainer className="grid grid-cols-1 gap-3 sm:hidden">
                {pagedHosts.map((host) => renderHostCard(host, { compact: false }))}
              </AutoAnimateContainer>
            )}
            <Card className="host-table-shell hidden overflow-hidden border-border/40 bg-card/60 backdrop-blur-md sm:block">
              <CardContent className="p-0">
                <TooltipProvider delayDuration={120}>
                <Table floatingScrollbar className="host-management-table table-fixed" style={{
                  ...Object.fromEntries(tableLayout.columns.map(column => [`--list-col-${column.id}`, `${column.width}px`])),
                  width: `max(100%, calc(${["44px", ...tableLayout.columns.map(column => `var(--list-col-${column.id})`)].join(" + ")}))`,
                } as CSSProperties}>
                  <colgroup>
                    <col className="w-[44px]" />
                    {tableLayout.columns.map(column => <col key={column.id} style={{ width: column.id === tableLayout.columns.at(-1)?.id ? undefined : `var(--list-col-${column.id})` }} />)}
                  </colgroup>
                  <TableHeader>
                    <TableRow className="hover:bg-transparent">
                      <TableHead className="host-table-frozen-cell sticky left-0 z-30 w-[44px] bg-card px-2 text-center">
                        <ListSettings columns={tableLayout.allColumns} layout={tableLayout.layout} onChange={tableLayout.setLayout} onReset={tableLayout.reset} />
                      </TableHead>
                      {tableLayout.columns.map(column => <TableHead key={column.id} className={cn("relative overflow-hidden whitespace-nowrap px-3 pr-4", column.id === "actions" && "text-right")}>
                        <span className="block truncate" title={translateText(column.label)}>{translateText(column.label)}</span>
                        <ColumnResizeHandle column={column} onResize={width => tableLayout.setLayout({ ...tableLayout.layout, widths: { ...tableLayout.layout.widths, [column.id]: width } })} onReset={() => {
                          const widths = { ...tableLayout.layout.widths };
                          delete widths[column.id];
                          tableLayout.setLayout({ ...tableLayout.layout, widths });
                        }} />
                      </TableHead>)}
                    </TableRow>
                  </TableHeader>
                  <SortableReorderContext sortable={hostSortable} ids={pagedHostIds} strategy="vertical" restrictToList>
                  <TableBody>
                    {pagedHosts.map((host) => (
                      <SortableItem key={host.id} id={Number(host.id)} disabled={hostSortable.disabled} itemKind="row">
                        {({ itemProps, handleProps, isDragging, isDropTarget }) => (
                      <TableRow
                        {...itemProps}
                        className={cn(
                          "group/sortable host-table-row h-16 align-middle hover:bg-transparent",
                          isDragging && "opacity-55 ring-1 ring-primary/35",
                          isDropTarget && "ring-1 ring-primary/45",
                        )}
                      >
                        <TableCell className="host-table-frozen-cell sticky left-0 z-20 w-[44px] bg-card px-2 py-2">
                          {hostSortingEnabled && <SortableDragHandle dragHandleProps={handleProps} visible={isDragging} busy={hostReorderPending} className="mx-auto" />}
                        </TableCell>
                        {tableLayout.columns.map(column => <TableCell key={column.id} className={cn("overflow-hidden px-3 py-2", column.id === "actions" && "text-right")}>
                          {renderHostTableCell(host, column.id)}
                        </TableCell>)}
                      </TableRow>
                        )}
                      </SortableItem>
                    ))}
                  </TableBody>
                  </SortableReorderContext>
                </Table>
                </TooltipProvider>
              </CardContent>
            </Card>
          </>
        )}
        {viewMode !== "map" && viewMode !== "flat-map" && <PersistentPagination pagination={hostPagination} itemName={translateText("台主机")} />}
        </>
      ) : (
        <Card className="border-border/40 bg-card/60 backdrop-blur-md">
          <CardContent className="p-0">
            <div className="flex flex-col items-center justify-center py-20 text-muted-foreground">
              <div className="h-16 w-16 rounded-2xl bg-muted/30 flex items-center justify-center mb-4">
                <Server className="h-8 w-8 opacity-40" />
              </div>
              <p className="text-lg font-medium">
                {isHostTextFiltered ? translateText("未找到匹配主机")
                  : hostCategory === "offline" ? translateText("暂无离线主机")
                  : hostCategory === "ungrouped" ? translateText("暂无未分组主机")
                  : hostGroupId !== null ? translateText("当前分组暂无主机") : translateText("暂无主机")}
              </p>
              {(isHostTextFiltered || !hostCategory) && <p className="text-sm mt-1 text-muted-foreground/80">
                {isHostTextFiltered ? translateText("调整筛选内容或清空搜索") : hostGroupId !== null ? translateText("可以在分组管理中为该分组添加主机") : user?.role === "admin" ? translateText("点击添加主机，复制统一安装指令") : translateText("请联系管理员添加主机")}
              </p>}
            </div>
          </CardContent>
        </Card>
      )}
        </div>
        {themeHosts?.outro && <div data-theme-part="hosts-outro" style={themeSectionStyle("outro")}><ThemeBlocks node={themeHosts.outro} values={themePageValues} /></div>}
        </TabsContent>{user?.role === "admin" && (
          <TabsContent value="tokens" className="space-y-4">
            <AgentTokenManager
              showCreateButton={false}
              hideViewModeToggle
              viewMode={tokenViewMode}
              onViewModeChange={handleTokenViewModeChange}
              searchQuery={manageSearchQueries.tokens}
              onFilterStatsChange={updateTokenFilterStats}
            />
          </TabsContent>
        )}

        {user?.role === "admin" && (
          <TabsContent value="groups" className="space-y-4">
            <HostGroupManager
              hosts={displayHosts}
              groups={hostGroups as HostGroupView[]}
              isLoading={isHostGroupsLoading}
              createSignal={hostGroupCreateSignal}
              onCreateSignalHandled={() => setHostGroupCreateSignal(0)}
              viewMode={hostGroupViewMode}
              searchQuery={manageSearchQueries.groups}
              onFilterStatsChange={updateGroupFilterStats}
            />
          </TabsContent>
        )}

        {user?.role === "admin" && (
          <TabsContent value="services" className="space-y-4">
            <p className="text-xs text-muted-foreground sm:text-sm">{translateText("管理主机 Ping / TCPing 探测服务。")}</p>
            <HostProbeServiceManager
              createSignal={serviceCreateSignal}
              onCreateSignalHandled={() => setServiceCreateSignal(0)}
              viewMode={serviceViewMode}
              onViewModeChange={handleServiceViewModeChange}
              hideViewModeToggle
              searchQuery={manageSearchQueries.services}
              onFilterStatsChange={updateServiceFilterStats}
            />
          </TabsContent>
        )}
      </Tabs>

      {user?.role === "admin" && (
        <AgentTokenManager
          createSignal={tokenCreateSignal}
          dialogOnly
          showCreateButton={false}
          hideViewModeToggle
          onCreateSignalHandled={() => setTokenCreateSignal(0)}
        />
      )}

      <HostProbeServiceLatencyDialog
        open={!!probeLatencyHost}
        onOpenChange={(open) => !open && setProbeLatencyHost(null)}
        host={probeLatencyHost}
        services={probeServices as any[]}
      />
      <HostStreamUnlockDialog
        host={streamUnlockHost}
        onOpenChange={(open) => !open && setStreamUnlockHost(null)}
      />
      {/* Reset Host Traffic Dialog */}
      {deletingHostId !== null && <HostDeleteDialog
        key={deletingHostId}
        hostId={deletingHostId}
        onClose={() => setDeletingHostId(null)}
        onDelete={(input) => deleteMutation.mutate(input)}
        pending={deleteMutation.isPending}
      />}
      <Dialog open={!!resetTrafficHost} onOpenChange={(open) => !open && !resetHostTrafficMutation.isPending && setResetTrafficHost(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <RotateCcw className="h-5 w-5 text-primary" />{translateText("重置流量统计")}</DialogTitle>
            <DialogDescription>{translateText("确认清空该主机当前累计的流量统计？")}</DialogDescription>
          </DialogHeader>
          {resetTrafficHost && (
            <div className="space-y-3 rounded-lg border border-border/40 bg-muted/20 p-3 text-sm">
              <div className="flex items-center justify-between gap-3">
                <span className="text-muted-foreground">{translateText("主机")}</span>
                <span className="font-medium">{resetTrafficHost.name}</span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span className="text-muted-foreground">Agent</span>
                <span className="font-mono">{resetTrafficHost.agentVersion ? `v${resetTrafficHost.agentVersion}` : translateText("未上报")}</span>
              </div>
            </div>
          )}
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setResetTrafficHost(null)}
              disabled={resetHostTrafficMutation.isPending}
            >{translateText("取消")}</Button>
            <Button
              className="gap-2"
              onClick={confirmResetHostTraffic}
              disabled={!resetTrafficHost || resetHostTrafficMutation.isPending}
            >
              {resetHostTrafficMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <RotateCcw className="h-4 w-4" />}
              {resetHostTrafficMutation.isPending ? translateText("重置中...") : translateText("确认重置")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {/* Correct Host Traffic Dialog */}
      <Dialog
        open={!!trafficCorrectionHost}
        onOpenChange={(open) => !open && !correctHostTrafficMutation.isPending && setTrafficCorrectionHost(null)}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Gauge className="h-5 w-5 text-primary" />{translateText("用量修正")}</DialogTitle>
            <DialogDescription>{translateText("手动调整该主机当前已使用的流量，后续上报将在修正后的用量上继续累计。")}</DialogDescription>
          </DialogHeader>
          {trafficCorrectionHost && (
            <div className="space-y-4">
              <div className="space-y-2 rounded-md border border-border/40 bg-muted/20 p-3 text-sm">
                <div className="flex items-center justify-between gap-3">
                  <span className="text-muted-foreground">{translateText("主机")}</span>
                  <span className="truncate font-medium" title={trafficCorrectionHost.name}>{trafficCorrectionHost.name}</span>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <span className="text-muted-foreground">{translateText("当前统计")}</span>
                  <span className="font-medium tabular-nums">{formatBytes(trafficCorrectionCurrentBytes)}</span>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <span className="text-muted-foreground">{translateText("计量方式")}</span>
                  <span className="font-medium">{hostTrafficMeasureModeLabel(trafficCorrectionHost.trafficMeasureMode)}</span>
                </div>
              </div>
              <div className="space-y-2">
                <Label htmlFor="host-traffic-correction">{translateText("修正后已用流量")}</Label>
                <div className="relative">
                  <Input
                    id="host-traffic-correction"
                    type="number"
                    min="0"
                    step="0.001"
                    inputMode="decimal"
                    value={trafficCorrectionInput}
                    onChange={(event) => setTrafficCorrectionInput(event.target.value)}
                    className="pr-14 tabular-nums"
                    autoFocus
                  />
                  <span className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-sm text-muted-foreground">GB</span>
                </div>
                <p className="text-xs leading-5 text-muted-foreground">{translateText("仅修正面板累计用量，不会修改 Agent 的系统累计流量。")}</p>
              </div>
            </div>
          )}
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setTrafficCorrectionHost(null)}
              disabled={correctHostTrafficMutation.isPending}
            >{translateText("取消")}</Button>
            <Button
              className="gap-2"
              onClick={confirmCorrectHostTraffic}
              disabled={!trafficCorrectionInput.trim() || correctHostTrafficMutation.isPending}
            >
              {correctHostTrafficMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Gauge className="h-4 w-4" />}
              {correctHostTrafficMutation.isPending ? translateText("保存中...") : translateText("保存修正")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {/* Agent Upgrade Dialog */}
      <Dialog open={!!upgradeHost} onOpenChange={(open) => !open && setUpgradeHost(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Download className="h-5 w-5 text-primary" />{translateText("升级 Agent")}</DialogTitle>
            <DialogDescription>{translateText("通过 Agent 下发升级任务。")}</DialogDescription>
          </DialogHeader>
          {upgradeHost && (
            <div className="space-y-3 rounded-lg border border-border/40 bg-muted/20 p-3 text-sm">
              <div className="flex items-center justify-between gap-3">
                <span className="text-muted-foreground">{translateText("主机")}</span>
                <span className="font-medium">{upgradeHost.name}</span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span className="text-muted-foreground">{translateText("当前 Agent")}</span>
                <span className="font-mono">{upgradeHost.agentVersion ? `v${upgradeHost.agentVersion}` : translateText("未上报")}</span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span className="text-muted-foreground">{translateText("目标版本")}</span>
                <span className="font-mono">v{latestAgentVersion || "-"}</span>
              </div>
            </div>
          )}
          {upgradeHost && isWindowsAgentHost(upgradeHost.osInfo) && (
            <div role="status" className="space-y-1 rounded-lg border p-3 text-sm leading-6">
              <a className="text-primary underline" href="https://github.com/poouo/Forwardx/releases" target="_blank" rel="noreferrer">{translateText("Windows 主机请使用新版 ZIP 安装包升级")}</a>
              <code className="block break-all text-xs">powershell.exe -NoProfile -File .\install.ps1 -Upgrade</code>
            </div>
          )}
          {upgradeHost && isOpenWrtAgentHost(upgradeHost.osInfo) && (
            <div role="status" className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-sm leading-6 text-amber-900 dark:text-amber-200">
              {translateText("检测到这是 OpenWrt 主机。插件不支持面板一键升级，请下载对应架构的新 IPK 软件包，并在路由器上自行升级。")}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setUpgradeHost(null)}>{translateText("取消")}</Button>
            <Button
              className="gap-2"
              disabled={!upgradeHost || upgradeAgentMutation.isPending || isOpenWrtAgentHost(upgradeHost.osInfo) || isWindowsAgentHost(upgradeHost.osInfo)}
              onClick={confirmAgentUpgrade}
            >
              {upgradeAgentMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
              {upgradeAgentMutation.isPending ? translateText("下发中...") : translateText("确认升级")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Bulk Agent Upgrade Dialog */}
      <Dialog open={bulkUpgradeDialogOpen} onOpenChange={setBulkUpgradeDialogOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Download className="h-5 w-5 text-primary" />{translateText("一键升级 Agent")}</DialogTitle>
            <DialogDescription>{translateText("点击确认后才会向在线且可升级的 Agent 下发升级任务。")}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3 rounded-lg border border-border/40 bg-muted/20 p-3 text-sm">
            <div className="flex items-center justify-between gap-3">
              <span className="text-muted-foreground">{translateText("升级数量")}</span>
              <span className="font-medium">{bulkUpgradeableHosts.length}{translateText(" 台")}</span>
            </div>
            {offlineUpgradeableHostCount > 0 && (
              <div className="flex items-center justify-between gap-3">
                <span className="text-muted-foreground">{translateText("已跳过离线主机")}</span>
                <span className="font-medium">{offlineUpgradeableHostCount}{translateText(" 台")}</span>
              </div>
            )}
            {windowsUpgradeHostCount > 0 && (
              <div className="flex items-center justify-between gap-3">
                <span className="text-muted-foreground">{translateText("Windows 主机请使用新版 ZIP 安装包升级")}</span>
                <span className="font-medium">{windowsUpgradeHostCount}{translateText(" 台")}</span>
              </div>
            )}
            {openWrtUpgradeHostCount > 0 && (
              <div className="flex items-center justify-between gap-3">
                <span className="text-muted-foreground">{translateText("OpenWrt 主机需使用 IPK 自行升级")}</span>
                <span className="font-medium">{openWrtUpgradeHostCount}{translateText(" 台")}</span>
              </div>
            )}
            <div className="flex items-center justify-between gap-3">
              <span className="text-muted-foreground">{translateText("目标版本")}</span>
              <span className="font-mono">v{latestAgentVersion || "-"}</span>
            </div>
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setBulkUpgradeDialogOpen(false)}
              disabled={upgradeAgentsMutation.isPending}
            >{translateText("取消")}</Button>
            <Button
              className="gap-2"
              disabled={bulkUpgradeCandidateQuery.isLoading || bulkUpgradeableHosts.length === 0 || upgradeAgentsMutation.isPending}
              onClick={confirmAllAgentUpgrades}
            >
              {upgradeAgentsMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
              {upgradeAgentsMutation.isPending ? translateText("下发中...") : translateText("确认升级")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 编辑主机对话框 */}
      <Dialog open={showDialog && !showGlobeHostEditor} onOpenChange={open => { if (!open) closeHostEditor(); }}>
        <DialogContent className="h-[min(720px,86svh)] max-h-[86svh] grid-rows-[auto_minmax(0,1fr)_auto] overflow-hidden sm:max-w-[44rem]">
          <DialogHeader className="shrink-0 space-y-1">
            <DialogTitle>{translateText("编辑主机")}</DialogTitle>
            <DialogDescription className="sr-only">{translateText("修改主机信息")}</DialogDescription>
          </DialogHeader>
          {renderHostFormBody()}
          <div className="pt-2">{renderHostFormActions()}</div>
        </DialogContent>
      </Dialog>
    </div>
  );

  function renderHostFormBody() {
    return (
          <Tabs
            value={hostDialogTab}
            onValueChange={(value) => setHostDialogTab(value as HostDialogTab)}
            className="grid min-h-0 grid-rows-[auto_minmax(0,1fr)] gap-3 overflow-hidden"
          >
            <TabsList className="grid h-auto w-full grid-cols-2 gap-1 rounded-md bg-muted/50 p-1">
              {HOST_DIALOG_TABS.map((item) => {
                const Icon = item.icon;
                return (
                  <TabsTrigger key={item.value} value={item.value} className="min-w-0 gap-2 px-3 py-1.5 text-sm">
                    <Icon className="h-4 w-4 shrink-0" />
                    <span className="truncate">{item.label}</span>
                  </TabsTrigger>
                );
              })}
            </TabsList>
            <div className="dialog-scroll-area min-h-0 touch-pan-y overflow-y-auto overflow-x-hidden overscroll-contain pb-4 pl-0.5 pr-7">
              <TabsContent value="basic" className="m-0 space-y-3 !animate-none">
                <section className="space-y-3">
                  <div className="mb-2 flex items-center justify-between gap-3">
                    <Label className="text-sm font-semibold">{translateText("基础信息")}</Label>
                    <span className="text-xs text-muted-foreground">{translateText("主机连接")}</span>
                  </div>
                  <div className="grid min-w-0 gap-2.5 sm:grid-cols-2">
                    <div className="min-w-0 space-y-1">
                      <Label className="text-sm">{translateText("主机名称")}</Label>
                      <Input
                        className="h-8"
                        placeholder={translateText("例如: 香港节点-01")}
                        value={form.name}
                        onChange={(e) => setForm({ ...form, name: e.target.value })}
                      />
                    </div>
                    <div className="min-w-0 space-y-1">
                      <Label className="text-sm">{translateText("入口 IP / 域名")}</Label>
                      <Input
                        className="h-8"
                        placeholder={translateText("例如: example.com 或 1.2.3.4")}
                        value={form.entryIp}
                        onChange={(e) => setForm({ ...form, entryIp: e.target.value })}
                      />
                    </div>
                  </div>
                  <HostAddressSelectors host={displayHosts.find((host: any) => host.id === editingId)} preferredIpv4={form.preferredIpv4} preferredIpv6={form.preferredIpv6} onChange={(field, value) => setForm(previous => ({ ...previous, [field]: value }))} />
                  {user?.role === "admin" && <div className="space-y-2 rounded-md bg-muted/35 px-3 py-2.5">
                    <div className="flex items-center justify-between gap-3">
                      <Label htmlFor="host-country-override" className="text-sm font-medium">{translateText("手动修正国家或地区")}</Label>
                      <Switch id="host-country-override" checked={form.countryOverrideEnabled} onCheckedChange={countryOverrideEnabled => setForm(previous => ({ ...previous, countryOverrideEnabled }))} />
                    </div>
                    {form.countryOverrideEnabled && <div className="flex flex-wrap items-center gap-2">
                      <Label htmlFor="host-country-code" className="text-xs">{translateText("国家或地区代码")}</Label>
                      <Input id="host-country-code" className="h-8 w-24 font-mono uppercase" placeholder="CN" autoCapitalize="characters"
                        autoComplete="off" spellCheck={false} maxLength={8} aria-describedby="host-country-override-hint"
                        value={form.countryOverrideCode} onChange={event => setForm(previous => ({ ...previous, countryOverrideCode: event.target.value }))} />
                    </div>}
                    <p id="host-country-override-hint" className="text-xs text-muted-foreground">{translateText(form.countryOverrideEnabled
                      ? "输入 ISO 两位代码，如 CN、HK、JP。大小写均可。"
                      : "关闭时按主机 IP 自动识别国家或地区。")}</p>
                  </div>}
                  <div className="mt-2.5 grid min-w-0 gap-2.5 sm:grid-cols-2">
                    <div className="min-w-0 space-y-1">
                      <Label className="text-sm">{translateText("内网地址 ")}<span className="text-xs text-muted-foreground">{translateText("可选")}</span></Label>
                      <Input
                        className="h-8"
                        placeholder={translateText("10.0.0.8 或 node-a.internal")}
                        value={form.tunnelEntryIp}
                        onChange={(e) => setForm({ ...form, tunnelEntryIp: e.target.value })}
                      />
                    </div>
                    <div className="min-w-0 space-y-1">
                      <Label className="text-sm">{translateText("网卡名称 ")}<span className="text-xs text-muted-foreground">{translateText("可选")}</span></Label>
                      <Input
                        className="h-8"
                        placeholder="eth0, ens33, bond0"
                        value={form.networkInterface}
                        onChange={(e) => setForm({ ...form, networkInterface: e.target.value })}
                      />
                    </div>
                  </div>
                </section>

                <section className="space-y-3 border-t border-border/40 pt-3">
                  <div className="mb-2 flex items-center justify-between gap-3">
                    <Label className="text-sm font-semibold">{translateText("端口限制")}</Label>
                    <span className="text-xs text-muted-foreground">{translateText("留空不限")}</span>
                  </div>
                  <div className="grid grid-cols-2 gap-2.5">
                    <div className="space-y-1">
                      <Label className="text-xs text-muted-foreground">{translateText("起始端口")}</Label>
                      <Input
                        className="h-8"
                        type="number"
                        min={1}
                        max={65535}
                        step={1}
                        placeholder={translateText("例如: 10000")}
                        value={form.portRangeStart ?? ""}
                        onChange={(e) => {
                          const v = e.target.value ? parseInt(e.target.value) : null;
                          setForm({ ...form, portRangeStart: v });
                        }}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs text-muted-foreground">{translateText("结束端口")}</Label>
                      <Input
                        className="h-8"
                        type="number"
                        min={1}
                        max={65535}
                        step={1}
                        placeholder={translateText("例如: 20000")}
                        value={form.portRangeEnd ?? ""}
                        onChange={(e) => {
                          const v = e.target.value ? parseInt(e.target.value) : null;
                          setForm({ ...form, portRangeEnd: v });
                        }}
                      />
                    </div>
                  </div>
                  <div className="mt-2.5 space-y-1">
                    <div className="flex items-center justify-between gap-3">
                      <Label className="text-xs text-muted-foreground">{translateText("自定义端口")}</Label>
                      {!customPortInputState.invalid && customPortInputState.portCount > 0 ? (
                        <span className="text-xs text-muted-foreground">{customPortInputState.portCount}{translateText(" 个")}</span>
                      ) : null}
                    </div>
                    <Input
                      placeholder={translateText("例如 1000-10030,10050")}
                      value={form.portAllowlist}
                      onChange={(e) => setForm({ ...form, portAllowlist: e.target.value })}
                      className={`h-8 ${customPortInputState.invalid ? "border-destructive focus-visible:ring-destructive" : ""}`}
                    />
                    {customPortInputState.invalid ? (
                      <p className="text-xs text-destructive">{translateText(HOST_PORT_ALLOWLIST_ERROR)}</p>
                    ) : null}
                  </div>
                  {form.portRangeStart != null && form.portRangeEnd != null && form.portRangeStart > form.portRangeEnd && (
                    <p className="mt-3 text-xs text-destructive">{translateText("起始端口不能大于结束端口")}</p>
                  )}
                </section>
                {user?.role === "admin" && (
                  <section className="space-y-3 border-t border-border/40 pt-3">
                    <div className="mb-2 flex items-center justify-between gap-3">
                      <Label className="text-sm font-semibold">{translateText("协议屏蔽")}</Label>
                      <span className="text-xs text-muted-foreground">{translateText("访问策略")}</span>
                    </div>
                    <p className="rounded-md border border-border/40 bg-muted/30 px-3 py-2 text-xs leading-relaxed text-muted-foreground">{translateText("命中的连接会被拒绝，规则仍保持运行。")}{nginxFeatureEnabled ? translateText("支持 ForwardX、Realm、GOST、Socat 和 Nginx；不支持 iptables/nftables。") : translateText("支持 ForwardX、Realm、GOST 和 Socat；不支持 iptables/nftables。")}
                    </p>
                    <div className="grid gap-2 sm:grid-cols-3">
                      <label className="flex min-w-0 items-center justify-between gap-3 rounded-md bg-muted/35 px-2.5 py-2">
                        <span className="min-w-0 truncate text-sm font-medium">HTTP</span>
                        <Switch className="shrink-0" checked={form.blockHttp} onCheckedChange={(checked) => setForm({ ...form, blockHttp: checked })} />
                      </label>
                      <label className="flex min-w-0 items-center justify-between gap-3 rounded-md bg-muted/35 px-2.5 py-2">
                        <span className="min-w-0 truncate text-sm font-medium">SOCKS</span>
                        <Switch className="shrink-0" checked={form.blockSocks} onCheckedChange={(checked) => setForm({ ...form, blockSocks: checked })} />
                      </label>
                      <label className="flex min-w-0 items-center justify-between gap-3 rounded-md bg-muted/35 px-2.5 py-2">
                        <span className="min-w-0 truncate text-sm font-medium">TLS</span>
                        <Switch className="shrink-0" checked={form.blockTls} onCheckedChange={(checked) => setForm({ ...form, blockTls: checked })} />
                      </label>
                    </div>
                  </section>
                )}
              </TabsContent>

              <TabsContent value="other" className="m-0 !animate-none">
                <section className="space-y-3">
                  <div className="mb-2 flex items-center justify-between gap-3">
                    <Label className="text-sm font-semibold">{translateText("其他配置")}</Label>
                    <span className="text-xs text-muted-foreground">{translateText("主机统计")}</span>
                  </div>
                  {user?.role === "admin" ? (
                    <>
                      <HostAgentPanelUrlSetting enabled={form.agentPanelUrlEnabled} value={form.agentPanelUrl}
                        onEnabledChange={(agentPanelUrlEnabled) => setForm({ ...form, agentPanelUrlEnabled })}
                        onChange={(agentPanelUrl) => setForm({ ...form, agentPanelUrl })} />
                      <div className="grid min-w-0 grid-cols-2 gap-2.5 px-1">
                        <div className="col-span-2 min-w-0 space-y-1 sm:col-span-1">
                          <Label className="text-sm">{translateText("机器购买时间")}</Label>
                          <DateTimePickerInput
                            value={form.purchasedAt}
                            onChange={(value) => setForm({ ...form, purchasedAt: value })}
                          />
                        </div>
                        <div className="col-span-2 min-w-0 space-y-1 sm:col-span-1">
                          <Label className="text-sm">{translateText("机器停止时间")}</Label>
                          <DateTimePickerInput
                            value={form.stoppedAt}
                            onChange={(value) => setForm({ ...form, stoppedAt: value })}
                            align="end"
                          />
                        </div>
                        <div className="col-span-2 min-w-0 space-y-1 sm:col-span-1">
                          <Label htmlFor="host-renewal-amount" className="text-sm">{translateText("续费金额")}</Label>
                          <div className="flex min-w-0 gap-2">
                            <Input id="host-renewal-amount" inputMode="decimal" className="h-8 min-w-0"
                              value={form.renewalAmount} placeholder={translateText("留空不记录")}
                              onChange={(event) => setForm({ ...form, renewalAmount: event.target.value })} />
                            <Select value={form.renewalCurrency}
                              onValueChange={(currency) => setForm({ ...form, renewalCurrency: currency as HostRenewalCost["currency"] })}>
                              <SelectTrigger aria-label={translateText("币种")} className="h-8 w-[5.25rem] shrink-0">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                {HOST_RENEWAL_CURRENCIES.map(currency => <SelectItem key={currency} value={currency}>{currency}</SelectItem>)}
                              </SelectContent>
                            </Select>
                          </div>
                        </div>
                        <div className="col-span-2 grid min-w-0 grid-cols-2 gap-2.5 md:grid-cols-[minmax(0,0.75fr)_minmax(0,1.25fr)_minmax(0,1fr)]">
                          <div className="min-w-0 space-y-1">
                            <Label className="text-sm">{translateText("账单周期")}</Label>
                            <Select
                              value={String(normalizeHostBillingCycleMonths(form.billingCycleMonths))}
                              onValueChange={(value) => setForm({ ...form, billingCycleMonths: normalizeHostBillingCycleMonths(value) })}
                            >
                              <SelectTrigger className="h-8 min-w-0">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value="1">{translateText("月付")}</SelectItem>
                                <SelectItem value="3">{translateText("季付")}</SelectItem>
                                <SelectItem value="6">{translateText("半年付")}</SelectItem>
                                <SelectItem value="12">{translateText("年付")}</SelectItem>
                                <SelectItem value="24">{translateText("两年付")}</SelectItem>
                                <SelectItem value="36">{translateText("三年付")}</SelectItem>
                              </SelectContent>
                            </Select>
                          </div>
                          <div className="col-span-2 row-start-2 min-w-0 space-y-1 md:col-span-1 md:row-start-auto">
                            <Label className="text-sm">{translateText("账单月日")}</Label>
                            <div className="grid min-w-0 grid-cols-2 gap-2">
                              <Select
                                value={String(clampBillingMonth(form.billingMonth))}
                                onValueChange={(value) => setForm({ ...form, billingMonth: clampBillingMonth(Number(value)) })}
                              >
                                <SelectTrigger className="h-8 min-w-0">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  {Array.from({ length: 12 }, (_, index) => index + 1).map((month) => (
                                    <SelectItem key={month} value={String(month)}>{month}{translateText(" 月")}</SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                              <Select
                                value={String(clampBillingDay(form.billingDay))}
                                onValueChange={(value) => setForm({ ...form, billingDay: clampBillingDay(Number(value)) })}
                              >
                                <SelectTrigger className="h-8 min-w-0">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  {Array.from({ length: 31 }, (_, index) => index + 1).map((day) => (
                                    <SelectItem key={day} value={String(day)}>{day}{translateText(" 日")}</SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            </div>
                          </div>
                          <div className="min-w-0 space-y-1">
                            <Label className="text-sm">{translateText("机器到期处理")}</Label>
                            <Select
                              value={normalizeHostExpiryAction(form.expiryHandling)}
                              onValueChange={(value) => setForm({ ...form, expiryHandling: normalizeHostExpiryAction(value) })}
                            >
                              <SelectTrigger className="h-8 min-w-0">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value="none">{translateText("不处理")}</SelectItem>
                                <SelectItem value="extend_cycle">{translateText("周期顺延")}</SelectItem>
                              </SelectContent>
                            </Select>
                          </div>
                        </div>
                        <div className="min-w-0 space-y-1">
                          <Label className="text-sm">{translateText("套餐流量")}</Label>
                          <div className="flex h-8 min-w-0 overflow-hidden rounded-md border border-input bg-background focus-within:border-ring focus-within:ring-1 focus-within:ring-primary/20">
                            <Input
                              className="h-8 min-w-0 flex-1 rounded-none border-0 bg-transparent px-3 py-1 focus-visible:border-0 focus-visible:ring-0 focus-visible:ring-offset-0"
                              type="text"
                              inputMode="decimal"
                              placeholder={translateText("例如: 2000")}
                              value={form.trafficLimitGb}
                              onChange={(e) => setForm({ ...form, trafficLimitGb: e.target.value })}
                            />
                            <span className="flex h-full shrink-0 items-center border-l border-border/60 bg-muted/50 px-2.5 text-sm text-muted-foreground">
                              GB
                            </span>
                          </div>
                        </div>
                        <div className="min-w-0 space-y-1">
                          <Label className="text-sm">{translateText("流量计算")}</Label>
                          <Select
                            value={form.trafficMeasureMode}
                            onValueChange={(value) => setForm({ ...form, trafficMeasureMode: normalizeHostTrafficMeasureMode(value) })}
                          >
                            <SelectTrigger className="h-8 min-w-0">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="outbound">{translateText("仅出向")}</SelectItem>
                              <SelectItem value="both">{translateText("双向")}</SelectItem>
                              <SelectItem value="max">{translateText("取最大值")}</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                      </div>
                      <div className="mt-2.5 grid min-w-0 grid-cols-2 gap-2.5">
                        <div className="@container min-h-12 min-w-0 rounded-md bg-muted/35 px-3 py-2">
                          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 @min-[16rem]:grid-cols-[minmax(0,1fr)_auto_auto]">
                          <div className="min-w-0 space-y-0.5">
                            <Label className="break-words text-sm font-medium">{translateText("流量故障转移")}</Label>
                            {editingId && displayHosts.find((host: any) => host.id === editingId)?.trafficFailoverExcluded && (
                              <p className="text-xs text-amber-600 dark:text-amber-400">{translateText("已达阈值，暂停组调度。")}</p>
                            )}
                          </div>
                          <div className="col-span-2 row-start-2 min-w-0 @min-[16rem]:col-span-1 @min-[16rem]:col-start-2 @min-[16rem]:row-start-1">
                            <div className="flex h-8 w-20 overflow-hidden rounded-md border border-input bg-background">
                              <Input className="h-8 min-w-0 rounded-none border-0 px-2 text-right" type="number" min={1} max={100} step={1}
                                disabled={!form.trafficFailoverEnabled} value={form.trafficFailoverThresholdPercent}
                                onChange={(e) => setForm({ ...form, trafficFailoverThresholdPercent: Math.min(100, Math.max(1, Number(e.target.value) || 1)) })} />
                              <span className="flex h-8 shrink-0 items-center border-l border-border/60 bg-muted/50 px-1.5 text-sm text-muted-foreground">%</span>
                            </div>
                          </div>
                          <div className="col-start-2 row-start-1 @min-[16rem]:col-start-3"><HintSwitch hint={translateText("达量暂停组调度，重置或关闭后恢复。")} checked={form.trafficFailoverEnabled} onCheckedChange={(checked) => setForm({ ...form, trafficFailoverEnabled: checked })} /></div>
                          </div>
                        </div>
                        <HostStatusNotificationSetting checked={form.hostStatusNotifyEnabled} onChange={(checked) => setForm({ ...form, hostStatusNotifyEnabled: checked })} />
                      </div>
                      <HostReminderSettings channelReady={telegramBotReady}
                        trafficEnabled={form.telegramTrafficAlertEnabled} trafficPercent={form.trafficAlertThresholdPercent}
                        renewalEnabled={form.telegramRenewalReminderEnabled} renewalDays={form.renewalReminderDays}
                        onTrafficEnabledChange={checked => setForm({ ...form, telegramTrafficAlertEnabled: checked })}
                        onTrafficPercentChange={value => setForm({ ...form, trafficAlertThresholdPercent: clampTrafficAlertThresholdPercent(value) })}
                        onRenewalEnabledChange={checked => setForm({ ...form, telegramRenewalReminderEnabled: checked })}
                        onRenewalDaysChange={value => setForm({ ...form, renewalReminderDays: clampRenewalReminderDays(value) })} />
                      <div className="mt-2.5 grid min-w-0 grid-cols-2 gap-2.5">
                        <HostTrafficShutdownSetting enabled={form.trafficShutdownEnabled} percent={form.trafficShutdownThresholdPercent}
                          triggered={!!editingId && !!displayHosts.find((host: any) => host.id === editingId)?.trafficShutdownTriggered}
                          onEnabledChange={checked => setForm({ ...form, trafficShutdownEnabled: checked })}
                          onPercentChange={value => setForm({ ...form, trafficShutdownThresholdPercent: value })} />
                        <div className="@container min-h-12 min-w-0 rounded-md bg-muted/35 px-3 py-2">
                          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 @min-[16rem]:grid-cols-[minmax(0,1fr)_auto_auto]">
                          <div className="min-w-0">
                            <Label className="break-words text-sm font-medium">{translateText("自动重置流量")}</Label>
                          </div>
                          <div className="col-span-2 row-start-2 min-w-0 @min-[16rem]:col-span-1 @min-[16rem]:col-start-2 @min-[16rem]:row-start-1">
                            <Select
                              value={String(clampMonthlyResetDay(form.trafficResetDay))}
                              onValueChange={(value) => setForm({ ...form, trafficResetDay: clampMonthlyResetDay(Number(value)) })}
                            >
                              <SelectTrigger className="h-8 w-24 min-w-0 shrink-0 px-2 [&>span]:whitespace-nowrap">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                {Array.from({ length: 31 }, (_, index) => index + 1).map((day) => (
                                  <SelectItem key={day} value={String(day)}>{day}{translateText(" 号")}</SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </div>
                          <div className="col-start-2 row-start-1 @min-[16rem]:col-start-3"><HintSwitch hint={translateText("无对应日期则月末重置。")} checked={form.trafficAutoReset} onCheckedChange={(checked) => setForm({ ...form, trafficAutoReset: checked })} /></div>
                          </div>
                        </div>
                      </div>
                      <div className="mt-2.5 space-y-2 rounded-md bg-muted/35 px-3 py-2.5">
                        <div className="flex min-h-8 flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2">
                            <RadioTower className="h-4 w-4 shrink-0 text-muted-foreground" />
                            <Label className="text-sm font-medium">{translateText("DDNS 服务")}</Label>
                          </div>
                          <div className="ml-auto flex shrink-0 items-center gap-2">
                            <Select value={form.ddnsAddressMode} disabled={!ddnsProviderEnabled} onValueChange={value => setForm({ ...form, ddnsAddressMode: value === "all" ? "all" : "primary" })}>
                              <SelectTrigger className="h-8 w-auto min-w-[8rem] max-w-[11rem] gap-2 text-xs [&>span]:truncate" aria-label={translateText("DDNS 地址范围")}><SelectValue /></SelectTrigger>
                              <SelectContent><SelectItem value="primary">{translateText("仅记录主 IP")}</SelectItem><SelectItem value="all">{translateText("记录全部检测 IP")}</SelectItem></SelectContent>
                            </Select>
                            <HintSwitch
                              hint={ddnsProviderEnabled ? translateText("开启后，Agent 上报的对应 IP 发生变化时会自动更新到系统设置中的 DDNS 服务商。") : translateText("请先在系统设置内启用 DDNS 服务商")}
                              checked={form.ddnsEnabled}
                              disabled={!ddnsProviderEnabled && !form.ddnsEnabled}
                              onCheckedChange={(checked) => setForm({ ...form, ddnsEnabled: checked })}
                            />
                          </div>
                        </div>
                        <div className="grid min-w-0 gap-2.5 sm:grid-cols-[8rem_minmax(0,1fr)]">
                          <Select
                            value={form.ddnsIpVersion}
                            disabled={!ddnsProviderEnabled}
                            onValueChange={(value) => setForm({ ...form, ddnsIpVersion: normalizeHostDdnsIpVersion(value) })}
                          >
                            <SelectTrigger className="h-8 min-w-0">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="ipv4">IPv4 / A</SelectItem>
                              <SelectItem value="ipv6">IPv6 / AAAA</SelectItem>
                              <SelectItem value="both">A + AAAA</SelectItem>
                            </SelectContent>
                          </Select>
                          <Input
                            className="h-8 min-w-0"
                            placeholder={translateText("例如: node.example.com")}
                            value={form.ddnsDomain}
                            disabled={!ddnsProviderEnabled}
                            onChange={(e) => setForm({ ...form, ddnsDomain: e.target.value })}
                          />
                        </div>
                      </div>
                    </>
                  ) : (
                    <div className="rounded-md bg-muted/35 px-3 py-2 text-sm text-muted-foreground">{translateText("仅管理员可配置主机其他配置。")}</div>
                  )}
                </section>
              </TabsContent>

            </div>
          </Tabs>
    );
  }

  function renderHostFormActions() {
    return (
          <DialogFooter>
            <Button variant="outline" onClick={closeHostEditor} disabled={isPending}>{translateText("取消")}</Button>
            <Button onClick={handleSubmit} disabled={isPending || !form.name}>
              {isPending ? translateText("处理中...") : translateText("保存")}
            </Button>
          </DialogFooter>
    );
  }

}

export default function Hosts() {
  return (
    <DashboardLayout>
      <HostsContent />
    </DashboardLayout>
  );
}
