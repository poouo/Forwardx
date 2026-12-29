import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { zipSync, strToU8 } from "fflate";
import { randomBytes } from "node:crypto";
import { themeTemplateFiles } from "../shared/themes";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "forwardx-themes-"));
process.env.DATABASE_TYPE = "sqlite";
process.env.SQLITE_PATH = path.join(directory, "themes.db");
process.env.DATABASE_CONFIG_PATH = path.join(directory, "database.json");
process.env.FORWARDX_LOG_DIR = path.join(directory, "logs");
let runtime: typeof import("./dbRuntime");
let router: typeof import("./routers/themes").themesRouter;
let settings: typeof import("./repositories/settingsRepository");
const context = (role?: string) => ({ user: role ? { id: role === "admin" ? 1 : 2, role, username: role, accountEnabled: true } : null, req: { headers: {}, socket: {} }, res: {}, authSession: null, authFailureReason: null }) as any;
const archive = (version = "1.0.0") => {
  const files = themeTemplateFiles();
  files["theme.json"] = JSON.stringify({ ...JSON.parse(files["theme.json"]), version });
  return Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([name, value]) => [name, strToU8(value)])))).toString("base64");
};

before(async () => {
  runtime = await import("./dbRuntime");
  await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.SQLITE_PATH! } });
  await (await import("./dbSchema")).ensureDatabaseSchema();
  settings = await import("./repositories/settingsRepository");
  router = (await import("./routers/themes")).themesRouter;
});
after(async () => { await runtime?.closeDatabase(); fs.rmSync(directory, { recursive: true, force: true }); });

test("theme administration is denied to anonymous and ordinary users", async () => {
  for (const role of [undefined, "user"]) {
    const caller = router.createCaller(context(role));
    const expected = role ? "FORBIDDEN" : "UNAUTHORIZED";
    for (const action of [() => caller.list(),
      () => caller.preferences({ id: "ink" }), () => caller.configure({ id: "ink", revision: "builtin-v1", layout: {}, background: {}, base: "ink" }), () => caller.install({ archiveBase64: archive() }), () => caller.activate({ id: "ink" }), () => caller.remove({ id: "ink" }), () => caller.template(), () => caller.capabilities(), () => caller.importUrl({ url: "http://127.0.0.1/private" })]) {
      await assert.rejects(action(), error => (error as any).code === expected);
    }
  }
});

test("install, activate, replace and delete preserve the live theme until explicit activation", async () => {
  const caller = router.createCaller(context("admin"));
  const anonymous = router.createCaller(context());
  await settings.setSettings({ personalizationTheme: "sakura" });
  assert.equal((await caller.list()).active.base, "sakura");
  assert.equal((await caller.list()).themes.length, 1);
  const installed = await caller.install({ archiveBase64: archive() });
  assert.equal((await caller.list()).active.base, "sakura");
  assert.equal((await caller.list()).themes.length, 2);
  await assert.rejects(caller.install({ archiveBase64: archive() }), error => (error as any).code === "CONFLICT");
  await assert.rejects(anonymous.styles({ id: installed.id, revision: installed.revision }), error => (error as any).code === "NOT_FOUND");
  await caller.activate({ id: installed.id });
  const publicTheme = await anonymous.styles({ id: installed.id, revision: installed.revision });
  assert.equal(publicTheme.manifest.id, installed.id);
  await assert.rejects(caller.remove({ id: installed.id }), error => (error as any).code === "CONFLICT");
  await assert.rejects(caller.install({ archiveBase64: archive("1.1.0"), replace: true }), error => (error as any).code === "CONFLICT");
  await caller.activate({ id: "ink" });
  const upgraded = await caller.install({ archiveBase64: archive("1.1.0"), replace: true });
  assert.notEqual(upgraded.revision, installed.revision);
  assert.equal((await caller.list()).active.id, "ink");
  await assert.rejects(anonymous.styles({ id: installed.id, revision: installed.revision }), error => (error as any).code === "NOT_FOUND");
  await caller.remove({ id: installed.id });
  await assert.rejects(caller.activate({ id: installed.id }), error => (error as any).code === "NOT_FOUND");
  await assert.rejects(caller.remove({ id: "ink" }), error => (error as any).code === "BAD_REQUEST");
});

