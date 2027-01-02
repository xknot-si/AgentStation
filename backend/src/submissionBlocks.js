import { normalizeEmail } from "./emailAddress.js";
import { parseBlockedSenders } from "./submissionIntake.js";

const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const MAX_PATTERNS_PER_REQUEST = 50;
const MAX_INTAKE_ROWS = 500;

function fail(code = "bad_args") {
  const error = new Error(code);
  error.code = code;
  return error;
}

function line(value, max) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

/** 把后台输入规范成可稳定存储的匹配项：完整地址小写，域名统一带 @。 */
export function normalizeBlockPatterns(input) {
  const raw = Array.isArray(input) ? input.join(" ") : String(input ?? "");
  const entries = parseBlockedSenders(raw);
  if (!entries.length) throw fail("bad_args");
  if (entries.length > MAX_PATTERNS_PER_REQUEST) throw fail("bad_args");
  const normalized = [];
  for (const entry of entries) {
    let value = "";
    if (entry.startsWith("@")) {
      const domain = entry.slice(1);
      if (!DOMAIN.test(domain)) throw fail("bad_args");
      value = `@${domain.toLowerCase()}`;
    } else if (entry.includes("@")) {
      const email = normalizeEmail(entry);
      if (!email || !DOMAIN.test(email.slice(email.lastIndexOf("@") + 1))) throw fail("bad_args");
      value = email;
    } else {
      if (!DOMAIN.test(entry)) throw fail("bad_args");
      value = `@${entry.toLowerCase()}`;
    }
    if (value.length < 3 || value.length > 320) throw fail("bad_args");
    normalized.push(value);
  }
  return [...new Set(normalized)];
}

function presentBlock(row) {
  return {
    id: String(row.id),
    pattern: row.pattern,
    note: row.note || "",
    createdAt: row.created_at,
    source: "managed",
  };
}

export async function listManagedBlockedSenders(pool) {
  const { rows } = await pool.query(
    `SELECT id, pattern, note, created_at
       FROM submission_blocks
      ORDER BY created_at DESC, id DESC`
  );
  return rows.map(presentBlock);
}

export async function addBlockedSenders(pool, { patterns, note = "" } = {}) {
  const values = normalizeBlockPatterns(patterns);
  const cleanNote = line(note, 200);
  const saved = [];
  for (const pattern of values) {
    const { rows } = await pool.query(
      `INSERT INTO submission_blocks (pattern, note)
       VALUES ($1, $2)
       ON CONFLICT (pattern) DO UPDATE
         SET note = CASE WHEN EXCLUDED.note <> '' THEN EXCLUDED.note ELSE submission_blocks.note END
       RETURNING id, pattern, note, created_at`,
      [pattern, cleanNote]
    );
    saved.push(presentBlock(rows[0]));
  }
  return saved;
}

export async function removeBlockedSender(pool, id) {
  const value = String(id ?? "").trim();
  if (!/^\d+$/.test(value)) throw fail("not_found");
  const { rows } = await pool.query(
    `DELETE FROM submission_blocks WHERE id = $1::bigint RETURNING id, pattern`,
    [value]
  );
  if (!rows[0]) throw fail("not_found");
  return { ok: true, id: String(rows[0].id), pattern: rows[0].pattern };
}

/** 环境变量名单是部署级兜底；同一模式下重复项只保留一次。 */
export async function loadBlockedSenderPatterns(pool, env = process.env) {
  const managed = await listManagedBlockedSenders(pool);
  const deployment = parseBlockedSenders(env?.KNOT_EDITOR_EMAIL_BLOCKED_SENDERS);
  return [...new Set([...deployment, ...managed.map((item) => item.pattern)])];
}

export function deploymentBlockedSenders(env = process.env) {
  return parseBlockedSenders(env?.KNOT_EDITOR_EMAIL_BLOCKED_SENDERS);
}

export async function listSubmissionIntake(pool, { limit = 100 } = {}) {
  const safeLimit = Math.max(1, Math.min(MAX_INTAKE_ROWS, Number(limit) || 100));
  const { rows } = await pool.query(
    `SELECT id, message_key, mailbox, from_address, subject, size_bytes, reason, guide_status, created_at
       FROM submission_intake
      ORDER BY created_at DESC, id DESC
      LIMIT $1`,
    [safeLimit]
  );
  return rows.map((row) => ({
    id: String(row.id),
    messageKey: row.message_key,
    mailbox: row.mailbox,
    from: row.from_address || "",
    subject: row.subject || "",
    sizeBytes: Number(row.size_bytes) || 0,
    reason: row.reason,
    guideStatus: row.guide_status,
    createdAt: row.created_at,
  }));
}

export async function submissionIntakeCounts(pool) {
  const { rows } = await pool.query(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE created_at > now() - interval '24 hours')::int AS recent24
       FROM submission_intake`
  );
  return rows[0] || { total: 0, recent24: 0 };
}
