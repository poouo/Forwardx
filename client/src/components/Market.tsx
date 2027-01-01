import { useState } from "react";
import { ArrowDownToLine, Check, Download, Eye, Loader2, Palette, Pencil, Plus, RefreshCw, Settings2, Trash2, type LucideIcon } from "lucide-react";
import { apps, type AppId } from "@shared/panelApps";
import { trpc } from "@/lib/trpc";
import { t } from "@/i18n";
import { toast } from "@/lib/localizedToast";
import { downloadBlobFile } from "@/lib/fileDownload";
import { Button } from "./ui/button";
import { Textarea } from "./ui/textarea";
import { Input } from "./ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "./ui/dialog";
import { useConfirmDialog } from "./ui/confirm-dialog";
import { screenshotDialogClass, ThemeScreenshot } from "./themes/ThemeScreenshot";

type Source = { id: string; name: string; url: string };
const blank = { name: "", url: "" };
function SourceManager({ sources, onPick }: { sources: Source[]; onPick: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const [batch, setBatch] = useState<string | null>(null);
  const [form, setForm] = useState<typeof blank & { id?: string }>(blank);
  const confirm = useConfirmDialog();
  const utils = trpc.useUtils();
  const afterSave = async () => {
    await utils.market.sources.invalidate();
    onPick("all");
    void utils.market.list.invalidate();
    setOpen(false);
    setBatch(null);
    setForm(blank);
  };
  const save = trpc.market.save.useMutation({ onSuccess: afterSave, onError: err => toast.error(err.message) });
  const remove = trpc.market.remove.useMutation({
    onSuccess: async (_, id) => {
      onPick("all");
      void utils.market.list.invalidate();
      if (form.id === id) setForm(blank);
      await utils.market.sources.invalidate();
    },
    onError: err => toast.error(err.message),
  });
  const addMany = trpc.market.addMany.useMutation({ onSuccess: afterSave, onError: err => toast.error(err.message) });
  const busy = save.isPending || remove.isPending || addMany.isPending;
  const submitBatch = () => {
    try {
      const items = (batch || "").trim().split(/\r?\n/).filter(line => line.trim()).map(line => {
        const parts = line.trim().split(/\s+/);
        const url = parts.pop()!;
        return { name: parts.join(" ") || new URL(url).host, url };
      });
      if (items.length) addMany.mutate(items);
    } catch { toast.error(t("市场地址无效")); }
  };
  return <>
    <Button variant="outline" onClick={() => setOpen(true)}><Settings2 />{t("管理市场")}</Button>
    <Dialog open={open} onOpenChange={value => { if (!busy) { setOpen(value); setForm(blank); setBatch(null); } }}>
      <DialogContent className="max-h-[88dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader><DialogTitle>{t("管理市场")}</DialogTitle>
          <DialogDescription>{t("添加公开的 JSON 目录链接。移除市场不会卸载已安装的内容。")}</DialogDescription>
        </DialogHeader>
        <div className="min-w-0 divide-y">
          {sources.map(item => <div key={item.id} className="flex min-w-0 items-center gap-1 py-3">
            <div className="min-w-0 flex-1"><div className="truncate text-sm font-medium">{item.id === "official" ? t("官方市场") + " · GitHub" : item.name}</div>
              <p className="truncate text-xs text-muted-foreground" title={item.url}>{item.url}</p>
            </div>
            {item.id !== "official" && <>
              <Button size="icon" variant="ghost" disabled={busy} aria-label={t("编辑") + " " + item.name} onClick={() => { setForm(item); setBatch(null); }}><Pencil /></Button>
              <Button size="icon" variant="ghost" disabled={busy} className="text-destructive" aria-label={t("移除市场") + " " + item.name} onClick={async () => {
                if (await confirm({ title: t("移除市场") + " · " + item.name, description: t("已安装的内容会保留。"), confirmText: t("移除市场"), tone: "destructive" })) remove.mutate(item.id);
              }}><Trash2 /></Button>
            </>}
          </div>)}
        </div>
        {!form.id && <div className="flex gap-2">
          <Button size="sm" variant={batch === null ? "default" : "outline"} onClick={() => setBatch(null)}>{t("单个添加")}</Button>
          <Button size="sm" variant={batch !== null ? "default" : "outline"} onClick={() => setBatch("")}>{t("批量添加")}</Button>
        </div>}
        {batch !== null ? <div className="grid gap-3">
          <p className="text-xs text-muted-foreground">{t("每行一个目录链接，可在链接前填写市场名称，以空格分隔。")}</p>
          <Textarea aria-label={t("目录链接")} rows={5} value={batch} onChange={e => setBatch(e.target.value)}
            placeholder={"A https://example.org/market.json\nB https://example.net/market.json"} />
          <Button className="justify-self-end" disabled={busy || !batch.trim()} onClick={submitBatch}><Plus />{t("添加市场")}</Button>
        </div> : <form className="grid gap-3" onSubmit={e => { e.preventDefault(); if (!busy) save.mutate(form); }}>
          <Input aria-label={t("市场名称")} placeholder={t("市场名称")} required maxLength={48} value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} />
          <Input aria-label={t("目录链接")} type="url" placeholder="https://example.com/market.json" required maxLength={2048} value={form.url} onChange={e => setForm({ ...form, url: e.target.value })} />
          <div className="flex justify-end gap-2">
            {form.id && <Button type="button" variant="outline" onClick={() => setForm(blank)}>{t("取消")}</Button>}
            <Button disabled={busy || !form.name.trim() || !form.url.trim()}>{form.id ? <Check /> : <Plus />}{form.id ? t("保存") : t("添加市场")}</Button>
          </div>
        </form>}
      </DialogContent>
    </Dialog>
  </>;
}

