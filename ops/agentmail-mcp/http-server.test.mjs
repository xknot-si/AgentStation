import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import { createAgentMailMcpServer } from "./http-server.mjs";
import { hashAccessToken } from "./registry.mjs";

const MAIN_MCP_TOKEN = "amm_main-mcp-token";
const EDITOR_MCP_TOKEN = "amm_editor-mcp-token";
const MAIN_MAIL_KEY = "main-agentmail-api-key";
const EDITOR_MAIL_KEY = "editor-agentmail-api-key";

async function fakeAgentMail(identities) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    for await (const _chunk of req) {
      // Drain the body so the client always gets a response.
    }
    const url = new URL(req.url, "http://127.0.0.1");
    const authorization = String(req.headers.authorization || "");
    requests.push({ method: req.method, path: url.pathname, authorization });
    if (req.method === "GET" && url.pathname === "/v1/agent/me") {
      const address = identities.get(authorization.replace(/^Bearer\s+/i, ""));
      if (!address) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "invalid_api_key", message: "Unknown AgentMail token" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: `agt_${address.split("@")[0]}`, address, status: "active" }));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { code: "not_found", message: "not mocked" } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function configFor(apiUrl, overrides = {}) {
  return {
    version: 1,
    site: "cpswang",
    stationOrigin: "https://cpswang.xknot.si",
    listen: { host: "127.0.0.1", port: 0 },
    agentMailBaseUrl: apiUrl,
    agents: [
      {
        id: "main",
        label: "Main Agent",
        mailbox: "main@example.test",
        mode: "readonly",
        agentMailTokenEnv: "MAIN_AGENTMAIL_TOKEN",
        accessTokenHashes: [hashAccessToken(MAIN_MCP_TOKEN)],
      },
      {
        id: "editor",
        mailbox: "editor@example.test",
        mode: "full",
        agentMailTokenEnv: "EDITOR_AGENTMAIL_TOKEN",
        accessTokenHashes: [hashAccessToken(EDITOR_MCP_TOKEN)],
      },
    ],
    ...overrides,
  };
}

const ENV = {
  MAIN_AGENTMAIL_TOKEN: MAIN_MAIL_KEY,
  EDITOR_AGENTMAIL_TOKEN: EDITOR_MAIL_KEY,
};

async function startService(t, { config, env = ENV } = {}) {
  const api = await fakeAgentMail(new Map([
    [MAIN_MAIL_KEY, "main@example.test"],
    [EDITOR_MAIL_KEY, "editor@example.test"],
  ]));
  t.after(() => api.close());
  const service = createAgentMailMcpServer({
    config: config || configFor(api.baseUrl),
    env,
  });
  const address = await service.start();
  t.after(() => service.close());
  return { api, service, port: address.port };
}

async function request(port, pathname, { token, body, headers = {}, method = "POST" } = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      Accept: "application/json, text/event-stream",
      ...headers,
    },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  if (text) json = JSON.parse(text);
  return { status: response.status, headers: response.headers, text, json };
}

async function rpc(port, token, method, params, id = 1) {
  return request(port, "/mcp", {
    token,
    body: { jsonrpc: "2.0", id, method, params },
  });
}

async function initialize(port, token) {
  return rpc(port, token, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "http-test", version: "1" },
  });
}

test("one HTTP service authenticates two agents and preserves distinct mailboxes", async (t) => {
  const { api, port } = await startService(t);

  const health = await request(port, "/healthz", { method: "GET" });
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(health.json.service, "knot-agentmail-mcp");
  assert.equal(health.text.includes("main@example.test"), false);
  assert.equal(health.text.includes("editor@example.test"), false);
  assert.equal(health.text.includes(MAIN_MAIL_KEY), false);

  const unauthorized = await request(port, "/mcp", {
    body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
  });
  assert.equal(unauthorized.status, 401);

  const rawApiKey = await request(port, "/mcp", {
    token: MAIN_MAIL_KEY,
    body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
  });
  assert.equal(rawApiKey.status, 401);

  const mainInit = await initialize(port, MAIN_MCP_TOKEN);
  assert.equal(mainInit.status, 200);
  assert.equal(mainInit.json.result.protocolVersion, "2025-06-18");
  assert.match(mainInit.json.result.instructions, /Bound identity: agent main \(main@example\.test\)/);
  assert.match(mainInit.json.result.instructions, /readonly mode/);
  assert.match(mainInit.json.result.instructions, /access token determines the bound mailbox/);
  assert.equal(mainInit.text.includes(MAIN_MCP_TOKEN), false);
  assert.equal(mainInit.text.includes(MAIN_MAIL_KEY), false);

  const mainTools = await rpc(port, MAIN_MCP_TOKEN, "tools/list", {});
  assert.deepEqual(
    mainTools.json.result.tools.map((tool) => tool.name).sort(),
    ["get_receipt", "list_contacts", "list_events", "list_groups", "list_receipts", "preflight_send", "status"]
  );

  const editorTools = await rpc(port, EDITOR_MCP_TOKEN, "tools/list", {});
  assert.equal(editorTools.json.result.tools.length, 14);
  assert.ok(editorTools.json.result.tools.some((tool) => tool.name === "pull_messages"));
  assert.ok(editorTools.json.result.tools.some((tool) => tool.name === "send_message"));

  const beforeMain = api.requests.length;
  const mainStatus = await rpc(port, MAIN_MCP_TOKEN, "tools/call", { name: "status", arguments: {} });
  assert.equal(mainStatus.json.result.isError, undefined);
  assert.equal(mainStatus.json.result.structuredContent.account.address, "main@example.test");
  assert.deepEqual(mainStatus.json.result.structuredContent.context.agent, {
    id: "main",
    mailbox: "main@example.test",
  });
  assert.equal(mainStatus.json.result.structuredContent.context.mode, "readonly");
  assert.equal(mainStatus.json.result.structuredContent.context.multiTenant, true);
  assert.equal(api.requests.length, beforeMain + 1);
  assert.equal(api.requests.at(-1).authorization, `Bearer ${MAIN_MAIL_KEY}`);

  const beforeEditor = api.requests.length;
  const editorStatus = await rpc(port, EDITOR_MCP_TOKEN, "tools/call", { name: "status", arguments: {} });
  assert.equal(editorStatus.json.result.structuredContent.account.address, "editor@example.test");
  assert.equal(editorStatus.json.result.structuredContent.context.agent.id, "editor");
  assert.equal(editorStatus.json.result.structuredContent.context.mode, "full");
  assert.equal(api.requests.length, beforeEditor + 1);
  assert.equal(api.requests.at(-1).authorization, `Bearer ${EDITOR_MAIL_KEY}`);
});

