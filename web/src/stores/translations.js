import { defineStore } from "pinia";
import { ensureTranslation, fetchTranslation } from "../api.js";
import { translationKey } from "../translation.js";

// Card translations are server-side cache entries; this store only mirrors the
// state the cards need and polls a pending job. Original language stays the
// default: requesting a translation never replaces the source on its own.

const POLL_FIRST_MS = 600;
const POLL_MAX_MS = 1600;
const POLL_MAX_DELAY_MS = 3000;
const MAX_POLL_MS = 600000;

const timers = new Map();
const inflight = new Map();

function stopPolling(key) {
  const timer = timers.get(key);
  if (timer) clearTimeout(timer);
  timers.delete(key);
}

function startPolling(store, key, postId, targetLang, sourceHash) {
  stopPolling(key);
  const startedAt = Date.now();
  let count = 0;
  const tick = async () => {
    timers.delete(key);
    const entry = store.entries[key];
    if (!entry || entry.status !== "pending") return;
    if (Date.now() - startedAt > MAX_POLL_MS) {
      store.failEntry(key, "timeout");
      return;
    }
    try {
      const data = await fetchTranslation(postId, targetLang);
      store.applyResponse(key, data);
    } catch (error) {
      if (error?.status === 400 || error?.status === 404) {
        store.failEntry(key, error.code || "request_failed");
        return;
      }
    }
    const next = store.entries[key];
    if (!next || next.status !== "pending") return;
    count += 1;
    const delay = Math.min(POLL_MAX_DELAY_MS, POLL_FIRST_MS + count * 150);
    const timer = setTimeout(() => {
      void tick();
    }, delay);
    timers.set(key, timer);
  };
  const first = setTimeout(() => {
    void tick();
  }, POLL_FIRST_MS);
  timers.set(key, first);
}

function serverStatus(data) {
  if (data?.status === "running") return "pending";
  if (["pending", "ready", "failed", "not_needed"].includes(data?.status)) return data.status;
  return "failed";
}

export const useTranslationsStore = defineStore("translations", {
  state: () => ({ entries: {} }),
  actions: {
    applyResponse(key, data) {
      const entry = this.entries[key];
      if (!entry) return null;
      if (data?.sourceHash && data.sourceHash !== entry.sourceHash) {
        entry.status = "failed";
        entry.error = "source_changed";
        stopPolling(key);
        return entry;
      }
      const status = serverStatus(data);
      if (status === "ready" && typeof data.body === "string" && data.body) {
        entry.status = "ready";
        entry.body = data.body;
        entry.sourceLang = typeof data.sourceLang === "string" ? data.sourceLang : "";
        entry.error = "";
        stopPolling(key);
      } else if (status === "pending") {
        entry.status = "pending";
        entry.error = "";
        if (typeof data?.sourceLang === "string") entry.sourceLang = data.sourceLang;
      } else if (status === "not_needed") {
        entry.status = "not_needed";
        entry.error = "";
        stopPolling(key);
      } else {
        entry.status = "failed";
        entry.error = status === "failed" ? "translation_failed" : "missing_translation";
        stopPolling(key);
      }
      return entry;
    },
    failEntry(key, code) {
      const entry = this.entries[key];
      if (!entry) return;
      entry.status = "failed";
      entry.error = String(code || "translation_failed");
      stopPolling(key);
    },
    async ensure(postId, targetLang, sourceHash) {
      if (!postId || !targetLang || !sourceHash) return null;
      const key = translationKey(postId, targetLang, sourceHash);
      const current = this.entries[key];
      if (current?.status === "ready") return current;
      if (current?.status === "pending") {
        if (!timers.has(key) && !inflight.has(key)) {
          startPolling(this, key, postId, targetLang, sourceHash);
        }
        return current;
      }
      if (inflight.has(key)) return inflight.get(key);
      this.entries[key] = {
        status: "pending",
        body: "",
        targetLang,
        sourceHash,
        sourceLang: "",
        error: "",
      };
      const job = (async () => {
        try {
          const data = await ensureTranslation(postId, targetLang);
          this.applyResponse(key, data);
          if (this.entries[key]?.status === "pending") {
            startPolling(this, key, postId, targetLang, sourceHash);
          }
          return this.entries[key];
        } catch (error) {
          this.failEntry(key, error?.code || "request_failed");
          return this.entries[key];
        } finally {
          inflight.delete(key);
        }
      })();
      inflight.set(key, job);
      return job;
    },
  },
});
