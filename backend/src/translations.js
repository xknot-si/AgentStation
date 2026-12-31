import { LOCALES, isLocale } from "@knot/locale";
import {
  MAX_TRANSLATION_SOURCE,
  TRANSLATION_PROMPT_VERSION,
  runTranslationAgent,
  translateAgentId,
} from "./agents/translate.js";
import { sameLanguage, translationSourceOf } from "./translationSource.js";

// On-demand translation cache and its tiny durable queue.
//
// One row per (card, target language, source hash) is both the cache entry and
// the job record. The HTTP request only reads/creates that row and asks the
// in-process queue to run it; the Translation Agent is never called from a
// request handler. The queue is deliberately separate from the Editor review
// queue, with its own concurrency and environment switch.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TRANSLATION_CONCURRENCY = Math.max(1, Math.min(8, Number(process.env.KNOT_TRANSLATION_CONCURRENCY) || 2));

function fail(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function targetLanguageOf(value) {
  const target = String(value ?? "").trim();
  if (!isLocale(target)) throw fail("bad_language");
  return target;
}

async function loadPublicRow(pool, intelId) {
  if (!UUID.test(String(intelId || ""))) throw fail("not_found");
  const { rows } = await pool.query(
    `SELECT id, body, detail, verdict, is_public
       FROM intel
      WHERE id = $1::uuid`,
    [intelId]
  );
  const row = rows[0];
  if (!row || row.verdict !== "passed" || row.is_public !== true) throw fail("not_found");
  return row;
}

async function loadTranslationRow(pool, intelId, targetLang, sourceHash) {
  const { rows } = await pool.query(
    `SELECT id, status, body_md
       FROM translations
      WHERE intel_id = $1::uuid
        AND target_lang = $2
        AND source_hash = $3`,
    [intelId, targetLang, sourceHash]
  );
  return rows[0] || null;
}

function stateOf(row, source, targetLang) {
  let status = row?.status || "none";
  if (status === "ready" && !row?.body_md) status = "failed";
  const state = {
    status,
    targetLang,
    sourceLang: source.language,
    sourceHash: source.hash,
  };
  if (status === "ready") state.body = row.body_md;
  return state;
}

function emptySourceState(targetLang) {
  return { status: "none", targetLang, sourceLang: "", sourceHash: "" };
}

export async function getTranslationState(pool, intelId, targetLangValue) {
  const targetLang = targetLanguageOf(targetLangValue);
  const row = await loadPublicRow(pool, intelId);
  const source = translationSourceOf(row);
  if (!source) return emptySourceState(targetLang);
  if (sameLanguage(source.language, targetLang)) {
    return { status: "not_needed", targetLang, sourceLang: source.language, sourceHash: source.hash };
  }
  const translation = await loadTranslationRow(pool, intelId, targetLang, source.hash);
  return stateOf(translation, source, targetLang);
}

// Count only requests that may actually invoke the agent. Cache hits and
// already-running jobs do not consume the caller's quota.
export async function ensureTranslation(pool, intelId, targetLangValue, { onGenerate, prewarm = false } = {}) {
  const targetLang = targetLanguageOf(targetLangValue);
  const row = await loadPublicRow(pool, intelId);
  const source = translationSourceOf(row);
  if (!source) return emptySourceState(targetLang);
  if (sameLanguage(source.language, targetLang)) {
    return { status: "not_needed", targetLang, sourceLang: source.language, sourceHash: source.hash };
  }

  const existing = await loadTranslationRow(pool, intelId, targetLang, source.hash);
  if (existing) {
    if (existing.status === "ready" && existing.body_md) return stateOf(existing, source, targetLang);
    if (existing.status === "pending" || existing.status === "running") {
      enqueueTranslation(pool, existing.id, { prewarm });
      return stateOf(existing, source, targetLang);
    }
    if (!translateAgentId()) throw fail("translation_unavailable");
    if (onGenerate) await onGenerate();
    const reset = await pool.query(
      `UPDATE translations
          SET status = 'pending', body_md = NULL, error = NULL, started_at = NULL, updated_at = now()
        WHERE id = $1
          AND (status = 'failed' OR (status = 'ready' AND body_md IS NULL))
        RETURNING id, status, body_md`,
      [existing.id]
    );
    if (reset.rows[0]) {
      enqueueTranslation(pool, existing.id, { prewarm });
      return stateOf(reset.rows[0], source, targetLang);
    }
    const raced = await loadTranslationRow(pool, intelId, targetLang, source.hash);
    if (raced?.status === "pending" || raced?.status === "running") {
      enqueueTranslation(pool, raced.id, { prewarm });
    }
    return stateOf(raced, source, targetLang);
  }

  if (!translateAgentId()) throw fail("translation_unavailable");
  if (onGenerate) await onGenerate();
  const inserted = await pool.query(
    `INSERT INTO translations (intel_id, target_lang, source_lang, source_hash, agent, prompt_version)
     VALUES ($1::uuid, $2, $3, $4, $5, $6)
     ON CONFLICT (intel_id, target_lang, source_hash) DO NOTHING
     RETURNING id, status, body_md`,
    [intelId, targetLang, source.language, source.hash, translateAgentId(), TRANSLATION_PROMPT_VERSION]
  );
  if (inserted.rows[0]) {
    enqueueTranslation(pool, inserted.rows[0].id, { prewarm });
    return stateOf(inserted.rows[0], source, targetLang);
  }
  // Another request inserted the same key between our SELECT and INSERT.
  const raced = await loadTranslationRow(pool, intelId, targetLang, source.hash);
  if (raced?.status === "pending" || raced?.status === "running") {
    enqueueTranslation(pool, raced.id, { prewarm });
  }
  return stateOf(raced, source, targetLang);
}

// ---- queue ----------------------------------------------------------------

function makeQueue(concurrency) {
  return { ids: [], queued: new Set(), concurrency, pumping: false };
}

const primaryQueue = makeQueue(TRANSLATION_CONCURRENCY);
const prewarmQueue = makeQueue(1);
const running = new Set();
let queuePool = null;

function enqueueTranslation(pool, id, { prewarm = false } = {}) {
  if (!translateAgentId() || !id) return;
  const targetQueue = prewarm ? prewarmQueue : primaryQueue;
  if (running.has(id) || targetQueue.queued.has(id)) return;
  // A user click may promote a prewarmed waiting card into the primary queue.
  // Background prewarm, on the other hand, never queues work already waiting
  // for a reader.
  if (prewarm && primaryQueue.queued.has(id)) return;
  targetQueue.queued.add(id);
  targetQueue.ids.push(id);
  queuePool = queuePool || pool;
  pumpTranslationQueue(targetQueue);
}

function pumpTranslationQueue(targetQueue) {
  if (targetQueue.pumping) return;
  targetQueue.pumping = true;
  let active = 0;
  const step = () => {
    while (active < targetQueue.concurrency) {
      const id = targetQueue.ids.shift();
      if (!id) break;
      targetQueue.queued.delete(id);
      if (running.has(id)) continue;
      running.add(id);
      active += 1;
      const run = async () => {
        try {
          await processTranslationJob(queuePool, id);
        } catch (error) {
          console.error(`[translation] ${id}: ${String(error?.message || error).slice(0, 200)}`);
        } finally {
          running.delete(id);
          active -= 1;
          step();
        }
      };
      void run();
    }
    if (active === 0 && targetQueue.ids.length === 0) targetQueue.pumping = false;
  };
  step();
}

function failureCodeOf(error) {
  if (error?.code === "not_found") return "source_unavailable";
  return String(error?.message || error?.code || "translation_failed").replace(/\s+/g, " ").trim().slice(0, 160) || "translation_failed";
}

async function markFailed(pool, id, error) {
  const code = failureCodeOf(error);
  await pool.query(
    `UPDATE translations
        SET status = 'failed', body_md = NULL, error = $2, updated_at = now()
      WHERE id = $1 AND status = 'running'`,
    [id, code]
  );
  const detail = error?.detail ? ` (${String(error.detail).slice(0, 200)})` : "";
  console.error(`[translation] ${id}: ${code}${detail}`);
}

async function processTranslationJob(pool, id) {
  const claimed = await pool.query(
    `UPDATE translations
        SET status = 'running', attempts = attempts + 1, started_at = now(), updated_at = now(), error = NULL
      WHERE id = $1 AND status = 'pending'
      RETURNING id, intel_id, target_lang, source_lang, source_hash`,
    [id]
  );
  const job = claimed.rows[0];
  if (!job) return;

  try {
    const row = await loadPublicRow(pool, job.intel_id);
    const source = translationSourceOf(row);
    if (!source || source.hash !== job.source_hash || source.language !== job.source_lang) {
      throw fail("source_changed");
    }
    if (source.body.length > MAX_TRANSLATION_SOURCE) throw fail("source_too_long");
    const result = await runTranslationAgent({
      sourceLang: source.language,
      targetLang: job.target_lang,
      sourceBody: source.body,
    });
    await pool.query(
      `UPDATE translations
          SET status = 'ready', body_md = $2, error = NULL, agent = $3, model = $4,
              prompt_version = $5, usage = $6::jsonb, updated_at = now()
        WHERE id = $1 AND status = 'running'`,
      [
        id,
        result.body,
        result.agent,
        result.model,
        result.promptVersion,
        result.usage ? JSON.stringify(result.usage) : null,
      ]
    );
  } catch (error) {
    await markFailed(pool, id, error);
  }
}

export async function resumePendingTranslations(pool) {
  if (!translateAgentId()) return 0;
  // One backend process owns the queue. Any job still marked running at boot
  // belonged to the previous process and is safe to run again.
  await pool.query(
    `UPDATE translations
        SET status = 'pending', started_at = NULL, updated_at = now()
      WHERE status = 'running'`
  );
  const { rows } = await pool.query(
    `SELECT id FROM translations WHERE status = 'pending' ORDER BY created_at ASC, id ASC`
  );
  queuePool = queuePool || pool;
  for (const row of rows) enqueueTranslation(pool, row.id);
  return rows.length;
}

// Publish-time and startup prewarm. They use a one-worker background queue so
// a reader click still gets a worker of its own if a prewarm job is running.
export async function prewarmTranslations(pool, intelId) {
  if (!translateAgentId()) return [];
  let row;
  try {
    row = await loadPublicRow(pool, intelId);
  } catch (error) {
    if (error?.code === "not_found") return [];
    throw error;
  }
  const source = translationSourceOf(row);
  if (!source) return [];
  const states = [];
  for (const targetLang of LOCALES) {
    if (sameLanguage(source.language, targetLang)) continue;
    try {
      states.push(await ensureTranslation(pool, intelId, targetLang, { prewarm: true }));
    } catch (error) {
      if (error?.code !== "translation_unavailable") {
        console.error(
          `[translation] prewarm ${intelId} ${targetLang}: ${String(error?.message || error).slice(0, 200)}`
        );
      }
    }
  }
  return states;
}

const PREWARM_RECENT_LIMIT = 10;

export async function prewarmRecentTranslations(pool, limit = PREWARM_RECENT_LIMIT) {
  if (!translateAgentId()) return 0;
  const bounded = Math.max(0, Math.min(50, Math.floor(Number(limit) || 0)));
  if (!bounded) return 0;
  const { rows } = await pool.query(
    `SELECT id FROM intel
      WHERE verdict = 'passed' AND is_public
      ORDER BY created_at DESC, id DESC
      LIMIT $1`,
    [bounded]
  );
  let jobs = 0;
  for (const row of rows) {
    try {
      const states = await prewarmTranslations(pool, row.id);
      jobs += states.filter((state) => state?.status === "pending" || state?.status === "running").length;
    } catch (error) {
      console.error(`[translation] prewarm ${row.id}: ${String(error?.message || error).slice(0, 200)}`);
    }
  }
  return jobs;
}
