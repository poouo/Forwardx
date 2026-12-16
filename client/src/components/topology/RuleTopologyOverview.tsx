import { useMemo, useCallback, useState, useEffect, useRef } from "react";
import { Focus, Plus, Minus, Search, RefreshCw, Boxes, Network, Router, Server, Waypoints } from "lucide-react";
import { t } from "@/i18n";
import { formatAddressWithPort } from "@/lib/ruleDisplay";
import { ruleIsRunning, ruleDisabledReason } from "@shared/topology";

export type TopologyRule = {
  id: number;
  name: string;
  sourcePort: number;
  hostId?: number | null;
  forwardGroupId?: number | null;
  tunnelId?: number | null;
  protocol?: string | null;
  targetIp?: string | null;
  targetPort?: number | null;
  isEnabled?: boolean;
  isRunning?: boolean;
  resourceAccessAllowed?: boolean;
};

type Resource = { name?: string; groupMode?: string };
export type TopologyResources = {
  hosts: ReadonlyMap<number, Resource>;
  tunnels: ReadonlyMap<number, Resource>;
  groups: ReadonlyMap<number, Resource>;
};

function entryFor(rule: TopologyRule, resources: TopologyResources) {
  const kind = rule.forwardGroupId ? "group" : rule.tunnelId ? "tunnel" : "host";
  const id = Number(rule.forwardGroupId || rule.tunnelId || rule.hostId);
  const resource = rule.resourceAccessAllowed === false ? undefined : resources[kind === "group" ? "groups" : kind === "tunnel" ? "tunnels" : "hosts"].get(id);
  const type = kind === "host" ? t("主机") : kind === "tunnel" ? t("隧道")
    : resource?.groupMode === "chain" ? t("转发链") : t("转发组");
  return {
    key: resource ? kind + ":" + id : "rule:" + rule.id,
    name: resource?.name || type,
    kind, type,
  };
}

export function groupTopologyRules(rules: TopologyRule[], resources: TopologyResources) {
  const groups = new Map<string, ReturnType<typeof entryFor> & { rows: TopologyRule[] }>();
  const seen = new Set<number>();
  for (const rule of rules) {
    if (seen.has(rule.id)) continue;
    seen.add(rule.id);
    const entry = entryFor(rule, resources);
    const group = groups.get(entry.key);
    if (group) group.rows.push(rule);
    else groups.set(entry.key, { ...entry, rows: [rule] });
  }
  return [...groups.values()];
}

const pitch = 54;
type View = { x: number; y: number; scale: number };
type Point = { x: number; y: number };

export function zoomAt(view: View, scale: number, x: number, y: number): View {
  const ratio = scale / view.scale;
  return { x: x - (x - view.x) * ratio, y: y - (y - view.y) * ratio, scale };
}

