import { Component, useCallback, useEffect, useId, useRef, useState, type CSSProperties, type ErrorInfo, type ReactNode } from "react";
import type { ThreeGlobeView } from "./ThreeGlobe";
import type { GlobeCountry } from "@/lib/mapGeography";
import { Globe2, Map, Minus, Pause, Play, Plus, RotateCcw, ScanLine, X } from "lucide-react";
import { t } from "@/i18n";
import { useTheme } from "@/contexts/ThemeContext";
import { useMotionEnabled } from "@/components/MotionPolicy";
import { Button } from "@/components/ui/button";
import { trackGlobeTooltip } from "@/lib/globeTooltipPosition";

export function globeTooltip({ title, color, status, rows, action }: {
  title: string; color: string; status?: string;
  rows: Array<{ label: string; value: unknown }>; action?: string;
}) {
  const escape = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);
  const safeColor = /^#[0-9a-f]{6}$/i.test(color) ? color : "#236de9";
  return `<div class="globe-tooltip"><div style="display:flex;align-items:center;justify-content:space-between;gap:14px;margin-bottom:12px"><strong style="min-width:0;overflow-wrap:anywhere;font-size:13px">${escape(title)}</strong><span style="display:flex;align-items:center;gap:6px;white-space:nowrap"><span style="width:7px;height:7px;flex-shrink:0;border-radius:50%;background:${safeColor}"></span>${escape(status || "")}</span></div>${rows.map((row) => `<div style="display:grid;grid-template-columns:minmax(48px,auto) minmax(0,1fr);gap:12px;margin-top:6px"><span data-globe-muted>${escape(row.label)}</span><span data-globe-value>${escape(row.value)}</span></div>`).join("")}${action ? `<div data-globe-accent style="margin-top:12px;font-size:11px">${escape(action)}</div>` : ""}</div>`;
}

export function globeViewportSize(width: number, viewportHeight: number) {
  return { width: Math.max(1, Math.round(width)), height: Math.max(460, Math.min(720, Math.round(viewportHeight - 290))) };
}

// Theme presets use OKLCH, which Three.js cannot parse. Canvas converts any
// browser-supported CSS color to sRGB without hardcoding the theme palette.
export function resolveGlobeThemeColor(value: string, fallback: string) {
  if (/^#[0-9a-f]{6}$/i.test(value)) return value;
  if (typeof document === "undefined" || !globalThis.CSS?.supports("color", value)) return fallback;
  try {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return fallback;
    context.fillStyle = value;
    context.fillRect(0, 0, 1, 1);
    const [r, g, b, alpha] = context.getImageData(0, 0, 1, 1).data;
    return alpha ? `#${[r, g, b].map((channel) => channel.toString(16).padStart(2, "0")).join("")}` : fallback;
  } catch { return fallback; /* Canvas readback may be blocked by browser privacy settings. */ }
}

export class GlobeSceneBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: Error, info: ErrorInfo) { console.error("[Globe] Scene unavailable", error, info); }
  render() {
    if (this.state.failed) return <div role="status" className="absolute inset-0 grid place-items-center px-8 text-center text-sm text-muted-foreground"><p>{t("地球视图暂不可用，请检查浏览器硬件加速；右侧列表仍可使用。")}</p></div>;
    return this.props.children;
  }
}

let globeCountryRequest: Promise<GlobeCountry[]> | undefined;

export function useGlobeCountries() {
  const [countries, setCountries] = useState<GlobeCountry[]>([]);
  useEffect(() => {
    let active = true;
    globeCountryRequest ??= fetch("/globe/ne_110m_admin_0_countries.geojson")
      .then(async response => {
        if (!response.ok) throw new Error("Globe country geometry unavailable");
        const data = await response.json();
        return Array.isArray(data?.features) ? data.features as GlobeCountry[] : [];
      }).catch(() => { globeCountryRequest = undefined; return []; });
    void globeCountryRequest.then(data => { if (active) setCountries(data); });
    return () => { active = false; };
  }, []);
  return countries;
}

