// Service configuration and stable Agent identity resolution.
//
// An MCP access token identifies one Agent identity, not a mailbox. AgentMail
// credentials and mailbox bindings live in the separate mutable mailbox state
// file, which is written only by the MCP service.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { DEFAULT_BASE_URL } from "./client.mjs";
import { MODES } from "./tools.mjs";

export const CONFIG_VERSION = 2;
export const ACCESS_TOKEN_PREFIX = "amm_";
export const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024;

const ACCESS_TOKEN_HASH = /^[0-9a-f]{64}$/;
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;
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
  "ownerSessionFile",
  "stateFile",
  "agents",
]);
const LISTEN_KEYS = new Set(["host", "port"]);
const AGENT_KEYS = new Set(["id", "label", "mode", "accessTokenHashes"]);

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

function optionalAbsolutePath(value, label) {
  const pathValue = nonEmptyString(value, label);
  if (!path.isAbsolute(pathValue)) throw new TypeError(`${label} must be an absolute path`);
  return pathValue;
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
    const parsed = new URL(origin);
    if (parsed.origin !== origin) {
      throw new TypeError(`allowedOrigins[${index}] must contain only an origin`);
    }
    return origin;
  });

  const agentMailBaseUrl = httpUrl(input.agentMailBaseUrl ?? DEFAULT_BASE_URL, "agentMailBaseUrl");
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

  if (input.stateFile === undefined) throw new TypeError("stateFile is required");
  const stateFile = optionalAbsolutePath(input.stateFile, "stateFile");
  if (input.ownerSessionFile === undefined) throw new TypeError("ownerSessionFile is required");
  const ownerSessionFile = optionalAbsolutePath(input.ownerSessionFile, "ownerSessionFile");
  if (path.resolve(stateFile) === path.resolve(ownerSessionFile)) {
    throw new TypeError("stateFile and ownerSessionFile must be different files");
  }

  const agentsInput = input.agents ?? [];
  if (!Array.isArray(agentsInput)) throw new TypeError("agents must be an array");
  const ids = new Set();
  const allHashes = new Set();
  const agents = agentsInput.map((agent, index) => {
    const label = `agents[${index}]`;
    assertObject(agent, label);
    assertKnownKeys(agent, AGENT_KEYS, label);
    const id = nonEmptyString(agent.id, `${label}.id`);
    if (!AGENT_ID.test(id)) throw new TypeError(`${label}.id contains unsupported characters`);
    if (ids.has(id)) throw new TypeError(`duplicate agent id: ${id}`);
    ids.add(id);

    const mode = nonEmptyString(agent.mode, `${label}.mode`).toLowerCase();
    if (!MODES.includes(mode)) throw new TypeError(`${label}.mode must be one of: ${MODES.join(", ")}`);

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
      mode,
      accessTokenHashes,
      ...(displayLabel ? { label: displayLabel } : {}),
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
    stateFile,
    ownerSessionFile,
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
  if (isObject(parsed)) {
    const base = path.dirname(path.resolve(configPath));
    for (const key of ["stateFile", "ownerSessionFile"]) {
      if (typeof parsed[key] === "string" && parsed[key] && !path.isAbsolute(parsed[key])) {
        parsed[key] = path.resolve(base, parsed[key]);
      }
    }
  }
  return parseAgentMailMcpConfig(parsed);
}

function bearerToken(authorization) {
  if (typeof authorization !== "string") return "";
  const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
  return match ? match[1] : "";
}

export function createAgentRegistry(config) {
  const agents = config.agents.map((agent) => ({
    ...agent,
    tokenDigests: agent.accessTokenHashes.map((hash) => Buffer.from(hash, "hex")),
  }));

  function publicAgent(agent) {
    return {
      id: agent.id,
      mode: agent.mode,
      ...(agent.label ? { label: agent.label } : {}),
    };
  }

  return {
    agents: agents.map(publicAgent),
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
      return matched ? publicAgent(matched) : null;
    },
  };
}
