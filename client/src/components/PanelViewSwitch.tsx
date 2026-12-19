import type { LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { t } from "@/i18n";

export type PanelViewOption<T extends string> = {
  value: T;
  label: string;
  icon: LucideIcon;
  className?: string;
};

export default function PanelViewSwitch<T extends string>({
  value,
  options,
  onChange,
  className = "",
}: {
  value: T;
  options: readonly PanelViewOption<T>[];
  onChange: (value: T) => void;
  className?: string;
}) {
  return (
    <div role="group" aria-label={t("视图")} className={`panel-view-switch flex items-center overflow-hidden rounded-md border border-border/40 ${className}`}>
      {options.map(({ value: optionValue, label, icon: Icon, className: optionClassName = "" }) => (
        <Button
          key={optionValue}
          type="button"
          variant={value === optionValue ? "secondary" : "ghost"}
          size="icon"
          className={`h-8 w-8 ${optionClassName}`}
          title={t(label)}
          aria-label={t(label)}
          aria-pressed={value === optionValue}
          onClick={() => onChange(optionValue)}
        >
          <Icon aria-hidden="true" className="h-4 w-4 shrink-0" />
        </Button>
      ))}
    </div>
  );
}
