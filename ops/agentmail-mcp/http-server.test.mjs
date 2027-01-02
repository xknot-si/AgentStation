import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createAgentMailMcpServer } from "./http-server.mjs";
import { hashAccessToken } from "./registry.mjs";

const ALPHA_TOKEN = "amm_alpha-mcp-token";
const BETA_TOKEN = "amm_beta-mcp-token";
const OWNER_SESSION = "owner-session-preview-secret";
const READONLY_TOOLS = [
  "get_receipt",
  "list_contacts",
  "list_events",
  "list_groups",
  "list_receipts",
  "preflight_send",
  "status",
];
const FULL_ONLY_TOOLS = [
  "ack_message",
  "create_contact",
  "pull_messages",
  "renew_lease",
  "send_message",
  "set_contact_status",
  "update_contact",
];
const MANAGEMENT_TOOLS = ["mailbox_attach", "mailbox_create", "mailbox_delete", "mailbox_get", "mailbox_update"];

function json(res, status, body, headers = {}) {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

async function fakeEnvironment({ acceptedOwnerSession = OWNER_SESSION } = {}) {
  const agents = new Map();
  const keys = new Map();
  const requests = [];
  let nextId = 1;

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
    requests.push({
      method: req.method,
      path: url.pathname,
      authorization: req.headers.authorization || "",
      body,
    });

    const ownerRequest = url.pathname.startsWith("/v1/owner/");
    if (ownerRequest) {
      if (req.headers.authorization !== `Bearer ${acceptedOwnerSession}`) {
        json(res, 401, { error: { code: "unauthorized", message: "invalid or expired owner session" } });
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/owner/me") {
        json(res, 200, { id: "own_preview", email: "owner@example.test", is_admin: false });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/owner/agents") {
        const username = String(body.username || "").trim().toLowerCase();
        const existing = [...agents.values()].find(
          (agent) => agent.address.toLowerCase() === `${username}@example.test`
        );
        if (existing) {
          json(res, 200, { ...existing, created: false });
          return;
        }
        const id = `agt_${nextId++}`;
        const now = new Date().toISOString();
        const agent = {
          id,
          owner_id: "own_preview",
          address: `${username}@example.test`,
          display_name: body.display_name || "",
          status: "active",
          public_visible: body.public_visible,
          owner_copy: body.owner_copy,
          avatar_url: "/v1/avatars/presets/orbit",
          avatar_preset: "orbit",
          created_at: now,
          updated_at: now,
          retired_at: null,
          created: true,
        };
        const key = `mailkey_${id}`;
        agents.set(id, agent);
        keys.set(id, key);
        json(res, 201, agent);
        return;
      }
      const patchMatch = /^\/v1\/owner\/agents\/([^/]+)$/.exec(url.pathname);
      if (req.method === "PATCH" && patchMatch) {
        const agent = agents.get(decodeURIComponent(patchMatch[1]));
        if (!agent) {
          json(res, 404, { error: { code: "agent_not_found", message: "agent not found" } });
          return;
        }
        for (const key of ["display_name", "public_visible", "owner_copy", "avatar_preset"]) {
          if (key in body) agent[key] = body[key];
        }
        agent.updated_at = new Date().toISOString();
        json(res, 200, agent);
        return;
      }
      const revealMatch = /^\/v1\/owner\/agents\/([^/]+)\/keys\/reveal$/.exec(url.pathname);
      if (req.method === "GET" && revealMatch) {
        const agent = agents.get(decodeURIComponent(revealMatch[1]));
        if (!agent) {
          json(res, 404, { error: { code: "agent_not_found", message: "agent not found" } });
          return;
        }
        if (agent.status !== "active") {
          json(res, 409, { error: { code: "agent_not_active", message: "agent is not active" } });
          return;
        }
        json(res, 200, { api_key: keys.get(agent.id) });
        return;
      }
      const rotateMatch = /^\/v1\/owner\/agents\/([^/]+)\/keys\/rotate$/.exec(url.pathname);
      if (req.method === "POST" && rotateMatch) {
        const agent = agents.get(decodeURIComponent(rotateMatch[1]));
        if (!agent || agent.status !== "active") {
          json(res, 409, { error: { code: "agent_not_active", message: "agent is not active" } });
          return;
        }
        const key = `mailkey_${agent.id}_${Date.now()}`;
        keys.set(agent.id, key);
        json(res, 201, { api_key: key });
        return;
      }
      const retireMatch = /^\/v1\/owner\/agents\/([^/]+)\/retire$/.exec(url.pathname);
      if (req.method === "POST" && retireMatch) {
        const agent = agents.get(decodeURIComponent(retireMatch[1]));
        if (!agent) {
          json(res, 404, { error: { code: "agent_not_found", message: "agent not found" } });
          return;
        }
        agent.status = "retired";
        agent.retired_at = new Date().toISOString();
        keys.delete(agent.id);
        json(res, 200, agent);
        return;
      }
      json(res, 404, { error: { code: "not_found", message: "not mocked" } });
      return;
    }

    if (req.method === "GET" && url.pathname === "/v1/agent/me") {
      const key = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
      const entry = [...keys.entries()].find(([, value]) => value === key);
      const agent = entry ? agents.get(entry[0]) : null;
      if (!agent || agent.status !== "active") {
        json(res, 401, { error: { code: "unauthorized", message: "invalid AgentMail API key" } });
        return;
      }
      json(res, 200, agent);
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/agent/receipts") {
      const key = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
      if (![...keys.values()].includes(key)) {
        json(res, 401, { error: { code: "unauthorized", message: "invalid AgentMail API key" } });
        return;
      }
      json(res, 200, { items: [{ id: "rec_preview" }], next_page_token: null });
      return;
    }
    json(res, 404, { error: { code: "not_found", message: "not mocked" } });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    agents,
    keys,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function configFor({ baseUrl, stateFile, ownerSessionFile }) {
  return {
    version: 2,
    site: "cpswang",
    stationOrigin: "https://cpswang.xknot.si",
    listen: { host: "127.0.0.1", port: 0 },
    agentMailBaseUrl: baseUrl,
    stateFile,
    ownerSessionFile,
    agents: [
      {
        id: "alpha",
        mode: "readonly",
        accessTokenHashes: [hashAccessToken(ALPHA_TOKEN)],
      },
      {
        id: "beta",
        mode: "full",
        accessTokenHashes: [hashAccessToken(BETA_TOKEN)],
      },
    ],
  };
}

function seedAgentMailbox(fake, { id, address, apiKey, displayName = "Owner Supplied" }) {
  const now = "2027-01-02T00:00:00Z";
  fake.agents.set(id, {
    id,
    owner_id: "own_owner_supplied",
    address,
    display_name: displayName,
    status: "active",
    public_visible: false,
    owner_copy: false,
    avatar_url: "/v1/avatars/presets/orbit",
    avatar_preset: "orbit",
    created_at: now,
    updated_at: now,
    retired_at: null,
  });
  fake.keys.set(id, apiKey);
}

async function setup(t, { ownerSession = OWNER_SESSION, writeOwnerSession = true, createFileMode = 0o600 } = {}) {
  const fake = await fakeEnvironment();
  const dir = await mkdtemp(path.join(tmpdir(), "agentmail-http-"));
  const stateFile = path.join(dir, "state.json");
  const ownerSessionFile = path.join(dir, "owner.session");
  if (writeOwnerSession) {
    await writeFile(ownerSessionFile, ownerSession, { mode: createFileMode });
    await chmod(ownerSessionFile, createFileMode);
  }
  const service = createAgentMailMcpServer({
    config: configFor({ baseUrl: fake.baseUrl, stateFile, ownerSessionFile }),
  });
  const { port } = await service.start();
  t.after(async () => {
    await service.close();
    await fake.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { fake, dir, stateFile, ownerSessionFile, port };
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
  return { status: response.status, text, json: text ? JSON.parse(text) : null, headers: response.headers };
}

let nextId = 1;
async function rpc(port, token, method, params = {}) {
  return request(port, "/mcp", {
    token,
    body: { jsonrpc: "2.0", id: nextId++, method, params },
  });
}

async function callTool(port, token, name, args = {}) {
  return rpc(port, token, "tools/call", { name, arguments: args });
}

async function initialize(port, token) {
  return rpc(port, token, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "http-test", version: "1" },
  });
}

function toolNames(response) {
  return response.json.result.tools.map((tool) => tool.name).sort();
}

test("an Agent can create, update, and retire only its own mailbox without changing its identity", async (t) => {
  const { fake, stateFile, port } = await setup(t);

  const unauthorized = await rpc(port, "", "tools/list", {});
  assert.equal(unauthorized.status, 401);
  const initializeAlpha = await initialize(port, ALPHA_TOKEN);
  assert.match(initializeAlpha.json.result.instructions, /Authenticated Agent: alpha/);
  assert.match(initializeAlpha.json.result.instructions, /mailbox_create/);
  assert.match(initializeAlpha.json.result.instructions, /All tools act only on that identity/);
  assert.ok(initializeAlpha.json.result.instructions.length < 2_000);
  assert.equal(initializeAlpha.text.includes(OWNER_SESSION), false);

  const alphaToolsBefore = await rpc(port, ALPHA_TOKEN, "tools/list", {});
  assert.deepEqual(toolNames(alphaToolsBefore), [...READONLY_TOOLS, ...MANAGEMENT_TOOLS].sort());
  const betaTools = await rpc(port, BETA_TOKEN, "tools/list", {});
  assert.deepEqual(toolNames(betaTools), [...READONLY_TOOLS, ...FULL_ONLY_TOOLS, ...MANAGEMENT_TOOLS].sort());
  for (const tool of alphaToolsBefore.json.result.tools) {
    assert.equal("agent_id" in (tool.inputSchema?.properties || {}), false, tool.name);
    assert.equal("mailbox_id" in (tool.inputSchema?.properties || {}), false, tool.name);
  }

  const beforeStatus = await callTool(port, ALPHA_TOKEN, "status");
  assert.equal(beforeStatus.json.result.structuredContent.account, null);
  assert.equal(beforeStatus.json.result.structuredContent.mailbox, null);
  assert.deepEqual(beforeStatus.json.result.structuredContent.context.agent, { id: "alpha", mailbox: null });
  assert.equal(beforeStatus.json.result.structuredContent.context.mode, "readonly");

  const beforeReceipts = await callTool(port, ALPHA_TOKEN, "list_receipts");
  assert.equal(beforeReceipts.json.result.isError, true);
  assert.equal(beforeReceipts.json.result.structuredContent.error.code, "mailbox_not_bound");
  assert.equal(fake.requests.filter((item) => item.path.startsWith("/v1/owner/")).length, 0);

  const created = await callTool(port, ALPHA_TOKEN, "mailbox_create", {
    username: "alpha-agent",
    display_name: "Alpha Agent",
    idempotency_key: "idem-alpha-create",
  });
  assert.equal(created.json.result.isError, undefined);
  assert.equal(created.json.result.structuredContent.mailbox.address, "alpha-agent@example.test");
  assert.equal(created.json.result.structuredContent.mailbox.public_visible, false);
  assert.equal(created.json.result.structuredContent.mailbox.owner_copy, false);
  assert.equal("api_key" in created.json.result.structuredContent.mailbox, false);
  assert.equal(created.text.includes(OWNER_SESSION), false);
  assert.equal(created.text.includes("mailkey_"), false);
  const createRequest = fake.requests.find((item) => item.method === "POST" && item.path === "/v1/owner/agents");
  assert.equal(createRequest.authorization, `Bearer ${OWNER_SESSION}`);
  assert.deepEqual(createRequest.body, {
    username: "alpha-agent",
    public_visible: false,
    owner_copy: false,
    display_name: "Alpha Agent",
  });
  assert.equal(fake.requests.some((item) => item.path === "/v1/owner/me"), false);

  const alphaToolsAfter = await rpc(port, ALPHA_TOKEN, "tools/list", {});
  assert.deepEqual(toolNames(alphaToolsAfter), toolNames(alphaToolsBefore), "tool discovery stays stable");
  const afterStatus = await callTool(port, ALPHA_TOKEN, "status");
  assert.equal(afterStatus.json.result.structuredContent.account.address, "alpha-agent@example.test");
  assert.equal(afterStatus.json.result.structuredContent.mailbox.address, "alpha-agent@example.test");
  assert.deepEqual(afterStatus.json.result.structuredContent.context.agent, {
    id: "alpha",
    mailbox: "alpha-agent@example.test",
  });
  assert.equal(afterStatus.json.result.structuredContent.context.mode, "readonly");
  const receipts = await callTool(port, ALPHA_TOKEN, "list_receipts");
  assert.equal(receipts.json.result.isError, undefined);
  assert.deepEqual(receipts.json.result.structuredContent.items, [{ id: "rec_preview" }]);

  const state = JSON.parse(await readFile(stateFile, "utf8"));
  assert.equal(state.agents.alpha.mailbox.api_key, "mailkey_agt_1");
  assert.equal(state.agents.beta, undefined);

  const betaCreated = await callTool(port, BETA_TOKEN, "mailbox_create", { display_name: "Beta Agent" });
  assert.equal(betaCreated.json.result.isError, undefined);
  const betaMailbox = betaCreated.json.result.structuredContent.mailbox;
  assert.match(betaMailbox.address.split("@")[0], /^beta-[0-9a-f]{6}$/);
  const betaDisplay = betaMailbox.display_name;
  assert.equal(betaDisplay, "Beta Agent");

  const injectedUpdate = await callTool(port, ALPHA_TOKEN, "mailbox_update", {
    agent_id: "beta",
    mailbox_id: betaMailbox.id,
    display_name: "Alpha Renamed",
  });
  assert.equal(injectedUpdate.json.result.structuredContent.mailbox.display_name, "Alpha Renamed");
  const alphaAfterUpdate = await callTool(port, ALPHA_TOKEN, "mailbox_get");
  assert.equal(alphaAfterUpdate.json.result.structuredContent.mailbox.address, "alpha-agent@example.test");
  const betaAfterUpdate = await callTool(port, BETA_TOKEN, "mailbox_get");
  assert.equal(betaAfterUpdate.json.result.structuredContent.mailbox.display_name, betaDisplay);
  const patchedIds = fake.requests
    .filter((item) => item.method === "PATCH")
    .map((item) => item.path.split("/").at(-1));
  assert.deepEqual(patchedIds, ["agt_1"]);

  const refusedDelete = await callTool(port, ALPHA_TOKEN, "mailbox_delete", { confirm: false });
  assert.equal(refusedDelete.json.result.isError, true);
  assert.equal((await callTool(port, ALPHA_TOKEN, "mailbox_get")).json.result.structuredContent.mailbox.address, "alpha-agent@example.test");

  const deleted = await callTool(port, ALPHA_TOKEN, "mailbox_delete", {
    confirm: true,
    agent_id: "beta",
    mailbox_id: betaMailbox.id,
  });
  assert.equal(deleted.json.result.isError, undefined);
  assert.equal(deleted.json.result.structuredContent.deleted, true);
  assert.equal(deleted.json.result.structuredContent.mailbox.status, "retired");
  assert.equal((await callTool(port, BETA_TOKEN, "mailbox_get")).json.result.structuredContent.mailbox.id, betaMailbox.id);
  assert.equal((await callTool(port, ALPHA_TOKEN, "mailbox_get")).json.result.structuredContent.mailbox, null);
  assert.equal((await callTool(port, ALPHA_TOKEN, "status")).json.result.structuredContent.account, null);
  assert.equal(
    (await callTool(port, ALPHA_TOKEN, "list_receipts")).json.result.structuredContent.error.code,
    "mailbox_not_bound"
  );
  const retiredRequests = fake.requests.filter((item) => item.method === "POST" && item.path.endsWith("/retire"));
  assert.deepEqual(retiredRequests.map((item) => item.path.split("/").at(-2)), ["agt_1"]);

  const collision = await callTool(port, ALPHA_TOKEN, "mailbox_create", {
    username: betaMailbox.address.split("@")[0],
  });
  assert.equal(collision.json.result.isError, true);
  assert.equal(collision.json.result.structuredContent.error.code, "mailbox_address_taken");
  assert.equal((await callTool(port, BETA_TOKEN, "mailbox_get")).json.result.structuredContent.mailbox.id, betaMailbox.id);
  assert.equal(JSON.stringify(await rpc(port, BETA_TOKEN, "tools/list", {})).includes("mailkey_"), false);

  const second = await callTool(port, ALPHA_TOKEN, "mailbox_create", { username: "alpha-again" });
  assert.equal(second.json.result.isError, undefined);
  assert.equal(second.json.result.structuredContent.mailbox.address, "alpha-again@example.test");
  assert.equal((await initialize(port, ALPHA_TOKEN)).json.result.protocolVersion, "2025-06-18");
});

test("an Agent can bind an existing mailbox and key handed over by its owner", async (t) => {
  const { fake, port, stateFile } = await setup(t, { writeOwnerSession: false });
  const supplied = {
    id: "agt_owner_given",
    address: "owner-given@example.test",
    apiKey: "owner-given-agent-key",
    displayName: "Owner Given",
  };
  seedAgentMailbox(fake, supplied);

  const initialized = await initialize(port, ALPHA_TOKEN);
  assert.match(initialized.json.result.instructions, /mailbox_attach/);
  const listed = await rpc(port, ALPHA_TOKEN, "tools/list", {});
  const attachTool = listed.json.result.tools.find((tool) => tool.name === "mailbox_attach");
  assert.deepEqual(attachTool.inputSchema.required, ["address", "api_key"]);
  assert.equal("agent_id" in attachTool.inputSchema.properties, false);

  const wrongKey = await callTool(port, ALPHA_TOKEN, "mailbox_attach", {
    address: supplied.address,
    api_key: "not-the-right-key",
  });
  assert.equal(wrongKey.json.result.isError, true);
  assert.equal(wrongKey.text.includes("not-the-right-key"), false);
  assert.equal(JSON.parse(await readFile(stateFile, "utf8")).agents.alpha, undefined);

  const wrongAddress = await callTool(port, ALPHA_TOKEN, "mailbox_attach", {
    address: "wrong@example.test",
    api_key: supplied.apiKey,
  });
  assert.equal(wrongAddress.json.result.isError, true);
  assert.equal(wrongAddress.json.result.structuredContent.error.code, "mailbox_address_mismatch");
  assert.equal(wrongAddress.text.includes(supplied.apiKey), false);

  const attached = await callTool(port, ALPHA_TOKEN, "mailbox_attach", {
    address: supplied.address,
    api_key: supplied.apiKey,
  });
  assert.equal(attached.json.result.isError, undefined);
  assert.equal(attached.json.result.structuredContent.mailbox.address, supplied.address);
  assert.equal(attached.json.result.structuredContent.mailbox.id, supplied.id);
  assert.equal(attached.text.includes(supplied.apiKey), false);
  assert.equal(fake.requests.some((item) => item.path.startsWith("/v1/owner/")), false);
  assert.equal(attached.json.result.structuredContent.mailbox.owner_copy, false);

  const status = await callTool(port, ALPHA_TOKEN, "status");
  assert.equal(status.json.result.structuredContent.account.address, supplied.address);
  const receipts = await callTool(port, ALPHA_TOKEN, "list_receipts");
  assert.equal(receipts.json.result.isError, undefined);
  assert.deepEqual(receipts.json.result.structuredContent.items, [{ id: "rec_preview" }]);

  const state = JSON.parse(await readFile(stateFile, "utf8"));
  assert.equal(state.agents.alpha.mailbox.id, supplied.id);
  assert.equal(state.agents.alpha.mailbox.api_key, supplied.apiKey);

  const updateWithoutOwner = await callTool(port, ALPHA_TOKEN, "mailbox_update", { display_name: "Changed" });
  assert.equal(updateWithoutOwner.json.result.isError, true);
  assert.equal(updateWithoutOwner.json.result.structuredContent.error.code, "owner_session_unavailable");

  const betaTriesSame = await callTool(port, BETA_TOKEN, "mailbox_attach", {
    address: supplied.address,
    api_key: supplied.apiKey,
  });
  assert.equal(betaTriesSame.json.result.isError, true);
  assert.equal(betaTriesSame.json.result.structuredContent.error.code, "mailbox_address_taken");
  assert.equal((await callTool(port, ALPHA_TOKEN, "mailbox_get")).json.result.structuredContent.mailbox.id, supplied.id);

  const secondSupplied = {
    id: "agt_owner_given_2",
    address: "owner-given-two@example.test",
    apiKey: "owner-given-agent-key-two",
  };
  seedAgentMailbox(fake, secondSupplied);
  const switchRefused = await callTool(port, ALPHA_TOKEN, "mailbox_attach", {
    address: secondSupplied.address,
    api_key: secondSupplied.apiKey,
  });
  assert.equal(switchRefused.json.result.isError, true);
  assert.equal(switchRefused.json.result.structuredContent.error.code, "mailbox_already_exists");
  assert.equal((await callTool(port, ALPHA_TOKEN, "mailbox_get")).json.result.structuredContent.mailbox.id, supplied.id);

  fake.keys.set(supplied.id, "rotated-owner-supplied-key");
  const refreshed = await callTool(port, ALPHA_TOKEN, "mailbox_attach", {
    address: supplied.address,
    api_key: "rotated-owner-supplied-key",
  });
  assert.equal(refreshed.json.result.isError, undefined);
  const refreshedState = JSON.parse(await readFile(stateFile, "utf8"));
  assert.equal(refreshedState.agents.alpha.mailbox.api_key, "rotated-owner-supplied-key");
  assert.equal((await callTool(port, ALPHA_TOKEN, "status")).json.result.structuredContent.account.address, supplied.address);
});

test("Owner authorization failures are explicit and a refreshed session file works without restart", async (t) => {
  const { fake, ownerSessionFile, stateFile, port } = await setup(t, { writeOwnerSession: false });

  const missing = await callTool(port, ALPHA_TOKEN, "mailbox_create", { username: "needs-owner" });
  assert.equal(missing.json.result.isError, true);
  assert.equal(missing.json.result.structuredContent.error.code, "owner_session_unavailable");
  assert.equal(missing.json.result.structuredContent.error.message.includes(OWNER_SESSION), false);

  await writeFile(ownerSessionFile, "wrong-owner-session", { mode: 0o600 });
  const expired = await callTool(port, ALPHA_TOKEN, "mailbox_create", { username: "needs-owner" });
  assert.equal(expired.json.result.isError, true);
  assert.equal(expired.json.result.structuredContent.error.code, "owner_session_expired");
  assert.equal(expired.json.result.structuredContent.error.message.includes("wrong-owner-session"), false);
  assert.equal(JSON.parse(await readFile(stateFile, "utf8")).agents.alpha, undefined);

  await chmod(ownerSessionFile, 0o644);
  const publicSession = await callTool(port, ALPHA_TOKEN, "mailbox_create", { username: "needs-owner" });
  assert.equal(publicSession.json.result.isError, true);
  assert.equal(publicSession.json.result.structuredContent.error.code, "owner_session_unavailable");
  assert.match(publicSession.json.result.structuredContent.error.message, /must not be readable or writable/);

  await writeFile(ownerSessionFile, OWNER_SESSION, { mode: 0o600 });
  await chmod(ownerSessionFile, 0o600);
  const created = await callTool(port, ALPHA_TOKEN, "mailbox_create", { username: "needs-owner" });
  assert.equal(created.json.result.isError, undefined);
  assert.equal(created.json.result.structuredContent.mailbox.address, "needs-owner@example.test");
  assert.equal(fake.requests.some((item) => item.authorization === `Bearer ${OWNER_SESSION}`), true);
  assert.equal(JSON.stringify(created.json).includes(OWNER_SESSION), false);
});

test("the service reports AgentMail credential mismatch for state loaded at startup", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "agentmail-http-state-"));
  const stateFile = path.join(dir, "state.json");
  const ownerSessionFile = path.join(dir, "owner.session");
  const fakeB = await fakeEnvironment();
  t.after(async () => {
    await fakeB.close();
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(ownerSessionFile, OWNER_SESSION, { mode: 0o600 });
  await writeFile(
    stateFile,
    `${JSON.stringify({
      version: 1,
      agents: {
        alpha: {
          mailbox: {
            id: "agt_1",
            address: "alpha@example.test",
            api_key: "mailkey_agt_1",
            status: "active",
          },
        },
      },
      retired: [],
    }, null, 2)}\n`,
    { mode: 0o600 }
  );
  const config = configFor({ baseUrl: fakeB.baseUrl, stateFile, ownerSessionFile });
  const service = createAgentMailMcpServer({ config });
  await assert.rejects(() => service.start(), /AgentMail credential check failed for agent alpha/);
  await service.close();
});

test("HTTP transport still rejects bad requests and supports notifications and batching", async (t) => {
  const fake = await fakeEnvironment();
  const dir = await mkdtemp(path.join(tmpdir(), "agentmail-http-transport-"));
  const stateFile = path.join(dir, "state.json");
  const ownerSessionFile = path.join(dir, "owner.session");
  await writeFile(ownerSessionFile, OWNER_SESSION, { mode: 0o600 });
  const config = configFor({ baseUrl: fake.baseUrl, stateFile, ownerSessionFile });
  config.allowedOrigins = ["https://allowed.example.test"];
  config.maxBodyBytes = 64 * 1024;
  const service = createAgentMailMcpServer({ config });
  const { port } = await service.start();
  t.after(async () => {
    await service.close();
    await fake.close();
    await rm(dir, { recursive: true, force: true });
  });

  const notification = await request(port, "/mcp", {
    token: ALPHA_TOKEN,
    body: { jsonrpc: "2.0", method: "notifications/initialized" },
  });
  assert.equal(notification.status, 202);

  const batch = await request(port, "/mcp", {
    token: ALPHA_TOKEN,
    body: [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2026-07-28", capabilities: {} } },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    ],
  });
  assert.equal(batch.status, 200);
  assert.equal(batch.json[0].result.protocolVersion, "2025-06-18");
  assert.equal(batch.json[1].result.tools.length, 12);

  const badOrigin = await request(port, "/mcp", {
    token: ALPHA_TOKEN,
    headers: { Origin: "https://evil.example.test" },
    body: { jsonrpc: "2.0", id: 1, method: "ping", params: {} },
  });
  assert.equal(badOrigin.status, 403);
  const allowedOrigin = await request(port, "/mcp", {
    token: ALPHA_TOKEN,
    headers: { Origin: "https://allowed.example.test" },
    body: { jsonrpc: "2.0", id: 1, method: "ping", params: {} },
  });
  assert.equal(allowedOrigin.status, 200);
  assert.equal((await request(port, "/mcp", { token: ALPHA_TOKEN, body: "{not JSON" })).status, 400);
  assert.equal(
    (await request(port, "/mcp", {
      token: ALPHA_TOKEN,
      body: JSON.stringify({ padding: "x".repeat(70 * 1024) }),
    })).status,
    413
  );
  assert.equal((await request(port, "/mcp", { method: "GET" })).status, 405);
  assert.equal((await request(port, "/mcp", {
    token: ALPHA_TOKEN,
    headers: { "Content-Type": "text/plain" },
    body: "{}",
  })).status, 415);
});
