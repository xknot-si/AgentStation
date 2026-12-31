#!/usr/bin/env node
// 统一邮件客户端的命令行入口。
//
//   node backend/scripts/mail.mjs status [--check]
//   node backend/scripts/mail.mjs mailboxes
//   node backend/scripts/mail.mjs inbox [--mailbox INBOX] [--limit 20] [--unread]
//   node backend/scripts/mail.mjs read <uid> [--mailbox INBOX] [--mark-seen] [--attachment-content]
//   node backend/scripts/mail.mjs send --to a@b.test --subject 主题 --text 正文
//
// 读的是当前进程的环境变量（平台的 platform.env）。可以直接这样跑：
//   node --env-file=/path/to/platform.env backend/scripts/mail.mjs status --check
// 或先 set -a; source platform.env; set +a。

import { createMailClient, imapSettings, smtpSettings } from "../src/mailClient.js";

const argv = process.argv.slice(2);
const command = argv.shift();

function option(name, fallback = "") {
  const index = argv.indexOf(name);
  if (index < 0) return fallback;
  const value = argv[index + 1] || "";
  argv.splice(index, 2);
  return value;
}

function flag(name) {
  const index = argv.indexOf(name);
  if (index < 0) return false;
  argv.splice(index, 1);
  return true;
}

function usage() {
  console.error(
    [
      "用法：",
      "  mail.mjs status [--check]",
      "  mail.mjs mailboxes",
      "  mail.mjs inbox [--mailbox INBOX] [--limit 20] [--unread]",
      "  mail.mjs read <uid> [--mailbox INBOX] [--mark-seen] [--attachment-content]",
      "  mail.mjs send --to <地址> --subject <主题> [--text <正文>] [--html <正文>]",
    ].join("\n")
  );
  process.exitCode = 2;
}

function show(value) {
  console.log(JSON.stringify(value, null, 2));
}

function publicConfig() {
  const smtp = smtpSettings();
  const imap = imapSettings();
  return {
    smtp: smtp
      ? { host: smtp.host, port: smtp.port, secure: smtp.secure, user: smtp.user, from: smtp.from }
      : null,
    imap: imap
      ? { host: imap.host, port: imap.port, secure: imap.secure, user: imap.user }
      : null,
  };
}

try {
  if (!command) {
    usage();
  } else if (command === "status") {
    const check = flag("--check");
    show(publicConfig());
    if (check) show(await createMailClient().verify());
  } else if (command === "mailboxes") {
    show(await createMailClient().listMailboxes());
  } else if (command === "inbox") {
    const mailbox = option("--mailbox", "INBOX");
    const limit = Number(option("--limit", "20"));
    show(await createMailClient().listMessages({ mailbox, limit, unreadOnly: flag("--unread") }));
  } else if (command === "read") {
    const uid = argv.shift();
    if (!uid) throw new Error("缺少 uid");
    show(
      await createMailClient().readMessage(uid, {
        mailbox: option("--mailbox", "INBOX"),
        markSeen: flag("--mark-seen"),
        attachmentContent: flag("--attachment-content"),
      })
    );
  } else if (command === "send") {
    const to = option("--to");
    const subject = option("--subject");
    const text = option("--text");
    const html = option("--html");
    if (!to || !subject) throw new Error("send 需要 --to 和 --subject");
    const result = await createMailClient().send({ to, subject, text, html: html || undefined });
    show({ ok: true, messageId: result.messageId || null, accepted: result.accepted || null });
  } else {
    usage();
  }
} catch (error) {
  console.error(error?.code || error?.message || String(error));
  process.exitCode = 1;
}
