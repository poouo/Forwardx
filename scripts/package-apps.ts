import ts from "typescript";
import path from "node:path";
import type { BuildResult } from "esbuild";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { apps, appIds, maxAppBytes, type AppCatalog } from "../shared/panelApps";
import { APP_VERSION } from "../shared/versions";

export const serviceEntries = Object.fromEntries(appIds.map(id => ["service-" + id, "server/modules/" + id + ".ts"]));

// The optional entry shares the host's ESM chunks. Store offsets of literal
// imports at build time, so runtime loading requires no compiler or parser.
function serviceCode(text: string, banner: string) {
  if (!text.startsWith(banner)) throw new Error("Unexpected service entry format");
  const code = text.slice(banner.length)
    .replace(/^\/\/# sourceMappingURL=.*$/m, "");
  const file = ts.createSourceFile("app.mjs", code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const imports: Array<[number, number, string]> = [];
  function visit(node: ts.Node) {
    const ref = ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? node.moduleSpecifier :
      ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword ? node.arguments[0] : undefined;
    if (ref) {
      if (!ts.isStringLiteral(ref)) throw new Error("App service imports must be literal");
      imports.push([ref.getStart(file), ref.getEnd(), ref.text]);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return { code, imports: imports.reverse() };
}

export function packageApps(result: BuildResult, banner: string) {
  // Fail the release if a static import pulls optional business routes into core.
  for (const [file, entry] of Object.entries(result.metafile!.outputs)) {
    if (path.basename(file).startsWith("service-")) continue;
    for (const input of Object.keys(entry.inputs)) {
      if (/^server\/(modules\/|routers\/(plans|billing|trafficBilling|affiliates|operations|supportTickets|announcements|lookingGlass|telegram|discord)\.ts$|(payment|telegramBot|discordBot)\.ts$|repositories\/supportTicketRepository\.ts$)/.test(input)) {
        throw new Error("Optional server code included in core: " + input);
      }
    }
  }
  const output = result.outputFiles!;
  const services = new Map<string, string>();
  // Remove only obsolete generated chunks from previous incremental builds.
  const keep = new Set(output.map(file => path.basename(file.path)));
  for (const name of readdirSync("dist")) {
    if (/^shared-[A-Z0-9]{8}\.js(?:\.map)?$/.test(name) && !keep.has(name)) rmSync(path.join("dist", name));
  }
  for (const file of output) {
    const name = path.basename(file.path);
    if (name.startsWith("service-")) {
      if (name.endsWith(".js")) services.set(name, file.text);
    } else {
      writeFileSync(file.path, file.contents);
    }
  }
  // Split only dynamic page entries. Shared chunks and the Capacitor build stay intact.
  const root = "client/dist/";
  const manifest = JSON.parse(readFileSync(root + ".vite/manifest.json", "utf8"));
  const catalog = {} as AppCatalog;
  const dir = "dist/app-compat/";
  mkdirSync(dir, { recursive: true });
  for (const id of appIds) {
    const contents: Record<string, string> = {};
    for (const page of apps[id].pages) {
      const key = "client/src/pages/" + page + ".tsx";
      const entry = manifest[key];
      if (!entry?.isDynamicEntry || !/^assets\/[\w.-]+\.js$/.test(entry.file) ||
        Object.values<any>(manifest).some(chunk => chunk.imports?.includes(key))) {
        throw new Error("Optional page must be a standalone dynamic entry: " + key);
      }
      contents[entry.file] = readFileSync(root + entry.file, "utf8");
    }
    const name = "forwardx-" + id + "-v" + APP_VERSION + ".fxmod";
    const source = services.get("service-" + id + ".js");
    if (!source) throw new Error("Missing app service " + id);
    const service = serviceCode(source, banner);
    // Store already-compressed XDBs as separate ranges. No geo buffers are
    // allocated to open the dashboard or to activate the operations router.
    const parts: Buffer[] = [];
    let offset = 0;
    const append = (data: Buffer) => {
      const part = { offset, bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") };
      parts.push(data);
      offset += data.length;
      return part;
    };
    const entry = append(gzipSync(JSON.stringify({ id, version: APP_VERSION, contents, service }), { level: 9 }));
    const geo = id === "operations" ? {
      4: append(readFileSync("server/assets/ip2region/ip2region_v4.xdb.gz")),
      6: append(readFileSync("server/assets/ip2region/ip2region_v6.xdb.gz")),
    } : undefined;
    const bytes = Buffer.concat(parts);
    if (bytes.length > maxAppBytes) throw new Error("Module exceeds upload limit: " + name);
    catalog[id] = { name, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), files: Object.keys(contents), entry, geo };
    // Kept outside the web root for offline upgrades and air-gapped installs.
    writeFileSync(dir + name, bytes);
  }
  writeFileSync("dist/app-catalog.json", JSON.stringify(catalog));
  for (const { files } of Object.values(catalog)) {
    for (const file of files) for (const suffix of ["", ".gz", ".br"]) rmSync(root + file + suffix, { force: true });
  }
  console.log("Packaged", appIds.length, "official applications");
}
