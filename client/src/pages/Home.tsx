import { usePanelApp } from "@/lib/usePanelApp";
import { getFormatLocale } from "@/i18n";
import { t as translateText } from "@/i18n";
import { cn } from "@/lib/utils";
import { useAuth } from "@/_core/hooks/useAuth";
import AnimatedStatValue, { StatValuePersistenceContext } from "@/components/AnimatedStatValue";
import { useMotionEnabled } from "@/components/MotionPolicy";
import DashboardLayout from "@/components/DashboardLayout";
import { MetricReadout } from "@/components/MetricReadout";
import MobileAppSettings from "@/components/MobileAppSettings";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { pollingInterval } from "@/lib/polling";
import { adaptivePollingInterval } from "@/lib/queryPolicy";
import { trafficQuotaBreakdown, type TrafficQuotaSourceKind } from "@/lib/trafficQuota";
import { trpc } from "@/lib/trpc";
import {
  Activity,
  ArrowDownToLine,
  ArrowRightLeft,
  ArrowUpFromLine,
  BarChart3,
  Coins,
  Gift,
  Info,
  Package,
  Server,
  Shield,
  WalletCards,
  Wifi,
  Zap,
} from "lucide-react";
import { lazy, Suspense, useEffect, useMemo, useState, type ReactNode } from "react";
import { toast } from "@/lib/localizedToast";
// Avoid downloading and parsing Recharts for an empty dashboard.
const DashboardCharts = lazy(async () => {
  const { Area, AreaChart, CartesianGrid, Cell, Pie, PieChart, ResponsiveContainer, Tooltip: RTooltip, XAxis, YAxis } = await import("recharts");
  const charts = { Area, AreaChart, CartesianGrid, Cell, Pie, PieChart, ResponsiveContainer, RTooltip, XAxis, YAxis };
  return { default: ({ children }: { children: (components: typeof charts) => ReactNode }) => children(charts) };
});

const LOGIN_WELCOME_TOAST_KEY = "forwardx.loginWelcome";
const TRAFFIC_PIE_COLORS = ["var(--chart-1)", "var(--chart-2)", "var(--chart-4)", "var(--chart-5)", "var(--chart-3)", "#14b8a6", "#ec4899", "#f97316", "#64748b", "#a3a3a3"];
const DASHBOARD_RULE_ACTIVE_COLOR = "#2563eb";
const TRAFFIC_PIE_MAX_SEGMENTS = 5;

type TrafficPieDatum = {
  id: number | string;
  name: string;
  value: number;
  color: string;
  percent: number;
};

function formatBytes(bytes: number | string | null | undefined): string {
  const num = Number(bytes);
  if (!num || Number.isNaN(num)) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  const index = Math.min(units.length - 1, Math.floor(Math.log(Math.abs(num)) / Math.log(1024)));
  return `${parseFloat((num / 1024 ** index).toFixed(index === 0 ? 0 : 2))} ${units[index]}`;
}

function quotaSourceLabel(kind: TrafficQuotaSourceKind) {
  if (kind === "manual") return translateText("手工额度");
  if (kind === "addon") return translateText("已购附加流量");
  if (kind === "grant") return translateText("管理员加赠");
  if (kind === "check-in") return translateText("签到赠送流量");
  return translateText("套餐额度");
}

function formatQuotaBytes(bytes: number | string | null | undefined): string {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num <= 0) return "0 GB";
  return `${parseFloat((num / (1024 ** 3)).toFixed(2))} GB`;
}

function money(cents?: number | null, currency = "CNY") {
  return new Intl.NumberFormat(getFormatLocale(), { style: "currency", currency }).format((Number(cents) || 0) / 100);
}

function formatTrafficTime(value: string | Date): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "-";
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hour = String(date.getHours()).padStart(2, "0");
  const minute = String(date.getMinutes()).padStart(2, "0");
  return `${month}/${day} ${hour}:${minute}`;
}

function formatDate(value: string | Date | null | undefined): string {
  if (!value) return translateText("永久有效");
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? translateText("永久有效") : date.toLocaleDateString(getFormatLocale());
}

function getExpiryStatus(value: string | Date | null | undefined) {
  if (!value) return { label: translateText("永久有效"), tone: "normal" as const };
  const expiry = new Date(value).getTime();
  if (Number.isNaN(expiry)) return { label: translateText("永久有效"), tone: "normal" as const };
  const diffDays = Math.ceil((expiry - Date.now()) / 86_400_000);
  if (diffDays < 0) return { label: translateText("已到期"), tone: "danger" as const };
  if (diffDays <= 7) return { label: diffDays === 0 ? translateText("今日到期") : translateText("剩余 {0} 天", [diffDays]), tone: "warning" as const };
  return { label: translateText("剩余 {0} 天", [diffDays]), tone: "normal" as const };
}

export function DashboardStatCard({
  title,
  value,
  subtitle,
  icon: Icon,
  loading,
  cacheKey,
  fallbackValue,
  className,
  index = 0,
  direction,
}: {
  title: string;
  value: string | number;
  subtitle?: string;
  icon: React.ElementType;
  loading?: boolean;
  cacheKey: string;
  fallbackValue?: string | number;
  className?: string;
  index?: number;
  direction?: "inbound" | "outbound";
}) {
  return (
    <div
      className={cn("min-w-0", className)}
    >
      <Card enterIndex={index} interactive hoverable disableEnterAnimation className="pearl-stat h-full border-border/60">
        <CardContent className="p-4">
          <MetricReadout title={title} icon={Icon} direction={direction} value={
              <AnimatedStatValue
                as="p"
                value={value}
                loading={loading}
                cacheKey={cacheKey}
                fallbackValue={fallbackValue}
                className="[overflow-wrap:anywhere]"
              />
          } hint={subtitle && (
                <AnimatedStatValue
                  as="p"
                  value={subtitle}
                  loading={loading}
                  cacheKey={`${cacheKey}.subtitle`}
                  fallbackValue=""
                  className="break-words"
                />
          )} />
        </CardContent>
      </Card>
    </div>
  );
}

function CircularProgress({ value, color }: { value: number; color: string }) {
  const size = 78;
  const strokeWidth = 6;
  const radius = (size - strokeWidth) / 2;
  const circumference = radius * 2 * Math.PI;
  const offset = circumference - (Math.min(value, 100) / 100) * circumference;

  return (
    <div className="relative inline-flex items-center justify-center">
      <svg width={size} height={size} className="-rotate-90">
        <circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke="currentColor" strokeWidth={strokeWidth} className="text-muted/30" />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke={color}
          strokeWidth={strokeWidth}
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          strokeLinecap="round"
          className="transition-[stroke-dashoffset] duration-300 ease-[cubic-bezier(.22,1,.36,1)] motion-reduce:transition-none"
        />
      </svg>
      <span className="absolute text-sm font-bold tabular-nums">{Math.round(value)}%</span>
    </div>
  );
}

