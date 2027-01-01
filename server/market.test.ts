import assert from "node:assert/strict";
import test from "node:test";
import { appIds } from "../shared/panelApps";
import { APP_VERSION } from "../shared/versions";
import { officialIndex, officialSource, parseMarketIndex } from "./marketIndex";
import { modulePackageSource, readMarket } from "./market";

const third = { id: "example", name: "Test", url: "https://example.org/releases/market.json" };
const data = {
  schemaVersion: 1,
  modules: [
    { id: "commerce", version: APP_VERSION, url: "commerce.fxmod" },
    { id: "commerce", version: "0.0.1", url: "old.fxmod" },
  ],
  themes: [{ id: "meadow", name: "Meadow", version: "1", url: "/meadow.zip" }],
};

test("one source supplies both modules and themes, with relative links and version filtering", async () => {
  const index = await readMarket(third, async (url, options) => {
    assert.equal(url, third.url);
    assert.equal(options?.index, true);
    return Buffer.from(JSON.stringify(data));
  });
  assert.equal(index.fallback, false);
  assert.equal(index.origin, "Test · example.org");
  assert.equal(index.modules.length, 1);
  assert.equal(index.modules[0].url, "https://example.org/releases/commerce.fxmod");
  assert.equal(index.themes[0].url, "https://example.org/meadow.zip");
  const changed = await readMarket(third, async () => Buffer.from(JSON.stringify({ ...data, themes: [] })));
  assert.notEqual(changed.revision, index.revision);
  await assert.rejects(readMarket(third, async () => { throw new Error("unavailable"); }), /unavailable/);
});

test("release catalog resolves to pinned GitHub assets for every module", () => {
  const index = parseMarketIndex(officialIndex(id => ({ name: id + ".fxmod", sha256: "c".repeat(64) })), officialSource.url);
  assert.deepEqual(index.modules.map(entry => entry.id), [...appIds]);
  for (const entry of [...index.themes, ...index.modules]) {
    assert.ok(entry.url.startsWith("https://github.com/poouo/Forwardx/releases/download/v" + APP_VERSION + "/"));
  }
});

test("only the official market can restore packages from the current build", () => {
  const hash = "a".repeat(64);
  const other = "b".repeat(64);
  assert.equal(modulePackageSource("official", other, hash, true, false), "local");
  assert.equal(modulePackageSource("official", other, hash, false, false), "incompatible");
  assert.equal(modulePackageSource(third.id, other, hash, true, false), "incompatible");
  assert.equal(modulePackageSource("official", hash, hash, true, false), "market");
  assert.equal(modulePackageSource("official", hash, hash, true, true), "local");
  assert.equal(modulePackageSource("official", hash, hash, false, true), "market");
  assert.equal(modulePackageSource(third.id, undefined, hash, true, false), "market");
});

test("duplicate entries, reserved IDs, unsupported module IDs and unsafe package URLs are rejected", () => {
  for (const url of ["file:///file.zip", "https://admin:secret@example.org/file.zip", "http://example.org/file.zip"]) {
    assert.throws(() => parseMarketIndex({ ...data, themes: [{ ...data.themes[0], url }] }, third.url));
  }
  assert.throws(() => parseMarketIndex({ ...data, themes: [...data.themes, ...data.themes] }, third.url));
  assert.throws(() => parseMarketIndex({ ...data, themes: [{ ...data.themes[0], id: "ink" }] }, third.url));
  assert.throws(() => parseMarketIndex({ ...data, modules: [{ ...data.modules[0], id: "arbitrary" }] }, third.url));
  assert.throws(() => parseMarketIndex({ ...data, schemaVersion: 2 }, third.url));
});
