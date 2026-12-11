import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import {
  BUILTIN_AVATARS, builtinAvatarForSeed, builtinAvatarPath, builtinAvatarValue,
  isBuiltinAvatarValue, isValidAvatarValue, migrateLegacyAvatarValue,
  normalizeAvatarValue, randomBuiltinAvatarValue,
} from "./avatar";

test("the 37 selected presets have unique, small, local WebP assets", () => {
  assert.equal(BUILTIN_AVATARS.length, 37);
  const files = BUILTIN_AVATARS.map((avatar) => `${avatar.id}.webp`);
  assert.equal(new Set(files).size, files.length);
  assert.deepEqual(readdirSync("client/public/avatars").filter((file) => file.endsWith(".webp")).sort(), files.sort());
  for (const avatar of BUILTIN_AVATARS) {
    const value = builtinAvatarValue(avatar.id);
    assert.equal(isBuiltinAvatarValue(value), true);
    assert.equal(normalizeAvatarValue(value), value);
    assert.match(avatar.name, /\p{Script=Han}/u);
    assert.doesNotMatch(avatar.nameEn, /\p{Script=Han}/u);
    const path = builtinAvatarPath(value);
    assert.equal(path, `/avatars/${avatar.id}.webp`);
    const image = readFileSync(`client/public${path}`);
    assert.equal(image.subarray(8, 12).toString(), "WEBP");
    assert.ok(image.length < 50 * 1024);
  }
});

test("preset validation rejects arbitrary paths and unsafe image sources", () => {
  for (const value of ["builtin:unknown", "builtin:../panda", "builtin:panda.webp", "/avatars/panda.webp", "https://example.com/a.png", "data:image/svg+xml;base64,PHN2Zz4=", "builtin:PANDA", "builtin:__proto__", "builtin:constructor"]) {
    assert.equal(isValidAvatarValue(value), false, value);
    assert.equal(normalizeAvatarValue(value), null);
    assert.match(builtinAvatarPath(value, 1), /^\/avatars\/[a-z-]+\.webp$/);
  }
});

test("old generated avatars map stably, without losing uploaded avatars", () => {
  for (const old of ["avataaars:old-user", "multiavatar:old-user", "preset:old-user"]) {
    assert.equal(isBuiltinAvatarValue(migrateLegacyAvatarValue(old)), true);
    assert.equal(builtinAvatarPath(old), builtinAvatarPath(migrateLegacyAvatarValue(old)));
    assert.equal(migrateLegacyAvatarValue(old), builtinAvatarForSeed("old-user"));
  }
  assert.equal(migrateLegacyAvatarValue(null, "user-10"), builtinAvatarForSeed("user-10"));
  for (const type of ["png", "jpeg", "webp", "gif"]) {
    const uploaded = `data:image/${type};base64,YQ==`;
    assert.equal(migrateLegacyAvatarValue(uploaded, 10), uploaded);
    assert.equal(normalizeAvatarValue(uploaded), uploaded);
  }
  assert.equal(isValidAvatarValue(`data:image/png;base64,${"YQ==".repeat(20_000)}`), false);
});

test("saved retired presets resolve to the same replacements in display and editing", () => {
  for (const [retired, replacement] of [
    ["builtin:ginger-cat", "orange-tabby"],
    ["builtin:panda", "chibi-panda"],
    ["builtin:paper-swallow", "java-sparrow"],
    ["builtin:ink-mountains", "snowy-owl"],
  ]) {
    const current = `builtin:${replacement}`;
    assert.equal(isValidAvatarValue(retired), true);
    assert.equal(builtinAvatarPath(retired, 10), `/avatars/${replacement}.webp`);
    assert.equal(migrateLegacyAvatarValue(retired, 10), current);
    assert.equal(normalizeAvatarValue(retired), current);
    for (let i = 0; i < 50; i++) assert.notEqual(randomBuiltinAvatarValue(retired), current);
  }
});

test("random selection only uses current presets and excludes the current selection", () => {
  const values = new Set(BUILTIN_AVATARS.map(({ id }) => builtinAvatarValue(id)));
  for (const preset of BUILTIN_AVATARS) {
    const current = builtinAvatarValue(preset.id);
    for (let i = 0; i < 50; i++) {
      const next = randomBuiltinAvatarValue(current);
      assert.ok(values.has(next));
      assert.notEqual(next, current);
    }
  }
});
