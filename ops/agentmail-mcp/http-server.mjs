#!/usr/bin/env node

// Multi-tenant AgentMail MCP over Streamable HTTP.
//
// One listener serves every configured harness and agent. Every HTTP request
// is authenticated independently; that token resolves to an Agent identity.
// The Agent's mailbox is separate and optional, so it can create one through
// the self-service mailbox tools without reconnecting or changing the harness.

import http from "node:http";
import { fileURLToPath } from "node:url";

import { createAgentMailClient } from "./client.mjs";
import { createMcpHandler } from "./protocol.mjs";
import {
  parseAgentMailMcpConfig,
  readAgentMailMcpConfig,
  createAgentRegistry,
} from "./registry.mjs";
import { buildMailboxManagementTools } from "./mailbox-tools.mjs";
import { openMailboxStore } from "./mailbox-store.mjs";
import { createOwnerClient, readOwnerSession } from "./owner-client.mjs";
import { buildInstructions } from "./server.mjs";
import { SERVER_VERSION, buildAgentMailTools } from "./tools.mjs";
import { invokedDirectly } from "../scripts/lib/main-module.mjs";
import { createMailboxNotifier } from "./notifier.mjs";

const SERVICE = "knot-agentmail-mcp";
const MAX_BATCH_ITEMS = 100;

function responseHeaders(extra = {}) {
  return {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extra,
  };
}

function sendJson(res, status, value, extraHeaders = {}) {
  const body = JSON.stringify(value);
  res.writeHead(status, responseHeaders({
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    ...extraHeaders,
  }));
  res.end(body);
}

function sendFailure(res, status, code, message, extraHeaders = {}) {
  sendJson(res, status, { error: { code, message } }, extraHeaders);
}

function sendRpcError(res, status, code, message) {
  sendJson(res, status, {
    jsonrpc: "2.0",
    id: null,
    error: { code, message },
  });
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (tooLarge) {
        const error = new Error("Request body is too large");
        error.code = "payload_too_large";
        reject(error);
        return;
      }
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", () => {
      const error = new Error("Could not read request body");
      error.code = "bad_request";
      reject(error);
    });
  });
}

function contentTypeIsJson(req) {
  const value = req.headers["content-type"];
  if (Array.isArray(value)) return value.some((item) => contentTypeIsJsonValue(item));
  return contentTypeIsJsonValue(value);
}

function contentTypeIsJsonValue(value) {
  return typeof value === "string" && /^application\/json(?:\s*;|$)/i.test(value.trim());
}

function originAllowed(origin, allowedOrigins) {
  if (origin === undefined) return true;
  return typeof origin === "string" && allowedOrigins.includes(origin);
}

export function buildAgentContext(config, agent, mailbox) {
  return {
    mode: agent.mode,
    stationName: config.site || "",
    stationOrigin: config.stationOrigin || "",
    release: config.release || "",
    agentId: agent.id,
    mailbox,
    multiTenant: true,
  };
}

export async function verifyStoredMailboxCredentials(config, store, { fetchImpl = globalThis.fetch } = {}) {
  await Promise.all(
    store.activeMailboxes().map(async ({ agentId, address, apiKey }) => {
      const client = createAgentMailClient({
        baseUrl: config.agentMailBaseUrl,
        token: apiKey,
        timeoutMs: config.agentMailTimeoutMs,
        fetchImpl,
      });
      let account;
      try {
        account = await client.getMe();
      } catch (error) {
        throw new Error(
          `AgentMail credential check failed for agent ${agentId}: ${error?.message || "unknown error"}`
        );
      }
      if (String(account?.address || "").toLowerCase() !== address.toLowerCase()) {
        throw new Error(`AgentMail credential for agent ${agentId} does not match ${address}`);
      }
    })
  );
}

