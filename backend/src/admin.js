import { timingSafeEqual } from "node:crypto";
import { discardExtract } from "./extracts.js";
import { touchDiscoverBoard } from "./discoverPublish.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WITHIN = /^(\d+)(h|d|w)$/;
const WITHIN_MAX_HOURS = 24 * 366;
const RECENT_LIMIT = 200;

function fail(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

export function isLoopbackAddress(address) {
  const ip = String(address || "").replace(/^::ffff:/, "");
  return ip === "127.0.0.1" || ip === "::1";
}

export function adminDoorAddress(req) {
  const peer = req?.socket?.remoteAddress;
  if (isLoopbackAddress(peer)) return String(req?.ip || peer || "");
  return String(peer || "");
}

export function isIntranetAddress(address) {
  const ip = String(address || "").trim().toLowerCase().replace(/^::ffff:/, "").replace(/%.*$/, "");
  if (isLoopbackAddress(ip)) return true;
  if (ip.includes(":")) {
    const head = Number.parseInt(ip.split(":")[0] || "", 16);
    if (!Number.isFinite(head)) return false;
    return (head & 0xfe00) === 0xfc00 || (head & 0xffc0) === 0xfe80;
  }
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
  if (octets.some((octet) => !(octet >= 0 && octet <= 255))) return false;
  const [first, second] = octets;
  if (first === 10) return true;
  if (first === 192 && second === 168) return true;
  if (first === 172 && second >= 16 && second <= 31) return true;
  return first === 169 && second === 254;
}

export function bearerToken(header) {
  const match = String(header || "").match(/^Bearer\s+(\S+)\s*$/i);
  return match ? match[1] : "";
}

export function tokensMatch(expected, presented) {
  const left = Buffer.from(String(expected || ""));
  const right = Buffer.from(String(presented || ""));
  if (!left.length || left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function clipText(value, max) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? text.slice(0, max) : text;
}

function likeNeedle(value) {
  return `%${String(value).replace(/[%_\\]/g, "")}%`;
}

export function hoursWithin(value) {
  if (value == null || String(value).trim() === "") return null;
  const match = String(value).trim().toLowerCase().match(WITHIN);
  if (!match) throw fail("bad_within");
  const count = Number(match[1]);
  if (!Number.isSafeInteger(count) || count < 1) throw fail("bad_within");
  const hours = match[2] === "h" ? count : match[2] === "d" ? count * 24 : count * 168;
  if (hours > WITHIN_MAX_HOURS) throw fail("bad_within");
  return { hours, within: `${count}${match[2]}` };
}

function presentPost(row) {
  return {
    id: row.id,
    authorName: row.author_name || "",
    body: clipText(row.body, 400),
    category: row.category || "",
    verdict: row.verdict,
    public: row.is_public === true,
    rejectReason: row.reject_reason || "",
    createdAt: row.created_at,
  };
}

export async function listPosts(pool, { q, within, status } = {}) {
  const window = hoursWithin(within);
  const needle = clipText(q, 200);
  const state = ["pending", "passed", "rejected", "removed"].includes(status) ? status : null;
  const params = [];
  let sql = `SELECT id, author_name, body, category, verdict, is_public, reject_reason, created_at, count(*) OVER () AS total
               FROM intel WHERE true`;
  if (state) {
    params.push(state);
    sql += ` AND verdict = $${params.length}`;
  }
  if (window) {
    params.push(window.hours);
    sql += ` AND created_at >= now() - make_interval(hours => $${params.length}::int)`;
  }
  if (needle) {
    params.push(likeNeedle(needle));
    sql += ` AND (body ILIKE $${params.length} OR author_name ILIKE $${params.length} OR category ILIKE $${params.length})`;
  }
  params.push(RECENT_LIMIT);
  sql += ` ORDER BY created_at DESC, id DESC LIMIT $${params.length}`;
  const { rows } = await pool.query(sql, params);
  return {
    within: window ? window.within : null,
    total: rows.length ? Number(rows[0].total) : 0,
    posts: rows.map(presentPost),
  };
}

export async function removePost(pool, id, reason) {
  if (!UUID.test(String(id || ""))) throw fail("not_found");
  const text = clipText(reason, 500);
  if (!text) throw fail("bad_body");
  const { rows } = await pool.query(
    `UPDATE intel
        SET verdict = 'removed', reject_reason = $2, is_public = false, updated_at = now()
      WHERE id = $1 AND verdict <> 'removed'
      RETURNING id`,
    [id, text]
  );
  if (!rows.length) {
    const existing = await pool.query(`SELECT id FROM intel WHERE id = $1`, [id]);
    if (!existing.rows.length) throw fail("not_found");
    return { ok: true, already: true, id };
  }
  await discardExtract(id).catch(() => {});
  touchDiscoverBoard();
  return { ok: true, already: false, id };
}