test("mailbox and mode cannot be selected with tool arguments or another agent's API key", async (t) => {
  const { api, port } = await startService(t);
  const tools = await rpc(port, MAIN_MCP_TOKEN, "tools/list", {});
  assert.equal(tools.json.result.tools.some((tool) => tool.name === "pull_messages"), false);

  const denied = await rpc(port, MAIN_MCP_TOKEN, "tools/call", {
    name: "pull_messages",
    arguments: { mailbox: "editor@example.test", limit: 1 },
  });
  assert.equal(denied.json.error.code, -32602);
  assert.equal(api.requests.length, 2, "startup verification only; the disabled tool made no API call");

  const before = api.requests.length;
  const disguised = await rpc(port, MAIN_MCP_TOKEN, "tools/call", {
    name: "status",
    arguments: { agent_id: "editor", mailbox: "editor@example.test", mode: "full" },
  });
  assert.equal(disguised.json.result.structuredContent.account.address, "main@example.test");
  assert.equal(disguised.json.result.structuredContent.context.mode, "readonly");
  assert.equal(api.requests.length, before + 1);
  assert.equal(api.requests.at(-1).authorization, `Bearer ${MAIN_MAIL_KEY}`);
});

test("HTTP transport covers notifications, batches, media types, origins and body limits", async (t) => {
  const api = await fakeAgentMail(new Map([
    [MAIN_MAIL_KEY, "main@example.test"],
    [EDITOR_MAIL_KEY, "editor@example.test"],
  ]));
  t.after(() => api.close());
  const service = createAgentMailMcpServer({
    config: configFor(api.baseUrl, {
      allowedOrigins: ["https://allowed.example.test"],
      maxBodyBytes: 64 * 1024,
    }),
    env: ENV,
  });
  const { port } = await service.start();
  t.after(() => service.close());

  const notification = await request(port, "/mcp", {
    token: MAIN_MCP_TOKEN,
    body: { jsonrpc: "2.0", method: "notifications/initialized" },
  });
  assert.equal(notification.status, 202);
  assert.equal(notification.text, "");

  const batch = await request(port, "/mcp", {
    token: MAIN_MCP_TOKEN,
    body: [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2026-07-28", capabilities: {}, clientInfo: { name: "batch", version: "1" } },
      },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    ],
  });
  assert.equal(batch.status, 200);
  assert.ok(Array.isArray(batch.json));
  assert.equal(batch.json.length, 2);
  assert.equal(batch.json[0].result.protocolVersion, "2025-06-18");

  const badOrigin = await request(port, "/mcp", {
    token: MAIN_MCP_TOKEN,
    headers: { Origin: "https://evil.example.test" },
    body: { jsonrpc: "2.0", id: 1, method: "ping", params: {} },
  });
  assert.equal(badOrigin.status, 403);

  const allowedOrigin = await request(port, "/mcp", {
    token: MAIN_MCP_TOKEN,
    headers: { Origin: "https://allowed.example.test" },
    body: { jsonrpc: "2.0", id: 1, method: "ping", params: {} },
  });
  assert.equal(allowedOrigin.status, 200);

  const wrongType = await request(port, "/mcp", {
    token: MAIN_MCP_TOKEN,
    headers: { "Content-Type": "text/plain" },
    body: "{}",
  });
  assert.equal(wrongType.status, 415);

  const parseError = await request(port, "/mcp", {
    token: MAIN_MCP_TOKEN,
    body: "{not JSON",
  });
  assert.equal(parseError.status, 400);
  assert.equal(parseError.json.error.code, -32700);

  const tooLarge = await request(port, "/mcp", {
    token: MAIN_MCP_TOKEN,
    body: JSON.stringify({ padding: "x".repeat(70 * 1024) }),
  });
  assert.equal(tooLarge.status, 413);

  const getMcp = await request(port, "/mcp", { method: "GET" });
  assert.equal(getMcp.status, 405);
  const missing = await request(port, "/not-found", { method: "GET" });
  assert.equal(missing.status, 404);
});

test("startup refuses a credential whose AgentMail address does not match the binding", async (t) => {
  const api = await fakeAgentMail(new Map([
    [MAIN_MAIL_KEY, "someone-else@example.test"],
    [EDITOR_MAIL_KEY, "editor@example.test"],
  ]));
  t.after(() => api.close());
  const config = configFor(api.baseUrl);
  const service = createAgentMailMcpServer({ config, env: ENV });
  await assert.rejects(() => service.start(), /belongs to someone-else@example\.test, not main@example\.test/);
  await service.close();
});
