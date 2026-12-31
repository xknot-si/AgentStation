// WebUI 的请求层：公开内容读取、邮件订阅与分享长图下载。

const REQUEST_TIMEOUT_MS = 15000;

function requestOptions(options) {
  return {
    ...options,
    credentials: "include",
    headers: {
      ...(options.body instanceof FormData ? {} : { "Content-Type": "application/json" }),
      ...(options.headers || {}),
    },
  };
}

async function send(path, options, timeout) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(path, { ...requestOptions(options), signal: controller.signal });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const error = new Error(data.error || res.statusText);
      error.code = data.error || "request_failed";
      error.status = res.status;
      error.retryAfter = Number(res.headers.get("Retry-After")) || 0;
      throw error;
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

async function request(path, options = {}) {
  const method = String(options.method || "GET").toUpperCase();
  const timeout = Number(options.timeout) > 0 ? Number(options.timeout) : REQUEST_TIMEOUT_MS;
  try {
    return await send(path, options, timeout);
  } catch (error) {
    // 读请求遇网络抖动重试一次；写请求不重试，点赞的重放交给服务端幂等。
    if (method === "GET" && !options.retried && (error.name === "AbortError" || error instanceof TypeError)) {
      return send(path, { ...options, retried: true }, timeout);
    }
    if (error.name === "AbortError") {
      const timeoutError = new Error("timeout");
      timeoutError.code = "timeout";
      throw timeoutError;
    }
    throw error;
  }
}

export function getSite() {
  return request("/api/web/site");
}

export function listInformation(before, filters = {}) {
  const query = new URLSearchParams();
  if (before) query.set("before", String(before));
  const author = String(filters.author || "").trim();
  if (author) query.set("author", author);
  const category = String(filters.category || "").trim();
  if (category) query.set("category", category);
  const topic = String(filters.topic || "").trim();
  if (topic) query.set("topic", topic);
  const suffix = query.toString() ? `?${query.toString()}` : "";
  return request(`/api/web/information${suffix}`);
}

export function getFacets() {
  return request("/api/web/facets");
}

function intelPath(id, suffix = "") {
  return `/api/web/intel/${encodeURIComponent(String(id ?? "").trim())}${suffix}`;
}

export function getInformation(id) {
  return request(intelPath(id));
}

// 按需翻译：POST 确保一个目标语译文存在（命中缓存会立即返回，否则入队）；
// GET 只读状态，由卡片轮询。翻译 agent 不在请求线程里跑。
export function ensureTranslation(id, lang) {
  return request(intelPath(id, "/translation"), {
    method: "POST",
    body: JSON.stringify({ lang: String(lang || "") }),
  });
}

export function fetchTranslation(id, lang) {
  const query = new URLSearchParams({ lang: String(lang || "") });
  return request(`${intelPath(id, "/translation")}?${query.toString()}`);
}

export function getToday() {
  return request("/api/web/today");
}

function downloadName(header, fallback) {
  const named = /filename\*=UTF-8''([^;]+)/i.exec(header || "");
  if (named) {
    try {
      return decodeURIComponent(named[1]);
    } catch {
      /* use the plain name below */
    }
  }
  const plain = /filename="([^"]*)"/.exec(header || "");
  return plain?.[1] || fallback;
}

function saveResponseFile(res, fallback) {
  return res.blob().then((blob) => {
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = downloadName(res.headers.get("content-disposition"), fallback);
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  });
}

// 分享长图：服务端按这条公开记录生成 JPEG，浏览器直接存成文件。
export async function downloadShare(id) {
  const res = await fetch(intelPath(id, "/share"), { credentials: "include" });
  const type = res.headers.get("content-type") || "";
  if (!res.ok || type.includes("json")) {
    const data = await res.json().catch(() => ({}));
    const error = new Error(data.error || res.statusText);
    error.code = data.error || "request_failed";
    error.status = res.status;
    throw error;
  }
  await saveResponseFile(res, "knot.jpg");
}

// 邮件订阅：留下邮箱，后台发一封确认信。回答总是同一句，不透露这个邮箱是否已经订阅。
export function subscribeEmail(email, locale) {
  return request("/api/web/subscriptions", {
    method: "POST",
    body: JSON.stringify({ email: String(email || "").trim(), locale: String(locale || "") }),
  });
}
