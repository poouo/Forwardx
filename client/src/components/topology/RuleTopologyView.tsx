import { useMemo, useState } from "react";
import { Activity, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { formatBytes } from "@/components/hosts/hostDisplay";
import { useIsMobile } from "@/hooks/useMobile";
import { t } from "@/i18n";
import { trpc } from "@/lib/trpc";
import {
  formatLatencyMs,
  layoutTopologyGraph,
  resolveRulePath,
  ruleDisabledReason,
  ruleIsRunning,
  ruleSegmentsToGraph,
} from "@shared/topology";
import { LatencySparkline } from "./LatencySparkline";
import { TopologyGraph } from "./TopologyGraph";

type RuleOption = { id: number; name: string; sourcePort: number };

function probeValue(ms?: number | null, timeout?: boolean) {
  if (timeout) return t("超时");
  return ms == null ? "—" : formatLatencyMs(ms);
}

export function RuleTopologyView({ rules, selectedId, onSelect }: {
  rules: RuleOption[];
  selectedId: number | null;
  onSelect: (id: number) => void;
}) {
  const selected = rules.find((rule) => rule.id === selectedId) ?? rules[0];
  if (!selected) return <p className="py-12 text-center text-sm text-muted-foreground">{t("没有匹配的规则")}</p>;

  return (
    <section className="min-w-0 space-y-3" aria-label={t("规则拓扑")}>
      <RulePathWorkspace selected={selected} rules={rules} onSelect={onSelect} />
    </section>
  );
}

function RulePathWorkspace({ selected, rules, onSelect }: {
  selected: RuleOption;
  rules: RuleOption[];
  onSelect: (id: number) => void;
}) {
  const vertical = useIsMobile();
  const [selection, setSelection] = useState<{ ruleId: number; nodeId: string } | null>(null);
  const nodeId = selection?.ruleId === selected.id ? selection.nodeId : null;
  const query = trpc.rules.topology.useQuery({ ruleId: selected.id }, { refetchOnWindowFocus: false });
  const payload = query.data;
  const series = trpc.rules.tcpingSeries.useQuery(
    { ruleId: selected.id, hours: 24 },
    { enabled: !!payload, refetchOnWindowFocus: false },
  );
  const tunnel = payload?.tunnel && !("hidden" in payload.tunnel) ? payload.tunnel : null;
  const segments = useMemo(() => {
    if (!payload) return [];
    const direct = !payload.rule.tunnelId && !payload.rule.forwardGroupId && !payload.rule.gostRelayHost && !payload.rule.failoverEnabled;
    return resolveRulePath({
      rule: payload.rule,
      entryHostName: payload.entryHostName,
      entryIsOnline: payload.entryIsOnline,
      tunnel,
      group: payload.group,
      targetLatencyMs: direct ? payload.summary?.latencyMs : null,
      targetIsTimeout: direct && payload.summary?.isTimeout,
    });
  }, [payload, tunnel]);
  const graph = useMemo(() => layoutTopologyGraph(ruleSegmentsToGraph(segments), {
    direction: vertical ? "vertical" : "horizontal",
  }), [segments, vertical]);
  const points = useMemo(() => (series.data ?? []).map((row) => ({
    at: new Date(row.recordedAt).getTime(),
    ms: row.isTimeout ? null : row.latencyMs,
  })), [series.data]);
  const route = segments[1];
  const summary = payload?.summary;
  const enabled = !!payload && ruleIsRunning(payload.rule);

  return (
    <>
      <div className="flex flex-wrap items-end justify-between gap-2">
        <label className="flex min-w-0 flex-1 flex-wrap items-center gap-2 text-sm sm:flex-none">
          <span className="shrink-0 font-medium">{t("选择规则")}</span>
          <select
            value={selected.id}
            onChange={(event) => onSelect(Number(event.target.value))}
            className="h-9 w-full min-w-0 rounded-md border border-input bg-background px-2.5 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:w-72"
          >
            {rules.map((rule) => <option key={rule.id} value={rule.id}>{rule.name} · :{rule.sourcePort}</option>)}
          </select>
        </label>
        <Button variant="outline" size="sm" className="gap-2" disabled={query.isFetching} onClick={() => {
          void query.refetch();
          if (payload) void series.refetch();
        }}>
          <RefreshCw size={14} aria-hidden="true" />
          {t("刷新")}
        </Button>
      </div>
      {query.isLoading ? (
        <p role="status" className="py-12 text-center text-sm text-muted-foreground">{t("正在加载拓扑…")}</p>
      ) : query.isError || !payload ? (
        <p role="alert" className="py-12 text-center text-sm text-muted-foreground">
          {t(query.isError ? "无法加载规则拓扑" : "无权查看此规则或规则不存在")}
        </p>
      ) : (
        <>
          <TopologyGraph
            key={selected.id}
            graph={graph}
            vertical={vertical}
            selectedNodeId={nodeId}
            onSelectNode={(node) => setSelection(!node || nodeId === node.id ? null : { ruleId: selected.id, nodeId: node.id })}
            animate={enabled}
            overview={(
              <div className="topo-overview">
                <div className="topo-route">
                  <strong>{selected.name}</strong>
                  <span>{t(route?.label ?? "")}</span>
                  <span className="topo-route-state" data-status={enabled ? "ok" : "disabled"}>
                    <i aria-hidden="true" />
                    {t(enabled ? "运行中" : ruleDisabledReason(payload.rule) ?? "未运行")}
                  </span>
                </div>
                <dl className="topo-overview-metrics">
                  <div><dt>{t("规则探测")}</dt><dd>{probeValue(summary?.latencyMs, summary?.isTimeout)}</dd></div>
                  {tunnel && <div><dt>{t("隧道探测")}</dt><dd>{probeValue(tunnel.latestLatencyMs, tunnel.latestLatencyIsTimeout)}</dd></div>}
                  <div><dt>{t("24 小时入向")}</dt><dd>{summary ? formatBytes(summary.bytesIn) : "—"}</dd></div>
                  <div><dt>{t("24 小时出向")}</dt><dd>{summary ? formatBytes(summary.bytesOut) : "—"}</dd></div>
                </dl>
              </div>
            )}
          />
          <section className="topo-history" aria-label={t("规则探测历史")}>
            <header>
              <h3><Activity size={15} aria-hidden="true" />{t("规则探测历史")} <span>24H</span></h3>
              {summary?.recordedAt && <time dateTime={new Date(summary.recordedAt).toISOString()}>
                {t("上次检测")} · {new Date(summary.recordedAt).toLocaleString()}
              </time>}
            </header>
            <LatencySparkline points={points} />
          </section>
        </>
      )}
    </>
  );
}
