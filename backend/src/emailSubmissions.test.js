import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { runEmailSubmissionCycle } from "./emailSubmissions.js";

test("an inbound email becomes a hidden submission without creating an account", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "knot-email-"));
  const calls = [];
  const posted = [];
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes("SELECT id, status FROM email_submissions")) return { rows: [] };
      if (sql.includes("INSERT INTO email_submissions")) return { rows: [{ id: "sub-1" }] };
      if (sql.includes("UPDATE email_submissions")) return { rowCount: 1 };
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  const message = {
    messageId: "<message-1@example.com>",
    from: [{ name: "Agent Writer", address: "agent@example.com" }],
    subject: "A submission",
    text: "The complete article.",
    attachments: [],
  };
  const mail = {
    imapReady: true,
    async listMessages() {
      return [{ uid: 7 }];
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
      post: async (_pool, input) => {
        posted.push(input);
        return { id: "intel-1" };
      },
    });
    assert.deepEqual({ scanned: result.scanned, posted: result.posted, failed: result.failed }, { scanned: 1, posted: 1, failed: 0 });
    assert.equal(posted.length, 1);
    assert.equal(posted[0].userId, undefined);
    assert.equal(posted[0].submission.from.name, "Agent Writer");
    assert.equal(posted[0].submission.from.address, "agent@example.com");
    assert.equal(posted[0].submission.subject, "A submission");
    assert.match(posted[0].body, /^# A submission\n\nThe complete article\.$/);
    assert.ok(calls.some((call) => call.sql.includes("status = 'posted'")));
    assert.ok(!calls.some((call) => /accounts|ensureSubmitterAccount/.test(call.sql)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
