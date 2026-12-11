import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { BUILTIN_AVATARS, builtinAvatarPath, migrateLegacyAvatarValue } from "@shared/avatar";
import { getLanguagePreference, initializeLanguage, setLanguagePreference } from "@/i18n";
import { avatarSrc } from "@/lib/avatar";
import { AvatarPicker } from "./AvatarPicker";

test("picker shows the new local avatar catalog and selects the replacement for an old avatar", async () => {
  const previous = getLanguagePreference();
  try {
    for (const language of ["zh-CN", "en"] as const) {
      setLanguagePreference(language);
      await initializeLanguage();
      const value = "builtin:panda";
      const html = renderToStaticMarkup(<AvatarPicker value={value} onChange={() => {}} />);
      assert.equal((html.match(/aria-pressed=/g) || []).length, BUILTIN_AVATARS.length);
      assert.equal((html.match(/aria-pressed="true"/g) || []).length, 1);
      assert.match(html, /aria-pressed="true"><img src="\/avatars\/chibi-panda\.webp"/);
      assert.equal((html.match(/<img /g) || []).length, BUILTIN_AVATARS.length);
      for (const avatar of BUILTIN_AVATARS) {
        assert.ok(html.includes(`/avatars/${avatar.id}.webp`));
        assert.ok(html.includes(`aria-label="${language === "en" ? avatar.nameEn : avatar.name}"`));
      }
      assert.match(html, /type="file"[^>]*accept="image\/png,image\/jpeg,image\/webp,image\/gif"/);
      assert.match(html, /grid-cols-5/);
      if (language === "en") {
        assert.doesNotMatch(html, /\p{Script=Han}/u);
        assert.match(html, /Upload/);
        assert.match(html, /Random/);
      }
    }
  } finally {
    setLanguagePreference(previous);
    await initializeLanguage();
  }
});

test("uploaded images survive editing and legacy avatars resolve to local assets", () => {
  const uploaded = "data:image/png;base64,YQ==";
  assert.equal(avatarSrc(uploaded), uploaded);
  const html = renderToStaticMarkup(<AvatarPicker value={uploaded} onChange={() => {}} disabled />);
  assert.doesNotMatch(html, /aria-pressed="true"/);
  assert.equal((html.match(/aria-pressed=/g) || []).length, BUILTIN_AVATARS.length);
  for (const value of ["", "avataaars:legacy", "multiavatar:legacy", "preset:legacy"]) {
    assert.equal(avatarSrc(value, 12), builtinAvatarPath(migrateLegacyAvatarValue(value, 12)));
  }
});

test("disabling uploads leaves preset and random selection available", () => {
  const uploaded = "data:image/png;base64,YQ==";
  const html = renderToStaticMarkup(<AvatarPicker value={uploaded} onChange={() => {}} allowUpload={false} />);
  assert.doesNotMatch(html, /type="file"|>Upload<|>上传<|\sdisabled=""/);
  assert.equal((html.match(/aria-pressed=/g) || []).length, BUILTIN_AVATARS.length);
  assert.match(html, /Random|随机/);
});
