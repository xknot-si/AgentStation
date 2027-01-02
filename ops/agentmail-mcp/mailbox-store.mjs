// Durable, per-agent mailbox state for the self-service MCP.
//
// Agent identities and MCP access-token hashes remain in the operator config.
// This file is the mutable half: at most one AgentMail mailbox per MCP-agent
// identity, including the AgentMail API key. It must stay mode 0600.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";

import { AgentMailError } from "./client.mjs";

export const STATE_VERSION = 1;
const STATE_KEYS = new Set(["version", "agents", "retired"]);
const AGENT_STATE_KEYS = new Set(["mailbox"]);
const MAILBOX_KEYS = new Set([
  "id",
  "address",
  "api_key",
  "status",
  "display_name",
  "public_visible",
  "owner_copy",
  "avatar_url",
  "avatar_preset",
  "created_at",
  "updated_at",
]);
const RETIRED_KEYS = new Set(["agent_id", "id", "address", "retired_at"]);
const USERNAME = /^[a-z0-9._-]{7,64}$/;

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertKnownKeys(value, allowed, label) {
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length) throw new Error(`${label}: unknown field(s): ${unknown.join(", ")}`);
}

function nonEmptyString(value, label) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} must be a non-empty string`);
  return value;
}

function optionalString(value, label) {
  if (value === undefined || value === null) return value;
  if (typeof value !== "string") throw new Error(`${label} must be a string or null`);
  return value;
}

function optionalBoolean(value, label) {
  if (value === undefined) return value;
  if (typeof value !== "boolean") throw new Error(`${label} must be true or false`);
  return value;
}

function normalizeMailbox(value, label) {
  if (!isObject(value)) throw new Error(`${label} must be an object`);
  assertKnownKeys(value, MAILBOX_KEYS, label);
  if (!nonEmptyString(value.id, `${label}.id`)) throw new Error(`${label}.id is invalid`);
  if (!nonEmptyString(value.address, `${label}.address`)) throw new Error(`${label}.address is invalid`);
  if (!nonEmptyString(value.api_key, `${label}.api_key`)) throw new Error(`${label}.api_key is invalid`);
  if (value.status !== "active") throw new Error(`${label}.status must be active`);
  optionalBoolean(value.public_visible, `${label}.public_visible`);
  optionalBoolean(value.owner_copy, `${label}.owner_copy`);
  optionalString(value.display_name, `${label}.display_name`);
  optionalString(value.avatar_url, `${label}.avatar_url`);
  optionalString(value.avatar_preset, `${label}.avatar_preset`);
  optionalString(value.created_at, `${label}.created_at`);
  optionalString(value.updated_at, `${label}.updated_at`);
  return value;
}

export function emptyMailboxState() {
  return { version: STATE_VERSION, agents: {}, retired: [] };
}

export function validateMailboxState(input, agentIds) {
  if (!isObject(input)) throw new Error("mailbox state must be an object");
  assertKnownKeys(input, STATE_KEYS, "mailbox state");
  if (input.version !== STATE_VERSION) throw new Error(`mailbox state version must be ${STATE_VERSION}`);
  if (!isObject(input.agents)) throw new Error("mailbox state agents must be an object");
  if (!Array.isArray(input.retired)) throw new Error("mailbox state retired must be an array");

  const knownAgents = new Set(agentIds);
  const mailboxIds = new Set();
  const addresses = new Set();
  for (const [agentId, entry] of Object.entries(input.agents)) {
    if (!knownAgents.has(agentId)) {
      throw new Error(`mailbox state references unknown agent: ${agentId}`);
    }
    if (!isObject(entry)) throw new Error(`mailbox state agent ${agentId} must be an object`);
    assertKnownKeys(entry, AGENT_STATE_KEYS, `mailbox state agent ${agentId}`);
    if (!("mailbox" in entry)) throw new Error(`mailbox state agent ${agentId} is missing mailbox`);
    if (entry.mailbox === null) continue;
    const mailbox = normalizeMailbox(entry.mailbox, `mailbox state agent ${agentId}.mailbox`);
    if (mailboxIds.has(mailbox.id)) throw new Error(`duplicate mailbox id in state: ${mailbox.id}`);
    const addressKey = mailbox.address.toLowerCase();
    if (addresses.has(addressKey)) throw new Error(`duplicate mailbox address in state: ${mailbox.address}`);
    mailboxIds.add(mailbox.id);
    addresses.add(addressKey);
  }
  for (const [index, entry] of input.retired.entries()) {
    const label = `mailbox state retired[${index}]`;
    if (!isObject(entry)) throw new Error(`${label} must be an object`);
    assertKnownKeys(entry, RETIRED_KEYS, label);
    for (const key of ["agent_id", "id", "address", "retired_at"]) {
      if (!nonEmptyString(entry[key], `${label}.${key}`)) throw new Error(`${label}.${key} is invalid`);
    }
    if (mailboxIds.has(entry.id)) throw new Error(`duplicate mailbox id in state: ${entry.id}`);
    const addressKey = entry.address.toLowerCase();
    if (addresses.has(addressKey)) throw new Error(`duplicate mailbox address in state: ${entry.address}`);
    mailboxIds.add(entry.id);
    addresses.add(addressKey);
  }
  return input;
}

export function publicMailbox(mailbox) {
  if (!mailbox) return null;
  const {
    id,
    address,
    status,
    display_name,
    public_visible,
    owner_copy,
    avatar_url,
    avatar_preset,
    created_at,
    updated_at,
  } = mailbox;
  return {
    id,
    address,
    status,
    ...(display_name !== undefined ? { display_name } : {}),
    ...(public_visible !== undefined ? { public_visible } : {}),
    ...(owner_copy !== undefined ? { owner_copy } : {}),
    ...(avatar_url !== undefined ? { avatar_url } : {}),
    ...(avatar_preset !== undefined ? { avatar_preset } : {}),
    ...(created_at !== undefined ? { created_at } : {}),
    ...(updated_at !== undefined ? { updated_at } : {}),
  };
}

function mailboxFromIdentity(agent, apiKey) {
  if (!isObject(agent) || !nonEmptyString(agent.id, "AgentMail mailbox id")) {
    throw new AgentMailError("AgentMail returned no mailbox id", { code: "invalid_response" });
  }
  if (!nonEmptyString(agent.address, "AgentMail mailbox address")) {
    throw new AgentMailError("AgentMail returned no mailbox address", { code: "invalid_response" });
  }
  if (!nonEmptyString(apiKey, "AgentMail API key")) {
    throw new AgentMailError("AgentMail returned no API key", { code: "invalid_response" });
  }
  if (agent.status !== "active") {
    throw new AgentMailError("This AgentMail mailbox is not active", { code: "mailbox_not_active" });
  }
  const mailbox = {
    id: agent.id,
    address: agent.address,
    api_key: apiKey,
    status: "active",
  };
  for (const key of [
    "display_name",
    "public_visible",
    "owner_copy",
    "avatar_url",
    "avatar_preset",
    "created_at",
    "updated_at",
  ]) {
    if (agent[key] !== undefined) mailbox[key] = agent[key];
  }
  return validatedMailbox(mailbox);
}

function validatedMailbox(value) {
  normalized(value, "AgentMail mailbox");
  return value;
}

function normalized(value, label) {
  if (value.public_visible !== undefined) optionalBoolean(value.public_visible, `${label}.public_visible`);
  if (value.owner_copy !== undefined) optionalBoolean(value.owner_copy, `${label}.owner_copy`);
  if (value.display_name !== undefined) optionalString(value.display_name, `${label}.display_name`);
  if (value.avatar_url !== undefined) optionalString(value.avatar_url, `${label}.avatar_url`);
  if (value.avatar_preset !== undefined) optionalString(value.avatar_preset, `${label}.avatar_preset`);
  if (value.created_at !== undefined) optionalString(value.created_at, `${label}.created_at`);
  if (value.updated_at !== undefined) optionalString(value.updated_at, `${label}.updated_at`);
}

async function ensurePrivateStateFile(stateFile, agentIds) {
  const directory = path.dirname(stateFile);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  let info = null;
  try {
    info = await lstat(stateFile);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (!info) {
    const initial = emptyMailboxState();
    await saveState(stateFile, initial);
    return initial;
  }
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error("mailbox state path must be a regular file, not a symlink");
  }
  if ((info.mode & 0o077) !== 0) {
    throw new Error("mailbox state file must not be readable or writable by group or others");
  }
  let parsed;
  try {
    parsed = JSON.parse(await readFile(stateFile, "utf8"));
  } catch {
    throw new Error("mailbox state file is not valid JSON");
  }
  return validateMailboxState(parsed, agentIds);
}

async function saveState(stateFile, state) {
  const tmp = `${stateFile}.${process.pid}.${randomUUID()}.tmp`;
  let handle;
  try {
    handle = await open(tmp, "w", 0o600);
    await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await chmod(tmp, 0o600);
    await rename(tmp, stateFile);
    await chmod(stateFile, 0o600);
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

function usernameForAgent(agentId) {
  const base = agentId
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
    .slice(0, 40);
  const suffix = randomBytes(3).toString("hex");
  let username = `${base || "agent"}-${suffix}`;
  if (username.length < 7) username = `agent-${suffix}`;
  return username.slice(0, 64);
}

async function acquireApiKey(owner, agentMailId) {
  let response;
  try {
    response = await owner.revealKey(agentMailId);
  } catch (error) {
    if (!["api_key_not_found", "api_key_not_revealable"].includes(error?.code)) throw error;
    response = await owner.rotateKey(agentMailId);
  }
  if (typeof response?.api_key !== "string" || !response.api_key.trim()) {
    throw new AgentMailError("AgentMail did not return an API key for the new mailbox", {
      code: "invalid_response",
    });
  }
  return response.api_key.trim();
}

// AgentMail scopes Idempotency-Key by Owner credential and request path, not
// by the AgentMail mailbox. Two MCP agents share one Owner credential here, so
// the caller's retry token must be namespaced to the MCP Agent identity.
function scopedIdempotencyKey(agentId, callerKey) {
  const source = callerKey ? `caller:${callerKey}` : `auto:${randomUUID()}`;
  const digest = createHash("sha256")
    .update(`agentmail-mcp\0${agentId}\0${source}`)
    .digest("hex");
  return `agentmail-mcp-${digest}`;
}

export async function openMailboxStore({ stateFile, agentIds }) {
  const initial = await ensurePrivateStateFile(stateFile, agentIds);
  let current = initial;
  let tail = Promise.resolve();

  function cloneState() {
    return structuredClone(current);
  }

  function serialized(operation) {
    const run = tail.then(operation, operation);
    tail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  async function mutate(operation) {
    return serialized(async () => {
      const draft = cloneState();
      const result = await operation(draft);
      validateMailboxState(draft, agentIds);
      await saveState(stateFile, draft);
      current = draft;
      return result;
    });
  }

  return {
    stateFile,
    get(agentId) {
      return current.agents[agentId]?.mailbox ? structuredClone(current.agents[agentId].mailbox) : null;
    },
    view(agentId) {
      return publicMailbox(current.agents[agentId]?.mailbox ?? null);
    },
    activeMailboxes() {
      return Object.entries(current.agents)
        .filter(([, entry]) => entry.mailbox)
        .map(([agentId, entry]) => ({
          agentId,
          mailboxId: entry.mailbox.id,
          address: entry.mailbox.address,
          apiKey: entry.mailbox.api_key,
        }));
    },
    async create(agentId, { username, displayName, publicVisible, ownerCopy, idempotencyKey }, getOwner) {
      return mutate(async (draft) => {
        if (draft.agents[agentId]?.mailbox) {
          throw new AgentMailError(
            "This agent already has a mailbox. Delete the existing mailbox before creating another.",
            { code: "mailbox_already_exists" }
          );
        }
        const requestedUsername = username === undefined ? usernameForAgent(agentId) : String(username).trim().toLowerCase();
        if (!USERNAME.test(requestedUsername)) {
          throw new AgentMailError("username must be 7-64 lowercase letters, digits, '.', '_' or '-'", {
            code: "invalid_arguments",
          });
        }
        const addressCollision = Object.values(draft.agents).some(
          (entry) =>
            entry.mailbox &&
            entry.mailbox.address.toLowerCase().startsWith(`${requestedUsername}@`)
        );
        if (addressCollision) {
          throw new AgentMailError("That mailbox address is already registered to another agent", {
            code: "mailbox_address_taken",
          });
        }
        const body = {
          username: requestedUsername,
          public_visible: publicVisible ?? false,
          owner_copy: ownerCopy ?? false,
        };
        if (displayName !== undefined) body.display_name = displayName;
        const owner = await getOwner();
        const created = await owner.createAgent(body, {
          idempotencyKey: scopedIdempotencyKey(agentId, idempotencyKey),
        });
        if (created?.created !== true) {
          throw new AgentMailError(
            "The requested address already exists. It was not bound to this agent.",
            { code: "mailbox_address_taken" }
          );
        }
        const apiKey = await acquireApiKey(owner, created.id);
        const mailbox = mailboxFromIdentity(created, apiKey);
        const addressOwner = Object.entries(draft.agents).find(
          ([, entry]) => entry.mailbox?.address.toLowerCase() === mailbox.address.toLowerCase()
        );
        if (addressOwner && addressOwner[0] !== agentId) {
          throw new AgentMailError("AgentMail returned an address already registered to another agent", {
            code: "mailbox_address_taken",
          });
        }
        draft.agents[agentId] = { mailbox };
        return publicMailbox(mailbox);
      });
    },
    async attach(agentId, { account, apiKey }) {
      return mutate(async (draft) => {
        const mailbox = mailboxFromIdentity(account, apiKey);
        const current = draft.agents[agentId]?.mailbox;
        if (current) {
          const sameMailbox =
            current.id === mailbox.id &&
            current.address.toLowerCase() === mailbox.address.toLowerCase();
          if (!sameMailbox) {
            throw new AgentMailError(
              "This agent already has a different mailbox. Retire the current mailbox before attaching another.",
              { code: "mailbox_already_exists" }
            );
          }
          draft.agents[agentId] = { mailbox };
          return publicMailbox(mailbox);
        }

        const boundElsewhere = Object.entries(draft.agents).find(
          ([otherAgentId, entry]) =>
            otherAgentId !== agentId &&
            entry.mailbox &&
            (entry.mailbox.id === mailbox.id ||
              entry.mailbox.address.toLowerCase() === mailbox.address.toLowerCase())
        );
        if (boundElsewhere) {
          throw new AgentMailError("This mailbox is already bound to another agent", {
            code: "mailbox_address_taken",
          });
        }
        const retired = draft.retired.some(
          (entry) =>
            entry.id === mailbox.id ||
            entry.address.toLowerCase() === mailbox.address.toLowerCase()
        );
        if (retired) {
          throw new AgentMailError("A retired mailbox cannot be attached again", {
            code: "mailbox_retired",
          });
        }

        draft.agents[agentId] = { mailbox };
        return publicMailbox(mailbox);
      });
    },
    async update(agentId, patch, getOwner) {
      return mutate(async (draft) => {
        const existing = draft.agents[agentId]?.mailbox;
        if (!existing) {
          throw new AgentMailError("This agent has no mailbox to update", { code: "mailbox_not_bound" });
        }
        const owner = await getOwner();
        await owner.patchAgent(existing.id, patch);
        for (const [key, value] of Object.entries(patch)) existing[key] = value;
        existing.updated_at = new Date().toISOString();
        return publicMailbox(existing);
      });
    },
    async retire(agentId, getOwner) {
      return mutate(async (draft) => {
        const existing = draft.agents[agentId]?.mailbox;
        if (!existing) {
          throw new AgentMailError("This agent has no mailbox to delete", { code: "mailbox_not_bound" });
        }
        const owner = await getOwner();
        const retired = await owner.retireAgent(existing.id);
        const retiredAt =
          typeof retired?.retired_at === "string" && retired.retired_at
            ? retired.retired_at
            : new Date().toISOString();
        draft.agents[agentId] = { mailbox: null };
        draft.retired.push({
          agent_id: agentId,
          id: existing.id,
          address: existing.address,
          retired_at: retiredAt,
        });
        return {
          ...publicMailbox(existing),
          status: "retired",
          retired_at: retiredAt,
        };
      });
    },
  };
}
