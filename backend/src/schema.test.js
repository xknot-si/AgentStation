import assert from "node:assert/strict";
import test from "node:test";
import { assertSchemaVersion, SCHEMA_VERSION } from "./schema.js";

test("the backend accepts only the current schema generation", async () => {
  assert.equal(SCHEMA_VERSION, 4);
  assert.equal(await assertSchemaVersion({ query: async () => ({ rows: [{ version: 4 }] }) }), 4);
  await assert.rejects(
    () => assertSchemaVersion({ query: async () => ({ rows: [{ version: 3 }] }) }),
    /数据库结构版本不匹配/
  );
  await assert.rejects(() => assertSchemaVersion({ query: async () => ({ rows: [] }) }), /数据库结构版本不匹配/);
});
