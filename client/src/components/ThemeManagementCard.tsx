import { useLayoutEffect, useRef, useState } from "react";
import { CheckCircle2, Download, Loader2, Eye, RotateCcw, Trash2, Upload, Settings2 } from "lucide-react";
import { trpc } from "@/lib/trpc";
import { t } from "@/i18n";
import { toast } from "@/lib/localizedToast";
import { downloadBlobFile } from "@/lib/fileDownload";
import ThemeFieldReference from "./themes/ThemeFieldReference";
import { getPersonalizationThemePreset } from "@shared/personalization";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";
import { screenshotDialogClass, ThemeScreenshot } from "./themes/ThemeScreenshot";
import ThemeEditor, { ThemeEditorHeader } from "./themes/ThemeEditor";
import { CLASSIC_THEME, type ThemeSummary, THEME_LIMITS } from "@shared/themes";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Badge } from "./ui/badge";


export default function ThemeManagementCard() {
  const utils = trpc.useUtils();
  const list = trpc.themes.list.useQuery();
  const input = useRef<HTMLInputElement>(null);
  const [panel, setPanel] = useState<{ mode: "preview" | "edit" | "remove"; theme: ThemeSummary }>();
  const returnTo = useRef<{ id: string; top: number } | null>(null);
  const editing = panel?.mode === "edit";
  useLayoutEffect(() => {
    if (!returnTo.current) return;
    window.scrollTo({ top: editing ? 0 : returnTo.current.top, behavior: "instant" });
    if (editing) {
      document.getElementById("theme-configuration")?.focus({ preventScroll: true });
    } else {
      document.getElementById(`configure-theme-${returnTo.current.id}`)?.focus({ preventScroll: true });
      returnTo.current = null;
    }
  }, [editing]);
  const [importing, setImporting] = useState(false);
  const [clearSettings, setClearSettings] = useState(false);
  const preferences = trpc.themes.preferences.useQuery({ id: panel?.theme.id ?? "" }, {
    enabled: editing, gcTime: 0, retry: false, refetchOnWindowFocus: false,
  });
  const [replace, setReplace] = useState(false);
  const [reading, setReading] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [importUrl, setImportUrl] = useState("");
  const refresh = () => Promise.all([utils.themes.list.invalidate(), utils.system.publicInfo.invalidate(), utils.system.getSettings.invalidate()]);
  const activate = trpc.themes.activate.useMutation({
    onSuccess: async () => { await refresh(); setPanel(undefined); toast.success(t("全站主题已切换")); },
    onError: error => toast.error(error.message),
  });
  const install = trpc.themes.install.useMutation({
    onSuccess: async () => { await utils.themes.list.invalidate(); setImporting(false); setReplace(false); setPanel(undefined); toast.success(t("主题已安装，可点击应用主题启用")); },
    onError: error => toast.error(error.message),
  });
  const importLink = trpc.themes.importUrl.useMutation({
    onSuccess: async () => { setImportUrl(""); await utils.themes.list.invalidate(); setImporting(false); setReplace(false); setPanel(undefined); toast.success(t("主题已安装，可点击应用主题启用")); },
    onError: error => toast.error(error.message),
  });
  const remove = trpc.themes.remove.useMutation({
    onSuccess: async () => { await refresh(); setPanel(undefined); toast.success(t("主题已删除")); },
    onError: error => toast.error(error.message),
  });
  const busy = downloading || reading || install.isPending || importLink.isPending || activate.isPending || remove.isPending;

  async function upload(file: File | undefined) {
    if (!file) return;
    if (file.size > THEME_LIMITS.archiveBytes) { toast.error(t("请选择不超过 {0}MB 的主题压缩包", [THEME_LIMITS.archiveBytes / 1024 ** 2])); return; }
    setReading(true);
    try {
      const encoded = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
        reader.onerror = () => reject(new Error(t("主题文件读取失败")));
        reader.readAsDataURL(file);
      });
      await install.mutateAsync({ archiveBase64: encoded, replace });
    } catch (error) {
      // The mutation reports API errors; file reader errors need their own feedback.
      if (!(error && typeof error === "object" && "data" in error)) toast.error(error instanceof Error ? error.message : t("主题文件读取失败"));
    } finally { setReading(false); }
  }

  async function downloadTemplate() {
    setDownloading(true);
    try {
      const result = await utils.themes.template.fetch({ base: list.data?.active.base || "teal" });
      const bytes = Uint8Array.from(atob(result.archiveBase64), character => character.charCodeAt(0));
      downloadBlobFile(result.filename, new Blob([bytes], { type: "application/zip" }));
    } catch (error) { toast.error(error instanceof Error ? error.message : t("下载失败")); }
    finally { setDownloading(false); }
  }


  if (list.error && !list.data) return <p role="alert">{list.error.message} <Button variant="outline" onClick={() => list.refetch()}>{t("重试")}</Button></p>;
  if (!list.data) return <Loader2 className="mx-auto my-12 animate-spin" />;
  const { active, themes, origins } = list.data;
  const current = panel?.theme.id === active.id;
  const loading = preferences.error ? <p role="alert">{preferences.error.message} <Button variant="outline" onClick={() => preferences.refetch()}>{t("重试")}</Button></p>
    : <Loader2 className="mx-auto my-12 animate-spin" />;
  if (panel?.mode === "edit") {
    const close = () => setPanel(undefined);
    return <section id="theme-configuration" key="editor" tabIndex={-1} aria-label={t("主题配置")} className="outline-none">
      {preferences.data
        ? <ThemeEditor key={panel.theme.id} preferences={preferences.data} previewUrl={list.data?.previews?.[panel.theme.id]} close={close} />
        : <div className="space-y-4"><ThemeEditorHeader theme={panel.theme} onBack={close} />{loading}</div>}
    </section>;
  }

  return <div id="theme-management" className="space-y-5">
    <div className="flex flex-wrap items-center gap-2">
      <span className="mr-auto text-sm text-muted-foreground">{t("当前主题")} · <b className="break-all font-medium text-foreground">{active.name}</b></span>
      {!active.builtin && <Button variant="outline" size="sm" disabled={busy} onClick={() => activate.mutate({ id: CLASSIC_THEME.id })}>
        <RotateCcw />{t("恢复默认主题")}</Button>}
      <Button size="sm" onClick={() => setImporting(true)} disabled={busy}><Upload />{t("导入主题")}</Button>
    </div>
    <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
      {themes.map(theme => {
        const live = theme.id === active.id;
        const name = theme.builtin ? t(theme.name) : theme.name;
        const description = theme.builtin ? t(theme.description) : theme.description;
        const show = (mode: "preview" | "edit" | "remove") => {
          if (mode === "edit") returnTo.current = { id: theme.id, top: window.scrollY };
          setClearSettings(false);
          setPanel({ mode, theme });
        };
        return <section key={theme.id} className={"flex min-w-0 flex-col gap-3 rounded-2xl border bg-card p-4 " + (live ? "border-primary/50" : "border-border/60")}>
          <button className="group relative block w-full overflow-hidden rounded-xl text-left" onClick={() => show("preview")} aria-label={t("主题预览") + " " + name}>
            <ThemeScreenshot name={name} revision={theme.revision} previewUrl={list.data?.previews?.[theme.id]} />
            <span className="absolute inset-0 grid place-items-center bg-black/25 text-white opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"><Eye /></span>
          </button>
          <div className="flex items-center gap-2">
            <h2 className="min-w-0 flex-1 truncate font-semibold" title={name}>{name}</h2>
            <Badge variant={live ? "default" : "secondary"}>{live && <CheckCircle2 className="mr-1 size-3" />}{live ? t("使用中") : theme.builtin ? t("内置") : t("已安装")}</Badge>
          </div>
          <div className="truncate text-xs text-muted-foreground">{theme.author || t("自定义")} · v{theme.version}{theme.builtin && " · " + t(getPersonalizationThemePreset(theme.base).name)}</div>
          <p className="truncate text-xs text-muted-foreground" title={origins[theme.id] ?? undefined}>{t("来源")} · {theme.builtin ? t("内置") : t(origins[theme.id] || "历史安装")}</p>
          <p className="line-clamp-2 flex-1 break-words text-sm text-muted-foreground" title={description}>{theme.id.startsWith("forwardx-") ? t(description) : description}</p>
          <div className="flex flex-wrap items-center gap-1.5">
            {!live && <Button size="sm" disabled={busy} onClick={() => activate.mutate({ id: theme.id })}>{t("应用主题")}</Button>}
            <Button id={`configure-theme-${theme.id}`} size="sm" variant={live ? "default" : "outline"} disabled={busy} onClick={() => show("edit")}><Settings2 />{t("配置")}</Button>
            <Button size="sm" variant="ghost" className="px-2" onClick={() => show("preview")}>{t("预览")}</Button>
            {!theme.builtin && <Button className="ml-auto size-8 p-0 text-destructive" variant="ghost" title={t("卸载主题")} aria-label={t("卸载主题") + " " + name} disabled={busy} onClick={() => show("remove")}><Trash2 /></Button>}
          </div>
        </section>;
      })}
    </div>
    <details className="text-sm text-muted-foreground">
      <summary className="cursor-pointer">{t("主题开发与恢复")}</summary>
      <div className="my-3 flex flex-wrap gap-2">
        <Button variant="outline" disabled={busy} onClick={downloadTemplate}><Download />{t("下载开发模板")}</Button>
        <ThemeFieldReference />
      </div>
      <p className="text-xs">{t("主题异常时，在面板地址后加 ?themeSafe=1 可进入安全模式，再恢复默认主题。开发接口与规范见教程「主题开发与接口」。")}</p>
    </details>
    <Dialog open={importing} onOpenChange={open => { if (!busy) { setImporting(open); setReplace(false); setImportUrl(""); } }}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader><DialogTitle>{t("导入主题")}</DialogTitle><DialogDescription>{t("安装后可先预览，再应用到全站。")}</DialogDescription></DialogHeader>
        <div>
          <Button type="button" variant="outline" disabled={busy} onClick={() => input.current?.click()}>{busy ? <Loader2 className="animate-spin" /> : <Upload />}{t("上传主题压缩包")}</Button>
        <input ref={input} type="file" accept=".zip,.rar,.tar,.tar.gz,.tgz,application/zip,application/vnd.rar,application/gzip,application/x-tar" className="hidden" aria-label={t("上传主题压缩包")} onChange={event => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ""; void upload(file); }} />
      </div>
      <form className="flex flex-col gap-2 sm:flex-row" onSubmit={event => { event.preventDefault(); if (!busy && importUrl.trim()) importLink.mutate({ url: importUrl.trim(), replace }); }}>
        <Input type="url" value={importUrl} onChange={event => setImportUrl(event.target.value)} placeholder={t("主题压缩包直链（HTTP/HTTPS）")} aria-label={t("主题压缩包直链（HTTP/HTTPS）")} disabled={busy} maxLength={2048} required />
        <Button type="submit" variant="outline" className="shrink-0 gap-2" disabled={busy || !list.data || !importUrl.trim()}>{importLink.isPending && <Loader2 className="h-4 w-4 animate-spin" />}{t("从链接导入")}</Button>
      </form>
      <label className="flex items-center gap-2 text-sm text-muted-foreground"><input type="checkbox" checked={replace} disabled={busy} onChange={event => setReplace(event.target.checked)} />{t("替换相同 ID 的已安装主题（需先停用）")}</label>
      <p className="text-xs leading-5 text-muted-foreground">{t("支持 ZIP、RAR、TAR、TAR.GZ、TGZ，最大 {0}MB，单个图片或字体不超过 {1}MB；根目录需包含 theme.json 和样式表，安装后不会自动启用。", [THEME_LIMITS.archiveBytes / 1024 ** 2, THEME_LIMITS.fileBytes / 1024 ** 2])}</p>

      </DialogContent>
    </Dialog>
    <Dialog open={!!panel} onOpenChange={open => { if (!open && !busy) setPanel(undefined); }}>
      <DialogContent className={panel?.mode === "preview" ? screenshotDialogClass : ""}>
        <DialogHeader>
          <DialogTitle className="break-all pr-8">{panel?.mode === "remove" ? t("卸载主题") : t("主题预览")} · {panel?.theme.name}</DialogTitle>
          <DialogDescription>{panel?.mode === "remove" ? t("默认保留配置，重新安装可恢复。") : t("截图展示主题原貌，个性化设置以实际应用为准。")}</DialogDescription>
        </DialogHeader>
        {panel?.mode === "remove" ? <>
          {current && <p className="text-sm">{t("卸载后会自动切回经典主题。")}</p>}
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={clearSettings} onChange={e => setClearSettings(e.target.checked)} />{t("同时删除此主题的配置和上传的背景")}</label>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPanel(undefined)}>{t("取消")}</Button>
            <Button variant="destructive" disabled={busy} onClick={() => remove.mutate({ id: panel.theme.id, clearSettings, restoreClassic: current })}>{t("确认删除")}</Button>
          </DialogFooter>
        </> : panel && <>
          <ThemeScreenshot viewer name={panel.theme.name} revision={panel.theme.revision} previewUrl={list.data.previews?.[panel.theme.id]} />
          <DialogFooter>
            <Button variant="outline" onClick={() => setPanel(undefined)}>{t("关闭")}</Button>
            {!current && <Button disabled={busy} onClick={() => activate.mutate({ id: panel.theme.id })}>{t("应用主题")}</Button>}
          </DialogFooter>
        </>}
      </DialogContent>
    </Dialog>
  </div>;
}
