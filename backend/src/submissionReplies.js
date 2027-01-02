// 邮件投稿的编辑结果回信。Editor Agent 不直接发信，它只把判定交回 Backend；
// 这里由 Backend 在结果落库后给发件人回一封邮件：通过时给文章链接，真正的投稿
// 未通过时给 Editor Agent 写下的原因，非投稿则解释原因并给出如何投稿的引导。

import { createHash } from "node:crypto";
import { truthy } from "@knot/config";
import { loadBootstrapConfig } from "./config.js";
import { readProfileSync } from "./profile.js";
import { createMailClient, describeMailError, localMailReady } from "./mailClient.js";
import { normalizeEmail } from "./emailAddress.js";
import { recordUrl } from "./recordUrl.js";
import { emailSenderOf } from "./emailMeta.js";
import { agentMailSettings, createAgentMailApiClient } from "./agentMail.js";

function singleLine(value, max = 200) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? text.slice(0, max) : text;
}

// 投稿地址优先用实际配置的收件邮箱（MAIL_FROM / SMTP_FROM / IMAP_USER）；
// 没有配置时才按站点域名前段推导（如 cpswang.xknot.si → cpswang@xknot.si）。
// taiwan 的 AgentMail 用户名受最短 7 位限制，实际邮箱是 taiwan-station@xknot.si，
// 不能强行按域名前段推导，否则会把真实来信判成收件人不对而丢弃。
export function submissionMailboxAddress(env = process.env) {
  const configured = normalizeEmail(env.MAIL_FROM || env.SMTP_FROM || env.IMAP_USER || "");
  if (configured) return configured;
  const origin = String(env.PUBLIC_WEB_ORIGIN || env.KNOT_PUBLIC_ORIGIN || "").trim();
  try {
    const host = origin ? new URL(origin).hostname.toLowerCase() : "";
    if (host.endsWith(".xknot.si")) {
      const label = host.slice(0, -".xknot.si".length);
      if (/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)) return `${label}@xknot.si`;
    }
  } catch {
    // 地址写坏了就退到邮箱配置。
  }
  return "";
}

function siteIdentity(env = process.env) {
  const bootstrap = loadBootstrapConfig(env);
  const { site } = readProfileSync(bootstrap.profileFile);
  const origin = String(bootstrap.publicWebOrigin || "").trim().replace(/\/+$/, "");
  let host = "";
  try {
    host = origin ? new URL(origin).host : "";
  } catch {
    // 地址写坏了也不影响回信；名称退到「Knot」。
  }
  return {
    name: site?.name || host || "Knot",
    origin,
    locale: site?.locale || "zh-CN",
    contact: site?.contact || "",
    mailbox: submissionMailboxAddress(env) || String(env.MAIL_FROM || env.SMTP_FROM || "").trim(),
  };
}

export function submissionReplyEnabled(env = process.env) {
  return truthy(env.KNOT_EDITOR_EMAIL_ENABLED) && (Boolean(agentMailSettings(env)) || localMailReady(env));
}

function messageIdOf(value) {
  const text = String(value || "").trim();
  return /^<[^<>\s]+>$/.test(text) ? text : "";
}

function agentMailFailure(error) {
  return singleLine(error?.code || error?.status || error?.message || "mail_failed", 200);
}

