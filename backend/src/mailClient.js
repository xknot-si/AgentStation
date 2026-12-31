// 统一的邮件收发客户端，供整个 Backend 使用。
//
// 发信走标准 SMTP submission（nodemailer），收信走标准 IMAP（imapflow + mailparser）。
// 配置全部来自环境变量，不认站点、邮箱服务商或具体功能：
//   SMTP_HOST SMTP_PORT SMTP_SECURE SMTP_USER SMTP_PASS SMTP_FROM MAIL_FROM
//   IMAP_HOST IMAP_PORT IMAP_SECURE IMAP_USER IMAP_PASS
// SMTP 配好 = 主机 + 发信地址；IMAP 配好 = 主机。IMAP 的用户名和密码留空时沿用
// SMTP 的，因为大多数服务商给同一个邮箱发信和收信用的是同一组凭据。
//
// 登录密钥、建议与投诉、邮件订阅等业务只调用这里的 send/listMessages/readMessage，
// 不各自创建 nodemailer 传输或解析配置。XKnot 联邦代发不是标准 SMTP，留在这里作为
// 独立的可选通道，供登录密钥在联邦可用时优先使用。

import nodemailer from "nodemailer";
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";

const DEFAULT_SMTP_PORT = 587;
const DEFAULT_IMAP_PORT = 993;

function trimmed(value) {
  return String(value ?? "").trim();
}

function boolValue(value, fallback = false) {
  if (value === undefined || value === null || String(value).trim() === "") return fallback;
  const text = String(value).trim().toLowerCase();
  return text === "1" || text === "true" || text === "yes";
}

function smtpFrom(env) {
  return trimmed(env.MAIL_FROM || env.SMTP_FROM);
}

/** SMTP 的生效配置；没有主机或没有发信地址时视为没配置。 */
export function smtpSettings(env = process.env) {
  const host = trimmed(env.SMTP_HOST);
  const from = smtpFrom(env);
  if (!host || !from) return null;
  return {
    host,
    port: Number(env.SMTP_PORT || DEFAULT_SMTP_PORT),
    secure: boolValue(env.SMTP_SECURE),
    user: trimmed(env.SMTP_USER),
    pass: String(env.SMTP_PASS ?? ""),
    from,
  };
}

/** IMAP 的生效配置；没有主机时视为没配置。 */
export function imapSettings(env = process.env) {
  const host = trimmed(env.IMAP_HOST);
  if (!host) return null;
  const user = trimmed(env.IMAP_USER) || trimmed(env.SMTP_USER);
  const ownPass = env.IMAP_PASS == null ? "" : String(env.IMAP_PASS);
  const pass = ownPass !== "" ? ownPass : String(env.SMTP_PASS ?? "");
  return {
    host,
    port: Number(env.IMAP_PORT || DEFAULT_IMAP_PORT),
    // IMAP 默认走 993 的隐式 TLS；显式写 0 才能退到 STARTTLS/明文。
    secure: boolValue(env.IMAP_SECURE, true),
    user,
    pass,
  };
}

/** 本机是否配置了可以发信的 SMTP。 */
export function localMailReady(env = process.env) {
  return Boolean(smtpSettings(env));
}

/** 是否配置了可以收信的 IMAP。 */
export function imapReady(env = process.env) {
  return Boolean(imapSettings(env));
}

/**
 * 标准 SMTP 发信。返回的对象和以前登录模块里的 smtpSender 是同一口径：
 * 调用方给 to / subject / text / html / replyTo / headers，这里补上默认 from。
 * 额外的标准字段（cc、bcc、attachments、messageId）也可原样传进来。
 */
export function smtpSender(env = process.env) {
  const config = smtpSettings(env);
  if (!config) return null;
  const transport = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    auth: config.user ? { user: config.user, pass: config.pass } : undefined,
  });
  return {
    send: (message) =>
      transport.sendMail({
        from: message.from || config.from,
        to: message.to,
        cc: message.cc,
        bcc: message.bcc,
        subject: message.subject,
        text: message.text,
        html: message.html,
        replyTo: message.replyTo || undefined,
        headers: message.headers || undefined,
        attachments: message.attachments || undefined,
        messageId: message.messageId || undefined,
        inReplyTo: message.inReplyTo || undefined,
        references: message.references || undefined,
      }),
    verify: () => transport.verify(),
    close: () => transport.close(),
  };
}

// ---- XKnot 联邦委托发信（不是标准 SMTP，是联邦的可选通道） ----

// 发信地址是协议的常量，能从 XKNOT_HUB_ORIGIN 推出来；显式写了 XKNOT_HUB_RELAY_URL
// 时以它为准（换中枢时用）。这样接入件里只有中枢地址和凭据两项。
export function relayUrl(env = process.env) {
  const explicit = trimmed(env.XKNOT_HUB_RELAY_URL);
  if (explicit) return explicit;
  const origin = trimmed(env.XKNOT_HUB_ORIGIN).replace(/\/+$/, "");
  if (!origin) return "";
  return `${origin}/api/federation/mail`;
}

