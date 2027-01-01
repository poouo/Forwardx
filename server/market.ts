import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { compatibilityPack, packageAvailability, packageInfo, verifyPack } from "./appPackages";
import { withKeyedTaskLock } from "./keyedTaskLock";
import { getSetting, setSetting } from "./repositories/settingsRepository";
import { catalogArchive, themeCatalog } from "./themeCatalog";
import { downloadThemeArchive } from "./themeDownload";
import { officialIndex, officialSource, parseMarketIndex, publicAddress } from "./marketIndex";
import { THEME_LIMITS } from "../shared/themes";
import type { AppId } from "../shared/panelApps";

const sourceKey = "panelMarketSources";
const sourceSchema = z.object({ id: z.string().uuid(), name: z.string().trim().min(1).max(48), url: z.string().trim().url().max(2048) });
export const sourceInput = sourceSchema.partial({ id: true });
export const sourceId = z.union([z.literal("official"), z.string().uuid()]);
export const marketFilter = z.union([sourceId, z.literal("all")]);
export const marketSelection = z.object({ source: sourceId, revision: z.string().regex(/^[a-f0-9]{64}$/) });

type Source = z.infer<typeof sourceSchema>;
type Index = ReturnType<typeof parseMarketIndex>;
type Snapshot = Index & { origin: string; revision: string; fallback: boolean };
const cache = new Map<string, { url: string; name: string; expires: number; value: Snapshot }>();
const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

// Rebuilding the same version can change shared chunks. Only the official
// market can substitute the panel's own verified package for a different build.
export function modulePackageSource(source: string, hash: string | undefined, expected: string, offline: boolean, fallback: boolean) {
  const mismatch = hash !== undefined && hash !== expected;
  if (source === officialSource.id && offline && (mismatch || fallback)) return "local";
  return mismatch ? "incompatible" : "market";
}

function resolveModule(source: string, entry: Index["modules"][number], fallback: boolean) {
  const pack = packageInfo(entry.id);
  const offline = source === officialSource.id && packageAvailability(entry.id).offline;
  return { pack, offline, from: modulePackageSource(source, entry.sha256, pack.sha256, offline, fallback) };
}

async function userSources() {
  return sourceSchema.array().max(16).parse(JSON.parse(await getSetting(sourceKey) ?? "[]"));
}

export async function marketSources() {
  return [officialSource, ...await userSources()];
}

export const batchInput = sourceSchema.omit({ id: true }).array().min(1).max(16);

export function changeSource(input: z.infer<typeof sourceInput> | { id: string } | z.infer<typeof batchInput>) {
  return withKeyedTaskLock(sourceKey, async () => {
    const sources = await userSources();
    const edits: (z.infer<typeof sourceInput> | { id: string })[] = Array.isArray(input) ? input : [input];
    for (const edit of edits) {
      const index = sources.findIndex(s => s.id === edit.id);
      if (edit.id && index < 0) throw new Error("市场源不存在");
      if (!("url" in edit)) {
        sources.splice(index, 1);
        continue;
      }
      const url = publicAddress(edit.url);
      if (url === officialSource.url || sources.some(s => s.id !== edit.id && s.url === url)) throw new Error("市场地址已存在");
      if (edit.name === officialSource.name || sources.some(s => s.id !== edit.id && s.name === edit.name)) throw new Error("市场名称已存在");
      if (index < 0 && sources.length >= 16) throw new Error("最多添加 16 个第三方市场");
      const item = sourceSchema.parse({ id: edit.id ?? randomUUID(), name: edit.name, url });
      sources[index < 0 ? sources.length : index] = item;
    }
    await setSetting(sourceKey, JSON.stringify(sources));
    for (const edit of edits) if (edit.id) cache.delete(edit.id);
    return sources;
  });
}

