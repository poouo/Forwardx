import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { getLanguagePreference, initializeLanguage, setLanguagePreference, t } from "@/i18n";
import { GlobeEditor, GlobeSceneBoundary, GlobeWorkspace, globeTooltip, globeViewportSize, resolveGlobeThemeColor, type useGlobeScene } from "./GlobeWorkspace";
import { Vector3 } from "three";
import { globeBorderPositions, globeCoordinates, globeCountryFillPositions, globePosition, globeRenderPixelRatio } from "@/lib/globeSurface";
import { countryBorderEdges, countryDisplayName, countryEdgeIsVisible, countrySvgPath, createCountryPicker, flatMapLinePath, projectFlatMap, type GlobeCountry } from "@/lib/mapGeography";

function scene(ready = true, motionEnabled = true) {
  return {
    containerRef: { current: null }, globeRef: { current: undefined }, ready, setReady() {},
    size: { width: 720, height: 580 }, rotating: true, setRotating() {}, reset() {}, zoom() {}, focus() {}, motionEnabled,
    primary: "#236de9", dark: false, autoRotate: motionEnabled,
  } as ReturnType<typeof useGlobeScene>;
}

test("globe fits the available stage width instead of imposing desktop minimums", () => {
  assert.deepEqual(globeViewportSize(488.4, 800), { width: 488, height: 510 });
  assert.deepEqual(globeViewportSize(1200, 1600), { width: 1200, height: 720 });
  assert.deepEqual(globeViewportSize(0, 400), { width: 1, height: 460 });
});

