import { t as translateText } from "@/i18n";
import { useMotionEnabled } from "@/components/MotionPolicy";
import { useEffect, useMemo, useState } from "react";
import { Line, LineChart, CartesianGrid, ResponsiveContainer, Tooltip as RTooltip, XAxis, YAxis } from "recharts";
import { Loader2, X } from "lucide-react";
import { LatencyStabilityStats } from "@/components/LatencyStabilityStats";
import { LatencyHistoryTodayButton, useLatencyHistoryDays } from "@/components/LatencyHistoryDays";
import { HostAvailabilityHistory } from "./HostAvailabilityHistory";
import { LatencyPeakCutToggle } from "@/components/LatencyPeakCutToggle";
import {
  DEFAULT_LATENCY_TIME_RANGE_HOURS,
  latencyTimeRangeLabel,
  LatencyTimeRangeSelect,
  type LatencyTimeRangeHours,
} from "@/components/LatencyTimeRangeSelect";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter } from "@/components/ui/dialog";
import { LatencyChartDialogHeader } from "@/components/LatencyChartDialogHeader";
import { trpc } from "@/lib/trpc";
import { applyLatencyPeakCut, getLatencyStabilityStats, getLatencyYAxisTicks, normalizeLatencyProbeCounts } from "@/lib/latencyChart";
import { pollingInterval } from "@/lib/polling";
import { cn } from "@/lib/utils";

const colors = ["var(--color-primary)", "#16a34a", "#d97706", "#dc2626", "#0d9488", "#be123c", "#f97316", "#64748b"];
const hostServiceLatencyAnimatedKeys = new Set<number>();
const HOST_SERVICE_CHART_POINT_BUDGET = 3200;
const HOST_SERVICE_CHART_MIN_POINTS = 260;
const HOST_SERVICE_CHART_MAX_POINTS = 720;

