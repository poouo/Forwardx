import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import type { AnyRouter } from "@trpc/server";
import type { Express } from "express";
import { appIds, type AppCatalog, type AppId, type AppPack, type AppPart } from "../shared/panelApps";
import { APP_VERSION } from "../shared/versions";
import { getDatabaseConfigPath, defaultSqlitePath } from "./dbRuntime";
import { appEnabled } from "./panelApps";

const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const indexPath = path.join(dist, "app-catalog.json");
const catalog: AppCatalog | undefined = existsSync(indexPath) ? JSON.parse(readFileSync(indexPath, "utf8")) : undefined;
export function packageInfo(id: AppId) {
  const entry = catalog?.[id];
  if (!entry) throw new Error("缺少应用目录，请先完成面板构建");
  return entry;
}
function localPath(id: AppId) {
  const dir = path.dirname(getDatabaseConfigPath() || defaultSqlitePath());
  return path.join(dir, "panel-apps", id + "-" + packageInfo(id).sha256 + ".fxmod");
}

export function verifyPack(pack: Pick<AppPack, "bytes" | "sha256">, data: Buffer) {
  if (data.length !== pack.bytes || createHash("sha256").update(data).digest("hex") !== pack.sha256) {
    throw new Error("应用包与当前构建不匹配或文件损坏");
  }
  return data;
}

export function packageAvailability(id: AppId) {
  const pack = packageInfo(id);
  const offline = existsSync(path.join(dist, "app-compat", pack.name));
  return { offline, available: offline || existsSync(localPath(id)) };
}

export async function compatibilityPack(id: AppId) {
  const pack = packageInfo(id);
  return verifyPack(pack, await readFile(path.join(dist, "app-compat", pack.name)));
}

type Service = { bots?: typeof import("./modules/messaging").bots; routes: Record<string, AnyRouter>; runScheduled?: () => Promise<unknown> };
type ServiceCode = { code: string; imports: Array<[number, number, string]> };
declare const __PACKAGED_APPS__: boolean;
export let packageGeneration = 0;
const services = new Map<AppId, Promise<Service>>();

// A package can disappear after a partial upgrade, manual cleanup, or a
// damaged volume while the database still says that the app is enabled. The
// modular runtime must treat that app as unavailable until it is reinstalled.
// The regular bundled build has all optional routes in its main bundle and
// therefore keeps the database state authoritative.
export function isAppPackageAvailable(id: AppId) {
  if (typeof __PACKAGED_APPS__ === "undefined" || !__PACKAGED_APPS__) return true;
  try { return packageAvailability(id).available; }
  catch { return false; }
}

function decode(id: AppId, bytes: Buffer) {
  const payload = JSON.parse(gunzipSync(bytes, { maxOutputLength: 16 << 20 }).toString("utf8"));
  if (payload.id !== id || payload.version !== APP_VERSION || !payload.service?.code) throw new Error("应用包内容异常");
  return payload as { contents: Record<string, string>; service: ServiceCode };
}

async function readPart(id: AppId, part: AppPart) {
  const file = localPath(id);
  const source = existsSync(file) ? file : path.join(dist, "app-compat", packageInfo(id).name);
  const handle = await open(source, "r");
  try {
    const data = Buffer.allocUnsafe(part.bytes);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, part.offset + offset);
      if (!bytesRead) throw new Error("应用包不完整");
      offset += bytesRead;
    }
    return verifyPack(part, data);
  } finally {
    await handle.close();
  }
}

export async function readOperationsGeo(family: 4 | 6) {
  const part = packageInfo("operations").geo?.[family];
  if (!part) throw new Error("运维模块缺少归属地数据");
  return readPart("operations", part);
}

async function readPackage(id: AppId) {
  return decode(id, await readPart(id, packageInfo(id).entry));
}

