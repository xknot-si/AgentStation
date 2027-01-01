// Public, read-only web API. Writing content comes from the site mailbox only.

import { Router } from "express";
import fs from "node:fs";
import path from "node:path";
import { countTodayIntel, listPublicIntel, loadPublicIntel, presentIntelRows } from "../intel.js";
import { ensureTranslation, getTranslationState } from "../translations.js";
import { translateAgentId } from "../agents/translate.js";
import { listFacets } from "../facets.js";
import { brandView, siteTimeZone } from "../profile.js";
import { DEFAULT_SITE_LOCALE, isLocale, parseLocale } from "@knot/locale";
import { publicBoardEnabled, siteConfig } from "../system.js";
import { ensureUploadDir, ensureCardImage } from "../uploads.js";
import { ensureSharePoster } from "../sharePoster.js";
import { readableBlobPath } from "../storage.js";
import { isInlineRenderableMime } from "../uploadStore.js";
import { allow, retryAfterSeconds } from "../rateLimit.js";
import { localMailReady } from "../mailClient.js";
import {
  confirmSubscription,
  requestSubscription,
  sendSubscriptionConfirmation,
  unsubscribeSubscription,
} from "../subscriptions.js";
import { subscriptionLandingPage } from "../subscriptionMail.js";

const INTEL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ANON_CACHE = "public, max-age=10";
const MEDIA_CACHE = "public, max-age=86400";
const SUBSCRIBE_RATE = { limit: 8, windowMs: 10 * 60_000 };
// Only cache misses/resets count. A reader clicking through cards should not
// spend the generation quota on translations that are already cached.
const TRANSLATION_RATE = { limit: 20, windowMs: 60_000 };

function intelRecord(row) {
  return { role: "intel", ...row };
}