// 中枢在 502 的正文里给两样东西：`smtp`（收信端的数字码加增强状态码）
// 和 `transient`（值不值得等）。4xx 的时候还带 `Retry-After`。
async function relayFailureOf(response) {
  let body = {};
  try {
    body = await response.json();
  } catch {
    // 网关的错误页不是 JSON：只剩状态码可用。
  }
  const header = Number(response.headers?.get?.("retry-after"));
  return {
    hubError: typeof body?.error === "string" ? body.error : null,
    smtp: typeof body?.smtp === "string" ? body.smtp : null,
    transient: body?.transient === true,
    retryAfter: Number.isFinite(header) && header > 0 ? Math.round(header) : null,
  };
}

export function relaySender(env = process.env) {
  const url = relayUrl(env);
  const token = trimmed(env.XKNOT_HUB_RELAY_TOKEN);
  if (!url || !token) return null;
  return {
    // 中枢只收 to / subject / text（可选 replyTo）；html、附件、抄送一律丢弃。
    async send({ to, subject, text }) {
      let response;
      try {
        response = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify({ to, subject, text }),
          signal: AbortSignal.timeout(30_000),
        });
      } catch (cause) {
        const error = new Error("relay_unreachable");
        error.code = "relay_unreachable";
        error.cause = cause;
        throw error;
      }
      if (!response.ok) {
        const error = new Error(`relay_${response.status}`);
        error.code = "relay_failed";
        error.status = response.status;
        Object.assign(error, await relayFailureOf(response));
        throw error;
      }
      return response.json();
    },
  };
}

