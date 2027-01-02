#!/usr/bin/env node

// Multi-tenant AgentMail MCP over Streamable HTTP.
//
// One listener serves every configured harness and agent. Every HTTP request
// is authenticated independently; that token selects one mailbox and one tool
// policy. There is no session state and no mailbox selector in the MCP tools.

import http from "node:http";
import { fileURLToPath } from "node:url";

import { createAgentMailClient } from "./client.mjs";
import { createMcpHandler } from "./protocol.mjs";
import {
  parseAgentMailMcpConfig,
  readAgentMailMcpConfig,
  createAgentRegistry,
} from "./registry.mjs";
import { buildInstructions } from "./server.mjs";
import { SERVER_VERSION, buildAgentMailTools } from "./tools.mjs";
import { invokedDirectly } from "../scripts/lib/main-module.mjs";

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

export function buildAgentContext(config, agent) {
  return {
    mode: agent.mode,
    stationName: config.site || "",
    stationOrigin: config.stationOrigin || "",
    release: config.release || "",
    agentId: agent.id,
    mailbox: agent.mailbox,
    multiTenant: true,
  };
}

export function createAgentMailMcpServer({
  config,
  env = process.env,
  fetchImpl = globalThis.fetch,
  validateCredentials = true,
} = {}) {
  const parsed = parseAgentMailMcpConfig(config);
  const registry = createAgentRegistry(parsed, env);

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

    const client = createAgentMailClient({
      baseUrl: agent.apiUrl,
      token: agent.agentMailToken,
      timeoutMs: parsed.agentMailTimeoutMs,
      fetchImpl,
    });
    const context = buildAgentContext(parsed, agent);
    const tools = buildAgentMailTools({
      client,
      mode: agent.mode,
      context,
    });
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

  let verified = false;
  return {
    server,
    config: parsed,
    async start() {
      if (validateCredentials) {
        await registry.verify(fetchImpl);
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
      return {
        host: parsed.listen.host,
        port: address.port,
        url: `http://${parsed.listen.host}:${address.port}/mcp`,
        verified,
      };
    },
    async close() {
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
      `Usage: node http-server.mjs --config <agentmail-mcp.json>\n\nAgentMail MCP ${SERVER_VERSION}. The config holds mailbox-to-agent bindings and SHA-256 access-token digests. AgentMail API keys come from environment variables named in that file.\n`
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
  const agents = config.agents.map((agent) => `${agent.id}:${agent.mode}`).join(", ");
  process.stderr.write(
    `[agentmail-mcp] listening on ${address.url}; agents: ${agents}; config: ${configPath}\n`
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
