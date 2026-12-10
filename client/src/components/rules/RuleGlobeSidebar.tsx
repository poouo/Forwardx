import { useMemo, useState, type CSSProperties } from "react";
import { Search } from "lucide-react";
import { t as translateText } from "@/i18n";
import { Input } from "@/components/ui/input";

type RuleGlobeSidebarRoute = {
  rule: { id: number | string; name?: string; sourcePort?: number };
  color: string;
  routeText: string;
  targetText: string;
  totalBytes: number;
};

export function RuleGlobeSidebar({ routes, highlightedKey, trafficRangeLabel, formatBytes, onPreview, onSelect }: {
  routes: RuleGlobeSidebarRoute[];
  highlightedKey: string | null;
  trafficRangeLabel: string;
  onPreview: (key: string | null) => void;
  formatBytes: (value: number) => string;
  onSelect: (ruleId: number | string) => void;
}) {
  const [search, setSearch] = useState("");
  const query = search.trim().toLowerCase();
  const visible = useMemo(() => routes.filter(route => !query ||
    `${route.rule.name || ""} ${route.rule.sourcePort || ""} ${route.routeText}`.toLowerCase().includes(query)), [routes, query]);

  return <>
    <div className="space-y-3 border-b border-border/50 px-4 py-3">
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-sm font-semibold">{translateText("流量排行")}</h4>
        <span className="rounded-md bg-muted/65 px-1.5 py-0.5 text-[11px] tabular-nums text-muted-foreground">{trafficRangeLabel}</span>
      </div>
      <div className="relative">
        <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input type="search" value={search} onChange={event => setSearch(event.target.value)}
          aria-label={translateText("搜索路径")} placeholder={translateText("搜索路径")}
          className="h-8 border-border/60 bg-background/65 pl-8 text-xs" />
      </div>
    </div>
    <div className="min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain p-2.5">
      {visible.slice(0, 50).map(route => {
        const key = `rule:${route.rule.id}`;
        return <button type="button" key={route.rule.id} className="globe-list-row globe-route-row"
          style={{ "--route-color": route.color } as CSSProperties}
          data-highlighted={highlightedKey === key}
          onPointerEnter={() => onPreview(key)} onPointerLeave={() => onPreview(null)}
          onFocus={() => onPreview(key)} onBlur={() => onPreview(null)} onClick={() => onSelect(route.rule.id)}>
          <div className="flex min-w-0 items-center gap-2">
            <span className="globe-route-swatch" aria-hidden />
            <span className="min-w-0 flex-1 truncate text-xs font-medium">{route.rule.name || translateText("规则 #{0}", [route.rule.id])}</span>
            <span className="shrink-0 text-xs font-medium tabular-nums">{formatBytes(route.totalBytes)}</span>
          </div>
          <div className="mt-1 truncate pl-[1.125rem] font-mono text-[11px] text-muted-foreground">{route.targetText}</div>
        </button>;
      })}
      {visible.length === 0 && <p className="px-2 py-8 text-center text-xs text-muted-foreground">{translateText(query ? "暂无匹配路径" : "暂无可定位流量路径")}</p>}
    </div>
    {visible.length > 50 && <p className="border-t border-border/50 px-4 py-2 text-[11px] text-muted-foreground">{translateText("显示前 {0} 项", [50])}</p>}
  </>;
}
