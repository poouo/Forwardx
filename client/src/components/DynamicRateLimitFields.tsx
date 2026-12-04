import { useId } from "react";
import { t } from "@/i18n";
import { InputWithUnit } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { DEFAULT_DYNAMIC_RATE_LIMIT, resolveDynamicRateLimitReleaseMbps, type DynamicRateLimitConfig } from "@shared/dynamicRateLimit";

export function DynamicRateLimitFields({ value, onChange, className }: {
  value: DynamicRateLimitConfig;
  onChange: (patch: Partial<DynamicRateLimitConfig>) => void;
  className?: string;
}) {
  const id = useId();
  const defaultTrigger = DEFAULT_DYNAMIC_RATE_LIMIT.triggerMbps;
  const autoRelease = resolveDynamicRateLimitReleaseMbps({ limitMbps: value.limitMbps, releaseMbps: 0 });

  return (
    <section className={`space-y-3 rounded-lg border border-border/60 p-3 ${className ?? ""}`}>
      <div className="flex items-center justify-between gap-3">
        <Label htmlFor={`${id}-enabled`}>{t("动态限速")}</Label>
        <Switch id={`${id}-enabled`} checked={value.enabled} onCheckedChange={(enabled) => onChange({ enabled })} />
      </div>
      {value.enabled && (
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor={`${id}-trigger-window`} className="flex min-h-5 items-center">{t("触发窗口")}</Label>
            <InputWithUnit id={`${id}-trigger-window`} unit={t("分钟")} type="number" min={1} max={60} value={value.triggerWindowMinutes}
              onChange={(event) => onChange({ triggerWindowMinutes: Number(event.target.value) })} />
          </div>
          <div className="space-y-2">
            <Label htmlFor={`${id}-trigger-bandwidth`} className="flex min-h-5 items-center">{t("触发带宽")}</Label>
            <InputWithUnit id={`${id}-trigger-bandwidth`} unit="Mbps" type="number" min={0} max={1_000_000}
              value={value.triggerMbps || ""} placeholder={value.limitMbps < defaultTrigger ? String(defaultTrigger) : undefined}
              onChange={(event) => onChange({ triggerMbps: Number(event.target.value) })} />
          </div>
          <div className="space-y-2 sm:col-span-2">
            <Label htmlFor={`${id}-limit`} className="flex min-h-5 items-center">{t("触发后限速")}</Label>
            <InputWithUnit id={`${id}-limit`} unit="Mbps" type="number" min={1} max={1_000_000} value={value.limitMbps}
              onChange={(event) => onChange({ limitMbps: Number(event.target.value) })} />
          </div>
          <div className="space-y-2">
            <Label htmlFor={`${id}-release-window`} className="flex min-h-5 items-center">{t("解除窗口")}</Label>
            <InputWithUnit id={`${id}-release-window`} unit={t("分钟")} type="number" min={1} max={60} value={value.releaseWindowMinutes}
              onChange={(event) => onChange({ releaseWindowMinutes: Number(event.target.value) })} />
          </div>
          <div className="space-y-2">
            <Label htmlFor={`${id}-release-bandwidth`} className="flex min-h-5 items-center">{t("解除带宽")}</Label>
            <InputWithUnit id={`${id}-release-bandwidth`} unit="Mbps" type="number" min={0} max={1_000_000}
              value={value.releaseMbps || ""} placeholder={t("自动（{0}）", [autoRelease])}
              onChange={(event) => onChange({ releaseMbps: Number(event.target.value) })} />
          </div>
        </div>
      )}
    </section>
  );
}
