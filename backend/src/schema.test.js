import assert from "node:assert/strict";
import test from "node:test";
import { assertSchemaVersion, SCHEMA_VERSION } from "./schema.js";

test("the v2 backend accepts only schema generation 2", async () => {
  assert.equal(SCHEMA_VERSION, 2);
  assert.equal(await assertSchemaVersion({ query: async () => ({ rows: [{ version: 2 }] }) }), 2);
  await assert.rejects(
    () => assertSchemaVersion({ query: async () => ({ rows: [{ version: 1 }] }) }),
    /数据库结构版本不匹配/
  );
  await assert.rejects(() => assertSchemaVersion({ query: async () => ({ rows: [] }) }), /数据库结构版本不匹配/);
});