export async function readMarket(source: Source, download = downloadThemeArchive): Promise<Snapshot> {
  let index: Index;
  let fallback = false;
  try {
    const raw = await download(source.url, { index: true, signal: AbortSignal.timeout(6500) });
    index = parseMarketIndex(JSON.parse(raw.toString("utf8").replace(/^\uFEFF/, "")), source.url);
  } catch (error) {
    if (source.id !== "official") throw error;
    fallback = true;
    index = parseMarketIndex(officialIndex(packageInfo), officialSource.url);
  }
  const origin = source.id === "official" ? "官方市场 · GitHub" : source.name + " · " + new URL(source.url).host;
  return { ...index, origin, fallback, revision: digest(JSON.stringify([source.name, source.url, index])) };
}

async function snapshot(source: Source, refresh = false, download = downloadThemeArchive) {
  const { id } = source;
  const hit = cache.get(id);
  if (!refresh && hit && hit.name === source.name && hit.url === source.url && hit.expires > Date.now()) return hit.value;
  const value = await readMarket(source, download);
  cache.set(id, { name: source.name, url: source.url, value, expires: Date.now() + (value.fallback ? 60_000 : 300_000) });
  return value;
}

export async function marketListing(id: string, refresh = false, download = downloadThemeArchive) {
  const selected = (await marketSources()).filter(source => id === "all" || source.id === id);
  if (!selected.length) throw new Error("市场源不存在");
  return Promise.all(selected.map(async source => {
    try {
      const { modules, themes, fallback, revision, origin } = await snapshot(source, refresh, download);
      const selection = { source: source.id, revision };
      return { id: source.id, fallback, error: null,
        modules: modules.map(item => {
          const { from } = resolveModule(source.id, item, fallback);
          return { id: item.id, version: item.version, selection, origin,
            compatible: from !== "incompatible", localFallback: from === "local" };
        }),
        themes: themes.map(({ url, sha256, ...info }) => ({ ...info, selection, origin })),
      };
    } catch (error) {
      return { id: source.id, fallback: false, error: error instanceof Error ? error.message : "下载失败", modules: [], themes: [] };
    }
  }));
}

async function selectedMarket(input: z.infer<typeof marketSelection>) {
  const source = (await marketSources()).find(s => s.id === input.source);
  if (!source) throw new Error("市场源不存在");
  const result = await snapshot(source);
  if (input.revision !== result.revision) throw new Error("市场目录已变化，请刷新");
  return result;
}

export async function marketModule(input: z.infer<typeof marketSelection>, id: AppId) {
  const listing = await selectedMarket(input);
  const entry = listing.modules.find(item => item.id === id);
  if (!entry) throw new Error("市场中没有此模块");
  const { pack, offline, from } = resolveModule(input.source, entry, listing.fallback);
  if (from === "incompatible") throw new Error("应用包与当前构建不匹配或文件损坏");
  const local = async () => ({ bytes: await compatibilityPack(id), origin: "本机离线源" });
  if (from === "local") return local();
  try {
    const bytes = await downloadThemeArchive(entry.url, { maxBytes: pack.bytes, signal: AbortSignal.timeout(30_000) });
    return { bytes: verifyPack(pack, bytes), origin: listing.origin };
  } catch (error) {
    if (offline) return local();
    throw error;
  }
}

export async function marketTheme(input: z.infer<typeof marketSelection> & { id: string }, download = downloadThemeArchive) {
  const listing = await selectedMarket(input);
  const entry = listing.themes.find(item => item.id === input.id);
  if (!entry) throw new Error("市场中没有此主题");
  const bytes = input.source === "official" && listing.fallback && themeCatalog.some(item => item.id === entry.id)
    ? await catalogArchive(entry.id)
    : await download(entry.url, { maxBytes: THEME_LIMITS.archiveBytes });
  if (entry.sha256 && entry.sha256 !== digest(bytes)) throw new Error("主题包校验失败");
  return { bytes, entry, origin: listing.origin };
}
