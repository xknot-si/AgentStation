// Content in v2 comes from email submissions only. A message is stored as a hidden
// pending record, reviewed by the internal Editor Agent, and only then becomes public.
// Author identity is metadata on the record, not an account.

import { createHash } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { intelAgentId, runIntelAgent } from "./agents/openclaw.js";
import { toRecord } from "./card.js";
import { loadBootstrapConfig } from "./config.js";
import { filesByIntel, hasInformation, isArchiveUpload, isAttachmentUpload, isAudioUpload, MAX_FILES, MAX_IMAGES, uploadName } from "./information.js";
import { discardExtract } from "./extracts.js";
import { readableBlobPath } from "./storage.js";
import { normalizeCategory } from "./categories.js";
import { emailSenderOf, emailSubmissionOf } from "./emailMeta.js";
import { deliverSubmissionReply } from "./submissionReplies.js";
import { enqueueSubscriptionDeliveries, subscriptionsCanSend } from "./subscriptions.js";
import { touchDiscoverBoard } from "./discoverPublish.js";
import { prewarmTranslations } from "./translations.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function presentIntel(row) {
  if (!row) return null;
  const author = row.author_name !== undefined ? { name: row.author_name || "" } : undefined;
  return toRecord(row, { files: row.files || row.attachments || [], author });
}

async function imageFiles(pool, intelId) {
  const { uploadDir } = loadBootstrapConfig();
  const { rows } = await pool.query(
    `SELECT u.storage_name, u.original_name
       FROM intel_files f
       JOIN uploads u ON u.id = f.upload_id
      WHERE f.intel_id = $1 AND u.mime LIKE 'image/%'
      ORDER BY f.sort_order ASC, f.upload_id ASC
      LIMIT ${MAX_IMAGES}`,
    [intelId]
  );
  const files = [];
  for (const row of rows) {
    const file = readableBlobPath(uploadDir, row.storage_name);
    await access(file);
    files.push({ path: file, name: uploadName(row.original_name) });
  }
  return files;
}

async function attachmentFiles(pool, intelId) {
  const { uploadDir } = loadBootstrapConfig();
  const { rows } = await pool.query(
    `SELECT u.storage_name, u.original_name, u.mime
       FROM intel_files f
       JOIN uploads u ON u.id = f.upload_id
      WHERE f.intel_id = $1
      ORDER BY f.sort_order ASC, f.upload_id ASC`,
    [intelId]
  );
  const files = [];
  for (const row of rows) {
    if (String(row.mime || "").startsWith("image/")) continue;
    if (isAudioUpload({ mime: row.mime, originalname: row.original_name })) continue;
    if (isArchiveUpload({ originalname: row.original_name })) continue;
    const file = readableBlobPath(uploadDir, row.storage_name);
    try {
      await access(file);
    } catch {
      continue;
    }
    files.push({ path: file, name: uploadName(row.original_name) });
  }
  return files;
}

async function loadIntel(pool, id) {
  const { rows } = await pool.query(
    `SELECT id, author_name, body, videos, links, verdict, detail, reject_reason, category, is_public, created_at, updated_at
       FROM intel WHERE id = $1`,
    [id]
  );
  return rows[0] || null;
}

async function loadPresentedIntel(pool, id) {
  const { rows } = await pool.query(
    `SELECT id, author_name, body, videos, links, content_hash, detail, verdict, reject_reason,
            category, is_public, created_at, updated_at
       FROM intel WHERE id = $1`,
    [id]
  );
  if (!rows[0]) return null;
  const files = await filesByIntel(pool, [id]);
  return presentIntel({ ...rows[0], files: files.get(id) || [] });
}

const BODY_CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

export function postBodyText(value) {
  if (typeof value !== "string") return "";
  return value.replace(BODY_CONTROL_CHARS, " ").trim();
}

export function emailContentHash({ body = "", imageIds = [], fileIds = [] } = {}) {
  const payload = JSON.stringify([
    body || "",
    imageIds.map((id) => String(id).toLowerCase()),
    fileIds.map((id) => String(id).toLowerCase()),
  ]);
  return createHash("sha256").update(payload).digest("hex");
}

