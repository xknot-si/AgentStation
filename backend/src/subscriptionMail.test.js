import assert from "node:assert/strict";
import test from "node:test";
import {
  SUBSCRIPTION_CONFIRM_TTL_HOURS,
  subscriptionConfirmMail,
  subscriptionDigestMail,
  subscriptionLandingPage,
} from "./subscriptionMail.js";

const TOKEN = "a".repeat(64);
const INTEL = "11111111-1111-4111-8111-111111111111";
const SITE = { name: "观测站", contact: "hello@example.test" };
const ORIGIN = "https://test.xknot.si";

test("the confirmation mail carries the link in both the text and HTML parts", () => {
  const unsubscribeUrl = `${ORIGIN}/api/web/subscriptions/unsubscribe?token=${TOKEN}`;
  const message = subscriptionConfirmMail({
    site: SITE,
    origin: ORIGIN,
    locale: "zh-CN",
    token: TOKEN,
    unsubscribeUrl,
  });
  const link = `${ORIGIN}/api/web/subscriptions/confirm?token=${TOKEN}`;
  assert.equal(message.subject, "确认订阅 观测站");
  assert.ok(message.text.includes(link));
  assert.ok(message.html.includes(`href="${link}"`));
  assert.ok(message.text.includes(unsubscribeUrl));
  assert.ok(message.html.includes(`href="${unsubscribeUrl}"`));
  assert.ok(message.text.includes("取消订阅"));
  assert.ok(message.text.includes(`${SUBSCRIPTION_CONFIRM_TTL_HOURS} 小时内有效`));
  assert.ok(message.text.includes("hello@example.test"));
});

test("every locale has its own subject and unsubscribe wording", () => {
  const en = subscriptionConfirmMail({ site: SITE, origin: ORIGIN, locale: "en", token: TOKEN });
  const tw = subscriptionConfirmMail({ site: SITE, origin: ORIGIN, locale: "zh-TW", token: TOKEN });
  assert.notEqual(en.subject, tw.subject);
  assert.match(en.subject, /Confirm/);
  assert.match(tw.text, /確認訂閱/);
  // Unknown locale falls back to the site default locale.
  const fallback = subscriptionConfirmMail({ site: SITE, origin: ORIGIN, locale: "ja", token: TOKEN });
  assert.match(fallback.subject, /确认订阅/);
});

test("site names and post text are escaped before they reach the HTML part", () => {
  const message = subscriptionDigestMail({
    site: { name: "<b>x</b>", contact: "a&b" },
    origin: ORIGIN,
    locale: "en",
    items: [{ id: INTEL, author: "<i>Alice</i>", excerpt: '<script>alert(1)</script>' }],
    unsubscribeUrl: `${ORIGIN}/api/web/subscriptions/unsubscribe?token=${TOKEN}`,
  });
  assert.ok(!message.html.includes("<script>alert(1)</script>"));
  assert.ok(message.html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(!message.html.includes("<i>Alice</i>"));
  assert.match(message.subject, /&lt;b&gt;x&lt;\/b&gt;|<b>x<\/b>/);
});

test("the digest lists linked posts, the more count, and a one-click unsubscribe link", () => {
  const unsubscribeUrl = `${ORIGIN}/api/web/subscriptions/unsubscribe?token=${TOKEN}`;
  const message = subscriptionDigestMail({
    site: SITE,
    origin: `${ORIGIN}/`,
    locale: "en",
    items: [
      { id: INTEL, author: "Alice", excerpt: "Hello **world**" },
      { id: "22222222-2222-4222-8222-222222222222", author: "", excerpt: "" },
    ],
    unsubscribeUrl,
    more: 3,
  });
  assert.equal(message.subject, "观测站: 2 new posts");
  assert.ok(message.text.includes(`${ORIGIN}/discover?post=${INTEL}`));
  assert.ok(message.text.includes(unsubscribeUrl));
  assert.ok(message.html.includes(unsubscribeUrl));
  assert.ok(message.text.includes("And 3 more new posts"));
  assert.ok(message.text.includes("(No text — open it to take a look.)"));
  assert.ok(!message.text.includes("undefined"));
});

test("the singular English subject uses one post", () => {
  const message = subscriptionDigestMail({
    site: SITE,
    origin: ORIGIN,
    locale: "en",
    items: [{ id: INTEL, author: "A", excerpt: "x" }],
    unsubscribeUrl: `${ORIGIN}/unsubscribe`,
  });
  assert.equal(message.subject, "观测站: 1 new post");
});

test("the landing page says which links worked and links back to the site", () => {
  const confirmed = subscriptionLandingPage({ kind: "confirmed", locale: "zh-CN", site: SITE, origin: ORIGIN });
  assert.ok(confirmed.includes("订阅已确认"));
  assert.ok(confirmed.includes(`href="${ORIGIN}/discover"`));
  assert.ok(confirmed.includes('name="referrer" content="no-referrer"'));
  const removed = subscriptionLandingPage({ kind: "unsubscribed", locale: "en", site: SITE, origin: ORIGIN });
  assert.ok(removed.includes("Unsubscribed"));
  const invalid = subscriptionLandingPage({ kind: "invalid", locale: "zh-TW", site: SITE, origin: ORIGIN });
  assert.ok(invalid.includes("連結無效或已過期"));
  const escaped = subscriptionLandingPage({
    kind: "confirmed",
    locale: "en",
    site: { name: '<img src=x onerror="alert(1)">' },
    origin: ORIGIN,
  });
  assert.ok(!escaped.includes('<img src=x'));
  assert.ok(escaped.includes("&lt;img"));
});