function FixedColorProgress({ value, color, className = "" }: { value: number; color: string; className?: string }) {
  const normalized = Math.max(0, Math.min(100, Number(value) || 0));
  return (
    <div className={`relative h-4 w-full overflow-hidden rounded-full bg-secondary ${className}`}>
      <div className="h-full w-full origin-left rounded-full transition-transform duration-300 ease-[cubic-bezier(.22,1,.36,1)] motion-reduce:transition-none" style={{ transform: `scaleX(${normalized / 100})`, backgroundColor: color }} />
    </div>
  );
}

function TrafficTooltipContent({ active, payload, label }: any) {
  if (!active || !payload?.length) return null;
  const data = payload[0]?.payload;
  if (!data) return null;
  return (
    <div className="rounded-lg border border-border bg-card px-3 py-2 shadow-md">
      <p className="mb-1.5 text-xs text-muted-foreground">{data.fullLabel || label}</p>
      <div className="space-y-1">
        <p className="flex items-center gap-1.5 text-xs tabular-nums">
          <span className="h-2 w-2 rounded-full" style={{ backgroundColor: "var(--traffic-in)" }} />
          <span className="text-muted-foreground">{translateText("入向")}</span>
          <span className="ml-auto font-semibold">{formatBytes(data.bytesIn)}</span>
        </p>
        <p className="flex items-center gap-1.5 text-xs tabular-nums">
          <span className="h-2 w-2 rounded-full" style={{ backgroundColor: "var(--traffic-out)" }} />
          <span className="text-muted-foreground">{translateText("出向")}</span>
          <span className="ml-auto font-semibold">{formatBytes(data.bytesOut)}</span>
        </p>
      </div>
    </div>
  );
}

function PieTooltipContent({ active, payload }: any) {
  if (!active || !payload?.length) return null;
  const item = payload[0]?.payload;
  if (!item) return null;
  return (
    <div className="rounded-lg border border-border bg-card px-3 py-2 shadow-md">
      <div className="flex items-center gap-2">
        <span className="h-2.5 w-2.5 rounded-sm" style={{ backgroundColor: item.color }} />
        <p className="max-w-52 truncate text-xs font-medium">{item.name}</p>
      </div>
      <div className="mt-1.5 flex items-center gap-3 text-xs text-muted-foreground tabular-nums">
        <span>{formatBytes(item.value)}</span>
        <span>{item.percent}%</span>
      </div>
    </div>
  );
}

function TrafficPieLoadingState() {
  return (
    <div className="grid gap-3 sm:grid-cols-[170px_minmax(0,1fr)] lg:grid-cols-1 2xl:grid-cols-[170px_minmax(0,1fr)]">
      <div className="flex h-44 min-w-0 items-center justify-center">
        <div className="relative flex h-32 w-32 items-center justify-center">
          <div className="absolute inset-0 rounded-full border-[18px] border-muted/70" />
          <div className="absolute inset-0 animate-spin rounded-full border-[18px] border-transparent border-r-blue-600/30 border-t-blue-600/80" />
          <div className="absolute inset-7 rounded-full bg-card/90 shadow-inner" />
          <div className="relative space-y-2 text-center">
            <Skeleton className="mx-auto h-4 w-16" />
            <Skeleton className="mx-auto h-2.5 w-8" />
          </div>
        </div>
      </div>
      <div className="space-y-2 py-1 text-xs">
        {[0, 1, 2].map((item) => (
          <div key={item} className="grid grid-cols-[minmax(0,1fr)_4.75rem_3rem] items-center gap-2 border-t border-border/50 py-1.5 first:border-t-0">
            <div className="flex min-w-0 items-center gap-2">
              <Skeleton className="h-2.5 w-2.5 shrink-0 rounded-full" />
              <Skeleton className="h-3 w-5 shrink-0" />
              <Skeleton className="h-3 min-w-0 flex-1" />
            </div>
            <Skeleton className="ml-auto h-3 w-16" />
            <Skeleton className="ml-auto h-3 w-9" />
          </div>
        ))}
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-2 sm:col-span-2 lg:col-span-1 2xl:col-span-2">
        {[0, 1, 2].map((item) => (
          <div key={item} className="flex items-center gap-1.5">
            <Skeleton className="h-2.5 w-3.5 rounded-sm" />
            <Skeleton className="h-3 w-16" />
          </div>
        ))}
      </div>
    </div>
  );
}

