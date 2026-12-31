import assert from "node:assert/strict";
import test from "node:test";
import { agentMailSettings, createAgentMailApiClient } from "./agentMail.js";

test("AgentMail settings require a token and take the configured base URL", () => {
  assert.equal(agentMailSettings({}), null);
  assert.deepEqual(
    agentMailSettings({ KNOT_EDITOR_EMAIL_AGENTMAIL_TOKEN: "amk_test", KNOT_EDITOR_EMAIL_AGENTMAIL_URL: "https://mail.example/" }),
    { token: "amk_test", baseUrl: "https://mail.example" }
  );
  assert.equal(agentMailSettings({ KNOT_EDITOR_EMAIL_AGENTMAIL_TOKEN: "amk_test" }).baseUrl, "https://agentmail.xknot.si");
});

test("sending a reply uses the Agent API with idempotency and in_reply_to", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 202,
      async json() {
        return { message_id: "msg_reply_1", status: "sent" };
      },
    };
  };
  const client = createAgentMailApiClient({ token: "amk_test", baseUrl: "https://mail.example/", fetchImpl });
  const result = await client.sendMessage({
    to: "author@example.com",
    subject: "Re: 投稿",
    text: "正文",
    inReplyTo: "<m1@example.com>",
    idempotencyKey: "reply-1",
  });
  assert.deepEqual(result, { message_id: "msg_reply_1", status: "sent" });
  assert.equal(calls[0].url, "https://mail.example/v1/agent/messages");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.Authorization, "Bearer amk_test");
  assert.equal(calls[0].init.headers["Idempotency-Key"], "reply-1");
  assert.equal(calls[0].init.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    to: ["author@example.com"],
    subject: "Re: 投稿",
    text: "正文",
    in_reply_to: "<m1@example.com>",
  });
});

test("receipts and events use the recipient delivery interface", async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return { ok: true, status: 200, async json() { return { items: [], recipients: [] }; } };
  };
  const client = createAgentMailApiClient({ token: "amk_test", baseUrl: "https://mail.example", fetchImpl });
  await client.getReceipt("msg_reply_1");
  await client.listEvents({ limit: 10, receiptId: "msg_reply_1", eventType: "recipient_delivered" });
  assert.equal(calls[0], "https://mail.example/v1/agent/receipts/msg_reply_1");
  assert.equal(calls[1], "https://mail.example/v1/agent/events?limit=10&receipt_id=msg_reply_1&event_type=recipient_delivered");
});

test("AgentMail errors keep the API error code and status", async () => {
  const fetchImpl = async () => ({
    ok: false,
    status: 403,
    async json() {
      return { error: { code: "recipient_not_allowed", message: "not allowed" } };
    },
  });
  const client = createAgentMailApiClient({ token: "amk_test", baseUrl: "https://mail.example", fetchImpl });
  await assert.rejects(
    () => client.sendMessage({ to: "author@example.com", subject: "s", text: "t" }),
    (error) => error.code === "recipient_not_allowed" && error.status === 403 && error.detail === "not allowed"
  );
});
