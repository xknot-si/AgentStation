import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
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
    assert.deepEqual((await feed.json()).information, []);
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