test("capabilities and templates expose usable versioned development contracts", async () => {
  const caller = router.createCaller(context("admin"));
  const capabilities = await caller.capabilities();
  assert.equal(capabilities.apiVersion, 1);
  assert.ok(capabilities.formats.includes("rar"));
  assert.ok(capabilities.parts.includes("sidebar"));
  assert.ok(capabilities.features.includes("host-fields"));
  assert.equal(capabilities.fields["host.cpuUsage"].format, "percent");
  assert.equal(Object.hasOwn(capabilities.fields, "host.agentToken"), false);
  const template = await caller.template({ base: "forest" });
  const parsed = await (await import("./themePackage")).parseThemePackage(Buffer.from(template.archiveBase64, "base64"));
  assert.equal(parsed.manifest.base, "forest");
  assert.ok(parsed.manifest.views?.hosts?.card);
  await assert.rejects(caller.install({ archiveBase64: "!!!!" }), error => (error as any).code === "BAD_REQUEST");
});

test("large Base64 archives can be installed, persisted and served after activation", async () => {
  const caller = router.createCaller(context("admin"));
  const values: Record<string, Uint8Array> = Object.fromEntries(Object.entries(themeTemplateFiles()).map(([name, text]) => [name, strToU8(text)]));
  values["assets/background.webp"] = randomBytes(8 * 1024 * 1024);
  values["assets/interface.woff2"] = randomBytes(5 * 1024 * 1024);
  values["theme.css"] = strToU8('body { background-image: url("assets/background.webp"); } @font-face { font-family: Theme; src: url("assets/interface.woff2"); }');
  const encoded = Buffer.from(zipSync(values)).toString("base64");
  assert.ok(encoded.length > 10 * 1024 * 1024);
  const installed = await caller.install({ archiveBase64: encoded });
  await caller.activate({ id: installed.id });
  const theme = await router.createCaller(context()).styles({ id: installed.id, revision: installed.revision });
  assert.ok(theme.css.length > 16 * 1024 * 1024, "embedded images and fonts may exceed the old total registry limit");
  assert.ok(theme.css.includes("data:image/webp;base64,"));
  await caller.activate({ id: "ink" });
  await caller.remove({ id: installed.id });
});

test("legacy palettes and uploaded wallpaper survive switching, editing offline, upgrades and reinstallation", async () => {
  const caller = router.createCaller(context("admin"));
  const background = {
    source: "upload" as const, opacity: 0.38, blur: 9, selectedId: "old", url: "", urlType: "image" as const,
    images: [{ id: "old", name: "old", dataUrl: "data:image/png;base64,AAAA", size: 3, createdAt: 101 }],
  };
  const raw = JSON.stringify(background);
  await settings.setSettings({ personalizationTheme: "wisteria", personalizationBackground: raw, siteTitle: "Keep this" });
  const classic = await caller.preferences({ id: "ink" });
  assert.equal(classic.theme.base, "wisteria");
  assert.deepEqual(classic.background, background);
  const v1 = await caller.install({ archiveBase64: archive() });
  const id = v1.id;
  await caller.configure({ id, revision: v1.revision, base: v1.base, layout: { navigation: "top" },
    background: { source: "url", urlType: "video", url: "https://example.com/video.mp4" } });
  assert.equal(await settings.getSetting("personalizationBackground"), raw);
  await caller.activate({ id });
  assert.equal((await caller.preferences({ id })).background.urlType, "video");
  assert.equal((await caller.list()).active.layout?.navigation, "top");
  assert.equal((await settings.getAllSettings())["themeWallpaper:ink"], undefined);
  assert.deepEqual((await caller.preferences({ id: "ink" })).background, background);
  await caller.activate({ id: "ink" });
  assert.equal((await caller.list()).active.base, "wisteria");
  assert.equal(await settings.getSetting("personalizationBackground"), raw);
  const v2 = await caller.install({ archiveBase64: archive("1.2.0"), replace: true });
  await assert.rejects(caller.configure({ id, revision: v1.revision, base: "ink", layout: {}, background: {} }), /主题版本已变更/);
  assert.equal((await caller.preferences({ id })).theme.revision, v2.revision);
  assert.equal((await caller.preferences({ id })).layout.navigation, "top");
  await caller.remove({ id });
  await caller.install({ archiveBase64: archive() });
  assert.equal((await caller.preferences({ id })).background.urlType, "video");
  await caller.remove({ id, clearSettings: true });
  await caller.install({ archiveBase64: archive() });
  const clean = await caller.preferences({ id });
  assert.deepEqual(clean.layout, {});
  assert.equal(clean.background.source, "none");
  await caller.remove({ id });
  assert.equal(await settings.getSetting("siteTitle"), "Keep this");
});

