import { useRef, useState, type ReactNode } from "react";
import { ArrowLeft, Maximize2, Trash2, Globe, ExternalLink, RefreshCw, Upload, Loader2, Palette, Image as ImageIcon } from "lucide-react";
import type { ThemeLayout, ThemeDefinition, ThemeSummary } from "@shared/themes";
import { PERSONALIZATION_THEME_PRESETS } from "@shared/personalization";
import { screenshotDialogClass, ThemeScreenshot } from "./ThemeScreenshot";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "../ui/dialog";
import { t as translateText } from "@/i18n";
import { Button } from "@/components/ui/button";
import { useConfirmDialog } from "@/components/ui/confirm-dialog";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { trpc } from "@/lib/trpc";
import { compressImageFile, imageDataUrlSize } from "@/lib/imageUpload";
import { cn } from "@/lib/utils";
import { toast } from "@/lib/localizedToast";
import { BUILTIN_WALLPAPERS, DEFAULT_PERSONALIZATION_BACKGROUND, clampBackgroundBlur, clampBackgroundOpacity, type PersonalizationBackgroundConfig, type PersonalizationBackgroundImage, type PersonalizationBackgroundUrlType } from "@shared/personalization";
function formatBytes(bytes: number) {
  const value = Number(bytes || 0);
  if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`;
  if (value >= 1024) return `${Math.round(value / 1024)} KB`;
  return `${Math.max(0, value)} B`;
}

function normalizePersonalizationBackgroundConfig(value: any): PersonalizationBackgroundConfig {
  const source = value && typeof value === "object" ? value : {};
  const normalizedSource = source.source === "theme" || source.source === "builtin" || source.source === "upload" || source.source === "url" ? source.source : "none";
  return {
    ...DEFAULT_PERSONALIZATION_BACKGROUND,
    ...source,
    source: normalizedSource,
    opacity: clampBackgroundOpacity(source.opacity),
    blur: clampBackgroundBlur(source.blur),
    selectedId: source.selectedId ? String(source.selectedId) : null,
    url: String(source.url || ""),
    urlType: normalizedSource === "url" && source.urlType === "video" ? "video" : "image",
    images: Array.isArray(source.images) ? source.images : [],
  };
}

function createLocalId(prefix: string) {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}


type Preferences = {
  theme: ThemeSummary;
  definition: ThemeDefinition | null;
  layout: ThemeLayout;
  background: PersonalizationBackgroundConfig;
};

const layoutFields = [
  ["navigation", "导航位置", [["left", "左侧"], ["top", "顶部"]]],
  ["spacing", "内容间距", [["comfortable", "舒适"], ["compact", "紧凑"]]],
  ["loginLayout", "登录页布局", [["split", "左右分栏"], ["reversed", "反向分栏"], ["centered", "居中"]]],
] as const;

export function ThemeEditorHeader({ theme, onBack, pending, children }: {
  theme: ThemeSummary; onBack: () => void; pending?: boolean; children?: ReactNode;
}) {
  const name = theme.builtin ? translateText(theme.name) : theme.name;
  const backLabel = translateText("返回主题管理");
  return <div className="sticky top-14 z-20 flex min-w-0 items-center gap-2 rounded-xl border bg-card/95 p-1.5 shadow-sm backdrop-blur-md md:top-16">
    <Button size="icon" variant="ghost" className="size-9 shrink-0 rounded-full text-foreground" title={backLabel} aria-label={backLabel} disabled={pending} onClick={onBack}>
      <ArrowLeft className="size-5" aria-hidden="true" />
    </Button>
    <h2 className="min-w-0 flex-1 truncate text-sm font-semibold" title={name}>
      {name}<span className="hidden sm:inline"> · {translateText("主题配置")}</span>
    </h2>
    {children}
  </div>;
}

export default function ThemeEditor({ preferences, previewUrl, close }: { preferences: Preferences; previewUrl?: string; close: () => void }) {
  const { theme, definition, background } = preferences;
  const [base, setBase] = useState(theme.base);
  const [layout, setLayout] = useState(preferences.layout);
  const confirm = useConfirmDialog();
  const utils = trpc.useUtils();
  const save = trpc.themes.configure.useMutation({
    onSuccess: async () => {
      await Promise.all([utils.themes.list.invalidate(), utils.system.publicInfo.invalidate(), utils.system.getSettings.invalidate()]);
      toast.success(translateText("主题配置已保存"));
      close();
    },
    onError: error => toast.error(error.message),
  });
  const backgroundInputRef = useRef<HTMLInputElement | null>(null);
  const [backgroundConfig, setBackgroundConfig] = useState<PersonalizationBackgroundConfig>(background);
  const [backgroundSourceMode, setBackgroundSourceMode] = useState<Exclude<PersonalizationBackgroundConfig["source"], "none" | "theme">>(background.source === "none" || background.source === "theme" ? "builtin" : background.source);
  const [backgroundUrlInput, setBackgroundUrlInput] = useState(background.url);
  const [backgroundUrlType, setBackgroundUrlType] = useState<PersonalizationBackgroundUrlType>(background.urlType);
  const [compressingBackground, setCompressingBackground] = useState(false);
  const updateBackground = (patch: Partial<PersonalizationBackgroundConfig>) => {
    setBackgroundConfig((current) => normalizePersonalizationBackgroundConfig({ ...current, ...patch }));
    if (patch.source && patch.source !== "none") setBackgroundSourceMode(patch.source === "theme" ? "builtin" : patch.source);
  };

  const selectedUploadedBackground = backgroundConfig.images.find((item) => item.id === backgroundConfig.selectedId) || null;
  const selectedBuiltinBackground = BUILTIN_WALLPAPERS.find((item) => item.id === backgroundConfig.selectedId) || null;
  const previewBackgroundUrl =
    backgroundConfig.source === "theme" ? definition?.wallpaperUrl || ""
    : backgroundConfig.source === "builtin"
      ? selectedBuiltinBackground?.url || ""
      : backgroundConfig.source === "upload"
        ? selectedUploadedBackground?.dataUrl || ""
        : backgroundConfig.source === "url"
          ? backgroundConfig.url
          : "";
  const previewIsVideo = backgroundConfig.source === "url" && backgroundConfig.urlType === "video";
  const opacityPercent = Math.round(clampBackgroundOpacity(backgroundConfig.opacity) * 100);
  const blurAmount = Math.round(clampBackgroundBlur(backgroundConfig.blur));
  const backgroundEnabled = backgroundConfig.source !== "none" && !!previewBackgroundUrl;
  const mobileBackgroundHint = previewIsVideo
    ? translateText("移动端不会渲染视频背景，并会回退到默认背景，避免浏览器持续解码视频导致卡顿。")
    : translateText("移动端会自动关闭背景虚化和缩放效果，只保留静态背景和不透明度，降低页面滚动卡顿。");
  const previewBackdropStyle = {
    filter: `blur(${blurAmount}px)`,
    transform: `scale(${1.04 + blurAmount / 280})`,
  };
  const backgroundSourceOptions = [
    { value: "builtin" as const, label: translateText("内置壁纸"), icon: ImageIcon },
    { value: "upload" as const, label: translateText("上传图片"), icon: Upload },
    { value: "url" as const, label: translateText("外部链接"), icon: Globe },
  ];

  const handleBackgroundUpload = async (file: File | undefined) => {
    if (!file) return;
    try {
      setCompressingBackground(true);
      const result = await compressImageFile(file, {
        maxBytes: 1.5 * 1024 * 1024,
        maxSide: 1920,
        preferredType: "image/jpeg",
        minQuality: 0.62,
      });
      const item: PersonalizationBackgroundImage = {
        id: createLocalId("wallpaper"),
        name: file.name.replace(/\.[^.]+$/, "").slice(0, 60) || "上传背景",
        dataUrl: result.dataUrl,
        size: result.size,
        createdAt: Date.now(),
      };
      setBackgroundConfig((current) => {
        const images = [item, ...current.images].slice(0, 6);
        return normalizePersonalizationBackgroundConfig({
          ...current,
          source: "upload",
          selectedId: item.id,
          urlType: "image",
          images,
        });
      });
      setBackgroundSourceMode("upload");
      toast.success(translateText("背景已处理为 {0}", [formatBytes(result.size)]));
    } catch (err: any) {
      toast.error(err?.message || translateText("背景上传失败"));
    } finally {
      setCompressingBackground(false);
      if (backgroundInputRef.current) backgroundInputRef.current.value = "";
    }
  };

  const handleDeleteUploadedBackground = (id: string) => {
    setBackgroundConfig((current) => {
      const images = current.images.filter((item) => item.id !== id);
      const selectedDeleted = current.source === "upload" && current.selectedId === id;
      return normalizePersonalizationBackgroundConfig({
        ...current,
        source: selectedDeleted ? "none" : current.source,
        selectedId: selectedDeleted ? null : current.selectedId,
        images,
      });
    });
  };

  const applyBackgroundUrl = () => {
    const url = backgroundUrlInput.trim();
    if (!url) {
      toast.error(translateText("请填写背景链接"));
      return;
    }
    if (!/^https?:\/\//i.test(url)) {
      toast.error(translateText("背景链接必须以 http:// 或 https:// 开头"));
      return;
    }
    updateBackground({
      source: "url",
      url,
      urlType: backgroundUrlType,
      selectedId: null,
    });
  };


  const handleSave = () => {
    const url = backgroundUrlInput.trim();
    const useLink = backgroundSourceMode === "url" && (backgroundConfig.source === "url" || url !== backgroundConfig.url);
    const nextBackground = normalizePersonalizationBackgroundConfig(useLink
      ? { ...backgroundConfig, source: "url", url, urlType: backgroundUrlType, selectedId: null }
      : backgroundConfig);
    if (nextBackground.source === "url") {
      if (!nextBackground.url.trim()) {
        toast.error(translateText("请先应用背景链接"));
        return;
      }
      if (!/^https?:\/\//i.test(nextBackground.url.trim())) {
        toast.error(translateText("背景链接必须以 http:// 或 https:// 开头"));
        return;
      }
    }
    save.mutate({ id: theme.id, revision: theme.revision, layout, base, background: nextBackground });
  };

  const handleResetBackground = () => {
    setBackgroundSourceMode("builtin");
    setBackgroundUrlInput("");
    setBackgroundUrlType("image");
    setBackgroundConfig((current) =>
      normalizePersonalizationBackgroundConfig({
        ...DEFAULT_PERSONALIZATION_BACKGROUND,
        source: definition?.wallpaperUrl ? "theme" : "none",
        images: current.images,
      }),
    );
  };


  const handleBack = async () => {
    const defaultMotes = definition?.manifest.effects?.motes;
    const changed = base !== theme.base || backgroundUrlInput !== background.url || backgroundUrlType !== background.urlType
      || layoutFields.some(([key]) => layout[key] !== preferences.layout[key])
      || (layout.motes ?? defaultMotes) !== (preferences.layout.motes ?? defaultMotes)
      || JSON.stringify(backgroundConfig) !== JSON.stringify(background);
    if (changed && !await confirm({
      title: translateText("放弃未保存的修改？"),
      description: translateText("返回后，本次主题配置的修改将丢失。"),
      cancelText: translateText("继续编辑"),
      confirmText: translateText("放弃修改"),
      tone: "destructive",
    })) return;
    close();
  };

  return <div className="space-y-4">
    <ThemeEditorHeader theme={theme} pending={save.isPending} onBack={handleBack}>
      <Button size="sm" disabled={compressingBackground || save.isPending} onClick={handleSave}>
        {save.isPending && <Loader2 className="animate-spin" />}{translateText("保存配置")}
      </Button>
    </ThemeEditorHeader>
    <Card className="grid min-w-0 items-center gap-5 p-4 lg:grid-cols-2">
      <div className="min-w-0 space-y-2">
        <p className="text-xs text-muted-foreground">{translateText("主题截图")}</p>
        <Dialog>
          <DialogTrigger asChild>
            <button type="button" aria-label={translateText("主题预览")} className="relative block w-full overflow-hidden rounded-xl border">
              <ThemeScreenshot name={theme.name} revision={theme.revision} previewUrl={previewUrl} />
              <Maximize2 className="absolute right-2 bottom-2 size-7 rounded-lg bg-background/90 p-1.5 shadow-sm" />
            </button>
          </DialogTrigger>
          <DialogContent className={screenshotDialogClass}>
            <DialogHeader>
              <DialogTitle>{theme.name} · {translateText("主题截图")}</DialogTitle>
              <DialogDescription>{translateText("截图展示主题原貌，个性化设置以实际应用为准。")}</DialogDescription>
            </DialogHeader>
            <ThemeScreenshot viewer name={theme.name} revision={theme.revision} previewUrl={previewUrl} />
          </DialogContent>
        </Dialog>
      </div>
      <div className="min-w-0 space-y-4">
        {definition?.manifest.effects?.motes !== undefined && <div className="flex items-center justify-between gap-3 rounded-xl border border-border/60 bg-primary/5 px-4 py-3">
          <Label htmlFor="theme-motes">{translateText("浮光粒子与点击蝶影")}</Label>
          <Switch id="theme-motes" checked={layout.motes ?? definition.manifest.effects.motes}
            onCheckedChange={motes => setLayout(prev => ({ ...prev, motes }))} />
        </div>}
        {theme.builtin && <div className="space-y-2">
          <Label>{translateText("主题配色")}</Label>
          <div className="grid grid-cols-3 gap-2">
            {PERSONALIZATION_THEME_PRESETS.map(preset => (
              <Button key={preset.id} variant="outline" aria-pressed={base === preset.id}
                className={cn("min-w-0 gap-2 px-1", base === preset.id && "border-primary bg-primary/5")}
                onClick={() => setBase(preset.id)}>
                <span className="size-3.5 shrink-0 rounded-full" style={{ background: preset.swatches[0] }} />
                {translateText(preset.name)}
              </Button>
            ))}
          </div>
        </div>}
        <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-1 xl:grid-cols-3">
          {layoutFields.map(([key, label, choices]) => <div key={key} className="space-y-1.5">
            <Label>{translateText(label)}</Label>
            <Select value={layout[key] ?? "default"} onValueChange={value => setLayout(prev => ({ ...prev, [key]: value === "default" ? undefined : value }))}>
              <SelectTrigger aria-label={translateText(label)}><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="default">{translateText("跟随主题")}</SelectItem>
                {choices.map(([id, name]) => <SelectItem key={id} value={id}>{translateText(name)}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>)}
        </div>
      </div>
    </Card>
      <Card className="border-border/40 bg-card/60 backdrop-blur-md">
        <CardHeader className="gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="space-y-1.5">
            <CardTitle className="flex items-center gap-2 text-base">
              <Palette className="h-4 w-4 text-primary" />{translateText("自定义背景")}</CardTitle>
            <CardDescription>{translateText("选择内置背景，或上传、粘贴链接。")}</CardDescription>
          </div>
          <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row">
            <Button type="button" variant="outline" onClick={() => {
              setBackgroundSourceMode("builtin");
              updateBackground({ source: "none", selectedId: null });
            }} disabled={save.isPending || backgroundConfig.source === "none"}>{translateText("无背景")}</Button>
            <Button type="button" variant="outline" onClick={handleResetBackground} disabled={save.isPending} className="w-full gap-2 sm:w-auto">
              <RefreshCw className="h-4 w-4" />{translateText("恢复默认")}</Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-5">
          <div className="grid gap-5 xl:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]">
            <div className="space-y-4">
              <div className="relative min-h-52 overflow-hidden rounded-lg border border-border/40 bg-muted/30">
                {previewBackgroundUrl ? (
                  previewIsVideo ? (
                    <video
                      src={previewBackgroundUrl}
                      muted
                      loop
                      playsInline
                      autoPlay
                      className="absolute inset-0 h-full w-full object-cover transition-[filter,transform] duration-200"
                      style={previewBackdropStyle}
                    />
                  ) : (
                    <img
                      src={previewBackgroundUrl}
                      alt=""
                      aria-hidden="true"
                      loading="eager"
                      decoding="async"
                      className="absolute inset-0 h-full w-full object-cover transition-[filter,transform] duration-200"
                      style={previewBackdropStyle}
                    />
                  )
                ) : (
                  <div className="absolute inset-0 grid place-items-center text-sm text-muted-foreground">{translateText("未启用背景")}</div>
                )}
                {previewBackgroundUrl && (
                  <div
                    className="absolute inset-0 bg-background"
                    style={{ opacity: 1 - clampBackgroundOpacity(backgroundConfig.opacity) }}
                  />
                )}
                {previewBackgroundUrl && (
                  <div className="absolute right-3 top-3 flex aspect-video w-28 max-w-[38%] items-center justify-center overflow-hidden rounded-md border border-border/50 bg-background/70 p-1 shadow-sm backdrop-blur sm:w-32">
                    {previewIsVideo ? (
                      <video
                        src={previewBackgroundUrl}
                        muted
                        loop
                        playsInline
                        autoPlay
                        className="h-full w-full rounded-[4px] object-contain"
                      />
                    ) : (
                      <img
                        src={previewBackgroundUrl}
                        alt={translateText("背景原图预览")}
                        loading="eager"
                        decoding="async"
                        className="h-full w-full rounded-[4px] object-contain"
                      />
                    )}
                  </div>
                )}
                <div className="absolute bottom-3 left-3 rounded-md border border-border/50 bg-background/75 px-3 py-2 text-xs backdrop-blur">
                  {backgroundEnabled ? translateText("不透明度 {0}% / 虚化 {1}px", [opacityPercent, blurAmount]) : translateText("无背景")}
                </div>
              </div>

              {backgroundEnabled && (
                <div className="space-y-3">
                  <div className="grid gap-4 lg:grid-cols-2">
                    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_4rem] items-center gap-3 sm:grid-cols-[minmax(0,1fr)_6rem]">
                      <div className="space-y-2">
                        <Label>{translateText("背景不透明度")}</Label>
                        <input
                          type="range"
                          min={0}
                          max={100}
                          step={5}
                          value={opacityPercent}
                          onChange={(event) => updateBackground({ opacity: Number(event.target.value) / 100 })}
                          className="w-full accent-primary"
                        />
                      </div>
                      <Input
                        value={String(opacityPercent)}
                        onChange={(event) => {
                          const value = Math.min(100, Math.max(0, Number(event.target.value.replace(/\D/g, "") || 0)));
                          updateBackground({ opacity: value / 100 });
                        }}
                        inputMode="numeric"
                        className="mt-6"
                      />
                    </div>
                    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_4rem] items-center gap-3 sm:grid-cols-[minmax(0,1fr)_6rem]">
                      <div className="space-y-2">
                        <Label>{translateText("背景虚化程度")}</Label>
                        <input
                          type="range"
                          min={0}
                          max={32}
                          step={1}
                          value={blurAmount}
                          onChange={(event) => updateBackground({ blur: Number(event.target.value) })}
                          className="w-full accent-primary"
                        />
                      </div>
                      <Input
                        value={String(blurAmount)}
                        onChange={(event) => {
                          const value = Math.min(32, Math.max(0, Number(event.target.value.replace(/\D/g, "") || 0)));
                          updateBackground({ blur: value });
                        }}
                        inputMode="numeric"
                        className="mt-6"
                      />
                    </div>
                  </div>
                  <div className="rounded-lg border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-xs leading-5 text-amber-700 dark:text-amber-300">
                    {mobileBackgroundHint}
                  </div>
                </div>
              )}

            </div>

            <div className="space-y-4">
              <div className="grid grid-cols-3 gap-2">
                {backgroundSourceOptions.map((option) => {
                  const Icon = option.icon;
                  const active = backgroundSourceMode === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      onClick={() => setBackgroundSourceMode(option.value)}
                      className={cn(
                        "flex min-h-10 items-center justify-center gap-2 rounded-lg border px-2 text-sm transition",
                        active ? "border-primary bg-primary/10 text-primary" : "border-border/40 bg-muted/20 hover:border-primary/50",
                      )}
                    >
                      <Icon className="h-4 w-4 shrink-0" />
                      <span className="truncate">{option.label}</span>
                    </button>
                  );
                })}
              </div>

              {backgroundSourceMode === "builtin" && (
                <div className="space-y-2">
                  {definition?.wallpaperUrl && <Button type="button" variant="outline" className="w-full"
                    aria-pressed={backgroundConfig.source === "theme"}
                    onClick={() => updateBackground({ source: "theme", selectedId: null, urlType: "image" })}>
                    {translateText("主题壁纸")} · {theme.name}
                  </Button>}
                  <p className="text-sm font-medium">{translateText("内置壁纸")}</p>
                  <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-5">
                    {BUILTIN_WALLPAPERS.map((item) => {
                      const active = backgroundConfig.source === "builtin" && backgroundConfig.selectedId === item.id;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => updateBackground({ source: "builtin", selectedId: item.id, urlType: "image" })}
                          className={cn(
                            "group overflow-hidden rounded-lg border bg-muted/20 text-left transition",
                            active ? "border-primary ring-2 ring-primary/25" : "border-border/40 hover:border-primary/50",
                          )}
                        >
                          <img
                            src={item.url}
                            alt={translateText(item.name)}
                            loading="lazy"
                            decoding="async"
                            className="aspect-[16/9] w-full bg-muted/40 object-contain transition-transform group-hover:scale-[1.02]"
                          />
                          <div className="px-3 py-2 text-xs font-medium">{translateText(item.name)}</div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {backgroundSourceMode === "upload" && (
                <div className="space-y-2">
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                    <div>
                      <p className="text-sm font-medium">{translateText("上传背景")}</p>
                      <p className="text-xs text-muted-foreground">{translateText("最多保留 6 张，单张最大 1.5MB，超过会自动压缩。")}</p>
                    </div>
                    <div>
                      <input
                        ref={backgroundInputRef}
                        type="file"
                        accept="image/*"
                        className="hidden"
                        onChange={(event) => handleBackgroundUpload(event.target.files?.[0])}
                      />
                      <Button type="button" variant="outline" onClick={() => backgroundInputRef.current?.click()} disabled={compressingBackground || save.isPending}>
                        {compressingBackground ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Upload className="mr-2 h-4 w-4" />}{translateText("上传背景")}</Button>
                    </div>
                  </div>
                  {backgroundConfig.images.length > 0 ? (
                    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                      {backgroundConfig.images.map((item) => {
                        const active = backgroundConfig.source === "upload" && backgroundConfig.selectedId === item.id;
                        return (
                          <div
                            key={item.id}
                            className={cn(
                              "overflow-hidden rounded-lg border bg-muted/20",
                              active ? "border-primary ring-2 ring-primary/25" : "border-border/40",
                            )}
                          >
                            <button
                              type="button"
                              onClick={() => updateBackground({ source: "upload", selectedId: item.id, urlType: "image" })}
                              className="block w-full text-left"
                            >
                              <img src={item.dataUrl} alt={item.name} loading="lazy" decoding="async" className="aspect-[16/9] w-full bg-muted/40 object-contain" />
                            </button>
                            <div className="flex items-center justify-between gap-2 px-3 py-2">
                              <div className="min-w-0">
                                <p className="truncate text-xs font-medium" title={item.name}>{item.name}</p>
                                <p className="text-[11px] text-muted-foreground">{formatBytes(item.size || imageDataUrlSize(item.dataUrl))}</p>
                              </div>
                              <Button type="button" variant="ghost" size="icon" onClick={() => handleDeleteUploadedBackground(item.id)} aria-label={translateText("删除 {0}", [item.name])}>
                                <Trash2 className="h-4 w-4" />
                              </Button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="rounded-lg border border-dashed border-border/50 bg-muted/20 p-4 text-sm text-muted-foreground">{translateText("还没有上传背景。")}</div>
                  )}
                </div>
              )}

              {backgroundSourceMode === "url" && (
                <div className="space-y-2">
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                    <p className="text-sm font-medium">{translateText("自定义链接")}</p>
                    <Button variant="outline" size="sm" className="w-full gap-1.5 sm:w-auto" asChild>
                      <a href="https://c.7zz.cn/home?path=cloudreve%3A%2F%2FVaU6%40share" target="_blank" rel="noopener noreferrer">
                        <ExternalLink className="h-3.5 w-3.5" />{translateText("动态 MP4 视频库")}</a>
                    </Button>
                  </div>
                  <div className="grid gap-2 lg:grid-cols-[9rem_minmax(0,1fr)_auto]">
                    <Select value={backgroundUrlType} onValueChange={(value) => setBackgroundUrlType(value as PersonalizationBackgroundUrlType)}>
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="image">{translateText("图片链接")}</SelectItem>
                        <SelectItem value="video">{translateText("视频链接")}</SelectItem>
                      </SelectContent>
                    </Select>
                    <Input
                      value={backgroundUrlInput}
                      onChange={(event) => setBackgroundUrlInput(event.target.value)}
                      placeholder="https://example.com/background.jpg"
                    />
                    <Button type="button" variant="outline" onClick={applyBackgroundUrl}>{translateText("应用链接")}</Button>
                  </div>
                  <p className="text-xs text-muted-foreground">{translateText("视频背景会静音循环播放，建议使用 HTTPS 链接；移动端不会展示视频背景。")}</p>
                </div>
              )}
            </div>
          </div>
        </CardContent>
      </Card>

    <div className="flex justify-end gap-2">
      <Button variant="outline" onClick={handleBack} disabled={save.isPending}>{translateText("取消")}</Button>
      <Button onClick={handleSave} disabled={compressingBackground || save.isPending}>{translateText("保存配置")}</Button>
    </div>
  </div>;
}
