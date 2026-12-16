import { t as translateText } from "@/i18n";
import { useMotionEnabled } from "@/components/MotionPolicy";
import { manualProbeDeadline } from "@/lib/manualProbe";
import { LatencyPeakCutToggle } from "@/components/LatencyPeakCutToggle";
import { LatencyChartDialogHeader } from "@/components/LatencyChartDialogHeader";
import { LatencyStabilityStats } from "@/components/LatencyStabilityStats";
import { LatencyHistoryDayStrip, LatencyHistoryTodayButton, useLatencyHistoryDays } from "@/components/LatencyHistoryDays";
import { DEFAULT_LATENCY_TIME_RANGE_HOURS, latencyTimeRangeLabel, LatencyTimeRangeSelect, type LatencyTimeRangeHours } from "@/components/LatencyTimeRangeSelect";
import { getLinkTestDetailEndpointIds, LinkTestProbeView, hasPendingLinkTestDetails, parseLinkTestMessage, type LinkTestPlannedSegment } from "@/components/LinkTestLatencySummary";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { applyLatencyPeakCut, clipLatencyForChart, getLatencyStabilityStats, getLatencyYAxisMax, getLatencyYAxisTicks, isLatencySeriesCacheFresh, normalizeLatencyProbeCounts } from "@/lib/latencyChart";
import { addHostNodeMeta, addTunnelHostNodeMeta, hostAddressCandidates, hostDisplayName } from "@/lib/linkTestNodeMeta";
import { pollingInterval } from "@/lib/polling";
import { adaptivePollingInterval } from "@/lib/queryPolicy";
import { hasQuerySnapshotAfter } from "@/lib/manualTestCache";
import { getTunnelHopIds, normalizeTunnelLatencySeriesKey, tunnelHopHostName, tunnelLatencySeriesDisplayName } from "@/lib/tunnelDisplay";
import { trpc } from "@/lib/trpc";
import { Activity, Loader2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { toast } from "@/lib/localizedToast";
import { isTunnelRelayFailover } from "@shared/tunnelRelay";
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip as RTooltip, XAxis, YAxis } from "recharts";

type TunnelLatencyPoint = {
  label: string;
  fullLabel: string;
  [key: string]: string | number | boolean | null | undefined;
};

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

const tunnelLatencyColors = [
  "var(--color-chart-2)",
  "var(--color-chart-1)",
  "var(--color-chart-3)",
  "var(--color-chart-4)",
  "var(--color-chart-5)",
  "var(--color-primary)",
  "#f97316",
];

const tunnelLatencyAnimatedKeys = new Set<number>();


function formatTunnelLatencyTime(value: string | Date) {
  const d = new Date(value);
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  const hour = String(d.getHours()).padStart(2, "0");
  const minute = String(d.getMinutes()).padStart(2, "0");
  return `${month}/${day} ${hour}:${minute}`;
}

export function TunnelLatencyDialog({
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
export function TunnelSelfTestDialog({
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

export function enabledHostGroupMembers(group: any) {
  return (group?.members || [])
    .filter((member: any) => member?.memberType === "host" && Number(member?.hostId || 0) > 0 && member?.isEnabled !== false)
    .sort((a: any, b: any) => Number(a?.priority || 0) - Number(b?.priority || 0));
}
