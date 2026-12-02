import { Activity, ArrowDownToLine, ArrowUpFromLine } from "lucide-react";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";

type TrafficColumn = { inValue: string; outValue: string; title?: string };

export default function HostTrafficReadout({ current, cumulative, compact, className }: {
  current: TrafficColumn;
  cumulative: TrafficColumn;
  compact: boolean;
  className?: string;
}) {
  return (
    <div className={cn("pearl-readout rounded-xl border px-2.5 py-2", className)}>
      <div className="grid min-w-0 grid-cols-2 divide-x divide-border/40">
        {[
          { label: t("当前"), padding: "pr-2", ...current },
          { label: t("累计"), padding: "pl-2", ...cumulative },
        ].map(({ label, padding, title, inValue, outValue }) => (
          <div key={label} className={cn("min-w-0", padding)} title={title}>
            <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
              <Activity className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span className="truncate">{label}</span>
            </div>
            <div className={compact ? "mt-1.5 space-y-1" : "mt-2 space-y-1.5"}>
              {[
                { icon: ArrowDownToLine, direction: t("入向"), value: inValue },
                { icon: ArrowUpFromLine, direction: t("出向"), value: outValue },
              ].map(({ icon: Icon, direction, value }) => (
                <div key={direction} className="flex min-w-0 items-center justify-between gap-2 text-xs">
                  <Icon className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="sr-only">{direction}</span>
                  <span className="min-w-0 truncate text-right font-medium tabular-nums" title={value}>{value}</span>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
