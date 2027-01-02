// 邮件投稿：站点配置的收件箱是唯一的内容入口。
//
// Backend 定时读未读邮件，把正文和附件转成一条隐藏的待审 intel，交给 Editor Agent
// 做最低限度的内容安全判断。除明确色情、暴力等违法有害内容外都通过；发件人姓名
// 与地址直接记在记录上，不创建账号。通过后公开并回信，被拒内容从不公开。
//
// 入口先做确定性投稿规格过滤（不调用模型）：不合规的确认后丢弃，并回一封说明
// 具体原因和下一步的固定反馈；合规的才进入待审队列。自动通知、自动回复、讨论串
// 回复不回信，避免回信风暴和 Agent token 浪费。
//
// 去重靠邮件的 Message-ID（没有时用 uid/发件人/日期/主题/大小的摘要），记在
// email_submissions。入库瞬时失败最多重试 3 次，读信失败先不 ack；最终成功或
// 最终失败才标已读，既不静默丢信，也不会让一封坏信无限重试。
// 图片与可下载附件走 HTTP 上传同一套 storeUploadedFile：类型、尺寸、配额都不另写一份。

import { createHash } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { keyEntry, truthy } from "@knot/config";
import { createEmailIntel, resumePendingReviews } from "./intel.js";
import { createMailClient, imapReady } from "./mailClient.js";
import { MAX_FILES, MAX_IMAGES, isArchiveUpload, isAttachmentUpload, isBmpImageUpload, uploadName } from "./information.js";
import { ensureLayout, tmpPath } from "./storage.js";
import { imageUploadLimit, storeUploadedFile } from "./uploadStore.js";
import { attachmentOpens } from "./readable.js";
import { newStorageName } from "./uploads.js";
import { intelAgentId } from "./agents/openclaw.js";
import { agentMailSettings, createAgentMailApiClient } from "./agentMail.js";
import { classifySubmission } from "./submissionIntake.js";
import { loadBlockedSenderPatterns } from "./submissionBlocks.js";
import { sendSubmissionGuide, submissionMailboxAddress, syncSubmissionReplyDelivery } from "./submissionReplies.js";

// 一次轮询最多读几封。没处理完的仍是未读，下一次接着拿；不要一口气把邮箱拉空。
export const EMAIL_SUBMISSION_LIMIT = 20;
const MAX_SUBMISSION_ATTEMPTS = 3;
const REPLY_DELIVERY_SYNC_MS = 5 * 60 * 1000;
const EMAIL_BODY_MAX = 200_000;
const IMAGE_EXT = /\.(jpe?g|png|webp|gif|avif|bmp)$/i;
const MIME_EXT = {
  "application/pdf": ".pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
  "text/markdown": ".md",
};

function configLimit(env, key, fallback) {
  const raw = String(env?.[key] ?? "").trim();
  if (raw) {
    const value = Number(raw);
    if (Number.isFinite(value) && value >= 0) return Math.floor(value);
  }
  const declared = Number(keyEntry(key)?.default);
  return Number.isFinite(declared) && declared >= 0 ? Math.floor(declared) : fallback;
}

function submissionLimits(env = process.env) {
  return {
    senderHourly: configLimit(env, "KNOT_EDITOR_EMAIL_SENDER_HOURLY_LIMIT", 6),
    senderDaily: configLimit(env, "KNOT_EDITOR_EMAIL_SENDER_DAILY_LIMIT", 20),
    globalHourly: configLimit(env, "KNOT_EDITOR_EMAIL_HOURLY_LIMIT", 60),
    guideCooldownSeconds: configLimit(env, "KNOT_EDITOR_EMAIL_GUIDE_COOLDOWN_SECONDS", 86_400),
    guideHourly: configLimit(env, "KNOT_EDITOR_EMAIL_GUIDE_HOURLY_LIMIT", 20),
  };
}

