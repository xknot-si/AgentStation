import assert from "node:assert/strict";
import test from "node:test";
import {
  displayedBodyOf,
  sameLanguage,
  sourceHashOf,
  sourceLanguageOf,
  translationSourceOf,
} from "./translationSource.js";

test("the source is the Markdown shown by the card, not the email body", () => {
  const row = {
    body: "raw email text",
    detail: { formattedBody: "  # 标题\n\n正文  ", language: "zh-Hans" },
  };
  assert.equal(displayedBodyOf(row), "# 标题\n\n正文");
  const source = translationSourceOf(row);
  assert.equal(source.language, "zh-Hans");
  assert.equal(source.body, "# 标题\n\n正文");
  assert.equal(source.hash, sourceHashOf(source.body, source.language));
});

test("records without a declared language fall back to the two site regions", () => {
  assert.equal(sourceLanguageOf({ body: "这是一段中文", detail: {} }), "zh");
  assert.equal(sourceLanguageOf({ body: "This is English", detail: {} }), "en");
  assert.equal(sourceLanguageOf({ body: "正文", detail: { language: "und" } }), "zh");
  assert.equal(translationSourceOf({ body: "   ", detail: {} }), null);
});

test("language tags are normalized and cached by source language too", () => {
  assert.equal(sourceLanguageOf({ body: "x", detail: { language: "zh_hans" } }), "zh-Hans");
  assert.notEqual(sourceHashOf("same body", "zh"), sourceHashOf("same body", "en"));
  assert.equal(sameLanguage("zh-Hans", "zh-TW"), true);
  assert.equal(sameLanguage("en-US", "zh-CN"), false);
  assert.equal(sameLanguage("", "en"), false);
});
