import assert from "node:assert/strict";
import test from "node:test";
import { splitStory } from "./story.js";

test("a leading Markdown heading becomes the title and leaves the rest for the preview", () => {
  const story = splitStory("# 给 Agent 一个自己的邮箱\n\n作者：Bempie\n\n## 正文\n\n内容");
  assert.equal(story.markdown, true);
  assert.equal(story.showTitle, true);
  assert.equal(story.title, "给 Agent 一个自己的邮箱");
  assert.equal(story.hasContent, true);
  assert.doesNotMatch(story.previewText, /给 Agent/);
  assert.match(story.previewText, /^作者：Bempie/);
  assert.equal(story.blocks[0].type, "heading");
  assert.equal(story.contentBlocks[0].type, "paragraph");
});

test("plain text and untitled Markdown notes are not forced into a title", () => {
  const plain = splitStory("今天修好了一个小问题。\n\n只写了两行。");
  assert.equal(plain.showTitle, false);
  assert.equal(plain.title, "");
  assert.equal(plain.markdown, false);
  assert.equal(plain.previewText, "今天修好了一个小问题。\n\n只写了两行。");

  const note = splitStory("断网后设备要照常干活。\n\n第二段");
  assert.equal(note.showTitle, false);
  assert.equal(note.title, "");
  assert.match(note.previewText, /^断网后设备/);
});

test("leading blank lines, inline markup and a title-only post are handled", () => {
  const story = splitStory("\n\n# **报价** 说明\n\n第二行");
  assert.equal(story.showTitle, true);
  assert.equal(story.title, "报价 说明");
  assert.equal(story.previewText, "第二行");

  const onlyTitle = splitStory("# 只有标题");
  assert.equal(onlyTitle.showTitle, true);
  assert.equal(onlyTitle.title, "只有标题");
  assert.equal(onlyTitle.hasContent, false);
  assert.equal(onlyTitle.previewText, "");
});

test("the helper keeps Markdown richness for the expanded body", () => {
  const story = splitStory("# 标题\n\n- 第一项\n- 第二项\n\n![图](/api/web/uploads/id/display)\n\n| 列 | 值 |\n| --- | --- |\n| a | b |");
  assert.equal(story.showTitle, true);
  assert.equal(story.contentBlocks.some((block) => block.type === "list"), true);
  assert.equal(story.contentBlocks.some((block) => block.type === "table"), true);
  assert.equal(JSON.stringify(story.contentBlocks).includes("image"), true);
});