/** 文章标题：优先用 Editor Agent 排版后的标题，没有就退回邮件主题。 */
export function submissionReplyTitle({ subject = "", formattedBody = "" } = {}) {
  const heading = String(formattedBody || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (heading) {
    const title = heading.replace(/^#{1,6}\s+/, "").replace(/[*_`~]+/g, "").trim();
    if (title) return singleLine(title, 200);
  }
  const original = singleLine(subject)
    .replace(/^\s*(?:Re:\s*)?投稿\s*(?:[｜|:：-]\s*)?/i, "")
    .replace(/^\s*Re:\s*/i, "");
  return singleLine(original || subject || "投稿", 200);
}

export function submissionReplyMessage({
  kind = "accepted",
  site = {},
  senderName = "",
  subject = "",
  title = "",
  reason = "",
  url = "",
  language = "",
} = {}) {
  const requestedLanguage = String(language || "").trim().toLowerCase();
  const chosenLanguage = requestedLanguage && requestedLanguage !== "und" ? requestedLanguage : String(site.locale || "zh-CN").toLowerCase();
  const english = chosenLanguage.startsWith("en");
  const siteName = singleLine(site.name) || "Knot";
  const caller = singleLine(senderName, 80);
  const sourceSubject = singleLine(subject);
  const articleTitle = singleLine(title) || sourceSubject || (english ? "your submission" : "你的投稿");
  const reasonLine = singleLine(reason, 400) || (english ? "No reason was recorded." : "未记录原因。");
  const link = singleLine(url, 500);
  const accepted = kind === "accepted";
  const nonSubmission = kind === "not_submission";
  const status = english
    ? accepted ? "accepted and published" : nonSubmission ? "not published as a submission" : "not accepted"
    : accepted ? "已采用并发布" : nonSubmission ? "未作为投稿发布" : "未采用";
  const fallbackSubject = english
    ? `${siteName} ${nonSubmission ? "message" : "submission"} ${status}`
    : `${siteName} ${nonSubmission ? "来信" : "投稿"}${status}`;
  const mailSubject = english
    ? sourceSubject
      ? `Re: ${sourceSubject} (${status})`
      : fallbackSubject
    : sourceSubject
      ? `Re: ${sourceSubject}（${status}）`
      : fallbackSubject;
  const lines = [
    english ? `Hello${caller ? `, ${caller}` : ""},` : `你好${caller ? `，${caller}` : ""}：`,
    "",
  ];
  if (accepted) {
    if (english) {
      lines.push(`Your submission to ${siteName} has been accepted and published.`, "", `Article: ${articleTitle}`);
      if (link) lines.push(`Link: ${link}`);
      lines.push("", "Thank you for submitting.", siteName);
    } else {
      lines.push(`你投给 ${siteName} 的稿件已通过编辑评审，并已在站点发布。`, "", `文章：${articleTitle}`);
      if (link) lines.push(`链接：${link}`);
      lines.push("", "感谢投稿。", siteName);
    }
  } else if (nonSubmission) {
    const mailbox = singleLine(site.mailbox, 254);
    if (english) {
      const where = mailbox ? `to ${mailbox}` : "to the site's submission mailbox";
      lines.push(
        `Your message to ${siteName} was not published as a submission.`,
        "",
        `Editorial assessment: ${reasonLine}`,
        "",
        `This message will not appear in the site's public feed. If you intended to submit, send a new email ${where} with the article title as the subject. After format checks, submissions are rejected only for explicit sexual content, graphic violence, credible threats, or other clearly illegal or harmful material.`,
        "",
        "Thank you for your message.",
        siteName
      );
    } else {
      const where = mailbox ? `发到 ${mailbox}` : "发到本站投稿邮箱";
      lines.push(
        `你发给 ${siteName} 的这封邮件没有被作为投稿发布。`,
        "",
        `编辑判断：${reasonLine}`,
        "",
        `这封邮件不会进入站点的公开信息流。如果你是想投稿，请把新邮件${where}，主题写清文章标题。通过格式检查后，只有明确色情、露骨暴力、可信威胁或其他明显违法有害内容才会被拒收。`,
        "",
        "感谢你的来信。",
        siteName
      );
    }
  } else if (english) {
    lines.push(`Your submission to ${siteName} was not accepted.`, "", `Subject: ${sourceSubject || articleTitle}`, `Reason: ${reasonLine}`, "", "Thank you for submitting.", siteName);
  } else {
    lines.push(`你投给 ${siteName} 的稿件未被采用。`, "", `主题：${sourceSubject || articleTitle}`, `原因：${reasonLine}`, "", "感谢投稿。", siteName);
  }
  return { subject: mailSubject, text: lines.join("\n") };
}

const GUIDE_REASON_LABELS = {
  missing_subject: { zh: "主题为空", en: "missing subject" },
  empty_body: { zh: "正文为空", en: "empty body" },
  body_too_short: { zh: "正文太短", en: "body too short" },
  wrong_recipient: { zh: "收件地址不是投稿邮箱", en: "wrong recipient" },
  blocked_sender: { zh: "发件地址被拒收", en: "sender not accepted" },
  sender_hourly_limit: { zh: "发送频率超限", en: "hourly sender limit" },
  sender_daily_limit: { zh: "发送频率超限", en: "daily sender limit" },
  global_hourly_limit: { zh: "站点投稿繁忙", en: "hourly site limit" },
};

function guideReason(reason, { mailbox, contact }) {
  switch (reason) {
    case "missing_subject":
      return {
        zh: "邮件主题为空。请把文章标题写进主题栏，再新发一封邮件。",
        en: "The subject is empty. Put the article title in the subject and send a new email.",
      };
    case "empty_body":
      return {
        zh: "邮件正文为空。请把文章内容写在正文，或附上完整稿件文件并写简短说明。",
        en: "The message body is empty. Put the content in the body, or attach the complete manuscript with a short cover note.",
      };
    case "body_too_short":
      return {
        zh: "正文少于 80 个字符，并且没有收到可处理的附件。请补足正文，或附上完整稿件文件并写简短说明。",
        en: "The body is under 80 characters and no usable attachment was received. Extend the body, or attach the complete manuscript with a short cover note.",
      };
    case "wrong_recipient":
      return {
        zh: `这封邮件没有直接发给本站投稿邮箱 ${mailbox}。请把完整内容新发到 ${mailbox}。`,
        en: `This email was not sent directly to the site's submission mailbox ${mailbox}. Send it to ${mailbox} as a new email.`,
      };
    case "blocked_sender":
      return {
        zh: `你的发件地址目前在站点的拒收名单中。如果这是正常投稿，请联系站点管理员${contact ? ` ${contact}` : ""} 解除，或换一个可正常收发的发件邮箱重新投稿。`,
        en: `Your sender address is currently on the site's rejection list. If this is a legitimate submission, contact the site owner${contact ? ` at ${contact}` : ""} to remove the block, or resend from a working sender address.`,
      };
    case "sender_hourly_limit":
      return {
        zh: "同一发件人一小时内可进入审核的投稿数已达上限。请至少等待一小时后再发送。",
        en: "This sender has reached the hourly limit for submissions entering review. Please wait at least one hour before retrying.",
      };
    case "sender_daily_limit":
      return {
        zh: "同一发件人过去 24 小时可进入审核的投稿数已达上限。请至少等待 24 小时后再发送。",
        en: "This sender has reached the 24-hour limit for submissions entering review. Please wait at least 24 hours before retrying.",
      };
    case "global_hourly_limit":
      return {
        zh: "站点这一小时收到的投稿已达上限。请稍后再发送。",
        en: "The site has reached its hourly submission limit. Please try again later.",
      };
    default:
      return {
        zh: "邮件没有通过投稿入口的自动检查。",
        en: "The message did not pass the site's submission intake checks.",
      };
  }
}

/** 未进入审核时的固定自动回复；包含具体原因和下一步，不调用模型，也不回显来信内容。 */
export function submissionGuideMessage({ site = {}, reason = "" } = {}) {
  const siteName = singleLine(site.name) || "Knot";
  const mailbox = singleLine(site.mailbox, 254) || "the site's submission mailbox";
  const contact = singleLine(site.contact, 254);
  const detail = guideReason(reason, { mailbox, contact });
  const label = GUIDE_REASON_LABELS[reason] || { zh: "投稿未通过自动检查", en: "submission check failed" };
  const code = singleLine(reason, 120) || "unknown";
  const lines = [
    "你好：",
    "",
    "这是一封固定自动回复：你的邮件没有被本站接收，未进入编辑评审，也不会被发布。",
    "",
    `原因 / Reason：${detail.zh} / ${detail.en}`,
    `原因代码 / Reason code：${code}`,
    "",
    `投稿邮箱：${mailbox}`,
    "投稿规格：",
    "1. 收件人写投稿邮箱，主题写文章标题，一封邮件只投一篇文章。",
    "2. 正文写完整稿件（不少于 80 个字符），或附上完整稿件文件并写简短说明；可附 JPG/PNG/WebP/GIF/AVIF/BMP 图片或 PDF/DOCX/XLSX/PPTX/MD 文档。",
    "3. 不要发送自动通知、Re:/Fwd: 讨论串回复、空邮件或对拒收通知的回复。",
    "",
    "修正后请新发一封邮件重新投稿；直接回复本通知不会被作为投稿接收。本信由系统自动发送，请勿回复。",
    "",
    "---",
    "",
    "Hello,",
    "",
    "This is a fixed automatic reply. Your message was not accepted by the site, was not sent for editorial review, and will not be published.",
    "",
    `Reason: ${detail.en}`,
    `Reason code: ${code}`,
    "",
    `Submission mailbox: ${mailbox}`,
    "How to submit:",
    "1. Send to the submission mailbox with the article title as the subject. One article per email.",
    "2. Put the complete article in the message body (at least 80 characters), or attach the complete manuscript with a short cover note. Common image formats and PDF/DOCX/XLSX/PPTX/MD documents are accepted.",
    "3. Automated notifications, Re:/Fwd: thread replies, empty mail and replies to this notice are not accepted.",
    "",
    "After fixing the issue, send a new email. A reply to this notice is not accepted as a submission. This is an automated message; please do not reply.",
    "",
    siteName,
  ];
  return {
    subject: `投稿未接收（${label.zh}）/ Submission not accepted (${label.en})｜${siteName}`,
    text: lines.join("\n"),
  };
}

async function remember(pool, intelId, submission, reply) {
  await pool.query(
    `UPDATE intel SET detail = COALESCE(detail, '{}'::jsonb) || $2::jsonb WHERE id = $1`,
    [intelId, JSON.stringify({ emailSubmission: submission, submissionReply: reply })]
  );
}

/**
 * 给未通过入口检查的来信回一封固定反馈。只回模板，不建 intel、不调用 Editor。
 * 发信失败只返回失败状态，不能让一封垃圾邮件卡住整个投稿轮询。
 */
export async function sendSubmissionGuide({
  message,
  messageKey = "",
  env = process.env,
  site = null,
  agentMail = null,
  mail = null,
  reason = "",
} = {}) {
  const first = Array.isArray(message?.from) ? message.from[0] : message?.from;
  const to = normalizeEmail(emailSenderOf({ from: first }).address);
  if (!to) return null;
  const settings = agentMailSettings(env);
  const api = agentMail || (settings && truthy(env.KNOT_EDITOR_EMAIL_ENABLED) ? createAgentMailApiClient(settings) : null);
  let smtp = mail;
  if (!api) {
    if (!smtp) {
      if (!submissionReplyEnabled(env)) return null;
      smtp = createMailClient(env);
    }
    if (smtp.smtpReady === false) return null;
  }
  const identity = site || siteIdentity(env);
  const guide = submissionGuideMessage({ site: identity, reason });
  const originalMessageId = messageIdOf(message?.messageId || messageKey);
  const thread = originalMessageId ? { inReplyTo: originalMessageId, references: [originalMessageId] } : {};
  const seed = originalMessageId || `${to}\u0000${guide.subject}`;
  const idempotencyKey = `knot-submission-guide-${createHash("sha256").update(seed).digest("hex").slice(0, 32)}`;
  if (api) {
    try {
      const sent = await api.sendMessage({
        to,
        subject: guide.subject,
        text: guide.text,
        inReplyTo: originalMessageId,
        idempotencyKey,
      });
      const apiStatus = String(sent?.status || "sent");
      return {
        status: apiStatus === "unknown" ? "unknown" : "sent",
        provider: "agentmail",
        receiptId: String(sent?.message_id || ""),
      };
    } catch (error) {
      return {
        status: "failed",
        provider: "agentmail",
        error: singleLine(error?.code || error?.status || error?.message || "mail_failed", 200),
      };
    }
  }
  try {
    await smtp.send({
      to,
      ...guide,
      ...thread,
      headers: {
        "Auto-Submitted": "auto-replied",
        "X-Auto-Response-Suppress": "All",
      },
    });
    return { status: "sent", provider: "smtp" };
  } catch (error) {
    return { status: "failed", provider: "smtp", error: singleLine(describeMailError(error), 200) };
  }
}

/**
 * 发送一封投稿结果回信。失败不抛错：判定已经落库，邮件只是通知，不能反过来改终审。
 * 采用的投稿、真正的投稿未采用、非投稿都会收到回信，用 Editor Agent 的 notify 区分后两类。
 * 真正发送成功或失败的状态记在 intel.detail.submissionReply，供事后核对。
 */
export async function deliverSubmissionReply(pool, {
  intelId,
  submission,
  decision = "accepted",
  reason = "",
  formattedBody = "",
  language = "",
  notify = false,
  mail = null,
  agentMail = null,
  env = process.env,
  site = null,
} = {}) {
  if (!intelId || !submission) return null;
  // notify 只区分两种拒绝：真正的投稿未采用（true）与非投稿（false）。
  // 两种都会回信，只是解释和引导不同。
  const kind = decision === "accepted" ? "accepted" : notify ? "rejected" : "not_submission";
  const sender = emailSenderOf(submission);
  const to = normalizeEmail(sender.address);
  if (!to) return null;
  const settings = agentMailSettings(env);
  const api = agentMail || (settings && truthy(env.KNOT_EDITOR_EMAIL_ENABLED) ? createAgentMailApiClient(settings) : null);
  let smtp = mail;
  if (!api) {
    if (!smtp) {
      if (!submissionReplyEnabled(env)) return null;
      smtp = createMailClient(env);
    }
    if (smtp.smtpReady === false) return null;
  }
  try {
    const { rows } = await pool.query(
      `SELECT detail->'submissionReply'->>'status' AS status FROM intel WHERE id = $1`,
      [intelId]
    );
    if (rows[0]?.status === "sent" || rows[0]?.status === "unknown") return null;
  } catch (error) {
    console.error(`[mail] 读取投稿回信状态失败（${singleLine(error?.code || error?.message || "error", 120)}）`);
  }
  const identity = site || siteIdentity(env);
  const title = submissionReplyTitle({ subject: submission.subject, formattedBody });
  const url = kind === "accepted" ? recordUrl(identity.origin, intelId) : "";
  const message = submissionReplyMessage({
    kind,
    site: identity,
    senderName: sender.name,
    subject: submission.subject,
    title,
    reason,
    url,
    language,
  });
  const messageKey = messageIdOf(submission.messageKey);
  const thread = messageKey ? { inReplyTo: messageKey, references: [messageKey] } : {};
  if (api) {
    // AgentMail 的回复授权只看原始入站 Message-ID 和 7 天窗口；带上 in_reply_to
    // 和固定幂等键，重试不会变成第二封回信。
    const idempotencyKey = `knot-submission-reply-${intelId}-${kind}`;
    try {
      const sent = await api.sendMessage({
        to,
        subject: message.subject,
        text: message.text,
        inReplyTo: messageKey,
        idempotencyKey,
      });
      const apiStatus = String(sent?.status || "sent");
      const status = apiStatus === "unknown" ? "unknown" : "sent";
      const receiptId = String(sent?.message_id || "");
      await remember(pool, intelId, submission, {
        kind,
        status,
        at: new Date().toISOString(),
        provider: "agentmail",
        receiptId,
        deliveryStatus: apiStatus === "unknown" ? "unknown" : "accepted",
      }).catch((error) =>
        console.error(`[mail] 投稿回信已寄出，但状态没有记下（${singleLine(error?.code || error?.message || "error", 120)}）`)
      );
      return { status, receiptId };
    } catch (error) {
      const failure = agentMailFailure(error);
      console.error(`[mail] 投稿结果回信没有寄出（${failure}）`);
      await remember(pool, intelId, submission, {
        kind,
        status: "failed",
        provider: "agentmail",
        error: failure,
        at: new Date().toISOString(),
      }).catch(() => {});
      return { status: "failed", error: failure };
    }
  }
  try {
    await smtp.send({
      to,
      ...message,
      ...thread,
      headers: {
        "Auto-Submitted": "auto-generated",
        "X-Auto-Response-Suppress": "All",
      },
    });
  } catch (error) {
    const failure = describeMailError(error);
    console.error(`[mail] 投稿结果回信没有寄出（${singleLine(failure, 200)}）`);
    await remember(pool, intelId, submission, { kind, status: "failed", provider: "smtp", error: singleLine(failure, 200), at: new Date().toISOString() }).catch(() => {});
    return { status: "failed" };
  }
  await remember(pool, intelId, submission, { kind, status: "sent", provider: "smtp", at: new Date().toISOString() }).catch((error) =>
    console.error(`[mail] 投稿回信已寄出，但状态没有记下（${singleLine(error?.code || error?.message || "error", 120)}）`)
  );
  return { status: "sent" };
}

const REPLY_DELIVERY_TERMINAL = ["delivered", "bounced", "complained", "failed"];

/**
 * 从 AgentMail 的收件人级回执更新最近回信的投递结果。
 * 只查最近 8 天、已有 receiptId 且还没到终态的回信；API 失败只记日志，不改回信判定。
 */
export async function syncSubmissionReplyDelivery(pool, {
  client = null,
  env = process.env,
  limit = 20,
  now = () => new Date(),
} = {}) {
  if (!client) {
    const settings = agentMailSettings(env);
    if (!settings) return { checked: 0, updated: 0 };
    client = createAgentMailApiClient(settings);
  }
  const capped = Math.max(1, Math.min(100, Number(limit) || 20));
  const { rows } = await pool.query(
    `SELECT id,
            detail->'submissionReply'->>'receiptId' AS receipt_id,
            COALESCE(detail->'submissionReply'->>'deliveryStatus', '') AS delivery_status
       FROM intel
      WHERE detail->'submissionReply'->>'receiptId' IS NOT NULL
        AND NOT (COALESCE(detail->'submissionReply'->>'deliveryStatus', '') = ANY($2::text[]))
        AND created_at > now() - interval '8 days'
      ORDER BY created_at DESC
      LIMIT $1`,
    [capped, REPLY_DELIVERY_TERMINAL]
  );
  let updated = 0;
  for (const row of rows) {
    let receipt;
    try {
      receipt = await client.getReceipt(row.receipt_id);
    } catch (error) {
      console.error(`[mail] 读取投稿回信回执失败（${agentMailFailure(error)}）`);
      continue;
    }
    const recipients = Array.isArray(receipt?.recipients) ? receipt.recipients : [];
    const recipient = recipients.find((item) => item?.kind === "to") || recipients[0];
    const status = String(recipient?.status || "").trim();
    if (!status || status === row.delivery_status) continue;
    try {
      await pool.query(
        `UPDATE intel
            SET detail = jsonb_set(
                  jsonb_set(COALESCE(detail, '{}'::jsonb), '{submissionReply,deliveryStatus}', to_jsonb($2::text), true),
                  '{submissionReply,deliveryUpdatedAt}', to_jsonb($3::text), true)
          WHERE id = $1`,
        [row.id, status, now().toISOString()]
      );
      updated += 1;
    } catch (error) {
      console.error(`[mail] 记录投稿回信投递状态失败（${singleLine(error?.code || error?.message || "error", 120)}）`);
    }
  }
  return { checked: rows.length, updated };
}
