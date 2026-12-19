import { t } from "@/i18n";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { proxyOverrideValue, type ProxyProtocolOverride } from "@shared/proxyProtocol";

export function ProxyOverridePermission({ checked, disabled, onChange }: {
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="flex items-center justify-between gap-3 border-t border-border/50 pt-2">
      <span className="min-w-0 space-y-1">
        <span className="block text-sm">{t("允许用户按规则覆盖 PROXY 发送设置")}</span>
        <span className="block text-xs text-muted-foreground">{t("仅影响发往目标的 TCP 流量。关闭后，所有规则恢复继承。")}</span>
      </span>
      <Switch className="shrink-0" checked={!disabled && checked} disabled={disabled} onCheckedChange={onChange} />
    </label>
  );
}

export function RuleProxyField({ value, reason, inherited, onChange }: {
  value: ProxyProtocolOverride;
  reason: string | null;
  inherited: ProxyProtocolOverride;
  onChange: (value: ProxyProtocolOverride) => void;
}) {
  const inheritLabel = inherited === null ? t("继承资源")
    : inherited === 0 ? t("继承（关闭）") : t("继承（发送 V{0}）", [inherited]);
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-md bg-muted/35 px-3 py-2">
      <div className="min-w-0 flex-1 basis-40 space-y-1">
        <Label htmlFor="rule-proxy-send">PROXY Protocol</Label>
        <p id="rule-proxy-hint" className="text-xs text-muted-foreground">
          {reason ? t(reason) : t("仅对 TCP 生效，请确认目标服务支持所选版本。")}
        </p>
      </div>
      <Select value={reason || value === null ? "inherit" : String(value)} disabled={!!reason}
        onValueChange={next => onChange(proxyOverrideValue(next))}>
        <SelectTrigger id="rule-proxy-send" aria-describedby="rule-proxy-hint" className="h-8 w-full sm:w-44">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="inherit">{inheritLabel}</SelectItem>
          <SelectItem value="0">{t("关闭")}</SelectItem>
          <SelectItem value="1">{t("发送 V{0}", [1])}</SelectItem>
          <SelectItem value="2">{t("发送 V{0}", [2])}</SelectItem>
        </SelectContent>
      </Select>
    </div>
  );
}