export function createAgentMailMcpServer({
  config,
  fetchImpl = globalThis.fetch,
  validateCredentials = true,
} = {}) {
  const parsed = parseAgentMailMcpConfig(config);
  const registry = createAgentRegistry(parsed);
  let store = null;
  let verified = false;
  let notifier = null;

  async function getOwnerClient() {
    const session = await readOwnerSession(parsed.ownerSessionFile);
    return createOwnerClient({
      baseUrl: parsed.agentMailBaseUrl,
      session,
      timeoutMs: parsed.agentMailTimeoutMs,
      fetchImpl,
    });
  }

  async function getAgentMailClient(token) {
    return createAgentMailClient({
      baseUrl: parsed.agentMailBaseUrl,
      token,
      timeoutMs: parsed.agentMailTimeoutMs,
      fetchImpl,
    });
  }

  async function mcpResponseFor(req, res, agent) {
    if (!contentTypeIsJson(req)) {
      sendFailure(res, 415, "unsupported_media_type", "Content-Type must be application/json");
      return;
    }

    let raw;
    try {
      raw = await readBody(req, parsed.maxBodyBytes);
    } catch (error) {
      if (error.code === "payload_too_large") {
        sendFailure(res, 413, "payload_too_large", "Request body is too large");
      } else {
        sendFailure(res, 400, "bad_request", "Could not read request body");
      }
      return;
    }

    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      sendRpcError(res, 400, -32700, "Parse error");
      return;
    }

    const batch = Array.isArray(payload);
    const messages = batch ? payload : [payload];
    if (messages.length === 0) {
      sendRpcError(res, 400, -32600, "Invalid Request");
      return;
    }
    if (messages.length > MAX_BATCH_ITEMS) {
      sendRpcError(res, 400, -32600, "Invalid Request");
      return;
    }

    const mailbox = store.view(agent.id);
    const storedMailbox = store.get(agent.id);
    const client = storedMailbox
      ? createAgentMailClient({
          baseUrl: parsed.agentMailBaseUrl,
          token: storedMailbox.api_key,
          timeoutMs: parsed.agentMailTimeoutMs,
          fetchImpl,
        })
      : null;
    const context = buildAgentContext(parsed, agent, mailbox);
    const tools = [
      ...buildAgentMailTools({
        client,
        mode: agent.mode,
        context,
      }),
      ...buildMailboxManagementTools({
        agentId: agent.id,
        store,
        getOwnerClient,
        getAgentMailClient,
      }),
    ];
    const handler = createMcpHandler({
      tools,
      instructions: buildInstructions(context),
    });

    const results = [];
    for (const message of messages) {
      const response = await handler.handle(message);
      if (response) results.push(response);
    }
    if (results.length === 0) {
      res.writeHead(202, responseHeaders());
      res.end();
      return;
    }
    sendJson(res, 200, batch ? results : results[0]);
  }

  async function route(req, res) {
    let url;
    try {
      url = new URL(req.url || "/", "http://127.0.0.1");
    } catch {
      sendFailure(res, 400, "bad_request", "Bad request URL");
      return;
    }

    if (url.pathname === "/healthz") {
      if (req.method !== "GET") {
        sendFailure(res, 405, "method_not_allowed", "Use GET", { Allow: "GET" });
        return;
      }
      sendJson(res, 200, { ok: true, service: SERVICE, version: SERVER_VERSION });
      return;
    }

    if (url.pathname !== "/mcp") {
      sendFailure(res, 404, "not_found", "Not found");
      return;
    }
    if (req.method !== "POST") {
      sendFailure(res, 405, "method_not_allowed", "Use POST", { Allow: "POST" });
      return;
    }
    if (!originAllowed(req.headers.origin, parsed.allowedOrigins)) {
      sendFailure(res, 403, "origin_not_allowed", "Origin is not allowed");
      return;
    }

    const agent = registry.authenticate(req.headers.authorization);
    if (!agent) {
      sendFailure(res, 401, "unauthorized", "Missing or invalid MCP access token", {
        "WWW-Authenticate": 'Bearer realm="agentmail-mcp"',
      });
      return;
    }

    await mcpResponseFor(req, res, agent);
  }

  const server = http.createServer((req, res) => {
    void route(req, res).catch(() => {
      if (!res.headersSent) {
        sendFailure(res, 500, "internal_error", "Internal server error");
      } else {
        res.destroy();
      }
    });
  });

  return {
    server,
    config: parsed,
    async start() {
      store = await openMailboxStore({
        stateFile: parsed.stateFile,
        agentIds: parsed.agents.map((agent) => agent.id),
      });
      if (validateCredentials) {
        await verifyStoredMailboxCredentials(parsed, store, { fetchImpl });
        verified = true;
      }
      await new Promise((resolve, reject) => {
        const onError = (error) => {
          server.off("listening", onListening);
          reject(error);
        };
        const onListening = () => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(parsed.listen.port, parsed.listen.host);
      });
      const address = server.address();
      if (parsed.notifications && parsed.agents.some((agent) => agent.notify)) {
        notifier = createMailboxNotifier({ config: parsed, store, fetchImpl });
        notifier.start();
      }
      return {
        host: parsed.listen.host,
        port: address.port,
        url: `http://${parsed.listen.host}:${address.port}/mcp`,
        verified,
      };
    },
    async close() {
      if (notifier) {
        notifier.stop();
        notifier = null;
      }
      if (!server.listening) return;
      await new Promise((resolve) => server.close(resolve));
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
    },
  };
}

async function main(argv = process.argv.slice(2)) {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(
      `Usage: node http-server.mjs --config <agentmail-mcp.json>\n\nAgentMail MCP ${SERVER_VERSION}. The config holds Agent identities, SHA-256 access-token digests, paths to the mailbox state and the protected Owner session file.\n`
    );
    return;
  }
  let configPath = process.env.AGENTMAIL_MCP_CONFIG || "";
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--config") {
      configPath = argv[index + 1] || "";
      index += 1;
      continue;
    }
    throw new Error(`Unknown argument: ${argv[index]}`);
  }
  if (!configPath) throw new Error("--config or AGENTMAIL_MCP_CONFIG is required");

  const config = await readAgentMailMcpConfig(configPath);
  const service = createAgentMailMcpServer({ config });
  const address = await service.start();
  const agents = config.agents.length
    ? config.agents.map((agent) => `${agent.id}:${agent.mode}`).join(", ")
    : "none";
  const notified = config.agents.filter((agent) => agent.notify).map((agent) => agent.id);
  process.stderr.write(
    `[agentmail-mcp] listening on ${address.url}; agents: ${agents}; notifications: ${
      notified.length ? `${config.notifications.intervalSeconds}s -> ${notified.join(", ")}` : "off"
    }; config: ${configPath}\n`
  );

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    try {
      await service.close();
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGTERM", () => void stop());
  process.on("SIGINT", () => void stop());
}

if (invokedDirectly(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(
      `[agentmail-mcp] ${error?.code || "startup_failed"}: ${error?.message || "startup failed"}\n`
    );
    process.exitCode = 1;
  });
}
