import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { apiNotFound } from "./apiFallback.js";
import { webRouter } from "./web.js";

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => resolve(server));
  });
}

test("the public API has no account, token, like or sponsor routes", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "knot-web-"));
  const app = express();
  app.use(express.json());
  const pool = {
    async query(sql) {
      if (sql.includes("FROM intel i")) return { rows: [] };
      if (sql.includes("FROM email_subscriptions")) return { rows: [] };
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  const profile = { view: () => ({ site: null }) };
  app.use(
    "/api/web",
    webRouter({
      pool,
      uploadDir: dir,
      profile,
      board: async () => null,
      publicWebOrigin: "https://example.com",
      subscriptionEnabled: false,
    })
  );
  const server = await listen(app);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const feed = await fetch(`${base}/api/web/information`);
    assert.equal(feed.status, 200);
    const feedData = await feed.json();
    assert.deepEqual(feedData.information, []);
    assert.equal(feedData.nextBefore, null);
    assert.equal(feedData.hasMore, false);
    for (const pathname of [
      "/api/web/people",
      "/api/web/sponsors",
      "/api/web/likes",
      "/api/web/intel/11111111-1111-4111-8111-111111111111/like",
    ]) {
      assert.equal((await fetch(`${base}${pathname}`)).status, 404, pathname);
    }
    const subscribe = await fetch(`${base}/api/web/subscriptions`, { method: "POST", body: "{}" });
    assert.equal(subscribe.status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unknown API paths return JSON instead of the default HTML 404", async () => {
  const app = express();
  app.use("/api", apiNotFound);
  const server = await listen(app);
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/no-such-route`);
    assert.equal(response.status, 404);
    assert.match(response.headers.get("content-type") || "", /application\/json/);
    assert.deepEqual(await response.json(), { error: "not_found" });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("the subscription route passes the stored unsubscribe token to the confirmation mail", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "knot-subscribe-"));
  const unsubscribeToken = "b".repeat(64);
  const sent = [];
  const pool = {
    async query(sql) {
      if (sql.includes("FROM email_subscriptions")) return { rows: [] };
      if (sql.includes("INSERT INTO email_subscriptions")) {
        return {
          rows: [
            {
              id: "11111111-1111-4111-8111-111111111111",
              email: "reader@example.com",
              locale: "en",
              unsubscribe_token: unsubscribeToken,
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  const app = express();
  app.use(express.json());
  app.use(
    "/api/web",
    webRouter({
      pool,
      uploadDir: dir,
      profile: { view: () => ({ site: null }) },
      board: async () => null,
      publicWebOrigin: "https://example.com",
      subscriptionEnabled: true,
      sendSubscription: async (message) => sent.push(message),
    })
  );
  const server = await listen(app);
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/web/subscriptions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "reader@example.com", locale: "en" }),
    });
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { ok: true });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, "reader@example.com");
    assert.equal(sent[0].unsubscribeToken, unsubscribeToken);
    assert.match(sent[0].token, /^[0-9a-f]{64}$/);
    assert.notEqual(sent[0].token, sent[0].unsubscribeToken);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the admin API requires the fixed token", async () => {
  const { adminRouter } = await import("./admin.js");
  const app = express();
  app.use(express.json());
  const pool = {
    async query() {
      return {
        rows: [
          {
            total: 2,
            public: 1,
            pending: 1,
            rejected: 0,
            removed: 0,
            subscribers: 0,
            failedSubmissions: 0,
          },
        ],
      };
    },
  };
  app.use("/api/admin", adminRouter({ pool, token: "secret", subscriptionEnabled: false }));
  const server = await listen(app);
  try {
    const base = `http://127.0.0.1:${server.address().port}/api/admin/status`;
    assert.equal((await fetch(base)).status, 401);
    assert.equal((await fetch(base, { headers: { Authorization: "Bearer wrong" } })).status, 401);
    const ok = await fetch(base, { headers: { Authorization: "Bearer secret" } });
    assert.equal(ok.status, 200);
    const data = await ok.json();
    assert.equal(data.counts.public, 1);
    assert.equal(data.editor.configured, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