export function useGlobeScene(hovered: boolean, editing = false, flat = false) {
  const containerRef = useRef<HTMLDivElement>(null);
  const globeRef = useRef<ThreeGlobeView | undefined>(undefined);
  const overviewPosition = useRef<ReturnType<ThreeGlobeView["position"]> | null>(null);
  const [ready, setReady] = useState(false);
  const [rotating, setRotating] = useState(true);
  const [size, setSize] = useState({ width: 1, height: 580 });
  const { resolvedTheme } = useTheme();
  const motionEnabled = useMotionEnabled();
  const [primary, setPrimary] = useState("#236de9");
  useEffect(() => {
    const element = containerRef.current;
    if (element) return trackGlobeTooltip(element);
  }, []);
  useEffect(() => {
    const root = document.documentElement;
    const update = () => {
      const value = getComputedStyle(root).getPropertyValue("--primary").trim();
      setPrimary(resolveGlobeThemeColor(value, resolvedTheme === "dark" ? "#76a7ff" : "#236de9"));
    };
    update();
    const observer = new MutationObserver(update);
    observer.observe(root, { attributes: true, attributeFilter: ["style", "class", "data-personalization-theme"] });
    return () => observer.disconnect();
  }, [resolvedTheme]);
  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const update = () => {
      const next = globeViewportSize(element.getBoundingClientRect().width, window.innerHeight);
      if (flat) next.height = Math.min(next.height, 520);
      setSize((previous) => previous.width === next.width && previous.height === next.height ? previous : next);
    };
    update();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(element);
    window.addEventListener("resize", update);
    return () => { observer?.disconnect(); window.removeEventListener("resize", update); };
  }, [flat]);
  const reset = useCallback(() => globeRef.current?.reset(), []);
  const zoom = useCallback((direction: number) => globeRef.current?.zoom(direction), []);
  useEffect(() => {
    const globe = globeRef.current;
    if (!ready || !globe) return;
    if (editing) {
      overviewPosition.current ??= globe.position();
    } else if (overviewPosition.current) {
      globe.restore(overviewPosition.current);
      overviewPosition.current = null;
    }
  }, [editing, ready]);
  const focus = useCallback((point: { lat: number; lng: number }) => {
    if (!editing) setRotating(false);
    globeRef.current?.focus(point, 1.8);
  }, [editing]);
  return {
    containerRef, globeRef, ready, setReady, size, rotating, setRotating, reset, zoom, focus, motionEnabled,
    autoRotate: rotating && motionEnabled && !hovered && !editing,
    primary, dark: resolvedTheme === "dark",
  };
}

export function GlobeEditor({ title, name, pending, onClose, children, actions, summary }: {
  title: string; name: string; pending?: boolean; onClose: () => void;
  children: ReactNode; actions?: ReactNode; summary?: ReactNode;
}) {
  const headingId = useId();
  const editorRef = useRef<HTMLElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    headingRef.current?.focus({ preventScroll: true });
    editorRef.current?.scrollIntoView({ block: "nearest" });
  }, []);
  return (
    <section ref={editorRef} aria-labelledby={headingId} aria-busy={pending || undefined} className="globe-editor grid h-full min-h-0 min-w-0 scroll-mt-20 scroll-mb-4 grid-rows-[auto_minmax(0,1fr)_auto]"
      onKeyDown={event => {
        if (event.key === "Escape" && !pending && !event.defaultPrevented && event.currentTarget.contains(event.target as Node)) {
          event.preventDefault();
          onClose();
        }
      }}>
      <header className="border-b border-border/60 px-4 py-3">
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <p className="text-[11px] font-medium text-muted-foreground">{title}</p>
            <h4 id={headingId} ref={headingRef} tabIndex={-1} className="mt-0.5 break-words text-base font-semibold leading-snug outline-none">{name || title}</h4>
          </div>
          <Button type="button" variant="ghost" size="icon" className="h-8 w-8 shrink-0" aria-label={t("关闭")} onClick={onClose} disabled={pending}><X className="h-4 w-4" /></Button>
        </div>
        {summary}
      </header>
      <div className="globe-editor-body flex min-h-0 min-w-0 flex-col overflow-hidden px-4 pt-3">{children}</div>
      {actions && <div className="border-t border-border/60 px-4 py-2.5">{actions}</div>}
    </section>
  );
}