// Insert one inbound email as a hidden pending record and hand it to the review queue.
export async function createEmailIntel(pool, {
  message,
  body,
  imageIds = [],
  fileIds = [],
  submission = null,
  enqueue = true,
} = {}) {
  const cleaned = postBodyText(body);
  if (!hasInformation({ body: cleaned, images: imageIds, attachments: fileIds })) {
    const error = new Error("bad_body");
    error.code = "bad_body";
    throw error;
  }
  const uploadIds = [...new Set([...imageIds.slice(0, MAX_IMAGES), ...fileIds.slice(0, MAX_FILES)])];
  if (uploadIds.length) {
    const { rows } = await pool.query(`SELECT id FROM uploads WHERE id = ANY($1::uuid[])`, [uploadIds]);
    if (rows.length !== uploadIds.length) {
      const error = new Error("bad_upload");
      error.code = "bad_upload";
      throw error;
    }
  }
  const sender = emailSenderOf(submission || emailSubmissionOf(message?.detail));
  const hash = emailContentHash({ body: cleaned, imageIds, fileIds });
  const detail = submission ? { emailSubmission: submission } : {};
  const ordered = [
    ...imageIds.slice(0, MAX_IMAGES),
    ...fileIds.slice(0, MAX_FILES),
  ];
  let id = "";
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const inserted = await client.query(
      `INSERT INTO intel (author_name, author_email, body, content_hash, verdict, is_public, detail)
       VALUES ($1, $2, $3, $4, 'pending', false, $5::jsonb)
       RETURNING id`,
      [sender.name.slice(0, 120), sender.address.slice(0, 320), cleaned, hash, JSON.stringify(detail)]
    );
    id = inserted.rows[0].id;
    for (let i = 0; i < ordered.length; i += 1) {
      await client.query(
        `INSERT INTO intel_files (intel_id, upload_id, sort_order) VALUES ($1, $2, $3)
         ON CONFLICT (intel_id, upload_id) DO NOTHING`,
        [id, ordered[i], i]
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  if (enqueue) enqueueReview(pool, id);
  return loadPresentedIntel(pool, id);
}

const REVIEW_MAX_ATTEMPTS = 10;
const REVIEW_LABELS = {
  intel_agent_unconfigured: "Editor Agent 未配置",
  agent_timeout: "Editor Agent 超时",
  agent_failed: "Editor Agent 没有完成审核",
  agent_unavailable: "连不上 OpenClaw",
  agent_auth: "OpenClaw 的模型凭据不可用",
  agent_rate_limited: "模型服务限流",
  agent_model_missing: "配置里的模型不存在",
  agent_model_rejected: "模型拒收了这次请求",
  agent_contract: "OpenClaw 没有按约定回话",
  agent_bad_json: "Editor Agent 没有交回可用结果",
  agent_empty: "Editor Agent 没有交回内容",
};

export function reviewAttemptOf(detail) {
  const value = detail && typeof detail === "object" ? detail.reviewAttempts : null;
  const count = Number(value);
  return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
}

export function reviewMetaOf(result) {
  const images = result?.images && typeof result.images === "object" ? result.images : null;
  const usage = result?.usage && typeof result.usage === "object" ? result.usage : null;
  const meta = {
    attempt: Number(result?.attempt) || 1,
    ms: Number(result?.elapsedMs) || 0,
    repaired: Boolean(result?.repaired),
    model: String(result?.model || "").slice(0, 80),
    images: images ? { total: Number(images.total) || 0, failed: Number(images.failed) || 0 } : null,
  };
  if (usage) meta.tokens = { input: Number(usage.input) || 0, output: Number(usage.output) || 0 };
  return meta;
}

function reviewFailureCode(error) {
  return String(error?.message || "").replace(/\s+/g, " ").trim().slice(0, 120) || "review_failed";
}

export function reviewFailureText(error) {
  const code = reviewFailureCode(error);
  return `${REVIEW_LABELS[code] || "审核没有完成"}（${code}）`;
}

// Review one hidden email record. Nothing here can publish without a usable Editor
// Agent verdict. A failure leaves the record hidden and schedules a bounded retry.
export async function judgeIntel(pool, id, options = {}) {
  const intel = await loadIntel(pool, id);
  if (!intel) return null;
  if (intel.verdict !== "pending") return loadPresentedIntel(pool, id);
  const current = intel.detail && typeof intel.detail === "object" && !Array.isArray(intel.detail) ? intel.detail : {};
  const submission = emailSubmissionOf(current);
  const attempt = reviewAttemptOf(current) + 1;
  if (!intelAgentId()) {
    const error = new Error("intel_agent_unconfigured");
    error.code = "intel_agent_unconfigured";
    throw error;
  }
  if (!submission) {
    const error = new Error("not_email_submission");
    error.code = "not_email_submission";
    throw error;
  }
  const images = await imageFiles(pool, id);
  const attachments = await attachmentFiles(pool, id);
  const result = await runIntelAgent(intel, images, attachments, { attempt });
  if (result.verdict === "revoke") {
    const detail = {
      ...current,
      emailSubmission: submission,
      review: reviewMetaOf(result),
    };
    const { rows } = await pool.query(
      `UPDATE intel
          SET verdict = 'rejected', reject_reason = $2, detail = $3::jsonb, category = '',
              is_public = false, updated_at = now()
        WHERE id = $1 AND verdict = 'pending'
        RETURNING id`,
      [id, result.reason, JSON.stringify(detail)]
    );
    if (rows.length) {
      await discardExtract(id).catch(() => {});
      await deliverSubmissionReply(pool, {
        intelId: id,
        submission,
        decision: "rejected",
        reason: result.reason,
        language: result.language || "",
        notify: Boolean(result.notify),
        mail: options.mail,
        agentMail: options.agentMail,
      }).catch((error) => console.error(error));
      touchDiscoverBoard();
    }
    return loadPresentedIntel(pool, id);
  }

  const categoryText = normalizeCategory(result.category);
  const detail = {
    ...current,
    emailSubmission: submission,
    note: result.note || "",
    language: result.language || "",
    topics: result.topics || [],
    formattedBody: result.formattedBody || "",
    review: reviewMetaOf(result),
  };
  const { rows } = await pool.query(
    `UPDATE intel
        SET verdict = 'passed', reject_reason = NULL, category = $2, detail = $3::jsonb,
            is_public = true, updated_at = now()
      WHERE id = $1 AND verdict = 'pending'
      RETURNING id`,
    [id, categoryText, JSON.stringify(detail)]
  );
  if (rows.length) {
    await deliverSubmissionReply(pool, {
      intelId: id,
      submission,
      decision: "accepted",
      formattedBody: detail.formattedBody,
      language: result.language || "",
      mail: options.mail,
      agentMail: options.agentMail,
    }).catch((error) => console.error(error));
    if (subscriptionsCanSend()) {
      enqueueSubscriptionDeliveries(pool, id).catch((error) =>
        console.error(`[subscription] 新内容入队失败（${String(error?.code || error?.message || "error").slice(0, 120)}）`)
      );
    }
    touchDiscoverBoard();
    void prewarmTranslations(pool, id).catch((error) =>
      console.error(`[translation] prewarm ${id}: ${String(error?.message || error).slice(0, 200)}`)
    );
  }
  return loadPresentedIntel(pool, id);
}

const reviewQueue = [];
const reviewing = new Set();
let reviewPumping = false;

function reviewDelay(attempt) {
  return Math.min(15 * 60 * 1000, 15_000 * 2 ** Math.min(attempt - 1, 6));
}

function enqueueReview(pool, id) {
  if (!intelAgentId()) return;
  if (!id || reviewing.has(id) || reviewQueue.includes(id)) return;
  reviewQueue.push(id);
  pumpReviews(pool);
}

async function countReviewFailure(pool, id) {
  const { rows } = await pool.query(
    `UPDATE intel
        SET detail = COALESCE(detail, '{}'::jsonb)
          || jsonb_build_object('reviewAttempts',
               CASE WHEN detail->>'reviewAttempts' ~ '^[0-9]+$'
                    THEN (detail->>'reviewAttempts')::int ELSE 0 END + 1)
      WHERE id = $1 AND verdict = 'pending'
      RETURNING CASE WHEN detail->>'reviewAttempts' ~ '^[0-9]+$'
                     THEN (detail->>'reviewAttempts')::int ELSE 0 END AS attempts`,
    [id]
  );
  return Number(rows[0]?.attempts) || 0;
}

async function holdForRetry(pool, id, error) {
  const code = reviewFailureCode(error);
  console.error(`[review] ${id}: ${code}`);
  try {
    let attempts = 0;
    attempts = await countReviewFailure(pool, id);
    await pool.query(
      `UPDATE intel
          SET detail = COALESCE(detail, '{}'::jsonb) || $2::jsonb
        WHERE id = $1 AND verdict = 'pending'`,
      [id, JSON.stringify({ reviewError: code })]
    );
    if (!attempts || attempts >= REVIEW_MAX_ATTEMPTS) return;
    const timer = setTimeout(() => enqueueReview(pool, id), reviewDelay(attempts));
    timer.unref?.();
  } catch (retryError) {
    console.error(retryError);
  }
}

const REVIEW_CONCURRENCY = Math.max(1, Math.min(4, Number(process.env.KNOT_REVIEW_CONCURRENCY) || 2));

function pumpReviews(pool) {
  if (reviewPumping) return;
  reviewPumping = true;
  let active = 0;
  const step = () => {
    while (active < REVIEW_CONCURRENCY) {
      const id = reviewQueue.shift();
      if (!id) break;
      active += 1;
      reviewing.add(id);
      const run = async () => {
        try {
          await judgeIntel(pool, id);
        } catch (error) {
          await holdForRetry(pool, id, error);
        } finally {
          reviewing.delete(id);
          active -= 1;
          step();
        }
      };
      void run();
    }
    if (active === 0 && !reviewQueue.length) reviewPumping = false;
  };
  step();
}

export async function resumePendingReviews(pool) {
  if (!intelAgentId()) return 0;
  const { rows } = await pool.query(
    `SELECT id FROM intel
      WHERE verdict = 'pending'
        AND detail ? 'emailSubmission'
        AND CASE WHEN detail->>'reviewAttempts' ~ '^[0-9]+$'
                 THEN (detail->>'reviewAttempts')::int ELSE 0 END < ${REVIEW_MAX_ATTEMPTS}
      ORDER BY created_at ASC, id ASC`
  );
  for (const row of rows) enqueueReview(pool, row.id);
  return rows.length;
}

const PUBLIC_INTEL_COLUMNS = `
  i.id, i.author_name, i.body, i.videos, i.links, i.content_hash, i.detail,
  i.category, i.verdict, i.reject_reason, i.is_public, i.created_at, i.updated_at
`;

const PUBLIC_INTEL_FROM = `
  FROM intel i
  WHERE i.verdict = 'passed'
    AND i.is_public
`;

const PUBLIC_INTEL_SQL = `SELECT ${PUBLIC_INTEL_COLUMNS}${PUBLIC_INTEL_FROM}`;

function filterText(raw, max) {
  const value = String(raw ?? "").trim();
  return value ? value.slice(0, max) : "";
}

function filterSql(filters, params) {
  let sql = "";
  const category = filterText(filters?.category, 40);
  if (category) {
    params.push(category);
    sql += ` AND i.category = $${params.length}`;
  }
  const topic = filterText(filters?.topic, 20);
  if (topic) {
    params.push(topic);
    sql += ` AND (i.detail -> 'topics') ? $${params.length}`;
  }
  const author = filterText(filters?.author, 120);
  if (author) {
    params.push(author);
    sql += ` AND lower(btrim(i.author_name)) = lower($${params.length})`;
  }
  return sql;
}

export async function listPublicIntel(pool, limit = 30, before = null, filters = {}) {
  const params = [];
  let sql = PUBLIC_INTEL_SQL;
  sql += filterSql(filters, params);
  if (before) {
    params.push(before);
    sql += `
    AND (i.created_at, i.id) < (
      SELECT created_at, id FROM intel WHERE id = $${params.length}::uuid
    )`;
  }
  params.push(limit);
  sql += ` ORDER BY i.created_at DESC, i.id DESC LIMIT $${params.length}`;
  const { rows } = await pool.query(sql, params);
  return rows;
}

const TODAY_COUNT_SQL = `
  WITH d AS (
    SELECT (date_trunc('day', now() AT TIME ZONE $1)) AT TIME ZONE $1 AS start_at,
           (date_trunc('day', now() AT TIME ZONE $1) + interval '1 day') AT TIME ZONE $1 AS end_at
  )
  SELECT d.start_at, d.end_at,
         (SELECT count(*)::int FROM intel i, d
           WHERE i.verdict = 'passed' AND i.is_public
             AND i.created_at >= d.start_at AND i.created_at < d.end_at) AS posts,
         (SELECT max(i.created_at) FROM intel i, d
           WHERE i.verdict = 'passed' AND i.is_public
             AND i.created_at >= d.start_at AND i.created_at < d.end_at) AS last_at
    FROM d
`;

function wholeCount(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function isoStamp(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export async function countTodayIntel(pool, timeZone) {
  const { rows } = await pool.query(TODAY_COUNT_SQL, [timeZone]);
  const row = rows[0];
  const dayEndsAt = isoStamp(row?.end_at);
  if (!dayEndsAt) return null;
  return {
    posts: wholeCount(row.posts),
    lastPostAt: isoStamp(row.last_at),
    dayEndsAt,
  };
}

export async function presentIntelRows(pool, rows) {
  if (!rows.length) return [];
  const files = await filesByIntel(pool, rows.map((row) => row.id));
  return rows.map((row) => presentIntel({ ...row, files: files.get(row.id) || [] }));
}

export async function loadPublicIntel(pool, id) {
  if (!UUID.test(String(id || ""))) return null;
  const { rows } = await pool.query(`${PUBLIC_INTEL_SQL} AND i.id = $1`, [id]);
  if (!rows.length) return null;
  const [record] = await presentIntelRows(pool, rows);
  return record;
}

export function parseIntelId(value) {
  const id = String(value || "");
  return UUID.test(id) ? id : null;
}
