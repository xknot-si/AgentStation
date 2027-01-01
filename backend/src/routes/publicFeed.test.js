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

function intelRow(index) {
  return {
    id: `11111111-1111-4111-8111-${String(index).padStart(12, "0")}`,
    author_name: "Alice",
    body: `# Post ${index}\n\nBody.`,
    videos: [],
    links: {},
    content_hash: `hash-${index}`,
    detail: {},
    category: "AI",
    verdict: "passed",
    is_public: true,
    created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
    updated_at: new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
  };
}

test("the public feed filters by author, returns 30 items, and exposes the next cursor", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "knot-feed-"));
  const calls = [];
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes("FROM intel_files")) return { rows: [] };
      if (sql.includes("FROM intel i")) {
        return { rows: Array.from({ length: 31 }, (_, index) => intelRow(index + 1)) };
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
      subscriptionEnabled: false,
    })
  );
  const server = await listen(app);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const before = intelRow(32).id;
    const response = await fetch(
      `${base}/api/web/information?before=${before}&category=AI&topic=Agent&author=Alice`
    );
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.information.length, 30);
    assert.equal(data.hasMore, true);
    assert.equal(data.nextBefore, intelRow(30).id);
    assert.equal(data.information[0].author.name, "Alice");
    const feedCall = calls.find((call) => call.sql.includes("FROM intel i"));
    assert.ok(feedCall);
    assert.match(feedCall.sql, /lower\(btrim\(i\.author_name\)\) = lower\(\$\d+\)/);
    assert.deepEqual(feedCall.params, ["AI", "Agent", "Alice", before, 31]);

    const callsBefore = calls.length;
    const invalid = await fetch(`${base}/api/web/information?before=not-a-record-id`);
    assert.equal(invalid.status, 400);
    assert.deepEqual(await invalid.json(), { error: "bad_before" });
    assert.equal(calls.length, callsBefore, "an invalid cursor must not reach the database");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});
