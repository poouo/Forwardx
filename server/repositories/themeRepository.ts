import { z } from "zod";
import { readPersonalizationBackground, encodeThemeBackground } from "../themeBackground";
import { TRPCError } from "@trpc/server";
import { CLASSIC_THEME, type ThemeLayout, THEME_LIMITS, type ThemeDefinition, type ThemeSummary } from "../../shared/themes";
import { PERSONALIZATION_THEME_PRESETS, normalizePersonalizationThemePresetId, type PersonalizationThemePresetId } from "../../shared/personalization";
import { getSetting, getSettings, setSettings } from "./settingsRepository";
import { withKeyedTaskLock } from "../keyedTaskLock";

const REGISTRY = "personalizationThemePackages";
const ACTIVE = "personalizationActiveTheme";
export const THEME_SETTINGS_LOCK = "system-settings:themes";

const PALETTE = "classicPalette";
const liveKeys = [ACTIVE, "personalizationTheme", PALETTE];
const originKey = (id: string) => "themeOrigin:" + id;
const layoutKey = (id: string) => "themeLayout:" + id;
const wallpaperKey = (id: string) => "themeWallpaper:" + id;
const builtin = (id: string) => PERSONALIZATION_THEME_PRESETS.some(preset => preset.id === id);
export const layoutSchema = z.object({
  motes: z.boolean().optional(),
  navigation: z.enum(["left", "top"]).optional(),
  spacing: z.enum(["compact", "comfortable"]).optional(),
  loginLayout: z.enum(["split", "reversed", "centered"]).optional(),
}).strict();

function readLayout(raw?: string | null): ThemeLayout {
  try {
    if (!raw) return {};
    const saved = JSON.parse(raw);
    // Discard the retired per-user override without losing sibling preferences.
    delete saved.cardLayout;
    if (saved.navigation === "right") delete saved.navigation;
    return layoutSchema.parse(saved);
  }
  catch { return {}; }
}

function readRegistry(raw: string | null): ThemeDefinition[] {
  if (!raw) return [];
  const value: unknown = JSON.parse(raw);
  if (!Array.isArray(value)) throw new Error("主题存储数据无效");
  return value as ThemeDefinition[];
}

function summary(theme: ThemeDefinition): ThemeSummary {
  const { id, name, version, base, description, author } = theme.manifest;
  const { shell, login } = theme.manifest.views ?? {};
  const previewLayout: ThemeLayout = { navigation: shell?.navigation === "right" ? "left" : shell?.navigation, spacing: shell?.spacing, loginLayout: login?.layout };
  return { id, name, version, base, previewLayout, description: description || "", author: author || "", builtin: false, revision: theme.revision };
}

function classic(base: unknown): ThemeSummary {
  return { ...CLASSIC_THEME, base: normalizePersonalizationThemePresetId(base) };
}

// The six old palette IDs remain reserved and accepted by the activation API.
export function activeThemeSummary(settings: Record<string, string | null>): ThemeSummary {
  let active = classic(settings.personalizationTheme);
  try {
    const value = JSON.parse(settings[ACTIVE] || "null") as ThemeSummary | null;
    if (value && !value.builtin && /^[a-z][a-z0-9-]{2,63}$/.test(value.id) && /^[a-f0-9]{64}$/.test(value.revision)) active = value;
  } catch { /* Keep the saved palette if the descriptor is malformed. */ }
  return { ...active, layout: readLayout(settings[layoutKey(active.id)]) };
}

export async function listThemes() {
  const settings = await getSettings([REGISTRY, ...liveKeys]);
  const active = activeThemeSummary(settings);
  const installed = readRegistry(settings[REGISTRY]);
  const themes = [active.builtin ? active : classic(settings[PALETTE]), ...installed.map(summary)];
  const layouts = await getSettings(themes.flatMap(theme => [layoutKey(theme.id), originKey(theme.id)]));
  for (const theme of themes) theme.layout = readLayout(layouts[layoutKey(theme.id)]);
  const origins = Object.fromEntries(themes.map(theme => [theme.id, layouts[originKey(theme.id)]]));
  const previews = Object.fromEntries(installed.filter(theme => theme.previewUrl).map(theme => [theme.manifest.id, theme.previewUrl]));
  return { active: themes.find(theme => theme.id === active.id) ?? active, themes, origins, previews };
}

