import assert from "node:assert/strict";
import test from "node:test";
import { FEED_LIMIT, renderAtomFeed, renderRssFeed } from "./feed.js";

function post(index) {
  return {
    id: `11111111-1111-4111-8111-${String(index).padStart(12, "0")}`,
    body: `# 文章 ${index}\n\n正文 & <tag>`,
    author: { name: "Alice" },
    kMeta: {
      createdAt: "2026-12-31T10:00:00.000Z",
      updatedAt: "2026-12-31T11:00:00.000Z",
      language: "zh",
    },
  };
}

const BOARD = {
  brand: { name: "示例站", tagline: "一句话", intro: "站点介绍", owner: "Owner" },
  locale: "zh-CN",
  information: Array.from({ length: FEED_LIMIT + 1 }, (_, index) => post(index + 1)),
};
const NOW = new Date("2027-01-01T00:00:00.000Z");

test("Atom feed lists recent public posts with absolute links and escaped text", () => {
  const xml = renderAtomFeed(BOARD, { origin: "https://example.com/", now: NOW });
  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(xml, /<feed xmlns="http:\/\/www\.w3\.org\/2005\/Atom" xml:lang="zh-CN">/);
  assert.match(xml, /<title>示例站<\/title>/);
  assert.match(xml, /<link rel="self" type="application\/atom\+xml" href="https:\/\/example\.com\/feed\.xml" \/>/);
  assert.match(xml, /<link rel="alternate" type="text\/html" href="https:\/\/example\.com\/discover" \/>/);
  assert.match(xml, /<content type="text">正文 &amp; &lt;tag&gt;<\/content>/);
  assert.equal(xml.match(/<entry>/g)?.length, FEED_LIMIT);
  assert.doesNotMatch(xml, /文章 31/);
});

test("RSS feed is valid RSS 2.0 and carries the same entries", () => {
  const xml = renderRssFeed(BOARD, { origin: "https://example.com", now: NOW });
  assert.match(xml, /<rss version="2\.0"/);
  assert.match(xml, /<title>示例站<\/title>/);
  assert.match(
    xml,
    /<link>https:\/\/example\.com\/discover\?post=11111111-1111-4111-8111-000000000001<\/link>/
  );
  assert.match(xml, /<dc:creator>Alice<\/dc:creator>/);
  assert.match(xml, /<description>正文 &amp; &lt;tag&gt;|正文 &amp; &lt;tag&gt;/);
  assert.equal(xml.match(/<item>/g)?.length, FEED_LIMIT);
  assert.doesNotMatch(xml, /文章 31/);
});
