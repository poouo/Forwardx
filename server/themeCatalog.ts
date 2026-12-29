import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { TRPCError } from "@trpc/server";
import type { ThemeManifest } from "../shared/themes";

// Served by the panel so the gallery is usable on offline installations too.
const editions: { manifest: ThemeManifest; css?: string }[] = [
  {
    manifest: {
      apiVersion: 1, id: "forwardx-lucent", name: "浮光蝶影", version: "1.0.1", author: "ForwardX",
      description: "银发少女与青蝶，搭配半透明侧栏、轻盈卡片和浮动的微光", stylesheet: "theme.css", base: "teal",
      wallpaper: "lucent.webp", effects: { motes: true },
      variables: {
        light: {
          "--background": "#ebf3f7", "--foreground": "#142d45", "--card": "#fbfeff", "--card-foreground": "#142d45",
          "--primary": "#00747b", "--primary-foreground": "#ffffff", "--secondary": "#d7efef", "--secondary-foreground": "#135363",
          "--muted": "#e8eff6", "--muted-foreground": "#38566e", "--accent": "#d3f5f3", "--accent-foreground": "#005762",
          "--popover": "#fbfeff", "--popover-foreground": "#142d45", "--border": "#cee0e9", "--input": "#b7d0dd",
          "--ring": "#0e9eaa", "--sidebar": "#f8fdfff0", "--sidebar-foreground": "#233f57", "--sidebar-accent": "#d9f4f2",
          "--sidebar-accent-foreground": "#025b61", "--sidebar-border": "#c9dfe7", "--sidebar-primary": "#00747b", "--lucent-warning": "#985011",
          "--chart-1": "#008888", "--chart-2": "#3669cb", "--chart-3": "#8563c3", "--chart-4": "#127ba3", "--chart-5": "#bf5c53",
          "--pearl-glass": "#fbfeffe6", "--pearl-surface": "#f6fcfff2", "--pearl-highlight": "#ffffff",
          "--theme-glow": "#168f9f32", "--lucent-line": "#17b2b1", "--radius": ".85rem",
        },
        dark: {
          "--background": "#091727", "--foreground": "#edfaff", "--card": "#10283e", "--card-foreground": "#edfaff",
          "--primary": "#67eedf", "--primary-foreground": "#062838", "--secondary": "#1c4054", "--secondary-foreground": "#b9f9f5",
          "--muted": "#1a3249", "--muted-foreground": "#bed9e9", "--accent": "#1c4759", "--accent-foreground": "#d3ffff",
          "--popover": "#112942", "--popover-foreground": "#edfaff", "--border": "#28485f", "--input": "#365b77",
          "--ring": "#6aefe5", "--sidebar": "#0b2034f0", "--sidebar-foreground": "#eefaff", "--sidebar-accent": "#1c4154",
          "--sidebar-accent-foreground": "#b8fff7", "--sidebar-border": "#28485f", "--sidebar-primary": "#72ffeb", "--lucent-warning": "#ffcb81",
          "--chart-1": "#59f0e0", "--chart-2": "#86afff", "--chart-3": "#c5abff", "--chart-4": "#61d6ff", "--chart-5": "#ffa48f",
          "--pearl-glass": "#0b2034e8", "--pearl-surface": "#0c2034f2", "--pearl-highlight": "#ceffff19",
          "--theme-glow": "#47e6eb30", "--lucent-line": "#6cf4ed",
        },
      },
      views: {
        shell: { sidebarWidth: 232 },
        hosts: { gap: 14 },
        login: { layout: "reversed", showArtwork: false, showFeatures: false, eyebrow: "LUCENT",
          heroTitle: { "zh-CN": "浮光蝶影", en: "Lucent" },
          heroDescription: { "zh-CN": "微光掠过，蝶翼轻展。", en: "A flicker of light, a flutter of wings." } },
      },
    },
  },
  {
    manifest: {
      apiVersion: 1, id: "forwardx-tide", name: "Tide", version: "1.0.1", author: "ForwardX",
      description: "松石色窄边栏与紧凑的自适应主机网格", stylesheet: "theme.css", base: "teal",
      variables: {
        light: { "--background": "#edf5f5", "--sidebar": "#103c40", "--sidebar-foreground": "#dcfafa", "--card": "#ffffff" },
        dark: { "--background": "#081e21", "--sidebar": "#0d3235", "--sidebar-foreground": "#dcfafa", "--card": "#112e31" },
      },
      views: { shell: { spacing: "compact", sidebarWidth: 218 }, hosts: { cardLayout: "grid", gap: 12 }, login: { layout: "reversed" } },
    },
    css: `[data-theme-part="sidebar"] { background:var(--sidebar); color:var(--sidebar-foreground); --muted-foreground:#b1d9da; }
[data-theme-part="card"] { border-radius:8px; box-shadow:none; border-inline-start:3px solid var(--primary); }
[data-theme-part="button"],[data-theme-part="input"] { border-radius:6px; }
[data-theme-part="header"] { background:var(--card); border-bottom:1px solid color-mix(in srgb,var(--primary) 24%, transparent); }
[data-theme-part="host-grid"][data-theme-host-layout="grid"] { grid-template-columns:repeat(auto-fill,minmax(min(100%,322px),1fr)); }
[data-theme-part="host-grid"][data-theme-host-layout="grid"].standard-card-grid-compact { grid-template-columns:repeat(auto-fill,minmax(min(100%,266px),1fr)); }
[data-theme-host-card] { min-height:0; }
[data-theme-host-card] .pearl-card-header { padding:10px 13px 4px; }
[data-theme-part="host-card"].host-card-mode-content { padding:0 13px 12px; }
[data-theme-part="host-address"] { opacity:1; filter:none; }
[data-theme-part="host-metrics"] > div { margin-block:0 9px; }
[data-theme-part="host-metrics"] > :last-child { margin-bottom:0; }
[data-theme-part="host-resources"] .pearl-progress { height:5px; }
[data-theme-part="host-resources"] .pearl-progress[data-theme-level="critical"] > div { background:#e64a57; }`,
  },
  {
    manifest: {
      apiVersion: 1, id: "forwardx-iris", name: "Iris", version: "1.0.1", author: "ForwardX",
      description: "顶部导航、紫藤色卡片与居中登录页", stylesheet: "theme.css", base: "wisteria",
      variables: {
        light: { "--background": "#f5f3fc", "--sidebar": "#eeebfc", "--card": "#fffeff", "--radius": "1rem" },
        dark: { "--background": "#171421", "--sidebar": "#231d34", "--card": "#262139", "--radius": "1rem" },
      },
      views: { shell: { navigation: "top", contentWidth: 1600 }, hosts: { cardLayout: "grid", gap: 16 }, login: { layout: "centered" } },
    },
    css: `[data-theme-part="sidebar"] { background:var(--sidebar); }
[data-theme-part="header"] { background:var(--card); box-shadow:0 4px 24px #7050b510; }
.top-navigation { padding:4px; background:var(--background); border-radius:26px; }
.top-navigation button:is([data-active="true"],[aria-current="page"]) { background:var(--card); box-shadow:0 2px 9px #5e3e9725; font-weight:600; }
[data-theme-part="host-grid"][data-theme-host-layout="grid"] { grid-template-columns:repeat(auto-fill,minmax(min(100%,336px),1fr)); }
[data-theme-part="host-grid"][data-theme-host-layout="grid"].standard-card-grid-compact { grid-template-columns:repeat(auto-fill,minmax(min(100%,274px),1fr)); }
[data-theme-part="card"] { border-radius:20px; box-shadow:0 6px 24px #5e3e9712; border-color:color-mix(in srgb,var(--primary) 14%, transparent); }
[data-theme-part="button"] { border-radius:18px; }
[data-theme-part="content"] { background:radial-gradient(ellipse at 20% 0%,#9479ec18,transparent 65%); }`,
  },
];

