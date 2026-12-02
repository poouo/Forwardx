import { Cpu } from "lucide-react";
import { t } from "@/i18n";
import { normalizeLoadValue, type HostLoadMetric } from "../../../../shared/hostLoad";

export default function HostLoad({ metric, className = "", showLabel = true }: {
  metric?: HostLoadMetric | null;
  className?: string;
  showLabel?: boolean;
}) {
  return (
    <div className={`flex items-center gap-1.5 whitespace-nowrap text-[11px] ${className}`}>
      {showLabel && <span className="text-muted-foreground">{t("负载")}</span>}
      <span className="inline-flex items-center gap-2 font-medium tabular-nums">
        {[metric?.load1, metric?.load5, metric?.load15].map((value, index) => (
          <span key={index}>{normalizeLoadValue(value)?.toFixed(2) ?? "—"}</span>
        ))}
      </span>
    </div>
  );
}

export function HostCpuReadout({ metric, usage }: { metric?: HostLoadMetric | null; usage: string }) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs">
      <span className="flex shrink-0 items-center gap-1 text-muted-foreground"><Cpu className="h-3 w-3" aria-hidden="true" /> CPU</span>
      <HostLoad metric={metric} showLabel={false} className="text-muted-foreground" />
      <span className="ml-auto shrink-0 font-medium tabular-nums">{usage}</span>
    </div>
  );
}
