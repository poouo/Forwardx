import { z } from "zod";
import { appIds, type AppId, type AppPack } from "../shared/panelApps";
import { APP_VERSION } from "../shared/versions";
import { PERSONALIZATION_THEME_PRESETS } from "../shared/personalization";
import { themeCatalog } from "./themeCatalog";

export const releaseBase = "https://github.com/poouo/Forwardx/releases/download/v" + APP_VERSION + "/";
export const officialSource = { id: "official", name: "官方市场", url: releaseBase + "forwardx-market.json" };

export function officialIndex(pack: (id: AppId) => Pick<AppPack, "name" | "sha256">) {
  return {
    schemaVersion: 1,
    modules: appIds.map(id => ({ id, version: APP_VERSION, url: pack(id).name, sha256: pack(id).sha256 })),
    themes: themeCatalog.map(({ id, name, description, author, version }) => ({
      id, name, description, author, version, url: id + ".zip",
    })),
  };
}

export function publicAddress(value: string, base?: string) {
  const target = new URL(value, base);
  if (!["http:", "https:"].includes(target.protocol) || target.username || target.password ||
      (base?.startsWith("https:") && target.protocol !== "https:")) throw new Error("市场地址无效");
  target.hash = "";
  return target.href;
}

const file = z.object({
  version: z.string().trim().min(1).max(48),
  url: z.string().trim().min(1).max(2048),
  sha256: z.string().regex(/^[0-9a-f]{64}$/i).transform(value => value.toLowerCase()).optional(),
});
const indexSchema = z.object({
  schemaVersion: z.literal(1),
  modules: z.array(file.extend({ id: z.enum(appIds) })).max(128).default([]),
  themes: z.array(file.extend({
    id: z.string().regex(/^[a-z][a-z0-9-]{2,63}$/).refine(id => !PERSONALIZATION_THEME_PRESETS.some(item => item.id === id)),
    name: z.string().trim().min(1).max(100),
    description: z.string().max(512).default(""),
    author: z.string().max(100).default(""),
  })).max(200).default([]),
});

export function parseMarketIndex(value: unknown, url: string) {
  const parsed = indexSchema.safeParse(value);
  if (!parsed.success) throw new Error("市场目录格式错误 " + parsed.error.issues[0].path.join("."));
  const { modules, themes } = parsed.data;
  const ids = new Set<string>();
  for (const entry of [...modules, ...themes]) {
    const key = ("name" in entry ? "theme/" : "module/" + entry.version + "/") + entry.id;
    if (ids.has(key)) throw new Error("市场目录包含重复项目");
    ids.add(key);
    entry.url = publicAddress(entry.url, url);
  }
  return { modules: modules.filter(item => item.version === APP_VERSION), themes };
}
