import { getFormatLocale, getLanguage } from "@/i18n";
import { t as translateText } from "@/i18n";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useConfirmDialog } from "@/components/ui/confirm-dialog";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import DataSectionLoading from "@/components/DataSectionLoading";
import { trpc } from "@/lib/trpc";
import { compressImageFile, imageDataUrlSize } from "@/lib/imageUpload";
import ThemeManagementCard from "@/components/ThemeManagementCard";
import { cn } from "@/lib/utils";
import { MAX_CUSTOM_SIDEBAR_ICON_BYTES, MAX_CUSTOM_SIDEBAR_PAGES, CUSTOM_SIDEBAR_OPEN_MODES, decodeCustomSidebarIconDataUrl, isSafeCustomSidebarSvg, isValidCustomSidebarUrl, normalizeCustomSidebarUrl, normalizeCustomSidebarPages, type CustomSidebarPage, type CustomSidebarOpenMode, type CustomSidebarVisibility } from "@shared/customSidebarPages";
import { Trash2, Globe, ExternalLink, RefreshCw, Eye, Upload, Loader2, Palette, Image as ImageIcon, PanelLeft, Pencil, Plus } from "lucide-react";
import { useRef, useState, useEffect } from "react";
import { toast } from "@/lib/localizedToast";
import { BRAND_LOGO_MAX_BYTES } from "@shared/avatar";
import { ForwardXLogo } from "@/components/ForwardXLogo";
import { BUILTIN_WALLPAPERS, DEFAULT_PERSONALIZATION_BACKGROUND, clampBackgroundBlur, clampBackgroundOpacity, getPersonalizationThemePreset, normalizePersonalizationThemePresetId, type PersonalizationBackgroundConfig, type PersonalizationThemePresetId, type PersonalizationBackgroundImage, type PersonalizationBackgroundUrlType } from "@shared/personalization";
function formatBytes(bytes: number) {
  const value = Number(bytes || 0);
  if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`;
  if (value >= 1024) return `${Math.round(value / 1024)} KB`;
  return `${Math.max(0, value)} B`;
}

function createDefaultHomepageHtml(themeId: PersonalizationThemePresetId) {
  const theme = getPersonalizationThemePreset(themeId);
  return `<!doctype html>
<html lang="${getLanguage()}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>ForwardX</title>
  <style>
    :root {
      --fx-primary: ${theme.light.primary};
      --fx-primary-foreground: ${theme.light.primaryForeground};
      --fx-ring: ${theme.light.ring};
      --fx-chart-1: ${theme.light.chart1};
      --fx-chart-2: ${theme.light.chart2};
      --fx-chart-3: ${theme.light.chart3};
      --fx-chart-4: ${theme.light.chart4};
      --fx-bg: #f8fafc;
      --fx-ink: #0f172a;
      --fx-muted: #475569;
      --fx-border: rgba(15, 23, 42, .10);
      --fx-card: rgba(255, 255, 255, .76);
      --fx-card-soft: rgba(248, 250, 252, .72);
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --fx-primary: ${theme.dark.primary};
        --fx-primary-foreground: ${theme.dark.primaryForeground};
        --fx-ring: ${theme.dark.ring};
        --fx-chart-1: ${theme.dark.chart1};
        --fx-chart-2: ${theme.dark.chart2};
        --fx-chart-3: ${theme.dark.chart3};
        --fx-chart-4: ${theme.dark.chart4};
        --fx-bg: #0b1020;
        --fx-ink: #f8fafc;
        --fx-muted: #a8b3c7;
        --fx-border: rgba(226, 232, 240, .14);
        --fx-card: rgba(15, 23, 42, .72);
        --fx-card-soft: rgba(15, 23, 42, .56);
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      color: var(--fx-ink);
      background:
        radial-gradient(circle at 16% -10%, color-mix(in oklch, var(--fx-chart-1) 20%, transparent) 0, transparent 34rem),
        radial-gradient(circle at 92% 0%, color-mix(in oklch, var(--fx-chart-2) 16%, transparent) 0, transparent 30rem),
        linear-gradient(135deg, color-mix(in oklch, var(--fx-bg) 94%, white 6%) 0%, var(--fx-bg) 52%, color-mix(in oklch, var(--fx-bg) 88%, var(--fx-chart-4) 12%) 100%);
    }
    .page {
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 32px 18px;
    }
    .hero {
      width: min(1080px, 100%);
      display: grid;
      grid-template-columns: 1.1fr .9fr;
      gap: 36px;
      align-items: center;
    }
    .eyebrow {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      border: 1px solid color-mix(in oklch, var(--fx-primary) 28%, transparent);
      background: var(--fx-card);
      color: var(--fx-primary);
      padding: 8px 12px;
      border-radius: 999px;
      font-size: 13px;
      font-weight: 600;
    }
    .dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--fx-primary);
    }
    h1 {
      margin: 18px 0 14px;
      font-size: clamp(42px, 7vw, 76px);
      line-height: .95;
      letter-spacing: 0;
    }
    p {
      max-width: 620px;
      color: var(--fx-muted);
      font-size: 17px;
      line-height: 1.8;
    }
    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 12px;
      margin-top: 26px;
    }
    .btn {
      display: inline-flex;
      min-height: 44px;
      align-items: center;
      justify-content: center;
      border-radius: 10px;
      padding: 0 18px;
      text-decoration: none;
      font-weight: 700;
    }
    .btn.primary {
      color: var(--fx-primary-foreground);
      background: var(--fx-primary);
      box-shadow: 0 14px 30px color-mix(in oklch, var(--fx-primary) 26%, transparent);
    }
    .btn.secondary {
      color: var(--fx-ink);
      border: 1px solid var(--fx-border);
      background: var(--fx-card);
    }
    .panel {
      border: 1px solid var(--fx-border);
      background: var(--fx-card);
      border-radius: 16px;
      padding: 18px;
      box-shadow: 0 24px 80px color-mix(in oklch, var(--fx-primary) 14%, transparent);
      backdrop-filter: blur(18px);
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 12px;
    }
    .item {
      border: 1px solid var(--fx-border);
      border-radius: 12px;
      padding: 16px;
      background: var(--fx-card-soft);
    }
    .item b {
      display: block;
      margin-bottom: 6px;
    }
    .item span {
      color: var(--fx-muted);
      font-size: 13px;
      line-height: 1.6;
    }
    @media (max-width: 820px) {
      .hero { grid-template-columns: 1fr; }
      .grid { grid-template-columns: 1fr; }
    }
  </style>
