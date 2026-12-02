import { useRef, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import DataSectionLoading from "@/components/DataSectionLoading";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { t } from "@/i18n";
import { toast } from "@/lib/localizedToast";
import { trpc } from "@/lib/trpc";
import {
  CHECK_IN_WEIGHT_SCALE,
  DEFAULT_TRAFFIC_CHECK_IN_SETTINGS,
  MAX_CHECK_IN_MONTHS,
  MAX_CHECK_IN_TIERS,
  MAX_CHECK_IN_TIER_MB,
  MAX_CHECK_IN_TIER_WEIGHT,
  trafficCheckInSettingsSchema,
  trafficCheckInTierSchema,
  type TrafficCheckInSettings,
} from "@shared/trafficCheckIn";

type PlanOption = { id: number; name: string };
type TierDraft = { id: number; minMb: string; maxMb: string; weight: string };

function toTierDraft(tier: TrafficCheckInSettings["tiers"][number], id: number): TierDraft {
  return { id, minMb: String(tier.minMb), maxMb: String(tier.maxMb), weight: String(tier.weight / CHECK_IN_WEIGHT_SCALE) };
}

function TrafficCheckInSettingsForm({ settings, plans, onClose, onSave, pending }: {
  settings: TrafficCheckInSettings;
  plans: PlanOption[];
  onClose: () => void;
  onSave: (value: TrafficCheckInSettings) => void;
  pending: boolean;
}) {
  const [enabled, setEnabled] = useState(settings.enabled);
  const [scope, setScope] = useState(settings.scope);
  const [planIds, setPlanIds] = useState(() => settings.planIds.filter(id => plans.some(plan => plan.id === id)));
  const [validity, setValidity] = useState(settings.validity.kind);
  const [months, setMonths] = useState(String(settings.validity.kind === "months" ? settings.validity.months : 1));
  const [tiers, setTiers] = useState(() => settings.tiers.map(toTierDraft));
  const nextTierId = useRef(tiers.length);
  const updateTier = (id: number, patch: Partial<TierDraft>) => setTiers(current => current.map(tier => tier.id === id ? { ...tier, ...patch } : tier));
  const tierValues = tiers.map(tier => ({
    minMb: Number(tier.minMb), maxMb: Number(tier.maxMb),
    weight: /^\d+(?:\.\d{1,2})?$/.test(tier.weight) ? Math.round(Number(tier.weight) * CHECK_IN_WEIGHT_SCALE) : 0,
  }));
  const parsed = trafficCheckInSettingsSchema.safeParse({
    enabled, scope, planIds, tiers: tierValues,
    validity: validity === "months" ? { kind: "months", months: Number(months) } : { kind: "cycle" },
  });

  return (
    <form className="space-y-5" onSubmit={event => {
      event.preventDefault();
      if (parsed.success && !pending) onSave(parsed.data);
    }}>
      <fieldset className="space-y-5" disabled={pending}>
        <div className="flex items-center justify-between gap-3 rounded-lg border border-border/60 px-3 py-2.5">
          <Label htmlFor="traffic-check-in-enabled">{t("开启签到送流量")}</Label>
          <Switch id="traffic-check-in-enabled" checked={enabled} onCheckedChange={setEnabled} />
        </div>
        <div className="space-y-2">
          <Label htmlFor="traffic-check-in-scope">{t("奖励发放范围")}</Label>
          <Select value={scope} onValueChange={(value: TrafficCheckInSettings["scope"]) => {
            setScope(value);
            if (value === "specific") setPlanIds(ids => ids.slice(0, 1));
          }}>
            <SelectTrigger id="traffic-check-in-scope"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="specific">{t("指定一个套餐")}</SelectItem>
              <SelectItem value="all">{t("全部所选套餐")}</SelectItem>
              <SelectItem value="random">{t("随机一个所选套餐")}</SelectItem>
            </SelectContent>
          </Select>
          {plans.length === 0 ? <p className="text-xs text-muted-foreground">{t("请先创建套餐")}</p> : scope === "specific" ? (
            <Select value={planIds[0] ? String(planIds[0]) : ""} onValueChange={id => setPlanIds([Number(id)])}>
              <SelectTrigger aria-label={t("选择套餐")}><SelectValue placeholder={t("选择套餐")} /></SelectTrigger>
              <SelectContent>{plans.map(plan => <SelectItem value={String(plan.id)} key={plan.id}>{plan.name}</SelectItem>)}</SelectContent>
            </Select>
          ) : (
            <div className="grid max-h-40 grid-cols-1 gap-2 overflow-y-auto rounded-md border border-border/60 p-2 sm:grid-cols-2">
              {plans.map(plan => (
                <label key={plan.id} className="flex min-w-0 items-center gap-2 p-1 text-sm">
                  <input type="checkbox" className="size-4 shrink-0 accent-primary" checked={planIds.includes(plan.id)} onChange={event => {
                    const checked = event.target.checked;
                    setPlanIds(ids => checked ? [...ids, plan.id] : ids.filter(id => id !== plan.id));
                  }} />
                  <span className="truncate" title={plan.name}>{plan.name}</span>
                </label>
              ))}
            </div>
          )}
        </div>
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Label>{t("签到奖励档位")}</Label>
            <Button type="button" size="sm" variant="outline" disabled={tiers.length >= MAX_CHECK_IN_TIERS} onClick={() => {
              const firstTier = trafficCheckInTierSchema.safeParse(tierValues[0]);
              const draft = toTierDraft(firstTier.success ? firstTier.data : DEFAULT_TRAFFIC_CHECK_IN_SETTINGS.tiers[0], nextTierId.current++);
              setTiers(current => [...current, draft]);
            }}><Plus className="mr-1.5 h-4 w-4" />{t("添加档位")}</Button>
          </div>
          {tiers.map((tier, index) => <div key={tier.id} className="grid grid-cols-[repeat(3,minmax(0,1fr))_auto] items-end gap-2">
            <div className="space-y-1">
              <Label className="text-xs" htmlFor={`check-in-tier-${tier.id}-min`}>{t("最少 (MB)")}</Label>
              <Input id={`check-in-tier-${tier.id}-min`} type="number" min={1} max={MAX_CHECK_IN_TIER_MB} step={1} required value={tier.minMb} onChange={event => updateTier(tier.id, { minMb: event.target.value })} />
            </div>
            <div className="space-y-1">
              <Label className="text-xs" htmlFor={`check-in-tier-${tier.id}-max`}>{t("最多 (MB)")}</Label>
              <Input id={`check-in-tier-${tier.id}-max`} type="number" min={1} max={MAX_CHECK_IN_TIER_MB} step={1} required value={tier.maxMb} onChange={event => updateTier(tier.id, { maxMb: event.target.value })} />
            </div>
            <div className="space-y-1">
              <Label className="text-xs" htmlFor={`check-in-tier-${tier.id}-weight`}>{t("权重")}</Label>
              <Input id={`check-in-tier-${tier.id}-weight`} type="number" min={1 / CHECK_IN_WEIGHT_SCALE} max={MAX_CHECK_IN_TIER_WEIGHT} step={1 / CHECK_IN_WEIGHT_SCALE} required value={tier.weight} onChange={event => updateTier(tier.id, { weight: event.target.value })} />
            </div>
            <Button type="button" size="icon" variant="ghost" aria-label={t("删除第 {0} 档", [index + 1])} disabled={tiers.length === 1} onClick={() => setTiers(current => current.filter(row => row.id !== tier.id))}>
              <Trash2 className="h-4 w-4" />
            </Button>
          </div>)}
          <p className="text-xs text-muted-foreground">
            {t("先按权重抽取档位，再在该档位内随机抽取流量。权重相同的档位抽中概率相同。")}
          </p>
        </div>
        <div className="space-y-2">
          <Label htmlFor="traffic-check-in-validity">{t("奖励有效期")}</Label>
          <div className="flex items-center gap-2">
            <Select value={validity} onValueChange={(value: TrafficCheckInSettings["validity"]["kind"]) => setValidity(value)}>
              <SelectTrigger id="traffic-check-in-validity"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="cycle">{t("跟随套餐流量周期")}</SelectItem>
                <SelectItem value="months">{t("领取后固定月数")}</SelectItem>
              </SelectContent>
            </Select>
            {validity === "months" && <Input className="w-24" type="number" min={1} max={MAX_CHECK_IN_MONTHS} step={1} required aria-label={t("有效月数")} value={months} onChange={event => setMonths(event.target.value)} />}
          </div>
        </div>
      </fieldset>
      <DialogFooter>
        <Button type="button" variant="outline" disabled={pending} onClick={onClose}>{t("取消")}</Button>
        <Button type="submit" disabled={!parsed.success || pending}>{t(pending ? "保存中..." : "保存")}</Button>
      </DialogFooter>
    </form>
  );
}

export default function TrafficCheckInSettingsDialog({ onClose }: { onClose: () => void }) {
  const utils = trpc.useUtils();
  const settings = trpc.plans.trafficCheckInSettings.useQuery();
  const plans = trpc.plans.options.useQuery(undefined, { staleTime: 30_000 });
  const save = trpc.plans.setTrafficCheckInSettings.useMutation({
    onSuccess: value => {
      utils.plans.trafficCheckInSettings.setData(undefined, value);
      void utils.plans.trafficCheckInStatus.invalidate();
      toast.success(t("签到设置已保存"));
      onClose();
    },
    onError: error => toast.error(error.message),
  });
  return (
    <Dialog open onOpenChange={open => { if (!open && !save.isPending) onClose(); }}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t("签到设置")}</DialogTitle>
          <DialogDescription>{t("每个用户每天可签到一次，按北京时间计算。奖励发放至符合条件的有效流量套餐。")}</DialogDescription>
        </DialogHeader>
        {settings.isError || plans.isError ? (
          <Button variant="outline" onClick={() => { void settings.refetch(); void plans.refetch(); }}>{t("重试")}</Button>
        ) : settings.data && plans.data ? (
          <TrafficCheckInSettingsForm settings={settings.data} plans={plans.data.map((plan: PlanOption) => ({ id: Number(plan.id), name: plan.name }))}
            onClose={onClose} pending={save.isPending} onSave={value => save.mutate(value)} />
        ) : <DataSectionLoading label={t("正在加载")} />}
      </DialogContent>
    </Dialog>
  );
}
