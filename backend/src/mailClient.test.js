import assert from "node:assert/strict";
import test from "node:test";
import nodemailer from "nodemailer";
import { createMailClient, imapSettings, imapReady, localMailReady, mailSummary, smtpSettings } from "./mailClient.js";

const RAW_MAIL = [
  "From: Alice <alice@example.com>",
  "To: Bob <bob@example.com>",
  "Reply-To: Reply Desk <reply@example.com>",
  "Subject: Hello from IMAP",
  "Message-ID: <hello@example.com>",
  "Date: Mon, 28 Dec 2026 10:00:00 +0800",
  "Content-Type: text/plain; charset=utf-8",
  "",
  "Hello there",
  "",
].join("\r\n");

test("SMTP settings need both a host and a sender; MAIL_FROM wins over SMTP_FROM", () => {
  assert.equal(smtpSettings({ SMTP_HOST: "smtp.example.com" }), null);
  assert.equal(smtpSettings({ MAIL_FROM: "site@example.com" }), null);
  assert.equal(localMailReady({ SMTP_HOST: "smtp.example.com" }), false);

  assert.deepEqual(
    smtpSettings({
      SMTP_HOST: " smtp.example.com ",
      SMTP_PORT: "2525",
      SMTP_SECURE: "1",
      SMTP_USER: "user@example.com",
      SMTP_PASS: "secret",
      SMTP_FROM: "legacy@example.com",
      MAIL_FROM: "site@example.com",
    }),
    {
      host: "smtp.example.com",
      port: 2525,
      secure: true,
      user: "user@example.com",
      pass: "secret",
      from: "site@example.com",
    }
  );
  assert.equal(localMailReady({ SMTP_HOST: "smtp.example.com", MAIL_FROM: "site@example.com" }), true);
});

test("IMAP settings default to implicit TLS on 993 and reuse the SMTP credentials when their own are blank", () => {
  assert.equal(imapSettings({}), null);
  assert.equal(imapReady({}), false);

  assert.deepEqual(imapSettings({ IMAP_HOST: "imap.example.com" }), {
    host: "imap.example.com",
    port: 993,
    secure: true,
    user: "",
    pass: "",
  });
  assert.deepEqual(
    imapSettings({
      IMAP_HOST: "imap.example.com",
      SMTP_USER: "shared@example.com",
      SMTP_PASS: "shared-secret",
    }),
    {
      host: "imap.example.com",
      port: 993,
      secure: true,
      user: "shared@example.com",
      pass: "shared-secret",
    }
  );
  assert.deepEqual(
    imapSettings({
      IMAP_HOST: "imap.example.com",
      IMAP_PORT: "143",
      IMAP_SECURE: "0",
      IMAP_USER: "own@example.com",
      IMAP_PASS: "own-secret",
      SMTP_USER: "shared@example.com",
      SMTP_PASS: "shared-secret",
    }),
    {
      host: "imap.example.com",
      port: 143,
      secure: false,
      user: "own@example.com",
      pass: "own-secret",
    }
  );
  assert.equal(imapReady({ IMAP_HOST: "imap.example.com" }), true);
});

test("send() uses the configured SMTP transport and default sender; the transport is created only when it is needed", async (t) => {
  const created = [];
  const sent = [];
  t.mock.method(nodemailer, "createTransport", (options) => {
    created.push(options);
    return { sendMail: async (message) => (sent.push(message), { messageId: "test" }) };
  });

  const client = createMailClient({
    SMTP_HOST: "smtp.example.com",
    SMTP_PORT: "587",
    SMTP_SECURE: "0",
    SMTP_USER: "user@example.com",
    SMTP_PASS: "secret",
    MAIL_FROM: "site@example.com",
  });
  assert.deepEqual(created, []);

  await client.send({
    to: "reader@example.com",
    subject: "Hi",
    text: "Hello",
    html: "<p>Hello</p>",
    replyTo: "reply@example.com",
    headers: { "List-Unsubscribe": "<https://example.com/unsubscribe>" },
  });
  assert.equal(created.length, 1);
  assert.deepEqual(created[0], {
    host: "smtp.example.com",
    port: 587,
    secure: false,
    auth: { user: "user@example.com", pass: "secret" },
  });
  assert.equal(sent[0].from, "site@example.com");
  assert.equal(sent[0].to, "reader@example.com");
  assert.equal(sent[0].replyTo, "reply@example.com");
  assert.equal(sent[0].headers["List-Unsubscribe"], "<https://example.com/unsubscribe>");

  await client.send({ to: "other@example.com", subject: "Again", text: "Again" });
  assert.equal(created.length, 1, "one client reuses its SMTP transport");
});

