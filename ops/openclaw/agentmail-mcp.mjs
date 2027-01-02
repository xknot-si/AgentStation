#!/usr/bin/env node

// OpenClaw adapter for the multi-tenant AgentMail HTTP MCP.
//
// OpenClaw stores MCP server definitions at gateway scope and does not let an
// agent choose its own HTTP Authorization header. This adapter therefore gives
// each Agent identity its own server entry and uses per-agent tool policy to
// expose only that Agent's server. That connection is stable across mailbox
// create/delete operations. The access token itself stays in the harness env
// file and is referenced as ${ENV_NAME}; openclaw.json never contains it.

import { chmod, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { invokedDirectly } from "../scripts/lib/main-module.mjs";

const SERVER_PREFIX = "agentmail_";
const SERVER_NAME = /^agentmail_[A-Za-z0-9_-]+$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const TOP_KEYS = new Set(["url", "agents", "connectionTimeoutMs", "requestTimeoutMs"]);
const AGENT_KEYS = new Set(["server", "tokenEnv"]);

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function positiveInteger(value, label, fallback) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1_000 || value > 600_000) {
    throw new TypeError(`${label} must be an integer from 1000 to 600000`);
  }
  return value;
}

function httpUrl(value) {
  let parsed;
  try {
    parsed = new URL(String(value));
  } catch {
    throw new TypeError("url must be a valid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new TypeError("url must use http or https");
  }
  if (parsed.username || parsed.password) {
    throw new TypeError("url must not contain credentials");
  }
  return parsed.href;
}

function defaultServerName(agentId) {
  const safe = agentId.replace(/[^A-Za-z0-9_-]/g, "_");
  return `${SERVER_PREFIX}${safe}`;
}

export function parseAgentMailBindings(input) {
  if (!isObject(input)) throw new TypeError("AgentMail bindings must be an object");
  const unknown = Object.keys(input).filter((key) => !TOP_KEYS.has(key));
  if (unknown.length) throw new TypeError(`AgentMail bindings: unknown field(s): ${unknown.join(", ")}`);
  if (!isObject(input.agents)) throw new TypeError("AgentMail bindings: agents must be an object");

  const agentIds = Object.keys(input.agents);
  if (agentIds.length > 0 && !input.url) throw new TypeError("AgentMail bindings: url is required when agents are configured");
  const url = input.url === undefined ? "" : httpUrl(input.url);
  const connectionTimeoutMs = positiveInteger(
    input.connectionTimeoutMs,
    "connectionTimeoutMs",
    10_000
  );
  const requestTimeoutMs = positiveInteger(input.requestTimeoutMs, "requestTimeoutMs", 120_000);

  const servers = new Set();
  const agents = agentIds.map((agentId) => {
    if (!agentId.trim()) throw new TypeError("AgentMail bindings: agent id must not be empty");
    const value = input.agents[agentId];
    if (!isObject(value)) throw new TypeError(`AgentMail bindings: agents.${agentId} must be an object`);
    const extra = Object.keys(value).filter((key) => !AGENT_KEYS.has(key));
    if (extra.length) {
      throw new TypeError(`AgentMail bindings: agents.${agentId}: unknown field(s): ${extra.join(", ")}`);
    }
    const server = value.server === undefined ? defaultServerName(agentId) : String(value.server);
    if (!SERVER_NAME.test(server)) {
      throw new TypeError(
        `AgentMail bindings: agents.${agentId}.server must match ${SERVER_PREFIX}<letters, digits, _ or ->`
      );
    }
    if (servers.has(server)) {
      throw new TypeError(`AgentMail bindings: duplicate server name ${server}`);
    }
    servers.add(server);

    const tokenEnv = String(value.tokenEnv || "").trim();
    if (!ENV_NAME.test(tokenEnv)) {
      throw new TypeError(
        `AgentMail bindings: agents.${agentId}.tokenEnv must be an uppercase environment variable name`
      );
    }
    return { agentId, server, tokenEnv };
  });

  return { url, connectionTimeoutMs, requestTimeoutMs, agents };
}

function serverEntry(bindings, agent) {
  return {
    url: bindings.url,
    transport: "streamable-http",
    enabled: true,
    connectionTimeoutMs: bindings.connectionTimeoutMs,
    requestTimeoutMs: bindings.requestTimeoutMs,
    headers: {
      Authorization: `Bearer \${${agent.tokenEnv}}`,
    },
  };
}

function denyPattern(server) {
  return `${server}__*`;
}

export function patchAgentMailBindings(config, bindingsInput) {
  const bindings = parseAgentMailBindings(bindingsInput);
  const next = structuredClone(config);

  if (bindings.agents.length > 0) {
    if (!isObject(next.agents) || !isObject(next.agents.entries)) {
      throw new Error("openclaw.json: agents.entries must be an object to bind AgentMail mailboxes");
    }
    for (const agent of bindings.agents) {
      if (!isObject(next.agents.entries[agent.agentId])) {
        throw new Error(`openclaw.json: agent ${agent.agentId} is not configured`);
      }
    }
    if (next.mcp === undefined) next.mcp = {};
    if (!isObject(next.mcp)) throw new Error("openclaw.json: mcp must be an object");
    if (next.mcp.servers === undefined) next.mcp.servers = {};
    if (!isObject(next.mcp.servers)) throw new Error("openclaw.json: mcp.servers must be an object");
  }

  const configuredServers = new Set(bindings.agents.map((agent) => agent.server));

  if (isObject(next.mcp) && isObject(next.mcp.servers)) {
    for (const agent of bindings.agents) {
      next.mcp.servers[agent.server] = serverEntry(bindings, agent);
    }
    for (const name of Object.keys(next.mcp.servers)) {
      if (name.startsWith(SERVER_PREFIX) && !configuredServers.has(name)) {
        delete next.mcp.servers[name];
      }
    }
    if (Object.keys(next.mcp.servers).length === 0) delete next.mcp.servers;
    if (Object.keys(next.mcp).length === 0) delete next.mcp;
  }

  if (isObject(next.agents) && isObject(next.agents.entries)) {
    const byAgent = new Map(bindings.agents.map((agent) => [agent.agentId, agent]));
    for (const [agentId, entry] of Object.entries(next.agents.entries)) {
      if (!isObject(entry)) continue;
      const tools = isObject(entry.tools) ? entry.tools : {};
      const oldDeny = Array.isArray(tools.deny)
        ? tools.deny.filter((value) =>
            typeof value === "string" &&
            !/^agentmail_[A-Za-z0-9_-]+__\*$/.test(value)
          )
        : [];
      const allowed = byAgent.get(agentId)?.server;
      const deny = [...new Set(oldDeny)];
      for (const server of configuredServers) {
        if (server !== allowed) deny.push(denyPattern(server));
      }
      if (deny.length > 0) {
        tools.deny = deny;
        entry.tools = tools;
      } else if (Array.isArray(tools.deny)) {
        delete tools.deny;
        if (Object.keys(tools).length === 0) delete entry.tools;
      }
    }
  }

  return next;
}

async function readJson(file) {
  return JSON.parse(await readFile(file, "utf8"));
}

async function writeConfig(configPath, config) {
  const tmp = `${configPath}.knot-agentmail-tmp`;
  await writeFile(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, configPath);
}

export async function syncAgentMailBindings({
  bindingsPath,
  stateDir = process.env.OPENCLAW_STATE_DIR || path.join(os.homedir(), ".openclaw"),
  write = true,
}) {
  if (!bindingsPath) throw new Error("bindings path is required");
  const configPath = path.join(stateDir, "openclaw.json");
  const [bindings, before] = await Promise.all([
    readJson(bindingsPath),
    readJson(configPath),
  ]);
  const after = patchAgentMailBindings(before, bindings);
  const changed = JSON.stringify(after) !== JSON.stringify(before);
  if (write && changed) await writeConfig(configPath, after);
  const parsed = parseAgentMailBindings(bindings);
  return {
    changed,
    configPath,
    bindingsPath,
    url: parsed.url,
    agents: parsed.agents.map((agent) => ({
      agentId: agent.agentId,
      server: agent.server,
      tokenEnv: agent.tokenEnv,
    })),
  };
}

function parseArgs(argv) {
  if (!argv.length || argv.includes("--help") || argv.includes("-h")) return null;
  if (argv[0] !== "sync") throw new Error(`Unknown command: ${argv[0]}`);
  let bindingsPath = "";
  let stateDir = process.env.OPENCLAW_STATE_DIR || path.join(os.homedir(), ".openclaw");
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--bindings") {
      bindingsPath = argv[index + 1] || "";
      index += 1;
    } else if (arg === "--state-dir") {
      stateDir = argv[index + 1] || "";
      index += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!bindingsPath) throw new Error("--bindings is required");
  if (!stateDir) throw new Error("--state-dir must not be empty");
  return { bindingsPath, stateDir };
}

async function main(argv = process.argv.slice(2)) {
  if (!argv.length || argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(
      "Usage: node agentmail-mcp.mjs sync --bindings <openclaw-agentmail.json> [--state-dir <dir>]\n"
    );
    return;
  }
  const args = parseArgs(argv);
  const result = await syncAgentMailBindings(args);
  process.stdout.write(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
}

if (invokedDirectly(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`agentmail-mcp: ${error?.message || "unknown error"}\n`);
    process.exitCode = 1;
  });
}