function centerOf(a: Point, b: Point): Point {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

export function RuleTopologyOverview({ rules, resources, total, onSelect, motion, selectedId, refreshing, onRefresh }: {
  rules: TopologyRule[];
  resources: TopologyResources;
  total: number;
  selectedId: number | null;
  onSelect: (id: number | null) => void;
  motion: boolean;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const [search, setSearch] = useState("");
  const [hover, setHover] = useState<number | null>(null);
  const [size, setSize] = useState({ width: 1100, height: 640 });
  const [view, setView] = useState<View | null>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; x: number; y: number; start: View; moved: boolean } | null>(null);
  const touches = useRef(new Map<number, Point>());
  const release = (event: React.PointerEvent) => {
    touches.current.delete(event.pointerId);
    drag.current = null;
  };
  const groups = useMemo(() => {
    let next = 0;
    return groupTopologyRules(rules, resources).map(group => {
      const first = next;
      next += group.rows.length;
      return { ...group, first, center: (first + group.rows.length / 2) * pitch + 20 };
    });
  }, [rules, resources]);
  const running = rules.filter(ruleIsRunning).length;
  const active = hover ?? selectedId;
  const height = rules.length * pitch + 40;
  const compact = size.width < 620;
  const canvasWidth = compact ? 750 : 1150;
  const originEnd = compact ? 162 : 231;
  const ruleStart = compact ? 226 : 410;
  const ruleEnd = compact ? 480 : 706;
  const targetStart = compact ? 542 : 881;
  const bend = (originEnd + ruleStart) / 2;
  const fit = Math.min(1.2, size.width / canvasWidth, size.height / height);
  const home = { x: (size.width - canvasWidth * fit) / 2, y: (size.height - height * fit) / 2, scale: fit };
  const transform = view ?? home;
  const matches = useMemo(() => {
    const term = search.trim().toLowerCase();
    return !term ? rules : rules.filter(r => [r.name, r.sourcePort, r.targetIp, r.targetPort, r.protocol].join(" ").toLowerCase().includes(term));
  }, [rules, search]);

  useEffect(() => {
    const el = viewport.current!;
    const observer = new ResizeObserver(() => {
      setSize({ width: el.clientWidth, height: el.clientHeight });
      setView(null);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const zoom = useCallback((factor: number, x = size.width / 2, y = size.height / 2, dx = 0, dy = 0) => {
    setView(current => {
      const v = current ?? home;
      const scale = Math.max(fit, Math.min(3, v.scale * factor));
      if (scale <= fit) return null;
      const next = zoomAt(v, scale, x, y);
      return { ...next, x: next.x + dx, y: next.y + dy };
    });
  }, [size, fit, home.x, home.y]);
  useEffect(() => {
    const el = viewport.current!;
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey) return;
      event.preventDefault();
      const bounds = el.getBoundingClientRect();
      zoom(Math.exp(-Math.max(-180, Math.min(180, event.deltaY)) * .002), event.clientX - bounds.left, event.clientY - bounds.top);
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, [zoom]);

  function focusRule(id: number, scale: number) {
    const group = groups.find(g => g.rows.some(rule => rule.id === id));
    if (!group) return;
    const y = 20 + (group.first + group.rows.findIndex(rule => rule.id === id) + .5) * pitch;
    const top = Math.min(0, Math.max(size.height - height * scale, size.height / 2 - y * scale));
    const ruleCenter = transform.x + (ruleStart + ruleEnd) / 2 * scale;
    if (scale !== transform.scale || y * scale + transform.y < 30 || y * scale + transform.y > size.height - 30 || ruleCenter < 0 || ruleCenter > size.width) {
      setView({ x: (size.width - canvasWidth * scale) / 2, y: height * scale < size.height ? (size.height - height * scale) / 2 : top, scale });
    }
  }
  function zoomIn() {
    if (selectedId) focusRule(selectedId, Math.min(3, transform.scale * 1.3));
    else zoom(1.3);
  }
  function choose(id: number | null) {
    setHover(null);
    onSelect(id);
    if (!id) { setView(null); setSearch(""); return; }
    if (view) focusRule(id, view.scale);
  }
  const highlighted = rules.find(r => r.id === active);
  const firstVisible = Math.max(0, Math.floor((-transform.y - 20) / transform.scale / pitch) - 1);
  const lastVisible = Math.ceil(((size.height - transform.y) / transform.scale - 20) / pitch) + 1;
  return <section className="topo-workspace topo-stage" data-motion={motion} aria-label={t("全部规则")}>
    <header className="topo-stage-header">
      <div className="topo-stage-heading">
        <span className="topo-stage-icon"><Waypoints size={17} /></span>
        {t("转发路径")} <span className="topo-map-count">{rules.length} / {total}</span>
      </div>
      <div className="topo-statuses">
        <span className="topo-status-chip" data-status="ok"><i />{t("运行中")} <strong>{running}</strong></span>
        <span className="topo-status-chip"><i />{t("未运行")} <strong>{rules.length - running}</strong></span>
        <button type="button" className="topo-refresh" disabled={refreshing} onClick={onRefresh} aria-label={t("刷新")}><RefreshCw size={15} className={refreshing ? "motion-safe:animate-spin" : ""} /></button>
      </div>
    </header>
    <div className="topo-pick">
      <button type="button" aria-pressed={!selectedId} onClick={() => choose(null)}>{t("全部规则")}</button>
      <label><Search size={14} /><input type="search" aria-label={t("搜索规则")} placeholder={t("搜索规则")} value={search}
        onChange={e => { setHover(null); setSearch(e.target.value); }}
        onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing && matches[0]) choose(matches[0].id); }} />
        <small className="topo-search-count">{search.trim() ? `${matches.length} / ${rules.length}` : `${rules.length}`}</small></label>
      <div className="topo-quick">
        {matches.slice(0, 8).map(rule => <button key={rule.id} type="button" data-rule={rule.id} data-preview={hover === rule.id} aria-pressed={selectedId === rule.id}
          onPointerMove={e => e.pointerType === "mouse" && setHover(rule.id)} onPointerLeave={() => setHover(null)}
          onClick={() => choose(rule.id)} title={rule.name}>
          <span>{rule.name}</span><small>:{rule.sourcePort}</small>
        </button>)}
        {!matches.length && <span>{t("没有匹配的规则")}</span>}
        {matches.length > 8 && <span className="topo-match-count">+{matches.length - 8} {t("条匹配")}</span>}
      </div>
    </div>
    <div className="topo-viewport topo-fleet" ref={viewport} tabIndex={0} aria-label={t("拓扑图")}
      onKeyDown={event => {
        if (event.key === "Escape") choose(null);
        if (event.key === "+" || event.key === "=") zoomIn();
        if (event.key === "-") zoom(1 / 1.3);
      }}
      onPointerDown={e => {
        if (e.pointerType === "touch") {
          touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
          if (touches.current.size > 1) {
            drag.current = null;
            for (const id of touches.current.keys()) e.currentTarget.setPointerCapture(id);
            return;
          }
        }
        if (!e.isPrimary || e.button !== 0) return;
        drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, start: transform, moved: false };
      }}
      onPointerMove={e => {
        const pointers = touches.current;
        const previous = pointers.get(e.pointerId);
        if (previous) {
          pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
          if (pointers.size === 2) {
            const other = [...pointers.entries()].find(([id]) => id !== e.pointerId)![1];
            const before = Math.hypot(other.x - previous.x, other.y - previous.y);
            const from = centerOf(other, previous);
            const to = centerOf(other, { x: e.clientX, y: e.clientY });
            const bounds = e.currentTarget.getBoundingClientRect();
            if (before > 0) zoom(Math.hypot(other.x - e.clientX, other.y - e.clientY) / before,
              from.x - bounds.left, from.y - bounds.top, to.x - from.x, to.y - from.y);
            return;
          }
        }
        const d = drag.current;
        if (!d || d.id !== e.pointerId || !e.buttons) return;
        const dx = e.clientX - d.x, dy = e.clientY - d.y;
        if (!d.moved && Math.hypot(dx, dy) < 4) return;
        if (!d.moved) {
          e.currentTarget.setPointerCapture(e.pointerId);
          d.moved = true;
          setHover(null);
        }
        setView({ ...d.start, x: d.start.x + dx, y: d.start.y + dy });
      }}
      onPointerUp={release} onPointerCancel={release} onLostPointerCapture={e => { if (e.target === e.currentTarget) release(e); }}>
      <div className="topo-world" data-compact={compact} style={{ width: canvasWidth, height, transform: `translate(${transform.x}px,${transform.y}px) scale(${transform.scale})` }}>
        <div className="topo-lanes" aria-hidden="true">
          <span className="topo-lane topo-lane-origin">{t("来源")}</span>
          <span className="topo-lane topo-lane-rule">{t("转发规则")}</span>
          <span className="topo-lane topo-lane-target">{t("目标")}</span>
        </div>
        {groups.map(group => {
          if (group.first > lastVisible || group.first + group.rows.length < firstVisible) return null;
          const Icon = group.kind === "group" ? Boxes : group.kind === "tunnel" ? Network : Server;
          const groupActive = group.rows.some(r => r.id === active);
          return <div key={group.key}>
            <div className="topo-origin" data-active={groupActive} data-muted={!!active && !groupActive} style={{ top: group.center }}>
              <Icon size={20} /><div className="min-w-0"><strong title={group.name}>{group.name}</strong><small>{group.type} · {group.rows.length}</small></div>
            </div>
            {group.rows.map((rule, index) => {
              const row = group.first + index;
              if (row < firstVisible || row > lastVisible) return null;
              const y = (row + .5) * pitch + 20;
              const running = ruleIsRunning(rule);
              const target = formatAddressWithPort(rule.targetIp ?? "", rule.targetPort ?? "") || t("目标");
              const path = `M${originEnd},${group.center - y} C${bend},${group.center - y} ${bend},0 ${ruleStart},0 M${ruleEnd},0 H${targetStart}`;
              const arrows = [ruleStart, targetStart].map(x => `M${x - 12},-4L${x - 3},0L${x - 12},4`).join(" ");
              return <div key={rule.id} className="topo-flow" data-rule-id={rule.id} style={{ top: y }}
                data-muted={!!active && active !== rule.id} data-active={active === rule.id}
                data-status={running ? "ok" : rule.isEnabled ? "unknown" : "disabled"}>
                <svg width="100%" height="1" aria-hidden="true">
                  <path d={path} className="topo-rail" />
                  <path d={path} className="topo-signal" />
                  <path d={arrows} />
                  <path d={path} className="topo-hit" onMouseEnter={() => setHover(rule.id)} onMouseLeave={() => setHover(null)} onClick={() => choose(rule.id)} />
                </svg>
                <button type="button" className="topo-flow-input" aria-pressed={rule.id === selectedId}
                  onMouseEnter={() => setHover(rule.id)} onMouseLeave={() => setHover(null)}
                  onClick={() => choose(rule.id)}>
                  <span><i /><strong title={rule.name}>{rule.name}</strong><small>:{rule.sourcePort} · {rule.protocol?.toUpperCase()}</small></span>
                  <span className="topo-flow-target"><Router size={16} /><strong title={target}>{target}</strong></span>
                </button>
              </div>;
            })}
          </div>;
        })}
      </div>
    </div>
    <footer className="topo-stage-footer">
      <span className="topo-legend">{highlighted
        ? highlighted.name + " · :" + highlighted.sourcePort + " → " + formatAddressWithPort(highlighted.targetIp ?? "", highlighted.targetPort ?? "") + " · " + t(ruleIsRunning(highlighted) ? "运行中" : ruleDisabledReason(highlighted) || "未运行")
        : compact ? t("拖动平移 · 双指缩放") : t("拖动平移 · 滚轮缩放")}</span>
      <div className="topo-controls">
        <button type="button" aria-label={t("缩小")} onClick={() => zoom(1 / 1.3)}><Minus size={16} /></button>
        <span>{Math.round(transform.scale * 100)}%</span>
        <button type="button" aria-label={t("放大")} onClick={zoomIn}><Plus size={16} /></button>
        <button type="button" aria-label={t("适应画布")} onClick={() => setView(null)}><Focus size={16} /></button>
      </div>
    </footer>
  </section>;
}
