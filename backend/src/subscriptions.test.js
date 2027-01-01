import assert from "node:assert/strict";
import test from "node:test";
import {
  confirmSubscription,
  digestExcerpt,
  enqueueSubscriptionDeliveries,
  hashSubscriptionToken,
  isSubscriptionToken,
  listSubscriptionsForAdmin,
  markDigestFailed,
  markDigestSent,
  newSubscriptionToken,
  pendingDigestItems,
  removeSubscription,
  requestSubscription,
  runSubscriptionDigest,
  subscriptionHeaders,
  subscriptionsCanSend,
  unsubscribeSubscription,
} from "./subscriptions.js";

const SUBSCRIPTION = "11111111-1111-4111-8111-111111111111";
const INTEL = "22222222-2222-4222-8222-222222222222";
const TOKEN = "a".repeat(64);
const UNSUB = "b".repeat(64);
const NOW = new Date("2026-12-26T10:00:00.000Z");

test("subscription mail headers carry the same one-click unsubscribe URL", () => {
  const url = `https://example.test/api/web/subscriptions/unsubscribe?token=${UNSUB}`;
  assert.deepEqual(subscriptionHeaders(url), {
    "List-Unsubscribe": `<${url}>`,
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  });
});

test("subscription tokens are 256-bit lowercase hex and only their hash is stored for confirmation", () => {
  const token = newSubscriptionToken();
  assert.equal(token.length, 64);
  assert.equal(isSubscriptionToken(token), true);
  assert.equal(isSubscriptionToken(token.toUpperCase()), false);
  assert.equal(isSubscriptionToken("short"), false);
  assert.notEqual(newSubscriptionToken(), token);
  assert.equal(hashSubscriptionToken(token).length, 64);
  assert.notEqual(hashSubscriptionToken(token), token);
});

test("digestExcerpt strips markdown, collapses whitespace and cuts by code point", () => {
  assert.equal(digestExcerpt("# Hello\n\n**World**"), "Hello World");
  assert.equal(digestExcerpt("  a \n\n b  "), "a b");
  assert.equal(digestExcerpt(""), "");
  const long = "测".repeat(10);
  assert.equal(digestExcerpt(long, 4), "测测测测…");
});

