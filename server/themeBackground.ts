import { z } from "zod";
import { getAvatarDataUrlByteLength } from "../shared/avatar";
import {
  DEFAULT_PERSONALIZATION_BACKGROUND,
  builtinWallpaperById,
  clampBackgroundBlur,
  clampBackgroundOpacity,
  isBuiltinWallpaperId,
  type PersonalizationBackgroundConfig,
} from "../shared/personalization";

const personalizationBackgroundImageMaxBytes = 3 * 1024 * 1024;
const personalizationBackgroundConfigMaxLength = 25 * 1024 * 1024;
const imageDataUrlRe = /^data:image\/(png|jpe?g|webp|gif);base64,/i;
const backgroundSourceSchema = z.enum(["none", "builtin", "upload", "url", "theme"]);
const backgroundUrlTypeSchema = z.enum(["image", "video"]);
export const personalizationBackgroundSchema = z.object({
  source: backgroundSourceSchema.optional(),
  opacity: z.number().min(0).max(1).optional(),
  blur: z.number().min(0).max(32).optional(),
  selectedId: z.string().max(80).optional().nullable(),
  url: z.string().max(1200).optional(),
  urlType: backgroundUrlTypeSchema.optional(),
  images: z.array(z.object({
    id: z.string().max(80),
    name: z.string().max(120).optional(),
    dataUrl: z.string().max(5 * 1024 * 1024),
    size: z.number().int().min(0).max(personalizationBackgroundImageMaxBytes).optional(),
    createdAt: z.number().int().min(0).optional(),
  })).max(6).optional(),
});

function isValidBackgroundImageDataUrl(value: string) {
  const text = String(value || "").trim();
  if (!text || text.length > 5 * 1024 * 1024) return false;
  if (!imageDataUrlRe.test(text)) return false;
  return getAvatarDataUrlByteLength(text) <= personalizationBackgroundImageMaxBytes;
}

function normalizeBackgroundUrl(value: unknown) {
  const text = String(value || "").trim();
  if (!text) return "";
  if (!/^https?:\/\//i.test(text)) throw new Error("背景链接必须以 http:// 或 https:// 开头");
  return text;
}

function normalizePersonalizationBackground(input: unknown): PersonalizationBackgroundConfig {
  const source = typeof input === "object" && input ? input as any : {};
  const images = Array.isArray(source.images)
    ? source.images
      .slice(0, 6)
      .map((item: any) => ({
        id: String(item?.id || "").trim().replace(/[^a-z0-9_-]/gi, "").slice(0, 80),
        name: String(item?.name || "上传背景").trim().slice(0, 120),
        dataUrl: String(item?.dataUrl || "").trim(),
        size: Number(item?.size || 0) || undefined,
        createdAt: Number(item?.createdAt || 0) || Date.now(),
      }))
      .filter((item: any) => item.id && isValidBackgroundImageDataUrl(item.dataUrl))
    : [];
  const rawSource = String(source.source || DEFAULT_PERSONALIZATION_BACKGROUND.source);
  const nextSource = rawSource === "theme" || rawSource === "builtin" || rawSource === "upload" || rawSource === "url" ? rawSource : "none";
  const selectedId = source.selectedId ? String(source.selectedId).trim().slice(0, 80) : null;
  let urlType: PersonalizationBackgroundConfig["urlType"] = source.urlType === "video" ? "video" : "image";
  const url = normalizeBackgroundUrl(source.url);

  let normalizedSource = nextSource;
  let normalizedSelectedId: string | null = selectedId;
  if (normalizedSource === "builtin") {
    if (!isBuiltinWallpaperId(selectedId)) {
      normalizedSource = "none";
      normalizedSelectedId = null;
    }
  } else if (normalizedSource === "upload") {
    if (!images.some((item: any) => item.id === selectedId)) {
      normalizedSource = "none";
      normalizedSelectedId = null;
    }
  } else if (normalizedSource === "url") {
    if (!url) normalizedSource = "none";
    normalizedSelectedId = null;
  } else {
    normalizedSelectedId = null;
  }
  if (normalizedSource !== "url") {
    urlType = "image";
  }

  return {
    source: normalizedSource as PersonalizationBackgroundConfig["source"],
    opacity: clampBackgroundOpacity(source.opacity),
    blur: clampBackgroundBlur(source.blur),
    selectedId: normalizedSelectedId,
    url,
    urlType,
    images,
  };
}

export function readPersonalizationBackground(all: Record<string, string | null>) {
  const raw = String(all.personalizationBackground || "").trim();
  if (!raw) return DEFAULT_PERSONALIZATION_BACKGROUND;
  try {
    return normalizePersonalizationBackground(JSON.parse(raw));
  } catch {
    return DEFAULT_PERSONALIZATION_BACKGROUND;
  }
}

function resolvePersonalizationBackgroundUrl(config: PersonalizationBackgroundConfig) {
  if (config.source === "builtin") return builtinWallpaperById(config.selectedId)?.url || "";
  if (config.source === "upload") return config.images.find((item) => item.id === config.selectedId)?.dataUrl || "";
  if (config.source === "url") return config.url || "";
  return "";
}

export function publicPersonalizationBackground(all: Record<string, string | null>) {
  const config = readPersonalizationBackground(all);
  const urlType = config.source === "url" && config.urlType === "video" ? "video" : "image";
  return {
    source: config.source,
    opacity: config.opacity,
    blur: config.blur,
    urlType,
    effectiveUrl: resolvePersonalizationBackgroundUrl(config),
  };
}

export function encodeThemeBackground(input: z.infer<typeof personalizationBackgroundSchema>) {
  const encoded = JSON.stringify(normalizePersonalizationBackground(input));
  if (encoded.length > personalizationBackgroundConfigMaxLength) {
    throw new Error("背景配置过大，请删除部分上传背景后再保存");
  }
  return encoded;
}
