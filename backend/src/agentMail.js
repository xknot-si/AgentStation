// AgentMail v1 的共享客户端：配置、发送和回执/投递状态查询。
// 收信轮询有 lease 缓存，留在 emailSubmissions.js；这里只给回信和投递追踪用。

export function agentMailSettings(env = process.env) {
  const token = String(env.KNOT_EDITOR_EMAIL_AGENTMAIL_TOKEN || "").trim();
  if (!token) return null;
  const baseUrl = String(env.KNOT_EDITOR_EMAIL_AGENTMAIL_URL || "").trim() || "https://agentmail.xknot.si";
  return { token, baseUrl: baseUrl.replace(/\/+$/, "") };
}

export function createAgentMailApiClient({
  token,
  baseUrl = "https://agentmail.xknot.si",
  fetchImpl = fetch,
  timeoutMs = 120_000,
} = {}) {
  const root = String(baseUrl || "").replace(/\/+$/, "");
  const authorization = `Bearer ${String(token || "").trim()}`;

  async function request(path, init = {}) {
    const response = await fetchImpl(`${root}${path}`, {
      ...init,
      headers: {
        Authorization: authorization,
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(init.headers || {}),
      },
      signal: init.signal || AbortSignal.timeout(timeoutMs),
    });
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      // 网关错误页不是 JSON 时，只留下 HTTP 状态。
    }
    if (!response.ok) {
      const code = payload?.error?.code || `http_${response.status}`;
      const error = new Error(`AgentMail 接口错误（${code}）`);
      error.code = code;
      error.status = response.status;
      error.detail = payload?.error?.message || "";
      throw error;
    }
    return payload;
  }

  return {
    async sendMessage({ to, subject = "", text = "", inReplyTo = "", idempotencyKey = "" } = {}) {
      const body = {
        to: Array.isArray(to) ? to : [String(to || "").trim()].filter(Boolean),
        subject: String(subject || ""),
        text: String(text ?? ""),
      };
      if (inReplyTo) body.in_reply_to = String(inReplyTo);
      return request("/v1/agent/messages", {
        method: "POST",
        headers: idempotencyKey ? { "Idempotency-Key": String(idempotencyKey) } : {},
        body: JSON.stringify(body),
      });
    },

    async getReceipt(receiptId) {
      return request(`/v1/agent/receipts/${encodeURIComponent(String(receiptId || ""))}`);
    },

    async listEvents({ limit = 50, pageToken = "", receiptId = "", eventType = "" } = {}) {
      const params = new URLSearchParams();
      if (limit) params.set("limit", String(limit));
      if (pageToken) params.set("page_token", pageToken);
      if (receiptId) params.set("receipt_id", receiptId);
      if (eventType) params.set("event_type", eventType);
      const query = params.toString();
      return request(`/v1/agent/events${query ? `?${query}` : ""}`);
    },
  };
}
