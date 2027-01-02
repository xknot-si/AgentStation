import assert from "node:assert/strict";
import test from "node:test";
import {
  deliverSubmissionReply,
  sendSubmissionGuide,
  syncSubmissionReplyDelivery,
  submissionGuideMessage,
  submissionMailboxAddress,
  submissionReplyEnabled,
  submissionReplyMessage,
  submissionReplyTitle,
} from "./submissionReplies.js";

const SUBMISSION = {
  from: { name: "Example Author", address: "author@example.com" },
  subject: "投稿｜《老黄 AI》",
  messageKey: "<m1@example.com>",
};

test("an accepted submission reply says it is published and gives the article link", () => {
  const message = submissionReplyMessage({
    kind: "accepted",
    site: { name: "example", locale: "zh-CN" },
    senderName: "Example Author",
    subject: SUBMISSION.subject,
    title: "老黄 AI",
    url: "https://example.com/discover?post=abc",
  });
  assert.match(message.subject, /已采用并发布/);
  assert.match(message.text, /你投给 example 的稿件已通过编辑评审/);
  assert.match(message.text, /文章：老黄 AI/);
  assert.match(message.text, /https:\/\/example\.com\/discover\?post=abc/);
});

test("a rejected submission reply returns the Editor Agent's reason", () => {
  const message = submissionReplyMessage({
    kind: "rejected",
    site: { name: "example", locale: "zh-CN" },
    subject: SUBMISSION.subject,
    reason: "内容不完整，未达到发表标准。",
  });
  assert.match(message.subject, /未采用/);
  assert.match(message.text, /未被采用/);
  assert.match(message.text, /原因：内容不完整，未达到发表标准。/);
});

test("the reply follows the site's English locale", () => {
  const message = submissionReplyMessage({
    kind: "accepted",
    site: { name: "demo", locale: "en" },
    senderName: "Example Author",
    subject: "My essay",
    title: "My essay",
    url: "https://demo.example/discover?post=abc",
  });
  assert.match(message.subject, /Re: My essay \(accepted and published\)/);
  assert.match(message.text, /has been accepted and published/);
});

test("a Chinese submission gets a Chinese reply even on an English site", () => {
  const message = submissionReplyMessage({
    kind: "rejected",
    site: { name: "example", locale: "en" },
    subject: "投稿｜标题",
    reason: "内容不完整，未达到发表标准。",
    language: "zh",
  });
  assert.match(message.subject, /未采用/);
  assert.match(message.text, /未被采用/);
});

test("a non-submission reply explains why and how to submit", () => {
  const message = submissionReplyMessage({
    kind: "not_submission",
    site: { name: "example", locale: "zh-CN", mailbox: "hello@example.com" },
    subject: "欢迎加入 XKnot 联邦",
    reason: "这是一条自动发送的诈骗广告，不是投稿。",
  });
  assert.match(message.subject, /未作为投稿发布/);
  assert.match(message.text, /没有被作为投稿发布/);
  assert.match(message.text, /编辑判断：这是一条自动发送的诈骗广告，不是投稿。/);
  assert.match(message.text, /新邮件发到 hello@example\.com/);
  assert.match(message.text, /明确色情、露骨暴力、可信威胁/);
  assert.doesNotMatch(message.text, /私人信件、邀请函、通知、广告/);
});

test("the reply title comes from the Editor Agent's formatted heading", () => {
  assert.equal(
    submissionReplyTitle({ subject: "投稿｜《老黄 AI》", formattedBody: "# 老黄 AI\n\n正文" }),
    "老黄 AI"
  );
  assert.equal(submissionReplyTitle({ subject: "投稿｜《老黄 AI》" }), "《老黄 AI》");
});