test("send() rejects with mail_unavailable when there is no complete SMTP configuration", async () => {
  const client = createMailClient({ SMTP_HOST: "smtp.example.com" });
  assert.equal(client.smtpReady, false);
  await assert.rejects(
    () => client.send({ to: "a@b.example", subject: "Hi", text: "Hi" }),
    (error) => error.code === "mail_unavailable"
  );
  await assert.rejects(() => client.listMailboxes(), (error) => error.code === "imap_unavailable");
});

test("mailSummary exposes the common IMAP envelope fields without a body", () => {
  const summary = mailSummary({
    uid: 42,
    seq: 7,
    size: 1234,
    internalDate: new Date("2026-12-28T02:00:00.000Z"),
    flags: new Set(["\\Seen", "\\Flagged"]),
    envelope: {
      subject: "Subject",
      messageId: "<id@example.com>",
      inReplyTo: "<parent@example.com>",
      date: new Date("2026-12-28T02:00:00.000Z"),
      from: [{ name: "Alice", address: "alice@example.com" }],
      to: [{ name: "", address: "bob@example.com" }],
      cc: [{ name: "Carol", address: "carol@example.com" }],
    },
  });
  assert.deepEqual(summary, {
    uid: 42,
    seq: 7,
    subject: "Subject",
    from: [{ name: "Alice", address: "alice@example.com" }],
    to: [{ name: "", address: "bob@example.com" }],
    cc: [{ name: "Carol", address: "carol@example.com" }],
    messageId: "<id@example.com>",
    inReplyTo: "<parent@example.com>",
    date: "2026-12-28T02:00:00.000Z",
    size: 1234,
    flags: ["\\Seen", "\\Flagged"],
    seen: true,
  });
});

function fakeImap(mailboxMessages) {
  const calls = [];
  const factory = (settings) => {
    calls.push({ type: "created", settings });
    return {
      async connect() {
        calls.push({ type: "connect" });
      },
      async logout() {
        calls.push({ type: "logout" });
      },
      async list() {
        return [
          {
            path: "INBOX",
            name: "INBOX",
            delimiter: ".",
            specialUse: undefined,
            subscribed: true,
            flags: new Set(["\\HasNoChildren"]),
          },
        ];
      },
      async getMailboxLock(path, options) {
        calls.push({ type: "lock", path, options });
        return { release: () => calls.push({ type: "release" }) };
      },
      async search(query, options) {
        calls.push({ type: "search", query, options });
        return mailboxMessages.map((message) => message.uid);
      },
      async fetchAll(uids, query, options) {
        calls.push({ type: "fetchAll", uids, query, options });
        return mailboxMessages.filter((message) => uids.includes(message.uid));
      },
      async fetchOne(uid, query, options) {
        calls.push({ type: "fetchOne", uid, query, options });
        return mailboxMessages.find((message) => String(message.uid) === String(uid)) || false;
      },
      async messageFlagsAdd(range, flags, options) {
        calls.push({ type: "flagsAdd", range, flags, options });
        return true;
      },
      async messageFlagsRemove(range, flags, options) {
        calls.push({ type: "flagsRemove", range, flags, options });
        return true;
      },
    };
  };
  return { factory, calls };
}

const mailboxMessages = [
  {
    uid: 3,
    seq: 3,
    size: 10,
    internalDate: "2026-12-28T03:00:00.000Z",
    flags: new Set(),
    envelope: { subject: "Third", from: [], to: [], cc: [] },
  },
  {
    uid: 2,
    seq: 2,
    size: 20,
    internalDate: "2026-12-28T02:00:00.000Z",
    flags: new Set(["\\Seen"]),
    envelope: { subject: "Second", from: [], to: [], cc: [] },
  },
  {
    uid: 1,
    seq: 1,
    size: 30,
    internalDate: "2026-12-28T01:00:00.000Z",
    flags: new Set(["\\Seen"]),
    envelope: { subject: "First", from: [], to: [], cc: [] },
  },
];