function TrafficPieSection({
  title,
  data,
  loading,
  wide = false,
}: {
  title: string;
  data: Array<{ id: number; name: string; value: number }>;
  loading: boolean;
  wide?: boolean;
}) {
  const [hasAnimated, setHasAnimated] = useState(false);
  const chartData = useMemo<TrafficPieDatum[]>(() => {
    const normalized = data
      .map((item) => ({ ...item, value: Number(item.value) || 0 }))
      .filter((item) => item.value > 0)
      .sort((a, b) => b.value - a.value);
    const visible = normalized.slice(0, TRAFFIC_PIE_MAX_SEGMENTS);
    const rest = normalized.slice(TRAFFIC_PIE_MAX_SEGMENTS);
    const merged = rest.length > 0
      ? [...visible, { id: "other", name: translateText("其他"), value: rest.reduce((sum, item) => sum + item.value, 0) }]
      : visible;
    const sum = merged.reduce((acc, item) => acc + item.value, 0);
    return merged.map((item, index) => ({
      id: item.id,
      name: item.name,
      value: item.value,
      color: TRAFFIC_PIE_COLORS[index % TRAFFIC_PIE_COLORS.length],
      percent: sum > 0 ? Number(((item.value / sum) * 100).toFixed(1)) : 0,
    }));
  }, [data]);
  const total = chartData.reduce((sum, item) => sum + item.value, 0);
  const motionEnabled = useMotionEnabled();
  const shouldAnimate = motionEnabled && chartData.length > 0 && total > 0 && !hasAnimated;

  return (
    <section aria-label={title} className="min-w-0 p-4 sm:p-5">
        <div className="mb-3 flex items-center justify-between gap-3">
          <h3 className="flex items-center gap-2 text-sm font-medium text-muted-foreground">
            <BarChart3 className="h-4 w-4" />
            {title}
          </h3>
          <span className="text-[11px] text-muted-foreground/70">{translateText("近 24H")}</span>
        </div>
        {loading && chartData.length === 0 ? (
          <TrafficPieLoadingState />
        ) : chartData.length === 0 || total <= 0 ? (
          <div className="flex h-44 flex-col items-center justify-center gap-2 rounded-xl bg-muted/20 text-sm text-muted-foreground">
            <BarChart3 className="h-5 w-5 text-muted-foreground/50" />{translateText("暂无流量数据")}</div>
        ) : (
          <div className={cn("grid gap-3", wide
            ? "sm:grid-cols-[220px_minmax(0,1fr)] sm:items-center sm:gap-x-6 xl:grid-cols-[260px_minmax(0,1fr)]"
            : "sm:grid-cols-[170px_minmax(0,1fr)] lg:grid-cols-1 2xl:grid-cols-[170px_minmax(0,1fr)]")}>
            <div className={cn("h-44 min-w-0", wide && "sm:h-56")}>
              <Suspense fallback={<Skeleton className="h-full w-full" />}>
                <DashboardCharts>{({ PieChart, Pie, Cell, RTooltip, ResponsiveContainer }) => (
                  <ResponsiveContainer width="100%" height="100%">
                    <PieChart margin={{ top: 4, right: 4, bottom: 4, left: 4 }}>
                      <Pie
                        data={chartData}
                        dataKey="value"
                        nameKey="name"
                        cx="50%"
                        cy="50%"
                        startAngle={90}
                        endAngle={-270}
                        innerRadius="60%"
                        outerRadius="80%"
                        paddingAngle={2}
                        minAngle={3}
                        cornerRadius={6}
                        label={false}
                        labelLine={false}
                        isAnimationActive={shouldAnimate}
                        animationBegin={shouldAnimate ? 80 : 0}
                        animationDuration={shouldAnimate ? 900 : 0}
                        animationEasing="ease-out"
                        onAnimationEnd={() => setHasAnimated(true)}
                      >
                        {chartData.map((item) => (
                          <Cell key={item.id} fill={item.color} stroke="transparent" strokeWidth={0} />
                        ))}
                      </Pie>
                      <text x="50%" y="46%" textAnchor="middle" dominantBaseline="central" className="fill-foreground text-sm font-semibold tabular-nums">
                        {formatBytes(total)}
                      </text>
                      <text x="50%" y="59%" textAnchor="middle" dominantBaseline="central" className="fill-muted-foreground text-[11px]">{translateText("合计")}</text>
                      <RTooltip content={<PieTooltipContent />} wrapperStyle={{ pointerEvents: "none" }} />
                    </PieChart>
                  </ResponsiveContainer>
                )}</DashboardCharts>
              </Suspense>
            </div>
            <div className={cn("max-h-44 min-w-0 overflow-y-auto pe-2 text-xs [scrollbar-gutter:stable]", wide && "sm:max-h-56")}>
              {chartData.map((item, index) => (
                <div
                  key={item.id}
                  className="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(4.75rem,max-content)_3rem] items-center gap-2 border-t border-border/50 py-1.5 first:border-t-0"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: item.color }} />
                    <span className="w-5 shrink-0 text-[11px] font-semibold text-muted-foreground">#{index + 1}</span>
                    <span className="min-w-0 truncate font-medium" title={item.name}>{item.name}</span>
                  </div>
                  <div className="whitespace-nowrap text-right text-muted-foreground tabular-nums">
                    {formatBytes(item.value)}
                  </div>
                  <div className="whitespace-nowrap text-right font-semibold tabular-nums">
                    {item.percent}%
                  </div>
                  <div aria-hidden="true" className="pearl-share-track col-span-3 h-1 overflow-hidden rounded-full bg-muted">
                    <div className="h-full rounded-full transition-[width] duration-300" style={{ width: `${item.percent}%`, backgroundColor: item.color }} />
                  </div>
                </div>
              ))}
            </div>
            <div className={cn("flex flex-wrap gap-x-3 gap-y-2", wide
              ? "sm:col-span-2"
              : "sm:col-span-2 lg:col-span-1 2xl:col-span-2")}>
              {chartData.map((item) => (
                <div key={item.id} className="flex max-w-full items-center gap-1.5 text-[11px] text-muted-foreground">
                  <span className="h-2.5 w-3.5 shrink-0 rounded-sm" style={{ backgroundColor: item.color }} />
                  <span className="max-w-28 truncate">{item.name}</span>
                </div>
              ))}
            </div>
          </div>
        )}
    </section>
  );
}

type TrafficSectionData = Array<{ id: number; name: string; value: number }>;

function hasTrafficData(data: TrafficSectionData) {
  return data.some((item) => Number(item.value) > 0);
}

export function DashboardTrafficOverview({ tunnelData, portData, groupData, loading }: {
  tunnelData: TrafficSectionData;
  portData: TrafficSectionData;
  groupData: TrafficSectionData;
  loading: boolean;
}) {
  const sections = [
    { key: "tunnel", title: translateText("隧道流量"), data: tunnelData },
    { key: "port", title: translateText("端口转发流量"), data: portData },
    { key: "group", title: translateText("转发组流量"), data: groupData },
  ];
  const visibleSections = loading ? sections : sections.filter((section) => hasTrafficData(section.data));
  const emptySections = loading ? [] : sections.filter((section) => !hasTrafficData(section.data));
  const columns = visibleSections.length >= 3 ? "lg:grid-cols-3 lg:divide-x lg:divide-y-0" : visibleSections.length === 2 ? "lg:grid-cols-2 lg:divide-x lg:divide-y-0" : "lg:grid-cols-1";

  return (
    <Card data-theme-panel="distribution" className="border-border/40">
      {!loading && emptySections.length > 0 && (
        <div className="flex min-w-0 flex-wrap items-center gap-2 border-b border-border/50 px-4 py-3 text-xs sm:px-5">
          <span className="shrink-0 font-medium text-muted-foreground">{translateText("暂无数据")}</span>
          {emptySections.map((section) => (
            <span key={section.key} className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-md bg-muted/35 px-2 py-1 text-muted-foreground">
              <span className="truncate">{section.title}</span>
              <span className="shrink-0 text-muted-foreground/70">{translateText("暂无")}</span>
            </span>
          ))}
        </div>
      )}
      <div className={`grid min-w-0 divide-y divide-border/50 ${columns}`}>
        {visibleSections.map((section) => (
          <TrafficPieSection
            key={section.key}
            title={section.title}
            data={section.data}
            loading={loading}
            wide={visibleSections.length === 1 && !loading}
          />
        ))}
      </div>
    </Card>
  );
}