function disposition(name) {
  const base = String(name || "file").split(/[/\\]/).pop() || "file";
  const ascii = base.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(base)}`;
}

export function webRouter({
  pool,
  uploadDir,
  profile,
  board,
  publicWebOrigin = "",
  subscriptionEnabled = false,
  sendSubscription = sendSubscriptionConfirmation,
}) {
  ensureUploadDir(uploadDir);
  const router = Router();

  const siteView = () => {
    const site = profile?.view?.().site || null;
    return {
      site: siteConfig(),
      brand: brandView(site),
      defaultLocale: parseLocale(site?.locale) || DEFAULT_SITE_LOCALE,
      subscription: { enabled: Boolean(subscriptionEnabled), mailReady: localMailReady() },
      translation: { enabled: Boolean(translateAgentId()) },
    };
  };

  const readBoardVersion = async () => {
    if (typeof board !== "function") return null;
    try {
      return (await board())?.version || null;
    } catch {
      return null;
    }
  };

  router.get("/site", async (_req, res) => {
    res.set("Cache-Control", ANON_CACHE);
    res.json({ ...siteView(), boardVersion: await readBoardVersion() });
  });

  router.get("/board", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const snapshot = publicBoardEnabled() && typeof board === "function" ? await board().catch(() => null) : null;
    if (!snapshot) return res.status(410).json({ error: "board_unavailable" });
    const etag = `"${snapshot.version || "unknown"}"`;
    res.set("ETag", etag);
    const offered = String(req.headers["if-none-match"] || "")
      .split(",")
      .map((tag) => tag.trim())
      .filter(Boolean);
    if (offered.some((tag) => tag === etag || tag === `W/${etag}`)) return res.status(304).end();
    res.json(snapshot);
  });

  router.get("/today", async (_req, res) => {
    res.set("Cache-Control", ANON_CACHE);
    const counts = publicBoardEnabled()
      ? await countTodayIntel(pool, siteTimeZone(profile?.view?.().site))
      : null;
    res.json({ counts });
  });

  router.get("/facets", async (_req, res) => {
    res.set("Cache-Control", ANON_CACHE);
    res.json(await listFacets(pool));
  });

  router.get("/information", async (req, res) => {
    res.set("Cache-Control", ANON_CACHE);
    const before = String(req.query.before || "").trim();
    if (before && !INTEL_ID.test(before)) return res.status(400).json({ error: "bad_before" });
    const filters = {
      category: req.query.category,
      topic: req.query.topic,
      author: req.query.author,
    };
    const rows = await listPublicIntel(pool, 31, before || null, filters);
    const page = rows.slice(0, 30);
    const information = (await presentIntelRows(pool, page)).map(intelRecord);
    const hasMore = rows.length > 30;
    res.json({
      information,
      nextBefore: hasMore ? page[page.length - 1].id : null,
      hasMore,
    });
  });

  router.get("/intel/:id", async (req, res) => {
    res.set("Cache-Control", ANON_CACHE);
    if (!INTEL_ID.test(String(req.params.id || ""))) return res.status(404).json({ error: "not_found" });
    const record = await loadPublicIntel(pool, req.params.id);
    if (!record) return res.status(404).json({ error: "not_found" });
    res.json(intelRecord(record));
  });

  const translationError = (res, error) => {
    if (error?.code === "too_many") {
      if (error.retryAfter) res.set("Retry-After", String(error.retryAfter));
      return res.status(429).json({ error: "too_many" });
    }
    if (error?.code === "not_found") return res.status(404).json({ error: "not_found" });
    if (error?.code !== "translation_unavailable") console.error(error);
    return res.status(503).json({ error: "process_unavailable" });
  };

  router.get("/intel/:id/translation", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const id = String(req.params.id || "");
    if (!INTEL_ID.test(id)) return res.status(404).json({ error: "not_found" });
    const lang = String(req.query.lang || "").trim();
    if (!isLocale(lang)) return res.status(400).json({ error: "bad_language" });
    try {
      return res.json(await getTranslationState(pool, id, lang));
    } catch (error) {
      return translationError(res, error);
    }
  });

  router.post("/intel/:id/translation", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const id = String(req.params.id || "");
    if (!INTEL_ID.test(id)) return res.status(404).json({ error: "not_found" });
    const lang = String(req.body?.lang || "").trim();
    if (!isLocale(lang)) return res.status(400).json({ error: "bad_language" });
    const clientKey = `translation:${req.ip || req.socket?.remoteAddress || "local"}`;
    try {
      const state = await ensureTranslation(pool, id, lang, {
        onGenerate: () => {
          if (allow(clientKey, TRANSLATION_RATE.limit, TRANSLATION_RATE.windowMs)) return;
          const error = new Error("too_many");
          error.code = "too_many";
          error.retryAfter = retryAfterSeconds(clientKey, TRANSLATION_RATE.windowMs);
          throw error;
        },
      });
      return res.status(state.status === "pending" ? 202 : 200).json(state);
    } catch (error) {
      return translationError(res, error);
    }
  });

  router.get("/intel/:id/share", async (req, res) => {
    const id = String(req.params.id || "");
    if (!INTEL_ID.test(id)) return res.status(404).json({ error: "not_found" });
    try {
      const file = await ensureSharePoster(pool, id, uploadDir);
      if (!file) return res.status(404).json({ error: "not_found" });
      const etag = `"${path.basename(file)}"`;
      if (req.headers["if-none-match"] === etag) return res.status(304).end();
      res.setHeader("Content-Type", "image/jpeg");
      res.setHeader("Content-Disposition", disposition("knot.jpg"));
      res.setHeader("Content-Length", fs.statSync(file).size);
      res.setHeader("ETag", etag);
      res.setHeader("Cache-Control", "no-cache");
      fs.createReadStream(file).pipe(res);
    } catch (error) {
      if (error.code === "not_found") return res.status(404).json({ error: "not_found" });
      console.error(error);
      if (!res.headersSent) res.status(503).json({ error: "process_unavailable" });
    }
  });

  // ---- email subscriptions ----
  const subscriptionSite = () => profile?.view?.().site || null;
  const subscriptionPage = (res, status, kind, locale) => {
    res
      .status(status)
      .set({
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        "X-Robots-Tag": "noindex, nofollow",
      })
      .type("html")
      .send(subscriptionLandingPage({ kind, locale, site: subscriptionSite(), origin: publicWebOrigin }));
  };

  router.post("/subscriptions", async (req, res) => {
    res.set("Cache-Control", "no-store");
    if (!subscriptionEnabled) return res.status(404).json({ error: "not_found" });
    const key = `subscription:${req.ip || req.socket?.remoteAddress || "local"}`;
    if (!allow(key, SUBSCRIBE_RATE.limit, SUBSCRIBE_RATE.windowMs)) {
      const wait = retryAfterSeconds(key, SUBSCRIBE_RATE.windowMs);
      if (wait) res.set("Retry-After", String(wait));
      return res.status(429).json({ error: "too_many" });
    }
    try {
      const result = await requestSubscription(pool, {
        email: req.body?.email,
        locale: req.body?.locale,
        siteLocale: siteView().defaultLocale,
        now: new Date(),
      });
      if (result.error) return res.status(400).json({ error: "bad_email" });
      if (result.state === "pending") {
        try {
          await sendSubscription({
            to: result.subscription.email,
            locale: result.subscription.locale,
            token: result.token,
            unsubscribeToken: result.subscription.unsubscribe_token,
            site: subscriptionSite(),
            origin: publicWebOrigin,
          });
        } catch (error) {
          const unavailable = error?.code === "mail_unavailable";
          console.error(`[mail] 订阅确认信没有寄出（${String(error?.code || error?.message || "mail_failed").slice(0, 120)}）`);
          return res.status(503).json({ error: unavailable ? "mail_unavailable" : "mail_failed" });
        }
      }
      return res.status(202).json({ ok: true });
    } catch (error) {
      console.error(`[subscription] 订阅请求处理失败：${String(error?.code || error?.message || "error").slice(0, 120)}`);
      return res.status(503).json({ error: "process_unavailable" });
    }
  });

  router.get("/subscriptions/confirm", async (req, res, next) => {
    res.set("Referrer-Policy", "no-referrer");
    try {
      const confirmed = await confirmSubscription(pool, String(req.query.token || ""));
      if (!confirmed) return subscriptionPage(res, 400, "invalid", siteView().defaultLocale);
      return subscriptionPage(res, 200, "confirmed", confirmed.locale);
    } catch (error) {
      next(error);
    }
  });

  const unsubscribe = async (req, res, next) => {
    res.set("Referrer-Policy", "no-referrer");
    try {
      const removed = await unsubscribeSubscription(pool, String(req.query.token || ""));
      if (!removed) return subscriptionPage(res, 400, "invalid", siteView().defaultLocale);
      return subscriptionPage(res, 200, "unsubscribed", removed.locale);
    } catch (error) {
      next(error);
    }
  };

  router.get("/subscriptions/unsubscribe", unsubscribe);
  router.post("/subscriptions/unsubscribe", unsubscribe);

  // A file is public only while an actually public record references it.
  async function readableUpload(req) {
    const id = String(req.params.id || "");
    if (!INTEL_ID.test(id)) return null;
    const { rows } = await pool.query(
      `SELECT u.storage_name, u.mime, u.original_name
         FROM uploads u
        WHERE u.id = $1
          AND EXISTS (
            SELECT 1
              FROM intel_files f
              JOIN intel i ON i.id = f.intel_id
             WHERE f.upload_id = u.id
               AND i.is_public
               AND i.verdict = 'passed'
          )`,
      [id]
    );
    if (!rows.length) return null;
    const row = rows[0];
    if (String(row.mime || "").toLowerCase() === "image/svg+xml") return null;
    const filePath = readableBlobPath(uploadDir, row.storage_name);
    if (!fs.existsSync(filePath)) return null;
    return { row, filePath, image: String(row.mime || "").startsWith("image/") };
  }

  router.get("/uploads/:id/display", async (req, res) => {
    const opened = await readableUpload(req);
    if (!opened?.image) return res.status(404).end();
    res.set("X-Content-Type-Options", "nosniff");
    try {
      const display = await ensureCardImage(uploadDir, opened.row.storage_name);
      res.set("Cache-Control", MEDIA_CACHE);
      res.type("image/jpeg");
      fs.createReadStream(display).pipe(res);
    } catch {
      res.set("Cache-Control", "no-store");
      res.type(opened.row.mime);
      fs.createReadStream(opened.filePath).pipe(res);
    }
  });

  router.get("/uploads/:id", async (req, res) => {
    const opened = await readableUpload(req);
    if (!opened) return res.status(404).end();
    res.set("Cache-Control", MEDIA_CACHE);
    res.set("X-Content-Type-Options", "nosniff");
    if (isInlineRenderableMime(opened.row.mime)) {
      res.type(opened.row.mime);
    } else {
      res.set("Content-Type", "application/octet-stream");
      res.set("Content-Disposition", disposition(opened.row.original_name || opened.row.storage_name));
    }
    fs.createReadStream(opened.filePath).pipe(res);
  });

  return router;
}