export async function themeDefinition(id: string) {
  const theme = readRegistry(await getSetting(REGISTRY)).find(item => item.manifest.id === id);
  if (!theme) throw new TRPCError({ code: "NOT_FOUND", message: "主题不存在" });
  return theme;
}

export async function installTheme(archive: Buffer, replace: boolean, expected?: { id: string; version: string }, origin = "离线导入") {
  let parsed: ThemeDefinition;
  try { parsed = await (await import("../themePackage")).parseThemePackage(archive); }
  catch (cause) { throw new TRPCError({ code: "BAD_REQUEST", message: cause instanceof Error ? cause.message : "主题压缩包无效", cause }); }
  if (expected && (parsed.manifest.id !== expected.id || parsed.manifest.version !== expected.version)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "主题包与市场目录不匹配" });
  }
  return withKeyedTaskLock(THEME_SETTINGS_LOCK, async () => {
    const settings = await getSettings([REGISTRY, ACTIVE, "personalizationTheme"]);
    const themes = readRegistry(settings[REGISTRY]);
    const index = themes.findIndex(item => item.manifest.id === parsed.manifest.id);
    if (index >= 0 && !replace) throw new TRPCError({ code: "CONFLICT", message: "相同 ID 的主题已安装，请勾选替换后重新上传" });
    // Installing/replacing never changes the visible theme without an explicit activate.
    if (index >= 0 && activeThemeSummary(settings).id === parsed.manifest.id) {
      throw new TRPCError({ code: "CONFLICT", message: "请先切换到其他主题，再替换当前主题" });
    }
    if (index >= 0) themes[index] = parsed;
    else {
      if (themes.length >= THEME_LIMITS.installed) throw new TRPCError({ code: "BAD_REQUEST", message: "最多安装 12 个自定义主题" });
      themes.push(parsed);
    }
    const encoded = JSON.stringify(themes);
    if (Buffer.byteLength(encoded) > THEME_LIMITS.registryBytes) throw new TRPCError({ code: "BAD_REQUEST", message: `主题总存储超过 ${THEME_LIMITS.registryBytes / 1024 ** 2}MB，请删除部分主题` });
    await setSettings({ [REGISTRY]: encoded, [originKey(parsed.manifest.id)]: origin });
    return summary(parsed);
  });
}

// The current wallpaper keeps its original key. On first switch, atomically
// park it under the outgoing ID. This also covers pre-upgrade custom themes.
export async function activateTheme(id: string, options: { base?: PersonalizationThemePresetId; background?: string } = {}) {
  return withKeyedTaskLock(THEME_SETTINGS_LOCK, async () => {
    const target = builtin(id) ? CLASSIC_THEME.id : id;
    const settings = await getSettings([...liveKeys, "personalizationBackground", wallpaperKey(target)]);
    const active = activeThemeSummary(settings);
    const palette = options.base ?? (id !== CLASSIC_THEME.id ? id : active.builtin ? active.base : settings[PALETTE]);
    const definition = builtin(id) ? null : await themeDefinition(id);
    const selected = definition ? summary(definition) : classic(palette);
    const patch: Record<string, string | null> = {
      personalizationTheme: selected.base, [ACTIVE]: selected.builtin ? null : JSON.stringify(selected),
    };
    if (active.builtin) patch[PALETTE] = active.base;
    if (selected.id !== active.id) {
      patch[wallpaperKey(active.id)] = settings.personalizationBackground;
      patch.personalizationBackground = settings[wallpaperKey(target)] ?? (definition?.wallpaperUrl ? encodeThemeBackground({ source: "theme" }) : null);
      patch[wallpaperKey(target)] = null;
    }
    if (options.background !== undefined) patch.personalizationBackground = options.background;
    await setSettings(patch);
    return selected;
  });
}

