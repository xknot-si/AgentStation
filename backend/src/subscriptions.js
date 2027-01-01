// 邮件订阅：匿名访客留下邮箱，经本人确认后，站点有新内容时收到一封摘要邮件。
//
// 状态都在 email_subscriptions 一行里：pending（等确认）→ active（已确认）→
// unsubscribed（已退订）。同一邮箱只有一行，重订要重新走确认。确认令牌只存哈希，
// 退订令牌是一条能力 URL（邮件里必须原样带上），所以存明文；两者都是 256 位随机数。
//
// 新内容摘要不即时发送：发布一条新的公开 post / fastpost 时，为当时已确认的订阅各排
// 一行 email_subscription_deliveries；后台每分钟看一次，到摘要间隔才把同期的行合成一封。
// 每行各自的 sent_at / attempts / next_attempt_at 记录投递与重试；退订时删掉未发送的行。
// 摘要在发送时还会再查一遍内容是否仍然公开（被拒、被删、被新版本取代的不再寄出）。

import { createHash, randomBytes } from "node:crypto";
import { toPlain } from "@knot/markdown";
import { DEFAULT_SITE_LOCALE, parseLocale } from "@knot/locale";
import { truthy } from "@knot/config";
import { createMailClient, localMailReady } from "./mailClient.js";
import { normalizeEmail } from "./emailAddress.js";
import {
  SUBSCRIPTION_CONFIRM_TTL_HOURS,
  subscriptionConfirmMail,
  subscriptionDigestMail,
} from "./subscriptionMail.js";

export const SUBSCRIPTION_TOKEN_RE = /^[0-9a-f]{64}$/;
export const SUBSCRIPTION_CONFIRM_TTL_MS = SUBSCRIPTION_CONFIRM_TTL_HOURS * 60 * 60 * 1000;
export const SUBSCRIPTION_COOLDOWN_MS = 60 * 1000;
export const SUBSCRIPTION_DIGEST_MAX_ITEMS = 12;
export const SUBSCRIPTION_DIGEST_FETCH_LIMIT = 200;
export const SUBSCRIPTION_DIGEST_EXCERPT_CHARS = 180;

