// 邮件订阅的三种信：确认订阅、新内容摘要，以及点开链接后看到的落地页。
//
// 与登录密钥信的三条约定一致：纯文本必须自己站得住（有的通道不发 HTML）、
// 站点名与正文进 HTML 前先转义、每个链接都是站点对外地址拼出来的，不取请求的 Host。
// 摘要邮件还要带退订链接：邮件底部的链接与 List-Unsubscribe 头用同一枚令牌。

import { DEFAULT_SITE_LOCALE, parseLocale } from "@knot/locale";
import { LIMITS } from "./profile.js";

export const SUBSCRIPTION_CONFIRM_TTL_HOURS = 24;

const HTML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export function escapeSubscriptionHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]);
}

function singleLine(value, max) {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return text ? [...text].slice(0, max).join("") : "";
}

export function subscriptionOrigin(value) {
  const text = String(value || "").trim().replace(/\/+$/, "");
  return /^https?:\/\/[^\s]+$/i.test(text) ? text : "";
}

function mailSite(site, origin) {
  const source = site || {};
  return {
    name: singleLine(source.name, LIMITS.name) || "Knot",
    contact: singleLine(source.contact, LIMITS.contact),
    url: subscriptionOrigin(origin),
  };
}

const COPY = {
  "zh-CN": {
    confirm: {
      subject: (name) => `确认订阅 ${name}`,
      greeting: "你好，",
      intro: (name) => `请点击下面的链接，确认订阅 ${name} 的新内容邮件。`,
      action: "确认订阅",
      after: "确认后，站里有新内容时，你会收到一封摘要邮件。",
      ttl: `链接 ${SUBSCRIPTION_CONFIRM_TTL_HOURS} 小时内有效。`,
      ignore: "如果这不是你本人的操作，请忽略这封邮件，什么也不会发生。",
      unsubscribe: "取消订阅",
      siteLine: (name, url) => `站点：${name}${url ? `  ${url}` : ""}`,
      contact: (contact) => `需要帮助？联系 ${contact}`,
    },
    digest: {
      subject: (name, count) => `${name} 新内容 · ${count} 条`,
      intro: (name) => `${name} 有了新内容：`,
      author: (name) => `作者：${name}`,
      read: "查看这条内容",
      empty: "（没有文字，点开看看）",
      more: (count, name) => `还有 ${count} 条新内容，去 ${name} 看看。`,
      all: (name) => `打开 ${name} 看全部内容：`,
      reason: (name) => `你收到这封邮件，是因为这个邮箱订阅了 ${name} 的新内容邮件。`,
      unsubscribe: "退订",
      siteLine: (name, url) => `站点：${name}${url ? `  ${url}` : ""}`,
      contact: (contact) => `需要帮助？联系 ${contact}`,
    },
    page: {
      confirmed: {
        title: "订阅已确认",
        body: (name) => `已确认订阅 ${name} 的新内容邮件。站里有新内容时，你会收到一封摘要。`,
        back: "去发现页",
      },
      unsubscribed: {
        title: "已退订",
        body: (name) => `这个邮箱以后不会再收到 ${name} 的新内容邮件。`,
        back: "返回站点",
      },
      invalid: {
        title: "链接无效或已过期",
        body: () => "这枚链接无效或已经过期。回到站点重新留下邮箱即可。",
        back: "返回站点",
      },
    },
  },
  "zh-TW": {
    confirm: {
      subject: (name) => `確認訂閱 ${name}`,
      greeting: "你好，",
      intro: (name) => `請點擊下面的連結，確認訂閱 ${name} 的新內容郵件。`,
      action: "確認訂閱",
      after: "確認後，站點有新內容時，你會收到一封摘要郵件。",
      ttl: `連結 ${SUBSCRIPTION_CONFIRM_TTL_HOURS} 小時內有效。`,
      ignore: "如果這不是你本人的操作，請忽略這封郵件，什麼也不會發生。",
      unsubscribe: "取消訂閱",
      siteLine: (name, url) => `站點：${name}${url ? `  ${url}` : ""}`,
      contact: (contact) => `需要協助？聯絡 ${contact}`,
    },
    digest: {
      subject: (name, count) => `${name} 新內容 · ${count} 則`,
      intro: (name) => `${name} 有了新內容：`,
      author: (name) => `作者：${name}`,
      read: "查看這則內容",
      empty: "（沒有文字，點開看看）",
      more: (count, name) => `還有 ${count} 則新內容，去 ${name} 看看。`,
      all: (name) => `開啟 ${name} 看全部內容：`,
      reason: (name) => `你收到這封郵件，是因為這個郵箱訂閱了 ${name} 的新內容郵件。`,
      unsubscribe: "退訂",
      siteLine: (name, url) => `站點：${name}${url ? `  ${url}` : ""}`,
      contact: (contact) => `需要協助？聯絡 ${contact}`,
    },
    page: {
      confirmed: {
        title: "訂閱已確認",
        body: (name) => `已確認訂閱 ${name} 的新內容郵件。站點有新內容時，你會收到一封摘要。`,
        back: "去發現頁",
      },
      unsubscribed: {
        title: "已退訂",
        body: (name) => `這個郵箱以後不會再收到 ${name} 的新內容郵件。`,
        back: "返回站點",
      },
      invalid: {
        title: "連結無效或已過期",
        body: () => "這枚連結無效或已經過期。回到站點重新留下郵箱即可。",
        back: "返回站點",
      },
    },
  },
  en: {
    confirm: {
      subject: (name) => `Confirm your subscription to ${name}`,
      greeting: "Hello,",
      intro: (name) => `Please click the link below to confirm your subscription to updates from ${name}.`,
      action: "Confirm subscription",
      after: "Once confirmed, you will get one summary email whenever the site publishes new content.",
      ttl: `The link is valid for ${SUBSCRIPTION_CONFIRM_TTL_HOURS} hours.`,
      ignore: "If you did not request this, just ignore this email — nothing will change.",
      unsubscribe: "Unsubscribe",
      siteLine: (name, url) => `Site: ${name}${url ? `  ${url}` : ""}`,
      contact: (contact) => `Need help? Contact ${contact}`,
    },
    digest: {
      subject: (name, count) => `${name}: ${count} new post${count === 1 ? "" : "s"}`,
      intro: (name) => `New on ${name}:`,
      author: (name) => `By ${name}`,
      read: "Read this post",
      empty: "(No text — open it to take a look.)",
      more: (count, name) => `And ${count} more new post${count === 1 ? "" : "s"} — open ${name}.`,
      all: (name) => `See everything on ${name}:`,
      reason: (name) => `You are receiving this because this address subscribed to updates from ${name}.`,
      unsubscribe: "Unsubscribe",
      siteLine: (name, url) => `Site: ${name}${url ? `  ${url}` : ""}`,
      contact: (contact) => `Need help? Contact ${contact}`,
    },
    page: {
      confirmed: {
        title: "Subscription confirmed",
        body: (name) => `You are subscribed to updates from ${name}. You will get one summary email when the site publishes new content.`,
        back: "Open the feed",
      },
      unsubscribed: {
        title: "Unsubscribed",
        body: (name) => `This address will no longer receive updates from ${name}.`,
        back: "Back to the site",
      },
      invalid: {
        title: "This link is invalid or has expired",
        body: () => "The link is invalid or has expired. Go back to the site and enter your email again.",
        back: "Back to the site",
      },
    },
  },
};