test("delivery sends once, records the result and replies to non-submissions too", async () => {
  const statuses = new Map();
  const updates = [];
  const sent = [];
  const pool = {
    async query(sql, params) {
      if (sql.includes("detail->'submissionReply'")) {
        return { rows: [{ status: statuses.get(params[0]) || null }] };
      }
      if (sql.startsWith("UPDATE intel SET detail")) {
        const detail = JSON.parse(params[1]);
        statuses.set(params[0], detail.submissionReply.status);
        updates.push(detail);
        return { rows: [] };
      }
      throw new Error(`unexpected query: ${sql.slice(0, 80)}`);
    },
  };
  const mail = {
    smtpReady: true,
    async send(message) {
      sent.push(message);
    },
  };
  const site = {
    name: "example",
    locale: "zh-CN",
    origin: "https://example.com",
    mailbox: "hello@example.com",
  };

  await deliverSubmissionReply(pool, {
    intelId: "intel-1",
    submission: SUBMISSION,
    decision: "accepted",
    formattedBody: "# 老黄 AI\n\n正文",
    mail,
    site,
  });
  await deliverSubmissionReply(pool, {
    intelId: "intel-1",
    submission: SUBMISSION,
    decision: "accepted",
    formattedBody: "# 老黄 AI\n\n正文",
    mail,
    site,
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "author@example.com");
  assert.equal(sent[0].inReplyTo, "<m1@example.com>");
  assert.equal(sent[0].headers["Auto-Submitted"], "auto-generated");
  assert.equal(updates.length, 1);
  assert.equal(updates[0].submissionReply.kind, "accepted");
  assert.equal(updates[0].submissionReply.status, "sent");
  assert.deepEqual(updates[0].emailSubmission, SUBMISSION);

  await deliverSubmissionReply(pool, {
    intelId: "intel-2",
    submission: SUBMISSION,
    decision: "rejected",
    reason: "这是一条自动发送的诈骗广告，不是投稿。",
    notify: false,
    mail,
    site,
  });
  assert.equal(sent.length, 2);
  assert.equal(sent[1].to, "author@example.com");
  assert.match(sent[1].subject, /未作为投稿发布/);
  assert.match(sent[1].text, /编辑判断：这是一条自动发送的诈骗广告，不是投稿。/);
  assert.match(sent[1].text, /新邮件发到 hello@example\.com/);
  assert.equal(updates[1].submissionReply.kind, "not_submission");
});

test("AgentMail delivery records the receipt, idempotency key and in-reply-to", async () => {
  const statuses = new Map();
  const updates = [];
  const sent = [];
  const pool = {
    async query(sql, params) {
      if (sql.includes("detail->'submissionReply'")) {
        return { rows: [{ status: statuses.get(params[0]) || null }] };
      }
      if (sql.startsWith("UPDATE intel SET detail")) {
        const detail = JSON.parse(params[1]);
        statuses.set(params[0], detail.submissionReply.status);
        updates.push(detail);
        return { rows: [] };
      }
      throw new Error(`unexpected query: ${sql.slice(0, 80)}`);
    },
  };
  const agentMail = {
    async sendMessage(message) {
      sent.push(message);
      return { message_id: "msg_reply_1", status: "sent" };
    },
  };
  const site = { name: "example", locale: "zh-CN", origin: "https://example.com", mailbox: "hello@example.com" };
  await deliverSubmissionReply(pool, {
    intelId: "intel-api",
    submission: SUBMISSION,
    decision: "accepted",
    formattedBody: "# 老黄 AI\n\n正文",
    agentMail,
    site,
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "author@example.com");
  assert.equal(sent[0].inReplyTo, "<m1@example.com>");
  assert.equal(sent[0].idempotencyKey, "knot-submission-reply-intel-api-accepted");
  const reply = updates[0].submissionReply;
  assert.equal(reply.provider, "agentmail");
  assert.equal(reply.status, "sent");
  assert.equal(reply.receiptId, "msg_reply_1");
  assert.equal(reply.deliveryStatus, "accepted");
  assert.equal(reply.kind, "accepted");
});

test("an AgentMail rejection is recorded without a fake success", async () => {
  const updates = [];
  const pool = {
    async query(sql, params) {
      if (sql.includes("detail->'submissionReply'")) return { rows: [{ status: null }] };
      if (sql.startsWith("UPDATE intel SET detail")) {
        updates.push(JSON.parse(params[1]));
        return { rows: [] };
      }
      throw new Error(`unexpected query: ${sql.slice(0, 80)}`);
    },
  };
  const agentMail = {
    async sendMessage() {
      const error = new Error("AgentMail 接口错误（recipient_not_allowed）");
      error.code = "recipient_not_allowed";
      throw error;
    },
  };
  const result = await deliverSubmissionReply(pool, {
    intelId: "intel-fail",
    submission: SUBMISSION,
    decision: "accepted",
    agentMail,
  });
  assert.equal(result.status, "failed");
  assert.equal(updates[0].submissionReply.status, "failed");
  assert.equal(updates[0].submissionReply.error, "recipient_not_allowed");
});

test("delivery status is refreshed from the AgentMail receipt detail", async () => {
  const updates = [];
  const pool = {
    async query(sql, params) {
      if (sql.includes("detail->'submissionReply'->>'receiptId'")) {
        return { rows: [{ id: "intel-d", receipt_id: "msg_reply_1", delivery_status: "accepted" }] };
      }
      if (sql.startsWith("UPDATE intel")) {
        updates.push(params);
        return { rows: [] };
      }
      throw new Error(`unexpected query: ${sql.slice(0, 80)}`);
    },
  };
  const client = {
    async getReceipt(id) {
      assert.equal(id, "msg_reply_1");
      return { recipients: [{ kind: "to", status: "delivered" }] };
    },
  };
  const result = await syncSubmissionReplyDelivery(pool, {
    client,
    now: () => new Date("2026-12-30T10:00:00.000Z"),
  });
  assert.deepEqual(result, { checked: 1, updated: 1 });
  assert.deepEqual(updates[0], ["intel-d", "delivered", "2026-12-30T10:00:00.000Z"]);
});

test("mail replies need the mailbox feature and a working SMTP sender or AgentMail token", () => {
  const previous = { ...process.env };
  try {
    delete process.env.KNOT_EDITOR_EMAIL_ENABLED;
    delete process.env.SMTP_HOST;
    delete process.env.MAIL_FROM;
    delete process.env.KNOT_EDITOR_EMAIL_AGENTMAIL_TOKEN;
    assert.equal(submissionReplyEnabled(), false);
    process.env.KNOT_EDITOR_EMAIL_ENABLED = "1";
    assert.equal(submissionReplyEnabled(), false);
    process.env.KNOT_EDITOR_EMAIL_AGENTMAIL_TOKEN = "amk_test";
    assert.equal(submissionReplyEnabled(), true);
    delete process.env.KNOT_EDITOR_EMAIL_AGENTMAIL_TOKEN;
    process.env.SMTP_HOST = "smtp.example.com";
    process.env.MAIL_FROM = "site@example.com";
    assert.equal(submissionReplyEnabled(), true);
  } finally {
    for (const key of ["KNOT_EDITOR_EMAIL_ENABLED", "SMTP_HOST", "MAIL_FROM", "KNOT_EDITOR_EMAIL_AGENTMAIL_TOKEN"]) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test("the submission mailbox prefers the configured mailbox and falls back to the domain prefix", () => {
  assert.equal(submissionMailboxAddress({ PUBLIC_WEB_ORIGIN: "https://cpswang.xknot.si" }), "cpswang@xknot.si");
  assert.equal(
    submissionMailboxAddress({
      PUBLIC_WEB_ORIGIN: "https://taiwan.xknot.si",
      MAIL_FROM: "taiwan-station@xknot.si",
      IMAP_USER: "taiwan-station@xknot.si",
    }),
    "taiwan-station@xknot.si"
  );
  assert.equal(
    submissionMailboxAddress({ PUBLIC_WEB_ORIGIN: "http://127.0.0.1:8081", MAIL_FROM: "site@example.com" }),
    "site@example.com"
  );
  assert.equal(submissionMailboxAddress({ PUBLIC_WEB_ORIGIN: "not a url", IMAP_USER: "inbox@example.org" }), "inbox@example.org");
});

test("the fixed feedback names the exact format error, code, and next step", () => {
  const guide = submissionGuideMessage({
    site: { name: "example", mailbox: "cpswang@xknot.si" },
    reason: "body_too_short",
  });
  assert.equal(guide.subject, "投稿未接收（正文太短）/ Submission not accepted (body too short)｜example");
  assert.match(guide.text, /原因代码 \/ Reason code：body_too_short/);
  assert.match(guide.text, /正文少于 80 个字符/);
  assert.match(guide.text, /修正后请新发一封邮件/);
  assert.match(guide.text, /直接回复本通知不会被作为投稿接收/);
  assert.match(guide.text, /投稿邮箱：cpswang@xknot\.si/);
  assert.match(guide.text, /主题写文章标题/);
  assert.match(guide.text, /article title as the subject/);
  assert.match(guide.text, /不少于 80 个字符/);
  assert.match(guide.text, /Re:\/Fwd:/);
  assert.match(guide.text, /请勿回复/);
  assert.match(guide.text, /fixed automatic reply/);
});

test("blocked senders and rate-limited senders get a concrete remedy", () => {
  const blocked = submissionGuideMessage({
    site: { name: "example", mailbox: "cpswang@xknot.si", contact: "owner@example.com" },
    reason: "blocked_sender",
  });
  assert.match(blocked.subject, /发件地址被拒收/);
  assert.match(blocked.text, /拒收名单/);
  assert.match(blocked.text, /owner@example\.com/);
  const limited = submissionGuideMessage({ site: { name: "example", mailbox: "cpswang@xknot.si" }, reason: "sender_hourly_limit" });
  assert.match(limited.subject, /发送频率超限/);
  assert.match(limited.text, /至少等待一小时/);
  assert.match(limited.text, /Reason code: sender_hourly_limit/);
});

test("the submission guide is sent as a threaded auto-reply without calling any agent", async () => {
  const sent = [];
  const mail = {
    smtpReady: true,
    async send(message) {
      sent.push(message);
    },
  };
  const result = await sendSubmissionGuide({
    message: { messageId: "<m1@example.com>", from: [{ name: "Writer", address: "writer@example.com" }] },
    messageKey: "<m1@example.com>",
    env: {},
    site: { name: "example", mailbox: "cpswang@xknot.si" },
    mail,
  });
  assert.equal(result.status, "sent");
  assert.equal(result.provider, "smtp");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "writer@example.com");
  assert.equal(sent[0].inReplyTo, "<m1@example.com>");
  assert.deepEqual(sent[0].references, ["<m1@example.com>"]);
  assert.equal(sent[0].headers["Auto-Submitted"], "auto-replied");
  assert.equal(sent[0].headers["X-Auto-Response-Suppress"], "All");
  assert.match(sent[0].subject, /投稿未接收/);
  assert.match(sent[0].text, /没有被本站接收/);
  assert.match(sent[0].text, /Reason code：unknown/);
});

test("the submission guide uses an idempotent AgentMail reply when AgentMail is configured", async () => {
  const sent = [];
  const agentMail = {
    async sendMessage(message) {
      sent.push(message);
      return { message_id: "msg_guide_1", status: "sent" };
    },
  };
  const result = await sendSubmissionGuide({
    message: { messageId: "<m2@example.com>", from: [{ name: "Writer", address: "writer@example.com" }] },
    messageKey: "<m2@example.com>",
    env: {},
    site: { name: "example", mailbox: "cpswang@xknot.si" },
    agentMail,
  });
  assert.equal(result.status, "sent");
  assert.equal(result.provider, "agentmail");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "writer@example.com");
  assert.equal(sent[0].inReplyTo, "<m2@example.com>");
  assert.match(sent[0].idempotencyKey, /^knot-submission-guide-[0-9a-f]{32}$/);
  assert.match(sent[0].text, /Submission mailbox: cpswang@xknot\.si/);
});
