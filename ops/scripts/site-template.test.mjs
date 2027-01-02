import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { cleanSite } from "../../backend/src/profile.js";
import { checkSite, parseEnv } from "../../packages/knot-config/src/schema.mjs";

const SITE_ENV = fileURLToPath(new URL("../../sites/_template/site.env", import.meta.url));
const PROFILE = fileURLToPath(new URL("../../sites/_template/profile.json", import.meta.url));

test("站点模板通过当前 schema，不会首次复制就报配置错误", () => {
  const env = parseEnv(readFileSync(SITE_ENV, "utf8"));
  const result = checkSite(env);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, []);
  assert.equal(env.KNOT_BIND_HOST, "0.0.0.0");
  assert.match(env.KNOT_PUBLIC_ORIGIN, /^http:\/\/192\.168\./);
  assert.ok("KNOT_STATION_SLUG" in env);
  assert.ok("KNOT_OWNER_EMAIL" in env);
  assert.ok("KNOT_MANAGER_AGENT_EMAIL" in env);
});

test("站点档案模板符合 formatVersion 2", () => {
  const payload = JSON.parse(readFileSync(PROFILE, "utf8"));
  assert.equal(payload.formatVersion, 2);
  const cleaned = cleanSite(payload.site);
  assert.deepEqual(cleaned.problems, []);
  assert.equal(cleaned.site.name, "My Station");
});
