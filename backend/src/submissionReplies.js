// 邮件投稿的编辑结果回信。Editor Agent 不直接发信，它只把判定交回 Backend；
// 这里由 Backend 在结果落库后给发件人回一封邮件：通过时给文章链接，真正的投稿
// 未通过时给 Editor Agent 写下的原因，非投稿则解释原因并给出如何投稿的引导。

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
    mailbox: String(env.MAIL_FROM || env.SMTP_FROM || "").trim(),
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
        `This message will not appear in the site's public feed. If you intended to submit an article, send the complete text or manuscript (images may be attached) ${where} with a clear title. Accepted submissions are published on ${siteName} and you will receive a confirmation. Private letters, invitations, notifications, advertising, automated messages and thread replies are not published.`,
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
        `这封邮件不会进入站点的公开信息流。如果你是想投稿，请把完整的文章正文或稿件（可附图片）${where}，并写清文章标题；通过编辑评审的稿件会发表在站点，也会收到确认回信。私人信件、邀请函、通知、广告、自动邮件和讨论串回复不会发布。`,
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

async function remember(pool, intelId, submission, reply) {
  await pool.query(
    `UPDATE intel SET detail = COALESCE(detail, '{}'::jsonb) || $2::jsonb WHERE id = $1`,
    [intelId, JSON.stringify({ emailSubmission: submission, submissionReply: reply })]
  );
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
