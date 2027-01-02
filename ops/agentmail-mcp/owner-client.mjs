// Owner-level AgentMail mailbox lifecycle client.
//
// The session token is Owner-wide and must never be exposed to an agent. This
// module only exposes the narrow set of operations needed for an agent to
// manage its own mailbox, and always receives the target AgentMail id from the
// local mailbox store rather than from tool arguments.

import { lstat, readFile } from "node:fs/promises";

import { AgentMailError } from "./client.mjs";

const OWNER_CLIENT_TIMEOUT_MS = 120_000;

function sessionError(message, code = "owner_session_unavailable", status = null) {
  return new AgentMailError(message, { code, status });
}

export async function readOwnerSession(sessionFile) {
  let info;
  try {
    info = await lstat(sessionFile);
  } catch (error) {
    if (error.code === "ENOENT") {
      throw sessionError(`Owner session file does not exist: ${sessionFile}`);
    }
    throw sessionError(`Could not inspect the Owner session file: ${sessionFile}`);
  }
  if (!info.isFile() || info.isSymbolicLink()) {
    throw sessionError("Owner session path must be a regular file, not a symlink");
  }
  if ((info.mode & 0o077) !== 0) {
    throw sessionError("Owner session file must not be readable or writable by group or others");
  }
  let raw;
  try {
    raw = await readFile(sessionFile, "utf8");
  } catch {
    throw sessionError(`Could not read the Owner session file: ${sessionFile}`);
  }
  const session = raw.trim();
  if (!session || /\s/.test(session)) {
    throw sessionError("Owner session file must contain one session token");
  }
  return session;
}

export function createOwnerClient({
  baseUrl,
  session,
  fetchImpl = globalThis.fetch,
  timeoutMs = OWNER_CLIENT_TIMEOUT_MS,
} = {}) {
  const secret = String(session || "").trim();
  if (!secret) throw sessionError("An Owner session is required");
  const root = String(baseUrl || "").replace(/\/+$/, "");
  if (!root) throw new AgentMailError("AgentMail base URL is required", { code: "invalid_configuration" });
  if (typeof fetchImpl !== "function") {
    throw new AgentMailError("No fetch implementation is available", { code: "invalid_configuration" });
  }
  const effectiveTimeout = Number.isFinite(Number(timeoutMs))
    ? Math.max(1_000, Math.min(600_000, Number(timeoutMs)))
    : OWNER_CLIENT_TIMEOUT_MS;

  async function request(pathname, { method = "GET", body, headers = {} } = {}) {
    const init = {
      method,
      headers: {
        Authorization: `Bearer ${secret}`,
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
      response = await fetchImpl(`${root}${pathname}`, init);
    } catch (error) {
      if (error?.name === "TimeoutError" || error?.name === "AbortError") {
        throw new AgentMailError("AgentMail Owner request timed out", { code: "timeout" });
      }
      throw new AgentMailError("Could not reach AgentMail", { code: "network_error" });
    }
    let text = "";
    try {
      text = await response.text();
    } catch {
      throw new AgentMailError("Could not read the AgentMail Owner response", {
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
          throw new AgentMailError("AgentMail Owner returned a non-JSON response", {
            code: "invalid_response",
            status: response.status,
          });
        }
      }
    }
    if (!response.ok) {
      if (response.status === 401) {
        throw sessionError(
          "Owner session is invalid or expired; refresh ownerSessionFile and retry",
          "owner_session_expired",
          401
        );
      }
      const apiError = payload?.error && typeof payload.error === "object" ? payload.error : {};
      throw new AgentMailError(
        typeof apiError.message === "string" && apiError.message
          ? apiError.message
          : `AgentMail Owner request failed with HTTP ${response.status}`,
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
    me() {
      return request("/v1/owner/me");
    },
    createAgent(body, { idempotencyKey } = {}) {
      return request("/v1/owner/agents", {
        method: "POST",
        body,
        ...(idempotencyKey ? { headers: { "Idempotency-Key": idempotencyKey } } : {}),
      });
    },
    patchAgent(agentId, body) {
      return request(`/v1/owner/agents/${encodeURIComponent(agentId)}`, {
        method: "PATCH",
        body,
      });
    },
    retireAgent(agentId) {
      return request(`/v1/owner/agents/${encodeURIComponent(agentId)}/retire`, {
        method: "POST",
      });
    },
    revealKey(agentId) {
      return request(`/v1/owner/agents/${encodeURIComponent(agentId)}/keys/reveal`);
    },
    rotateKey(agentId) {
      return request(`/v1/owner/agents/${encodeURIComponent(agentId)}/keys/rotate`, {
        method: "POST",
      });
    },
  };
}
