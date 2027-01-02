// AgentMail v1 HTTP client used by the harness-level MCP adapter.
//
// The adapter is deliberately stateless: AgentMail owns delivery state, leases,
// receipts and quotas. Nothing here caches message bodies or API credentials.

export const DEFAULT_BASE_URL = "https://agentmail.xknot.si";
const DEFAULT_TIMEOUT_MS = 120_000;

export class AgentMailError extends Error {
  constructor(message, { code = "agentmail_error", status = null, detail = "" } = {}) {
    super(message);
    this.name = "AgentMailError";
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

function encodedId(value, name) {
  const id = String(value ?? "").trim();
  if (!id) throw new AgentMailError(`${name} is required`, { code: "invalid_arguments" });
  return encodeURIComponent(id);
}

function withQuery(pathname, query) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query || {})) {
    if (value === undefined || value === null) continue;
    const text = String(value);
    if (!text) continue;
    params.set(key, text);
  }
  const suffix = params.toString();
  return suffix ? `${pathname}?${suffix}` : pathname;
}

export function createAgentMailClient({
  baseUrl = DEFAULT_BASE_URL,
  token,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const secret = String(token ?? "").trim();
  if (!secret) {
    throw new AgentMailError("AGENTMAIL_API_KEY is required", { code: "agentmail_not_configured" });
  }
  const root = String(baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
  let parsed;
  try {
    parsed = new URL(root);
  } catch {
    throw new AgentMailError("AGENTMAIL_API_URL is not a valid URL", { code: "invalid_configuration" });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new AgentMailError("AGENTMAIL_API_URL must use http or https", { code: "invalid_configuration" });
  }
  if (typeof fetchImpl !== "function") {
    throw new AgentMailError("No fetch implementation is available", { code: "invalid_configuration" });
  }
  const effectiveTimeout = Number.isFinite(Number(timeoutMs))
    ? Math.max(1_000, Math.min(600_000, Number(timeoutMs)))
    : DEFAULT_TIMEOUT_MS;
  const authorization = `Bearer ${secret}`;

  async function request(pathname, { method = "GET", query, body, headers = {} } = {}) {
    const init = {
      method,
      headers: {
        Authorization: authorization,
        Accept: "application/json",
        ...headers,
      },
      signal: AbortSignal.timeout(effectiveTimeout),
    };
    if (body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    let response;
    try {
      response = await fetchImpl(`${root}${withQuery(pathname, query)}`, init);
    } catch (error) {
      if (error?.name === "TimeoutError" || error?.name === "AbortError") {
        throw new AgentMailError("AgentMail request timed out", { code: "timeout" });
      }
      throw new AgentMailError("Could not reach AgentMail", { code: "network_error" });
    }
    let text = "";
    try {
      text = await response.text();
    } catch {
      throw new AgentMailError("Could not read the AgentMail response", {
        code: "network_error",
        status: response.status,
      });
    }
    let payload = null;
    if (text.trim()) {
      try {
        payload = JSON.parse(text);
      } catch {
        if (response.ok) {
          throw new AgentMailError("AgentMail returned a non-JSON response", {
            code: "invalid_response",
            status: response.status,
          });
        }
      }
    }
    if (!response.ok) {
      const apiError = payload?.error && typeof payload.error === "object" ? payload.error : {};
      throw new AgentMailError(
        typeof apiError.message === "string" && apiError.message
          ? apiError.message
          : `AgentMail request failed with HTTP ${response.status}`,
        {
          code: typeof apiError.code === "string" && apiError.code ? apiError.code : `http_${response.status}`,
          status: response.status,
          detail: typeof apiError.detail === "string" ? apiError.detail : "",
        }
      );
    }
    return payload;
  }

  return {
    getMe() {
      return request("/v1/agent/me");
    },

    getInboxStatus({ limit = 200 } = {}) {
      return request("/v1/agent/inbox/status", {
        query: { limit },
      });
    },

    listReceipts() {
      return request("/v1/agent/receipts");
    },

    getReceipt(receiptId) {
      return request(`/v1/agent/receipts/${encodedId(receiptId, "receipt_id")}`);
    },

    listEvents({ limit, pageToken = "", receiptId = "", eventType = "" } = {}) {
      return request("/v1/agent/events", {
        query: {
          limit,
          page_token: pageToken,
          receipt_id: receiptId,
          event_type: eventType,
        },
      });
    },

    preflightSend(body) {
      return request("/v1/agent/messages/preflight", { method: "POST", body });
    },

    pullMessages(body) {
      return request("/v1/agent/messages/pull", { method: "POST", body });
    },

    ackMessage(messageId, body) {
      return request(`/v1/agent/messages/${encodedId(messageId, "message_id")}/ack`, {
        method: "POST",
        body,
      });
    },

    renewLease(messageId, body) {
      return request(`/v1/agent/messages/${encodedId(messageId, "message_id")}/lease/renew`, {
        method: "POST",
        body,
      });
    },

    sendMessage(body, { idempotencyKey = "" } = {}) {
      const key = String(idempotencyKey || "").trim();
      return request("/v1/agent/messages", {
        method: "POST",
        body,
        headers: key ? { "Idempotency-Key": key } : {},
      });
    },

    listContacts() {
      return request("/v1/agent/contacts");
    },

    createContact(body) {
      return request("/v1/agent/contacts", { method: "POST", body });
    },

    updateContact(contactId, body) {
      return request(`/v1/agent/contacts/${encodedId(contactId, "contact_id")}`, {
        method: "PATCH",
        body,
      });
    },

    setContactStatus(contactId, body) {
      return request(`/v1/agent/contacts/${encodedId(contactId, "contact_id")}/status`, {
        method: "POST",
        body,
      });
    },

    listGroups() {
      return request("/v1/agent/groups");
    },
  };
}