test("an existing active custom theme owns its legacy wallpaper and retains it after switching back", async () => {
  const caller = router.createCaller(context("admin"));
  const installed = await caller.install({ archiveBase64: archive() });
  const raw = JSON.stringify({ source: "builtin", selectedId: "anime-3", opacity: 0.5, blur: 3 });
  await settings.setSettings({
    personalizationTheme: installed.base, personalizationBackground: raw,
    personalizationActiveTheme: JSON.stringify(installed), classicPalette: null, "themeWallpaper:ink": null,
  });
  assert.equal((await caller.list()).active.id, installed.id);
  assert.equal((await caller.preferences({ id: installed.id })).background.selectedId, "anime-3");
  assert.equal(await settings.getSetting("personalizationBackground"), raw);
  await caller.activate({ id: "ink" });
  assert.equal((await caller.preferences({ id: "ink" })).background.source, "none");
  await caller.configure({ id: "ink", revision: "builtin-v1", base: "forest", background: {}, layout: { spacing: "compact" } });
  await caller.activate({ id: installed.id });
  assert.equal(await settings.getSetting("personalizationBackground"), raw);
  await caller.activate({ id: "ink" });
  assert.equal((await caller.list()).active.base, "forest");
  assert.equal((await caller.list()).active.layout?.spacing, "compact");
  await caller.remove({ id: installed.id });
});

test("gallery previews and downloadable ZIPs pass the same validator without switching themes", async () => {
  const caller = router.createCaller(context("admin"));
  const { themeCatalog: catalog, catalogArchive } = await import("./themeCatalog");
  const { active } = await caller.list();
  assert.ok(catalog.length >= 2);
  for (const { id } of catalog) {
    const bytes = await catalogArchive(id);
    const preview = await (await import("./themePackage")).parseThemePackage(bytes);
    const archiveBase64 = bytes.toString("base64");
    const installed = await caller.install({ archiveBase64 });
    assert.equal(installed.revision, preview.revision);
    assert.deepEqual((await caller.list()).active, active);
    await caller.remove({ id });
  }
});

test("explicit uninstall of the active theme restores Classic atomically, reinstall keeps its wallpaper", async () => {
  const caller = router.createCaller(context("admin"));
  const { id } = await caller.install({ archiveBase64: archive() });
  const raw = JSON.stringify({ source: "builtin", selectedId: "anime-3", opacity: 0.32, blur: 6 });
  await settings.setSettings({ personalizationTheme: "sakura", personalizationBackground: raw });
  await caller.activate({ id });
  const custom = JSON.stringify({ source: "url", url: "https://example.org/photo.webp" });
  await settings.setSetting("personalizationBackground", custom);
  await caller.remove({ id, restoreClassic: true });
  assert.equal((await caller.list()).active.base, "sakura");
  assert.equal(await settings.getSetting("personalizationBackground"), raw);
  await assert.rejects(caller.remove({ id: "ink", restoreClassic: true, clearSettings: true }));
  await caller.install({ archiveBase64: archive() });
  assert.equal((await caller.preferences({ id })).background.url, "https://example.org/photo.webp");
  await caller.remove({ id, clearSettings: true });
});

