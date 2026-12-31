// Public station profile consumed by the XKnot hub. Only the issued identity and
// the site's self-description are exposed; no credentials or admin information.

import { Router } from "express";
import { FORMAT_VERSION } from "../profile.js";

function clean(value) {
  return String(value ?? "").trim();
}

export function federationRouter({ profile, publicWebOrigin = "", env = process.env }) {
  const router = Router();

  router.get("/profile", (_req, res) => {
    const instanceId = clean(env.XKNOT_INSTANCE_ID);
    if (!instanceId) return res.status(404).json({ error: "not_joined" });
    const state = profile.view();
    res.set("Cache-Control", "no-cache");
    res.json({
      formatVersion: FORMAT_VERSION,
      issued: {
        id: instanceId,
        url: clean(env.XKNOT_ISSUED_URL).replace(/\/+$/, "") || String(publicWebOrigin || "").replace(/\/+$/, ""),
        since: clean(env.XKNOT_ISSUED_AT) || null,
        tier: clean(env.XKNOT_ISSUED_TIER) || null,
        status: clean(env.XKNOT_ISSUED_STATUS) || null,
      },
      site: state.site,
      updatedAt: state.updatedAt,
    });
  });

  return router;
}
