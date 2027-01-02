// Multi-tenant AgentMail MCP configuration and access-token resolution.
//
// The harness receives a random MCP access token. The service stores only its
// SHA-256 digest and keeps the underlying AgentMail API key in its own process
// environment. A connection therefore cannot bypass readonly mode by calling
// AgentMail directly, and no tool takes a mailbox or agent argument.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";

import { AgentMailError, DEFAULT_BASE_URL, createAgentMailClient } from "./client.mjs";
import { MODES } from "./tools.mjs";

export const CONFIG_VERSION = 1;
export const ACCESS_TOKEN_PREFIX = "amm_";
export const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024;

const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const ACCESS_TOKEN_HASH = /^[0-9a-f]{64}$/;
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;
const MAILBOX = /^[^@\s]+@[^@\s]+$/;
const TOP_LEVEL_KEYS = new Set([
  "version",
  "site",
  "stationOrigin",
  "listen",
  "allowedOrigins",
  "agentMailBaseUrl",
  "agentMailTimeoutMs",
  "maxBodyBytes",
  "release",
  "agents",
]);
const LISTEN_KEYS = new Set(["host", "port"]);
const AGENT_KEYS = new Set([
  "id",
  "label",
  "mailbox",
  "mode",
  "agentMailTokenEnv",
  "apiUrl",
  "accessTokenHashes",
]);

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertObject(value, label) {
  if (!isObject(value)) throw new TypeError(`${label} must be an object`);
}

function assertKnownKeys(value, allowed, label) {
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length) throw new TypeError(`${label}: unknown field(s): ${unknown.join(", ")}`);
}

function nonEmptyString(value, label) {
  if (typeof value !== "string" || !value.trim()) throw new TypeError(`${label} must be a non-empty string`);
  return value.trim();
}

function optionalString(value, label) {
  if (value === undefined) return undefined;
  return nonEmptyString(value, label);
}