function copyFor(locale) {
  return COPY[parseLocale(locale) || DEFAULT_SITE_LOCALE];
}

function signatureText(copy, site) {
  const lines = [copy.siteLine(site.name, site.url)];
  if (site.contact) lines.push(copy.contact(site.contact));
  return lines;
}

function footerHtml(copy, site) {
  return [
    `<p style="margin:0 0 4px;font-family:${EMAIL_FONT};font-size:12px;line-height:1.6;color:#8A8D91;">${escapeSubscriptionHtml(
      copy.siteLine(site.name, site.url)
    )}</p>`,
    site.contact
      ? `<p style="margin:0;font-family:${EMAIL_FONT};font-size:12px;line-height:1.6;color:#8A8D91;">${escapeSubscriptionHtml(
          copy.contact(site.contact)
        )}</p>`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}

const EMAIL_FONT = `-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,'PingFang SC','Microsoft YaHei',sans-serif`;

function mailHtml({ lang, title, body }) {
  return `<!doctype html>
<html lang="${escapeSubscriptionHtml(lang)}">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1" />
    <title>${escapeSubscriptionHtml(title)}</title>
  </head>
  <body style="margin:0;padding:0;background:#F0F2F5;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F0F2F5;padding:24px 12px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;">
            <tr>
              <td style="padding:0 4px 16px;">
                <span style="font-family:${EMAIL_FONT};font-size:22px;font-weight:700;color:#0866FF;">${escapeSubscriptionHtml(
                  title
                )}</span>
              </td>
            </tr>
            <tr>
              <td style="background:#FFFFFF;border:1px solid #E4E6EB;border-radius:12px;padding:32px;">
                ${body}
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
}

function confirmUrl(origin, token) {
  const base = subscriptionOrigin(origin);
  return base
    ? `${base}/api/web/subscriptions/confirm?token=${encodeURIComponent(token)}`
    : `/api/web/subscriptions/confirm?token=${encodeURIComponent(token)}`;
}

// 确认订阅信。返回 subject / text / html 三件套；正文里的链接与 HTML 里的是同一个。
// 退订链接用注册时就生成的退订令牌：确认之前想取消这次订阅也能一次完成。
export function subscriptionConfirmMail({ site, origin, locale, token, unsubscribeUrl = "" }) {
  const parts = mailSite(site, origin);
  const copy = copyFor(locale);
  const link = confirmUrl(origin, token);
  const signature = signatureText(copy.confirm, parts);
  const unsubscribe = String(unsubscribeUrl || "").trim();

  const text = [
    copy.confirm.greeting,
    "",
    copy.confirm.intro(parts.name),
    "",
    link,
    "",
    copy.confirm.after,
    copy.confirm.ttl,
    copy.confirm.ignore,
    ...(unsubscribe ? ["", copy.confirm.unsubscribe, unsubscribe] : []),
    "",
    ...signature,
  ].join("\n");

  const html = mailHtml({
    lang: locale,
    title: copy.confirm.subject(parts.name),
    body: [
      `<p style="margin:0 0 16px;font-family:${EMAIL_FONT};font-size:16px;line-height:1.7;color:#050505;">${escapeSubscriptionHtml(
        copy.confirm.greeting
      )}</p>`,
      `<p style="margin:0 0 24px;font-family:${EMAIL_FONT};font-size:16px;line-height:1.7;color:#050505;">${escapeSubscriptionHtml(
        copy.confirm.intro(parts.name)
      )}</p>`,
      `<p style="margin:0 0 24px;text-align:center;"><a href="${escapeSubscriptionHtml(
        link
      )}" style="display:inline-block;padding:12px 24px;border-radius:8px;background:#0866FF;color:#FFFFFF;font-family:${EMAIL_FONT};font-size:16px;font-weight:700;text-decoration:none;">${escapeSubscriptionHtml(
        copy.confirm.action
      )}</a></p>`,
      `<p style="margin:0 0 8px;font-family:${EMAIL_FONT};font-size:14px;line-height:1.7;color:#65676B;">${escapeSubscriptionHtml(
        copy.confirm.after
      )}</p>`,
      `<p style="margin:0 0 8px;font-family:${EMAIL_FONT};font-size:14px;line-height:1.7;color:#65676B;">${escapeSubscriptionHtml(
        copy.confirm.ttl
      )}</p>`,
      `<p style="margin:0;font-family:${EMAIL_FONT};font-size:14px;line-height:1.7;color:#65676B;">${escapeSubscriptionHtml(
        copy.confirm.ignore
      )}</p>`,
      unsubscribe
        ? `<p style="margin:16px 0 0;font-family:${EMAIL_FONT};font-size:12px;line-height:1.6;"><a href="${escapeSubscriptionHtml(
            unsubscribe
          )}" style="color:#8A8D91;">${escapeSubscriptionHtml(copy.confirm.unsubscribe)}</a></p>`
        : "",
      `<hr style="border:0;border-top:1px solid #E4E6EB;margin:24px 0 16px;" />`,
      footerHtml(copy.confirm, parts),
    ].join("\n"),
  });

  return { subject: copy.confirm.subject(parts.name), text, html };
}

