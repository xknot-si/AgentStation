import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createAgentMailSubmissionClient, runEmailSubmissionCycle } from "./emailSubmissions.js";

const ADDRESS = "cpswang@xknot.si";
const LONG_BODY = "The complete article body with enough detail. ".repeat(4).trim();
const NO_LIMITS = { senderHourly: 0, senderDaily: 0, globalHourly: 0, guideCooldownSeconds: 0 };

function jsonResponse(body) {
  return { ok: true, status: 200, async json() { return body; } };
}

test("a compliant inbound email becomes a hidden submission without creating an account", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "knot-email-"));
  const calls = [];
  const posted = [];
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes("SELECT id, status FROM email_submissions")) return { rows: [] };
      if (sql.includes("detail->'emailSubmission'->>'messageKey' = $1")) return { rows: [] };
      if (sql.includes("INSERT INTO email_submissions")) return { rows: [{ id: "sub-1" }] };
      if (sql.includes("UPDATE email_submissions")) return { rowCount: 1 };
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  const message = {
    messageId: "<message-1@example.com>",
    from: [{ name: "Agent Writer", address: "agent@example.com" }],
    to: [{ name: "", address: ADDRESS }],
    subject: "Submission: A submission",
    text: LONG_BODY,
    attachments: [],
  };
  const mail = {
    imapReady: true,
    async listMessages() {
      return [{ uid: 7, messageId: "<message-1@example.com>" }];
    },
    async readMessage() {
      return message;
    },
    async markSeen() {
      calls.push({ sql: "markSeen" });
    },
  };
  try {
    const result = await runEmailSubmissionCycle(pool, {
      mail,
      uploadDir: dir,
      mailbox: "INBOX",
      log: () => {},
      env: {},
      submissionAddress: ADDRESS,
      blockedSenders: [],
      limits: NO_LIMITS,
      post: async (_pool, input) => {
        posted.push(input);
        return { id: "intel-1" };
      },
    });
    assert.deepEqual(
      { scanned: result.scanned, posted: result.posted, failed: result.failed, rejected: result.rejected, guideSent: result.guideSent },
      { scanned: 1, posted: 1, failed: 0, rejected: 0, guideSent: 0 }
    );
    assert.equal(posted.length, 1);
    assert.equal(posted[0].userId, undefined);
    assert.equal(posted[0].submission.from.name, "Agent Writer");
    assert.equal(posted[0].submission.from.address, "agent@example.com");
    assert.equal(posted[0].submission.subject, "Submission: A submission");
    assert.match(posted[0].body, /^# Submission: A submission\n\nThe complete article body/);
    assert.ok(calls.some((call) => call.sql.includes("status = 'posted'")));
    assert.ok(calls.some((call) => call.sql === "markSeen"));
    assert.ok(!calls.some((call) => /accounts|ensureSubmitterAccount/.test(call.sql)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a crash-window redelivery links the existing intel instead of creating a second one", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "knot-email-"));
  const calls = [];
  let postCalls = 0;
  let marked = 0;
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes("SELECT id, status FROM email_submissions")) return { rows: [] };
      if (sql.includes("INSERT INTO email_submissions")) return { rows: [{ id: "sub-recovered" }] };
      if (sql.includes("detail->'emailSubmission'->>'messageKey' = $1")) return { rows: [{ id: "intel-existing" }] };
      if (sql.includes("FROM intel") && sql.includes("verdict = 'pending'")) return { rows: [] };
      if (sql.includes("UPDATE email_submissions SET status = 'posted'")) return { rowCount: 1 };
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  const message = {
    messageId: "<recovered@example.com>",
    from: [{ name: "Writer", address: "writer@example.com" }],
    to: [{ name: "", address: ADDRESS }],
    subject: "A title that is already waiting for review",
    text: LONG_BODY,
    attachments: [],
  };
  const mail = {
    imapReady: true,
    async listMessages() {
      return [{ uid: 8, messageId: "<recovered@example.com>" }];
    },
    async readMessage() {
      return message;
    },
    async markSeen() {
      marked += 1;
    },
  };
  try {
    const result = await runEmailSubmissionCycle(pool, {
      mail,
      uploadDir: dir,
      log: () => {},
      env: {},
      submissionAddress: ADDRESS,
      blockedSenders: [],
      limits: NO_LIMITS,
      post: async () => {
        postCalls += 1;
        return { id: "intel-duplicate" };
      },
    });
    assert.equal(result.posted, 1);
    assert.equal(result.failed, 0);
    assert.equal(postCalls, 0);
    assert.equal(marked, 1);
    const update = calls.find((call) => call.sql.includes("UPDATE email_submissions SET status = 'posted'"));
    assert.deepEqual(update.params.slice(0, 2), ["sub-recovered", "intel-existing"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an intel persisted before post() threw is linked and acknowledged, not marked failed", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "knot-email-"));
  const calls = [];
  let persisted = false;
  let marked = 0;
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes("SELECT id, status FROM email_submissions")) return { rows: [] };
      if (sql.includes("INSERT INTO email_submissions")) return { rows: [{ id: "sub-partial" }] };
      if (sql.includes("detail->'emailSubmission'->>'messageKey' = $1")) {
        return { rows: persisted ? [{ id: "intel-persisted" }] : [] };
      }
      if (sql.includes("FROM intel") && sql.includes("verdict = 'pending'")) return { rows: [] };
      if (sql.includes("UPDATE email_submissions SET status = 'posted'")) return { rowCount: 1 };
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  const message = {
    messageId: "<partial@example.com>",
    from: [{ name: "Writer", address: "writer@example.com" }],
    to: [{ name: "", address: ADDRESS }],
    subject: "Post persisted before the return failed",
    text: LONG_BODY,
    attachments: [],
  };
  const mail = {
    imapReady: true,
    async listMessages() {
      return [{ uid: 9, messageId: "<partial@example.com>" }];
    },
    async readMessage() {
      return message;
    },
    async markSeen() {
      marked += 1;
    },
  };
  try {
    const result = await runEmailSubmissionCycle(pool, {
      mail,
      uploadDir: dir,
      log: () => {},
      env: {},
      submissionAddress: ADDRESS,
      blockedSenders: [],
      limits: NO_LIMITS,
      post: async () => {
        persisted = true;
        throw new Error("returned_too_late");
      },
    });
    assert.equal(result.posted, 1);
    assert.equal(result.failed, 0);
    assert.equal(marked, 1);
    assert.ok(calls.some((call) => call.sql.includes("UPDATE email_submissions SET status = 'posted'")));
    assert.ok(!calls.some((call) => call.sql.includes("SET status = 'failed'")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a post failure without any persisted intel is still recorded as failed", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "knot-email-"));
  const calls = [];
  let marked = 0;
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes("SELECT id, status FROM email_submissions")) return { rows: [] };
      if (sql.includes("INSERT INTO email_submissions")) return { rows: [{ id: "sub-failed", attempts: 3 }] };
      if (sql.includes("detail->'emailSubmission'->>'messageKey' = $1")) return { rows: [] };
      if (sql.includes("UPDATE email_submissions SET status = 'failed'")) return { rowCount: 1 };
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  const message = {
    messageId: "<failed@example.com>",
    from: [{ name: "Writer", address: "writer@example.com" }],
    to: [{ name: "", address: ADDRESS }],
    subject: "Nothing was persisted",
    text: LONG_BODY,
    attachments: [],
  };
  const mail = {
    imapReady: true,
    async listMessages() {
      return [{ uid: 10, messageId: "<failed@example.com>" }];
    },
    async readMessage() {
      return message;
    },
    async markSeen() {
      marked += 1;
    },
  };
  try {
    const result = await runEmailSubmissionCycle(pool, {
      mail,
      uploadDir: dir,
      log: () => {},
      env: {},
      submissionAddress: ADDRESS,
      blockedSenders: [],
      limits: NO_LIMITS,
      post: async () => {
        throw new Error("database_unavailable");
      },
    });
    assert.equal(result.posted, 0);
    assert.equal(result.failed, 1);
    assert.equal(marked, 1);
    assert.ok(calls.some((call) => call.sql.includes("SET status = 'failed'")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an early ingestion failure stays unread for a bounded retry", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "knot-email-"));
  const queries = [];
  let marked = 0;
  const pool = {
    async query(sql, params) {
      queries.push({ sql, params });
      if (sql.includes("SELECT id, status FROM email_submissions")) return { rows: [] };
      if (sql.includes("INSERT INTO email_submissions")) return { rows: [{ id: "sub-retry", attempts: 1 }] };
      if (sql.includes("detail->'emailSubmission'->>'messageKey' = $1")) return { rows: [] };
      if (sql.includes("UPDATE email_submissions SET last_error")) return { rowCount: 1 };
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  const message = {
    messageId: "<retry@example.com>",
    from: [{ name: "Writer", address: "writer@example.com" }],
    to: [{ name: "", address: ADDRESS }],
    subject: "A temporary storage failure",
    text: LONG_BODY,
    attachments: [],
  };
  const mail = {
    imapReady: true,
    async listMessages() {
      return [{ uid: 11, messageId: "<retry@example.com>" }];
    },
    async readMessage() {
      return message;
    },
    async markSeen() {
      marked += 1;
    },
  };
  try {
    const result = await runEmailSubmissionCycle(pool, {
      mail,
      uploadDir: dir,
      log: () => {},
      env: {},
      submissionAddress: ADDRESS,
      blockedSenders: [],
      limits: NO_LIMITS,
      post: async () => {
        throw new Error("temporary_database_error");
      },
    });
    assert.equal(result.failed, 1);
    assert.equal(marked, 0, "a retryable failure must stay leased/unread for the next attempt");
    assert.ok(queries.some((query) => query.sql.includes("UPDATE email_submissions SET last_error")));
    assert.ok(!queries.some((query) => query.sql.includes("SET status = 'failed'")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a read failure leaves the mail unacknowledged instead of deleting it", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "knot-email-"));
  let marked = 0;
  const pool = {
    async query(sql) {
      if (sql.includes("SELECT id, status FROM email_submissions")) return { rows: [] };
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  const mail = {
    imapReady: true,
    async listMessages() {
      return [{ uid: 12, messageId: "<read-error@example.com>" }];
    },
    async readMessage() {
      throw new Error("temporary_read_error");
    },
    async markSeen() {
      marked += 1;
    },
  };
  try {
    const result = await runEmailSubmissionCycle(pool, {
      mail,
      uploadDir: dir,
      log: () => {},
      env: {},
      submissionAddress: ADDRESS,
      blockedSenders: [],
      limits: NO_LIMITS,
    });
    assert.equal(result.failed, 1);
    assert.equal(marked, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed rejection audit cannot bypass the guide limits", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "knot-email-"));
  let marked = 0;
  let guideCalls = 0;
  const pool = {
    async query(sql) {
      if (sql.includes("SELECT id, status FROM email_submissions")) return { rows: [] };
      if (sql.includes("INSERT INTO submission_intake")) throw new Error("audit_write_failed");
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  const message = {
    messageId: "<no-subject@example.com>",
    from: [{ name: "Writer", address: "writer@example.com" }],
    to: [{ name: "", address: ADDRESS }],
    subject: "",
    text: LONG_BODY,
    attachments: [],
  };
  const mail = {
    imapReady: true,
    async listMessages() {
      return [{ uid: 13, messageId: "<no-subject@example.com>" }];
    },
    async readMessage() {
      return message;
    },
    async markSeen() {
      marked += 1;
    },
  };
  try {
    const result = await runEmailSubmissionCycle(pool, {
      mail,
      uploadDir: dir,
      log: () => {},
      env: {},
      submissionAddress: ADDRESS,
      blockedSenders: [],
      limits: { senderHourly: 0, senderDaily: 0, globalHourly: 0, guideCooldownSeconds: 0, guideHourly: 0 },
      sendGuide: async () => {
        guideCalls += 1;
        return { status: "sent" };
      },
    });
    assert.equal(result.rejected, 1);
    assert.equal(result.guideSent, 0);
    assert.equal(guideCalls, 0);
    assert.equal(marked, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AgentMail pull keeps each message lease token and ack sends it back", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith("/v1/agent/messages/pull")) {
      return jsonResponse({
        items: [
          {
            id: "msg_1",
            message_id_header: "<m1@example.com>",
            from: "author@example.com",
            to: ["cpswang@xknot.si"],
            cc: [],
            subject: "Submission: Test",
            text: LONG_BODY,
            attachments: [],
            received_at: "2027-01-01T00:00:00Z",
            auto_reply_from: "",
            lease_token: "lse_abc",
            lease_expires_at: "2027-01-01T01:00:00Z",
          },
        ],
        lease_seconds: 3600,
      });
    }
    if (url.includes("/v1/agent/messages/msg_1/ack")) {
      return jsonResponse({ ok: true, already_acked: false });
    }
    throw new Error(`unexpected url: ${url}`);
  };
  const client = createAgentMailSubmissionClient({ token: "amk_test", baseUrl: "https://mail.example", fetchImpl });
  const summaries = await client.listMessages({ limit: 5 });
  assert.equal(summaries[0].uid, "msg_1");
  assert.deepEqual(summaries[0].to, [{ name: "", address: "cpswang@xknot.si" }]);
  const message = await client.readMessage("msg_1");
  assert.equal(message.leaseToken, "lse_abc");
  assert.equal(message.to[0].address, "cpswang@xknot.si");
  await client.markSeen("msg_1");
  const ack = calls.find((call) => call.url.includes("/ack"));
  assert.equal(ack.init.method, "POST");
  assert.equal(ack.init.headers.Authorization, "Bearer amk_test");
  assert.equal(ack.init.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(ack.init.body), { lease_token: "lse_abc" });
  assert.equal(await client.readMessage("msg_1"), null);
});

test("a non-compliant email is acknowledged, audited and answered with the fixed guide", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "knot-email-"));
  const queries = [];
  const guides = [];
  let marked = 0;
  let postCalls = 0;
  const pool = {
    async query(sql, params) {
      queries.push({ sql, params });
      if (sql.includes("SELECT id, status FROM email_submissions")) return { rows: [] };
      if (sql.includes("FROM submission_intake") && sql.includes("guide_status IN")) return { rows: [] };
      if (sql.includes("INSERT INTO submission_intake")) return { rows: [{ id: "audit-1" }] };
      if (sql.includes("UPDATE submission_intake")) return { rowCount: 1 };
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  const message = {
    messageId: "<bad-1@example.com>",
    from: [{ name: "Writer", address: "writer@example.com" }],
    to: [{ name: "", address: ADDRESS }],
    subject: "",
    text: LONG_BODY,
    attachments: [],
  };
  const mail = {
    imapReady: true,
    async listMessages() {
      return [{ uid: 1, messageId: "<bad-1@example.com>" }];
    },
    async readMessage() {
      return message;
    },
    async markSeen() {
      marked += 1;
    },
  };
  try {
    const result = await runEmailSubmissionCycle(pool, {
      mail,
      uploadDir: dir,
      log: () => {},
      env: {},
      submissionAddress: ADDRESS,
      blockedSenders: [],
      limits: { senderHourly: 6, senderDaily: 20, globalHourly: 60, guideCooldownSeconds: 86400 },
      now: () => new Date("2027-01-02T03:00:00Z"),
      sendGuide: async (args) => {
        guides.push(args);
        return { status: "sent" };
      },
      post: async () => {
        postCalls += 1;
        return { id: "intel-x" };
      },
    });
    assert.equal(result.rejected, 1);
    assert.equal(result.posted, 0);
    assert.equal(result.guideSent, 1);
    assert.equal(postCalls, 0);
    assert.equal(marked, 1);
    assert.equal(guides.length, 1);
    assert.equal(guides[0].message, message);
    assert.equal(guides[0].reason, "missing_subject");
    const insert = queries.find((query) => query.sql.includes("INSERT INTO submission_intake"));
    assert.equal(insert.params[5], "missing_subject");
    assert.equal(insert.params[6], "pending");
    const update = queries.find((query) => query.sql.includes("UPDATE submission_intake"));
    assert.deepEqual(update.params, ["audit-1", "sent"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the fixed guide is not sent again inside the sender cooldown window", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "knot-email-"));
  const queries = [];
  let guideCalls = 0;
  const pool = {
    async query(sql, params) {
      queries.push({ sql, params });
      if (sql.includes("SELECT id, status FROM email_submissions")) return { rows: [] };
      if (sql.includes("FROM submission_intake") && sql.includes("guide_status IN")) return { rows: [{ exists: 1 }] };
      if (sql.includes("INSERT INTO submission_intake")) return { rows: [{ id: "audit-2" }] };
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  const message = {
    messageId: "<bad-2@example.com>",
    from: [{ name: "Writer", address: "writer@example.com" }],
    to: [{ name: "", address: ADDRESS }],
    subject: "",
    text: LONG_BODY,
    attachments: [],
  };
  const mail = {
    imapReady: true,
    async listMessages() {
      return [{ uid: 2, messageId: "<bad-2@example.com>" }];
    },
    async readMessage() {
      return message;
    },
    async markSeen() {},
  };
  try {
    const result = await runEmailSubmissionCycle(pool, {
      mail,
      uploadDir: dir,
      log: () => {},
      env: {},
      submissionAddress: ADDRESS,
      blockedSenders: [],
      limits: { senderHourly: 6, senderDaily: 20, globalHourly: 60, guideCooldownSeconds: 86400 },
      now: () => new Date("2027-01-02T03:00:00Z"),
      sendGuide: async () => {
        guideCalls += 1;
        return { status: "sent" };
      },
      post: async () => {
        throw new Error("post should not be called");
      },
    });
    assert.equal(result.rejected, 1);
    assert.equal(result.guideSent, 0);
    assert.equal(guideCalls, 0);
    const insert = queries.find((query) => query.sql.includes("INSERT INTO submission_intake"));
    assert.equal(insert.params[6], "cooldown");
    assert.ok(!queries.some((query) => query.sql.includes("UPDATE submission_intake")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a sender over the hourly limit gets a clear feedback reply and no editor call", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "knot-email-"));
  const queries = [];
  let guideCalls = 0;
  let postCalls = 0;
  let marked = 0;
  const pool = {
    async query(sql, params) {
      queries.push({ sql, params });
      if (sql.includes("SELECT id, status FROM email_submissions")) return { rows: [] };
      if (sql.includes("AS sender_hour")) {
        return { rows: [{ sender_hour: 5, sender_day: 5, global_hour: 5 }] };
      }
      if (sql.includes("AS guide_hour")) return { rows: [{ guide_hour: 0 }] };
      if (sql.includes("FROM submission_intake") && sql.includes("guide_status IN")) return { rows: [] };
      if (sql.includes("INSERT INTO submission_intake")) return { rows: [{ id: "audit-3" }] };
      if (sql.includes("UPDATE submission_intake")) return { rowCount: 1 };
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  const message = {
    messageId: "<over-limit@example.com>",
    from: [{ name: "Writer", address: "writer@example.com" }],
    to: [{ name: "", address: ADDRESS }],
    subject: "投稿｜《限流测试》",
    text: LONG_BODY,
    attachments: [],
  };
  const mail = {
    imapReady: true,
    async listMessages() {
      return [{ uid: 3, messageId: "<over-limit@example.com>" }];
    },
    async readMessage() {
      return message;
    },
    async markSeen() {
      marked += 1;
    },
  };
  try {
    const result = await runEmailSubmissionCycle(pool, {
      mail,
      uploadDir: dir,
      log: () => {},
      env: {},
      submissionAddress: ADDRESS,
      blockedSenders: [],
      limits: { senderHourly: 5, senderDaily: 20, globalHourly: 60, guideCooldownSeconds: 86400 },
      now: () => new Date("2027-01-02T03:00:00Z"),
      sendGuide: async () => {
        guideCalls += 1;
        return { status: "sent" };
      },
      post: async () => {
        postCalls += 1;
        return { id: "intel-y" };
      },
    });
    assert.equal(result.rejected, 1);
    assert.equal(result.guideSent, 1);
    assert.equal(guideCalls, 1);
    assert.equal(postCalls, 0);
    assert.equal(marked, 1);
    const insert = queries.find((query) => query.sql.includes("INSERT INTO submission_intake"));
    assert.equal(insert.params[5], "sender_hourly_limit");
    assert.equal(insert.params[6], "pending");
    const update = queries.find((query) => query.sql.includes("UPDATE submission_intake"));
    assert.deepEqual(update.params, ["audit-3", "sent"]);
    assert.ok(!queries.some((query) => query.sql.includes("INSERT INTO email_submissions")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the guide reply itself has a site-wide hourly ceiling", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "knot-email-"));
  const queries = [];
  let guideCalls = 0;
  const pool = {
    async query(sql, params) {
      queries.push({ sql, params });
      if (sql.includes("SELECT id, status FROM email_submissions")) return { rows: [] };
      if (sql.includes("AS guide_hour")) return { rows: [{ guide_hour: 20 }] };
      if (sql.includes("FROM submission_intake") && sql.includes("guide_status IN")) return { rows: [] };
      if (sql.includes("INSERT INTO submission_intake")) return { rows: [{ id: "audit-4" }] };
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  const message = {
    messageId: "<bad-4@example.com>",
    from: [{ name: "Writer", address: "writer@example.com" }],
    to: [{ name: "", address: ADDRESS }],
    subject: "",
    text: LONG_BODY,
    attachments: [],
  };
  const mail = {
    imapReady: true,
    async listMessages() {
      return [{ uid: 4, messageId: "<bad-4@example.com>" }];
    },
    async readMessage() {
      return message;
    },
    async markSeen() {},
  };
  try {
    const result = await runEmailSubmissionCycle(pool, {
      mail,
      uploadDir: dir,
      log: () => {},
      env: {},
      submissionAddress: ADDRESS,
      blockedSenders: [],
      limits: { senderHourly: 6, senderDaily: 20, globalHourly: 60, guideCooldownSeconds: 86400, guideHourly: 20 },
      now: () => new Date("2027-01-02T03:00:00Z"),
      sendGuide: async () => {
        guideCalls += 1;
        return { status: "sent" };
      },
      post: async () => {
        throw new Error("post should not be called");
      },
    });
    assert.equal(result.rejected, 1);
    assert.equal(result.guideSent, 0);
    assert.equal(guideCalls, 0);
    const insert = queries.find((query) => query.sql.includes("INSERT INTO submission_intake"));
    assert.equal(insert.params[6], "guide_budget");
    assert.ok(!queries.some((query) => query.sql.includes("UPDATE submission_intake")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
