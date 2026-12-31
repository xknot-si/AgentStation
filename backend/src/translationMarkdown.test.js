import assert from "node:assert/strict";
import test from "node:test";
import { splitMarkdownForTranslation, validateTranslatedMarkdown } from "./translationMarkdown.js";

function ok(source, translated) {
  assert.deepEqual(validateTranslatedMarkdown(source, translated), { ok: true });
}

function bad(source, translated, error) {
  assert.deepEqual(validateTranslatedMarkdown(source, translated), { ok: false, error });
}

const SOURCE = [
  "# 标题",
  "",
  "第一段有 **重点** 和 [链接](https://example.com/a)。",
  "",
  "- 一",
  "- 二",
  "",
  "```js",
  "const answer = 42;",
  "```",
  "",
  "| 列 | 值 |",
  "| --- | --- |",
  "| 甲 | 乙 |",
].join("\n");

const GOOD = [
  "# Title",
  "",
  "First paragraph has **emphasis** and a [link](https://example.com/a).",
  "",
  "- one",
  "- two",
  "",
  "```js",
  "const answer = 42;",
  "```",
  "",
  "| Column | Value |",
  "| --- | --- |",
  "| A | B |",
].join("\n");

test("translated text is accepted when the parsed structure is unchanged", () => {
  ok(SOURCE, GOOD);
});

test("a changed heading level, link target, list or code block is rejected", () => {
  bad(SOURCE, GOOD.replace("# Title", "## Title"), "markdown_structure_changed");
  bad(SOURCE, GOOD.replace("https://example.com/a", "https://example.com/b"), "markdown_structure_changed");
  bad(SOURCE, GOOD.replace("- two", "- two\n- three"), "markdown_structure_changed");
  bad(SOURCE, GOOD.replace("const answer = 42;", "const answer = 43;"), "markdown_structure_changed");
});

test("inline structure and table shape are preserved", () => {
  bad(SOURCE, GOOD.replace("**emphasis**", "emphasis"), "markdown_structure_changed");
  bad(SOURCE, GOOD.replace("| A | B |", "| A | B | C |"), "markdown_structure_changed");
});

test("plain text cannot turn into Markdown, nor can new HTML appear", () => {
  bad("hello", "**hello**", "markdown_mode_changed");
  bad("hello", "hello <b>world</b>", "html_added");
});

test("empty and unreasonably long translations are rejected", () => {
  bad("hello", "   ", "empty_translation");
  bad("hello", "a".repeat(5000), "translation_too_long");
});

test("long Markdown is split at block boundaries and the joined source keeps its structure", () => {
  const source = [
    "# Long title",
    "",
    "First paragraph with **emphasis** and a [link](https://example.com/a).",
    "",
    "Second paragraph that is intentionally long enough to take its own unit.",
    "",
    "```js",
    "const first = 1;",
    "",
    "const second = 2;",
    "```",
    "",
    "## Last section",
    "",
    "Closing paragraph.",
  ].join("\n");
  const chunks = splitMarkdownForTranslation(source, { maxChars: 100 });
  assert.ok(chunks.length > 1, chunks);
  for (const chunk of chunks) {
    assert.equal((chunk.match(/^```/gm) || []).length % 2, 0, "a code fence was split");
  }
  assert.ok(chunks.some((chunk) => chunk.includes("const first = 1;\n\nconst second = 2;")));
  assert.deepEqual(validateTranslatedMarkdown(source, chunks.join("\n\n")), { ok: true });
});

test("a small document and an oversized paragraph stay in one piece", () => {
  assert.deepEqual(splitMarkdownForTranslation("# Title\n\nShort."), ["# Title\n\nShort."]);
  const paragraph = "word ".repeat(300).trim();
  assert.deepEqual(splitMarkdownForTranslation(paragraph, { maxChars: 200 }), [paragraph]);
});
