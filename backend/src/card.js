import { translationSourceOf } from "./translationSource.js";

function recordText(detail, key) {
  if (!detail || typeof detail !== "object") return "";
  return typeof detail[key] === "string" ? detail[key].trim() : "";
}

function recordTopics(detail) {
  if (!detail || typeof detail !== "object" || !Array.isArray(detail.topics)) return [];
  const topics = [];
  for (const item of detail.topics) {
    const topic = String(item).trim();
    if (topic && !topics.includes(topic)) topics.push(topic);
  }
  return topics;
}

function bag(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function externalOf(item) {
  if (!item || typeof item.url !== "string" || !item.url) return null;
  return { url: item.url, name: item.name || "", mime: item.mime || "", stored: false };
}

function storedOf(file) {
  const link = { name: file.name || "", mime: file.mime || "", stored: true };
  if (file.url) link.url = file.url;
  const width = Number(file.width) || 0;
  const height = Number(file.height) || 0;
  if (file.image && width > 0 && height > 0) {
    link.width = width;
    link.height = height;
  }
  return link;
}

function namedAttachment(item) {
  const link = externalOf(item);
  return link ? { name: link.name, mime: link.mime, stored: false } : null;
}

function videoOf(item) {
  const url = typeof item === "string" ? item : item?.url;
  if (typeof url !== "string" || !url) return null;
  const video = { url, stored: false };
  if (item && typeof item === "object" && typeof item.poster === "string" && item.poster) video.poster = item.poster;
  if (item && typeof item === "object" && typeof item.playUrl === "string" && item.playUrl) video.playUrl = item.playUrl;
  return video;
}

function when(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function toRecord(row, { files = [], author } = {}) {
  if (!row) return null;
  const links = bag(row.links);
  const detail = bag(row.detail);
  const images = files.filter((file) => file.image).map((file) => storedOf(file));
  const audio = [
    ...files.filter((file) => file.audio && !file.image).map((file) => storedOf(file)),
    ...(Array.isArray(links.audio) ? links.audio : []).map(externalOf).filter(Boolean),
  ];
  const attachments = [
    ...files.filter((file) => !file.image && !file.audio).map((file) => storedOf(file)),
    ...(Array.isArray(links.attachments) ? links.attachments : []).map(namedAttachment).filter(Boolean),
  ];
  const videos = (Array.isArray(row.videos) ? row.videos : []).map(videoOf).filter(Boolean);
  const createdAt = when(row.created_at);
  const source = translationSourceOf(row);
  const record = {
    id: row.id,
    kMeta: {
      id: row.id,
      hash: row.content_hash || "",
      category: row.category || "",
      topics: recordTopics(row.detail),
      note: recordText(row.detail, "note"),
      language: recordText(row.detail, "language"),
      sourceLanguage: source?.language || "",
      sourceHash: source?.hash || "",
      verdict: row.verdict || "pending",
      rejectReason: row.reject_reason || null,
      createdAt,
      updatedAt: when(row.updated_at) || createdAt,
    },
    body: recordText(detail, "formattedBody") || row.body || "",
    images,
    audio,
    videos,
    attachments,
  };
  if (author) record.author = author;
  return record;
}
