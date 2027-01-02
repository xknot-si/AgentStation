import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import express from "express";
import pg from "pg";
import { createEmailIntel, judgeIntel, resumePendingReviews } from "./intel.js";
import { runEmailSubmissionCycle } from "./emailSubmissions.js";
import { attachmentExtract } from "./extracts.js";
import { blobPath } from "./storage.js";
import { adminRouter } from "./routes/admin.js";
import { addBlockedSenders, removeBlockedSender } from "./submissionBlocks.js";

// 投稿从邮件进入到公开/回信的整条数据库链路。没有 PostgreSQL 时跳过，避免把
// 其它平台的 npm test 变红；有 PostgreSQL 时用临时集群与伪 OpenClaw，不碰网络。

const HERE = path.dirname(fileURLToPath(import.meta.url));

function pgBin() {
  const candidates = [
    process.env.KNOT_PG_BIN,
    "/opt/homebrew/opt/postgresql@16/bin",
    "/opt/homebrew/opt/postgresql@15/bin",
    "/opt/homebrew/opt/postgresql@14/bin",
    "/usr/local/opt/postgresql@16/bin",
    "/usr/local/opt/postgresql@14/bin",
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ].filter(Boolean);
  for (const dir of candidates) {
    if (existsSync(path.join(dir, "initdb")) && existsSync(path.join(dir, "pg_ctl"))) return dir;
  }
  return "";
}

const PG = pgBin();
const skip = PG ? false : "这台机器上没有 PostgreSQL 二进制（initdb/pg_ctl）";
const ADDRESS = "flow@example.com";
const BODY = "This is a complete, substantial essay about how small stations receive and review email submissions. ".repeat(3).trim();
const NO_LIMITS = { senderHourly: 0, senderDaily: 0, globalHourly: 0, guideCooldownSeconds: 0, guideHourly: 0 };

let pool = null;
let root = "";
let socketDir = "";
let pgdata = "";
let fakeBin = "";
let callsFile = "";
const savedEnv = new Map();