// 新内容摘要。items 是已经按时间倒序、裁好摘要的一组 { id, author, excerpt }；
// more 是在本轮邮件的条数上限之外还剩下的可见条数（只报数，不附内容）。
export function subscriptionDigestMail({ site, origin, locale, items, unsubscribeUrl, more = 0 }) {
  const parts = mailSite(site, origin);
  const copy = copyFor(locale);
  const base = subscriptionOrigin(origin);
  const count = items.length;
  const postLink = (item) => `${base}/discover?post=${encodeURIComponent(String(item.id || ""))}`;
  const footer = signatureText(copy.digest, parts);

  const textBlocks = items.map((item) => {
    const lines = [];
    if (item.author) lines.push(copy.digest.author(item.author));
    lines.push(item.excerpt || copy.digest.empty);
    lines.push(postLink(item));
    return lines.join("\n");
  });
  if (more > 0) textBlocks.push(copy.digest.more(more, parts.name));

  const text = [
    copy.digest.intro(parts.name),
    "",
    ...textBlocks.flatMap((block) => [block, ""]),
    copy.digest.all(parts.name),
    base ? `${base}/discover` : "/discover",
    "",
    copy.digest.reason(parts.name),
    copy.digest.unsubscribe,
    unsubscribeUrl,
    "",
    ...footer,
  ].join("\n");

  const itemHtml = items
    .map((item) => {
      const link = postLink(item);
      return `<div style="padding:16px 0;border-top:1px solid #E4E6EB;">
        ${
          item.author
            ? `<p style="margin:0 0 4px;font-family:${EMAIL_FONT};font-size:13px;line-height:1.5;color:#65676B;">${escapeSubscriptionHtml(
                copy.digest.author(item.author)
              )}</p>`
            : ""
        }
        <p style="margin:0 0 8px;font-family:${EMAIL_FONT};font-size:16px;line-height:1.6;color:#050505;white-space:pre-wrap;">${escapeSubscriptionHtml(
          item.excerpt || copy.digest.empty
        )}</p>
        <p style="margin:0;"><a href="${escapeSubscriptionHtml(
          link
        )}" style="font-family:${EMAIL_FONT};font-size:14px;color:#0866FF;">${escapeSubscriptionHtml(copy.digest.read)}</a></p>
      </div>`;
    })
    .join("\n");

  const moreHtml =
    more > 0
      ? `<p style="margin:16px 0 0;font-family:${EMAIL_FONT};font-size:14px;line-height:1.7;color:#65676B;">${escapeSubscriptionHtml(
          copy.digest.more(more, parts.name)
        )}</p>`
      : "";

  const html = mailHtml({
    lang: locale,
    title: copy.digest.subject(parts.name, count),
    body: [
      `<p style="margin:0 0 8px;font-family:${EMAIL_FONT};font-size:18px;font-weight:700;line-height:1.5;color:#050505;">${escapeSubscriptionHtml(
        copy.digest.intro(parts.name)
      )}</p>`,
      itemHtml,
      moreHtml,
      `<p style="margin:24px 0 0;font-family:${EMAIL_FONT};font-size:14px;line-height:1.7;"><a href="${escapeSubscriptionHtml(
        `${base}/discover`
      )}" style="color:#0866FF;">${escapeSubscriptionHtml(copy.digest.all(parts.name))}</a></p>`,
      `<hr style="border:0;border-top:1px solid #E4E6EB;margin:24px 0 16px;" />`,
      `<p style="margin:0 0 8px;font-family:${EMAIL_FONT};font-size:12px;line-height:1.6;color:#8A8D91;">${escapeSubscriptionHtml(
        copy.digest.reason(parts.name)
      )}</p>`,
      `<p style="margin:0 0 12px;font-family:${EMAIL_FONT};font-size:12px;line-height:1.6;"><a href="${escapeSubscriptionHtml(
        unsubscribeUrl
      )}" style="color:#8A8D91;">${escapeSubscriptionHtml(copy.digest.unsubscribe)}</a></p>`,
      footerHtml(copy.digest, parts),
    ].join("\n"),
  });

  return { subject: copy.digest.subject(parts.name, count), text, html };
}

