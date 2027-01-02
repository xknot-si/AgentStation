import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildInstructions, serverContext } from "./server.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, "server.mjs");
const SECRET = "test-agentmail-secret-token";

const STATION_ENV = {
  AGENTMAIL_STATION_NAME: "cpswang",
  AGENTMAIL_STATION_ORIGIN: "https://cpswang.xknot.si",
  AGENTMAIL_MCP_RELEASE: "test-release",
};

async function fakeAgentMail(handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    let body = null;
    if (raw.trim()) {
      try {
        body = JSON.parse(raw);
      } catch {
        body = raw;
      }
    }
    const url = new URL(req.url, "http://127.0.0.1");
    const request = {
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: req.headers,
      body,
    };
    requests.push(request);
    let reply;
    try {
      reply = await handler(request);
    } catch (error) {
      reply = { status: 500, body: { error: { code: "fake_error", message: String(error?.message || error) } } };
    }
    if (!reply) reply = { status: 404, body: { error: { code: "not_mocked", message: "route not mocked" } } };
    res.writeHead(reply.status || 200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(reply.body ?? reply));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function startMcp(env) {
  const child = spawn(process.execPath, [SERVER, "--stdio"], {
    env: {
      PATH: process.env.PATH || "/usr/bin:/bin",
      HOME: process.env.HOME || "/tmp",
      ...env,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buffer = "";
  let stderr = "";
  let protocolOutput = "";
  let exited = false;
  const pending = new Map();
  let nextId = 1;

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        protocolOutput += `${line}\n`;
        continue;
      }
      if (message.id === undefined || message.id === null) continue;
      const waiter = pending.get(message.id);
      if (!waiter) continue;
      pending.delete(message.id);
      clearTimeout(waiter.timer);
      if (message.error) waiter.reject(Object.assign(new Error(message.error.message), { rpcError: message.error }));
      else waiter.resolve(message);
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.on("exit", (code, signal) => {
    exited = true;
    for (const waiter of pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`MCP server exited (code=${code}, signal=${signal})`));
    }
    pending.clear();
  });

  function request(method, params) {
    const id = nextId;
    nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timed out waiting for ${method}`));
      }, 5_000);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  function notify(method, params = {}) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  async function stop() {
    if (exited) return;
    child.kill("SIGTERM");
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 1_000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  return {
    request,
    notify,
    stop,
    stderr: () => stderr,
    protocolOutput: () => protocolOutput,
  };
}

async function initialize(mcp) {
  const response = await mcp.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test-harness", version: "1" },
  });
  mcp.notify("notifications/initialized");
  return response;
}

test("server context rejects unsupported modes and instructions stay within the harness limit", () => {
  assert.throws(() => serverContext({ AGENTMAIL_MCP_MODE: "admin" }), /Unsupported/);
  const context = {
    mode: "readonly",
    stationName: "cpswang",
    stationOrigin: "https://cpswang.xknot.si",
  };
  const instructions = buildInstructions(context);
  assert.match(instructions, /cpswang\.xknot\.si/);
  assert.match(instructions, /readonly mode/);
  assert.ok(instructions.length < 2_000);
});

test("readonly mode exposes only safe tools and reports explicit station context", async (t) => {
  const api = await fakeAgentMail(({ method, path: requestPath }) => {
    if (method === "GET" && requestPath === "/v1/agent/me") {
      return {
        body: { id: "agt_test", address: "cpswang@xknot.si", display_name: "cpswang", status: "active" },
      };
    }
    return null;
  });
  t.after(() => api.close());
  const mcp = startMcp({
    ...STATION_ENV,
    AGENTMAIL_API_URL: api.baseUrl,
    AGENTMAIL_API_KEY: SECRET,
    AGENTMAIL_MCP_MODE: "readonly",
  });
  t.after(() => mcp.stop());

  const init = await initialize(mcp);
  assert.equal(init.result.serverInfo.name, "agentmail");
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.match(init.result.instructions, /readonly mode/);
  assert.ok(init.result.instructions.length < 2_000);
  assert.equal(init.result.instructions.includes(SECRET), false);

  const listed = await mcp.request("tools/list", {});
  const names = listed.result.tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [
    "get_receipt",
    "list_contacts",
    "list_events",
    "list_groups",
    "list_receipts",
    "preflight_send",
    "status",
  ]);
  const statusTool = listed.result.tools.find((tool) => tool.name === "status");
  assert.equal(statusTool.annotations.readOnlyHint, true);

  const status = await mcp.request("tools/call", { name: "status", arguments: {} });
  assert.equal(status.result.isError, undefined);
  assert.equal(status.result.structuredContent.account.address, "cpswang@xknot.si");
  assert.equal(status.result.structuredContent.context.mode, "readonly");
  assert.equal(status.result.structuredContent.context.station.name, "cpswang");
  assert.equal(status.result.structuredContent.context.station.origin, "https://cpswang.xknot.si");
  assert.equal(api.requests.length, 1);
  assert.equal(api.requests[0].headers.authorization, `Bearer ${SECRET}`);
  assert.equal(JSON.stringify(status).includes(SECRET), false);
  assert.equal(mcp.stderr().includes(SECRET), false);
  assert.equal(mcp.protocolOutput(), "");

  await assert.rejects(
    mcp.request("tools/call", { name: "send_message", arguments: { to: ["a@example.com"] } }),
    (error) => error.rpcError?.code === -32602
  );
  assert.equal(api.requests.length, 1);
});

test("readonly metadata calls are forwarded and API errors stay in structured tool results", async (t) => {
  const api = await fakeAgentMail(({ method, path: requestPath }) => {
    if (method === "GET" && requestPath === "/v1/agent/receipts") {
      return { body: { items: [{ id: "rec_1" }], next_page_token: null } };
    }
    if (method === "GET" && requestPath === "/v1/agent/events") {
      return { body: { items: [{ id: "evt_1" }] } };
    }
    if (method === "POST" && requestPath === "/v1/agent/messages/preflight") {
      return { body: { sendable: true, recipients: [] } };
    }
    if (method === "GET" && requestPath === "/v1/agent/receipts/rec_missing") {
      return { status: 404, body: { error: { code: "receipt_not_found", message: "receipt not found" } } };
    }
    return null;
  });
  t.after(() => api.close());
  const mcp = startMcp({
    ...STATION_ENV,
    AGENTMAIL_API_URL: api.baseUrl,
    AGENTMAIL_API_KEY: SECRET,
    AGENTMAIL_MCP_MODE: "readonly",
  });
  t.after(() => mcp.stop());
  await initialize(mcp);

  const receipts = await mcp.request("tools/call", { name: "list_receipts", arguments: {} });
  assert.deepEqual(receipts.result.structuredContent.items, [{ id: "rec_1" }]);

  const events = await mcp.request("tools/call", {
    name: "list_events",
    arguments: { limit: 7, page_token: "a+b", receipt_id: "rec_1", event_type: "recipient_delivered" },
  });
  assert.deepEqual(events.result.structuredContent.items, [{ id: "evt_1" }]);
  const eventsRequest = api.requests.find((request) => request.path === "/v1/agent/events");
  assert.deepEqual(eventsRequest.query, {
    limit: "7",
    page_token: "a+b",
    receipt_id: "rec_1",
    event_type: "recipient_delivered",
  });

  const preflight = await mcp.request("tools/call", {
    name: "preflight_send",
    arguments: {
      to: ["alice@example.com"],
      cc: ["bob@example.com"],
      in_reply_to: "<original@example.com>",
    },
  });
  assert.equal(preflight.result.structuredContent.sendable, true);
  const preflightRequest = api.requests.find((request) => request.path === "/v1/agent/messages/preflight");
  assert.deepEqual(preflightRequest.body, {
    to: ["alice@example.com"],
    cc: ["bob@example.com"],
    in_reply_to: "<original@example.com>",
  });

  const missing = await mcp.request("tools/call", {
    name: "get_receipt",
    arguments: { receipt_id: "rec_missing" },
  });
  assert.equal(missing.result.isError, true);
  assert.equal(missing.result.structuredContent.error.code, "receipt_not_found");
  assert.equal(missing.result.structuredContent.error.message, "receipt not found");
  assert.equal(JSON.stringify(missing).includes(SECRET), false);
});

test("full mode exposes write tools and forwards pull, ack, renew and send semantics", async (t) => {
  const api = await fakeAgentMail(({ method, path: requestPath }) => {
    if (method === "POST" && requestPath === "/v1/agent/messages") {
      return {
        status: 202,
        body: { message_id: "msg_out", status: "sent", owner_copy: { enabled: false, status: "disabled" } },
      };
    }
    if (method === "POST" && requestPath === "/v1/agent/messages/pull") {
      return { body: { items: [{ id: "msg_in", lease_token: "lease-1" }], lease_seconds: 300 } };
    }
    if (method === "POST" && requestPath === "/v1/agent/messages/msg_in/ack") {
      return { body: { status: "acked" } };
    }
    if (method === "POST" && requestPath === "/v1/agent/messages/msg_in/lease/renew") {
      return { body: { status: "renewed" } };
    }
    return null;
  });
  t.after(() => api.close());
  const mcp = startMcp({
    ...STATION_ENV,
    AGENTMAIL_API_URL: api.baseUrl,
    AGENTMAIL_API_KEY: SECRET,
    AGENTMAIL_MCP_MODE: "full",
  });
  t.after(() => mcp.stop());
  await initialize(mcp);

  const listed = await mcp.request("tools/list", {});
  const names = listed.result.tools.map((tool) => tool.name);
  for (const expected of ["pull_messages", "ack_message", "renew_lease", "send_message"]) {
    assert.ok(names.includes(expected), `missing ${expected}`);
  }
  const sendTool = listed.result.tools.find((tool) => tool.name === "send_message");
  assert.equal(sendTool.annotations.openWorldHint, true);
  const pullTool = listed.result.tools.find((tool) => tool.name === "pull_messages");
  assert.equal(pullTool.annotations.destructiveHint, true);

  const sent = await mcp.request("tools/call", {
    name: "send_message",
    arguments: {
      to: ["alice@example.com"],
      cc: ["bob@example.com"],
      subject: "Hello",
      text: "Body",
      html: "<p>Body</p>",
      in_reply_to: "<message@example.com>",
      idempotency_key: "send-key-1",
      attachments: [
        { filename: "note.txt", content_type: "text/plain", content_base64: "aGVsbG8=", ignored: true },
      ],
    },
  });
  assert.equal(sent.result.structuredContent.message_id, "msg_out");
  const sendRequest = api.requests.find((request) => request.path === "/v1/agent/messages");
  assert.equal(sendRequest.headers["idempotency-key"], "send-key-1");
  assert.equal(sendRequest.headers.authorization, `Bearer ${SECRET}`);
  assert.deepEqual(sendRequest.body, {
    to: ["alice@example.com"],
    cc: ["bob@example.com"],
    subject: "Hello",
    text: "Body",
    html: "<p>Body</p>",
    in_reply_to: "<message@example.com>",
    attachments: [{ filename: "note.txt", content_type: "text/plain", content_base64: "aGVsbG8=" }],
  });

  const pulled = await mcp.request("tools/call", { name: "pull_messages", arguments: {} });
  assert.equal(pulled.result.structuredContent.items[0].lease_token, "lease-1");
  const pullRequest = api.requests.find((request) => request.path === "/v1/agent/messages/pull");
  assert.deepEqual(pullRequest.body, { limit: 20, lease_seconds: 300 });

  const acked = await mcp.request("tools/call", {
    name: "ack_message",
    arguments: { message_id: "msg_in", lease_token: "lease-1" },
  });
  assert.equal(acked.result.structuredContent.status, "acked");
  const ackRequest = api.requests.find((request) => request.path === "/v1/agent/messages/msg_in/ack");
  assert.deepEqual(ackRequest.body, { lease_token: "lease-1" });

  const renewed = await mcp.request("tools/call", {
    name: "renew_lease",
    arguments: { message_id: "msg_in", lease_token: "lease-1", lease_seconds: 120 },
  });
  assert.equal(renewed.result.structuredContent.status, "renewed");
  const renewRequest = api.requests.find((request) => request.path === "/v1/agent/messages/msg_in/lease/renew");
  assert.deepEqual(renewRequest.body, { lease_token: "lease-1", lease_seconds: 120 });

  const invalid = await mcp.request("tools/call", {
    name: "ack_message",
    arguments: { message_id: "msg_in" },
  });
  assert.equal(invalid.result.isError, true);
  assert.equal(invalid.result.structuredContent.error.code, "invalid_arguments");
});

test("a server without an AgentMail key fails at startup without echoing a secret", async () => {
  const child = spawn(process.execPath, [SERVER, "--stdio"], {
    env: {
      PATH: process.env.PATH || "/usr/bin:/bin",
      HOME: process.env.HOME || "/tmp",
      AGENTMAIL_API_URL: "http://127.0.0.1:1",
      AGENTMAIL_MCP_MODE: "readonly",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const code = await new Promise((resolve) => child.once("exit", resolve));
  assert.notEqual(code, 0);
  assert.match(stderr, /AGENTMAIL_API_KEY is required/);
  assert.equal(stdout, "");
});