</head>
<body>
  <main class="page">
    <section class="hero">
      <div>
        <span class="eyebrow"><span class="dot"></span>${translateText("ForwardX 面板")}</span>
        <h1>${translateText("多主机转发管理")}</h1>
        <p>${translateText("管理转发、隧道、用户和流量。")}</p>
        <div class="actions">
          <a class="btn primary" href="/login">${translateText("进入面板")}</a>
          <a class="btn secondary" href="/login?mode=register">${translateText("创建账号")}</a>
        </div>
      </div>
      <div class="panel">
        <div class="grid">
          <div class="item"><b>${translateText("多节点")}</b><span>${translateText("管理多台 Linux 主机和隧道。")}</span></div>
          <div class="item"><b>${translateText("流量统计")}</b><span>${translateText("按用户和规则记录转发用量。")}</span></div>
          <div class="item"><b>${translateText("套餐订阅")}</b><span>${translateText("支持余额、套餐和支付配置。")}</span></div>
          <div class="item"><b>Telegram</b><span>${translateText("用户可通过机器人自助查询和管理。")}</span></div>
        </div>
      </div>
    </section>
  </main>
</body>
</html>`;
}

function normalizePersonalizationBackgroundConfig(value: any): PersonalizationBackgroundConfig {
  const source = value && typeof value === "object" ? value : {};
  const normalizedSource = source.source === "builtin" || source.source === "upload" || source.source === "url" ? source.source : "none";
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

type CustomSidebarPageDraft = {
  id: string;
  name: string;
  url: string;
  visibility: CustomSidebarVisibility;
  openMode: CustomSidebarOpenMode;
  svg: string;
};

function createCustomSidebarPageDraft(): CustomSidebarPageDraft {
  return {
    id: createLocalId("page"),
    name: "",
    url: "",
    visibility: "admin",
    openMode: "embed",
    svg: "",
  };
}

function encodeSvgDataUrl(svg: string) {
  const bytes = new TextEncoder().encode(svg);
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return `data:image/svg+xml;base64,${globalThis.btoa(binary)}`;
}

type PersonalizationSaveKey = "title" | "logo" | "background" | "homepage" | "sidebarPages";

const personalizationSaveMessages: Record<PersonalizationSaveKey, string> = {
  title: translateText("网站标题已保存"),
  logo: translateText("Logo 已保存"),
  background: translateText("自定义背景已保存"),
  homepage: translateText("公开首页已保存"),
  sidebarPages: translateText("自定义菜单已保存"),
};

const personalizationSaveErrorMessages: Record<PersonalizationSaveKey, string> = {
  title: translateText("网站标题保存失败"),
  logo: translateText("Logo 保存失败"),
  background: translateText("自定义背景保存失败"),
  homepage: translateText("公开首页保存失败"),
  sidebarPages: translateText("自定义菜单保存失败"),
};

export function PersonalizationSettingsSection() {
  const utils = trpc.useUtils();
  const confirmDialog = useConfirmDialog();
  const { data: settings, isLoading } = trpc.system.getSettings.useQuery();
  const logoInputRef = useRef<HTMLInputElement | null>(null);
  const backgroundInputRef = useRef<HTMLInputElement | null>(null);
  const customSidebarIconInputRef = useRef<HTMLInputElement | null>(null);
  const savingSectionRef = useRef<PersonalizationSaveKey | null>(null);
  const pendingCustomSidebarPagesRef = useRef<CustomSidebarPage[] | null>(null);
  const [siteTitleInput, setSiteTitleInput] = useState("ForwardX");
  const [siteLogoDataUrl, setSiteLogoDataUrl] = useState("");
  const [personalizationTheme, setPersonalizationTheme] = useState<PersonalizationThemePresetId>("ink");
  const [homepageEnabled, setHomepageEnabled] = useState(true);
  const [homepageCustomEnabled, setHomepageCustomEnabled] = useState(false);
  const [homepageHtml, setHomepageHtml] = useState("");
  const [backgroundConfig, setBackgroundConfig] = useState<PersonalizationBackgroundConfig>(DEFAULT_PERSONALIZATION_BACKGROUND);
  const [backgroundSourceMode, setBackgroundSourceMode] = useState<Exclude<PersonalizationBackgroundConfig["source"], "none">>("builtin");
  const [backgroundUrlInput, setBackgroundUrlInput] = useState("");
  const [backgroundUrlType, setBackgroundUrlType] = useState<PersonalizationBackgroundUrlType>("image");
  const [savingSection, setSavingSection] = useState<PersonalizationSaveKey | null>(null);
  const [compressingLogo, setCompressingLogo] = useState(false);
  const [compressingBackground, setCompressingBackground] = useState(false);
  const [customSidebarPages, setCustomSidebarPages] = useState<CustomSidebarPage[]>([]);
  const [customSidebarDialogOpen, setCustomSidebarDialogOpen] = useState(false);
  const [customSidebarDraft, setCustomSidebarDraft] = useState<CustomSidebarPageDraft>(() => createCustomSidebarPageDraft());

  useEffect(() => {
    if (!settings) return;
    const nextBackground = normalizePersonalizationBackgroundConfig(
      (settings as any).personalizationBackgroundConfig || settings.personalizationBackground,
    );
    setSiteTitleInput(settings.siteTitle || "ForwardX");
    setSiteLogoDataUrl(settings.siteLogoDataUrl || "");
    const nextTheme = normalizePersonalizationThemePresetId((settings as any).personalizationTheme);
    setPersonalizationTheme(nextTheme);
    setHomepageEnabled(settings.homepageEnabled ?? true);
    setHomepageCustomEnabled(!!settings.homepageCustomEnabled);
    setHomepageHtml(settings.homepageHtml || "");
    setBackgroundConfig(nextBackground);
    setBackgroundSourceMode(nextBackground.source === "none" ? "builtin" : nextBackground.source);
    setBackgroundUrlInput(nextBackground.url || "");
    setBackgroundUrlType(nextBackground.urlType || "image");
    setCustomSidebarPages(normalizeCustomSidebarPages((settings as any).customSidebarPages));
  }, [settings]);

  const updateSettingsMutation = trpc.system.updateSettings.useMutation({
    onSuccess: async () => {
      const key = savingSectionRef.current;
      if (key === "sidebarPages" && pendingCustomSidebarPagesRef.current) {
        setCustomSidebarPages(pendingCustomSidebarPagesRef.current);
        setCustomSidebarDialogOpen(false);
      }
      await Promise.all([
        utils.system.getSettings.invalidate(),
        utils.system.publicInfo.invalidate(),
        utils.system.sidebarPages.invalidate(),
      ]);
      toast.success(key ? personalizationSaveMessages[key] : translateText("个性化配置已保存"));
    },
    onError: (err) => {
      const key = savingSectionRef.current;
      toast.error(err.message || (key ? personalizationSaveErrorMessages[key] : translateText("保存失败")));
    },
    onSettled: () => {
      savingSectionRef.current = null;
      pendingCustomSidebarPagesRef.current = null;
      setSavingSection(null);
    },
  });

  const personalizationSaving = updateSettingsMutation.isPending;
  const isSavingPersonalization = (key: PersonalizationSaveKey) => savingSection === key && personalizationSaving;
  const savePersonalizationSection = (
    key: PersonalizationSaveKey,
    payload: Parameters<typeof updateSettingsMutation.mutate>[0],
  ) => {
    if (personalizationSaving) return;
    savingSectionRef.current = key;
    setSavingSection(key);
    updateSettingsMutation.mutate(payload);
  };

  const updateBackground = (patch: Partial<PersonalizationBackgroundConfig>) => {
    setBackgroundConfig((current) => normalizePersonalizationBackgroundConfig({ ...current, ...patch }));
    if (patch.source && patch.source !== "none") setBackgroundSourceMode(patch.source);
  };

  const selectedUploadedBackground = backgroundConfig.images.find((item) => item.id === backgroundConfig.selectedId) || null;
  const selectedBuiltinBackground = BUILTIN_WALLPAPERS.find((item) => item.id === backgroundConfig.selectedId) || null;
  const previewBackgroundUrl =
    backgroundConfig.source === "builtin"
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

  const handleLogoUpload = async (file: File | undefined) => {
    if (!file) return;
    try {
      setCompressingLogo(true);
      const result = await compressImageFile(file, {
        maxBytes: BRAND_LOGO_MAX_BYTES,
        maxSide: 512,
        preferredType: file.type === "image/png" ? "image/png" : "image/webp",
        minQuality: 0.55,
      });
      setSiteLogoDataUrl(result.dataUrl);
      toast.success(translateText("Logo 已处理为 {0}", [formatBytes(result.size)]));
    } catch (err: any) {
      toast.error(err?.message || translateText("Logo 上传失败"));
    } finally {
      setCompressingLogo(false);
      if (logoInputRef.current) logoInputRef.current.value = "";
    }
  };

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

  const handlePreviewHomepage = () => {
    const previewId = createLocalId("homepage");
    const previewKey = `forwardx.homepage.preview.${previewId}`;
    try {
      window.localStorage.setItem(previewKey, homepageHtml);
      window.sessionStorage.setItem("forwardx.homepage.preview", homepageHtml);
    } catch {
      window.sessionStorage.setItem("forwardx.homepage.preview", homepageHtml);
    }
    window.open(`/homepage-preview?mode=draft&id=${encodeURIComponent(previewId)}`, "_blank", "noopener,noreferrer");
  };

  const handleUseHomepageTemplate = async () => {
    if (homepageHtml.trim()) {
      const confirmed = await confirmDialog({
        title: translateText("覆盖首页内容"),
        description: translateText("当前编辑内容会被示例模板覆盖，确定继续吗？"),
        confirmText: translateText("覆盖"),
      });
      if (!confirmed) return;
    }
    setHomepageHtml(createDefaultHomepageHtml(personalizationTheme));
  };

  const handleSaveTitle = () => {
    savePersonalizationSection("title", { siteTitle: siteTitleInput.trim().slice(0, 64) });
  };

  const handleSaveLogo = () => {
    if (siteLogoDataUrl && imageDataUrlSize(siteLogoDataUrl) > BRAND_LOGO_MAX_BYTES) {
      toast.error(translateText("Logo 超过 100KB，请重新上传"));
      return;
    }
    savePersonalizationSection("logo", { siteLogoDataUrl });
  };

  const handleSaveBackground = () => {
    const nextBackground = normalizePersonalizationBackgroundConfig(backgroundConfig);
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
    savePersonalizationSection("background", { personalizationBackground: nextBackground });
  };

  const handleResetBackground = () => {
    setBackgroundConfig((current) =>
      normalizePersonalizationBackgroundConfig({
        ...DEFAULT_PERSONALIZATION_BACKGROUND,
        images: current.images,
      }),
    );
  };

  const handleSaveHomepage = () => {
    savePersonalizationSection("homepage", {
      homepageEnabled,
      homepageCustomEnabled,
      homepageHtml,
    });
  };

  const openCustomSidebarDialog = (page?: CustomSidebarPage) => {
    setCustomSidebarDraft(page ? {
      id: page.id,
      name: page.name,
      url: page.url,
      visibility: page.visibility,
      openMode: page.openMode,
      svg: decodeCustomSidebarIconDataUrl(page.iconDataUrl),
    } : createCustomSidebarPageDraft());
    setCustomSidebarDialogOpen(true);
  };

  const handleCustomSidebarIconUpload = async (file?: File) => {
    if (!file) return;
    try {
      if (!file.name.toLowerCase().endsWith(".svg") && file.type !== "image/svg+xml") {
        throw new Error(translateText("请选择 SVG 文件"));
      }
      if (file.size > MAX_CUSTOM_SIDEBAR_ICON_BYTES) {
        throw new Error(translateText("SVG 图标不能超过 24KB"));
      }
      const svg = (await file.text()).trim();
      if (!isSafeCustomSidebarSvg(svg)) {
        throw new Error(translateText("SVG 图标包含脚本、外部资源或不支持的标签"));
      }
      setCustomSidebarDraft((current) => ({ ...current, svg }));
    } catch (error: any) {
      toast.error(error?.message || translateText("SVG 图标读取失败"));
    } finally {
      if (customSidebarIconInputRef.current) customSidebarIconInputRef.current.value = "";
    }
  };

  const handleSaveCustomSidebarPage = () => {
    const name = customSidebarDraft.name.trim();
    const url = normalizeCustomSidebarUrl(customSidebarDraft.url);
    const svg = customSidebarDraft.svg.trim();
    if (!name) {
      toast.error(translateText("请填写菜单名称"));
      return;
    }
    if (!isValidCustomSidebarUrl(url)) {
      toast.error(translateText("请输入有效的 HTTP/HTTPS 地址或面板路径（例如 /monitor）"));
      return;
    }
    if (svg && !isSafeCustomSidebarSvg(svg)) {
      toast.error(translateText("SVG 图标包含脚本、外部资源或不支持的标签"));
      return;
    }
    const page: CustomSidebarPage = {
      id: customSidebarDraft.id,
      name: name.slice(0, 64),
      url,
      visibility: customSidebarDraft.visibility,
      openMode: customSidebarDraft.openMode,
      ...(svg ? { iconDataUrl: encodeSvgDataUrl(svg) } : {}),
    };
    const exists = customSidebarPages.some((item) => item.id === page.id);
    if (!exists && customSidebarPages.length >= MAX_CUSTOM_SIDEBAR_PAGES) {
      toast.error(translateText("最多添加 {0} 个菜单项", [MAX_CUSTOM_SIDEBAR_PAGES]));
      return;
    }
    const next = normalizeCustomSidebarPages(
      exists
        ? customSidebarPages.map((item) => item.id === page.id ? page : item)
        : [...customSidebarPages, page],
    );
    if (next.length !== (exists ? customSidebarPages.length : customSidebarPages.length + 1)) {
      toast.error(translateText("菜单项内容校验失败"));
      return;
    }
    pendingCustomSidebarPagesRef.current = next;
    savePersonalizationSection("sidebarPages", { customSidebarPages: next });
  };

  const handleDeleteCustomSidebarPage = async (page: CustomSidebarPage) => {
    const confirmed = await confirmDialog({
      title: translateText("删除菜单项"),
      description: translateText("确定删除“{0}”吗？", [page.name]),
      confirmText: translateText("删除"),
      tone: "destructive",
    });
    if (!confirmed) return;
    const next = customSidebarPages.filter((item) => item.id !== page.id);
    pendingCustomSidebarPagesRef.current = next;
    savePersonalizationSection("sidebarPages", { customSidebarPages: next });
  };

  const customSidebarIconPreview = isSafeCustomSidebarSvg(customSidebarDraft.svg)
    ? encodeSvgDataUrl(customSidebarDraft.svg.trim())
    : "";

  if (isLoading) {
    return <DataSectionLoading label={translateText("正在加载个性化配置")} minHeight="min-h-[220px]" />;
  }

  return (
    <div className="space-y-4">
      <div className="grid gap-4 xl:grid-cols-2">
        <Card className="border-border/40 bg-card/60 backdrop-blur-md">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Globe className="h-4 w-4 text-primary" />{translateText("网站标题")}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="flex flex-col gap-2 sm:flex-row">
              <Input
                value={siteTitleInput}
                onChange={(event) => setSiteTitleInput(event.target.value.slice(0, 64))}
                placeholder="ForwardX"
                className="flex-1"
              />
              <Button type="button" onClick={handleSaveTitle} disabled={isSavingPersonalization("title")} className="gap-2">
                {isSavingPersonalization("title") && <Loader2 className="h-4 w-4 animate-spin" />}{translateText("保存")}</Button>
            </div>
            <p className="text-xs text-muted-foreground">{translateText("用于侧边栏、浏览器标题和移动端顶部展示，最多 64 个字符。")}</p>
          </CardContent>
        </Card>

        <Card className="border-border/40 bg-card/60 backdrop-blur-md">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <ImageIcon className="h-4 w-4 text-primary" />
              Logo
            </CardTitle>
            <CardDescription>{translateText("上传后会用于登录页、公开首页和侧边栏。")}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex items-center gap-4">
              <div className="flex h-16 w-16 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border/50 bg-muted/30">
                {siteLogoDataUrl ? (
                  <img src={siteLogoDataUrl} alt={translateText("Logo 预览")} className="h-full w-full object-contain p-2" />
                ) : (
                  <ForwardXLogo size={48} alt={translateText("默认 Logo")} />
                )}
              </div>
              <div className="min-w-0 flex-1 space-y-2">
                <div className="flex flex-wrap gap-2">
                  <input
                    ref={logoInputRef}
                    type="file"
                    accept="image/*"
                    className="hidden"
                    onChange={(event) => handleLogoUpload(event.target.files?.[0])}
                  />
                  <Button type="button" variant="outline" onClick={() => logoInputRef.current?.click()} disabled={compressingLogo || isSavingPersonalization("logo")}>
                    {compressingLogo ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Upload className="mr-2 h-4 w-4" />}{translateText("上传 Logo")}</Button>
                  <Button type="button" variant="outline" onClick={() => setSiteLogoDataUrl("")} disabled={!siteLogoDataUrl || compressingLogo || isSavingPersonalization("logo")}>
                    <RefreshCw className="mr-2 h-4 w-4" />{translateText("还原默认")}</Button>
                  <Button type="button" onClick={handleSaveLogo} disabled={compressingLogo || isSavingPersonalization("logo")} className="gap-2">
                    {isSavingPersonalization("logo") && <Loader2 className="h-4 w-4 animate-spin" />}{translateText("保存 Logo")}</Button>
                </div>
                <p className="text-xs text-muted-foreground">{translateText("最大 100KB，超过后会在浏览器内自动压缩。")}</p>
              </div>
            </div>
          </CardContent>
        </Card>
      </div>

      <Card className="border-border/40 bg-card/60 backdrop-blur-md">
        <CardHeader className="gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="space-y-1.5">
            <CardTitle className="flex items-center gap-2 text-base">
              <PanelLeft className="h-4 w-4 text-primary" />{translateText("自定义菜单")}</CardTitle>
            <CardDescription>{translateText("在左侧导航中嵌入常用页面；禁止 iframe 的网站可改为新窗口打开。")}</CardDescription>
          </div>
          <Button
            type="button"
            className="w-full gap-2 sm:w-auto"
            onClick={() => openCustomSidebarDialog()}
            disabled={isSavingPersonalization("sidebarPages") || customSidebarPages.length >= MAX_CUSTOM_SIDEBAR_PAGES}
          >
            <Plus className="h-4 w-4" />{translateText("新增菜单项")}</Button>
        </CardHeader>
        <CardContent>
          {customSidebarPages.length ? (
            <div className="divide-y divide-border/40 overflow-hidden rounded-md border border-border/40 bg-muted/15">
              {customSidebarPages.map((page) => (
                <div key={page.id} className="flex min-w-0 items-center gap-3 px-3 py-3 sm:px-4">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-md border border-border/50 bg-background/70">
                    {page.iconDataUrl ? (
                      <img src={page.iconDataUrl} alt="" className="h-6 w-6 object-contain" />
                    ) : (
                      <Globe className="h-5 w-5 text-primary" />
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <p className="max-w-full truncate text-sm font-medium">{page.name}</p>
                      <Badge variant="outline" className="shrink-0 text-[11px]">
                        {page.visibility === "admin" ? translateText("仅管理员") : translateText("所有用户")}
                      </Badge>
                      <Badge variant="secondary" className="shrink-0 text-[11px]">
                        {page.openMode === "external" ? translateText("新窗口") : translateText("嵌入")}
                      </Badge>
                    </div>
                    <p className="mt-1 truncate text-xs text-muted-foreground" title={page.url}>{page.url}</p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      title={translateText("编辑菜单项")}
                      aria-label={translateText("编辑 {0}", [page.name])}
                      disabled={isSavingPersonalization("sidebarPages")}
                      onClick={() => openCustomSidebarDialog(page)}
                    >
                      <Pencil className="h-4 w-4" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="text-destructive hover:text-destructive"
                      title={translateText("删除菜单项")}
                      aria-label={translateText("删除 {0}", [page.name])}
                      disabled={isSavingPersonalization("sidebarPages")}
                      onClick={() => void handleDeleteCustomSidebarPage(page)}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <button
              type="button"
              onClick={() => openCustomSidebarDialog()}
              className="flex min-h-28 w-full flex-col items-center justify-center rounded-md border border-dashed border-border/60 bg-muted/15 px-4 text-sm text-muted-foreground transition-colors hover:border-primary/40 hover:bg-primary/5 hover:text-foreground"
            >
              <Plus className="mb-2 h-5 w-5" />{translateText("新增第一个菜单项")}</button>
          )}
        </CardContent>
      </Card>

      <ThemeManagementCard />

      <Card className="border-border/40 bg-card/60 backdrop-blur-md">
        <CardHeader className="gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="space-y-1.5">
            <CardTitle className="flex items-center gap-2 text-base">
              <Palette className="h-4 w-4 text-primary" />{translateText("自定义背景")}</CardTitle>
            <CardDescription>{translateText("选择内置背景，或上传、粘贴链接。")}</CardDescription>
          </div>
          <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row">
            <Button type="button" variant="outline" onClick={handleResetBackground} disabled={isSavingPersonalization("background")} className="w-full gap-2 sm:w-auto">
              <RefreshCw className="h-4 w-4" />{translateText("恢复默认")}</Button>
            <Button type="button" onClick={handleSaveBackground} disabled={compressingBackground || isSavingPersonalization("background")} className="w-full gap-2 sm:w-auto">
              {isSavingPersonalization("background") && <Loader2 className="h-4 w-4 animate-spin" />}{translateText("保存背景")}</Button>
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
                      className="absolute inset-0 h-full w-full object-cover opacity-70 transition-[filter,transform] duration-200"
                      style={previewBackdropStyle}
                    />
                  ) : (
                    <img
                      src={previewBackgroundUrl}
                      alt=""
                      aria-hidden="true"
                      loading="eager"
                      decoding="async"
                      className="absolute inset-0 h-full w-full object-cover opacity-70 transition-[filter,transform] duration-200"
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
                      <Button type="button" variant="outline" onClick={() => backgroundInputRef.current?.click()} disabled={compressingBackground || isSavingPersonalization("background")}>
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

      <Card className="border-border/40 bg-card/60 backdrop-blur-md">
        <CardHeader className="gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="space-y-1.5">
            <CardTitle className="flex items-center gap-2 text-base">
              <Globe className="h-4 w-4 text-primary" />{translateText("公开首页")}</CardTitle>
            <CardDescription>{translateText("设置未登录时展示的首页。")}</CardDescription>
          </div>
          <Button type="button" onClick={handleSaveHomepage} disabled={isSavingPersonalization("homepage")} className="w-full gap-2 sm:w-auto">
            {isSavingPersonalization("homepage") && <Loader2 className="h-4 w-4 animate-spin" />}{translateText("保存首页")}</Button>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="grid gap-3 lg:grid-cols-2">
            <div className="flex items-center justify-between gap-3 rounded-lg border border-border/40 bg-muted/20 p-3">
              <div>
                <p className="text-sm font-medium">{translateText("启用公开首页")}</p>
                <p className="text-xs text-muted-foreground">{translateText("关闭后直接进入登录页。")}</p>
              </div>
              <Switch checked={homepageEnabled} onCheckedChange={setHomepageEnabled} />
            </div>
            <div className="flex items-center justify-between gap-3 rounded-lg border border-border/40 bg-muted/20 p-3">
              <div>
                <p className="text-sm font-medium">{translateText("使用自定义 H5")}</p>
                <p className="text-xs text-muted-foreground">{translateText("优先展示自定义页面。")}</p>
              </div>
              <Switch checked={homepageCustomEnabled} onCheckedChange={setHomepageCustomEnabled} />
            </div>
          </div>
          {homepageCustomEnabled && (
            <div className="space-y-2">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <Label className="text-sm font-medium">{translateText("首页 H5/HTML 代码")}</Label>
                  <p className="mt-1 text-xs text-muted-foreground">{translateText("支持完整 HTML 或 body 内容。")}</p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button variant="outline" size="sm" onClick={handleUseHomepageTemplate}>{translateText("使用示例")}</Button>
                  <Button variant="outline" size="sm" onClick={handlePreviewHomepage} className="gap-2">
                    <Eye className="h-4 w-4" />{translateText("预览")}</Button>
                  <Button variant="outline" size="sm" asChild>
                    <a href="/homepage-preview" target="_blank" rel="noopener noreferrer">{translateText("查看已保存")}</a>
                  </Button>
                </div>
              </div>
              <Textarea
                value={homepageHtml}
                onChange={(e) => setHomepageHtml(e.target.value)}
                placeholder={translateText("粘贴你的首页 H5/HTML 代码")}
                className="min-h-72 font-mono text-xs leading-5"
              />
              <p className="text-xs text-muted-foreground">
                {homepageHtml.length.toLocaleString(getFormatLocale())}{translateText(" / 60,000 字符")}</p>
            </div>
          )}
        </CardContent>
      </Card>

      <Dialog
        open={customSidebarDialogOpen}
        onOpenChange={(open) => {
          if (isSavingPersonalization("sidebarPages")) return;
          setCustomSidebarDialogOpen(open);
        }}
      >
        <DialogContent className="flex max-h-[calc(100svh-1.5rem)] max-w-xl flex-col overflow-hidden p-0">
          <DialogHeader className="px-4 pt-4 sm:px-6 sm:pt-6">
            <DialogTitle>
              {customSidebarPages.some((page) => page.id === customSidebarDraft.id) ? translateText("编辑菜单项") : translateText("新增菜单项")}
            </DialogTitle>
            <DialogDescription>{translateText("配置左侧导航名称、页面地址、打开方式和可见范围。")}</DialogDescription>
          </DialogHeader>
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 py-2 sm:px-6">
            <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_9rem]">
              <div className="space-y-2">
                <Label htmlFor="custom-sidebar-name">{translateText("菜单名称")}</Label>
                <Input
                  id="custom-sidebar-name"
                  value={customSidebarDraft.name}
                  maxLength={64}
                  onChange={(event) => setCustomSidebarDraft((current) => ({ ...current, name: event.target.value }))}
                  placeholder={translateText("例如：监控中心")}
                />
              </div>
              <div className="space-y-2">
                <Label>{translateText("可见角色")}</Label>
                <Select
                  value={customSidebarDraft.visibility}
                  onValueChange={(visibility) => setCustomSidebarDraft((current) => ({
                    ...current,
                    visibility: visibility as CustomSidebarVisibility,
                  }))}
                >
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="admin">{translateText("仅管理员")}</SelectItem>
                    <SelectItem value="all">{translateText("所有用户")}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor="custom-sidebar-url">{translateText("页面 URL")}</Label>
              <Input
                id="custom-sidebar-url"
                type="url"
                value={customSidebarDraft.url}
                maxLength={1000}
                onChange={(event) => setCustomSidebarDraft((current) => ({ ...current, url: event.target.value }))}
                placeholder="https://example.com/dashboard"
              />
              <p className="text-xs text-muted-foreground">{translateText("支持完整网址、裸域名和面板相对路径（例如 /monitor）。")}</p>
            </div>
            <div className="space-y-2">
              <Label>{translateText("打开方式")}</Label>
              <Select
                value={customSidebarDraft.openMode}
                onValueChange={(openMode) => setCustomSidebarDraft((current) => ({
                  ...current,
                  openMode: openMode as CustomSidebarOpenMode,
                }))}
              >
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value={CUSTOM_SIDEBAR_OPEN_MODES[0]}>{translateText("面板内嵌入")}</SelectItem>
                  <SelectItem value={CUSTOM_SIDEBAR_OPEN_MODES[1]}>{translateText("新窗口打开")}</SelectItem>
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">{translateText("目标网站设置了 X-Frame-Options 或 CSP 时，请选择新窗口打开。")}</p>
            </div>
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label htmlFor="custom-sidebar-svg">{translateText("SVG 图标")}</Label>
                <div className="flex items-center gap-2">
                  <input
                    ref={customSidebarIconInputRef}
                    type="file"
                    accept=".svg,image/svg+xml"
                    className="hidden"
                    onChange={(event) => void handleCustomSidebarIconUpload(event.target.files?.[0])}
                  />
                  <Button type="button" variant="outline" size="sm" className="gap-2" onClick={() => customSidebarIconInputRef.current?.click()}>
                    <Upload className="h-3.5 w-3.5" />{translateText("上传 SVG")}</Button>
                  {customSidebarDraft.svg && (
                    <Button type="button" variant="ghost" size="sm" onClick={() => setCustomSidebarDraft((current) => ({ ...current, svg: "" }))}>{translateText("清除")}</Button>
                  )}
                </div>
              </div>
              <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_4.5rem]">
                <Textarea
                  id="custom-sidebar-svg"
                  value={customSidebarDraft.svg}
                  onChange={(event) => setCustomSidebarDraft((current) => ({ ...current, svg: event.target.value.slice(0, 32 * 1024) }))}
                  placeholder={'<svg viewBox="0 0 24 24">...</svg>'}
                  className="min-h-28 font-mono text-xs leading-5"
                />
                <div className="flex min-h-20 items-center justify-center rounded-md border border-border/50 bg-muted/20">
                  {customSidebarIconPreview ? (
                    <img src={customSidebarIconPreview} alt={translateText("图标预览")} className="h-8 w-8 object-contain" />
                  ) : (
                    <PanelLeft className="h-6 w-6 text-muted-foreground" />
                  )}
                </div>
              </div>
              <p className="text-xs text-muted-foreground">{translateText("可选，最大 24KB。")}</p>
            </div>
          </div>
          <DialogFooter className="gap-2 border-t border-border/40 px-4 py-3 sm:px-6">
            <Button type="button" variant="outline" disabled={isSavingPersonalization("sidebarPages")} onClick={() => setCustomSidebarDialogOpen(false)}>{translateText("取消")}</Button>
            <Button type="button" className="gap-2" disabled={isSavingPersonalization("sidebarPages")} onClick={handleSaveCustomSidebarPage}>
              {isSavingPersonalization("sidebarPages") && <Loader2 className="h-4 w-4 animate-spin" />}{translateText("保存")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

    </div>
  );
}
