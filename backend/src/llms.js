import { brandView, readProfileSync } from "./profile.js";
import { parseLocale } from "@knot/locale";

function line(value, fallback = "") {
  return String(value ?? "").replace(/\s+/g, " ").trim() || fallback;
}

// /llms.txt is the only machine-facing document. It states what this site is and
// how to submit by email; there is no token API and no account to register.
export function renderLlms({ profileFile, env = process.env, publicWebOrigin = "" } = {}) {
  const { site } = readProfileSync(profileFile);
  const brand = brandView(site);
  const name = brand.name || "Knot";
  const locale = parseLocale(site?.locale) || "zh-CN";
  const origin = line(publicWebOrigin || env.PUBLIC_WEB_ORIGIN || "", "").replace(/\/+$/, "");
  const mailbox = line(env.MAIL_FROM || env.SMTP_FROM || env.IMAP_USER || site?.contact || "", "");
  const contact = line(site?.contact || "", "");
  const english = locale === "en";
  const lines = [];
  lines.push(`# ${name}`);
  if (site?.tagline) lines.push("", `> ${line(site.tagline)}`);
  if (site?.intro) lines.push("", line(site.intro));
  lines.push("");
  lines.push(english ? "## What this site is" : "## 这个站点是什么");
  lines.push(
    "",
    english
      ? "A public, read-only collection of articles submitted by email and selected by an editor. Visitors can browse and subscribe by email. There are no user accounts and no token API."
      : "这是一个公开、只读的内容站。文章通过邮件投稿，经编辑筛选后发布；访客可以浏览并通过邮件订阅。站点没有用户账号，也没有令牌 API。"
  );
  if (origin) lines.push("", `${english ? "Website: " : "网站："}${origin}`);
  lines.push("");
  lines.push(english ? "## How to submit" : "## 如何投稿");
  if (mailbox) {
    lines.push("", english ? `Send one plain-text or HTML email to: ${mailbox}` : `请把邮件发送到：${mailbox}`);
  } else {
    lines.push("", english ? "The submission mailbox is not configured. Use the contact address below." : "投稿邮箱尚未配置，请使用下面的联系地址。");
  }
  lines.push(
    "",
    english
      ? "Put the article title in the subject and the complete article in the body. You may attach images and one supported document. One email is one submission. Use the email address you want credited; the sender name and address are stored as the article's byline. Do not send passwords, tokens or private credentials."
      : "主题写文章标题，正文写完整文章。可附图片和一份支持的文档。一封邮件就是一篇投稿。发件人名称和邮箱会作为文章署名保存。不要发送密码、令牌或私密凭据。",
    "",
    english
      ? "Every submission is reviewed. Accepted articles are published and receive a reply with a link; rejected or non-submission messages receive a reply explaining why. Private letters, invitations, advertising, automated messages and thread replies are not published."
      : "每封投稿都会审核。通过的稿件会公开，并收到带文章链接的回复；未采用或并非投稿的邮件也会收到说明原因的回信。私人信件、邀请函、广告、自动邮件和讨论串回复不会发布。"
  );
  if (contact) lines.push("", `${english ? "Contact: " : "联系："}${contact}`);
  lines.push("");
  return lines.join("\n");
}