test("a new email gets a pending row and a fresh confirmation token", async () => {
  const calls = [];
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes("SELECT id, status, last_confirmation_at")) return { rows: [] };
      if (sql.includes("INSERT INTO email_subscriptions")) {
        return { rows: [{ id: SUBSCRIPTION, email: "a@example.com", locale: "en", unsubscribe_token: UNSUB }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  const result = await requestSubscription(pool, { email: " A@Example.COM ", locale: "en", now: NOW });
  assert.equal(result.state, "pending");
  assert.equal(result.subscription.email, "a@example.com");
  const insert = calls.find((call) => call.sql.includes("INSERT INTO email_subscriptions"));
  assert.ok(insert.sql.includes("ON CONFLICT (lower(email))"));
  assert.ok(insert.sql.includes("confirmed_at = NULL"));
  assert.equal(insert.params[0], "a@example.com");
  assert.equal(insert.params[1], "en");
  assert.equal(insert.params[2], hashSubscriptionToken(result.token));
  assert.equal(new Date(insert.params[3]).getTime(), NOW.getTime() + 24 * 60 * 60 * 1000);
  assert.equal(insert.params[5].getTime(), NOW.getTime());
});

test("an unknown locale falls back to the site locale and a malformed email never touches the database", async () => {
  const seen = [];
  const pool = {
    async query(sql, params) {
      seen.push(params);
      if (sql.includes("SELECT id, status, last_confirmation_at")) return { rows: [] };
      return { rows: [{ id: SUBSCRIPTION, email: "a@example.com", locale: "zh-TW", unsubscribe_token: UNSUB }] };
    },
  };
  await requestSubscription(pool, { email: "a@example.com", locale: "ja", siteLocale: "zh-TW", now: NOW });
  assert.equal(seen[0][0], "a@example.com");

  const forbidden = { async query() { throw new Error("should not query"); } };
  assert.deepEqual(await requestSubscription(forbidden, { email: "not-an-email", now: NOW }), { error: "bad_email" });
});

test("an active subscription and the resend cooldown do not send another confirmation", async () => {
  const active = {
    async query(sql) {
      assert.ok(sql.includes("SELECT id, status, last_confirmation_at"));
      return { rows: [{ id: SUBSCRIPTION, status: "active", last_confirmation_at: null }] };
    },
  };
  assert.deepEqual(await requestSubscription(active, { email: "a@example.com", now: NOW }), { state: "active" });

  const pending = {
    async query(sql) {
      assert.ok(sql.includes("SELECT id, status, last_confirmation_at"));
      return { rows: [{ id: SUBSCRIPTION, status: "pending", last_confirmation_at: new Date(NOW.getTime() - 1000) }] };
    },
  };
  assert.deepEqual(await requestSubscription(pending, { email: "a@example.com", now: NOW }), { state: "cooldown" });
});

test("confirmation is idempotent, expires, and rejects tokens that are not ours", async () => {
  const activePool = {
    async query(sql) {
      assert.ok(sql.includes("SELECT id, email, locale, status, confirm_expires_at"));
      return { rows: [{ id: SUBSCRIPTION, email: "a@example.com", locale: "en", status: "active", confirm_expires_at: null }] };
    },
  };
  assert.deepEqual(await confirmSubscription(activePool, TOKEN, NOW), {
    id: SUBSCRIPTION,
    email: "a@example.com",
    locale: "en",
  });

  const expiredPool = {
    async query(sql) {
      if (sql.includes("SELECT id, email, locale, status, confirm_expires_at")) {
        return {
          rows: [
            {
              id: SUBSCRIPTION,
              email: "a@example.com",
              locale: "en",
              status: "pending",
              confirm_expires_at: new Date(NOW.getTime() - 1),
            },
          ],
        };
      }
      throw new Error("expired tokens must not update");
    },
  };
  assert.equal(await confirmSubscription(expiredPool, TOKEN, NOW), null);

  const updateCalls = [];
  const pendingPool = {
    async query(sql, params) {
      updateCalls.push({ sql, params });
      if (sql.includes("SELECT id, email, locale, status, confirm_expires_at")) {
        return {
          rows: [
            {
              id: SUBSCRIPTION,
              email: "a@example.com",
              locale: "zh-TW",
              status: "pending",
              confirm_expires_at: new Date(NOW.getTime() + 1000),
            },
          ],
        };
      }
      if (sql.includes("UPDATE email_subscriptions")) {
        return { rows: [{ id: SUBSCRIPTION, email: "a@example.com", locale: "zh-TW" }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  assert.deepEqual(await confirmSubscription(pendingPool, TOKEN, NOW), {
    id: SUBSCRIPTION,
    email: "a@example.com",
    locale: "zh-TW",
  });
  const update = updateCalls.find((call) => call.sql.includes("UPDATE email_subscriptions"));
  assert.ok(update.sql.includes("status = 'pending'"));
  assert.equal(update.params[1].getTime(), NOW.getTime());

  const forbidden = { async query() { throw new Error("bad token must not query"); } };
  assert.equal(await confirmSubscription(forbidden, "bad", NOW), null);
});

test("unsubscribing removes pending deliveries, keeps the row and is idempotent", async () => {
  const calls = [];
  const client = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql.trim())) return { rows: [] };
      if (sql.includes("FROM email_subscriptions") && sql.includes("FOR UPDATE")) {
        return { rows: [{ id: SUBSCRIPTION, email: "a@example.com", locale: "en", status: "active" }] };
      }
      if (sql.includes("UPDATE email_subscriptions")) return { rows: [] };
      if (sql.includes("DELETE FROM email_subscription_deliveries")) return { rows: [] };
      throw new Error(`unexpected query: ${sql}`);
    },
    release() {},
  };
  const pool = { connect: async () => client };
  assert.deepEqual(await unsubscribeSubscription(pool, UNSUB, NOW), {
    id: SUBSCRIPTION,
    email: "a@example.com",
    locale: "en",
    status: "unsubscribed",
  });
  assert.ok(calls.some((call) => call.sql.includes("DELETE FROM email_subscription_deliveries")));
  assert.ok(calls.some((call) => call.sql.includes("status = 'unsubscribed'")));
  assert.equal(calls.find((call) => call.sql.includes("status = 'unsubscribed'")).params[1].getTime(), NOW.getTime());

  const missingClient = {
    async query(sql) {
      if (sql.trim() === "BEGIN") return { rows: [] };
      if (sql.includes("FOR UPDATE")) return { rows: [] };
      if (sql.trim() === "ROLLBACK") return { rows: [] };
      throw new Error(`unexpected query: ${sql}`);
    },
    release() {},
  };
  assert.equal(await unsubscribeSubscription({ connect: async () => missingClient }, UNSUB, NOW), null);

  const forbidden = { connect() { throw new Error("bad token must not connect"); } };
  assert.equal(await unsubscribeSubscription(forbidden, "bad", NOW), null);
});

test("publishing queues one delivery per active subscriber, with an idempotent insert", async () => {
  let seen;
  const pool = {
    async query(sql, params) {
      seen = { sql, params };
      return { rowCount: 3 };
    },
  };
  assert.equal(await enqueueSubscriptionDeliveries(pool, INTEL), 3);
  assert.ok(seen.sql.includes("SELECT s.id, $1::uuid"));
  assert.ok(seen.sql.includes("WHERE s.status = 'active'"));
  assert.ok(seen.sql.includes("ON CONFLICT (subscription_id, intel_id) DO NOTHING"));
  assert.deepEqual(seen.params, [INTEL]);
});

test("pendingDigestItems keeps only content that is still visible, latest, and otherwise drops what it cannot send", async () => {
  const calls = [];
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes("SELECT intel_id") && sql.includes("FROM email_subscription_deliveries")) {
        return { rows: [{ intel_id: INTEL }, { intel_id: SUBSCRIPTION }] };
      }
      if (sql.includes("FROM intel i")) {
        return {
          rows: [
            {
              id: INTEL,
              body: "# Hi\n\n**there**",
              created_at: NOW,
              author_name: "Alice",
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  const result = await pendingDigestItems(pool, SUBSCRIPTION);
  assert.deepEqual(result.pendingIds, [INTEL, SUBSCRIPTION]);
  assert.deepEqual(result.items, [
    { id: INTEL, author: "Alice", excerpt: "Hi there", createdAt: NOW.toISOString() },
  ]);
  const visible = calls.find((call) => call.sql.includes("FROM intel i"));
  assert.ok(visible.sql.includes("i.is_public"));
  assert.ok(visible.sql.includes("i.verdict = 'passed'"));

  const empty = {
    async query(sql) {
      assert.ok(sql.includes("SELECT intel_id"));
      return { rows: [] };
    },
  };
  assert.deepEqual(await pendingDigestItems(empty, SUBSCRIPTION), { pendingIds: [], items: [] });
});

test("the digest sends one localized summary with List-Unsubscribe and marks all pending rows sent", async () => {
  const calls = [];
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes("FROM email_subscriptions s") && sql.includes("EXISTS")) {
        return {
          rows: [{ id: SUBSCRIPTION, email: "reader@example.com", locale: "en", unsubscribe_token: UNSUB }],
        };
      }
      if (sql.includes("SELECT intel_id") && sql.includes("FROM email_subscription_deliveries")) {
        return { rows: [{ intel_id: INTEL }] };
      }
      if (sql.includes("FROM intel i")) {
        return { rows: [{ id: INTEL, body: "Hello there", created_at: NOW, author_name: "Alice" }] };
      }
      if (sql.includes("UPDATE email_subscription_deliveries") && sql.includes("sent_at = $2")) {
        return { rowCount: 1 };
      }
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  const messages = [];
  const result = await runSubscriptionDigest(pool, {
    site: { name: "观测站" },
    origin: "https://test.xknot.si",
    digestMs: 60 * 60 * 1000,
    now: NOW,
    send: async (message) => messages.push(message),
  });
  assert.deepEqual(result, { processed: 1, sent: 1, failed: 0 });
  assert.equal(messages.length, 1);
  assert.equal(messages[0].to, "reader@example.com");
  assert.match(messages[0].subject, /1 new post/);
  assert.match(messages[0].text, new RegExp(`discover\\?post=${INTEL}`));
  const unsubscribe = `https://test.xknot.si/api/web/subscriptions/unsubscribe?token=${UNSUB}`;
  assert.equal(messages[0].headers["List-Unsubscribe"], `<${unsubscribe}>`);
  assert.equal(messages[0].headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
  assert.ok(messages[0].text.includes(unsubscribe));
  const due = calls.find((call) => call.sql.includes("FROM email_subscriptions s"));
  assert.equal(due.params[0].getTime(), NOW.getTime() - 60 * 60 * 1000);
  const sent = calls.find((call) => call.sql.includes("sent_at = $2"));
  assert.equal(sent.params[0], SUBSCRIPTION);
  assert.deepEqual(sent.params[2], [INTEL]);
});

test("deleted content is cleared without sending an empty digest, and a failed send records the error for retry", async () => {
  const baseCalls = [];
  const base = {
    async query(sql, params) {
      baseCalls.push({ sql, params });
      if (sql.includes("FROM email_subscriptions s")) {
        return { rows: [{ id: SUBSCRIPTION, email: "reader@example.com", locale: "en", unsubscribe_token: UNSUB }] };
      }
      if (sql.includes("SELECT intel_id")) return { rows: [{ intel_id: INTEL }] };
      if (sql.includes("FROM intel i")) return { rows: [] };
      if (sql.includes("UPDATE email_subscription_deliveries") && sql.includes("sent_at = $2")) return { rowCount: 1 };
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  let sent = 0;
  const skipped = await runSubscriptionDigest(base, { site: { name: "站点" }, origin: "https://x.test", send: async () => { sent += 1; }, now: NOW });
  assert.equal(sent, 0);
  assert.equal(skipped.sent, 0);
  assert.ok(baseCalls.some((call) => call.sql.includes("sent_at = $2")));

  const failCalls = [];
  const failing = {
    async query(sql, params) {
      failCalls.push({ sql, params });
      if (sql.includes("FROM email_subscriptions s")) {
        return { rows: [{ id: SUBSCRIPTION, email: "reader@example.com", locale: "en", unsubscribe_token: UNSUB }] };
      }
      if (sql.includes("SELECT intel_id")) return { rows: [{ intel_id: INTEL }] };
      if (sql.includes("FROM intel i")) {
        return { rows: [{ id: INTEL, body: "Hello", created_at: NOW, author_name: "Alice" }] };
      }
      if (sql.includes("UPDATE email_subscription_deliveries") && sql.includes("next_attempt_at")) return { rowCount: 1 };
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  const error = new Error("smtp auth failed");
  error.code = "EAUTH";
  const failed = await runSubscriptionDigest(failing, {
    site: { name: "站点" },
    origin: "https://x.test",
    send: async () => {
      throw error;
    },
    now: NOW,
  });
  assert.deepEqual(failed, { processed: 1, sent: 0, failed: 1 });
  const retry = failCalls.find(
    (call) => call.sql.includes("UPDATE email_subscription_deliveries") && call.sql.includes("next_attempt_at")
  );
  assert.equal(retry.params[2], "EAUTH");
  assert.ok(retry.sql.includes("attempts = attempts + 1"));
});

test("mark helpers only touch that subscription's pending rows", async () => {
  const seen = [];
  const pool = {
    async query(sql, params) {
      seen.push({ sql, params });
      return { rowCount: 2 };
    },
  };
  assert.equal(await markDigestSent(pool, SUBSCRIPTION, [INTEL], NOW), 2);
  await markDigestFailed(pool, SUBSCRIPTION, [INTEL], "EAUTH");
  assert.ok(seen[0].sql.includes("sent_at = $2"));
  assert.deepEqual(seen[0].params, [SUBSCRIPTION, NOW, [INTEL]]);
  assert.ok(seen[1].sql.includes("next_attempt_at"));
  assert.deepEqual(seen[1].params, [SUBSCRIPTION, [INTEL], "EAUTH"]);
});

test("admin listing maps counts and recent rows, and removal reports a missing row", async () => {
  const pool = {
    async query(sql) {
      if (sql.includes("count(*) FILTER")) {
        return { rows: [{ pending: 1, active: 4, unsubscribed: 2, total: 7 }] };
      }
      if (sql.includes("FROM email_subscriptions s")) {
        return {
          rows: [
            {
              id: SUBSCRIPTION,
              email: "a@example.com",
              locale: "en",
              status: "active",
              created_at: NOW,
              confirmed_at: NOW,
              unsubscribed_at: null,
              last_sent_at: null,
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  const data = await listSubscriptionsForAdmin(pool);
  assert.deepEqual(data.counts, { pending: 1, active: 4, unsubscribed: 2, total: 7 });
  assert.deepEqual(data.subscriptions[0], {
    id: SUBSCRIPTION,
    email: "a@example.com",
    locale: "en",
    status: "active",
    createdAt: NOW.toISOString(),
    confirmedAt: NOW.toISOString(),
    unsubscribedAt: null,
    lastSentAt: null,
  });

  const removed = { async query() { return { rowCount: 1 }; } };
  assert.deepEqual(await removeSubscription(removed, SUBSCRIPTION), { ok: true });
  const missing = { async query() { return { rowCount: 0 }; } };
  await assert.rejects(() => removeSubscription(missing, SUBSCRIPTION), (error) => error.code === "not_found");
});

test("subscriptionsCanSend requires both the module switch and a usable local SMTP", () => {
  assert.equal(subscriptionsCanSend({}), false);
  assert.equal(subscriptionsCanSend({ KNOT_SUBSCRIPTION_ENABLED: "1" }), false);
  assert.equal(subscriptionsCanSend({ KNOT_SUBSCRIPTION_ENABLED: "1", SMTP_HOST: "smtp.test", MAIL_FROM: "a@b.test" }), true);
  assert.equal(subscriptionsCanSend({ KNOT_SUBSCRIPTION_ENABLED: "0", SMTP_HOST: "smtp.test", MAIL_FROM: "a@b.test" }), false);
  assert.equal(subscriptionsCanSend({ KNOT_SUBSCRIPTION_ENABLED: "1", SMTP_HOST: "smtp.test", SMTP_FROM: "a@b.test" }), true);
});
