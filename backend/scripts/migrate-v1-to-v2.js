// One-way, one-time data migration from the v1.x schema to v2.
//
// v2 does not read the v1 schema. The migration:
//   1. takes an exclusive transaction lock and checks that this is a v1 database;
//   2. moves the old public schema aside and builds the clean v2 schema;
//   3. copies public content, the newest visible revision of each record,
//      attached uploads, email submissions, subscriptions and the board switch;
//   4. drops the old schema.
//
// After this commit the old application can no longer use the database. Rollback is
// restoring the backup taken before this command. Run with --yes only after a backup:
//
//   pg_dump "$DATABASE_URL" > knot-v1-backup.sql
//   node backend/scripts/migrate-v1-to-v2.js --yes

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { loadBootstrapConfig } from "../src/config.js";

const dir = path.dirname(fileURLToPath(import.meta.url));
const baseline = path.join(dir, "..", "migrations", "001_v2.sql");
const args = process.argv.slice(2);
const apply = args.includes("--yes");

const COPY_INTEL = `
WITH eligible AS (
  SELECT i.*,
         row_number() OVER (
           PARTITION BY COALESCE(i.origin_id, i.id)
           ORDER BY i.version DESC, i.created_at DESC, i.id DESC
         ) AS place
    FROM knot_v1_legacy.intel i
   WHERE (i.is_public AND i.verdict IN ('pending', 'passed'))
      OR EXISTS (
        SELECT 1 FROM knot_v1_legacy.email_submissions e WHERE e.intel_id = i.id
      )
),
chosen AS (
  SELECT * FROM eligible WHERE place = 1
)
INSERT INTO public.intel
  (id, author_name, author_email, body, videos, links, content_hash,
   verdict, reject_reason, detail, category, is_public, created_at, updated_at)
SELECT c.id,
       COALESCE(
         NULLIF(c.detail->'emailSubmission'->'from'->>'name', ''),
         a.display_name,
         ''
       ),
       COALESCE(
         NULLIF(c.detail->'emailSubmission'->'from'->>'address', ''),
         a.email,
         owner.email,
         ''
       ),
       c.body, c.videos, c.links, c.content_hash,
       CASE
         WHEN c.verdict = 'pending' AND NOT EXISTS (
           SELECT 1 FROM knot_v1_legacy.email_submissions e WHERE e.intel_id = c.id
         ) THEN 'passed'
         ELSE c.verdict
       END,
       c.reject_reason, c.detail, c.category,
       CASE
         WHEN c.verdict = 'pending' AND NOT EXISTS (
           SELECT 1 FROM knot_v1_legacy.email_submissions e WHERE e.intel_id = c.id
         ) THEN true
         ELSE c.is_public
       END,
       c.created_at, c.updated_at
  FROM chosen c
  LEFT JOIN knot_v1_legacy.accounts a ON a.id = c.account_id
  LEFT JOIN knot_v1_legacy.accounts owner ON owner.id = a.owner_id;
`;

const COPY_UPLOADS = `
INSERT INTO public.uploads
  (id, storage_name, mime, original_name, size, sha256, width, height, created_at)
SELECT u.id, u.storage_name, u.mime, u.original_name, u.size, u.sha256, u.width, u.height, u.created_at
  FROM knot_v1_legacy.uploads u
 WHERE EXISTS (
   SELECT 1
     FROM knot_v1_legacy.intel_files f
     JOIN public.intel i ON i.id = f.intel_id
    WHERE f.upload_id = u.id
 );
`;

const COPY_FILES = `
INSERT INTO public.intel_files (intel_id, upload_id, sort_order)
SELECT f.intel_id, f.upload_id, f.sort_order
  FROM knot_v1_legacy.intel_files f
  JOIN public.intel i ON i.id = f.intel_id
  JOIN public.uploads u ON u.id = f.upload_id;
`;

const COPY_SUBMISSIONS = `
INSERT INTO public.email_submissions
  (id, message_key, mailbox, from_address, subject, status, intel_id,
   attempts, last_error, created_at, updated_at)
SELECT e.id, e.message_key, e.mailbox, e.from_address, e.subject, e.status,
       CASE WHEN i.id IS NULL THEN NULL ELSE e.intel_id END,
       e.attempts, e.last_error, e.created_at, e.updated_at
  FROM knot_v1_legacy.email_submissions e
  LEFT JOIN public.intel i ON i.id = e.intel_id;
`;

