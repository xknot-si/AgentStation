import assert from "node:assert/strict";
import test from "node:test";
import {
  SUBMISSION_MIN_BODY_CHARS,
  classifySubmission,
  parseBlockedSenders,
  senderBlocked,
} from "./submissionIntake.js";

const BODY = "A complete article body with enough detail. ".repeat(4).trim();
const ADDRESS = "cpswang@xknot.si";

function mail(overrides = {}) {
  return {
    from: [{ name: "Writer", address: "writer@example.com" }],
    to: [{ name: "", address: ADDRESS }],
    subject: "投稿｜《测试》",
    text: BODY,
    attachments: [],
    ...overrides,
  };
}

function classify(message, overrides = {}) {
  return classifySubmission(message, {
    bodyText: message.text,
    submissionAddress: ADDRESS,
    blockedSenders: [],
    ...overrides,
  });
}

test("a compliant Chinese or English submission passes the intake filter", () => {
  assert.deepEqual(classify(mail()), {
    accepted: true,
    reason: "ok",
    replyEligible: false,
    sender: "writer@example.com",
  });
  assert.equal(classify(mail({ subject: "Submission: A complete essay" })).accepted, true);
  assert.equal(classify(mail({ subject: "【投稿】标题" })).accepted, true);
  assert.equal(classify(mail({ subject: "[Submission] Title" })).accepted, true);
});

test("an article title alone in the subject follows the public submission guide", () => {
  const result = classify(mail({ subject: "[论文解读] 同一件事换个说法，邮件 Agent 就少做了事" }));
  assert.deepEqual(result, {
    accepted: true,
    reason: "ok",
    replyEligible: false,
    sender: "writer@example.com",
  });
});

test("Grok notification mail is rejected as automated notice and never gets a guide reply", () => {
  const message = mail({
    from: [{ name: "", address: "grokbot@xknot.si" }],
    subject: "《@someone A Grok reply》",
    text: [
      "# 《@someone A Grok reply》",
      "",
      "@someone A Grok reply",
      "",
      "Source: https://x.com/grok/status/2139035187895783850",
      "Author: @grok",
      "Posted: 2027-01-01T16:25:04.000Z",
    ].join("\n"),
  });
  assert.deepEqual(classify(message), {
    accepted: false,
    reason: "automated_notice",
    replyEligible: false,
    sender: "grokbot@xknot.si",
  });
});

test("automated senders, headers and replies are dropped without a guide reply", () => {
  assert.equal(classify(mail({ from: [{ address: "no-reply@example.com" }] })).reason, "automated_sender");
  assert.equal(classify(mail({ headerLines: ["Auto-Submitted: auto-replied"] })).reason, "automated_message");
  assert.equal(classify(mail({ autoReplyFrom: "someone@example.com" })).reason, "auto_reply");
  assert.equal(classify(mail({ subject: "Re: 投稿｜《测试》" })).reason, "reply_message");
  assert.equal(classify(mail({ inReplyTo: "<previous@example.com>" })).reason, "reply_message");
  assert.equal(classify(mail({ subject: "Re: 投稿｜《测试》" })).replyEligible, false);
  const blockedAutomated = classify(mail({ from: [{ address: "no-reply@example.com" }] }), {
    blockedSenders: ["no-reply@example.com"],
  });
  assert.equal(blockedAutomated.reason, "automated_sender");
  assert.equal(blockedAutomated.replyEligible, false);
});

test("format problems are rejected and eligible for the fixed guide reply", () => {
  assert.equal(classify(mail({ subject: "" })).reason, "missing_subject");
  assert.equal(classify(mail({ text: "" })).reason, "empty_body");
  const short = classify(mail({ text: "too short" }));
  assert.equal(short.reason, "body_too_short");
  assert.equal(short.replyEligible, true);
  assert.equal(classify(mail({ text: "x".repeat(SUBMISSION_MIN_BODY_CHARS) })).accepted, true);
});

test("a short cover note with an attachment is accepted", () => {
  const result = classify(
    mail({
      text: "Manuscript attached.",
      attachments: [{ filename: "essay.pdf", contentType: "application/pdf", size: 120_000, contentBase64: "JVBERi0=" }],
    })
  );
  assert.equal(result.accepted, true);
});

test("the recipient must include the station submission mailbox", () => {
  const result = classify(mail({ to: [{ address: "someone@example.com" }] }));
  assert.deepEqual(
    { reason: result.reason, replyEligible: result.replyEligible },
    { reason: "wrong_recipient", replyEligible: true }
  );
  assert.equal(classify(mail({ to: [{ address: ADDRESS }, { address: "other@example.com" }] })).accepted, true);
});

test("blocked senders support exact addresses and domains", () => {
  const entries = parseBlockedSenders("grokbot@xknot.si @spam.example example.org");
  assert.deepEqual(entries, ["grokbot@xknot.si", "@spam.example", "example.org"]);
  assert.equal(senderBlocked("grokbot@xknot.si", entries), true);
  assert.equal(senderBlocked("other@spam.example", entries), true);
  assert.equal(senderBlocked("agent@sub.example.org", entries), true);
  assert.equal(senderBlocked("writer@example.com", entries), false);
});

test("a blocked human sender is told why, while automated blocked mail stays silent", () => {
  const result = classify(mail(), { blockedSenders: ["writer@example.com"] });
  assert.equal(result.reason, "blocked_sender");
  assert.equal(result.replyEligible, true);
});

test("missing sender addresses are rejected without a guide reply", () => {
  const result = classify(mail({ from: [] }));
  assert.deepEqual(result, { accepted: false, reason: "missing_sender", replyEligible: false, sender: "" });
});