test("listMailboxes and listMessages use IMAP read-only and return newest UIDs first", async () => {
  const fake = fakeImap(mailboxMessages);
  const client = createMailClient({ IMAP_HOST: "imap.example.com", IMAP_USER: "u", IMAP_PASS: "p" }, { imapFactory: fake.factory });
  assert.equal(client.imapReady, true);

  assert.deepEqual(await client.listMailboxes(), [
    {
      path: "INBOX",
      name: "INBOX",
      delimiter: ".",
      specialUse: null,
      subscribed: true,
      flags: ["\\HasNoChildren"],
    },
  ]);

  const messages = await client.listMessages({ limit: 2 });
  assert.deepEqual(messages.map((message) => message.uid), [3, 2]);
  assert.equal(messages[0].subject, "Third");
  assert.equal(messages[0].seen, false);
  assert.equal(messages[1].seen, true);
  assert.equal("text" in messages[0], false);

  const search = fake.calls.find((call) => call.type === "search");
  assert.deepEqual(search.query, { all: true });
  assert.deepEqual(search.options, { uid: true });
  const lock = fake.calls.find((call) => call.type === "lock");
  assert.deepEqual(lock.options, { readOnly: true });
  const fetch = fake.calls.find((call) => call.type === "fetchAll");
  assert.deepEqual(fetch.uids, [2, 3]);
  assert.deepEqual(fetch.options, { uid: true });
  assert.ok(fake.calls.some((call) => call.type === "release"));
  assert.equal(fake.calls.at(-1).type, "logout");
});

test("unreadOnly asks the server for unseen mail, and readMessage parses the body without marking it seen by default", async () => {
  const fake = fakeImap([
    {
      ...mailboxMessages[0],
      source: Buffer.from(RAW_MAIL),
      envelope: {
        subject: "Hello from IMAP",
        messageId: "<hello@example.com>",
        from: [{ name: "Alice", address: "alice@example.com" }],
        to: [{ name: "Bob", address: "bob@example.com" }],
      },
    },
  ]);
  const client = createMailClient({ IMAP_HOST: "imap.example.com" }, { imapFactory: fake.factory });

  await client.listMessages({ unreadOnly: true, limit: 1 });
  assert.deepEqual(fake.calls.find((call) => call.type === "search").query, { seen: false });

  const message = await client.readMessage(3);
  assert.equal(message.subject, "Hello from IMAP");
  assert.equal(message.text, "Hello there\n");
  assert.equal(message.html, "");
  assert.equal(message.replyTo[0].address, "reply@example.com");
  assert.deepEqual(message.attachments, []);
  assert.ok(message.headerLines.some((line) => line.startsWith("Message-ID:")));
  assert.equal(fake.calls.some((call) => call.type === "flagsAdd"), false);
  assert.ok(fake.calls.some((call) => call.type === "lock" && call.options.readOnly === true));

  await client.readMessage(3, { markSeen: true });
  const flag = fake.calls.find((call) => call.type === "flagsAdd");
  assert.deepEqual(flag.range, [3]);
  assert.deepEqual(flag.flags, ["\\Seen"]);
  assert.deepEqual(flag.options, { uid: true });
});

test("markSeen opens the mailbox writable and toggles the Seen flag", async () => {
  const fake = fakeImap(mailboxMessages);
  const client = createMailClient({ IMAP_HOST: "imap.example.com" }, { imapFactory: fake.factory });
  await client.markSeen(2, { seen: false });
  assert.deepEqual(fake.calls.find((call) => call.type === "lock").options, { readOnly: false });
  assert.deepEqual(fake.calls.find((call) => call.type === "flagsRemove").flags, ["\\Seen"]);
});

test("a missing message reads as null and malformed UIDs never reach the server", async () => {
  const fake = fakeImap(mailboxMessages);
  const client = createMailClient({ IMAP_HOST: "imap.example.com" }, { imapFactory: fake.factory });
  assert.equal(await client.readMessage(999), null);
  assert.throws(() => client.readMessage("abc"), /positive integer/);
  assert.throws(() => client.readMessage(0), /positive integer/);
});

test("verify reports the configured SMTP and IMAP checks without sending mail", async (t) => {
  t.mock.method(nodemailer, "createTransport", () => ({
    sendMail: async () => assert.fail("verify must not send"),
    verify: async () => true,
  }));
  const fake = fakeImap([]);
  const client = createMailClient(
    {
      SMTP_HOST: "smtp.example.com",
      MAIL_FROM: "site@example.com",
      IMAP_HOST: "imap.example.com",
    },
    { imapFactory: fake.factory }
  );
  assert.deepEqual(await client.verify(), { smtp: true, imap: true });
  assert.ok(fake.calls.some((call) => call.type === "connect"));
  assert.ok(fake.calls.some((call) => call.type === "logout"));
});
