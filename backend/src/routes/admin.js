import { Router } from "express";
import { adminDoorAddress, bearerToken, isIntranetAddress, listPosts, removePost, tokensMatch } from "../admin.js";
import { installSystemPolicy, saveSystemPolicy, systemPolicyView } from "../system.js";
import { listSubscriptionsForAdmin, removeSubscription } from "../subscriptions.js";
import { localMailReady } from "../mailClient.js";
import { intelAgentId } from "../agents/openclaw.js";
import { emailSubmissionReady } from "../emailSubmissions.js";

function sendAdminError(res, error) {
  const code = error.code || "internal";
  if (["bad_body", "bad_within", "bad_args", "bad_switch"].includes(code)) {
    return res.status(400).json({ error: code });
  }
  if (code === "not_found") return res.status(404).json({ error: code });
  console.error(error);
  return res.status(500).json({ error: "internal" });
}

export function adminRouter({ pool, token, subscriptionEnabled = false } = {}) {
  const router = Router();
  router.use((req, res, next) => {
    if (!isIntranetAddress(adminDoorAddress(req))) return res.status(404).json({ error: "not_found" });
    if (!String(token || "").trim()) return res.status(503).json({ error: "admin_unconfigured" });
    if (!tokensMatch(String(token).trim(), bearerToken(req.headers.authorization))) {
      return res.status(401).json({ error: "bad_token" });
    }
    res.set("Cache-Control", "no-store");
    next();
  });

  router.get("/status", async (_req, res) => {
    try {
      const { rows } = await pool.query(`
        SELECT
          (SELECT count(*)::int FROM intel) AS total,
          (SELECT count(*)::int FROM intel WHERE verdict = 'passed' AND is_public) AS public,
          (SELECT count(*)::int FROM intel WHERE verdict = 'pending') AS pending,
          (SELECT count(*)::int FROM intel WHERE verdict = 'rejected') AS rejected,
          (SELECT count(*)::int FROM intel WHERE verdict = 'removed') AS removed,
          (SELECT count(*)::int FROM email_subscriptions WHERE status = 'active') AS subscribers,
          (SELECT count(*)::int FROM email_submissions WHERE status = 'failed') AS "failedSubmissions"
      `);
      res.json({
        counts: rows[0] || {},
        editor: { configured: Boolean(intelAgentId()) },
        mail: {
          submissionReady: emailSubmissionReady(process.env),
          localReady: localMailReady(),
        },
        subscription: { enabled: Boolean(subscriptionEnabled) },
        policy: systemPolicyView(),
      });
    } catch (error) {
      console.error(error);
      res.status(503).json({ error: "process_unavailable" });
    }
  });

  router.get("/posts", async (req, res) => {
    try {
      res.json(await listPosts(pool, { q: req.query.q, within: req.query.within, status: req.query.status }));
    } catch (error) {
      sendAdminError(res, error);
    }
  });

  router.post("/posts/:id/remove", async (req, res) => {
    try {
      res.json(await removePost(pool, req.params.id, req.body?.reason));
    } catch (error) {
      sendAdminError(res, error);
    }
  });

  router.get("/subscriptions", async (_req, res) => {
    try {
      res.json(await listSubscriptionsForAdmin(pool));
    } catch (error) {
      sendAdminError(res, error);
    }
  });

  router.post("/subscriptions/:id/remove", async (req, res) => {
    try {
      const removed = await removeSubscription(pool, req.params.id);
      if (!removed) return res.status(404).json({ error: "not_found" });
      res.json(removed);
    } catch (error) {
      sendAdminError(res, error);
    }
  });

  router.get("/system", (_req, res) => res.json(systemPolicyView()));

  router.patch("/system", async (req, res) => {
    try {
      res.json(await saveSystemPolicy(pool, req.body));
    } catch (error) {
      sendAdminError(res, error);
    }
  });

  return router;
}
