// 投稿入口的确定性过滤：不调用模型，只按固定投稿规格做准入。
//
// 结果只有两种：通过（交给 Editor Agent 评审）和不通过（确认邮件后丢弃载荷）。
// 不通过时是否回一封固定投稿指南由 replyEligible 决定：自动通知、自动回复、
// 讨论串回复、黑名单发件人和限流都不回，避免回信风暴。

import { normalizeEmail } from "./emailAddress.js";

// 正文最少字符数。带附件时可以更短，但正文仍不能为空。
export const SUBMISSION_MIN_BODY_CHARS = 80;

// 主题必须以“投稿”或“Submission/Submit”开头，可以带【】/[]，后面可跟分隔符和标题。
const SUBMISSION_SUBJECT = /^\s*(?:(?:【\s*投稿\s*】|\[\s*(?:投稿|submission|submit)\s*\])\s*|(?:投稿|submission|submit)(?=$|[\s:：｜|\-—《【\[]))/i;
const REPLY_SUBJECT = /^\s*(?:re|fw|fwd|回复|转发)\s*[:：]/i;
const AUTOMATED_LOCAL = /^(?:mailer-daemon|postmaster|no-?reply|do-?not-?reply|donotreply|bounces?|notifications?|alerts?|newsletters?|digests?|automated?|robots?)(?:\+.*)?$/i;

function singleLine(value) {
  return String(value || "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
}

function addressList(value) {
  const items = Array.isArray(value) ? value : value ? [value] : [];
  return items
    .map((item) => {
      if (typeof item === "string") return { name: "", address: item.trim() };
      if (item && typeof item === "object") {
        return { name: String(item.name || ""), address: String(item.address || item.email || "").trim() };
      }
      return { name: "", address: "" };
    })
    .filter((item) => item.address);
}

/** 取发件人的规范化地址；没有可用地址返回 null。 */
export function senderAddressOf(message) {
  return normalizeEmail(addressList(message?.from)[0]?.address || "");
}

/** 逗号/分号/空白分隔的拒绝列表；支持完整地址、@域名和裸域名。 */
export function parseBlockedSenders(value) {
  return String(value ?? "")
    .split(/[\s,;]+/)
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

export function senderBlocked(address, entries = []) {
  const email = normalizeEmail(address);
  if (!email) return false;
  const at = email.lastIndexOf("@");
  const domain = email.slice(at + 1);
  for (const raw of entries) {
    const entry = String(raw || "").trim().toLowerCase();
    if (!entry) continue;
    if (entry.includes("@") && !entry.startsWith("@")) {
      if (email === entry) return true;
      continue;
    }
    const wanted = entry.replace(/^@/, "");
    if (!wanted) continue;
    if (domain === wanted || domain.endsWith(`.${wanted}`)) return true;
  }
  return false;
}

function headerValues(message, name) {
  const wanted = String(name || "").toLowerCase();
  const lines = Array.isArray(message?.headerLines) ? message.headerLines : [];
  const values = [];
  for (const raw of lines) {
    const line = String(raw || "");
    const index = line.indexOf(":");
    if (index < 0) continue;
    if (line.slice(0, index).trim().toLowerCase() === wanted) values.push(line.slice(index + 1).trim());
  }
  return values;
}

function automatedHeader(message) {
  const autoSubmitted = headerValues(message, "auto-submitted").join(" ").toLowerCase();
  if (autoSubmitted && autoSubmitted !== "no") return true;
  const precedence = headerValues(message, "precedence").join(" ").toLowerCase();
  if (/\b(?:bulk|list|junk)\b/.test(precedence)) return true;
  if (headerValues(message, "list-unsubscribe").length) return true;
  if (headerValues(message, "x-auto-response-suppress").length) return true;
  if (headerValues(message, "x-autoreply").length || headerValues(message, "x-autorespond").length) return true;
  return false;
}

function automatedNotice(subject, body) {
  if (/your grok bot is on it/i.test(subject) || /your grok bot is on it/i.test(body)) return true;
  // X / Grok 等平台的自动通知邮件通常会同时带 Author、Source 和 Posted 三段。
  return (
    /\bAuthor:\s*@[A-Za-z0-9_]{1,30}\b/i.test(body) &&
    /\bSource:\s*https?:\/\/(?:www\.)?(?:x|twitter)\.com\/[^\s]*\/status\/\d+/i.test(body) &&
    /\bPosted:\s*\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/i.test(body)
  );
}

function replyMessage(message, subject) {
  return Boolean(String(message?.inReplyTo || "").trim()) || REPLY_SUBJECT.test(subject);
}

function hasAttachment(message) {
  return (Array.isArray(message?.attachments) ? message.attachments : []).some(
    (attachment) => attachment && (Number(attachment.size) > 0 || String(attachment.contentBase64 || "").length > 0)
  );
}

/**
 * 判定一封外部来信是否满足投稿规格。
 * bodyText 由调用方用纯文本正文（或 HTML 折成的文本）传入；不要包含主题行。
 */
export function classifySubmission(message, { bodyText = "", submissionAddress = "", blockedSenders = [] } = {}) {
  const sender = senderAddressOf(message);
  if (!sender) return { accepted: false, reason: "missing_sender", replyEligible: false, sender: "" };
  if (senderBlocked(sender, blockedSenders)) return { accepted: false, reason: "blocked_sender", replyEligible: false, sender };
  if (String(message?.autoReplyFrom || "").trim()) return { accepted: false, reason: "auto_reply", replyEligible: false, sender };
  if (automatedHeader(message)) return { accepted: false, reason: "automated_message", replyEligible: false, sender };
  const local = sender.slice(0, sender.lastIndexOf("@"));
  if (AUTOMATED_LOCAL.test(local)) return { accepted: false, reason: "automated_sender", replyEligible: false, sender };

  const subject = singleLine(message?.subject);
  const body = String(bodyText ?? "").trim();
  if (replyMessage(message, subject)) return { accepted: false, reason: "reply_message", replyEligible: false, sender };
  if (automatedNotice(subject, body)) return { accepted: false, reason: "automated_notice", replyEligible: false, sender };

  const expected = normalizeEmail(submissionAddress);
  if (expected) {
    const to = addressList(message?.to)
      .map((item) => normalizeEmail(item.address))
      .filter(Boolean);
    if (!to.includes(expected)) return { accepted: false, reason: "wrong_recipient", replyEligible: false, sender };
  }

  if (!subject) return { accepted: false, reason: "missing_subject", replyEligible: true, sender };
  if (!SUBMISSION_SUBJECT.test(subject)) return { accepted: false, reason: "bad_subject", replyEligible: true, sender };
  if (!body) return { accepted: false, reason: "empty_body", replyEligible: true, sender };
  if (body.length < SUBMISSION_MIN_BODY_CHARS && !hasAttachment(message)) {
    return { accepted: false, reason: "body_too_short", replyEligible: true, sender };
  }
  return { accepted: true, reason: "ok", replyEligible: false, sender };
}
