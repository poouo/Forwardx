import { useMemo, useState } from "react";
import "@/styles/topology.css";
import { Activity, Pencil } from "lucide-react";
import { formatBytes } from "@/components/hosts/hostDisplay";
import { useMotionEnabled } from "@/components/MotionPolicy";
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

import { RuleTopologyOverview, type TopologyRule, type TopologyResources } from "./RuleTopologyOverview";

function probeValue(ms?: number | null, timeout?: boolean) {
  if (timeout) return t("超时");
  return ms == null ? "—" : formatLatencyMs(ms);
}

export function RuleTopologyView({ rules, total, selectedId, onSelect, resources, refreshing, onRefresh, onEditRule }: {
  rules: TopologyRule[];
  total: number;
  selectedId: number | null;
  onSelect: (id: number | null) => void;
  resources: TopologyResources;
  refreshing: boolean;
  onRefresh: () => void;
  onEditRule?: (rule: TopologyRule) => void;
}) {
  const motion = useMotionEnabled();
  const selected = rules.find(rule => rule.id === selectedId);
  const utils = trpc.useUtils();
  return (
    <section className="min-w-0 space-y-3" aria-label={t("规则拓扑")}>
      <RuleTopologyOverview rules={rules} total={total} resources={resources} motion={motion} onSelect={onSelect}
        selectedId={selected?.id ?? null} refreshing={refreshing} onRefresh={() => {
          onRefresh();
          if (selected) {
            void utils.rules.topology.invalidate({ ruleId: selected.id });
            void utils.rules.tcpingSeries.invalidate({ ruleId: selected.id, hours: 24 });
          }
        }} />
      {selected && <RulePathWorkspace key={selected.id} selected={selected} onEditRule={onEditRule} />}
    </section>
  );
}

function RulePathWorkspace({ selected, onEditRule }: {
  selected: TopologyRule;
  onEditRule?: (rule: TopologyRule) => void;
}) {
  const vertical = useIsMobile();
  const motionEnabled = useMotionEnabled();
  const [nodeId, setNodeId] = useState<string | null>(null);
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
      {query.isLoading ? (
        <p role="status" className="py-12 text-center text-sm text-muted-foreground">{t("正在加载拓扑…")}</p>
      ) : query.isError || !payload ? (
        <p role="alert" className="py-12 text-center text-sm text-muted-foreground">
          {t(query.isError ? "无法加载规则拓扑" : "无权查看此规则或规则不存在")}
        </p>
      ) : (
        <>
          <TopologyGraph
            graph={graph}
            vertical={vertical}
            selectedNodeId={nodeId}
            onSelectNode={(node) => setNodeId(!node || nodeId === node.id ? null : node.id)}
            animate={enabled && motionEnabled}
            overview={(
              <div className="topo-overview">
                <div className="topo-route">
                  <strong>{selected.name}</strong>
                  <span>{t(route?.label ?? "")}</span>
                  <span className="topo-route-state" data-status={enabled ? "ok" : "disabled"}>
                    <i aria-hidden="true" />
                    {t(enabled ? "运行中" : ruleDisabledReason(payload.rule) ?? "未运行")}
                  </span>
                  {onEditRule && <button type="button" className="topo-edit-rule" onClick={() => onEditRule(selected)}>
                    <Pencil size={13} aria-hidden="true" />{t("编辑规则")}
                  </button>}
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
