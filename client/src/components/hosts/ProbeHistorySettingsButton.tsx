import { useState } from "react";
import { Archive, Check, Database, Layers3, Settings2, TrendingUp } from "lucide-react";
import { t } from "@/i18n";
import { trpc } from "@/lib/trpc";
import { toast } from "@/lib/localizedToast";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { ProbeHistorySettings } from "@shared/probeHistory";

const choices = [
  { value: "raw", icon: Database, title: "原始数据", hint: "逐条保存每次上报，查询无需解压。" },
  { value: "lossless", icon: Archive, title: "无损压缩", hint: "按小时分块，完整保留每次探测的时间和结果。" },
  { value: "lossy", icon: TrendingUp, title: "有损压缩", hint: "平稳时段每 5 分钟汇总一次。超时、丢包、波动或中断前后各至少 5 分钟保留原始精度。" },
  { value: "deep", icon: Layers3, title: "深度压缩", hint: "平稳时段按 5 分钟汇总，再按最长 4 小时分块压缩。异常前后至少 5 分钟保留原始精度，归档时更耗 CPU。" },
] as const;

export function ProbeHistorySettingsButton() {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<ProbeHistorySettings>();
  const utils = trpc.useUtils();
  const settings = trpc.hosts.probeHistorySettings.useQuery(undefined, { enabled: open, refetchOnWindowFocus: false });
  const save = trpc.hosts.updateProbeHistorySettings.useMutation({
    onSuccess(value) {
      utils.hosts.probeHistorySettings.setData(undefined, value);
      void utils.hosts.probeServiceSeries.invalidate();
      void utils.hosts.availabilityHistory.invalidate();
      setOpen(false);
      toast.success(t("监测设置已保存"));
    },
    onError: error => toast.error(error.message),
  });
  const value = draft ?? settings.data;
  return <>
    <Button variant="outline" className="gap-2" onClick={() => { setDraft(undefined); setOpen(true); }}>
      <Settings2 className="h-4 w-4" />{t("设置")}
    </Button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("监测存储设置")}</DialogTitle>
          <DialogDescription>{t("存储方式适用于所有服务探针。保留天数同时适用于主机在线稳定性。")}</DialogDescription>
        </DialogHeader>
        {settings.isError ? <Button variant="outline" onClick={() => void settings.refetch()}>{t("重试")}</Button>
          : !value ? <p className="text-sm text-muted-foreground">{t("加载中")}</p>
          : <>
            <fieldset disabled={save.isPending} className="min-w-0 space-y-2">
              <legend className="mb-2 text-sm font-medium">{t("存储精度")}</legend>
              {choices.map(({ value: mode, title, hint, icon: Icon }) => {
                const selected = mode === value.precision;
                return <label key={mode} className={cn("flex cursor-pointer items-start gap-3 rounded-xl border p-3 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
                  selected ? "border-primary/60 bg-primary/5" : "border-border/70 hover:bg-muted/40")}>
                  <input type="radio" name="probe-storage" className="sr-only" checked={selected} onChange={() => setDraft({ ...value, precision: mode })} />
                  <Icon className={cn("mt-0.5 h-4 w-4 shrink-0", selected ? "text-primary" : "text-muted-foreground")} />
                  <span className="min-w-0 flex-1 text-sm font-medium">{t(title)}
                    <span className="mt-0.5 block text-xs font-normal leading-5 text-muted-foreground">{t(hint)}</span>
                  </span>
                  <span className={cn("mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-full border", selected && "border-primary bg-primary text-primary-foreground")}>
                    {selected && <Check className="h-3 w-3" />}
                  </span>
                </label>;
              })}
            </fieldset>
            <div className="flex items-center justify-between gap-3">
              <label htmlFor="probe-retention" className="text-sm font-medium">{t("保留天数")}</label>
              <Select disabled={save.isPending} value={String(value.retentionDays)} onValueChange={days => setDraft({ ...value, retentionDays: Number(days) })}>
                <SelectTrigger id="probe-retention" className="w-32"><SelectValue /></SelectTrigger>
                <SelectContent className="max-h-64">
                  {Array.from({ length: 88 }, (_, i) => <SelectItem key={i} value={String(i + 3)}>{i + 3} {t("天")}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1 text-xs leading-5 text-muted-foreground">
              <p>{t("最近 24 小时保留原始数据。压缩在后台分批进行，已归档数据维持原精度。")}</p>
              {(value.precision === "lossy" || value.precision === "deep") && <p className="text-amber-700 dark:text-amber-400">{t("未归档的旧记录也会按此方式处理，合并后无法恢复逐次时间。")}</p>}
              {settings.data && value.retentionDays < settings.data.retentionDays && <p className="text-destructive">{t("缩短保留天数会清理超期记录，清理后无法恢复。")}</p>}
            </div>
            <DialogFooter>
              <Button variant="outline" disabled={save.isPending} onClick={() => setOpen(false)}>{t("取消")}</Button>
              <Button disabled={save.isPending || !draft || settings.isFetching} onClick={() => save.mutate(value)}>{t(save.isPending ? "保存中..." : "保存设置")}</Button>
            </DialogFooter>
          </>}
      </DialogContent>
    </Dialog>
  </>;
}