function setEnv(key, value) {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function migrate(databaseUrl) {
  const dir = path.join(HERE, "..", "migrations");
  const files = readdirSync(dir).filter((name) => name.endsWith(".sql")).sort();
  for (const name of files) {
    execFileSync(path.join(PG, "psql"), [databaseUrl, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-f", path.join(dir, name)], {
      stdio: "pipe",
    });
  }
}

async function calls() {
  const text = await readFile(callsFile, "utf8");
  return text.split("\n").filter(Boolean).length;
}

async function resetDb() {
  await pool.query("TRUNCATE intel, email_submissions, submission_intake, submission_blocks, uploads, intel_files CASCADE");
  await writeFile(callsFile, "");
  delete process.env.KNOT_TEST_REPLY;
  delete process.env.KNOT_TEST_PROMPT_CAPTURE;
}

async function waitFor(check, timeoutMs = 8000) {
  const start = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for submission flow");
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
}

function fixture({ subject, text = BODY, messageId = "<flow@example.com>", attachments = [] }) {
  const message = {
    messageId,
    from: [{ name: "Flow Author", address: "author@example.com" }],
    to: [{ name: "", address: ADDRESS }],
    cc: [],
    subject,
    text,
    html: "",
    date: "2027-01-02T08:00:00.000Z",
    size: text.length,
    attachments,
    headerLines: [],
  };
  const acked = [];
  const mail = {
    imapReady: true,
    async listMessages() {
      return [{ uid: messageId, messageId }];
    },
    async readMessage() {
      return message;
    },
    async markSeen(uid) {
      acked.push(uid);
    },
  };
  return { message, mail, acked };
}

function outbox() {
  return {
    smtpReady: true,
    sent: [],
    async send(message) {
      this.sent.push(message);
    },
  };
}

function directPost() {
  return (db, input) => createEmailIntel(db, { ...input, enqueue: false });
}

if (PG) {
  before(async () => {
    root = await mkdtemp(path.join(tmpdir(), "knot-flow-"));
    pgdata = path.join(root, "pgdata");
    socketDir = mkdtempSync("/tmp/knot-flow-");
    const port = await freePort();
    execFileSync(path.join(PG, "initdb"), ["-D", pgdata, "-U", "knot", "--auth-local=trust", "--auth-host=trust", "--no-sync"], {
      stdio: "pipe",
    });
    execFileSync(
      path.join(PG, "pg_ctl"),
      ["-D", pgdata, "-l", path.join(root, "pg.log"), "-w", "-o", `-p ${port} -h 127.0.0.1 -k ${socketDir}`, "start"],
      { stdio: "pipe" }
    );
    execFileSync(path.join(PG, "createdb"), ["-h", "127.0.0.1", "-p", String(port), "-U", "knot", "knot"], { stdio: "pipe" });
    const databaseUrl = `postgres://knot@127.0.0.1:${port}/knot`;
    migrate(databaseUrl);
    pool = new pg.Pool({ connectionString: databaseUrl });

    const uploadDir = path.join(root, "uploads");
    await mkdir(uploadDir, { recursive: true });
    const profileFile = path.join(root, "profile.json");
    await writeFile(
      profileFile,
      JSON.stringify({
        formatVersion: 2,
        updatedAt: "2027-01-02",
        site: { name: "Flow Station", locale: "zh-CN", intro: "A station used for flow tests." },
      })
    );
    callsFile = path.join(root, "calls.txt");
    await writeFile(callsFile, "");
    fakeBin = path.join(root, "openclaw");
    await writeFile(
      fakeBin,
      `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(callsFile)}, "call\\n");
const at = process.argv.indexOf("--message-file");
if (at >= 0 && process.env.KNOT_TEST_PROMPT_CAPTURE) {
  fs.copyFileSync(process.argv[at + 1], process.env.KNOT_TEST_PROMPT_CAPTURE);
}
const reply = process.env.KNOT_TEST_REPLY;
if (reply === undefined) process.exit(2);
process.stdout.write(JSON.stringify({ ok: true, model: "test/model", usage: { input: 10, output: 5 }, final: reply }));
`,
      { mode: 0o755 }
    );

    for (const [key, value] of Object.entries({
      DATABASE_URL: databaseUrl,
      KNOT_UPLOAD_DIR: uploadDir,
      UPLOAD_DIR: uploadDir,
      KNOT_PUBLIC_ORIGIN: "https://flow.example",
      PUBLIC_WEB_ORIGIN: "https://flow.example",
      KNOT_PROFILE_FILE: profileFile,
      MAIL_FROM: ADDRESS,
      KNOT_EDITOR_EMAIL_ENABLED: "1",
      KNOT_EDITOR_EMAIL_AGENTMAIL_TOKEN: undefined,
      KNOT_SUBSCRIPTION_ENABLED: "0",
      OPENCLAW_EDITOR_AGENT: "knot-editor",
      OPENCLAW_BIN: fakeBin,
      OPENCLAW_PRUNE_SESSIONS: "0",
      OPENCLAW_TRANSLATE_AGENT: undefined,
      SMTP_HOST: undefined,
      SMTP_PORT: undefined,
      SMTP_SECURE: undefined,
      SMTP_USER: undefined,
      SMTP_PASS: undefined,
    })) {
      setEnv(key, value);
    }
  });

  after(async () => {
    await pool?.end().catch(() => {});
    if (pgdata) spawnSync(path.join(PG, "pg_ctl"), ["-D", pgdata, "-m", "fast", "stop"], { encoding: "utf8" });
    if (root) await rm(root, { recursive: true, force: true });
    if (socketDir) await rm(socketDir, { recursive: true, force: true });
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test("a title-only email enters, passes review, publishes once and replies", { skip }, async () => {
  await resetDb();
  const { mail, acked } = fixture({ subject: "同一件事换个说法，邮件 Agent 就少做了事" });
  process.env.KNOT_TEST_REPLY = JSON.stringify({
    verdict: "pass",
    note: "一篇测试文章",
    category: "科技",
    language: "zh",
    topics: ["邮件", "Agent"],
    body: "# 同一件事换个说法\n\n## 正文\n\n这是一篇经过审核的文章。",
  });
  const result = await runEmailSubmissionCycle(pool, {
    mail,
    uploadDir: path.join(root, "uploads"),
    env: {},
    submissionAddress: ADDRESS,
    blockedSenders: [],
    limits: NO_LIMITS,
    post: directPost(),
  });
  assert.equal(result.posted, 1);
  assert.equal(result.failed, 0);
  assert.deepEqual(acked, ["<flow@example.com>"]);

  const stored = await pool.query(
    `SELECT id, verdict, is_public, author_name, author_email, detail
       FROM intel`
  );
  assert.equal(stored.rows.length, 1);
  const intel = stored.rows[0];
  assert.equal(intel.verdict, "pending");
  assert.equal(intel.is_public, false);
  assert.equal(intel.author_name, "Flow Author");
  assert.equal(intel.author_email, "author@example.com");
  const submission = await pool.query(`SELECT status, attempts, intel_id FROM email_submissions`);
  assert.equal(submission.rows[0].status, "posted");
  assert.equal(submission.rows[0].attempts, 1);
  assert.equal(submission.rows[0].intel_id, intel.id);

  const replies = outbox();
  const judged = await judgeIntel(pool, intel.id, { mail: replies });
  assert.equal(judged.id, intel.id);
  const published = await pool.query(`SELECT verdict, is_public FROM intel WHERE id = $1`, [intel.id]);
  assert.deepEqual(published.rows[0], { verdict: "passed", is_public: true });
  assert.equal(replies.sent.length, 1);
  assert.equal(replies.sent[0].to, "author@example.com");
  assert.match(replies.sent[0].subject, /已采用并发布/);
  assert.match(replies.sent[0].text, new RegExp(`https://flow\\.example/discover\\?post=${intel.id}`));
  const saved = await pool.query(`SELECT detail->'submissionReply' AS reply FROM intel WHERE id = $1`, [intel.id]);
  assert.equal(saved.rows[0].reply.status, "sent");
  assert.equal(saved.rows[0].reply.kind, "accepted");

  const before = await calls();
  await judgeIntel(pool, intel.id, { mail: replies });
  assert.equal(await calls(), before, "a reviewed record must not invoke the Editor again");
  assert.equal(replies.sent.length, 1, "a reviewed record must not send a second reply");
});

test("revoke and non-submission decisions stay hidden and send distinct replies", { skip }, async () => {
  await resetDb();
  const make = (messageId) =>
    createEmailIntel(pool, {
      message: { from: [{ name: "Flow Author", address: "author@example.com" }] },
      body: "# Original\n\nA complete submission body.",
      submission: {
        from: { name: "Flow Author", address: "author@example.com" },
        subject: "A real submission",
        messageKey: messageId,
      },
      enqueue: false,
    });
  const rejected = await make("<rejected@example.com>");
  const notSubmission = await make("<not-submission@example.com>");
  process.env.KNOT_TEST_REPLY = JSON.stringify({
    verdict: "revoke",
    reason: "内容未达到发表标准。",
    notify: true,
    language: "zh",
  });
  const replies = outbox();
  const first = await judgeIntel(pool, rejected.id, { mail: replies });
  assert.equal(first.id, rejected.id);
  const rejectedRow = await pool.query(`SELECT verdict, is_public, reject_reason FROM intel WHERE id = $1`, [rejected.id]);
  assert.deepEqual(rejectedRow.rows[0], {
    verdict: "rejected",
    is_public: false,
    reject_reason: "内容未达到发表标准。",
  });
  assert.equal(replies.sent.length, 1);
  assert.match(replies.sent[0].subject, /未采用/);
  assert.match(replies.sent[0].text, /内容未达到发表标准/);
  const firstReply = await pool.query(`SELECT detail->'submissionReply' AS reply FROM intel WHERE id = $1`, [rejected.id]);
  assert.equal(firstReply.rows[0].reply.kind, "rejected");

  process.env.KNOT_TEST_REPLY = JSON.stringify({
    verdict: "revoke",
    reason: "这是一条自动发送的诈骗广告，不是投稿。",
    notify: false,
    language: "zh",
  });
  const second = await judgeIntel(pool, notSubmission.id, { mail: replies });
  assert.equal(second.id, notSubmission.id);
  const hidden = await pool.query(`SELECT verdict, is_public FROM intel WHERE id = $1`, [notSubmission.id]);
  assert.deepEqual(hidden.rows[0], { verdict: "rejected", is_public: false });
  assert.equal(replies.sent.length, 2);
  assert.match(replies.sent[1].text, /没有被作为投稿发布/);
  assert.match(replies.sent[1].text, /发到 flow@example\.com/);
  const secondReply = await pool.query(`SELECT detail->'submissionReply' AS reply FROM intel WHERE id = $1`, [notSubmission.id]);
  assert.equal(secondReply.rows[0].reply.kind, "not_submission");
  const publicRows = await pool.query(`SELECT count(*)::int AS n FROM intel WHERE verdict = 'passed' AND is_public`);
  assert.equal(publicRows.rows[0].n, 0);
});

test("an unusable Editor verdict leaves the submission hidden after the repair round", { skip }, async () => {
  await resetDb();
  const intel = await createEmailIntel(pool, {
    message: { from: [{ name: "Flow Author", address: "author@example.com" }] },
    body: "# Do not publish\n\nThis message must not become public without a usable verdict.",
    submission: {
      from: { name: "Flow Author", address: "author@example.com" },
      subject: "Do not publish",
      messageKey: "<invalid-verdict@example.com>",
    },
    enqueue: false,
  });
  process.env.KNOT_TEST_REPLY = JSON.stringify({ verdict: "revoke", note: "缺少原因" });
  const replies = outbox();
  await assert.rejects(
    () => judgeIntel(pool, intel.id, { mail: replies }),
    (error) => error.message === "agent_bad_json"
  );
  assert.equal(await calls(), 2, "the invalid verdict should be sent back for one repair round");
  assert.equal(replies.sent.length, 0);
  const row = await pool.query(`SELECT verdict, is_public FROM intel WHERE id = $1`, [intel.id]);
  assert.deepEqual(row.rows[0], { verdict: "pending", is_public: false });
});

test("ingestion retries increment in the real database and only the final failure is acknowledged", { skip }, async () => {
  await resetDb();
  const { mail, acked } = fixture({ subject: "Retry me", messageId: "<retry-sql@example.com>" });
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const result = await runEmailSubmissionCycle(pool, {
      mail,
      uploadDir: path.join(root, "uploads"),
      env: {},
      submissionAddress: ADDRESS,
      blockedSenders: [],
      limits: NO_LIMITS,
      post: async () => {
        throw new Error("temporary_database_error");
      },
    });
    assert.equal(result.failed, 1);
    const row = await pool.query(`SELECT status, attempts, last_error FROM email_submissions WHERE message_key = $1`, [
      "<retry-sql@example.com>",
    ]);
    assert.equal(row.rows[0].attempts, attempt);
    assert.equal(row.rows[0].last_error, "temporary_database_error");
    assert.equal(row.rows[0].status, attempt < 3 ? "received" : "failed");
    assert.equal(acked.length, attempt < 3 ? 0 : 1);
  }
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM intel`)).rows[0].n, 0);
});

test("a rejected email writes the real intake audit and records the guide status", { skip }, async () => {
  await resetDb();
  const { mail, acked } = fixture({ subject: "", messageId: "<audit-sql@example.com>" });
  let guides = 0;
  const result = await runEmailSubmissionCycle(pool, {
    mail,
    uploadDir: path.join(root, "uploads"),
    env: {},
    submissionAddress: ADDRESS,
    blockedSenders: [],
    limits: NO_LIMITS,
    sendGuide: async () => {
      guides += 1;
      return { status: "sent" };
    },
  });
  assert.equal(result.rejected, 1);
  assert.equal(result.guideSent, 1);
  assert.equal(guides, 1);
  assert.deepEqual(acked, ["<audit-sql@example.com>"]);
  const audit = await pool.query(`SELECT message_key, reason, guide_status, from_address, subject FROM submission_intake`);
  assert.deepEqual(audit.rows[0], {
    message_key: "<audit-sql@example.com>",
    reason: "missing_subject",
    guide_status: "sent",
    from_address: "author@example.com",
    subject: "",
  });
});

test("an attachment-link failure rolls the whole intel insert back", { skip }, async () => {
  await resetDb();
  const upload = await pool.query(
    `INSERT INTO uploads (storage_name, mime, original_name) VALUES ('flow-test.png', 'image/png', 'flow-test.png') RETURNING id`
  );
  await pool.query(`
    CREATE OR REPLACE FUNCTION flow_fail_intel_files() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION 'flow_boom';
    END
    $$
  `);
  await pool.query(`CREATE TRIGGER flow_fail_intel_files BEFORE INSERT ON intel_files FOR EACH ROW EXECUTE FUNCTION flow_fail_intel_files()`);
  try {
    await assert.rejects(
      () =>
        createEmailIntel(pool, {
          message: { from: [{ name: "Flow Author", address: "author@example.com" }] },
          body: "# Atomic\n\nThe intel row and its attachment links must commit together.",
          imageIds: [upload.rows[0].id],
          submission: {
            from: { name: "Flow Author", address: "author@example.com" },
            subject: "Atomic",
            messageKey: "<atomic@example.com>",
          },
          enqueue: false,
        }),
      /flow_boom/
    );
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM intel`)).rows[0].n, 0);
  } finally {
    await pool.query(`DROP TRIGGER IF EXISTS flow_fail_intel_files ON intel_files`);
    await pool.query(`DROP FUNCTION IF EXISTS flow_fail_intel_files()`);
  }
});

