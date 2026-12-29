import assert from "node:assert/strict";
import test from "node:test";
import { applyManagedTheme, clearManagedTheme, resolveTheme } from "./managedTheme";
import { getPersonalizationThemePreset } from "@shared/personalization";
import { CLASSIC_THEME, themeTemplateFiles, type ThemeDefinition } from "@shared/themes";

function fakeRoot() {
  const styles = new Map<string, string>(), attributes = new Map<string, string>(), nodes: any[] = [];
  let dark = false;
  const root = {
    classList: { contains: () => dark }, style: { setProperty: (key: string, value: string) => styles.set(key, value), removeProperty: (key: string) => styles.delete(key) },
    setAttribute: (key: string, value: string) => attributes.set(key, value), removeAttribute: (key: string) => attributes.delete(key),
    ownerDocument: { getElementById: (id: string) => nodes.find(node => node.id === id), createElement: () => {
      const node = { id: "", textContent: "", remove: () => nodes.splice(nodes.indexOf(node), 1) }; return node;
    }, head: { appendChild: (node: unknown) => nodes.push(node) } },
  } as unknown as HTMLElement;
  return { root, styles, attributes, nodes, dark: () => { dark = true; } };
}

test("switching custom themes and color modes clears old variables, aliases and stylesheet", () => {
  const dom = fakeRoot();
  const definition: ThemeDefinition = { manifest: JSON.parse(themeTemplateFiles()["theme.json"]), css: 'body { border: 0 }', revision: "test" };
  definition.manifest.variables = { light: { "--primary": "red", "--radius": "3px", "--font-sans": "serif" }, dark: { "--primary": "blue" } };
  definition.manifest.views = { shell: { navigation: "top", sidebarWidth: 260, contentWidth: 1400, spacing: "compact" } };
  applyManagedTheme("teal", definition, dom.root);
  assert.equal(dom.styles.get("--primary"), "red");
  assert.equal(dom.styles.get("--color-primary"), "red");
  assert.equal(dom.styles.get("--font-sans"), "serif");
  assert.equal(dom.nodes.length, 1);
  assert.equal(dom.attributes.get("data-theme-navigation"), "top");
  assert.equal(dom.styles.get("--theme-sidebar-width"), "260px");
  assert.equal(dom.styles.get("--theme-content-width"), "1400px");
  dom.dark(); applyManagedTheme("teal", definition, dom.root);
  assert.equal(dom.styles.get("--primary"), "blue");
  assert.equal(dom.nodes.length, 1);
  applyManagedTheme("sakura", null, dom.root);
  assert.equal(dom.styles.get("--primary"), getPersonalizationThemePreset("sakura").dark.primary);
  assert.equal(dom.styles.has("--radius"), false);
  assert.equal(dom.styles.has("--font-sans"), false);
  assert.equal(dom.styles.has("--theme-sidebar-width"), false);
  assert.equal(dom.attributes.has("data-theme-navigation"), false);
  assert.equal(dom.nodes.length, 0);
  assert.equal(dom.attributes.get("data-forwardx-theme"), "sakura");
  clearManagedTheme(dom.root);
  assert.equal(dom.styles.size, 0); assert.equal(dom.attributes.size, 0);
});

test("classic keeps the original layout until configured and overrides preserve package defaults", () => {
  assert.equal(resolveTheme(CLASSIC_THEME, null), null);
  const classic = resolveTheme(CLASSIC_THEME, null, { navigation: "top" });
  assert.equal(classic?.manifest.views?.shell?.navigation, "top");
  assert.equal(classic?.manifest.views?.hosts, undefined);
  const original: ThemeDefinition = {
    manifest: JSON.parse(themeTemplateFiles()["theme.json"]), css: "/* custom */", revision: "abc",
  };
  const theme = { ...CLASSIC_THEME, id: original.manifest.id, revision: "abc", builtin: false };
  const before = structuredClone(original);
  const result = resolveTheme(theme, original, { spacing: "compact", loginLayout: "centered" });
  assert.equal(result?.manifest.views?.shell?.contentWidth, 1600);
  assert.equal(result?.manifest.views?.shell?.spacing, "compact");
  assert.equal(result?.manifest.views?.login?.layout, "centered");
  assert.deepEqual(result?.manifest.views?.hosts, original.manifest.views?.hosts);
  assert.equal(result?.css, original.css);
  assert.deepEqual(original, before);
  assert.equal(resolveTheme(theme, original, {}), original);
});

test("motes honor explicit overrides only on themes that declare them", () => {
  const definition: ThemeDefinition = { manifest: JSON.parse(themeTemplateFiles()["theme.json"]), css: "", revision: "demo" };
  assert.equal(resolveTheme(CLASSIC_THEME, definition, { motes: true }), definition);
  definition.manifest.effects = { motes: true };
  definition.wallpaperUrl = "data:image/webp;base64,dGVzdA==";
  assert.equal(resolveTheme(CLASSIC_THEME, definition, { motes: false })?.wallpaperUrl, definition.wallpaperUrl);
  assert.equal(resolveTheme(CLASSIC_THEME, definition, { motes: false })?.manifest.effects?.motes, false);
  assert.equal(resolveTheme(CLASSIC_THEME, definition)?.manifest.effects?.motes, true);
});