function formatTime(value: string | number | Date) {
  const d = new Date(value);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function formatFullTime(value: string | number | Date) {
  const d = new Date(value);
  return `${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")} ${formatTime(d)}`;
}

function serviceAppliesToHost(service: any, hostId: number) {
  if (!hostId || service?.isEnabled === false) return false;
  if (service.hostScope === "specific") return (service.hostIds || []).map(Number).includes(hostId);
  if (service.hostScope === "exclude") return !(service.excludeHostIds || []).map(Number).includes(hostId);
  return true;
}

function hostServiceChartPointLimit(visibleCount: number) {
  const safeCount = Math.max(1, visibleCount || 1);
  return Math.max(
    HOST_SERVICE_CHART_MIN_POINTS,
    Math.min(HOST_SERVICE_CHART_MAX_POINTS, Math.floor(HOST_SERVICE_CHART_POINT_BUDGET / safeCount)),
  );
}

function compactHostServiceChart(points: any[], serviceIds: number[]) {
  if (points.length === 0 || serviceIds.length === 0) return points;
  const maxPoints = hostServiceChartPointLimit(serviceIds.length);
  if (points.length <= maxPoints) return points;
  const bucketSize = Math.ceil(points.length / maxPoints);
  const compacted: any[] = [];

  for (let start = 0; start < points.length; start += bucketSize) {
    const bucket = points.slice(start, start + bucketSize);
    const representative = bucket[Math.floor(bucket.length / 2)] || bucket[0];
    const point: any = {
      at: representative.at,
      label: representative.label,
      fullLabel: representative.fullLabel,
    };

    for (const id of serviceIds) {
      const key = `service_${id}`;
      let maxLatency: number | null = null;
      let sawTimeout = false;
      let probeCount = 0;
      let probeSuccesses = 0;
      for (const item of bucket) {
        const raw = item[`${key}Raw`];
        if (!raw) continue;
        const counts = normalizeLatencyProbeCounts(raw);
        const count = counts.probeCount;
        const successes = counts.probeSuccesses;
        probeCount += count;
        probeSuccesses += successes;
        if (successes < count) sawTimeout = true;
        const latency = Number(raw.latencyMs);
        if (successes > 0 && Number.isFinite(latency) && latency > 0) {
          maxLatency = Math.max(maxLatency || 0, latency);
        }
      }
      const isTimeout = probeSuccesses === 0 && sawTimeout;
      point[key] = isTimeout ? 0 : maxLatency;
      point[`${key}Timeout`] = isTimeout;
      point[`${key}Raw`] = { latencyMs: maxLatency, isTimeout, probeCount, probeSuccesses };
    }

    compacted.push(point);
  }

  return compacted;
}

function ChartTooltip({ active, payload, label, services, allServices }: any) {
  if (!active || !payload?.length) return null;
  const point = payload[0]?.payload || {};
  return (
    <div className="pointer-events-none rounded-md border border-border bg-card px-3 py-2 shadow-md">
      <p className="mb-1 text-xs text-muted-foreground">{point.fullLabel || label}</p>
      <div className="space-y-1">
        {services.map((service: any, index: number) => {
          const key = `service_${service.id}`;
          const raw = point[`${key}Raw`];
          const colorIndex = (allServices || services).findIndex((item: any) => Number(item.id) === Number(service.id));
          return (
            <div key={key} className="flex min-w-[180px] items-center justify-between gap-4 text-xs">
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="h-2 w-2 rounded-full" style={{ background: colors[Math.max(colorIndex, index, 0) % colors.length] }} />
                <span className="truncate">{service.name}</span>
              </span>
              <span className="text-right">
                <span className={raw?.isTimeout ? "font-medium text-destructive" : "font-semibold tabular-nums"}>
                  {raw?.isTimeout ? (service.method === "url" ? translateText("请求失败") : translateText("超时")) : typeof raw?.latencyMs === "number" ? `${raw.latencyMs}ms` : "--"}
                </span>
                {Number(raw?.probeCount) > 1 && Number(raw?.probeSuccesses) < Number(raw?.probeCount) ? (
                  <span className="block text-[11px] font-normal text-muted-foreground">
                    {service.method === "ping" ? translateText("Ping 丢包") : translateText("连接失败")} {Number(raw.probeCount) - Number(raw.probeSuccesses)}/{Number(raw.probeCount)}
                  </span>
                ) : null}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export default function HostProbeServiceLatencyDialog({
  open,
  onOpenChange,
  host,
  services,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  host: any | null;
  services: any[];
}) {
  const hostId = Number(host?.id || 0);
  const [selectedServiceIds, setSelectedServiceIds] = useState<Set<number>>(new Set());
  const [peakCutEnabled, setPeakCutEnabled] = useState(false);
  const [chosenHours, setTimeRangeHours] = useState<LatencyTimeRangeHours>(DEFAULT_LATENCY_TIME_RANGE_HOURS);
  const settings = trpc.hosts.probeHistorySettings.useQuery(undefined, { enabled: open, staleTime: 15_000 });
  const retentionDays = settings.data?.retentionDays ?? 30;
  const timeRangeHours = chosenHours > retentionDays * 24 ? DEFAULT_LATENCY_TIME_RANGE_HOURS : chosenHours;
  const history = useLatencyHistoryDays(timeRangeHours, open, pollingInterval("slow", open), retentionDays);
  const hostServices = useMemo(
    () => (services || []).filter((service) => serviceAppliesToHost(service, hostId)),
    [services, hostId],
  );
  const serviceIds = useMemo(() => hostServices.map((service) => Number(service.id)).filter(Boolean), [hostServices]);
  const visibleServices = useMemo(() => {
    if (selectedServiceIds.size === 0) return hostServices;
    return hostServices.filter((service) => selectedServiceIds.has(Number(service.id)));
  }, [hostServices, selectedServiceIds]);
  const visibleServiceIds = useMemo(() => visibleServices.map((service) => Number(service.id)).filter(Boolean), [visibleServices]);
  const chartAnimationKey = useMemo(() => `${hostId || "host"}`, [hostId]);
  const { data = [], isLoading } = trpc.hosts.probeServiceSeries.useQuery(
    { serviceIds, hostId, ...history.input },
    { enabled: open && hostId > 0 && serviceIds.length > 0, refetchInterval: history.refetchInterval, refetchOnWindowFocus: false },
  );
  const availability = trpc.hosts.availabilityHistory.useQuery({ hostId, ...history.summaryInput },
    { enabled: open && hostId > 0, staleTime: 15_000, refetchInterval: open && !history.page ? 30_000 : false, refetchOnWindowFocus: false });
  const availabilityDetail = trpc.hosts.availabilityHistory.useQuery({ hostId, ...history.input },
    { enabled: open && hostId > 0 && !!history.selectedDay, staleTime: 15_000, refetchInterval: history.refetchInterval, refetchOnWindowFocus: false });
  const rangedData = useMemo(
    () => history.filter(data as any[]),
    [data, timeRangeHours, history.selectedDay],
  );

  const stats = useMemo(() => {
    const visibleIds = new Set(visibleServiceIds);
    const samples = (rangedData as any[])
      .filter((row) => visibleIds.has(Number(row.serviceId)))
      .map((row) => {
        const isTimeout = !!row.isTimeout;
        return {
          latency: Number(row.latencyMs),
          isTimeout,
          probeCount: row.probeCount,
          probeSuccesses: row.probeSuccesses,
          minLatencyMs: row.minLatencyMs,
          maxLatencyMs: row.maxLatencyMs,
        };
      })
      .filter((sample) => sample.isTimeout || (Number.isFinite(sample.latency) && sample.latency > 0));
    return getLatencyStabilityStats(samples);
  }, [rangedData, visibleServiceIds]);

  useEffect(() => {
    if (!open) {
      setSelectedServiceIds(new Set());
      return;
    }
    setSelectedServiceIds((current) => {
      if (current.size === 0) return current;
      const availableIds = new Set(serviceIds);
      const next = new Set(Array.from(current).filter((id) => availableIds.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [open, serviceIds]);

  const toggleService = (serviceId: number) => {
    setSelectedServiceIds((current) => {
      const next = new Set(current);
      if (next.has(serviceId)) next.delete(serviceId);
      else next.add(serviceId);
      return next;
    });
  };

  const rawChart = useMemo(() => {
    const aggregates = new Map<string, { bucket: number; serviceId: number; sum: number; count: number; timeout: number; probeCount: number; probeSuccesses: number }>();
    for (const row of rangedData as any[]) {
      const at = new Date(row.recordedAt).getTime();
      if (!Number.isFinite(at)) continue;
      const serviceId = Number(row.serviceId);
      if (!serviceId) continue;
      const bucket = Math.floor(at / 60000) * 60000;
      const key = `${bucket}:${serviceId}`;
      const aggregate = aggregates.get(key) || { bucket, serviceId, sum: 0, count: 0, timeout: 0, probeCount: 0, probeSuccesses: 0 };
      const counts = normalizeLatencyProbeCounts(row);
      const probeCount = counts.probeCount;
      const probeSuccesses = counts.probeSuccesses;
      aggregate.probeCount += probeCount;
      aggregate.probeSuccesses += probeSuccesses;
      aggregate.timeout += probeCount - probeSuccesses;
      if (probeSuccesses > 0 && row.latencyMs != null && Number.isFinite(Number(row.latencyMs))) {
        aggregate.sum += Number(row.latencyMs) * probeSuccesses;
        aggregate.count += probeSuccesses;
      }
      aggregates.set(key, aggregate);
    }
    const byBucket = new Map<number, any>();
    for (const aggregate of aggregates.values()) {
      const point = byBucket.get(aggregate.bucket) || { at: aggregate.bucket, label: formatTime(new Date(aggregate.bucket)), fullLabel: formatFullTime(new Date(aggregate.bucket)) };
      const key = `service_${aggregate.serviceId}`;
      const isTimeout = aggregate.probeSuccesses === 0 && aggregate.timeout > 0;
      const latencyMs = aggregate.count > 0 ? Math.round(aggregate.sum / aggregate.count) : null;
      point[key] = isTimeout ? 0 : latencyMs;
      point[`${key}Timeout`] = isTimeout;
      point[`${key}Raw`] = {
        latencyMs,
        isTimeout,
        probeCount: aggregate.probeCount,
        probeSuccesses: aggregate.probeSuccesses,
      };
      byBucket.set(aggregate.bucket, point);
    }
    return Array.from(byBucket.values()).sort((a, b) => a.at - b.at);
  }, [rangedData]);

  const processedChart = useMemo(() => {
    if (!peakCutEnabled || visibleServiceIds.length === 0) return rawChart;
    const smoothed = applyLatencyPeakCut(
      rawChart,
      visibleServiceIds.map((id) => ({
        dataKey: `service_${id}`,
        timeoutKey: `service_${id}Timeout`,
      })),
    );
    return smoothed.map((point) => {
      let next = point;
      for (const id of visibleServiceIds) {
        const key = `service_${id}`;
        const rawKey = `${key}Raw`;
        const raw = (next as any)[rawKey];
        const latency = Number((next as any)[key]);
        if (raw && !raw.isTimeout && Number.isFinite(latency) && latency > 0 && raw.latencyMs !== latency) {
          next = {
            ...next,
            [rawKey]: { ...raw, latencyMs: Math.round(latency) },
          };
        }
      }
      return next;
    });
  }, [peakCutEnabled, rawChart, visibleServiceIds]);
  const chart = useMemo(
    () => compactHostServiceChart(processedChart, visibleServiceIds),
    [processedChart, visibleServiceIds],
  );
  const chartTimeDomain = useMemo<[number, number]>(() => {
    if (history.domain) return history.domain;
    const end = Date.now();
    const rangeMs = Math.max(0.5, Number(timeRangeHours) || DEFAULT_LATENCY_TIME_RANGE_HOURS) * 60 * 60 * 1000;
    return [end - rangeMs, end];
  }, [data, timeRangeHours, history.selectedDay, history.domain?.[0], history.domain?.[1]]);
  const yMax = useMemo(() => {
    const maxLatency = Math.max(0, ...chart.flatMap((point) => (
      visibleServiceIds.map((id) => {
        const raw = point[`service_${id}Raw`];
        const latency = raw?.isTimeout ? 0 : Number(raw?.latencyMs || 0);
        return Number.isFinite(latency) ? latency : 0;
      })
    )));
    return maxLatency > 0 ? Math.ceil(maxLatency * 1.2) : 120;
  }, [chart, visibleServiceIds]);
  const yTicks = useMemo(() => getLatencyYAxisTicks(yMax), [yMax]);
  const motionEnabled = useMotionEnabled();
  const shouldAnimateChart = motionEnabled && open && hostId > 0 && chart.length > 0 && !hostServiceLatencyAnimatedKeys.has(hostId);

  useEffect(() => {
    if (shouldAnimateChart) {
      hostServiceLatencyAnimatedKeys.add(hostId);
    }
  }, [hostId, shouldAnimateChart]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[96svh] w-[calc(100vw-0.75rem)] max-w-[95vw] flex-col gap-3 overflow-hidden p-3 sm:max-w-5xl sm:p-6">
        <LatencyChartDialogHeader
          title={translateText("服务延迟图表")}
          description={history.selectedDay ? translateText("{0} 延迟与探测统计。", [history.label]) : host?.name ? translateText("{0} 最近 {1} 服务探测延迟", [host.name, latencyTimeRangeLabel(timeRangeHours)]) : translateText("最近 {0} 服务探测延迟", [latencyTimeRangeLabel(timeRangeHours)])}
        >
          <LatencyTimeRangeSelect value={timeRangeHours} maxHours={retentionDays * 24} daySelected={!!history.selectedDay} onChange={(hours) => { setTimeRangeHours(hours); history.setSelectedDay(null); }} />
          <LatencyHistoryTodayButton onClick={history.today} />
          <LatencyPeakCutToggle id={`host-service-peak-cut-${hostId || "current"}`} checked={peakCutEnabled} onCheckedChange={setPeakCutEnabled} className="shrink-0" />
        </LatencyChartDialogHeader>
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain pr-1">
        {hostServices.length > 0 && (
          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2">
            <div className="flex min-w-0 flex-1 flex-wrap gap-2">
              {hostServices.map((service, index) => {
                const serviceId = Number(service.id);
                const active = selectedServiceIds.size === 0 || selectedServiceIds.has(serviceId);
                return (
                  <button
                    key={service.id}
                    type="button"
                    onClick={() => toggleService(serviceId)}
                    className={cn(
                      "inline-flex max-w-full items-center gap-1.5 rounded border px-2 py-1 text-xs transition-colors",
                      active
                        ? "border-border/60 bg-background text-foreground shadow-sm"
                        : "border-border/40 bg-muted/30 text-muted-foreground opacity-55 hover:opacity-85",
                    )}
                    aria-pressed={active}
                    title={service.name}
                  >
                    <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: colors[index % colors.length] }} />
                    <span className="truncate">{service.name}</span>
                  </button>
                );
              })}
            </div>
            <Button
              variant="ghost"
              size="sm"
              className="h-8 shrink-0 gap-1.5 px-2.5"
              onClick={() => setSelectedServiceIds(new Set())}
              disabled={selectedServiceIds.size === 0}
            >
              <X className="h-3.5 w-3.5" />{translateText("清除")}</Button>
          </div>
        )}
        <div className="h-[44svh] min-h-[220px] w-full sm:h-80">
          {isLoading ? (
            <div className="flex h-full items-center justify-center text-sm text-muted-foreground"><Loader2 className="mr-2 h-4 w-4 animate-spin" />{translateText("正在加载图表")}</div>
          ) : chart.length === 0 ? (
            <div className="flex h-full items-center justify-center text-sm text-muted-foreground">{translateText("暂无服务延迟数据")}</div>
          ) : (
            <ResponsiveContainer key={chartAnimationKey} width="100%" height="100%">
              <LineChart data={chart} margin={{ top: 8, right: 10, left: -8, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border)" />
                <XAxis
                  dataKey="at"
                  type="number"
                  scale="time"
                  domain={chartTimeDomain}
                  tick={{ fontSize: 10 }}
                  tickFormatter={(value) => formatTime(Number(value))}
                  minTickGap={46}
                />
                <YAxis tick={{ fontSize: 10 }} tickFormatter={(v) => `${v}ms`} width={52} domain={[0, yMax]} ticks={yTicks} allowDecimals={false} />
                <RTooltip content={<ChartTooltip services={visibleServices} allServices={hostServices} />} cursor={{ stroke: "var(--color-muted-foreground)", strokeDasharray: "3 3" }} />
                {visibleServices.map((service) => {
                  const colorIndex = hostServices.findIndex((item) => Number(item.id) === Number(service.id));
                  return (
                    <Line
                      key={service.id}
                      type="monotone"
                      dataKey={`service_${service.id}`}
                      name={service.name}
                      stroke={colors[Math.max(colorIndex, 0) % colors.length]}
                      strokeWidth={1.05}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      dot={false}
                      connectNulls={false}
                      activeDot={{ r: 3 }}
                      isAnimationActive={shouldAnimateChart}
                      animationDuration={shouldAnimateChart ? 500 : 0}
                    />
                  );
                })}
              </LineChart>
            </ResponsiveContainer>
          )}
        </div>
        <LatencyStabilityStats stats={stats} sampleLabel={translateText("探测次数")}
          failureLabel={visibleServices.length > 0 && visibleServices.every((service) => service.method === "ping")
            ? translateText("Ping 丢包率") : visibleServices.length > 0 && visibleServices.every((service) => service.method === "url")
              ? translateText("URL 请求失败率") : visibleServices.length > 0 && visibleServices.every((service) => service.method === "tcping")
                ? translateText("TCP 连接失败率") : translateText("探测失败率")} />
        <HostAvailabilityHistory pager={history} days={history.days} selectedDay={history.selectedDay} onSelect={history.setSelectedDay}
          summaries={availability.data?.days} loading={availability.isLoading} error={availability.isError}
          detail={availabilityDetail.data} detailLoading={availabilityDetail.isLoading} detailError={availabilityDetail.isError} />
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>{translateText("关闭")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