export default function Market({ icons }: { icons: Record<AppId, LucideIcon> }) {
  const [source, setSource] = useState("all");
  const [kind, setKind] = useState<"module" | "theme">("module");
  const [search, setSearch] = useState("");
  const utils = trpc.useUtils();
  const confirm = useConfirmDialog();
  const sources = trpc.market.sources.useQuery();
  const list = trpc.market.list.useQuery(source, { retry: false, refetchOnWindowFocus: false });
  const modules = trpc.apps.list.useQuery(undefined, { retry: false, enabled: kind === "module" });
  const themes = trpc.themes.list.useQuery(undefined, { enabled: kind === "theme" });
  const onError = (err: { message: string }) => { toast.error(err.message); };
  const refresh = trpc.market.refresh.useMutation({ onError, onSuccess: (data, id) => { utils.market.list.setData(id, data); } });
  const install = trpc.apps.change.useMutation({
    onError, onSuccess: async () => {
      await Promise.all([utils.apps.list.invalidate(), utils.system.publicInfo.invalidate(), utils.system.getSettings.invalidate()]);
      toast.success(t("应用状态已更新"));
    },
  });
  const installTheme = trpc.market.installTheme.useMutation({
    onError, onSuccess: async () => {
      await utils.themes.list.invalidate();
      toast.success(t("主题已安装，可点击应用主题启用"));
    },
  });
  const preview = trpc.market.preview.useMutation({ onError, gcTime: 0 });
  const download = trpc.market.download.useMutation({
    onError, gcTime: 0,
    onSuccess: ({ filename, data }) => {
      const bytes = Uint8Array.from(atob(data), char => char.charCodeAt(0));
      downloadBlobFile(filename, new Blob([bytes], { type: "application/octet-stream" }));
    },
  });
  const busy = refresh.isPending || install.isPending || installTheme.isPending || download.isPending || preview.isPending;
  const match = (text: string) => text.toLowerCase().includes(search.trim().toLowerCase());
  const groups = list.data ?? [];
  const moduleItems = groups.flatMap(group => group.modules);
  const themeItems = groups.flatMap(group => group.themes);
  const filteredModules = moduleItems.filter(({ id, origin }) => match(id + " " + t(apps[id].name) + " " + origin));
  const filteredThemes = themeItems.filter(theme => match(theme.name + " " + theme.author + " " + theme.id + " " + theme.origin));
  const error = list.error || (kind === "module" ? modules.error : themes.error);
  const workingId = install.variables?.id;
  const theme = preview.data;
  return <div className="space-y-4">
    <div className="flex flex-wrap items-center gap-2">
      <Select value={source} onValueChange={setSource} disabled={busy}>
        <SelectTrigger className="min-w-0 flex-1 sm:max-w-64" aria-label={t("下载源")}><SelectValue /></SelectTrigger>
        <SelectContent><SelectItem value="all">{t("全部市场")}</SelectItem>{(sources.data ?? [{ id: "official", name: "官方市场" }]).map(item => <SelectItem value={item.id} key={item.id}>
          {item.id === "official" ? t("官方市场") + " · GitHub" : t("第三方") + " · " + item.name}
        </SelectItem>)}</SelectContent>
      </Select>
      <Button variant="outline" size="icon" aria-label={t("刷新市场")} disabled={busy || list.isFetching} onClick={() => refresh.mutate(source)}><RefreshCw className={refresh.isPending ? "animate-spin" : ""} /></Button>
      <SourceManager sources={sources.data ?? []} onPick={setSource} />
      <Input className="w-full sm:ml-auto sm:w-52" value={search} onChange={e => setSearch(e.target.value)} placeholder={t("搜索模块或主题")} />
    </div>
    <div className="flex flex-wrap items-center gap-2">
      {(["module", "theme"] as const).map(key => <Button key={key} size="sm" variant={key === kind ? "default" : "outline"} aria-pressed={key === kind} onClick={() => setKind(key)}>
        {key === "module" ? t("应用模块") : t("主题")}{list.data && " · " + (key === "module" ? moduleItems.length : themeItems.length)}
      </Button>)}
      {groups.some(group => group.fallback) && <span className="text-xs text-muted-foreground">{t("官方目录暂不可用，已使用随面板提供的目录。")}</span>}
    </div>
    {groups.map(group => group.error && <p key={group.id} role="alert" className="break-words text-xs text-destructive">
      {sources.data?.find(s => s.id === group.id)?.name} · {group.error}
    </p>)}
    {sources.error && <p role="alert">{sources.error.message}</p>}
    {error ? <p role="alert" className="text-sm">{error.message} <Button variant="outline" onClick={() => {
      void list.refetch(); if (kind === "module") void modules.refetch(); else void themes.refetch();
    }}>{t("重试")}</Button></p> : !list.data ? <Loader2 className="mx-auto my-12 animate-spin" /> :
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {kind === "module" ? filteredModules.map(({ id, version, compatible, localFallback, origin, selection }) => {
          const item = apps[id];
          const Icon = icons[id];
          const pack = modules.data?.packages.find(p => p.id === id);
          const installed = modules.data?.installed.includes(id) && pack?.available;
          const needs = item.requires && !modules.data?.enabled.includes(item.requires) ? item.requires : undefined;
          return <section key={selection.source + id} className="flex min-w-0 flex-col gap-3 rounded-xl border bg-card p-4">
            <div className="flex items-center gap-3">
              <div className="rounded-xl bg-primary/10 p-3 text-primary"><Icon size={21} /></div>
              <div><h2 className="font-semibold">{t(item.name)}</h2><p className="text-xs text-muted-foreground">v{version}</p></div>
            </div>
            <Origin name={origin} official={selection.source === "official"} installedFrom={installed ? pack?.origin : null} />
            <p className="flex-1 text-sm text-muted-foreground">{t(item.description)}</p>
            {!compatible ? <p className="text-xs text-muted-foreground">{t("与当前构建不匹配")}</p> : needs && !installed && <p className="text-xs text-muted-foreground">{t("请先安装并启用") + t(apps[needs].name)}</p>}
            <div className="flex items-center gap-2">
              <Button size="sm" disabled={busy || !modules.data || installed || !!needs || !compatible} onClick={() => install.mutate({ id, action: "install", market: selection })}>
                {install.isPending && workingId === id && install.variables?.market?.source === selection.source ? <Loader2 className="animate-spin" /> : installed ? <Check /> : <Download />}
                {installed ? t("已安装") : localFallback ? t("从本机安装") : t("下载并安装")}
              </Button>
              <Button className="ml-auto" size="icon" variant="ghost" title={t("下载离线包")} aria-label={t("下载离线包") + " " + t(item.name)} disabled={busy || !compatible} onClick={() => download.mutate({ ...selection, kind: "module", id })}><ArrowDownToLine /></Button>
            </div>
          </section>;
        }) : filteredThemes.map(item => {
          const installed = themes.data?.themes.find(theme => theme.id === item.id);
          const active = themes.data?.active.id === item.id;
          const update = installed && item.version.localeCompare(installed.version, "en", { numeric: true }) > 0;
          const { selection, origin } = item;
          const official = selection.source === "official";
          return <section key={selection.source + item.id} className="flex min-w-0 flex-col gap-3 rounded-xl border bg-card p-4">
            <div className="flex items-center gap-3">
              <div className="rounded-xl bg-primary/10 p-3 text-primary"><Palette size={21} /></div>
              <div className="min-w-0"><h2 className="truncate font-semibold">{item.name}</h2><p className="truncate text-xs text-muted-foreground">{item.author} · v{item.version}</p></div>
            </div>
            <Origin name={origin} official={official} installedFrom={themes.data?.origins[item.id]} />
            <p className="line-clamp-3 flex-1 break-words text-sm text-muted-foreground">{official ? t(item.description) : item.description}</p>
            {active && update && <p className="text-xs text-muted-foreground">{t("切换到其他主题后可更新")}</p>}
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" disabled={busy || !themes.data || !!installed && (!update || active)} onClick={async () => {
                if ((installed || !official) && !await confirm({ title: (installed ? t("更新主题") : t("下载并安装")) + " · " + item.name,
                  description: (installed && themes.data?.origins[item.id] && themes.data.origins[item.id] !== origin ? themes.data.origins[item.id] + " → " : "") + origin + " · " + item.id + " · v" + item.version + (installed ? " · " + t("将替换同 ID 的主题包，保留已有主题配置。") : ""),
                  confirmText: installed ? t("更新主题") : t("下载并安装") })) return;
                installTheme.mutate({ ...selection, id: item.id, replace: !!installed });
              }}>{installTheme.isPending && installTheme.variables.id === item.id && installTheme.variables.source === selection.source ? <Loader2 className="animate-spin" /> : installed && !update ? <Check /> : <Download />}
                {update ? t("更新主题") : installed ? t("已安装") : t("下载并安装")}</Button>
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => preview.mutate({ ...selection, id: item.id })}><Eye />{t("预览")}</Button>
              <Button className="ml-auto" variant="ghost" size="icon" title={t("下载主题包")} aria-label={t("下载主题包") + " " + item.name} disabled={busy} onClick={() => download.mutate({ ...selection, kind: "theme", id: item.id })}><ArrowDownToLine /></Button>
            </div>
          </section>;
        })}
        {!(kind === "module" ? filteredModules : filteredThemes).length && <p className="text-sm text-muted-foreground">{t("没有匹配的项目")}</p>}
      </div>}
    <Dialog open={!!theme} onOpenChange={open => { if (!open) preview.reset(); }}>
      <DialogContent className={screenshotDialogClass}>
        <DialogHeader><DialogTitle>{t("主题预览")} · {theme?.manifest.name}</DialogTitle><DialogDescription>{t("截图展示主题原貌，个性化设置以实际应用为准。")}</DialogDescription></DialogHeader>
        {theme && <ThemeScreenshot viewer name={theme.manifest.name} revision={theme.revision} previewUrl={theme.previewUrl} />}
      </DialogContent>
    </Dialog>
  </div>;
}

function Origin({ name, official, installedFrom }: { name: string; official: boolean; installedFrom?: string | null }) {
  return <div className="grid min-w-0 gap-1 text-xs text-muted-foreground">
    <div className="flex min-w-0 items-center gap-1.5">
      <span className={official ? "size-1.5 shrink-0 rounded-full bg-primary" : "size-1.5 shrink-0 rounded-full bg-amber-500"} />
      <span className="truncate" title={name}>{official ? t("官方市场 · GitHub") : t("第三方") + " · " + name}</span>
    </div>
    {installedFrom && installedFrom !== name && <span className="truncate" title={installedFrom}>{t("安装来源")} · {t(installedFrom)}</span>}
  </div>;
}