function headerText(value, max) {
  const text = String(value || "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return text.length > max ? text.slice(0, max) : text;
}

function encodedBody(value) {
  const text = String(value || "").replace(/\r\n?/g, "\n").trim();
  return text.length > EMAIL_BODY_MAX ? text.slice(0, EMAIL_BODY_MAX) : text;
}

/**
 * 邮件正文不会直接当 HTML 展示：先折成可读的纯文本。脚本、样式、head 整段丢弃；
 * 换行标签换行，其余标签当空格。实体只解最常见的几个，别的原样留着让 Editor Agent 看。
 */
export function htmlToText(html) {
  const text = String(html || "")
    .replace(/<(script|style|head)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/?(p|div|li|tr|h[1-6]|blockquote)\b[^>]*>/gi, "\n")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");
  return encodedBody(
    text
      .split("\n")
      .map((line) => line.replace(/[ \t]+/g, " ").trim())
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
  );
}

/** 用邮件的 Message-ID 认一封信；没有 Message-ID 的，用摘要当键。 */
export function emailMessageKey(message, mailbox = "INBOX") {
  const id = String(message?.messageId || "").trim();
  if (id) return id.slice(0, 512);
  const source = [mailbox, message?.uid ?? "", message?.from?.[0]?.address || "", message?.date || "", message?.subject || "", message?.size || ""];
  return `fallback-${createHash("sha256").update(source.join("\u0000")).digest("hex")}`;
}

/** 邮件正文 -> 待审的 intel 正文：主题作为一级标题，下面是邮件文字（没有文字才退到 HTML）。 */
export function emailSubmissionBody(message) {
  const text = typeof message?.text === "string" ? encodedBody(message.text) : "";
  const body = text || htmlToText(message?.html);
  const subject = String(message?.subject || "").replace(/\s+/g, " ").trim();
  return [subject ? `# ${subject}` : "", body].filter(Boolean).join("\n\n").trim();
}

// intel.detail.emailSubmission 的形状。发件人名称/地址与主题是 Editor Agent 判断
// 「这封信是谁写的、在说什么」的上下文，也是通过后作为文章署名的依据。
export function emailSubmissionMeta(message, messageKey = "") {
  const first = Array.isArray(message?.from) ? message.from[0] : null;
  return {
    from: {
      name: headerText(first?.name, 120),
      address: headerText(first?.address, 320),
    },
    subject: headerText(message?.subject, 500),
    messageKey: headerText(messageKey, 512),
  };
}

function attachmentName(attachment, index) {
  const named = uploadName(attachment?.filename || "");
  if (named) return named;
  const ext = MIME_EXT[String(attachment?.contentType || "").toLowerCase().split(";")[0].trim()] || "";
  return `attachment-${index + 1}${ext}`;
}

function isImageAttachment(name, mime) {
  return String(mime || "").toLowerCase().startsWith("image/") || IMAGE_EXT.test(name) || isBmpImageUpload({ originalname: name, mimetype: mime });
}

/**
 * 把邮件附件分成图片与可下载附件，上限沿用帖子的 MAX_IMAGES / MAX_FILES。
 * 不是帖子接收的图片格式、也不是支持的文档类型（或超上限）的附件记在 ignored 里。
 */
export function emailAttachmentPlan(message) {
  const images = [];
  const files = [];
  let ignored = 0;
  const attachments = Array.isArray(message?.attachments) ? message.attachments : [];
  for (let index = 0; index < attachments.length; index += 1) {
    const attachment = attachments[index];
    const name = attachmentName(attachment, index);
    const mime = String(attachment?.contentType || "").split(";")[0].trim().toLowerCase();
    if (!attachment?.contentBase64) {
      ignored += 1;
      continue;
    }
    if (isImageAttachment(name, mime)) {
      if (images.length >= MAX_IMAGES) ignored += 1;
      else images.push({ kind: "image", name, mime, contentBase64: attachment.contentBase64 });
      continue;
    }
    if (isAttachmentUpload({ originalname: name })) {
      if (files.length >= MAX_FILES) ignored += 1;
      else files.push({ kind: "file", name, mime, contentBase64: attachment.contentBase64 });
      continue;
    }
    ignored += 1;
  }
  return { images, files, ignored };
}

function attachmentUploadLimit() {
  const raw = Number(process.env.KNOT_UPLOAD_ATTACHMENT_MAX_BYTES);
  if (Number.isFinite(raw) && raw > 0) return Math.floor(raw);
  const entry = keyEntry("KNOT_UPLOAD_ATTACHMENT_MAX_BYTES");
  return Number(entry?.default) || 50 * 1024 * 1024;
}

function codeOf(error) {
  return String(error?.code || error?.message || "email_failed").replace(/\s+/g, " ").slice(0, 120);
}

export function agentMailSubmissionSettings(env = process.env) {
  return agentMailSettings(env);
}

function agentMailFrom(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value.flatMap(agentMailFrom);
  if (typeof value === "string") return value.trim() ? [{ name: "", address: value.trim() }] : [];
  if (typeof value === "object") {
    const address = String(value.email || value.address || "").trim();
    return address ? [{ name: String(value.name || ""), address }] : [];
  }
  return [];
}

function agentMailAttachments(value) {
  return (Array.isArray(value) ? value : []).map((attachment) => ({
    filename: String(attachment?.filename || ""),
    contentType: String(attachment?.content_type || attachment?.contentType || ""),
    size: Number(attachment?.size) || 0,
    contentBase64: String(attachment?.content_base64 || attachment?.contentBase64 || ""),
  }));
}

/** AgentMail 的 pull 条目 → emailSubmission 内部与 IMAP 来信同形的一封邮件。 */
export function agentMailSubmissionMessage(item) {
  const id = String(item?.id || "");
  return {
    uid: id,
    messageId: String(item?.message_id_header || item?.messageId || "").trim() || id,
    from: agentMailFrom(item?.from),
    to: agentMailFrom(item?.to),
    cc: agentMailFrom(item?.cc),
    subject: String(item?.subject || ""),
    text: typeof item?.text === "string" ? item.text : "",
    html: typeof item?.html === "string" ? item.html : "",
    date: String(item?.received_at || ""),
    size: Number(item?.size) || 0,
    attachments: agentMailAttachments(item?.attachments),
    inReplyTo: String(item?.in_reply_to || item?.inReplyTo || "").trim(),
    autoReplyFrom: String(item?.auto_reply_from || "").trim(),
    // pull 响应里每封邮件自带租约令牌；ack 时必须原样带回，否则服务端返回
    // lease_token_required，邮件会在租约到期后反复回到 pending。
    leaseToken: String(item?.lease_token || ""),
    leaseExpiresAt: String(item?.lease_expires_at || ""),
  };
}

/**
 * AgentMail v1 收信后会把 Maildir 里的副本移到 pending_messages，只能用 Agent API 的
 * pull 取信、ack 收尾。实现和 IMAP 客户端相同的 list/read/markSeen 表面，投稿轮询
 * 的余下路径就不必区分来源。pull 的元素本身已带全文，read 只返回本次拉到的缓存。
 */
export function createAgentMailSubmissionClient({
  token,
  baseUrl = "https://agentmail.xknot.si",
  fetchImpl = fetch,
  leaseSeconds = 3600,
} = {}) {
  const root = String(baseUrl || "").replace(/\/+$/, "");
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const pulled = new Map();

  async function request(path, init = {}) {
    const response = await fetchImpl(`${root}${path}`, {
      ...init,
      headers: { ...headers, ...(init.headers || {}) },
      signal: init.signal || AbortSignal.timeout(120_000),
    });
    let body = null;
    try {
      body = await response.json();
    } catch {
      // 非 JSON 的网关错误按 HTTP 状态报，不让 JSON 解析盖住真正的问题。
    }
    if (!response.ok) {
      const code = body?.error?.code || `http_${response.status}`;
      const error = new Error(`AgentMail 投稿接口错误（${code}）`);
      error.code = code;
      throw error;
    }
    return body;
  }

  return {
    imapReady: true,
    async listMessages({ limit = EMAIL_SUBMISSION_LIMIT } = {}) {
      const data = await request("/v1/agent/messages/pull", {
        method: "POST",
        body: JSON.stringify({ limit, lease_seconds: leaseSeconds }),
      });
      const items = Array.isArray(data?.items) ? data.items : [];
      pulled.clear();
      for (const item of items) pulled.set(String(item.id), agentMailSubmissionMessage(item));
      return [...pulled.values()].map((message) => ({
        uid: message.uid,
        messageId: message.messageId,
        from: message.from,
        to: message.to,
        cc: message.cc,
        inReplyTo: message.inReplyTo,
        date: message.date,
        subject: message.subject,
        size: message.size,
      }));
    },
    async readMessage(uid) {
      return pulled.get(String(uid)) || null;
    },
    async markSeen(uid) {
      const id = String(uid || "");
      if (!id) return;
      const leaseToken = String(pulled.get(id)?.leaseToken || "");
      await request(`/v1/agent/messages/${encodeURIComponent(id)}/ack`, {
        method: "POST",
        body: JSON.stringify({ lease_token: leaseToken }),
      });
      pulled.delete(id);
    },
  };
}

/**
 * 附件落成 uploads，和 HTTP 上传走同一个 storeUploadedFile（类型判断、BMP 转码、配额、
 * 卡片图都在那里面）。bad_mime、打不开的文档等单张附件的问题跳过它，不让整封信丢掉；
 * 内容还是由 createIntel 收下、Editor Agent 评审。
 */
export async function storeEmailAttachments(pool, { uploadDir, message, storeFile = storeUploadedFile } = {}) {
  const plan = emailAttachmentPlan(message);
  const imageIds = [];
  const fileIds = [];
  const skipped = [];
  ensureLayout(uploadDir);
  for (const item of [...plan.images, ...plan.files]) {
    const bytes = Buffer.from(String(item.contentBase64 || ""), "base64");
    if (!bytes.length) {
      skipped.push({ name: item.name, code: "empty_attachment" });
      continue;
    }
    const limit = item.kind === "image" ? imageUploadLimit() : attachmentUploadLimit();
    if (limit > 0 && bytes.length > limit) {
      skipped.push({ name: item.name, code: "file_too_large" });
      continue;
    }
    if (item.kind === "file" && !isArchiveUpload({ originalname: item.name }) && !attachmentOpens(item.name, bytes)) {
      skipped.push({ name: item.name, code: "unreadable_file" });
      continue;
    }
    const tempName = newStorageName(item.name);
    const tempFile = tmpPath(uploadDir, tempName);
    await writeFile(tempFile, bytes);
    try {
      const stored = await storeFile({
        uploadDir,
        pool,
        kind: item.kind,
        name: item.name,
        file: { path: tempFile, filename: tempName, originalname: item.name, mimetype: item.mime, size: bytes.length },
      });
      if (item.kind === "image") imageIds.push(stored.id);
      else fileIds.push(stored.id);
    } catch (error) {
      skipped.push({ name: item.name, code: codeOf(error) });
    } finally {
      await rm(tempFile, { force: true }).catch(() => {});
    }
  }
  return { imageIds, fileIds, skipped, ignored: plan.ignored };
}

/** 查最近窗口里已进入审核队列的投稿数；返回空串表示未超限。 */
async function submissionRateReason(pool, { sender, limits, current }) {
  const active = limits.senderHourly > 0 || limits.senderDaily > 0 || limits.globalHourly > 0;
  if (!active) return "";
  const hourAgo = new Date(current.getTime() - 60 * 60 * 1000);
  const dayAgo = new Date(current.getTime() - 24 * 60 * 60 * 1000);
  const { rows } = await pool.query(
    `SELECT
       count(*) FILTER (WHERE created_at >= $1 AND lower(from_address) = lower($2))::int AS sender_hour,
       count(*) FILTER (WHERE created_at >= $3 AND lower(from_address) = lower($2))::int AS sender_day,
       count(*) FILTER (WHERE created_at >= $1)::int AS global_hour
     FROM email_submissions`,
    [hourAgo, sender, dayAgo]
  );
  const row = rows[0] || {};
  if (limits.senderHourly > 0 && Number(row.sender_hour) >= limits.senderHourly) return "sender_hourly_limit";
  if (limits.senderDaily > 0 && Number(row.sender_day) >= limits.senderDaily) return "sender_daily_limit";
  if (limits.globalHourly > 0 && Number(row.global_hour) >= limits.globalHourly) return "global_hourly_limit";
  return "";
}

/**
 * 写一条轻量拒收审计（不存正文和附件），并按策略回固定拒收反馈。
 * 同一发件人在冷却窗口内已经收过反馈就不再发；自动通知类根本不会走到这里。
 */
async function recordSubmissionRejection(pool, {
  messageKey,
  mailbox,
  message,
  sender = "",
  reason,
  replyEligible = false,
  env = process.env,
  current = new Date(),
  log = () => {},
  sendGuide = sendSubmissionGuide,
  guideCooldownSeconds = 86_400,
  guideHourlyLimit = 20,
}) {
  let guideStatus = "skipped";
  let canSendGuide = Boolean(replyEligible && sender);
  if (canSendGuide && guideCooldownSeconds > 0) {
    try {
      const { rows } = await pool.query(
        `SELECT 1 FROM submission_intake
         WHERE from_address = $1 AND guide_status IN ('sent', 'unknown') AND created_at > $2
         LIMIT 1`,
        [sender, new Date(current.getTime() - guideCooldownSeconds * 1000)]
      );
      if (rows.length) {
        canSendGuide = false;
        guideStatus = "cooldown";
      }
    } catch (error) {
      // 查不到回执时宁可少回一封，也不冒回信风暴的风险。
      canSendGuide = false;
      log(`邮件投稿：查询拒收反馈回执失败（${codeOf(error)}）`);
    }
  }
  if (canSendGuide && guideHourlyLimit > 0) {
    try {
      const { rows } = await pool.query(
        `SELECT count(*)::int AS guide_hour FROM submission_intake
         WHERE guide_status IN ('sent', 'unknown') AND created_at > $1`,
        [new Date(current.getTime() - 60 * 60 * 1000)]
      );
      if (Number(rows[0]?.guide_hour) >= guideHourlyLimit) {
        canSendGuide = false;
        guideStatus = "guide_budget";
      }
    } catch (error) {
      canSendGuide = false;
      log(`邮件投稿：查询拒收反馈预算失败（${codeOf(error)}）`);
    }
  }
  let auditId = null;
  try {
    const inserted = await pool.query(
      `INSERT INTO submission_intake
         (message_key, mailbox, from_address, subject, size_bytes, reason, guide_status)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id`,
      [
        String(messageKey || "").slice(0, 512),
        mailbox,
        sender || "",
        headerText(message?.subject, 500),
        Math.max(0, Math.trunc(Number(message?.size) || 0)),
        reason,
        canSendGuide ? "pending" : guideStatus,
      ]
    );
    auditId = inserted.rows?.[0]?.id || null;
  } catch (error) {
    canSendGuide = false;
    guideStatus = "audit_failed";
    log(`邮件投稿：拦截记录写入失败（${codeOf(error)}）`);
  }
  let guideSent = false;
  if (canSendGuide) {
    let outcome = null;
    try {
      outcome = await sendGuide({ message, messageKey, env, reason });
    } catch (error) {
      outcome = { status: "failed", error: codeOf(error) };
    }
    if (outcome?.status === "sent" || outcome?.status === "unknown") {
      guideStatus = outcome.status;
      guideSent = outcome.status === "sent";
    } else if (outcome?.status === "failed") {
      guideStatus = "failed";
      log(`邮件投稿：拒收反馈回信失败（${String(outcome.error || "mail_failed").slice(0, 120)}）`);
    } else {
      guideStatus = "skipped";
    }
    if (auditId) {
      try {
        await pool.query(`UPDATE submission_intake SET guide_status = $2 WHERE id = $1`, [auditId, guideStatus]);
      } catch (error) {
        log(`邮件投稿：拒收反馈状态写入失败（${codeOf(error)}）`);
      }
    }
  }
  return { guideStatus, guideSent };
}

/**
 * 跑一轮：读未读邮件，先做确定性投稿规格过滤，再对合规且未记过的信建一条 intel。
 * 返回计数供日志与测试看；任何一封出错都只记 failed，不影响其他邮件。
 * 这里只负责交进待审队列；是否公开由 Editor Agent 的终审结果决定。
 */
export async function runEmailSubmissionCycle(
  pool,
  {
    mail,
    uploadDir,
    mailbox = "INBOX",
    limit = EMAIL_SUBMISSION_LIMIT,
    now = () => new Date(),
    log = () => {},
    post = createEmailIntel,
    storeFile = storeUploadedFile,
    env = process.env,
    sendGuide = sendSubmissionGuide,
    submissionAddress = "",
    blockedSenders = null,
    limits = null,
  } = {}
) {
  const empty = { scanned: 0, posted: 0, recorded: 0, skipped: 0, failed: 0, rejected: 0, guideSent: 0 };
  if (!mail || mail.imapReady === false) return empty;
  const address = String(submissionAddress || submissionMailboxAddress(env) || "").trim();
  const blocked = Array.isArray(blockedSenders)
    ? blockedSenders
    : await loadBlockedSenderPatterns(pool, env);
  const rate = limits || submissionLimits(env);
  const clock = now();
  const current = clock instanceof Date ? clock : new Date(clock);
  const summaries = await mail.listMessages({ mailbox, limit, unreadOnly: true });
  const result = { scanned: summaries.length, posted: 0, recorded: 0, skipped: 0, failed: 0, rejected: 0, guideSent: 0 };
  const markSeen = async (uid) => {
    try {
      await mail.markSeen(uid, { mailbox, seen: true });
    } catch (error) {
      log(`邮件投稿：标记已读失败（${codeOf(error)}）`);
    }
  };
  const reject = async (key, message, verdict) => {
    const outcome = await recordSubmissionRejection(pool, {
      messageKey: key,
      mailbox,
      message,
      sender: verdict.sender || "",
      reason: verdict.reason,
      replyEligible: Boolean(verdict.replyEligible),
      env,
      current,
      log,
      sendGuide,
      guideCooldownSeconds: rate.guideCooldownSeconds,
      guideHourlyLimit: rate.guideHourly,
    });
    result.rejected += 1;
    if (outcome?.guideSent) result.guideSent += 1;
  };

  for (const summary of summaries) {
    const key = emailMessageKey(summary, mailbox);
    const found = await pool.query(`SELECT id, status FROM email_submissions WHERE message_key = $1`, [key]);
    if (found.rows[0] && found.rows[0].status !== "received") {
      // posted / failed 都是处理过的事实；之前失败的不自动重试，免得一封坏信占住每一轮。
      await markSeen(summary.uid);
      result.skipped += 1;
      continue;
    }
    let message;
    try {
      message = await mail.readMessage(summary.uid, { mailbox, attachmentContent: true });
    } catch (error) {
      result.failed += 1;
      log(`邮件投稿：读取邮件失败（${codeOf(error)}）`);
      // 读信是瞬时故障的高发点。先不 ack，等租约到期/下一轮再试；
      // 否则正文和附件会被永久删除，管理员也看不到失败记录。
      continue;
    }
    if (!message) {
      result.skipped += 1;
      await markSeen(summary.uid);
      continue;
    }

    const text = typeof message?.text === "string" ? message.text : "";
    const bodyText = text.trim() ? text : htmlToText(message?.html);
    const verdict = classifySubmission(message, {
      bodyText,
      submissionAddress: address,
      blockedSenders: blocked,
    });
    if (!verdict.accepted) {
      await reject(key, message, verdict);
      await markSeen(summary.uid);
      continue;
    }
    const rateReason = await submissionRateReason(pool, { sender: verdict.sender, limits: rate, current });
    if (rateReason) {
      await reject(key, message, { sender: verdict.sender, reason: rateReason, replyEligible: true });
      await markSeen(summary.uid);
      continue;
    }

    const claimed = await pool.query(
      `INSERT INTO email_submissions (message_key, mailbox, from_address, subject, status)
       VALUES ($1, $2, $3, $4, 'received')
       ON CONFLICT (message_key) DO UPDATE
         SET attempts = email_submissions.attempts + 1, updated_at = now()
         WHERE email_submissions.status = 'received'
       RETURNING id, attempts`,
      [key, mailbox, String(message.from?.[0]?.address || ""), String(message.subject || "").slice(0, 500)]
    );
    if (!claimed.rows[0]) {
      await markSeen(summary.uid);
      result.skipped += 1;
      continue;
    }
    const id = claimed.rows[0].id;
    const attempts = Math.max(1, Number(claimed.rows[0].attempts) || 1);
    try {
      // 上一次进程可能在 intel 已写入、email_submissions 尚未标 posted 时退出。
      // 同一 message_key 已经有 intel 时只补关联并重新排队，不再生成第二条。
      const existing = await pool.query(
        `SELECT id FROM intel
          WHERE detail->'emailSubmission'->>'messageKey' = $1
          ORDER BY created_at ASC, id ASC
          LIMIT 1`,
        [key]
      );
      if (existing.rows[0]) {
        await pool.query(
          `UPDATE email_submissions SET status = 'posted', intel_id = $2, last_error = NULL, updated_at = now() WHERE id = $1`,
          [id, existing.rows[0].id]
        );
        await resumePendingReviews(pool).catch((error) =>
          log(`邮件投稿：恢复待审记录排队失败（${codeOf(error)}）`)
        );
        await markSeen(summary.uid);
        result.posted += 1;
        log(`邮件投稿：已恢复同一封信的待审记录 ${existing.rows[0].id}`);
        continue;
      }
      const attachments = await storeEmailAttachments(pool, { uploadDir, message, storeFile });
      if (attachments.skipped.length || attachments.ignored) {
        log(`邮件投稿：${attachments.skipped.length} 个附件被跳过，${attachments.ignored} 个附件不在可接收的类型或数量里`);
      }
      const intel = await post(pool, {
        message,
        body: emailSubmissionBody(message),
        imageIds: attachments.imageIds,
        fileIds: attachments.fileIds,
        submission: emailSubmissionMeta(message, key),
      });
      await pool.query(
        `UPDATE email_submissions SET status = 'posted', intel_id = $2, last_error = NULL, updated_at = now() WHERE id = $1`,
        [id, intel?.id || null]
      );
      await markSeen(summary.uid);
      result.recorded += 1;
      result.posted += 1;
    } catch (error) {
      // post() 可能已经提交 intel，但返回前的读取/附件关联失败。此时不能把它
      // 记成 failed 再 ack，否则邮件被丢弃、隐藏内容却仍可能被审核公开。
      let recovered = null;
      try {
        const existing = await pool.query(
          `SELECT id FROM intel
            WHERE detail->'emailSubmission'->>'messageKey' = $1
            ORDER BY created_at ASC, id ASC
            LIMIT 1`,
          [key]
        );
        recovered = existing.rows[0]?.id || null;
        if (recovered) {
          await pool.query(
            `UPDATE email_submissions SET status = 'posted', intel_id = $2, last_error = NULL, updated_at = now() WHERE id = $1`,
            [id, recovered]
          );
          await resumePendingReviews(pool).catch((retryError) =>
            log(`邮件投稿：恢复待审记录排队失败（${codeOf(retryError)}）`)
          );
        }
      } catch (recoveryError) {
        log(`邮件投稿：核对已写入的待审记录失败（${codeOf(recoveryError)}）`);
        throw error;
      }
      if (recovered) {
        await markSeen(summary.uid);
        result.posted += 1;
        log(`邮件投稿：邮件已入库但返回失败，已恢复待审记录 ${recovered}（${codeOf(error)}）`);
        continue;
      }
      if (attempts < MAX_SUBMISSION_ATTEMPTS) {
        await pool.query(
          `UPDATE email_submissions SET last_error = $2, updated_at = now() WHERE id = $1`,
          [id, codeOf(error)]
        );
        result.failed += 1;
        log(`邮件投稿：第 ${attempts}/${MAX_SUBMISSION_ATTEMPTS} 次入库失败，保留未读稍后重试（${codeOf(error)}）`);
        continue;
      }
      await pool.query(
        `UPDATE email_submissions SET status = 'failed', last_error = $2, updated_at = now() WHERE id = $1`,
        [id, codeOf(error)]
      );
      await markSeen(summary.uid);
      result.failed += 1;
      log(`邮件投稿：一封邮件没有成为帖子（${codeOf(error)}）`);
    }
  }
  return result;
}

export function startEmailSubmissionPoller({
  pool,
  uploadDir,
  mailbox = "INBOX",
  intervalSeconds = 60,
  enabled = true,
  mail = null,
  log = (line) => console.log(line),
  errorLog = (line) => console.error(line),
  startupDelayMs = 0,
} = {}) {
  if (!enabled) return null;
  if (!intelAgentId()) {
    errorLog("邮件投稿未开启：OPENCLAW_EDITOR_AGENT 为空，Editor Agent 不在");
    return null;
  }
  const agentMail = agentMailSubmissionSettings(process.env);
  if (!mail && !agentMail && !imapReady(process.env)) {
    errorLog("邮件投稿未开启：没有配置 AgentMail 投稿令牌或 IMAP_HOST");
    return null;
  }
  const client = mail || (agentMail ? createAgentMailSubmissionClient(agentMail) : createMailClient());
  const replyClient = agentMail ? createAgentMailApiClient(agentMail) : null;
  const intervalMs = Math.max(1000, Number(intervalSeconds) * 1000 || 60_000);
  let running = false;
  let stopped = false;
  let lastReplySyncAt = 0;
  const tick = async () => {
    if (running || stopped) return;
    running = true;
    try {
      const counts = await runEmailSubmissionCycle(pool, { mail: client, uploadDir, mailbox, log });
      if (counts.posted || counts.failed || counts.rejected) {
        log(
          `邮件投稿：收到 ${counts.scanned} 封，交审 ${counts.posted} 封，失败 ${counts.failed} 封，拦截 ${counts.rejected} 封，回指南 ${counts.guideSent} 封`
        );
      }
    } catch (error) {
      errorLog(`邮件投稿轮询出错（${codeOf(error)}）`);
    } finally {
      if (replyClient && Date.now() - lastReplySyncAt >= REPLY_DELIVERY_SYNC_MS) {
        lastReplySyncAt = Date.now();
        try {
          const result = await syncSubmissionReplyDelivery(pool, { client: replyClient });
          if (result.updated) log(`邮件投稿：回信投递状态更新 ${result.updated} 条`);
        } catch (error) {
          errorLog(`邮件投稿回信投递状态同步出错（${codeOf(error)}）`);
        }
      }
      running = false;
    }
  };
  const first = setTimeout(tick, startupDelayMs);
  first.unref?.();
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return {
    stop() {
      stopped = true;
      clearTimeout(first);
      clearInterval(timer);
    },
    tick,
  };
}

/** 环境上的总开关：显式打开、有一个可用的取信来源、Editor Agent 也在，三样才轮询。 */
export function emailSubmissionReady(env = process.env) {
  return (
    truthy(env.KNOT_EDITOR_EMAIL_ENABLED) &&
    (Boolean(agentMailSubmissionSettings(env)) || imapReady(env)) &&
    Boolean(intelAgentId())
  );
}
