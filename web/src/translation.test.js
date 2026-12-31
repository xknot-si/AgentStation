import assert from "node:assert/strict";
import test from "node:test";
import { needsTranslation, primaryLanguage, translationKey } from "./translation.js";

test("a card needs translation only when the primary languages differ", () => {
  assert.equal(needsTranslation("zh", "en"), true);
  assert.equal(needsTranslation("en", "zh-TW"), true);
  assert.equal(needsTranslation("zh-Hans", "zh-TW"), false);
  assert.equal(needsTranslation("en-US", "en"), false);
  assert.equal(needsTranslation("", "en"), false);
  assert.equal(needsTranslation("und", "en"), false);
});

test("primary language tags are normalized the same way as the backend", () => {
  assert.equal(primaryLanguage("zh_CN"), "zh");
  assert.equal(primaryLanguage("en-US"), "en");
  assert.equal(primaryLanguage("not a tag"), "");
});

test("cache keys distinguish card, target and source version", () => {
  assert.notEqual(translationKey("a", "en", "h1"), translationKey("a", "en", "h2"));
  assert.notEqual(translationKey("a", "en", "h1"), translationKey("a", "zh-CN", "h1"));
  assert.equal(translationKey("a", "en", "h1"), "a|en|h1");
});