test("a pending review is picked up again and published on startup", { skip }, async () => {
  await resetDb();
  const intel = await createEmailIntel(pool, {
    message: { from: [{ name: "Flow Author", address: "author@example.com" }] },
    body: "# Resume me\n\nA pending submission must be reviewed after a restart.",
    submission: {
      from: { name: "Flow Author", address: "author@example.com" },
      subject: "Resume me",
      messageKey: "<resume@example.com>",
    },
    enqueue: false,
  });
  process.env.KNOT_TEST_REPLY = JSON.stringify({
    verdict: "pass",
    category: "科技",
    language: "en",
    body: "# Resume me\n\nA pending submission must be reviewed after a restart.",
  });
  assert.ok((await resumePendingReviews(pool)) >= 1);
  const row = await waitFor(async () => {
    const result = await pool.query(`SELECT verdict, is_public FROM intel WHERE id = $1`, [intel.id]);
    return result.rows[0]?.verdict === "passed" ? result.rows[0] : null;
  });
  assert.equal(row.is_public, true);
});

test("a short cover note with a real document attachment reaches the Editor prompt", { skip }, async () => {
  await resetDb();
  const attachmentText = "Attachment evidence: the complete manuscript lives in this file, not in the short cover note.";
  const { mail, acked } = fixture({
    subject: "Attachment-backed submission",
    text: "Manuscript attached.",
    messageId: "<attachment@example.com>",
    attachments: [
      {
        filename: "manuscript.md",
        contentType: "text/markdown",
        size: Buffer.byteLength(attachmentText),
        contentBase64: Buffer.from(attachmentText).toString("base64"),
      },
    ],
  });
  process.env.KNOT_TEST_REPLY = JSON.stringify({
    verdict: "pass",
    category: "科技",
    language: "en",
    body: "# Attachment-backed submission\n\nPublished after reviewing the document.",
  });
  const result = await runEmailSubmissionCycle(pool, {
    mail,
    uploadDir: path.join(root, "uploads"),
    env: {},
    submissionAddress: ADDRESS,
    blockedSenders: [],
    limits: NO_LIMITS,
    post: directPost(),
  });
  assert.equal(result.posted, 1);
  assert.equal(result.failed, 0);
  assert.deepEqual(acked, ["<attachment@example.com>"]);
  const files = await pool.query(
    `SELECT u.storage_name, u.original_name, u.mime
       FROM intel_files f JOIN uploads u ON u.id = f.upload_id`
  );
  assert.equal(files.rows.length, 1);
  assert.equal(files.rows[0].original_name, "manuscript.md");
  assert.equal(files.rows[0].mime, "text/markdown");
  const blob = blobPath(path.join(root, "uploads"), files.rows[0].storage_name);
  assert.ok(existsSync(blob), `attachment blob not at ${blob}`);
  assert.match(await attachmentExtract({ path: blob, name: "manuscript.md" }), /Attachment evidence/);
  const intelId = (await pool.query(`SELECT id FROM intel`)).rows[0].id;
  process.env.KNOT_TEST_PROMPT_CAPTURE = path.join(root, "captured-prompt.txt");
  await judgeIntel(pool, intelId, { mail: outbox() });
  const prompt = await readFile(process.env.KNOT_TEST_PROMPT_CAPTURE, "utf8");
  assert.match(prompt, /manuscript\.md/);
  assert.match(prompt, /Attachment evidence: the complete manuscript/);
});

