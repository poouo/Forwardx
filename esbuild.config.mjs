import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { mkdirSync, readFileSync, rmSync, writeFileSync, copyFileSync } from "node:fs";

mkdirSync("dist/management", { recursive: true });
mkdirSync("dist/assets/themes", { recursive: true });
for (const name of ["lucent.webp", "lucent.css"]) {
  copyFileSync("server/assets/themes/" + name, "dist/assets/themes/" + name);
}
mkdirSync("dist/geo", { recursive: true });
for (const name of ["ip2region_v4.xdb.gz", "ip2region_v6.xdb.gz", "LICENSE.txt", "NOTICE.md"]) {
  if (process.argv.includes("--apps") && name.endsWith(".xdb.gz")) {
    rmSync(`dist/geo/${name}`, { force: true });
    continue;
  }
  copyFileSync(`server/assets/ip2region/${name}`, `dist/geo/${name}`);
}
for (const name of ["agent-proxy.sh", "agent-discovery.sh", "install-agent.sh", "forwardx-manage.sh", "install-management.sh", "install-panel-local.sh", "install-panel-docker.sh"]) {
  writeFileSync(`dist/management/${name}`, readFileSync(`scripts/${name}`, "utf8").replace(/\r\n/g, "\n"));
}

const nodeBanner = `
import { createRequire as __forwardxCreateRequire } from 'module';
import { fileURLToPath as __forwardxFileURLToPath } from 'url';
import { dirname as __forwardxDirname } from 'path';
const require = __forwardxCreateRequire(import.meta.url);
const __filename = __forwardxFileURLToPath(import.meta.url);
const __dirname = __forwardxDirname(__filename);
`;
const modular = process.argv.includes("--apps");
const packager = modular ? await import("./scripts/package-apps.ts") : null;
const entries = packager?.serviceEntries ?? {};
const result = await build({
  define: { __PACKAGED_APPS__: String(modular) },
  splitting: modular,
  chunkNames: "shared-[hash]",
  write: !modular,
  metafile: modular,
  entryPoints: {
    ...entries,
    ...(modular ? { "app-runtime": "server/activeRouter.ts" } : {}),
    index: "server/index.ts",
    "migrate-legacy": "server/legacyMigrationCli.ts",
    "reset-admin-password": "server/resetAdminPasswordCli.ts",
  },
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  outdir: "dist",
  // Resolve Drizzle's ESM exports once at build time. Loading hundreds of tiny
  // ESM files concurrently raises startup RSS. Keep the actual DB drivers
  // external and preserve dbRuntime's lazy dialect imports.
  packages: "external",
  plugins: [{
    name: "bundle-drizzle",
    setup(builder) {
      builder.onResolve({ filter: /^drizzle-orm(?:\/|$)/ }, ({ path }) => ({
        path: fileURLToPath(import.meta.resolve(path)),
      }));
    },
  }],
  // Also mark node built-in modules as external
  external: [],
  sourcemap: true,
  // Resolve path aliases
  alias: {
    "@shared": "./shared",
  },
  banner: { js: nodeBanner },
});

if (packager) packager.packageApps(result, nodeBanner);

console.log("Server build complete: dist/index.js, dist/migrate-legacy.js, dist/reset-admin-password.js");
