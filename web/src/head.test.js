import assert from "node:assert/strict";
import test from "node:test";
import { canonicalPath, canonicalUrl, pageTitle, postPageTitle, PAGE_TITLE_KEYS } from "./head.js";

test("页面标题跟路由走，发现页有标题，其余只写站点名", () => {
  const t = (key) => `[${key}]`;
  assert.equal(pageTitle({ routeName: "discover", siteName: "站", t }), "站 · [discover.pageTitle]");
  assert.equal(pageTitle({ routeName: "unknown", siteName: "站", t }), "站");
  assert.equal(pageTitle({ routeName: undefined, siteName: "站", t }), "站");
});

test("规范地址规范到页面路径，去尾斜杠", () => {
  assert.equal(canonicalUrl("https://example.com", "/"), "https://example.com/");
  assert.equal(canonicalUrl("https://example.com", "/discover"), "https://example.com/discover");
  assert.equal(canonicalUrl("https://example.com/", "/discover/"), "https://example.com/discover");
});

test("尾斜杠与空路径收敛到同一个地址", () => {
  assert.equal(canonicalPath("/"), "/");
  assert.equal(canonicalPath(""), "/");
  assert.equal(canonicalPath("/discover/"), "/discover");
});

test("文章深链保留 post，过滤条件不改变规范地址", () => {
  const post = "11111111-1111-4111-8111-111111111111";
  assert.equal(canonicalPath("/discover", { post }), `/discover?post=${post}`);
  assert.equal(canonicalPath("/discover", { post, category: "AI" }), `/discover?post=${post}`);
  assert.equal(canonicalPath("/discover", { category: "AI" }), "/discover");
  assert.equal(canonicalPath("/discover/", { post }), `/discover?post=${post}`);
  assert.equal(canonicalUrl("https://example.com/", "/discover", { post }), `https://example.com/discover?post=${post}`);
});

test("单篇标题是文章名在前、站点名在后", () => {
  assert.equal(postPageTitle({ siteName: "站", title: "文章" }), "文章 · 站");
  assert.equal(postPageTitle({ siteName: "站", title: "" }), "站");
  assert.equal(postPageTitle({ siteName: "", title: "文章" }), "文章");
});

test("标题表只指向真实存在的文案键", () => {
  assert.deepEqual(Object.keys(PAGE_TITLE_KEYS), ["discover"]);
  for (const key of Object.values(PAGE_TITLE_KEYS)) {
    assert.match(key, /^[a-zA-Z]+(\.[a-zA-Z]+)+$/, `文案键不像 dot path：${key}`);
  }
});