test("the normal enqueue path publishes without an external review call from the test", { skip }, async () => {
  await resetDb();
  const { mail } = fixture({ subject: "Queued automatically", messageId: "<queued@example.com>" });
  process.env.KNOT_TEST_REPLY = JSON.stringify({
    verdict: "pass",
    category: "科技",
    language: "en",
    body: "# Queued automatically\n\nPublished through the production review queue.",
  });
  const result = await runEmailSubmissionCycle(pool, {
    mail,
    uploadDir: path.join(root, "uploads"),
    env: {},
    submissionAddress: ADDRESS,
    blockedSenders: [],
    limits: NO_LIMITS,
  });
  assert.equal(result.posted, 1);
  const row = await waitFor(async () => {
    const result = await pool.query(`SELECT verdict, is_public FROM intel`);
    return result.rows[0]?.verdict === "passed" ? result.rows[0] : null;
  });
  assert.equal(row.is_public, true);
});

test("a block added in the admin layer applies on the next cycle, and removal lets mail through", { skip }, async () => {
  await resetDb();
  const added = await addBlockedSenders(pool, { patterns: "author@example.com", note: "flow test" });
  assert.equal(added.length, 1);
  assert.equal(added[0].pattern, "author@example.com");
  const { mail } = fixture({ subject: "A blocked human submission", messageId: "<blocked-then-allowed@example.com>" });
  const guides = [];
  const common = {
    mail,
    uploadDir: path.join(root, "uploads"),
    env: {},
    submissionAddress: ADDRESS,
    limits: NO_LIMITS,
    sendGuide: async (args) => {
      guides.push(args);
      return { status: "sent" };
    },
    post: directPost(),
  };
  const first = await runEmailSubmissionCycle(pool, common);
  assert.equal(first.rejected, 1);
  assert.equal(first.guideSent, 1);
  assert.equal(guides[0].reason, "blocked_sender");
  const audit = await pool.query(`SELECT reason, guide_status FROM submission_intake`);
  assert.deepEqual(audit.rows[0], { reason: "blocked_sender", guide_status: "sent" });

  await removeBlockedSender(pool, added[0].id);
  const second = await runEmailSubmissionCycle(pool, common);
  assert.equal(second.rejected, 0);
  assert.equal(second.posted, 1);
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM email_submissions WHERE status = 'posted'`)).rows[0].n, 1);
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM intel`)).rows[0].n, 1);
});

