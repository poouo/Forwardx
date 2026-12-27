import { useState } from "react";
import { useLocation } from "wouter";
import { ArrowUpRight, CreditCard, Gauge, Globe2, Handshake, LifeBuoy, Megaphone, Package, Send, Download, Loader2, Trash2 } from "lucide-react";
import { apps, maxAppBytes, type AppId } from "@shared/panelApps";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useConfirmDialog } from "@/components/ui/confirm-dialog";
import { toast } from "@/lib/localizedToast";
import { t } from "@/i18n";

const icons = { commerce: Package, payments: CreditCard, operations: Gauge, tickets: LifeBuoy, announcements: Megaphone, affiliates: Handshake, lookingGlass: Globe2, messaging: Send };

export default function Apps() {
  const [, navigate] = useLocation();
  const [installedOnly, setInstalledOnly] = useState(false);
  const [source, setSource] = useState("release");
  const confirm = useConfirmDialog();
  const utils = trpc.useUtils();
  const list = trpc.apps.list.useQuery(undefined, { retry: false });
  const change = trpc.apps.change.useMutation({
    onSuccess: async () => {
      await Promise.all([utils.system.publicInfo.invalidate(), utils.apps.list.invalidate(), utils.system.getSettings.invalidate()]);
      toast.success(t("应用状态已更新"));
    },
    onError: err => toast.error(err.message),
  });
  const busy = change.isPending;
  async function install(id: AppId, file?: File) {
    try {
      let data: string | undefined;
      if (file) {
        if (file.size > maxAppBytes) throw new Error(t("应用包过大"));
        data = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onerror = () => reject(new Error(t("无法读取应用包")));
          reader.onload = () => resolve(String(reader.result).split(",")[1]);
          reader.readAsDataURL(file);
        });
      }
      change.mutate({ id, action: "install", data, local: !file && source === "local" });
    } catch (error) { toast.error((error as Error).message); }
  }
  if (list.error) return <p role="alert">{list.error.message}</p>;
  if (!list.data) return <Loader2 className="mx-auto my-12 animate-spin" />;
  const { installed, enabled, packages, legacy } = list.data;
  async function remove(id: AppId) {
    const dependents = installed.filter(other => apps[other].requires === id);
    if (dependents.length) {
      toast.error(t("请先删除依赖此模块的应用") + " " + dependents.map(other => t(apps[other].name)).join(", "));
      return;
    }
    if (await confirm({
      title: t("删除模块“{0}”？", [t(apps[id].name)]),
      description: t("删除后所有用户将无法使用此模块。配置和业务数据会保留，重新安装后可继续使用。"),
      confirmText: t("确认删除"),
      tone: "destructive",
    })) change.mutate({ id, action: "uninstall" });
  }
  const hasOffline = packages.every(pack => pack.offline);
  return <div className="space-y-6">
    <header className="space-y-2">
      <h1 className="text-2xl font-bold tracking-tight">{t("应用中心")}</h1>
      <p className="text-sm text-muted-foreground">{legacy ? t("已保留升级前的功能和设置。") : t("按需安装官方应用。停用和卸载均保留业务数据。")}</p>
    </header>
    <div className="flex flex-wrap items-center gap-2">
      <Button variant={!installedOnly ? "default" : "outline"} onClick={() => setInstalledOnly(false)}>{t("全部应用")}</Button>
      <Button variant={installedOnly ? "default" : "outline"} onClick={() => setInstalledOnly(true)}>{t("已安装")} · {installed.length}</Button>
      {(!installedOnly || packages.some(p => installed.includes(p.id) && !p.available)) && (
        <Select value={source} onValueChange={setSource} disabled={busy}>
          <SelectTrigger className="ml-auto w-full sm:w-52" aria-label={t("下载源")}><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="release">GitHub Releases</SelectItem>
            {hasOffline && <SelectItem value="local">{t("本机离线源")}</SelectItem>}
          </SelectContent>
        </Select>
      )}
    </div>
    <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
      {packages.filter(p => !installedOnly || installed.includes(p.id)).map(pack => {
        const id = pack.id;
        const item = apps[id];
        const Icon = icons[id];
        const active = enabled.includes(id);
        const present = installed.includes(id) && pack.available;
        const needs = item.requires && !enabled.includes(item.requires) ? apps[item.requires].name : null;
        return <section key={id} className="flex flex-col gap-4 rounded-xl border bg-card p-5">
          <div className="flex items-center gap-3">
            <div className="rounded-xl bg-primary/10 p-3 text-primary"><Icon size={21} /></div>
            <div><h2 className="font-semibold">{t(item.name)}</h2>
              <span className="text-xs text-muted-foreground">{pack.bytes > 1048576 ? (pack.bytes / 1048576).toFixed(1) + " MB" : Math.ceil(pack.bytes / 1024) + " KB"} · {!pack.available && installed.includes(id) ? t("需要重新下载") : active ? t("已启用") : present ? t("已停用") : t("未安装")}</span>
            </div>
          </div>
          <p className="flex-1 text-sm text-muted-foreground">{t(item.description)}</p>
          {needs && <p className="text-xs text-muted-foreground">{t("请先安装并启用")} {t(needs)}</p>}
          <div className="flex flex-wrap items-center gap-2">
            {active && present && <Button size="sm" variant="outline" onClick={() => navigate(item.paths[0])}>{t("打开")}<ArrowUpRight size={14} /></Button>}
            {present ? <>
              <Button size="sm" variant="outline" disabled={busy || !!needs} onClick={() => change.mutate({ id, action: active ? "disable" : "enable" })}>{active ? t("停用") : t("启用")}</Button>
            </> : <>
              <Button size="sm" disabled={busy || !!needs} onClick={() => void install(id)}><Download size={14} />{t("下载并安装")}</Button>
              <label className="cursor-pointer text-xs text-muted-foreground hover:text-foreground">{t("导入离线包")}
                <input className="sr-only" type="file" accept=".fxmod" disabled={busy || !!needs} onChange={e => {
                  const file = e.target.files?.[0]; e.target.value = ""; if (file) void install(id, file);
                }} />
              </label>
            </>}
            {installed.includes(id) && (
              <Button size="sm" variant="ghost" className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                disabled={busy} onClick={() => void remove(id)}><Trash2 size={14} />{t("删除模块")}</Button>
            )}
          </div>
        </section>;
      })}
    </div>
    {installedOnly && !installed.length && <p className="text-sm text-muted-foreground">{t("暂未安装应用")}</p>}
    <p className="text-xs text-muted-foreground">{t("离线包必须与当前面板构建匹配。停用支付后，已有订单仍可结算。")}</p>
  </div>;
}