test("globe tooltips escape every user-controlled field and reject CSS injection", () => {
  const html = globeTooltip({ title: '<img src=x onerror="alert(1)">', color: 'red; background:url(x)', status: "<online>", rows: [{ label: '"IP"', value: "<script>bad</script>&'" }], action: "<edit>" });
  assert.match(html, /class="globe-tooltip"/);
  assert.match(html, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
  assert.match(html, /&lt;script&gt;bad&lt;\/script&gt;&amp;&#39;/);
  assert.match(html, /background:#236de9/);
  assert.doesNotMatch(html, /<img|<script|background:url|onmouseover=/);
});

test("OKLCH theme colors are converted to sRGB for WebGL rather than falling back to blue", () => {
  assert.equal(resolveGlobeThemeColor("#ABC123", "#236de9"), "#ABC123");
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const originalCss = Object.getOwnPropertyDescriptor(globalThis, "CSS");
  let fillStyle = "";
  try {
    Object.defineProperty(globalThis, "CSS", { configurable: true, value: { supports: () => true } });
    Object.defineProperty(globalThis, "document", { configurable: true, value: { createElement: () => ({ getContext: () => ({ set fillStyle(value: string) { fillStyle = value; }, fillRect() {}, getImageData: () => ({ data: [15, 118, 110, 255] }) }) }) } });
    assert.equal(resolveGlobeThemeColor("oklch(0.50 0.14 180)", "#236de9"), "#0f766e");
    assert.equal(fillStyle, "oklch(0.50 0.14 180)");
    Object.defineProperty(globalThis, "document", { configurable: true, value: { createElement() { throw new Error("Canvas access blocked"); } } });
    assert.equal(resolveGlobeThemeColor("oklch(0.50 0.14 180)", "#236de9"), "#236de9");
  } finally {
    if (originalDocument) Object.defineProperty(globalThis, "document", originalDocument); else Reflect.deleteProperty(globalThis, "document");
    if (originalCss) Object.defineProperty(globalThis, "CSS", originalCss); else Reflect.deleteProperty(globalThis, "CSS");
  }
});

test("shared globe layout keeps details separate, controls accessible and both languages complete", async () => {
  const previous = getLanguagePreference();
  try {
    for (const language of ["zh-CN", "en"] as const) {
      setLanguagePreference(language); await initializeLanguage();
      const html = renderToStaticMarkup(<GlobeWorkspace title={t("全球主机地图")} subtitle={t("节点分布 · 在线状态一览")} stats={[{ label: t("在线"), value: 3, tone: "success" }]} scene={scene()} sidebar={<button>{t("节点列表")}</button>} empty={t("暂无可定位主机")}><div data-canvas="true" /></GlobeWorkspace>);
      assert.match(html, /class="globe-layout" data-editor-open="false"/);
      assert.match(html, /<aside[^>]*globe-sidebar/);
      assert.match(html, /aria-pressed="true"/);
      assert.equal((html.match(/aria-label=/g) || []).length, 4);
      assert.match(html, /data-canvas="true"/);
      assert.ok(html.indexOf("data-canvas") < html.indexOf("<aside"));
      if (language === "en") { assert.doesNotMatch(html, /\p{Script=Han}/u); assert.match(html, /Reset view/); }
      else assert.match(html, /暂停旋转/);
      const paused = renderToStaticMarkup(<GlobeWorkspace title="Globe" subtitle="" stats={[]} scene={scene(false, false)} sidebar={null}>{null}</GlobeWorkspace>);
      assert.equal((paused.match(/disabled=""/g) || []).length, 4);
    }
  } finally { setLanguagePreference(previous); await initializeLanguage(); }
});

test("the inline editor keeps its canvas and controls mounted and hides overview inputs from focus", () => {
  const html = renderToStaticMarkup(<GlobeWorkspace title="Map" subtitle="" stats={[]} scene={scene()} sidebar={<button>Search results</button>}
    editor={<GlobeEditor title="Edit rule" name="Tokyo" onClose={() => {}} actions={<button>Save</button>}><input defaultValue="443" /></GlobeEditor>}>
    <canvas />
  </GlobeWorkspace>);
  assert.match(html, /data-editor-open="true" data-globe-motion="true"/);
  assert.match(html, /globe-overview[^>]* inert=""/);
  assert.match(html, /<canvas><\/canvas>/);
  assert.match(html, /value="443"/);
  assert.match(html, />Save<\/button>/);
});

test("globe failure is contained within the scene and its fallback is bilingual", async () => {
  const previous = getLanguagePreference();
  try {
    setLanguagePreference("en"); await initializeLanguage();
    const boundary = new GlobeSceneBoundary({ children: <div>Canvas</div> });
    assert.deepEqual(GlobeSceneBoundary.getDerivedStateFromError(), { failed: true });
    boundary.state = { failed: true };
    const html = renderToStaticMarkup(boundary.render());
    assert.match(html, /role="status"/);
    assert.match(html, /side list is still available/);
    assert.doesNotMatch(html, /\p{Script=Han}|min-h-screen/u);
  } finally { setLanguagePreference(previous); await initializeLanguage(); }
});

test("both globe views share themed chrome, motion policy and background-tab suspension", () => {
  const shared = readFileSync("client/src/components/GlobeWorkspace.tsx", "utf8");
  const renderer = readFileSync("client/src/components/ThreeGlobe.tsx", "utf8");
  assert.match(shared, /useMotionEnabled\(\)/);
  assert.match(shared, /rotating && motionEnabled && !hovered/);
  assert.match(renderer, /visible && !document.hidden/);
  assert.match(renderer, /removeEventListener\("visibilitychange", visibility\)/);
  assert.match(renderer, /renderer\.dispose\(\)/);
  assert.match(renderer, /new WebGLRenderer/);
  assert.match(shared, /observer\?\.disconnect\(\)/);
  for (const page of ["Hosts", "RuleTrafficGlobe"]) {
    const source = readFileSync(`client/src/pages/${page}.tsx`, "utf8");
    assert.match(source, /<GlobeWorkspace scene=\{scene\}/);
    assert.match(source, /globeTooltip\(\{/);
    assert.match(source, /<ThreeGlobe/);
    assert.doesNotMatch(source, /react-globe\.gl/);
    assert.doesNotMatch(source, /night-sky|backgroundImageUrl=|minWidth:\s*900/);
    assert.match(source, /focus\(\{ lat, lng \}\)/);
    assert.match(page === "Hosts" ? source : readFileSync("client/src/pages/Rules.tsx", "utf8"), /<GlobeEditor/);
  }
  const hosts = readFileSync("client/src/pages/Hosts.tsx", "utf8");
  assert.match(hosts, /points\.slice\(0, 48\)/);
  assert.match(hosts, /createHostGlobeLeaderPaths\(labelPoints\)/);
  assert.match(hosts, /onlinePoints\.slice\(0, 80\)/);
  assert.match(hosts, /pulse: pulsing.has\(point\)/);
  assert.match(readFileSync("client/src/pages/RuleTrafficGlobe.tsx", "utf8"), /animated=\{scene.motionEnabled\}/);
});

test("globe coordinates align markers and raised paths with the equirectangular texture", () => {
  const equator = globePosition({ lat: 0, lng: 0 });
  assert.deepEqual(equator.toArray().map(value => Math.round(value) || 0), [1, 0, 0]);
  const east = globePosition({ lat: 0, lng: 90, alt: 0.12 });
  assert.ok(Math.abs(east.z + 1.12) < 1e-9);
  const north = globePosition({ lat: 90, lng: -80 });
  assert.ok(Math.abs(north.y - 1) < 1e-9);
});

test("globe resolution stays sharp on high-DPI displays within the rendering budget", () => {
  assert.equal(globeRenderPixelRatio(980, 600, 2), 2);
  assert.equal(globeRenderPixelRatio(480, 450, 3), 3);
  const ratio = globeRenderPixelRatio(3000, 1100, 3);
  assert.ok(Math.floor(3000 * ratio) * Math.floor(1100 * ratio) <= 5_000_000);
});

test("map boundaries reuse adjacent edges and stay on the globe across the antimeridian", () => {
  const west = { geometry: { type: "Polygon", coordinates: [[[170, 20], [180, 20], [180, 25], [170, 20]]] } };
  const east = { geometry: { type: "MultiPolygon", coordinates: [[[[180, 20], [170, 20], [175, 18], [180, 20]]]] } };
  const edges = Array.from(countryBorderEdges([west, east], country => country === east));
  assert.equal(edges.length, 4);
  assert.equal(edges.filter(edge => edge.highlighted).length, 3);
  const eastLifted = new Set<GlobeCountry>([east]);
  const westLifted = new Set<GlobeCountry>([west]);
  assert.equal(edges.filter(edge => countryEdgeIsVisible(edge, eastLifted)).length, 1);
  assert.equal(edges.filter(edge => countryEdgeIsVisible(edge, westLifted)).length, 2);
  assert.equal(edges.filter(edge => countryEdgeIsVisible(edge, new Set())).length, 4);
  assert.equal(countrySvgPath(west), flatMapLinePath([[170, 20], [180, 20], [180, 25], [170, 20]]) + "Z");
  const border = globeBorderPositions([{ geometry: { type: "Polygon", coordinates: [[[179, 10], [-179, 10]]] } }], () => false);
  assert.equal(border.normal.length, 12);
  for (let index = 0; index < border.normal.length; index += 3) {
    assert.ok(Math.abs(Math.hypot(...border.normal.slice(index, index + 3)) - 1.0007) < 1e-8);
    assert.ok(border.normal[index] < -0.9);
  }
});

test("the flat map reduces polar stretch and curves long edges through their projected midpoint", () => {
  assert.deepEqual(projectFlatMap(180, 0), [156.726, 0]);
  const [polarX] = projectFlatMap(180, 80);
  assert.ok(polarX < 110);
  const [x, y] = projectFlatMap(180, 50);
  const edge = flatMapLinePath([[180, 47], [180, 53]]);
  assert.ok(edge.includes(`L${x.toFixed(4)},${(-y).toFixed(4)}L`));
});

test("map hover names use the panel language and display Taiwan, China consistently", () => {
  const china = { properties: { ISO_A2: "CN", ADMIN: "China" }, geometry: { type: "Polygon", coordinates: [] } };
  assert.equal(countryDisplayName(china, "zh-CN"), "中国");
  assert.equal(countryDisplayName(china, "en-US"), "China");
  const taiwan = { ...china, properties: { ISO_A2: "TW" } };
  assert.equal(countryDisplayName(taiwan, "zh-CN"), "中国台湾");
  assert.equal(countryDisplayName(taiwan, "en-US"), "Taiwan, China");
  const norway = { ...china, properties: { ISO_A2: "-99", ADM0_A3: "NOR", ADMIN: "Norway" } };
  assert.equal(countryDisplayName(norway, "zh-CN"), "挪威");
  assert.equal(countryDisplayName(norway, "en-US"), "Norway");
});

test("globe hover resolves surface coordinates, islands and holes without selecting nearby ocean", () => {
  const { features } = JSON.parse(readFileSync("client/public/globe/ne_110m_admin_0_countries.geojson", "utf8")) as { features: GlobeCountry[] };
  const pick = createCountryPicker(features);
  const { lng, lat } = globeCoordinates(globePosition({ lat: 23.7, lng: 120.9 }));
  assert.equal(pick(lng, lat)?.properties?.ISO_A2, "TW");
  assert.equal(pick(104, 35)?.properties?.ISO_A2, "CN");
  assert.equal(pick(0, 0), undefined);
  const country = { geometry: { type: "Polygon", coordinates: [
    [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]],
    [[4, 4], [4, 6], [6, 6], [6, 4], [4, 4]],
  ] } };
  const pickWithHole = createCountryPicker([country]);
  assert.equal(pickWithHole(2, 2), country);
  assert.equal(pickWithHole(5, 5), undefined);
  const fill = globeCountryFillPositions(country);
  assert.ok(fill.length > 9 && fill.length % 9 === 0);
  for (let index = 0; index < fill.length; index += 9) {
    const centroid = new Vector3().fromArray(fill, index)
      .add(new Vector3().fromArray(fill, index + 3)).add(new Vector3().fromArray(fill, index + 6)).multiplyScalar(1 / 3);
    assert.ok(centroid.length() > 1, "fill chords stay above the globe");
    const { lng, lat } = globeCoordinates(centroid);
    assert.equal(pickWithHole(lng, lat), country);
  }
});

test("link management and forwarding chains use the shared Three.js globe", () => {
  const source = readFileSync("client/src/pages/TunnelGlobe.tsx", "utf8") + readFileSync("client/src/pages/Tunnels.tsx", "utf8");
  assert.match(source, /<GlobeWorkspace scene=\{scene\}/);
  assert.match(source, /<ThreeGlobe/);
  assert.equal((source.match(/<TunnelWorldGlobe/g) ?? []).length, 2);
  assert.equal((source.match(/editor=\{mapEditorContent\}/g) ?? []).length, 2);
  assert.equal((source.match(/onEditLink=\{openMapLinkEdit\}/g) ?? []).length, 2);
  assert.match(source, /<GlobeWorkspace scene=\{scene\} editor=\{editor\}/);
  assert.match(source, /<ForwardGroupsContent[^>]*inlineEditor=\{/);
  assert.doesNotMatch(source, /react-globe\.gl|earth-dark\.jpg/);
  assert.doesNotMatch(readFileSync("package.json", "utf8"), /react-globe\.gl/);
});

test("globe chrome follows light, dark and custom themes without covering the canvas", () => {
  const css = readFileSync("client/src/styles/globe.css", "utf8");
  assert.match(css, /\.dark \.globe-stage/);
  assert.match(css, /var\(--primary\)/);
  assert.match(css, /background: var\(--popover\); color: var\(--popover-foreground\)/);
  assert.match(css, /max-width: min\(330px, 80vw, var\(--globe-tooltip-max-width, 330px\)\)/);
  assert.match(css, /\.globe-list-row:focus-visible/);
  assert.match(readFileSync("client/src/pages/SettingsPersonalization.tsx", "utf8"), /<ThemeManagementCard\s*\/>/);
});