export function DashboardStatusOverview({ isAdmin, loading, onlineHosts, totalHosts, activeRules, totalRules }: {
  isAdmin: boolean;
  loading: boolean;
  onlineHosts: number;
  totalHosts: number;
  activeRules: number;
  totalRules: number;
}) {
  const onlineRate = totalHosts > 0 ? Math.round((onlineHosts / totalHosts) * 100) : 0;
  const activeRate = totalRules > 0 ? Math.round((activeRules / totalRules) * 100) : 0;
  return (
    <Card data-theme-panel="status" className="border-border/40">
      <div className={`grid min-w-0 divide-y divide-border/50 lg:divide-x lg:divide-y-0 ${isAdmin ? "lg:grid-cols-3" : "lg:grid-cols-2"}`}>
        {isAdmin && (
          <section aria-label={translateText("主机在线率")} className="min-w-0 p-4 sm:p-5">
            <h3 className="mb-4 flex items-center gap-2 text-sm font-medium text-muted-foreground">
              <Wifi className="h-4 w-4" />{translateText("主机在线率")}
            </h3>
            <div className="flex items-center gap-5">
              {loading ? <Skeleton className="h-20 w-20 rounded-full" /> : <CircularProgress value={onlineRate} color="#10b981" />}
              <div className="space-y-2 text-sm tabular-nums">
                <div className="flex items-center gap-2">
                  <span className="h-2 w-2 rounded-full bg-emerald-500" />{translateText("在线 ")}{onlineHosts}
                </div>
                <div className="flex items-center gap-2 text-muted-foreground">
                  <span className="h-2 w-2 rounded-full bg-muted-foreground/30" />{translateText("离线 ")}{totalHosts - onlineHosts}
                </div>
              </div>
            </div>
          </section>
        )}
        <section aria-label={translateText("规则启用率")} className="min-w-0 p-4 sm:p-5">
          <h3 className="mb-4 flex items-center gap-2 text-sm font-medium text-muted-foreground">
            <Zap className="h-4 w-4" />{translateText("规则启用率")}
          </h3>
          <div className="flex items-center gap-5">
            {loading ? <Skeleton className="h-20 w-20 rounded-full" /> : <CircularProgress value={activeRate} color={DASHBOARD_RULE_ACTIVE_COLOR} />}
            <div className="space-y-2 text-sm tabular-nums">
              <div className="flex items-center gap-2">
                <span className="h-2 w-2 rounded-full" style={{ backgroundColor: DASHBOARD_RULE_ACTIVE_COLOR }} />{translateText("已启用 ")}{activeRules}
              </div>
              <div className="flex items-center gap-2 text-muted-foreground">
                <span className="h-2 w-2 rounded-full bg-muted-foreground/30" />{translateText("停用 ")}{totalRules - activeRules}
              </div>
            </div>
          </div>
        </section>
        <section aria-label={translateText("系统概览")} className="min-w-0 p-4 sm:p-5">
          <h3 className="mb-4 flex items-center gap-2 text-sm font-medium text-muted-foreground">
            <Activity className="h-4 w-4" />{translateText("系统概览")}
          </h3>
          <div className="flex min-h-20 flex-col justify-center gap-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm text-muted-foreground">{translateText("规则负载")}</span>
              <div className="flex w-32 items-center gap-2">
                <FixedColorProgress value={activeRate} color={DASHBOARD_RULE_ACTIVE_COLOR} className="h-1.5" />
                <span className="w-8 text-right text-xs font-medium tabular-nums">{activeRate}%</span>
              </div>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm text-muted-foreground">{translateText("用户角色")}</span>
              <Badge variant="secondary" className="px-2 py-0.5 text-[11px]">
                {isAdmin ? <><Shield className="mr-1 h-3 w-3" />{translateText("管理员")}</> : translateText("普通用户")}
              </Badge>
            </div>
          </div>
        </section>
      </div>
    </Card>
  );
}