export function themePreferences(id: string) {
  return withKeyedTaskLock(THEME_SETTINGS_LOCK, async () => {
    const settings = await getSettings([...liveKeys, layoutKey(id)]);
    const active = activeThemeSummary(settings);
    const definition = id === CLASSIC_THEME.id ? null : await themeDefinition(id);
    const theme = definition ? summary(definition) : classic(active.builtin ? active.base : settings[PALETTE]);
    const raw = await getSetting(active.id === id ? "personalizationBackground" : wallpaperKey(id));
    return { theme, definition, layout: readLayout(settings[layoutKey(id)]),
      background: readPersonalizationBackground({ personalizationBackground: raw ?? (definition?.wallpaperUrl ? encodeThemeBackground({ source: "theme" }) : null) }) };
  });
}

export async function configureTheme(input: {
  id: string; revision: string; base: PersonalizationThemePresetId; layout: ThemeLayout;
}, background: string) {
  return withKeyedTaskLock(THEME_SETTINGS_LOCK, async () => {
    const active = activeThemeSummary(await getSettings(liveKeys));
    const isClassic = input.id === CLASSIC_THEME.id;
    const revision = isClassic ? CLASSIC_THEME.revision : (await themeDefinition(input.id)).revision;
    if (revision !== input.revision) throw new TRPCError({ code: "CONFLICT", message: "主题版本已变更" });
    const current = active.id === input.id;
    await setSettings({
      [current ? "personalizationBackground" : wallpaperKey(input.id)]: background,
      [layoutKey(input.id)]: JSON.stringify(input.layout),
      ...(isClassic ? { [current ? "personalizationTheme" : PALETTE]: input.base } : {}),
    });
    return { current };
  });
}

export async function removeTheme(id: string, clearSettings = false, restoreClassic = false) {
  return withKeyedTaskLock(THEME_SETTINGS_LOCK, async () => {
    if (builtin(id)) throw new TRPCError({ code: "BAD_REQUEST", message: "内置主题不能删除" });
    const settings = await getSettings([REGISTRY, ...liveKeys, "personalizationBackground", wallpaperKey(CLASSIC_THEME.id)]);
    const live = activeThemeSummary(settings).id === id;
    if (live && !restoreClassic) throw new TRPCError({ code: "CONFLICT", message: "请先切换到其他主题，再删除当前主题" });
    const themes = readRegistry(settings[REGISTRY]);
    if (!themes.some(theme => theme.manifest.id === id)) throw new TRPCError({ code: "NOT_FOUND", message: "主题不存在" });
    await setSettings({
      [originKey(id)]: null,
      [REGISTRY]: JSON.stringify(themes.filter(theme => theme.manifest.id !== id)),
      ...(live ? {
        [ACTIVE]: null, personalizationTheme: classic(settings[PALETTE]).base,
        personalizationBackground: settings[wallpaperKey(CLASSIC_THEME.id)],
        [wallpaperKey(CLASSIC_THEME.id)]: null,
        [wallpaperKey(id)]: settings.personalizationBackground,
      } : {}),
      ...(clearSettings ? { [wallpaperKey(id)]: null, [layoutKey(id)]: null } : {}),
    });
    return { success: true };
  });
}

export async function publicThemeStyles(id: string, revision: string) {
  const active = activeThemeSummary(await getSettings([ACTIVE, "personalizationTheme"]));
  if (active.builtin || active.id !== id || active.revision !== revision) throw new TRPCError({ code: "NOT_FOUND", message: "主题已切换，请刷新页面" });
  const theme = await themeDefinition(id);
  if (theme.revision !== revision) throw new TRPCError({ code: "NOT_FOUND", message: "主题版本已变更" });
  const { previewUrl: _preview, ...styles } = theme;
  return styles;
}