export const themeCatalog = editions.map(({ manifest }) => ({ ...manifest, preview: "preview.jpg" }));

export async function catalogArchive(id: string) {
  const entry = editions.find(item => item.manifest.id === id);
  if (!entry) throw new TRPCError({ code: "NOT_FOUND", message: "主题不存在" });
  const { strToU8, zipSync } = await import("fflate");
  const files: Record<string, Uint8Array> = {};
  const screenshot = id.replace(/^forwardx-/, "");
  const source = new URL(`../client/public/themes/screenshots/${screenshot}.jpg`, import.meta.url);
  files["preview.jpg"] = await readFile(existsSync(source) ? source : new URL(`../client/dist/themes/screenshots/${screenshot}.jpg`, import.meta.url));
  if (id === "forwardx-lucent") {
    files["lucent.webp"] = await readFile(new URL("./assets/themes/lucent.webp", import.meta.url));
    files["theme.css"] = await readFile(new URL("./assets/themes/lucent.css", import.meta.url));
  } else if (entry.css) files["theme.css"] = strToU8(entry.css);
  return Buffer.from(zipSync({
    "theme.json": strToU8(JSON.stringify({ ...entry.manifest, preview: "preview.jpg" }, null, 2)),
    ...files,
  }, { mtime: new Date("2026-01-01T00:00:00Z") }));
}
