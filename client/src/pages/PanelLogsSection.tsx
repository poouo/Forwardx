import { getFormatLocale } from "@/i18n";
import { t as translateText } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import DataSectionLoading from "@/components/DataSectionLoading";
import { pollingInterval } from "@/lib/polling";
import { trpc } from "@/lib/trpc";
import { downloadTextFile } from "@/lib/fileDownload";
import { Download, FileText, Loader2 } from "lucide-react";
import { useRef, useState, useEffect } from "react";
import { toast } from "@/lib/localizedToast";


const LOG_PAGE_SIZE = 200;
type PanelLogLevel = "all" | "info" | "warn" | "error" | "log";
type PanelLogSummary = Record<PanelLogLevel, number>;
const EMPTY_PANEL_LOG_SUMMARY: PanelLogSummary = { all: 0, info: 0, warn: 0, error: 0, log: 0 };

function normalizePanelLogSummary(summary?: Partial<PanelLogSummary> | null): PanelLogSummary {
  return {
    all: Number(summary?.all) || 0,
    info: Number(summary?.info) || 0,
    warn: Number(summary?.warn) || 0,
    error: Number(summary?.error) || 0,
    log: Number(summary?.log) || 0,
  };
}

export function PanelLogsSection() {
  const [panelLogLevel, setPanelLogLevel] = useState<PanelLogLevel>("all");
  const [exportLevel, setExportLevel] = useState<PanelLogLevel>("all");
  const [panelLogOffset, setPanelLogOffset] = useState(0);
  const panelLogSummaryRef = useRef<PanelLogSummary>(EMPTY_PANEL_LOG_SUMMARY);
  const [supportTaskId, setSupportTaskId] = useState("");
  const downloadedSupportTaskRef = useRef("");
  const { data: panelLogs, isLoading: panelLogsLoading, isFetching: panelLogsFetching, refetch: refetchPanelLogs } = trpc.system.panelLogs.useQuery({
    level: panelLogLevel,
    limit: LOG_PAGE_SIZE,
    offset: panelLogOffset,
  }, {
    placeholderData: (previousData) => previousData,
    refetchInterval: pollingInterval("log"),
  });
  const exportLogsMutation = trpc.system.exportPanelLogs.useMutation({
    onSuccess: (data) => {
      try {
        downloadTextFile(data.filename, data.content, data.mimeType || "text/plain;charset=utf-8");
        toast.success(translateText("已导出 {0} 条日志", [data.count]));
      } catch (error) {
        toast.error(error instanceof Error ? error.message : translateText("日志已生成，但浏览器保存文件失败"));
      }
    },
    onError: (err) => toast.error(err.message || translateText("导出日志失败")),
  });
  const clearLogsMutation = trpc.system.clearPanelLogs.useMutation({
    onSuccess: async () => {
      toast.success(translateText("日志已清空"));
      setPanelLogOffset(0);
      await refetchPanelLogs();
    },
    onError: (err) => toast.error(err.message || translateText("清空日志失败")),
  });
  const startSupportBundleMutation = trpc.system.startSupportBundle.useMutation({
    onSuccess: (data) => {
      downloadedSupportTaskRef.current = "";
      setSupportTaskId(data.taskId);
      toast.info(translateText("正在收集 {0} 台在线 Agent 的诊断信息", [data.requested]));
    },
    onError: (err) => toast.error(err.message || translateText("启动支持包任务失败")),
  });
  const supportBundleQuery = trpc.system.supportBundleStatus.useQuery(
    { taskId: supportTaskId || "00000000-0000-0000-0000-000000000000" },
    { enabled: !!supportTaskId, refetchInterval: supportTaskId ? 1000 : false },
  );
  useEffect(() => {
    const data = supportBundleQuery.data;
    if (!supportTaskId || !data?.complete || !data.download || downloadedSupportTaskRef.current === supportTaskId) return;
    downloadedSupportTaskRef.current = supportTaskId;
    try {
      downloadTextFile(data.download.filename, data.download.content, data.download.mimeType);
      const failed = data.hosts.filter((host) => host.status !== "complete").length;
      toast.success(failed > 0 ? translateText("支持包已生成，{0} 台 Agent 未返回完整诊断", [failed]) : translateText("支持包已生成"));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : translateText("支持包已生成，但浏览器保存文件失败"));
    }
    setSupportTaskId("");
  }, [supportBundleQuery.data, supportTaskId]);
  const logLevelClass = (level: string) => {
    if (level === "error") return "text-destructive";
    if (level === "warn") return "text-amber-600 dark:text-amber-400";
    if (level === "info") return "text-primary";
    return "text-muted-foreground";
  };
  const panelLogEntries = panelLogs?.logs || [];
  const resetPanelLogs = (level: PanelLogLevel) => {
    setPanelLogLevel(level);
    setPanelLogOffset(0);
  };
  const refreshPanelLogs = () => {
    if (panelLogOffset === 0) {
      refetchPanelLogs();
      return;
    }
    setPanelLogOffset(0);
  };
  const panelLogStart = panelLogEntries.length > 0 ? (panelLogs?.offset || 0) + 1 : 0;
  const panelLogEnd = (panelLogs?.offset || 0) + panelLogEntries.length;
  if (panelLogs?.summary) {
    panelLogSummaryRef.current = normalizePanelLogSummary(panelLogs.summary as Partial<PanelLogSummary>);
  }
  const summary = panelLogSummaryRef.current;
  const levelTabs = [
    { value: "all", label: translateText("全部"), count: summary.all || 0 },
    { value: "info", label: "Info", count: summary.info || 0 },
    { value: "warn", label: "Warn", count: summary.warn || 0 },
    { value: "error", label: "Error", count: summary.error || 0 },
    { value: "log", label: "Log", count: summary.log || 0 },
  ] as const;
  const logViewportClass = "h-80 overflow-y-auto overflow-x-hidden rounded-lg border border-border/40 bg-muted/20 p-3 font-mono text-xs leading-relaxed";
  const logEmptyClass = "flex h-full items-center justify-center text-muted-foreground";
  return (
    <div className="flex flex-col gap-4">
      <Card className="border-border/40 bg-card/60 backdrop-blur-md">
        <CardHeader>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <CardTitle className="flex items-center gap-2 text-base">
                <FileText className="h-4 w-4 text-primary" />{translateText("面板日志")}</CardTitle>
              <CardDescription>{translateText("最近三天运行日志。")}</CardDescription>
            </div>
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <div className="flex items-center gap-2">
                <Select value={exportLevel} onValueChange={(value) => setExportLevel(value as typeof exportLevel)}>
                  <SelectTrigger className="h-9 w-28">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {levelTabs.map((tab) => (
                      <SelectItem key={tab.value} value={tab.value}>{tab.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => exportLogsMutation.mutate({ level: exportLevel })}
                  disabled={exportLogsMutation.isPending}
                >
                  <Download className="mr-1.5 h-3.5 w-3.5" />{translateText("导出日志")}</Button>
              </div>
              <Button variant="outline" size="sm" onClick={refreshPanelLogs} disabled={panelLogsFetching}>{translateText("刷新")}</Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => startSupportBundleMutation.mutate()}
                disabled={startSupportBundleMutation.isPending || !!supportTaskId}
                title={translateText("收集面板日志、配置审计和在线 Agent 的脱敏诊断")}
              >
                {supportTaskId ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <Download className="mr-1.5 h-3.5 w-3.5" />}
                {supportTaskId ? translateText("收集中 {0}/{1}", [supportBundleQuery.data?.total ? supportBundleQuery.data.total - supportBundleQuery.data.pending : 0, supportBundleQuery.data?.total || 0]) : translateText("生成支持包")}
              </Button>
              <Button variant="destructive" size="sm" onClick={() => clearLogsMutation.mutate()} disabled={clearLogsMutation.isPending}>{translateText("清空日志")}</Button>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          <Tabs value={panelLogLevel} onValueChange={(v) => resetPanelLogs(v as typeof panelLogLevel)} className="space-y-3">
            <TabsList className="grid h-auto w-full grid-cols-2 bg-muted/50 sm:grid-cols-5">
              {levelTabs.map((tab) => (
                <TabsTrigger key={tab.value} value={tab.value} className="min-w-0 gap-1.5 text-xs">
                  {tab.label}
                  <span className="rounded bg-background/70 px-1.5 py-0.5 text-[11px] text-muted-foreground">{tab.count}</span>
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          {panelLogsLoading ? (
            <DataSectionLoading label={translateText("正在加载面板日志")} minHeight="h-80" />
          ) : (
          <div className={logViewportClass}>
            {panelLogEntries.length === 0 ? (
              <div className={logEmptyClass}>{translateText("暂无日志")}</div>
            ) : (
              <div className="space-y-1">
                {panelLogEntries.map((entry: any) => (
                  <div key={entry.id} className="grid gap-2 sm:grid-cols-[150px_56px_1fr]">
                    <span className="text-muted-foreground">{new Date(entry.createdAt).toLocaleString(getFormatLocale())}</span>
                    <span className={logLevelClass(entry.level)}>{String(entry.level).toUpperCase()}</span>
                    <span className="whitespace-pre-wrap break-words text-foreground/90">{entry.message}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
          )}
          <div className="mt-3 flex flex-col gap-2 text-xs text-muted-foreground sm:flex-row sm:items-center sm:justify-between">
            <span>{translateText("当前显示 ")}{panelLogStart}-{panelLogEnd} / {panelLogs?.total || 0}{translateText(" 条")}{panelLogsFetching && !panelLogsLoading ? translateText("，正在刷新") : ""}
            </span>
            <div className="flex gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setPanelLogOffset(Math.max(0, panelLogOffset - LOG_PAGE_SIZE))}
                disabled={panelLogsFetching || panelLogOffset <= 0}
              >{translateText("较新")}</Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setPanelLogOffset(panelLogs?.nextOffset || 0)}
                disabled={panelLogsFetching || !panelLogs?.hasMore}
              >{translateText("更早")}</Button>
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
