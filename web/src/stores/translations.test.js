import assert from "node:assert/strict";
import test from "node:test";
import { createPinia, setActivePinia } from "pinia";
import { useTranslationsStore } from "./translations.js";

function stubFetch(handler) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  return () => {
    globalThis.fetch = original;
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("a cached server translation becomes ready immediately", async () => {
  const restore = stubFetch(async (url, options = {}) => {
    assert.match(String(url), /\/api\/web\/intel\/card-1\/translation$/);
    assert.equal(options.method, "POST");
    assert.deepEqual(JSON.parse(options.body), { lang: "en" });
    return jsonResponse({
      status: "ready",
      targetLang: "en",
      sourceLang: "zh",
      sourceHash: "hash-1",
      body: "# Title\n\nHello",
    });
  });
  try {
    setActivePinia(createPinia());
    const store = useTranslationsStore();
    const entry = await store.ensure("card-1", "en", "hash-1");
    assert.equal(entry.status, "ready");
    assert.equal(entry.body, "# Title\n\nHello");
    assert.equal(store.entries["card-1|en|hash-1"].status, "ready");
  } finally {
    restore();
  }
});

test("a failed request records the error and a click can retry it", async () => {
  let calls = 0;
  const restore = stubFetch(async () => {
    calls += 1;
    if (calls === 1) return jsonResponse({ error: "process_unavailable" }, 503);
    return jsonResponse({
      status: "ready",
      targetLang: "en",
      sourceLang: "zh",
      sourceHash: "hash-2",
      body: "# Title\n\nHello again",
    });
  });
  try {
    setActivePinia(createPinia());
    const store = useTranslationsStore();
    const first = await store.ensure("card-2", "en", "hash-2");
    assert.equal(first.status, "failed");
    assert.equal(first.error, "process_unavailable");
    const second = await store.ensure("card-2", "en", "hash-2");
    assert.equal(second.status, "ready");
    assert.equal(second.body, "# Title\n\nHello again");
    assert.equal(calls, 2);
  } finally {
    restore();
  }
});