function httpUrl(value, label) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new TypeError(`${label} must be a valid URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new TypeError(`${label} must use http or https`);
  }
  return parsed.href.replace(/\/+$/, "");
}

function boundedInteger(value, label, { min, max, fallback }) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new TypeError(`${label} must be an integer from ${min} to ${max}`);
  }
  return value;
}

export function generateAccessToken() {
  return `${ACCESS_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
}

export function hashAccessToken(token) {
  return createHash("sha256").update(String(token), "utf8").digest("hex");
}

export function parseAgentMailMcpConfig(input) {
  assertObject(input, "AgentMail MCP config");
  assertKnownKeys(input, TOP_LEVEL_KEYS, "AgentMail MCP config");
  if (input.version !== CONFIG_VERSION) {
    throw new TypeError(`AgentMail MCP config version must be ${CONFIG_VERSION}`);
  }

  const site = optionalString(input.site, "site");
  const stationOrigin =
    input.stationOrigin === undefined ? undefined : httpUrl(input.stationOrigin, "stationOrigin");
  if (stationOrigin && !site) throw new TypeError("stationOrigin requires site");

  const listenInput = input.listen === undefined ? {} : input.listen;
  assertObject(listenInput, "listen");
  assertKnownKeys(listenInput, LISTEN_KEYS, "listen");
  const host = nonEmptyString(listenInput.host ?? "127.0.0.1", "listen.host");
  if (listenInput.port === undefined) throw new TypeError("listen.port is required");
  const port = boundedInteger(listenInput.port, "listen.port", { min: 0, max: 65_535, fallback: 0 });

  const allowedOriginsInput = input.allowedOrigins ?? [];
  if (!Array.isArray(allowedOriginsInput)) throw new TypeError("allowedOrigins must be an array");
  const allowedOrigins = allowedOriginsInput.map((value, index) => {
    const origin = httpUrl(nonEmptyString(value, `allowedOrigins[${index}]`), `allowedOrigins[${index}]`);
    let parsed;
    try {
      parsed = new URL(origin);
    } catch {
      throw new TypeError(`allowedOrigins[${index}] must be a valid origin`);
    }
    if (parsed.origin !== origin) {
      throw new TypeError(`allowedOrigins[${index}] must contain only an origin`);
    }
    return origin;
  });

  const agentMailBaseUrl = httpUrl(
    input.agentMailBaseUrl ?? DEFAULT_BASE_URL,
    "agentMailBaseUrl"
  );
  const agentMailTimeoutMs = boundedInteger(input.agentMailTimeoutMs, "agentMailTimeoutMs", {
    min: 1_000,
    max: 600_000,
    fallback: 120_000,
  });
  const maxBodyBytes = boundedInteger(input.maxBodyBytes, "maxBodyBytes", {
    min: 64 * 1024,
    max: 64 * 1024 * 1024,
    fallback: DEFAULT_MAX_BODY_BYTES,
  });
  const release = optionalString(input.release, "release");

  if (!Array.isArray(input.agents) || input.agents.length === 0) {
    throw new TypeError("agents must be a non-empty array");
  }
  const ids = new Set();
  const mailboxes = new Set();
  const allHashes = new Set();
  const agents = input.agents.map((agent, index) => {
    const label = `agents[${index}]`;
    assertObject(agent, label);
    assertKnownKeys(agent, AGENT_KEYS, `${label}`);
    const id = nonEmptyString(agent.id, `${label}.id`);
    if (!AGENT_ID.test(id)) throw new TypeError(`${label}.id contains unsupported characters`);
    if (ids.has(id)) throw new TypeError(`duplicate agent id: ${id}`);
    ids.add(id);

    const mailbox = nonEmptyString(agent.mailbox, `${label}.mailbox`);
    if (!MAILBOX.test(mailbox)) throw new TypeError(`${label}.mailbox must look like an email address`);
    const mailboxKey = mailbox.toLowerCase();
    if (mailboxes.has(mailboxKey)) {
      throw new TypeError(`duplicate mailbox: ${mailbox}; one mailbox must belong to one agent`);
    }
    mailboxes.add(mailboxKey);

    const mode = nonEmptyString(agent.mode, `${label}.mode`).toLowerCase();
    if (!MODES.includes(mode)) throw new TypeError(`${label}.mode must be one of: ${MODES.join(", ")}`);

    const agentMailTokenEnv = nonEmptyString(agent.agentMailTokenEnv, `${label}.agentMailTokenEnv`);
    if (!ENV_NAME.test(agentMailTokenEnv)) {
      throw new TypeError(`${label}.agentMailTokenEnv must be an uppercase environment variable name`);
    }

    const apiUrl = agent.apiUrl === undefined ? undefined : httpUrl(agent.apiUrl, `${label}.apiUrl`);
    const hashesInput = agent.accessTokenHashes ?? [];
    if (!Array.isArray(hashesInput)) throw new TypeError(`${label}.accessTokenHashes must be an array`);
    const accessTokenHashes = hashesInput.map((value, hashIndex) => {
      const hash = nonEmptyString(value, `${label}.accessTokenHashes[${hashIndex}]`).toLowerCase();
      if (!ACCESS_TOKEN_HASH.test(hash)) {
        throw new TypeError(`${label}.accessTokenHashes[${hashIndex}] must be a SHA-256 hex digest`);
      }
      if (allHashes.has(hash)) throw new TypeError("each MCP access token must belong to only one agent");
      allHashes.add(hash);
      return hash;
    });

    const displayLabel = optionalString(agent.label, `${label}.label`);
    return {
      id,
      mailbox,
      mode,
      agentMailTokenEnv,
      accessTokenHashes,
      ...(displayLabel ? { label: displayLabel } : {}),
      ...(apiUrl ? { apiUrl } : {}),
    };
  });

  return {
    version: CONFIG_VERSION,
    ...(site ? { site } : {}),
    ...(stationOrigin ? { stationOrigin } : {}),
    listen: { host, port },
    allowedOrigins,
    agentMailBaseUrl,
    agentMailTimeoutMs,
    maxBodyBytes,
    ...(release ? { release } : {}),
    agents,
  };
}

export async function readAgentMailMcpConfig(configPath) {
  let raw;
  try {
    raw = await readFile(configPath, "utf8");
  } catch (error) {
    throw new Error(`Could not read AgentMail MCP config: ${configPath} (${error.code || error.message})`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`AgentMail MCP config is not valid JSON: ${configPath}`);
  }
  return parseAgentMailMcpConfig(parsed);
}

function bearerToken(authorization) {
  if (typeof authorization !== "string") return "";
  const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
  return match ? match[1] : "";
}

export function createAgentRegistry(config, env = process.env) {
  const agents = config.agents.map((agent) => {
    const credential = String(env[agent.agentMailTokenEnv] || "").trim();
    if (!credential) {
      throw new AgentMailError(
        `Missing AgentMail credential environment variable ${agent.agentMailTokenEnv} for agent ${agent.id}`,
        { code: "agentmail_not_configured" }
      );
    }
    if (agent.accessTokenHashes.length === 0) {
      throw new AgentMailError(`Agent ${agent.id} has no MCP access tokens`, {
        code: "access_not_configured",
      });
    }
    return {
      ...agent,
      credential,
      tokenDigests: agent.accessTokenHashes.map((hash) => Buffer.from(hash, "hex")),
    };
  });

  function publicAgent(agent) {
    return {
      id: agent.id,
      mailbox: agent.mailbox,
      mode: agent.mode,
      ...(agent.label ? { label: agent.label } : {}),
      apiUrl: agent.apiUrl || config.agentMailBaseUrl,
    };
  }

  return {
    agents: agents.map(publicAgent),
    async verify(fetchImpl = globalThis.fetch) {
      await verifyAgentMailCredentials(config, agents, { fetchImpl });
    },
    authenticate(authorization) {
      const token = bearerToken(authorization);
      if (!token) return null;
      const digest = createHash("sha256").update(token, "utf8").digest();
      let matched = null;
      for (const agent of agents) {
        for (const expected of agent.tokenDigests) {
          if (timingSafeEqual(expected, digest)) matched = agent;
        }
      }
      if (!matched) return null;
      return {
        ...publicAgent(matched),
        agentMailToken: matched.credential,
      };
    },
  };
}

// Verify that each configured alias really points at the mailbox it claims.
// This intentionally checks every record before the listener starts; a
// mismatched token must not silently become an AgentMail identity.
export async function verifyAgentMailCredentials(config, agents, { fetchImpl = globalThis.fetch } = {}) {
  await Promise.all(
    agents.map(async (agent) => {
      const client = createAgentMailClient({
        baseUrl: agent.apiUrl || config.agentMailBaseUrl,
        token: agent.credential,
        timeoutMs: config.agentMailTimeoutMs,
        fetchImpl,
      });
      let account;
      try {
        account = await client.getMe();
      } catch (error) {
        throw new AgentMailError(`AgentMail credential check failed for agent ${agent.id}: ${error.message}`, {
          code: error.code || "agentmail_verification_failed",
          status: error.status ?? null,
        });
      }
      const actual = String(account?.address || "").trim();
      if (actual.toLowerCase() !== agent.mailbox.toLowerCase()) {
        throw new AgentMailError(
          `AgentMail token for agent ${agent.id} belongs to ${actual || "an unknown address"}, not ${agent.mailbox}`,
          { code: "mailbox_mismatch" }
        );
      }
    })
  );
}