const COPY_SUBSCRIPTIONS = `
INSERT INTO public.email_subscriptions
  (id, email, locale, status, confirm_token_hash, confirm_expires_at,
   unsubscribe_token, created_at, updated_at, confirmed_at, unsubscribed_at,
   last_confirmation_at)
SELECT id, email, locale, status, confirm_token_hash, confirm_expires_at,
       unsubscribe_token, created_at, updated_at, confirmed_at, unsubscribed_at,
       last_confirmation_at
  FROM knot_v1_legacy.email_subscriptions;
`;

const COPY_DELIVERIES = `
INSERT INTO public.email_subscription_deliveries
  (subscription_id, intel_id, created_at, sent_at, attempts, next_attempt_at, last_error)
SELECT d.subscription_id, d.intel_id, d.created_at, d.sent_at, d.attempts,
       d.next_attempt_at, d.last_error
  FROM knot_v1_legacy.email_subscription_deliveries d
  JOIN public.email_subscriptions s ON s.id = d.subscription_id
  JOIN public.intel i ON i.id = d.intel_id;
`;

function checksum(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

async function main() {
  const { databaseUrl } = loadBootstrapConfig();
  const sql = fs.readFileSync(baseline, "utf8");
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('knot:v1-to-v2'))");
    const structure = await client.query(`
      SELECT to_regclass('public.accounts') AS accounts,
             to_regclass('public.intel') AS intel,
             to_regclass('public.schema_version') AS version
    `);
    const seen = structure.rows[0] || {};
    if (!seen.accounts || !seen.intel) {
      throw new Error("不是可迁移的 v1 数据库：缺少 public.accounts 或 public.intel");
    }
    if (seen.version) throw new Error("数据库已经是 v2，拒绝重复迁移");
    const previous = await client.query(
      `SELECT 1 FROM public.schema_migrations WHERE name = '001_accounts.sql' LIMIT 1`
    ).catch(() => ({ rowCount: 0 }));
    if (!previous.rowCount) {
      throw new Error("schema_migrations 中没有 v1.0.0 基线记录，停止迁移");
    }
    const counts = await client.query(`
      SELECT
        (SELECT count(*)::int FROM public.intel) AS intel,
        (SELECT count(*)::int FROM public.accounts) AS accounts,
        (SELECT count(*)::int FROM public.email_subscriptions) AS subscriptions,
        (SELECT count(*)::int FROM public.email_submissions) AS submissions
    `);
    console.log("v1 当前数据：", counts.rows[0]);
    if (!apply) {
      console.log("只做了检查。先备份数据库，再加 --yes 执行一次性迁移。");
      await client.query("ROLLBACK");
      return;
    }

    await client.query("ALTER SCHEMA public RENAME TO knot_v1_legacy");
    await client.query("CREATE SCHEMA public");
    await client.query(sql);
    for (const statement of [
      COPY_INTEL,
      COPY_UPLOADS,
      COPY_FILES,
      COPY_SUBMISSIONS,
      COPY_SUBSCRIPTIONS,
      COPY_DELIVERIES,
    ]) {
      await client.query(statement);
    }
    await client.query(`
      INSERT INTO public.system_policy (id, public_board, updated_at)
      SELECT 1, COALESCE((SELECT public_board FROM knot_v1_legacy.system_policy WHERE id = 1), true), now()
    `);
    await client.query("DROP SCHEMA knot_v1_legacy CASCADE");
    await client.query(`
      CREATE TABLE public.schema_migrations (
        name TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        checksum TEXT
      )
    `);
    await client.query(
      "INSERT INTO public.schema_migrations (name, checksum) VALUES ($1, $2)",
      ["001_v2.sql", checksum(sql)]
    );
    const after = await client.query(`
      SELECT
        (SELECT count(*)::int FROM public.intel) AS intel,
        (SELECT count(*)::int FROM public.uploads) AS uploads,
        (SELECT count(*)::int FROM public.email_subscriptions) AS subscriptions,
        (SELECT count(*)::int FROM public.email_submissions) AS submissions
    `);
    await client.query("COMMIT");
    console.log("v2 已写入：", after.rows[0]);
    console.log("旧 schema 已删除。旧版本不能继续使用这个数据库；回滚请恢复迁移前备份。");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