test("market sources are administrator-only, persist independently and never remove installed themes", async () => {
  const { marketRouter } = await import("./routers/market");
  const caller = marketRouter.createCaller(context("admin"));
  const nonAdmin = marketRouter.createCaller(context("user"));
  const sample = { name: "One", url: "https://example.org/market.json" };
  await assert.rejects(nonAdmin.save(sample), error => (error as any).code === "FORBIDDEN");
  await assert.rejects(nonAdmin.sources());
  await assert.rejects(nonAdmin.list("official"));
  await assert.rejects(caller.remove("official"));
  assert.deepEqual((await caller.sources()).map(s => s.id), ["official"]);
  const [one] = await caller.save(sample);
  await assert.rejects(caller.save({ ...sample, name: "Duplicate" }));
  const [, two, three] = await caller.addMany([
    { name: "Two", url: "https://example.org/two.json" },
    { name: "Three", url: "https://example.net/three.json" },
  ]);
  await assert.rejects(caller.addMany([
    { name: "Four", url: "https://example.org/four.json" }, sample,
  ]));
  assert.equal((await caller.sources()).length, 4);
  await caller.save({ id: one.id, name: "Renamed", url: "https://example.org/updated.json" });
  const themes = router.createCaller(context("admin"));
  const { marketListing, marketTheme } = await import("./market");
  const { APP_VERSION } = await import("../shared/versions");
  const groups = await marketListing("all", true, async url => {
    if (url === three.url) throw new Error("unavailable");
    return Buffer.from(JSON.stringify({ schemaVersion: 1,
      modules: [{ id: "tickets", version: APP_VERSION, url: "tickets.fxmod" }],
      themes: [{ id: "my-teal-theme", version: "1.0.0", name: "Demo", url: "demo.zip" }],
    }));
  });
  assert.equal(groups.length, 4);
  assert.equal(groups[3].error, "unavailable");
  assert.equal(groups[1].modules[0].origin, "Renamed · example.org");
  assert.equal(groups[2].themes[0].origin, "Two · example.org");
  assert.notEqual(groups[1].modules[0].selection.source, groups[2].modules[0].selection.source);
  const target = groups[2].themes[0];
  const selection = { ...target.selection, id: target.id };
  const { bytes, entry, origin } = await marketTheme(selection, async url => {
    assert.equal(url, "https://example.org/demo.zip");
    return Buffer.from(archive(), "base64");
  });
  const { installTheme } = await import("./repositories/themeRepository");
  const { id } = await installTheme(bytes, false, entry, origin);
  await caller.remove(two.id);
  await assert.rejects(marketTheme(selection), /市场源不存在/);
  await caller.remove(three.id);
  assert.equal((await themes.list()).origins[id], "Two · example.org");
  assert.deepEqual((await caller.sources()).map(s => s.name), ["官方市场", "Renamed"]);
  await caller.remove(one.id);
  await assert.rejects(caller.list(one.id), /市场源不存在/);
  assert.equal((await themes.preferences({ id })).theme.id, id);
  await themes.remove({ id, clearSettings: true });
});

test("a mismatched market package is rejected before changing installed state", async () => {
  const { installTheme } = await import("./repositories/themeRepository");
  await assert.rejects(installTheme(Buffer.from(archive(), "base64"), false, { id: "different", version: "1.0.0" }), /不匹配/);
  assert.equal((await router.createCaller(context("admin")).list()).themes.length, 1);
});

test("Lucent embeds its own artwork and remembers the disabled effect across activation", async () => {
  const caller = router.createCaller(context("admin"));
  const { catalogArchive } = await import("./themeCatalog");
  const archiveBase64 = (await catalogArchive("forwardx-lucent")).toString("base64");
  const { id, revision, base } = await caller.install({ archiveBase64 });
  const { definition } = await caller.preferences({ id });
  assert.ok(definition?.wallpaperUrl?.startsWith("data:image/webp;base64,"));
  assert.ok(!definition?.css.includes("url("));
  assert.equal((await caller.preferences({ id })).background.source, "theme");
  assert.equal(definition?.manifest.effects?.motes, true);
  await caller.activate({ id });
  assert.equal((await caller.preferences({ id })).background.source, "theme");
  await caller.configure({ id, revision, base, layout: { motes: false }, background: { source: "theme", opacity: 0.37, blur: 8 } });
  await caller.activate({ id: "ink" });
  await caller.activate({ id });
  const saved = await caller.preferences({ id });
  assert.equal(saved.layout.motes, false);
  assert.equal(saved.background.source, "theme");
  assert.equal(saved.background.opacity, 0.37);
  assert.equal(saved.background.blur, 8);
  await caller.configure({ id, revision, base, layout: saved.layout, background: { source: "none" } });
  await caller.activate({ id: "ink" });
  await caller.activate({ id });
  assert.equal((await caller.list()).active.layout?.motes, false);
  assert.equal((await caller.preferences({ id })).background.source, "none");
  await caller.remove({ id, restoreClassic: true, clearSettings: true });
});

test("saved single-column preference is retired without resetting the rest of the theme", async () => {
  const { activeThemeSummary } = await import("./repositories/themeRepository");
  const id = activeThemeSummary({}).id;
  const layout = { navigation: "top", spacing: "compact", loginLayout: "centered" };
  assert.deepEqual(activeThemeSummary({ ["themeLayout:" + id]: JSON.stringify({ ...layout, cardLayout: "rows" }) }).layout, layout);
});

test("retired right navigation follows theme defaults without losing spacing", async () => {
  const { activeThemeSummary } = await import("./repositories/themeRepository");
  const id = activeThemeSummary({}).id;
  assert.deepEqual(activeThemeSummary({ ["themeLayout:" + id]: JSON.stringify({ navigation: "right", spacing: "compact" }) }).layout, { spacing: "compact" });
});