export function GlobeWorkspace({ title, subtitle, stats, scene, sidebar, editor, children, empty, legend, flat = false }: {
  title: string; subtitle: string;
  stats: Array<{ label: string; value: ReactNode; tone?: "success" | "warning" }>;
  scene: ReturnType<typeof useGlobeScene>;
  sidebar: ReactNode; editor?: ReactNode; children: ReactNode; empty?: ReactNode; legend?: ReactNode; flat?: boolean;
}) {
  const editing = !!editor;
  const lastOverviewControl = useRef<HTMLElement | null>(null);
  const wasEditing = useRef(false);
  useEffect(() => {
    if (!editing && wasEditing.current) lastOverviewControl.current?.focus({ preventScroll: true });
    wasEditing.current = editing;
  }, [editing]);
  return (
    <section className="globe-workspace hidden min-w-0 overflow-hidden rounded-2xl border border-border/60 bg-card shadow-sm md:block">
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-border/50 px-5 py-4">
        <div className="flex min-w-0 items-center gap-3">
          <span className="pearl-icon-badge grid h-10 w-10 shrink-0 place-items-center">{flat ? <Map className="h-5 w-5" /> : <Globe2 className="h-5 w-5" />}</span>
          <div className="min-w-0"><h3 className="text-sm font-semibold tracking-tight">{title}</h3><p className="mt-1 text-xs text-muted-foreground">{subtitle}</p></div>
        </div>
        <dl className="flex flex-wrap gap-x-6 gap-y-2">
          {stats.map((stat) => <div key={stat.label}><dt className="text-[11px] text-muted-foreground">{stat.label}</dt><dd className={`mt-1 text-lg font-semibold leading-none tabular-nums ${stat.tone === "success" ? "text-emerald-600 dark:text-emerald-400" : stat.tone === "warning" ? "text-amber-600 dark:text-amber-400" : "text-foreground"}`}>{stat.value}</dd></div>)}
        </dl>
      </header>
      <div className="globe-layout" data-editor-open={editing} data-globe-motion={scene.motionEnabled}>
        <div ref={scene.containerRef} className="globe-stage relative min-w-0 overflow-hidden" data-flat-map={flat || undefined} style={{ height: scene.size.height }}>
          {!flat && <><div className="globe-orbit globe-orbit-outer" aria-hidden="true" /><div className="globe-orbit globe-orbit-inner" aria-hidden="true" /></>}
          <div className="absolute inset-0"><GlobeSceneBoundary>{scene.size.width > 1 && children}</GlobeSceneBoundary></div>
          {empty && <div className="pointer-events-none absolute inset-0 z-[2] grid place-items-center px-8"><div className="rounded-xl border border-border/60 bg-card/90 px-5 py-3 text-center text-sm text-muted-foreground shadow-sm">{empty}</div></div>}
          <div className="pointer-events-none absolute inset-x-4 bottom-4 z-[3] flex items-end justify-between gap-3">
            <div className="space-y-2 text-[11px] text-muted-foreground"><div className="flex flex-wrap items-center gap-3">{legend}</div><p className="flex items-center gap-1.5"><ScanLine className="h-3.5 w-3.5" />{t(flat ? "拖动平移 · 滚轮缩放" : "拖动旋转 · 滚轮缩放")}</p></div>
            <div className="pointer-events-auto flex shrink-0 items-center gap-0.5 rounded-xl border border-border/70 bg-card/95 p-1 shadow-sm">
              {!flat && <><Button variant="ghost" size="icon" className="h-8 w-8" disabled={!scene.ready || !scene.motionEnabled} aria-label={t(scene.rotating ? "暂停旋转" : "自动旋转")} title={t(scene.rotating ? "暂停旋转" : "自动旋转")} aria-pressed={scene.rotating && scene.motionEnabled} onClick={() => scene.setRotating(!scene.rotating)}>{scene.rotating && scene.motionEnabled ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}</Button>
              <span className="mx-0.5 h-4 w-px bg-border" /></>}
              <Button variant="ghost" size="icon" className="h-8 w-8" disabled={!scene.ready} aria-label={t("放大")} title={t("放大")} onClick={() => scene.zoom(1)}><Plus className="h-3.5 w-3.5" /></Button>
              <Button variant="ghost" size="icon" className="h-8 w-8" disabled={!scene.ready} aria-label={t("缩小")} title={t("缩小")} onClick={() => scene.zoom(-1)}><Minus className="h-3.5 w-3.5" /></Button>
              <Button variant="ghost" size="icon" className="h-8 w-8" disabled={!scene.ready} aria-label={t("重置视角")} title={t("重置视角")} onClick={scene.reset}><RotateCcw className="h-3.5 w-3.5" /></Button>
            </div>
          </div>
        </div>
        <aside className="globe-sidebar relative min-h-0 min-w-0 overflow-hidden border-border/50 bg-background/40" style={{ "--globe-stage-height": `${scene.size.height}px` } as CSSProperties}>
          <div className="globe-overview flex min-h-0 flex-col" inert={editing} aria-hidden={editing || undefined} onFocusCapture={event => {
            if (!editing && event.target instanceof HTMLElement) lastOverviewControl.current = event.target;
          }}>{sidebar}</div>
          {editing && <div className="globe-editor-layer">{editor}</div>}
        </aside>
      </div>
    </section>
  );
}
