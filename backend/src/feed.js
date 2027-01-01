// Public Atom and RSS feeds built from the same snapshot as /discover.json.
// They are a convenience for feed readers and agents; the JSON endpoints remain
// the structured source of truth.

import { recordUrl } from "./recordUrl.js";
import { articleCopy } from "./siteHtml.js";

export const FEED_LIMIT = 30;

const XML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };

function xml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => XML_ESCAPES[char]);
}

function stamp(value, fallback) {
  if (!value) return fallback;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? fallback : date.toISOString();
}

function feedEntries(board, origin, now) {
  const fallback = now.toISOString();
  const siteName = String(board?.brand?.name || "Knot").trim() || "Knot";
  return (Array.isArray(board?.information) ? board.information : [])
    .slice(0, FEED_LIMIT)
    .map((post) => {
      const copy = articleCopy(post);
      const url = recordUrl(origin, post.id);
      const createdAt = stamp(post.kMeta?.createdAt, null);
      const updatedAt = stamp(post.kMeta?.updatedAt, null) || createdAt || fallback;
      return {
        title: copy.title || post.kMeta?.note || siteName,
        summary: copy.description,
        body: copy.body,
        url,
        id: url || String(post.id || ""),
        published: createdAt,
        updated: updatedAt,
        author: String(post.author?.name || "").trim(),
      };
    });
}

function feedMeta(board, now) {
  const name = String(board?.brand?.name || "Knot").trim() || "Knot";
  const description = String(board?.brand?.intro || board?.brand?.tagline || "").trim();
  return {
    name,
    description,
    owner: String(board?.brand?.owner || "").trim(),
    locale: String(board?.locale || "zh-CN"),
    updated: now.toISOString(),
  };
}

function latestStamp(entries, fallback) {
  const times = entries.map((entry) => Date.parse(entry.updated)).filter(Number.isFinite);
  return times.length ? new Date(Math.max(...times)).toISOString() : fallback;
}

export function renderAtomFeed(board, { origin = "", now = new Date() } = {}) {
  const base = String(origin || "").replace(/\/+$/, "");
  const meta = feedMeta(board, now);
  const entries = feedEntries(board, base, now);
  const updated = latestStamp(entries, meta.updated);
  const issuer = meta.owner || meta.name;
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<feed xmlns="http://www.w3.org/2005/Atom" xml:lang="${xml(meta.locale)}">`,
    `  <title>${xml(meta.name)}</title>`,
    ...(meta.description ? [`  <subtitle>${xml(meta.description)}</subtitle>`] : []),
    `  <link rel="self" type="application/atom+xml" href="${xml(`${base}/feed.xml`)}" />`,
    `  <link rel="alternate" type="text/html" href="${xml(`${base}/discover`)}" />`,
    `  <id>${xml(`${base}/`)}</id>`,
    `  <updated>${xml(updated)}</updated>`,
    `  <author><name>${xml(issuer)}</name></author>`,
  ];
  for (const entry of entries) {
    lines.push(
      "  <entry>",
      `    <title>${xml(entry.title)}</title>`,
      `    <link rel="alternate" type="text/html" href="${xml(entry.url)}" />`,
      `    <id>${xml(entry.id)}</id>`,
      ...(entry.published ? [`    <published>${xml(entry.published)}</published>`] : []),
      `    <updated>${xml(entry.updated)}</updated>`,
      `    <summary>${xml(entry.summary)}</summary>`,
      `    <content type="text">${xml(entry.body || entry.summary)}</content>`,
      ...(entry.author ? [`    <author><name>${xml(entry.author)}</name></author>`] : []),
      "  </entry>"
    );
  }
  lines.push("</feed>", "");
  return lines.join("\n");
}

export function renderRssFeed(board, { origin = "", now = new Date() } = {}) {
  const base = String(origin || "").replace(/\/+$/, "");
  const meta = feedMeta(board, now);
  const entries = feedEntries(board, base, now);
  const updated = latestStamp(entries, meta.updated);
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/elements/1.1/">',
    "  <channel>",
    `    <title>${xml(meta.name)}</title>`,
    `    <link>${xml(`${base}/discover`)}</link>`,
    `    <description>${xml(meta.description || meta.name)}</description>`,
    `    <language>${xml(meta.locale)}</language>`,
    `    <lastBuildDate>${xml(new Date(updated).toUTCString())}</lastBuildDate>`,
    `    <atom:link href="${xml(`${base}/rss.xml`)}" rel="self" type="application/rss+xml" />`,
  ];
  for (const entry of entries) {
    lines.push(
      "    <item>",
      `      <title>${xml(entry.title)}</title>`,
      `      <link>${xml(entry.url)}</link>`,
      `      <guid isPermaLink="true">${xml(entry.url)}</guid>`,
      ...(entry.published ? [`      <pubDate>${xml(new Date(entry.published).toUTCString())}</pubDate>`] : []),
      `      <description>${xml(entry.summary)}</description>`,
      ...(entry.author ? [`      <dc:creator>${xml(entry.author)}</dc:creator>`] : []),
      "    </item>"
    );
  }
  lines.push("  </channel>", "</rss>", "");
  return lines.join("\n");
}