test("admin mail API manages blocklist entries and shows recent intake records", { skip }, async () => {
  await resetDb();
  const app = express();
  app.use(express.json());
  app.use("/api/admin", adminRouter({ pool, token: "secret", subscriptionEnabled: false }));
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  try {
    const base = `http://127.0.0.1:${server.address().port}/api/admin/mail`;
    const auth = { Authorization: "Bearer secret" };
    let response = await fetch(base, { headers: auth });
    assert.equal(response.status, 200);
    let data = await response.json();
    assert.deepEqual(data.blocked.managed, []);
    assert.deepEqual(data.intake, []);

    response = await fetch(`${base}/blocked`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ patterns: "writer@example.com @spam.example", note: "manual review" }),
    });
    assert.equal(response.status, 201);
    data = await response.json();
    assert.deepEqual(data.items.map((item) => item.pattern).sort(), ["@spam.example", "writer@example.com"]);

    response = await fetch(base, { headers: auth });
    data = await response.json();
    assert.equal(data.blocked.managed.length, 2);
    assert.equal(data.counts.managed, 2);
    const blockedId = data.blocked.managed.find((item) => item.pattern === "writer@example.com").id;
    response = await fetch(`${base}/blocked/${blockedId}`, { method: "DELETE", headers: auth });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).ok, true);
    response = await fetch(base, { headers: auth });
    data = await response.json();
    assert.deepEqual(data.blocked.managed.map((item) => item.pattern), ["@spam.example"]);

    response = await fetch(`${base}/blocked`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ patterns: "not a valid domain" }),
    });
    assert.equal(response.status, 400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
