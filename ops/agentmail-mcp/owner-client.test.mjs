import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createOwnerClient, readOwnerSession } from "./owner-client.mjs";

const SESSION = "owner-session-secret-value";

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

test("Owner session files must be private and contain one token", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "agentmail-owner-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "owner.session");
  await writeFile(file, `${SESSION}\n`, { mode: 0o600 });
  assert.equal(await readOwnerSession(file), SESSION);

  await chmod(file, 0o644);
  await assert.rejects(() => readOwnerSession(file), /must not be readable or writable by group or others/);
  await chmod(file, 0o600);
  await writeFile(file, "two words");
  await assert.rejects(() => readOwnerSession(file), /must contain one session token/);
  await assert.rejects(() => readOwnerSession(path.join(dir, "missing")), /does not exist/);

  const link = path.join(dir, "linked.session");
  await writeFile(file, SESSION, { mode: 0o600 });
  await symlink(file, link);
  await assert.rejects(() => readOwnerSession(link), /regular file, not a symlink/);
});

test("Owner client calls only the narrow mailbox lifecycle endpoints", async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
    const pathname = new URL(url).pathname;
    if (pathname === "/v1/owner/me") return jsonResponse({ id: "own_1", email: "owner@example.test" });
    if (pathname === "/v1/owner/agents" && init.method === "POST") {
      return jsonResponse({ id: "agt_1", address: "new-agent@example.test", created: true, status: "active" });
    }
    if (pathname === "/v1/owner/agents/agt_1" && init.method === "PATCH") return jsonResponse({ ok: true });
    if (pathname === "/v1/owner/agents/agt_1/keys/reveal") return jsonResponse({ api_key: "agent-key" });
    if (pathname === "/v1/owner/agents/agt_1/keys/rotate" && init.method === "POST") {
      return jsonResponse({ api_key: "rotated-key" });
    }
    if (pathname === "/v1/owner/agents/agt_1/retire" && init.method === "POST") {
      return jsonResponse({ id: "agt_1", status: "retired" });
    }
    throw new Error(`unexpected request ${init.method} ${pathname}`);
  };
  const client = createOwnerClient({
    baseUrl: "https://agentmail.example.test",
    session: SESSION,
    fetchImpl,
  });

  await client.me();
  await client.createAgent({ username: "new-agent", public_visible: false }, { idempotencyKey: "idem-1" });
  await client.patchAgent("agt_1", { display_name: "New Agent" });
  await client.revealKey("agt_1");
  await client.rotateKey("agt_1");
  await client.retireAgent("agt_1");

  assert.deepEqual(requests.map((entry) => [entry.method, new URL(entry.url).pathname]), [
    ["GET", "/v1/owner/me"],
    ["POST", "/v1/owner/agents"],
    ["PATCH", "/v1/owner/agents/agt_1"],
    ["GET", "/v1/owner/agents/agt_1/keys/reveal"],
    ["POST", "/v1/owner/agents/agt_1/keys/rotate"],
    ["POST", "/v1/owner/agents/agt_1/retire"],
  ]);
  for (const entry of requests) assert.equal(entry.headers.Authorization, `Bearer ${SESSION}`);
  assert.equal(requests[1].headers["Idempotency-Key"], "idem-1");
  assert.deepEqual(requests[1].body, { username: "new-agent", public_visible: false });
  assert.deepEqual(requests[2].body, { display_name: "New Agent" });
});

test("an expired Owner session is reported without echoing its value", async () => {
  const client = createOwnerClient({
    baseUrl: "https://agentmail.example.test",
    session: SESSION,
    fetchImpl: async () =>
      jsonResponse({ error: { code: "unauthorized", message: "invalid or expired owner session" } }, 401),
  });
  await assert.rejects(
    () => client.me(),
    (error) => {
      assert.equal(error.code, "owner_session_expired");
      assert.equal(error.status, 401);
      assert.match(error.message, /refresh ownerSessionFile/);
      assert.equal(error.message.includes(SESSION), false);
      return true;
    }
  );
});

test("Owner API errors keep the API code and status for tool results", async () => {
  const client = createOwnerClient({
    baseUrl: "https://agentmail.example.test",
    session: SESSION,
    fetchImpl: async () =>
      jsonResponse(
        {
          error: {
            code: "address_taken",
            message: "address already exists",
            detail: { existing_agent_id: "agt_other" },
          },
        },
        409
      ),
  });
  await assert.rejects(
    () => client.createAgent({ username: "taken" }),
    (error) => {
      assert.equal(error.code, "address_taken");
      assert.equal(error.status, 409);
      assert.equal(error.message, "address already exists");
      return true;
    }
  );
});
