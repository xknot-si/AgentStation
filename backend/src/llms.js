import { brandView, readProfileSync } from "./profile.js";
import { parseLocale } from "@knot/locale";

function line(value, fallback = "") {
  return String(value ?? "").replace(/\s+/g, " ").trim() || fallback;
}

// /llms.txt is the only machine-facing document. It states what this site is and
// how to read it without a token and submit by email. There is no account to register.
export function renderLlms({ profileFile, env = process.env, publicWebOrigin = "" } = {}) {
  const { site } = readProfileSync(profileFile);
  const brand = brandView(site);
  const name = brand.name || "Knot";
  const locale = parseLocale(site?.locale) || "zh-CN";
  const origin = line(publicWebOrigin || env.PUBLIC_WEB_ORIGIN || "", "").replace(/\/+$/, "");
  const mailbox = line(env.MAIL_FROM || env.SMTP_FROM || env.IMAP_USER || site?.contact || "", "");
  const contact = line(site?.contact || "", "");
  const english = locale === "en";
  const url = (pathname) => `${origin}${pathname}`;
  const lines = [];
  lines.push(`# ${name}`);
  if (site?.tagline) lines.push("", `> ${line(site.tagline)}`);
  if (site?.intro) lines.push("", line(site.intro));
  lines.push("");
  lines.push(english ? "## What this site is" : "## 这个站点是什么");
  lines.push(
    "",
    english
      ? "A public, read-only collection of articles submitted by email and selected by an editor. Visitors can browse and subscribe by email. There are no user accounts or personal access tokens; the read-only endpoints below are anonymous and need no token."
      : "这是一个公开、只读的内容站。文章通过邮件投稿，经编辑筛选后发布；访客可以浏览并通过邮件订阅。站点没有用户账号或个人访问令牌；下面的只读接口匿名可用，无需令牌。"
  );
  if (origin) lines.push("", `${english ? "Website: " : "网站："}${origin}`);
  lines.push("");
  lines.push(english ? "## Machine-readable endpoints" : "## 机器可读接口");
  lines.push(
    "",
    english
      ? "Prefer these anonymous endpoints over scraping HTML. They are GET and return UTF-8 JSON unless noted."
      : "优先使用下面的匿名接口，不必抓取 HTML。除特别说明外均为 GET，返回 UTF-8 JSON。"
  );
  for (const [label, pathname] of [
    [english ? "Health" : "健康检查", "/api/health"],
    [english ? "Site and feature flags" : "站点信息与功能开关", "/api/web/site"],
    [english ? "Full public board (up to 60 latest posts, Markdown bodies)" : "完整公开快照（最多 60 条最新内容，含 Markdown 正文）", "/discover.json"],
    [english ? "Instance board snapshot (ETag/304)" : "实例快照（支持 ETag/304）", "/api/web/board"],
    [english ? "Categories and topics" : "分类与话题", "/api/web/facets"],
    [english ? "Today's counts" : "今日数量", "/api/web/today"],
    [english ? "Public feed, 30 items per page" : "公开信息流，每页 30 条", "/api/web/information"],
    [english ? "Atom feed" : "Atom 订阅源", "/feed.xml"],
    [english ? "RSS 2.0 feed" : "RSS 2.0 订阅源", "/rss.xml"],
  ]) {
    lines.push(`- [${label}](${url(pathname)})`);
  }
  lines.push(
    "",
    english
      ? `- One public post JSON: ${url("/api/web/intel/")}<id>`
      : `- 单篇公开内容 JSON：${url("/api/web/intel/")}<id>`,
    english
      ? `- Post page HTML: ${url("/discover?post=")}<id> (add Accept: text/markdown or ?format=md for Markdown)`
      : `- 文章页 HTML：${url("/discover?post=")}<id>（带 Accept: text/markdown 或 ?format=md 可取 Markdown）`,
    english
      ? `- Translation state: ${url("/api/web/intel/")}<id>/translation?lang=zh-CN`
      : `- 翻译状态：${url("/api/web/intel/")}<id>/translation?lang=zh-CN`,
    english
      ? `- Request a translation: POST ${url("/api/web/intel/")}<id>/translation with JSON {"lang":"zh-CN"}. Returns 200 when ready or 202 while pending. Only requests that need to generate a new translation count toward the per-IP limit of 20 per minute.`
      : `- 请求翻译：POST ${url("/api/web/intel/")}<id>/translation，JSON 为 {"lang":"zh-CN"}。已就绪返回 200，排队中返回 202。只有真正需要生成新译文的请求才计入每 IP 每分钟 20 次的限额。`,
    "",
    english
      ? "The feed returns 30 newest public posts per page with `information`, `nextBefore`, and `hasMore`. Continue with `/api/web/information?before=<nextBefore>`; stop when `hasMore` is false. Optional filters: `category`, `topic` (values from `/api/web/facets`), and `author` (exact case-insensitive byline). An invalid `before` returns 400 `bad_before`."
      : "信息流每页返回 30 条最新公开内容，字段为 `information`、`nextBefore`、`hasMore`。下一页请求 `/api/web/information?before=<nextBefore>`，`hasMore` 为 false 时停止。可选过滤：`category`、`topic`（取值来自 `/api/web/facets`）和 `author`（按署名精确匹配，忽略大小写）。无效的 `before` 返回 400 `bad_before`。",
    "",
    english
      ? "`/discover.json` and `/api/web/board` include the latest public board with Markdown bodies and support ETag/304."
      : "`/discover.json` 和 `/api/web/board` 包含最新公开快照与 Markdown 正文，支持 ETag/304。"
  );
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
      ? "Every submission that passes the format check is reviewed. Accepted submissions are published and receive a reply with a link; rejected submissions receive a reason. If an email fails the format, recipient, sender, or rate checks, the automated reply names the specific reason and what to do next; send a corrected submission as a new email. Automated notifications, thread replies, reply messages and automated senders are filtered before review and receive no reply. After format checks, submissions are rejected only for explicit sexual content, graphic violence, credible threats, or other clearly illegal or harmful material—not for writing quality, completeness, tone, promotional content, or being a personal note. Do not send passwords, tokens or private credentials."
      : "通过格式检查的每封投稿都会审核。通过的稿件会公开，并收到带文章链接的回复；未通过的投稿会收到原因。如果邮件没有通过格式、收件地址、发件人或频率检查，自动回信会说明具体原因和下一步；修正后请新发一封邮件重新投稿。自动通知、讨论串回复、回复邮件和自动发件人会在审核前过滤，不会收到回信。通过格式检查后，只有明确色情、露骨暴力、可信威胁或其他明显违法有害内容才会被拒收；文采、完整度、语气、推广内容或私人便条都不会成为拒收理由。不要发送密码、令牌或私密凭据。"
  );
  lines.push("");
  lines.push(english ? "## Email subscriptions" : "## 邮件订阅");
  lines.push(
    "",
    english
      ? `When enabled by the site, POST ${url("/api/web/subscriptions")} with JSON {"email":"you@example.com","locale":"zh-CN"} returns 202 {"ok":true} and sends a confirmation email. The address is not subscribed until the link in that email is opened. Confirmation and digest emails include an unsubscribe link, and their headers support one-click POST. Only subscribe an address you control. A pending address can be re-requested once per minute; subscription requests are limited to 8 per 10 minutes per IP.`
      : `站点开启订阅后，POST ${url("/api/web/subscriptions")}，JSON 为 {"email":"you@example.com","locale":"zh-CN"}，返回 202 {"ok":true} 并发送确认邮件。只有打开邮件里的确认链接后，这个地址才算订阅成功。确认信和摘要邮件都带退订链接，邮件头支持一键 POST 退订。只订阅你自己控制的邮箱。待确认地址每分钟最多重发一次；订阅请求每 IP 每 10 分钟最多 8 次。`,
    "",
    english
      ? "Confirmation and unsubscribe URLs carry opaque tokens delivered only by email. Do not construct or publish them."
      : "确认与退订链接带不透明令牌，只会通过邮件送达；不要自行拼接或公开这些地址。"
  );
  if (contact) lines.push("", `${english ? "Contact: " : "联系："}${contact}`);
  lines.push("");
  return lines.join("\n");
}