function pageHtml({ locale, title, body, backHref, backLabel }) {
  return `<!doctype html>
<html lang="${escapeSubscriptionHtml(locale)}">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1" />
    <meta name="referrer" content="no-referrer" />
    <meta name="robots" content="noindex,nofollow" />
    <title>${escapeSubscriptionHtml(title)}</title>
    <style>
      :root { color-scheme: light; }
      * { box-sizing: border-box; }
      body { margin: 0; padding: 2rem 1rem; background: #F0F2F5; color: #050505;
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, 'PingFang SC', 'Microsoft YaHei', sans-serif; }
      main { width: min(30rem, 100%); margin: 12vh auto 0; padding: 1.75rem; background: #fff;
        border: 1px solid #E4E6EB; border-radius: 12px; }
      h1 { margin: 0 0 0.75rem; font-size: 1.35rem; }
      p { margin: 0 0 1.25rem; color: #65676B; line-height: 1.65; }
      a { color: #0866FF; font-weight: 600; text-decoration: none; }
      a:hover { text-decoration: underline; }
    </style>
  </head>
  <body>
    <main>
      <h1>${escapeSubscriptionHtml(title)}</h1>
      <p>${escapeSubscriptionHtml(body)}</p>
      <a href="${escapeSubscriptionHtml(backHref)}">${escapeSubscriptionHtml(backLabel)}</a>
    </main>
  </body>
</html>`;
}

// 点开确认或退订链接后的落地页。kind 是 confirmed / unsubscribed / invalid。
export function subscriptionLandingPage({ kind, locale, site = null, origin = "" }) {
  const chosen = parseLocale(locale) || DEFAULT_SITE_LOCALE;
  const copy = COPY[chosen].page[kind] || COPY[chosen].page.invalid;
  const parts = mailSite(site, origin);
  const backHref = parts.url ? `${parts.url}/discover` : "/discover";
  return pageHtml({
    locale: chosen,
    title: copy.title,
    body: copy.body(parts.name),
    backHref,
    backLabel: copy.back,
  });
}