function fail(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

export function newSubscriptionToken() {
  return randomBytes(32).toString("hex");
}

export function hashSubscriptionToken(token) {
  return createHash("sha256").update(String(token || "")).digest("hex");
}

export function isSubscriptionToken(value) {
  return SUBSCRIPTION_TOKEN_RE.test(String(value || ""));
}

export function subscriptionLocale(value, fallback = DEFAULT_SITE_LOCALE) {
  return parseLocale(value) || parseLocale(fallback) || DEFAULT_SITE_LOCALE;
}

// 发布时用它决定要不要给订阅者排队。模块开关打开、而且本机 SMTP 配好，
// 两样都在才排：没配 SMTP 时排下来的内容只会在队列里过期，等配好后再一次寄出旧闻。
export function subscriptionsCanSend(env = process.env) {
  return truthy(env.KNOT_SUBSCRIPTION_ENABLED) && localMailReady(env);
}

function mailUnavailable() {
  const error = new Error("mail_unavailable");
  error.code = "mail_unavailable";
  return error;
}

// 确认信只走本机 SMTP：不占登录密钥的委托发信额度，也能带上「退订」的邮件头。
export async function sendSubscriptionConfirmation({ to, locale, token, unsubscribeToken, site, origin }) {
  const mail = createMailClient();
  if (!mail.smtpReady) throw mailUnavailable();
  const unsubscribeUrl = unsubscribeToken ? subscriptionLink(origin, "unsubscribe", unsubscribeToken) : "";
  const message = subscriptionConfirmMail({ site, origin, locale, token, unsubscribeUrl });
  await mail.send({
    to,
    ...message,
    ...(unsubscribeUrl ? { headers: subscriptionHeaders(unsubscribeUrl) } : {}),
  });
}

function iso(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

// 把一段正文压成信里那一小段摘要。Markdown 先去标记，空白并成一个空格；
// 引号、HTML 由 mail 模板转义，这里不做二次处理。
export function digestExcerpt(body, max = SUBSCRIPTION_DIGEST_EXCERPT_CHARS) {
  const plain = String(toPlain(String(body || "")) || "")
    .replace(/\s+/g, " ")
    .trim();
  if (!plain) return "";
  const chars = [...plain];
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : plain;
}

function subscriptionLink(origin, pathname, token) {
  const base = String(origin || "").replace(/\/+$/, "");
  return `${base}/api/web/subscriptions/${pathname}?token=${encodeURIComponent(token)}`;
}

// 退订链接同时放进正文和邮件头：邮件客户端可以走 RFC 8058 的一键退订，
// 不依赖读者点开网页。
export function subscriptionHeaders(unsubscribeUrl) {
  return {
    "List-Unsubscribe": `<${unsubscribeUrl}>`,
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  };
}

/**
 * 收到一次订阅请求：校验邮箱，按状态决定是否需要再发确认信。
 *
 * 返回 { state }：
 *   active   —— 已是确认订阅，不发信；
 *   cooldown —— 还在 60 秒冷却内，不发信（对外与成功同样回答，避免被拿来试邮箱）；
 *   pending  —— 需要发确认信，另带 token / subscription。
 * 邮箱格式不对返回 { error: "bad_email" }。
 */
export async function requestSubscription(pool, { email, locale, siteLocale, now = new Date() } = {}) {
  const normalized = normalizeEmail(email);
  if (!normalized) return { error: "bad_email" };
  const chosen = subscriptionLocale(locale, siteLocale);

  const found = await pool.query(
    `SELECT id, status, last_confirmation_at
       FROM email_subscriptions
      WHERE lower(email) = lower($1)
      LIMIT 1`,
    [normalized]
  );
  const existing = found.rows[0];
  if (existing?.status === "active") return { state: "active" };
  if (existing?.status === "pending" && existing.last_confirmation_at) {
    const last = new Date(existing.last_confirmation_at).getTime();
    if (Number.isFinite(last) && now.getTime() - last < SUBSCRIPTION_COOLDOWN_MS) return { state: "cooldown" };
  }

  const token = newSubscriptionToken();
  const expiresAt = new Date(now.getTime() + SUBSCRIPTION_CONFIRM_TTL_MS);
  const unsubscribeToken = newSubscriptionToken();
  const { rows } = await pool.query(
    `INSERT INTO email_subscriptions
       (email, locale, status, confirm_token_hash, confirm_expires_at, unsubscribe_token,
        last_confirmation_at, updated_at)
     VALUES ($1, $2, 'pending', $3, $4, $5, $6, $6)
     ON CONFLICT (lower(email)) DO UPDATE SET
       locale = EXCLUDED.locale,
       status = 'pending',
       confirm_token_hash = EXCLUDED.confirm_token_hash,
       confirm_expires_at = EXCLUDED.confirm_expires_at,
       unsubscribe_token = COALESCE(email_subscriptions.unsubscribe_token, EXCLUDED.unsubscribe_token),
       last_confirmation_at = EXCLUDED.last_confirmation_at,
       updated_at = EXCLUDED.updated_at,
       confirmed_at = NULL,
       unsubscribed_at = NULL
     RETURNING id, email, locale, unsubscribe_token`,
    [normalized, chosen, hashSubscriptionToken(token), expiresAt, unsubscribeToken, now]
  );
  return { state: "pending", token, subscription: rows[0] };
}

/** 确认一枚订阅令牌。已经是确认状态时重复点同一个链接仍然成功（幂等）。 */
export async function confirmSubscription(pool, token, now = new Date()) {
  if (!isSubscriptionToken(token)) return null;
  const found = await pool.query(
    `SELECT id, email, locale, status, confirm_expires_at
       FROM email_subscriptions
      WHERE confirm_token_hash = $1
      LIMIT 1`,
    [hashSubscriptionToken(token)]
  );
  const row = found.rows[0];
  if (!row) return null;
  if (row.status === "active") return { id: row.id, email: row.email, locale: row.locale };
  if (row.status !== "pending" || !row.confirm_expires_at) return null;
  if (new Date(row.confirm_expires_at).getTime() <= now.getTime()) return null;

  const updated = await pool.query(
    `UPDATE email_subscriptions
        SET status = 'active', confirmed_at = $2, updated_at = $2
      WHERE id = $1 AND status = 'pending'
      RETURNING id, email, locale`,
    [row.id, now]
  );
  if (updated.rows[0]) return updated.rows[0];
  // 并发的第二个确认请求可能已经把它改成了 active：再读一次，不算失败。
  const again = await pool.query(
    `SELECT id, email, locale, status FROM email_subscriptions WHERE id = $1`,
    [row.id]
  );
  const latest = again.rows[0];
  return latest?.status === "active" ? { id: latest.id, email: latest.email, locale: latest.locale } : null;
}

/**
 * 退订。按退订令牌定位，不要求先确认；重复点同一个链接也成功。
 * 未发送的摘要在同一个事务里删掉：退订之后不再从队列里冒出来。
 */
export async function unsubscribeSubscription(pool, token, now = new Date()) {
  if (!isSubscriptionToken(token)) return null;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const found = await client.query(
      `SELECT id, email, locale, status
         FROM email_subscriptions
        WHERE unsubscribe_token = $1
        FOR UPDATE`,
      [token]
    );
    const row = found.rows[0];
    if (!row) {
      await client.query("ROLLBACK");
      return null;
    }
    if (row.status !== "unsubscribed") {
      await client.query(
        `UPDATE email_subscriptions
            SET status = 'unsubscribed', unsubscribed_at = COALESCE(unsubscribed_at, $2),
                updated_at = $2, confirm_token_hash = NULL, confirm_expires_at = NULL
          WHERE id = $1`,
        [row.id, now]
      );
      await client.query(
        `DELETE FROM email_subscription_deliveries WHERE subscription_id = $1 AND sent_at IS NULL`,
        [row.id]
      );
    }
    await client.query("COMMIT");
    return { id: row.id, email: row.email, locale: row.locale, status: "unsubscribed" };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/**
 * 发布一条新的公开 post / fastpost 之后调用：给此刻已经确认的订阅各排一行。
 * 修订版本不调用（同一条内容会再次打扰订阅者）；items 不进队列。
 */
export async function enqueueSubscriptionDeliveries(pool, intelId) {
  const { rowCount } = await pool.query(
    `INSERT INTO email_subscription_deliveries (subscription_id, intel_id)
     SELECT s.id, $1::uuid
       FROM email_subscriptions s
      WHERE s.status = 'active'
     ON CONFLICT (subscription_id, intel_id) DO NOTHING`,
    [intelId]
  );
  return rowCount || 0;
}

/** 后台一次要处理的订阅：有早于 cutoff 的待发内容，并且重试时间已到。 */
export async function listDueSubscriptions(pool, { before, limit = 25 } = {}) {
  const { rows } = await pool.query(
    `SELECT s.id, s.email, s.locale, s.unsubscribe_token
       FROM email_subscriptions s
      WHERE s.status = 'active'
        AND EXISTS (
          SELECT 1 FROM email_subscription_deliveries d
           WHERE d.subscription_id = s.id
             AND d.sent_at IS NULL
             AND d.created_at <= $1
             AND d.next_attempt_at <= now()
        )
      ORDER BY s.id
      LIMIT $2`,
    [before, limit]
  );
  return rows;
}

/**
 * 一个订阅当前所有待发内容和其中仍可寄出的那一部分。
 * 返回 { pendingIds, items }：items 按发布时间倒序，带作者与 id；看不到的内容
 * 只在 pendingIds 里（要标成已处理，不挡住后面的投递）。
 */
export async function pendingDigestItems(pool, subscriptionId, limit = SUBSCRIPTION_DIGEST_FETCH_LIMIT) {
  const pending = await pool.query(
    `SELECT intel_id
       FROM email_subscription_deliveries
      WHERE subscription_id = $1 AND sent_at IS NULL
      ORDER BY created_at ASC
      LIMIT $2`,
    [subscriptionId, limit]
  );
  const pendingIds = pending.rows.map((row) => row.intel_id);
  if (!pendingIds.length) return { pendingIds: [], items: [] };

  const visible = await pool.query(
    `SELECT i.id, i.body, i.created_at, i.author_name
       FROM intel i
      WHERE i.id = ANY($1::uuid[])
        AND i.is_public
        AND i.verdict = 'passed'
      ORDER BY i.created_at DESC, i.id DESC
      LIMIT $2`,
    [pendingIds, limit]
  );
  return {
    pendingIds,
    items: visible.rows.map((row) => ({
      id: row.id,
      author: row.author_name || "",
      excerpt: digestExcerpt(row.body),
      createdAt: iso(row.created_at),
    })),
  };
}

export async function markDigestSent(pool, subscriptionId, ids, now = new Date()) {
  if (!ids.length) return 0;
  const { rowCount } = await pool.query(
    `UPDATE email_subscription_deliveries
        SET sent_at = $2, attempts = attempts + 1, last_error = NULL
      WHERE subscription_id = $1 AND sent_at IS NULL AND intel_id = ANY($3::uuid[])`,
    [subscriptionId, now, ids]
  );
  return rowCount || 0;
}

export async function markDigestFailed(pool, subscriptionId, ids, code) {
  if (!ids.length) return;
  await pool.query(
    `UPDATE email_subscription_deliveries
        SET attempts = attempts + 1,
            last_error = $3,
            next_attempt_at = now() + make_interval(secs => LEAST(3600, 60 * POWER(2, LEAST(attempts, 6))))
      WHERE subscription_id = $1 AND sent_at IS NULL AND intel_id = ANY($2::uuid[])`,
    [subscriptionId, ids, String(code || "mail_failed").slice(0, 120)]
  );
}

function mailErrorMessage(error) {
  // 日志里只留错误码，不写收件地址与正文。
  return String(error?.code || error?.message || "mail_failed").slice(0, 120);
}

/**
 * 处理一轮到期的摘要。send 可注入（测试），默认走本机 SMTP。
 * 没有配好本机 SMTP 时直接跳过，不消耗队列，也不会把每一行都记成一次失败。
 */
export async function runSubscriptionDigest(
  pool,
  { site = null, origin = "", digestMs = 60 * 60 * 1000, limit = 25, send = null, now = new Date() } = {}
) {
  let mailer = send;
  if (!mailer) {
    const mail = createMailClient();
    if (!mail.smtpReady) return { processed: 0, sent: 0, failed: 0, skipped: "mail_unavailable" };
    mailer = (message) => mail.send(message);
  }

  const before = new Date(now.getTime() - Math.max(0, Number(digestMs) || 0));
  const subscriptions = await listDueSubscriptions(pool, { before, limit });
  let sent = 0;
  let failed = 0;

  for (const subscription of subscriptions) {
    const pending = await pendingDigestItems(pool, subscription.id);
    if (!pending.pendingIds.length) continue;
    if (!pending.items.length) {
      // 内容已经在终审被拒、被删，或已被新版本取代：只清队列，不寄一封空信。
      await markDigestSent(pool, subscription.id, pending.pendingIds, now);
      continue;
    }

    const items = pending.items.slice(0, SUBSCRIPTION_DIGEST_MAX_ITEMS);
    const more = pending.items.length - items.length;
    const unsubscribeUrl = subscriptionLink(origin, "unsubscribe", subscription.unsubscribe_token);
    const message = subscriptionDigestMail({
      site,
      origin,
      locale: subscription.locale,
      items,
      unsubscribeUrl,
      more,
    });
    try {
      await mailer({
        to: subscription.email,
        ...message,
        headers: subscriptionHeaders(unsubscribeUrl),
      });
      await markDigestSent(pool, subscription.id, pending.pendingIds, now);
      sent += 1;
    } catch (error) {
      await markDigestFailed(pool, subscription.id, pending.pendingIds, mailErrorMessage(error));
      failed += 1;
      console.error(`[mail] 新内容摘要没有寄出（${mailErrorMessage(error)}）`);
    }
  }

  return { processed: subscriptions.length, sent, failed };
}

/**
 * 启动摘要作业：每分钟看一次，把到了摘要间隔的待发内容合成一封。
 * 没有开启或没有本机 SMTP 时不跑（runSubscriptionDigest 会再判断一次 SMTP）。
 * 返回的对象只有 stop()，Timer 已 unref，不挡住进程退出。
 */
export function startSubscriptionDigest({
  pool,
  origin = "",
  site = () => null,
  digestMinutes = 60,
  intervalMs = 60_000,
  startupDelayMs = 60_000,
  enabled = true,
  send = null,
  log = (line) => console.log(line),
  errorLog = (line) => console.error(line),
} = {}) {
  if (!enabled) return null;
  const digestMs = Math.max(0, Number(digestMinutes) || 0) * 60_000;
  let running = false;
  let stopped = false;

  const tick = async () => {
    if (running || stopped) return;
    running = true;
    try {
      const result = await runSubscriptionDigest(pool, {
        site: typeof site === "function" ? site() : site,
        origin,
        digestMs,
        send,
      });
      if (result.sent || result.failed) {
        log(`邮件订阅摘要：发出 ${result.sent} 封，失败 ${result.failed} 封`);
      }
    } catch (error) {
      errorLog(`邮件订阅摘要作业出错（${mailErrorMessage(error)}）`);
    } finally {
      running = false;
    }
  };

  const first = setTimeout(tick, startupDelayMs);
  first.unref();
  const timer = setInterval(tick, intervalMs);
  timer.unref();

  return {
    stop() {
      stopped = true;
      clearTimeout(first);
      clearInterval(timer);
    },
  };
}

/** 管理端的一页订阅：总数、按状态计数，以及最近的邮箱。 */
export async function listSubscriptionsForAdmin(pool, { limit = 200 } = {}) {
  const [counts, rows] = await Promise.all([
    pool.query(
      `SELECT count(*) FILTER (WHERE status = 'pending')::int AS pending,
              count(*) FILTER (WHERE status = 'active')::int AS active,
              count(*) FILTER (WHERE status = 'unsubscribed')::int AS unsubscribed,
              count(*)::int AS total
         FROM email_subscriptions`
    ),
    pool.query(
      `SELECT s.id, s.email, s.locale, s.status, s.created_at, s.confirmed_at, s.unsubscribed_at,
              (SELECT max(d.sent_at) FROM email_subscription_deliveries d WHERE d.subscription_id = s.id) AS last_sent_at
         FROM email_subscriptions s
        ORDER BY s.created_at DESC, s.id DESC
        LIMIT $1`,
      [limit]
    ),
  ]);
  const count = counts.rows[0] || {};
  return {
    counts: {
      pending: Number(count.pending) || 0,
      active: Number(count.active) || 0,
      unsubscribed: Number(count.unsubscribed) || 0,
      total: Number(count.total) || 0,
    },
    subscriptions: rows.rows.map((row) => ({
      id: row.id,
      email: row.email,
      locale: row.locale,
      status: row.status,
      createdAt: iso(row.created_at),
      confirmedAt: iso(row.confirmed_at),
      unsubscribedAt: iso(row.unsubscribed_at),
      lastSentAt: iso(row.last_sent_at),
    })),
  };
}

export async function removeSubscription(pool, id) {
  const { rowCount } = await pool.query(`DELETE FROM email_subscriptions WHERE id = $1`, [id]);
  if (!rowCount) throw fail("not_found");
  return { ok: true };
}