// 一条能写进日志的判定：通道、收信端的码、要不要等。不带收件地址、不带正文。
export function describeMailError(error) {
  const code = Number(error?.responseCode);
  const enhanced = /(?:^|\s)([245]\.\d{1,3}\.\d{1,3})(?:\s|$)/.exec(String(error?.response || ""))?.[1];
  const fromSmtp = Number.isInteger(code) && code >= 100 && code <= 599 ? (enhanced ? `${code} ${enhanced}` : String(code)) : "";
  const smtp = String(error?.smtp || "").trim() || fromSmtp;
  return [
    error?.code || error?.message || "mail_failed",
    smtp,
    error?.retryAfter ? `retry-after ${error.retryAfter}s` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * 这台机器实际能用哪种发信方式：
 *   relay —— 有中枢地址和凭据，登录密钥优先走中枢；
 *   smtp  —— 有 SMTP 主机和发信地址；
 *   none  —— 一样都没有，登录密钥寄不出去。
 */
export function mailChannel(env = process.env) {
  if (relayUrl(env) && trimmed(env.XKNOT_HUB_RELAY_TOKEN)) return "relay";
  if (localMailReady(env)) return "smtp";
  return "none";
}

export function mailUnavailable() {
  const error = new Error("mail_unavailable");
  error.code = "mail_unavailable";
  return error;
}

function imapUnavailable() {
  const error = new Error("imap_unavailable");
  error.code = "imap_unavailable";
  return error;
}

// ---- 收信：标准 IMAP ----

function isoDate(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function addressList(list) {
  return (Array.isArray(list) ? list : []).map((entry) => ({
    name: String(entry?.name || ""),
    address: String(entry?.address || ""),
  }));
}

function flagList(flags) {
  if (flags instanceof Set) return [...flags];
  return Array.isArray(flags) ? flags : [];
}

/** 把 IMAP 的 ENVELOPE 一类元数据收成调用方可以直接序列化的摘要。 */
export function mailSummary(message) {
  const envelope = message?.envelope || {};
  const flags = flagList(message?.flags);
  return {
    uid: message?.uid ?? null,
    seq: message?.seq ?? null,
    subject: String(envelope.subject || ""),
    from: addressList(envelope.from),
    to: addressList(envelope.to),
    cc: addressList(envelope.cc),
    messageId: envelope.messageId || null,
    inReplyTo: envelope.inReplyTo || null,
    date: isoDate(envelope.date || message?.internalDate),
    size: Number(message?.size) || 0,
    flags,
    seen: flags.includes("\\Seen"),
  };
}

function parsedBody(parsed, attachmentContent) {
  const attachments = (parsed.attachments || []).map((attachment) => ({
    filename: attachment.filename || null,
    contentType: attachment.contentType || null,
    size: Number(attachment.size) || attachment.content?.length || 0,
    contentDisposition: attachment.contentDisposition || null,
    contentId: attachment.cid || null,
    ...(attachmentContent
      ? { contentBase64: attachment.content ? Buffer.from(attachment.content).toString("base64") : "" }
      : {}),
  }));
  return {
    replyTo: addressList(parsed.replyTo?.value),
    text: typeof parsed.text === "string" ? parsed.text : "",
    html: typeof parsed.html === "string" ? parsed.html : "",
    attachments,
    headerLines: (parsed.headerLines || []).map((line) => line.line),
  };
}

/**
 * 创建一个邮件客户端。它不发网络请求，只有调用 send / list* / readMessage 时才连接。
 * 一个客户端对象可以反复用：SMTP 传输延迟到第一次发信时创建。
 *
 * 选项 `imapFactory(settings) => IMAP client` 供测试注入；默认用 ImapFlow。
 */
export function createMailClient(env = process.env, options = {}) {
  const smtpIsReady = localMailReady(env);
  const imapConfig = imapSettings(env);
  const imapFactory =
    options.imapFactory ||
    ((settings) =>
      new ImapFlow({
        host: settings.host,
        port: settings.port,
        secure: settings.secure,
        auth: settings.user ? { user: settings.user, pass: settings.pass } : undefined,
        logger: false,
        disableAutoIdle: true,
        connectionTimeout: 20_000,
        greetingTimeout: 20_000,
        socketTimeout: 60_000,
      }));

  let smtp;
  let smtpLooked = false;
  function getSmtp() {
    if (!smtpLooked) {
      smtp = smtpSender(env);
      smtpLooked = true;
    }
    return smtp;
  }

  async function withImap(run) {
    if (!imapConfig) throw imapUnavailable();
    const client = imapFactory(imapConfig);
    await client.connect();
    try {
      return await run(client);
    } finally {
      try {
        await client.logout();
      } catch {
        // 连接已经断了就不要再覆盖调用方真正的错误。
      }
    }
  }

  function positiveUid(uid) {
    const value = Number(uid);
    if (!Number.isInteger(value) || value < 1) throw new TypeError("uid must be a positive integer");
    return value;
  }

  return {
    smtpReady: smtpIsReady,
    imapReady: Boolean(imapConfig),

    /** 发一封邮件；没有配置 SMTP 时抛 mail_unavailable。 */
    async send(message) {
      const mailer = getSmtp();
      if (!mailer) throw mailUnavailable();
      return mailer.send(message);
    },

    /** 验证已配置的 SMTP 和 IMAP 连接（不会发信；IMAP 只登录一次就退出）。 */
    async verify() {
      const result = { smtp: false, imap: false };
      if (smtpIsReady) {
        const mailer = getSmtp();
        if (mailer.verify) await mailer.verify();
        result.smtp = true;
      }
      if (imapConfig) {
        await withImap(async () => {});
        result.imap = true;
      }
      return result;
    },

    /** 列出邮箱；最常用的就是 INBOX。 */
    listMailboxes() {
      return withImap(async (client) => {
        const list = await client.list();
        return (list || []).map((box) => ({
          path: box.path,
          name: box.name,
          delimiter: box.delimiter,
          specialUse: box.specialUse || null,
          subscribed: box.subscribed !== false,
          flags: flagList(box.flags),
        }));
      });
    },

    /**
     * 按 UID 从大到小（新信在前）列出邮件摘要，不拉正文，也不改已读状态。
     * `unreadOnly` 只看未读；`limit` 是这一页的条数上限。
     */
    listMessages({ mailbox = "INBOX", limit = 20, unreadOnly = false } = {}) {
      const max = Math.max(1, Math.floor(Number(limit) || 20));
      return withImap(async (client) => {
        const lock = await client.getMailboxLock(mailbox, { readOnly: true });
        try {
          const found = await client.search(unreadOnly ? { seen: false } : { all: true }, { uid: true });
          if (!Array.isArray(found)) throw new Error("imap_search_failed");
          const uids = found.slice().sort((a, b) => a - b).slice(-max);
          if (!uids.length) return [];
          const fetched = await client.fetchAll(
            uids,
            { uid: true, envelope: true, flags: true, internalDate: true, size: true },
            { uid: true }
          );
          return fetched.slice().sort((a, b) => b.uid - a.uid).map(mailSummary);
        } finally {
          lock.release();
        }
      });
    },

    /**
     * 读一封完整邮件（正文、附件信息）。默认不改已读状态；`markSeen: true` 才会写 \Seen。
     * `attachmentContent: true` 时附件带 contentBase64，否则只列元数据。
     */
    readMessage(uid, { mailbox = "INBOX", markSeen = false, attachmentContent = false } = {}) {
      const wanted = positiveUid(uid);
      return withImap(async (client) => {
        const lock = await client.getMailboxLock(mailbox, { readOnly: !markSeen });
        try {
          const message = await client.fetchOne(
            String(wanted),
            { uid: true, envelope: true, flags: true, internalDate: true, size: true, source: true },
            { uid: true }
          );
          if (!message || !message.source) return null;
          const parsed = await simpleParser(message.source);
          if (markSeen) await client.messageFlagsAdd([wanted], ["\\Seen"], { uid: true });
          return { ...mailSummary(message), ...parsedBody(parsed, attachmentContent) };
        } finally {
          lock.release();
        }
      });
    },

    /** 单独标记邮件为已读/未读。 */
    markSeen(uid, { mailbox = "INBOX", seen = true } = {}) {
      const wanted = positiveUid(uid);
      return withImap(async (client) => {
        const lock = await client.getMailboxLock(mailbox, { readOnly: false });
        try {
          if (seen) return await client.messageFlagsAdd([wanted], ["\\Seen"], { uid: true });
          return await client.messageFlagsRemove([wanted], ["\\Seen"], { uid: true });
        } finally {
          lock.release();
        }
      });
    },
  };
}