function DashboardContent() {
  const commerce = usePanelApp("commerce");
  const motionEnabled = useMotionEnabled();
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const { data: stats, isLoading, isError: statsError, dataUpdatedAt: statsAt } = trpc.dashboard.stats.useQuery(undefined, { refetchInterval: adaptivePollingInterval(pollingInterval("normal")), placeholderData: (previousData) => previousData });
  const { data: trafficTotals, isLoading: trafficTotalsLoading, isError: totalsError, dataUpdatedAt: totalsAt } = trpc.dashboard.trafficTotals.useQuery(undefined, {
    refetchInterval: adaptivePollingInterval(pollingInterval("normal")),
    staleTime: 5000,
    placeholderData: (previousData) => previousData,
  });
  const { data: wallet, isLoading: walletLoading } = trpc.billing.me.useQuery(undefined, { enabled: commerce && !isAdmin, placeholderData: (previousData) => previousData });
  const { data: trafficBilling, isLoading: trafficBillingLoading } = trpc.trafficBilling.status.useQuery(undefined, { enabled: commerce, placeholderData: (previousData) => previousData });
  const utils = trpc.useUtils();
  const { data: checkIn } = trpc.plans.trafficCheckInStatus.useQuery(undefined, {
    enabled: commerce,
    refetchInterval: adaptivePollingInterval(pollingInterval("slow")),
  });
  const { data: subscriptions = [], isLoading: subscriptionsLoading } = trpc.plans.mySubscriptions.useQuery(undefined, {
    enabled: commerce && !isAdmin,
    refetchInterval: adaptivePollingInterval(pollingInterval("slow", !!checkIn?.enabled)),
    placeholderData: (previousData) => previousData,
  });
  const claimCheckIn = trpc.plans.claimTrafficCheckIn.useMutation({
    onSuccess: ({ rewards }) => {
      utils.plans.trafficCheckInStatus.setData(undefined, { enabled: true, eligible: false, claimedToday: true });
      void utils.plans.mySubscriptions.invalidate();
      void utils.dashboard.userTraffic.invalidate();
      const totalBytes = rewards.reduce((total, reward) => total + reward.trafficBytes, 0);
      toast.success(translateText("签到成功，{0} 个套餐共获得 {1}", [rewards.length, formatBytes(totalBytes)]));
    },
    onSettled: () => { void utils.plans.trafficCheckInStatus.invalidate(); },
    onError: error => toast.error(error.message || translateText("签到失败")),
  });
  const { data: userTraffic = [], isLoading: userTrafficLoading } = trpc.dashboard.userTraffic.useQuery(undefined, { refetchInterval: adaptivePollingInterval(pollingInterval("slow")), placeholderData: (previousData) => previousData });
  const { data: trafficBreakdown, isLoading: breakdownLoading, isError: breakdownError, dataUpdatedAt: breakdownAt } = trpc.dashboard.trafficBreakdown.useQuery(
    { hours: 24, limit: 30 },
    { refetchInterval: adaptivePollingInterval(pollingInterval("slow")), staleTime: 25000, placeholderData: (previousData) => previousData },
  );
  const { data: trafficSeries, isLoading: trendLoading, isError: trendError, dataUpdatedAt: trendAt } = trpc.dashboard.trafficSeries.useQuery(
    { hours: 24, bucketMinutes: 60 },
    { refetchInterval: adaptivePollingInterval(pollingInterval("slow")), staleTime: 25000, placeholderData: (previousData) => previousData },
  );

  const chartData = useMemo(
    () =>
      (trafficSeries || []).map((point: any) => ({
        label: formatTrafficTime(point.bucket),
        fullLabel: formatTrafficTime(point.bucket),
        bytesIn: Number(point.bytesIn) || 0,
        bytesOut: Number(point.bytesOut) || 0,
      })),
    [trafficSeries],
  );

  const currentUserTraffic = useMemo(() => {
    // auth.me already returned these account fields from the server. Use them
    // immediately, then replace with the separately refreshed usage response.
    return userTraffic.find((item: any) => Number(item.id) === Number(user?.id)) || user;
  }, [userTraffic, user]);

  const [cachedTrafficBreakdown, setCachedTrafficBreakdown] = useState<typeof trafficBreakdown | null>(null);
  useEffect(() => {
    if (trafficBreakdown) setCachedTrafficBreakdown(trafficBreakdown);
  }, [trafficBreakdown]);
  const visibleTrafficBreakdown = trafficBreakdown || cachedTrafficBreakdown;

  const accountTrafficLimit = Number(currentUserTraffic?.trafficLimit) || 0;
  const trafficUsed = Number(currentUserTraffic?.trafficUsed) || 0;
  const trafficBillingEnabled = !!trafficBilling?.enabled;
  const trafficBillingBytes = Number(trafficBilling?.totalBytes || 0);
  const trafficBillingAmount = Number(trafficBilling?.totalAmountCents || 0);
  const trafficBillingBilledGb = Number(trafficBilling?.totalBilledGb || 0);

  const activeSubscriptions = useMemo(() => {
    const now = Date.now();
    return (subscriptions || []).filter((subscription: any) => {
      const expiresAt = subscription.expiresAt ? new Date(subscription.expiresAt).getTime() : Number.POSITIVE_INFINITY;
      return subscription.status === "active" && expiresAt > now;
    });
  }, [subscriptions]);
  const activeSubscription = activeSubscriptions[0];
  const quota = useMemo(
    () => trafficQuotaBreakdown(currentUserTraffic || user, subscriptions, Date.now(), !!checkIn?.enabled),
    [checkIn?.enabled, currentUserTraffic, subscriptions, user],
  );
  const trafficLimit = quota.unlimited
    ? 0
    : accountTrafficLimit > 0
      ? accountTrafficLimit
      : quota.totalBytes;
  const trafficPercent = trafficLimit > 0 ? Math.min(100, Math.round((trafficUsed / trafficLimit) * 100)) : 0;
  const accountTrafficLoading = userTrafficLoading && !currentUserTraffic;
  const accountStatusLoading = accountTrafficLoading || subscriptionsLoading;
  const dashboardRefreshFailed = statsError || totalsError || breakdownError || trendError;
  const dashboardUpdatedAt = Math.min(...[statsAt, totalsAt, breakdownAt, trendAt].filter(at => at > 0));
  const accountCacheScope = user?.id ? String(user.id) : "current";
  const accountExpiresAt = currentUserTraffic ? currentUserTraffic.expiresAt ?? null : activeSubscription?.expiresAt ?? null;
  const expiry = quota.hasQuota ? getExpiryStatus(accountExpiresAt) : { label: "---", tone: "normal" as const };
  const manuallyPaused = !isAdmin && currentUserTraffic?.forwardAccessPauseReason === "manual";
  const canForward = isAdmin || (!manuallyPaused && !!currentUserTraffic?.canAddRules);
  const canForwardText = canForward
    ? translateText("转发已启用")
    : manuallyPaused
      ? translateText("无转发权限，请联系管理员")
      : translateText("转发已停用");
  const quotaExpiryText = quota.hasQuota ? formatDate(accountExpiresAt) : "---";
  const quotaProgressText = quota.hasQuota
    ? trafficLimit > 0
      ? `${formatQuotaBytes(trafficUsed)} / ${formatQuotaBytes(trafficLimit)} (${trafficPercent}%)`
      : translateText("{0} / 不限", [formatQuotaBytes(trafficUsed)])
    : "---";
  const quotaProgressValue = quota.hasQuota && trafficLimit > 0 ? trafficPercent : 0;
  const trafficBillingBytesText = trafficBillingEnabled ? formatBytes(trafficBillingBytes) : translateText("未开启");
  const trafficBillingAmountText = trafficBillingEnabled ? money(trafficBillingAmount) : "-";
  const trafficBillingAdminSubtitle = trafficBillingEnabled ? translateText("已计费 {0}GB", [trafficBillingBilledGb]) : translateText("流量计费功能未开启");
  const trafficBillingUserSubtitle = trafficBillingEnabled ? translateText("已计费 {0}GB", [trafficBillingBilledGb]) : translateText("管理员未开启");

  const mobileReminderSnapshot = useMemo(
    () => ({
      trafficLimit: quota.hasQuota ? trafficLimit : 0,
      trafficUsed: quota.hasQuota ? trafficUsed : 0,
      expiresAt: quota.hasQuota ? accountExpiresAt : null,
    }),
    [accountExpiresAt, quota.hasQuota, trafficLimit, trafficUsed],
  );

  const tunnelRuleTrafficData = useMemo(
    () => (visibleTrafficBreakdown?.tunnelRules || []).map((item: any) => ({ id: Number(item.id), name: item.name, value: Number(item.totalBytes) || 0 })),
    [visibleTrafficBreakdown?.tunnelRules],
  );
  const portRuleTrafficData = useMemo(
    () => (visibleTrafficBreakdown?.portRules || []).map((item: any) => ({ id: Number(item.id), name: item.name, value: Number(item.totalBytes) || 0 })),
    [visibleTrafficBreakdown?.portRules],
  );
  const forwardGroupRuleTrafficData = useMemo(
    () => (visibleTrafficBreakdown?.forwardGroupRules || []).map((item: any) => ({ id: Number(item.id), name: item.name, value: Number(item.totalBytes) || 0 })),
    [visibleTrafficBreakdown?.forwardGroupRules],
  );

  return (
    <div data-theme-part="dashboard" className="space-y-6">
      <div data-theme-part="dashboard-banner" className="pearl-page-header">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">{translateText("仪表盘")}</h1>
          <p className="mt-1 text-xs text-muted-foreground" title={stats?.summaryUpdatedAt ? translateText("上次更新：{0}", [new Date(stats.summaryUpdatedAt).toLocaleString(getFormatLocale())]) : undefined}>{translateText("统计约每分钟更新，余额与额度实时校验")}</p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {checkIn?.enabled && <Button size="sm" variant="outline" onClick={() => claimCheckIn.mutate()}
            disabled={!checkIn.eligible || checkIn.claimedToday || claimCheckIn.isPending}>
            <Gift className="mr-1.5 h-4 w-4" />
            {translateText(checkIn.claimedToday ? "今天已签到" : !checkIn.eligible ? "暂无可签到套餐" : claimCheckIn.isPending ? "签到中..." : "签到领流量")}
          </Button>}
          <div className="pearl-spec-plate">{new Date().toLocaleDateString(getFormatLocale(), { year: "numeric", month: "short", day: "numeric" })}</div>
          <Badge variant="outline" title={Number.isFinite(dashboardUpdatedAt) ? translateText("上次更新：{0}", [new Date(dashboardUpdatedAt).toLocaleString(getFormatLocale())]) : undefined} className={`max-w-full gap-1.5 whitespace-normal px-3 py-1.5 ${dashboardRefreshFailed ? "border-amber-500/30 text-amber-700 dark:text-amber-300" : "text-muted-foreground"}`}>
            <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dashboardRefreshFailed ? "bg-amber-500" : "bg-emerald-500"}`} />
            {translateText(dashboardRefreshFailed ? "部分数据更新失败，保留上次结果" : "系统在线")}</Badge>
        </div>
      </div>

      <div data-theme-part="dashboard-stats" className={`grid grid-cols-2 gap-3 sm:gap-4 ${isAdmin ? "lg:grid-cols-4" : "lg:grid-cols-3"}`}>
        {isAdmin && (
          <DashboardStatCard
            title={translateText("主机总数")}
            value={stats?.totalHosts ?? 0}
            subtitle={translateText("{0} 台在线", [stats?.onlineHosts ?? 0])}
            icon={Server}
            loading={isLoading || !stats}
            cacheKey="home.stats.totalHosts"
            fallbackValue="—"
            index={0}
          />
        )}
        <DashboardStatCard
          title={translateText("转发规则")}
          value={stats?.totalRules ?? 0}
          subtitle={translateText("{0} 条已启用", [stats?.activeRules ?? 0])}
          icon={ArrowRightLeft}
          loading={isLoading || !stats}
          cacheKey="home.stats.totalRules"
          fallbackValue="—"
          className={isAdmin ? undefined : "col-span-2 lg:col-span-1"}
          index={isAdmin ? 1 : 0}
        />
        <DashboardStatCard
          title={translateText("入向流量")}
          direction="inbound"
          value={formatBytes(trafficTotals?.totalTrafficIn ?? 0)}
          subtitle={translateText("累计入向")}
          icon={ArrowDownToLine}
          loading={trafficTotalsLoading || !trafficTotals}
          cacheKey="home.stats.totalTrafficIn"
          fallbackValue="—"
          index={isAdmin ? 2 : 1}
        />
        <DashboardStatCard
          title={translateText("出向流量")}
          direction="outbound"
          value={formatBytes(trafficTotals?.totalTrafficOut ?? 0)}
          subtitle={translateText("累计出向")}
          icon={ArrowUpFromLine}
          loading={trafficTotalsLoading || !trafficTotals}
          cacheKey="home.stats.totalTrafficOut"
          fallbackValue="—"
          index={isAdmin ? 3 : 2}
        />
      </div>

      <MobileAppSettings snapshot={mobileReminderSnapshot} />

      {isAdmin ? (
        <Card data-theme-panel="consumption" className="relative overflow-hidden border-border/40 bg-card/60 backdrop-blur-md">
          <div className="absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-primary/40 to-transparent" />
          <CardHeader className="pb-3">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <CardTitle className="flex items-center gap-2 text-sm font-medium text-muted-foreground">
                <Shield className="h-4 w-4" />{translateText("我的消耗")}</CardTitle>
              <Badge variant="outline" className="w-fit self-start border-emerald-500/30 text-emerald-600">
                <AnimatedStatValue
                  value={translateText("管理员权限")}
                  loading={false}
                  cacheKey={`home.account.${accountCacheScope}.adminBadge`}
                  fallbackValue={translateText("管理员权限")}
                />
              </Badge>
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid grid-cols-2 gap-3 xl:grid-cols-4 [&>*]:min-w-0 [&_.forwardx-stat-value]:break-words [&_.forwardx-stat-value]:[overflow-wrap:anywhere] [&_svg]:shrink-0">
              <div className="pearl-hover-card rounded-lg border border-border/50 bg-background/35 p-3">
                <p className="flex items-center gap-1 text-xs text-muted-foreground">
                  <Activity className="h-3 w-3" />{translateText("我的已用流量")}</p>
                <AnimatedStatValue
                  as="p"
                  value={formatBytes(trafficUsed)}
                  loading={accountTrafficLoading}
                  cacheKey={`home.account.${accountCacheScope}.trafficUsed`}
                  fallbackValue="0 B"
                  className="mt-1 text-xl font-semibold tabular-nums"
                />
                <p className="mt-1 text-[11px] text-muted-foreground">{translateText("按当前登录账号统计")}</p>
              </div>
              <div className="pearl-hover-card rounded-lg border border-border/50 bg-background/35 p-3">
                <p className="flex items-center gap-1 text-xs text-muted-foreground">
                  <Coins className="h-3 w-3" />{translateText("计费流量")}</p>
                <AnimatedStatValue
                  as="p"
                  value={trafficBillingBytesText}
                  loading={trafficBillingLoading}
                  cacheKey={`home.account.${accountCacheScope}.billingTraffic`}
                  fallbackValue={translateText("未开启")}
                  className="mt-1 text-xl font-semibold tabular-nums"
                />
                <AnimatedStatValue
                  as="p"
                  value={trafficBillingAdminSubtitle}
                  loading={trafficBillingLoading}
                  cacheKey={`home.account.${accountCacheScope}.billingTrafficSubtitle`}
                  fallbackValue={translateText("流量计费功能未开启")}
                  className="mt-1 text-[11px] text-muted-foreground"
                />
              </div>
              <div className="pearl-hover-card rounded-lg border border-border/50 bg-background/35 p-3">
                <p className="flex items-center gap-1 text-xs text-muted-foreground">
                  <WalletCards className="h-3 w-3" />{translateText("计费消费")}</p>
                <AnimatedStatValue
                  as="p"
                  value={trafficBillingAmountText}
                  loading={trafficBillingLoading}
                  cacheKey={`home.account.${accountCacheScope}.billingAmount`}
                  fallbackValue="-"
                  className="mt-1 text-xl font-semibold tabular-nums"
                />
                <p className="mt-1 text-[11px] text-muted-foreground">{translateText("仅统计当前账号")}</p>
              </div>
              <div className="pearl-hover-card rounded-lg border border-border/50 bg-background/35 p-3">
                <p className="flex items-center gap-1 text-xs text-muted-foreground">
                  <Shield className="h-3 w-3" />{translateText("权限状态")}</p>
                <AnimatedStatValue
                  as="p"
                  value={translateText("管理员")}
                  loading={false}
                  cacheKey={`home.account.${accountCacheScope}.permission`}
                  fallbackValue={translateText("管理员")}
                  className="mt-1 text-xl font-semibold"
                />
                <p className="mt-1 text-[11px] text-muted-foreground">{translateText("不受套餐订阅限制")}</p>
              </div>
            </div>
          </CardContent>
        </Card>
      ) : (
        <Card className="relative overflow-hidden border-border/40 bg-card/60 backdrop-blur-md">
          <div className="absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-primary/40 to-transparent" />
          <CardHeader className="pb-3">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <CardTitle className="flex items-center gap-2 text-sm font-medium text-muted-foreground">
                <Shield className="h-4 w-4" />{translateText("我的账户状态")}</CardTitle>
              <div className="flex flex-wrap gap-2">
                <Badge variant={canForward ? "outline" : "destructive"} className={canForward ? "border-emerald-500/30 text-emerald-600" : ""}>
                  <AnimatedStatValue
                    value={canForwardText}
                    loading={accountTrafficLoading}
                    cacheKey={`home.account.${accountCacheScope}.canForward`}
                    fallbackValue={translateText("转发已停用")}
                  />
                </Badge>
                <Badge variant={expiry.tone === "danger" ? "destructive" : "outline"} className={expiry.tone === "warning" ? "border-amber-500/40 text-amber-600" : ""}>
                  <AnimatedStatValue
                    value={expiry.label}
                    loading={accountStatusLoading}
                    cacheKey={`home.account.${accountCacheScope}.expiry`}
                    fallbackValue="---"
                  />
                </Badge>
              </div>
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-7">
              <div className="pearl-hover-card rounded-lg border border-border/50 bg-background/35 p-3 xl:col-span-2">
                <p className="text-xs text-muted-foreground">{translateText("流量额度")}</p>
                <AnimatedStatValue
                  as="p"
                  value={quotaProgressText}
                  loading={accountStatusLoading}
                  cacheKey={`home.account.${accountCacheScope}.planProgress`}
                  fallbackValue="---"
                  className="mt-1 text-xl font-semibold tabular-nums"
                />
                {!accountStatusLoading && quota.sources.length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
                    {quota.sources.map((source) => (
                      <span key={source.kind} className="whitespace-nowrap">
                        {quotaSourceLabel(source.kind)} {source.unlimited ? translateText("不限") : formatQuotaBytes(source.bytes)}
                      </span>
                    ))}
                  </div>
                )}
              </div>
              <div className="pearl-hover-card rounded-lg border border-border/50 bg-background/35 p-3">
                <p className="text-xs text-muted-foreground">{translateText("到期时间")}</p>
                <AnimatedStatValue
                  as="p"
                  value={quotaExpiryText}
                  loading={accountStatusLoading}
                  cacheKey={`home.account.${accountCacheScope}.planExpiry`}
                  fallbackValue="---"
                  className="mt-1 text-xl font-semibold tabular-nums"
                />
              </div>
              {commerce && <>
              <div className="pearl-hover-card rounded-lg border border-border/50 bg-background/35 p-3">
                <p className="flex items-center gap-1 text-xs text-muted-foreground">
                  <WalletCards className="h-3 w-3" />{translateText("账户余额")}</p>
                <AnimatedStatValue
                  as="p"
                  value={money(wallet?.balanceCents)}
                  loading={walletLoading}
                  cacheKey={`home.account.${accountCacheScope}.wallet`}
                  fallbackValue="—"
                  className="mt-1 text-xl font-semibold tabular-nums"
                />
              </div>
              <div className="pearl-hover-card rounded-lg border border-border/50 bg-background/35 p-3">
                <p className="flex items-center gap-1 text-xs text-muted-foreground">
                  <WalletCards className="h-3 w-3" />{translateText("计费流量")}</p>
                <AnimatedStatValue
                  as="p"
                  value={trafficBillingBytesText}
                  loading={trafficBillingLoading}
                  cacheKey={`home.account.${accountCacheScope}.userBillingTraffic`}
                  fallbackValue={translateText("未开启")}
                  className="mt-1 text-xl font-semibold tabular-nums"
                />
                <AnimatedStatValue
                  as="p"
                  value={trafficBillingUserSubtitle}
                  loading={trafficBillingLoading}
                  cacheKey={`home.account.${accountCacheScope}.userBillingTrafficSubtitle`}
                  fallbackValue={translateText("管理员未开启")}
                  className="mt-1 text-[11px] text-muted-foreground"
                />
              </div>
              <div className="pearl-hover-card rounded-lg border border-border/50 bg-background/35 p-3">
                <p className="flex items-center gap-1 text-xs text-muted-foreground">
                  <WalletCards className="h-3 w-3" />{translateText("计费消费")}</p>
                <AnimatedStatValue
                  as="p"
                  value={trafficBillingAmountText}
                  loading={trafficBillingLoading}
                  cacheKey={`home.account.${accountCacheScope}.userBillingAmount`}
                  fallbackValue="-"
                  className="mt-1 text-xl font-semibold tabular-nums"
                />
                <p className="mt-1 text-[11px] text-muted-foreground">{translateText("仅统计流量计费资源")}</p>
              </div>
              <div className="pearl-hover-card rounded-lg border border-border/50 bg-background/35 p-3">
                <p className="flex items-center gap-1 text-xs text-muted-foreground">
                  <Package className="h-3 w-3" />{translateText("当前套餐")}</p>
                <AnimatedStatValue
                  as="p"
                  value={activeSubscriptions.length > 1
                    ? translateText("{0} 等 {1} 个套餐", [activeSubscription?.planName || "---", activeSubscriptions.length])
                    : activeSubscription?.planName || "---"}
                  loading={subscriptionsLoading}
                  cacheKey={`home.account.${accountCacheScope}.planName`}
                  fallbackValue="---"
                  className="mt-1 truncate text-xl font-semibold"
                />
              </div>
              </>}
            </div>
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
                <span>{translateText("流量额度使用进度")}</span>
                <AnimatedStatValue
                  value={quotaProgressText}
                  loading={accountStatusLoading}
                  cacheKey={`home.account.${accountCacheScope}.planProgress.inline`}
                  fallbackValue="---"
                  className="tabular-nums"
                />
              </div>
              <Progress value={quotaProgressValue} className="h-2" />
              <p className="text-[11px] text-muted-foreground/70">
                {quota.sources.length > 0
                  ? translateText("额度来源：{0}。", [quota.sources.map((source) => quotaSourceLabel(source.kind)).join("、")])
                  : translateText("暂无生效流量额度。")}
                {quota.hasQuota && currentUserTraffic?.trafficAutoReset ? translateText(" 每月 {0} 日自动重置。", [currentUserTraffic.trafficResetDay || 1]) : ""}
              </p>
            </div>
          </CardContent>
        </Card>
      )}

      <Card data-theme-panel="trend" variant="featured" className="border-border/40">
        <CardHeader className="pb-2">
          <div className="flex items-center justify-between">
            <CardTitle className="flex items-center gap-2 text-sm font-medium text-muted-foreground">
              <BarChart3 className="h-4 w-4" />{translateText("近 24H 流量展示")}<span className="text-xs font-normal text-muted-foreground/80">{translateText("每小时汇总")}</span>
            </CardTitle>
            <div className="flex items-center gap-4 text-xs text-muted-foreground">
              <span className="flex items-center gap-1.5">
                <span className="h-0.5 w-4 rounded-full" style={{ backgroundColor: "var(--traffic-in)" }} />{translateText("入向")}</span>
              <span className="flex items-center gap-1.5">
                <span className="h-0 w-4 border-t-2 border-dashed" style={{ borderColor: "var(--traffic-out)" }} />{translateText("出向")}</span>
            </div>
          </div>
          <p className="mt-1 flex items-center gap-1 text-xs text-muted-foreground/80">
            <Info className="h-3 w-3" />{translateText("每小时汇总一次可见规则流量。")}</p>
        </CardHeader>
        <CardContent>
          <div className="h-52 w-full sm:h-64">
            {trendLoading && !trafficSeries ? (
              <Skeleton className="h-full w-full" />
            ) : chartData.length === 0 ? (
              <div className="flex h-full items-center justify-center text-sm text-muted-foreground">{translateText("暂无流量数据")}</div>
            ) : (
              <Suspense fallback={<Skeleton className="h-full w-full" />}>
                <DashboardCharts>{({ AreaChart, Area, CartesianGrid, XAxis, YAxis, RTooltip, ResponsiveContainer }) => (
                  <ResponsiveContainer width="100%" height="100%">
                    <AreaChart data={chartData} margin={{ top: 10, right: 16, left: 0, bottom: 0 }}>
                      <defs>
                        <linearGradient id="trafficInGradient" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%" stopColor="var(--traffic-in)" stopOpacity={0.3} />
                          <stop offset="95%" stopColor="var(--traffic-in)" stopOpacity={0.02} />
                        </linearGradient>
                        <linearGradient id="trafficOutGradient" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%" stopColor="var(--traffic-out)" stopOpacity={0.18} />
                          <stop offset="95%" stopColor="var(--traffic-out)" stopOpacity={0.01} />
                        </linearGradient>
                      </defs>
                      <CartesianGrid vertical={false} strokeDasharray="3 5" stroke="var(--color-border)" />
                      <XAxis dataKey="label" tick={{ fontSize: 11 }} minTickGap={60} interval="preserveStartEnd" />
                      <YAxis
                        tick={{ fontSize: 11 }}
                        // A non-breaking space keeps "5.76 GB" on one line; Recharts wraps ticks at spaces.
                        tickFormatter={(value) => formatBytes(value).replace(" ", "\u00A0")}
                        width={68}
                        domain={[0, (dataMax: number) => Math.max(1024, Math.ceil((dataMax || 0) * 1.2))]}
                        allowDecimals={false}
                      />
                      <RTooltip content={<TrafficTooltipContent />} cursor={{ stroke: "var(--color-muted-foreground)", strokeDasharray: "3 3" }} />
                      <Area isAnimationActive={motionEnabled} animationDuration={600} type="monotone" dataKey="bytesIn" name={translateText("入向")} stroke="var(--traffic-in)" strokeWidth={2} fill="url(#trafficInGradient)" dot={false} />
                      <Area isAnimationActive={motionEnabled} animationDuration={600} type="monotone" dataKey="bytesOut" name={translateText("出向")} stroke="var(--traffic-out)" strokeWidth={2} strokeDasharray="6 4" fill="url(#trafficOutGradient)" dot={false} />
                    </AreaChart>
                  </ResponsiveContainer>
                )}</DashboardCharts>
              </Suspense>
            )}
          </div>
        </CardContent>
      </Card>

      <DashboardTrafficOverview tunnelData={tunnelRuleTrafficData} portData={portRuleTrafficData} groupData={forwardGroupRuleTrafficData} loading={breakdownLoading} />
      <DashboardStatusOverview
        isAdmin={isAdmin}
        loading={isLoading}
        onlineHosts={stats?.onlineHosts ?? 0}
        totalHosts={stats?.totalHosts ?? 0}
        activeRules={stats?.activeRules ?? 0}
        totalRules={stats?.totalRules ?? 0}
      />
    </div>
  );
}

export default function Home() {
  const { user } = useAuth();

  useEffect(() => {
    if (!user || typeof window === "undefined") return;
    const welcomeName = window.sessionStorage.getItem(LOGIN_WELCOME_TOAST_KEY);
    if (!welcomeName) return;
    window.sessionStorage.removeItem(LOGIN_WELCOME_TOAST_KEY);
    toast.success(translateText("欢迎回来！{0} 用户", [welcomeName]), { position: "top-right" });
  }, [user?.id]);

  return (
    <DashboardLayout>
      <StatValuePersistenceContext.Provider value={false}><DashboardContent /></StatValuePersistenceContext.Provider>
    </DashboardLayout>
  );
}