// Only exact build-pinned bytes reach the ESM loader. Resolve the build's
// import literals against dist so the app shares the host DB, auth and locks.
// Node never reads executable code from a user-controlled filesystem path.
async function importService(id: AppId, service: ServiceCode): Promise<Service> {
  let code = service.code;
  for (const [start, end, specifier] of service.imports) {
    code = code.slice(0, start) + JSON.stringify(import.meta.resolve(specifier)) + code.slice(end);
  }
  const url = "data:text/javascript;base64," + Buffer.from(code + "\n//# sourceURL=forwardx-" + id + ".mjs").toString("base64");
  const entry = await import(url);
  if (!entry.routes || !Object.keys(entry.routes).length) throw new Error("应用缺少服务端接口");
  return entry;
}

export function loadService(id: AppId) {
  let service = services.get(id);
  if (!service) {
    service = readPackage(id).then(body => importService(id, body.service));
    services.set(id, service);
    service.catch(() => { if (services.get(id) === service) services.delete(id); });
  }
  return service;
}

export async function runAppTask(id: "operations" | "announcements") {
  if (typeof __PACKAGED_APPS__ === "undefined" || !__PACKAGED_APPS__) {
    if (id === "operations") return (await import("./operationsDailyReport")).runOperationsDailyReport();
    return (await import("./announcementPublishing")).runScheduledAnnouncementPublishing();
  }
  return (await loadService(id)).runScheduled?.();
}

export async function installPack(id: AppId, base64?: string | Buffer, local = false) {
  const pack = packageInfo(id);
  let bytes: Buffer;
  if (base64 !== undefined) {
    bytes = verifyPack(pack, typeof base64 === "string" ? Buffer.from(base64, "base64") : base64);
  } else if (local) {
    bytes = await compatibilityPack(id);
  } else {
    const response = await fetch("https://github.com/poouo/Forwardx/releases/download/v" + APP_VERSION + "/" + pack.name,
      { signal: AbortSignal.timeout(30000) });
    if (!response.ok || !response.body) throw new Error("下载失败，可用离线包安装");
    const parts: Uint8Array[] = [];
    let size = 0;
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if ((size += value.length) > pack.bytes) throw new Error("应用包大小异常");
        parts.push(value);
      }
    } finally { await reader.cancel(); }
    bytes = verifyPack(pack, Buffer.concat(parts));
  }
  if (typeof __PACKAGED_APPS__ !== "undefined" && __PACKAGED_APPS__) {
    await importService(id, decode(id, bytes.subarray(0, pack.entry.bytes)).service);
  }
  const target = localPath(id);
  const tmp = target + "." + randomUUID();
  await mkdir(path.dirname(target), { recursive: true });
  try {
    await writeFile(tmp, bytes, { flag: "wx", mode: 0o600 });
    await rename(tmp, target);
    packageGeneration++;
  } finally {
    await rm(tmp, { force: true });
  }
}

export async function removePack(id: AppId) {
  services.delete(id);
  packageGeneration++;
  if (!catalog) return;
  const directory = path.dirname(localPath(id));
  if (!existsSync(directory)) return;
  // Remove only this app's installed copies, including older build hashes.
  const ownCopy = new RegExp("^" + id + "-[a-f0-9]{64}\\.fxmod$");
  for (const name of await readdir(directory)) {
    if (ownCopy.test(name)) await rm(path.join(directory, name), { force: true });
  }
}

// Existing installations and restored databases can start completely offline.
// Only the listed client assets may be served. The backend entry is never
// sent to browsers by this middleware or written under the static web root.
export function serveAppAssets(app: Express) {
  if (!catalog) return;
  const owners = new Map(appIds.flatMap(id => catalog[id].files.map(file => ["/" + file, id] as const)));
  app.use(async (req, res, next) => {
    const id = owners.get(req.path);
    if (!id) return next();
    try {
      if (!await appEnabled(id)) { res.sendStatus(404); return; }
      const body = await readPackage(id);
      const js = body.contents[req.path.slice(1)];
      if (typeof js !== "string") throw new Error("应用包内容异常");
      res.type("application/javascript").set("Cache-Control", "private, no-cache").send(js);
    } catch (error) { next(error); }
  });
}
