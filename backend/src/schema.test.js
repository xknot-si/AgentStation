import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { assertSchemaVersion, SCHEMA_VERSION } from "./schema.js";

test("the backend accepts only the current schema generation", async () => {
  assert.equal(SCHEMA_VERSION, 5);
  assert.equal(await assertSchemaVersion({ query: async () => ({ rows: [{ version: 5 }] }) }), 5);
  await assert.rejects(
    () => assertSchemaVersion({ query: async () => ({ rows: [{ version: 3 }] }) }),
    /数据库结构版本不匹配/
  );
  await assert.rejects(() => assertSchemaVersion({ query: async () => ({ rows: [] }) }), /数据库结构版本不匹配/);
});

test("the backend schema gate matches the latest SQL migration", () => {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "../migrations");
  const files = readdirSync(dir).filter((name) => name.endsWith(".sql")).sort();
  const versions = files.flatMap((name) =>
    [...readFileSync(path.join(dir, name), "utf8").matchAll(/SET\s+version\s*=\s*(\d+)/gi)].map((match) => Number(match[1]))
  );
  assert.ok(versions.length > 0);
  assert.equal(SCHEMA_VERSION, Math.max(...versions));
});
