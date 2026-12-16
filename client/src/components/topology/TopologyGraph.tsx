import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Activity, ArrowRight, Focus, Layers3, Minus, Network, Plus, Router, Server, UserRound } from "lucide-react";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import {
  TOPO_NODE_HEIGHT,
  TOPO_NODE_WIDTH,
  formatLatencyMs,
  type TopoPositionedNode,
  type TopoStatus,
} from "@shared/topology";

function statusLabel(status: TopoStatus): string {
  switch (status) {
    case "ok": return t("正常");
    case "error": return t("异常");
    case "disabled": return t("已停用");
    default: return t("待测");
  }
}

const nodeIcons = {
  source: UserRound,
  host: Server,
  tunnel: Network,
  group: Layers3,
  target: Router,
  relay: Router,
};

const shownStatuses = ["ok", "error", "unknown", "disabled"] as const;
const edgePageSize = 8;

function nodeTone(node: TopoPositionedNode) {
  if (node.kind === "source") return "source";
  if (node.kind === "target" || node.role === "出口" || node.role === "出口组") return "egress";
  if (node.role === "入口" || node.role === "入口组") return "ingress";
  return "transit";
}

export function TopologyGraph({
  graph,
  onSelectNode,
  selectedNodeId,
  className,
  vertical = false,
  animate = true,
  overview,
}: {
  graph: ReturnType<typeof import("@shared/topology").layoutTopologyGraph>;
  onSelectNode?: (node: TopoPositionedNode | null) => void;
  selectedNodeId?: string | null;
  className?: string;
  vertical?: boolean;
  animate?: boolean;
  overview?: ReactNode;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const arrowId = useId().replace(/[^a-zA-Z0-9_-]/g, "") + "-arrow";
  const [viewportWidth, setViewportWidth] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [detailLimit, setDetailLimit] = useState(edgePageSize);

  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const measure = () => setViewportWidth(element.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const nodeById = new Map(graph.nodes.map((node) => [node.id, node]));
  const selectedEdge = graph.edges.find((edge) => edge.id === selectedEdgeId);
  const selectedNode = selectedNodeId ? nodeById.get(selectedNodeId) : undefined;
  const toggleEdge = (edgeId: string) => {
    if (selectedNode) onSelectNode?.(null);
    setSelectedEdgeId(selectedEdge?.id === edgeId ? null : edgeId);
  };
  const layers = [...new Set(graph.nodes.map((node) => node.layer))].map((number) => {
    const nodes = graph.nodes.filter((node) => node.layer === number);
    const roles = [...new Set(nodes.map((node) => node.role).filter(Boolean))];
    return { number, x: nodes[0].x, label: roles.length === 1 ? roles[0] : null, tone: nodeTone(nodes[0]) };
  });
  const inset = vertical ? 20 : 38;
  const fit = viewportWidth > 0
    ? Math.min(1.12, Math.max(vertical ? 0.66 : 0.56, (viewportWidth - inset * 2) / Math.max(graph.width, 1)))
    : 1;
  const scale = fit * zoom;
  const minCanvasHeight = vertical ? 260 : 345;
  const canvasWidth = Math.max(viewportWidth, Math.ceil(graph.width * scale + inset * 2));
  const canvasHeight = Math.max(minCanvasHeight, Math.ceil(graph.height * scale + inset * 2));
  const adjustZoom = (factor: number) => setZoom((value) => Math.max(0.02, Math.min(2.1, value * factor)));
  const fitCanvas = () => {
    const element = viewport.current;
    if (!element) return;
    const maxHeight = Number.parseFloat(getComputedStyle(element).maxHeight) || element.clientHeight;
    const widthScale = (element.clientWidth - inset * 2) / Math.max(graph.width, 1);
    const heightScale = (maxHeight - inset * 2) / Math.max(graph.height, 1);
    setZoom(Math.max(0.02, Math.min(fit, widthScale, heightScale) / fit));
    element.scrollTo(0, 0);
  };

  return (
    <div className={cn("topo-workspace", className)}>
      <section className="topo-stage" aria-label={t("拓扑图")}>
        <header className="topo-stage-header">
          <div className="topo-stage-heading">
            <span className="topo-stage-icon"><Network size={15} aria-hidden="true" /></span>
            <span>{t("转发路径")}</span>
          </div>
          <div className="topo-statuses" role="group" aria-label={t("节点状态")}>
            {shownStatuses.map((status) => {
              const count = graph.nodes.filter((node) => node.status === status).length;
              if (!count && status === "disabled") return null;
              return <span className="topo-status-chip" data-status={status} key={status}>
                <i aria-hidden="true" />{statusLabel(status)} <strong>{count}</strong>
              </span>;
            })}
          </div>
        </header>
        {overview}
        <div className="topo-viewport" ref={viewport} data-vertical={vertical} tabIndex={0} aria-label={t("拓扑图")}>
          <div className="topo-plane" style={{ width: canvasWidth, height: canvasHeight }}>
            <div
              className="topo-artwork"
              style={{
                width: graph.width,
                height: graph.height,
                left: (canvasWidth - graph.width * scale) / 2,
                top: (canvasHeight - graph.height * scale) / 2,
                transform: "scale(" + scale + ")",
              }}
            >
              {!vertical && layers.length > 1 && layers.map((layer) => layer.label && (
                <span className="topo-layer-label" key={layer.number} data-tone={layer.tone} style={{ left: layer.x, width: TOPO_NODE_WIDTH }}>
                  {t(layer.label)}
                </span>
              ))}
              <svg width={graph.width} height={graph.height} className="topo-wires" aria-hidden="true">
                <defs>
                  <marker id={arrowId} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" markerUnits="userSpaceOnUse" orient="auto-start-reverse">
                    <path d="M0 1L10 5L0 9L2.5 5Z" fill="context-stroke" />
                  </marker>
                </defs>
                {graph.edges.map((edge, index) => {
                  const from = nodeById.get(edge.from);
                  const to = nodeById.get(edge.to);
                  const source = from?.kind === "source";
                  const active = selectedEdge?.id === edge.id || selectedNodeId === edge.from || selectedNodeId === edge.to;
                  const tag = edge.latencyMs != null ? formatLatencyMs(edge.latencyMs) : edge.label || statusLabel(edge.status);
                  const tagWidth = tag ? Math.max(42, Math.min(170, Array.from(tag).reduce((width, character) => width + (character.charCodeAt(0) > 127 ? 10 : 6), 17))) : 0;
                  return (
                    <g key={edge.id} className="topo-wire" data-status={edge.status} data-active={active}
                      data-muted={!!(selectedEdge || selectedNode) && !active}
                      data-tone={source ? "source" : to ? nodeTone(to) : undefined}>
                      <path className="topo-wire-hit" d={edge.path} onClick={() => toggleEdge(edge.id)} />
                      <path className="topo-wire-halo" d={edge.path} fill="none" />
                      <path className="topo-wire-line" d={edge.path} fill="none" markerEnd={"url(#" + arrowId + ")"}
                        strokeDasharray={edge.dashed || source ? "6 4" : undefined} />
                      {animate && edge.status === "ok" && !edge.dashed && index < 20 && (
                        <circle className="topo-wire-pulse" r="2.75">
                          <animateMotion path={edge.path} dur={(3.4 + index % 4 * 0.45) + "s"} repeatCount="indefinite" />
                        </circle>
                      )}
                      {tag && (
                        <g className="topo-wire-tag" transform={"translate(" + (edge.labelX + (vertical ? 34 : 0)) + " " + (edge.labelY - (vertical ? 0 : 16)) + ")"}>
                          <rect x={-tagWidth / 2} y={-10} width={tagWidth} height="20" rx="8" />
                          <text textAnchor="middle" dominantBaseline="central">{tag}</text>
                        </g>
                      )}
                    </g>
                  );
                })}
              </svg>
              {graph.nodes.map((node) => {
                const Icon = nodeIcons[node.kind];
                const active = selectedNodeId === node.id || selectedEdge?.from === node.id || selectedEdge?.to === node.id;
                const metric = node.latencyMs != null ? formatLatencyMs(node.latencyMs) : null;
                return (
                  <button key={node.id} type="button" className="topo-node" data-kind={node.kind} data-tone={nodeTone(node)} data-active={active}
                    data-status={node.status} data-backup={!!node.isBackup} aria-pressed={selectedNodeId === node.id}
                    onClick={() => { setSelectedEdgeId(null); onSelectNode?.(node); }}
                    style={{ left: node.x, top: node.y, width: TOPO_NODE_WIDTH, height: TOPO_NODE_HEIGHT }}
                    title={t(node.label)}>
                    <span className="topo-node-icon"><Icon size={20} aria-hidden="true" /></span>
                    <span className="topo-node-body">
                      <span className="topo-node-title">{t(node.label)}</span>
                      <span className="topo-node-description">{t(node.sublabel || node.role || statusLabel(node.status))}</span>
                    </span>
                    <span className="sr-only">{statusLabel(node.status)}</span>
                    <i className="topo-node-state" aria-hidden="true" />
                    {metric && <span className="topo-node-metric">{metric}</span>}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
        {selectedNode && <div className="topo-inspection" aria-live="polite">
          <strong>{t(selectedNode.label)}</strong>
          <span>{t(selectedNode.sublabel || selectedNode.role || statusLabel(selectedNode.status))}</span>
          {selectedNode.latencyMs != null && <span>{formatLatencyMs(selectedNode.latencyMs)}</span>}
        </div>}
        <footer className="topo-stage-footer">
          <span className="topo-legend">
            <span><i className="topo-legend-solid" />{t("配置链路")}</span>
            <span><i className="topo-legend-dashed" />{t("备用 / 虚拟链路")}</span>
            <span className="topo-map-count">{t("{0} 个节点 · {1} 条链路", [graph.nodes.length, graph.edges.length])}</span>
          </span>
          <div className="topo-controls">
            <button type="button" aria-label={t("缩小")} onClick={() => adjustZoom(1 / 1.2)}><Minus size={14} /></button>
            <span>{Math.round(scale * 100)}%</span>
            <button type="button" aria-label={t("放大")} onClick={() => adjustZoom(1.2)}><Plus size={14} /></button>
            <button type="button" aria-label={t("适应画布")} onClick={fitCanvas}><Focus size={14} /></button>
          </div>
        </footer>
      </section>
      {graph.edges.length > 0 && (
        <section className="topo-edge-section" aria-label={t("链路明细")}>
          <h3><Activity size={15} aria-hidden="true" />{t("链路明细")}</h3>
          <div className="topo-edge-grid">
            {graph.edges.slice(0, detailLimit).map((edge) => {
              const from = nodeById.get(edge.from);
              const to = nodeById.get(edge.to);
              if (!from || !to) return null;
              return (
                <button key={edge.id} type="button" className="topo-edge-card" data-status={edge.status}
                  aria-pressed={selectedEdge?.id === edge.id} onClick={() => toggleEdge(edge.id)}>
                  <span className="topo-edge-route">
                    <span>{t(from.label)}</span><ArrowRight size={12} aria-hidden="true" /><span>{t(to.label)}</span>
                  </span>
                  <span className="topo-edge-meta">
                    <span>{edge.latencyMs != null ? formatLatencyMs(edge.latencyMs) : edge.label || t("配置链路")}</span>
                    <span className="topo-edge-state"><i />{statusLabel(edge.status)}</span>
                  </span>
                </button>
              );
            })}
          </div>
          {graph.edges.length > edgePageSize && (
            <button type="button" className="topo-details-toggle"
              onClick={() => setDetailLimit(detailLimit >= graph.edges.length ? edgePageSize : graph.edges.length)}>
              {t(detailLimit >= graph.edges.length ? "收起" : "显示全部")}
            </button>
          )}
        </section>
      )}
    </div>
  );
}
