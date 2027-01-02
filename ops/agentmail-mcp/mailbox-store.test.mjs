import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { AgentMailError } from "./client.mjs";
import { openMailboxStore, publicMailbox } from "./mailbox-store.mjs";

const AGENTS = ["alpha", "beta"];

class FakeOwner {
  constructor() {
    this.agents = new Map();
    this.keys = new Map();
    this.calls = [];
    this.counter = 0;
    this.revealFailure = null;
  }

  async createAgent(body, { idempotencyKey } = {}) {
    this.calls.push({ method: "createAgent", body, idempotencyKey });
    const existing = [...this.agents.values()].find(
      (agent) => agent.address.toLowerCase() === `${body.username}@example.test`
    );
    if (existing) return { ...existing, created: false };
    const id = `agt_${++this.counter}`;
    const now = "2027-01-02T00:00:00Z";
    const agent = {
      id,
      owner_id: "own_1",
      address: `${body.username}@example.test`,
      status: "active",
      display_name: body.display_name || "",
      public_visible: body.public_visible,
      owner_copy: body.owner_copy,
      avatar_url: `/v1/avatars/presets/orbit`,
      avatar_preset: "orbit",
      created_at: now,
      updated_at: now,
      retired_at: null,
      created: true,
    };
    this.agents.set(id, agent);
    this.keys.set(id, `mail-key-${id}`);
    return agent;
  }

  async revealKey(id) {
    this.calls.push({ method: "revealKey", id });
    if (this.revealFailure) throw this.revealFailure;
    if (!this.keys.has(id)) {
      throw new AgentMailError("no active API key", { code: "api_key_not_found", status: 404 });
    }
    return { api_key: this.keys.get(id) };
  }

  async rotateKey(id) {
    this.calls.push({ method: "rotateKey", id });
    const key = `rotated-key-${++this.counter}`;
    this.keys.set(id, key);
    return { api_key: key };
  }

  async patchAgent(id, patch) {
    this.calls.push({ method: "patchAgent", id, patch });
    const agent = this.agents.get(id);
    Object.assign(agent, patch);
    return agent;
  }

  async retireAgent(id) {
    this.calls.push({ method: "retireAgent", id });
    const agent = this.agents.get(id);
    agent.status = "retired";
    agent.retired_at = "2027-01-02T01:02:03Z";
    return agent;
  }
}

async function tempStore(t, agents = AGENTS) {
  const dir = await mkdtemp(path.join(tmpdir(), "agentmail-store-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, "var", "state.json");
  const store = await openMailboxStore({ stateFile, agentIds: agents });
  return { dir, stateFile, store };
}

test("a new state file is private and starts with no mailboxes", async (t) => {
  const { stateFile, store } = await tempStore(t);
  const parsed = JSON.parse(await readFile(stateFile, "utf8"));
  assert.deepEqual(parsed, { version: 1, agents: {}, retired: [] });
  assert.equal((await stat(stateFile)).mode & 0o777, 0o600);
  assert.equal((await stat(path.dirname(stateFile))).mode & 0o777, 0o700);
  assert.equal(store.get("alpha"), null);
  assert.equal(store.view("alpha"), null);
});

test("an Agent with no mailbox creates exactly one for itself", async (t) => {
  const { stateFile, store } = await tempStore(t);
  const owner = new FakeOwner();
  const mailbox = await store.create(
    "alpha",
    {
      username: "alpha-agent",
      displayName: "Alpha Agent",
      publicVisible: false,
      ownerCopy: true,
      idempotencyKey: "create-alpha",
    },
    async () => owner
  );
  assert.equal(mailbox.address, "alpha-agent@example.test");
  assert.equal(mailbox.status, "active");
  assert.equal("api_key" in mailbox, false);
  assert.match(owner.calls[0].idempotencyKey, /^agentmail-mcp-[0-9a-f]{64}$/);
  assert.deepEqual(owner.calls[0].body, {
    username: "alpha-agent",
    display_name: "Alpha Agent",
    public_visible: false,
    owner_copy: true,
  });
  assert.equal(store.get("alpha").api_key, "mail-key-agt_1");
  assert.equal(store.view("beta"), null);
  assert.equal(store.activeMailboxes().length, 1);

  await assert.rejects(
    () => store.create("alpha", { username: "another-alpha" }, async () => owner),
    (error) => error.code === "mailbox_already_exists"
  );
  assert.equal(owner.calls.filter((call) => call.method === "createAgent").length, 1);

  const reopened = await openMailboxStore({ stateFile, agentIds: AGENTS });
  assert.equal(reopened.view("alpha").address, "alpha-agent@example.test");
  assert.equal(reopened.get("alpha").api_key, "mail-key-agt_1");
});

test("creating a mailbox generates a local part and falls back from reveal to rotate", async (t) => {
  const { store } = await tempStore(t);
  const owner = new FakeOwner();
  owner.revealFailure = new AgentMailError("no key", { code: "api_key_not_found", status: 404 });
  const mailbox = await store.create("beta", {}, async () => owner);
  assert.match(mailbox.address.split("@")[0], /^beta-[0-9a-f]{6}$/);
  assert.equal(owner.calls.some((call) => call.method === "revealKey"), true);
  assert.equal(owner.calls.some((call) => call.method === "rotateKey"), true);
  assert.equal(store.get("beta").api_key.startsWith("rotated-key-"), true);
});

test("an existing AgentMail address is never claimed by an Agent", async (t) => {
  const { store } = await tempStore(t);
  const owner = new FakeOwner();
  await owner.createAgent({
    username: "taken-agent",
    display_name: "",
    public_visible: false,
    owner_copy: false,
  });
  await assert.rejects(
    () => store.create("alpha", { username: "taken-agent" }, async () => owner),
    (error) => error.code === "mailbox_address_taken"
  );
  assert.equal(store.get("alpha"), null);
});

test("the local part of another Agent's active mailbox is rejected before calling Owner", async (t) => {
  const { store } = await tempStore(t);
  const owner = new FakeOwner();
  await store.create("alpha", { username: "alpha-agent" }, async () => owner);
  owner.calls.length = 0;
  await assert.rejects(
    () => store.create("beta", { username: "alpha-agent" }, async () => owner),
    (error) => error.code === "mailbox_address_taken"
  );
  assert.equal(owner.calls.length, 0);
});

test("update and delete act only on the mailbox owned by the authenticated Agent", async (t) => {
  const { store } = await tempStore(t);
  const owner = new FakeOwner();
  await store.create("alpha", { username: "alpha-agent" }, async () => owner);
  await store.create("beta", { username: "beta-agent" }, async () => owner);
  owner.calls.length = 0;

  const updated = await store.update(
    "alpha",
    { display_name: "Alpha Renamed", public_visible: true, owner_copy: false },
    async () => owner
  );
  assert.equal(updated.display_name, "Alpha Renamed");
  assert.equal(updated.owner_copy, false);
  assert.deepEqual(owner.calls.filter((call) => call.method === "patchAgent"), [
    {
      method: "patchAgent",
      id: owner.agents.values().next().value.id,
      patch: { display_name: "Alpha Renamed", public_visible: true, owner_copy: false },
    },
  ]);
  assert.equal(store.view("beta").display_name, "");

  const retired = await store.retire("alpha", async () => owner);
  assert.equal(retired.status, "retired");
  assert.equal(retired.address, "alpha-agent@example.test");
  assert.equal(store.get("alpha"), null);
  assert.equal(store.view("beta").address, "beta-agent@example.test");
  assert.equal(owner.calls.at(-1).id, owner.agents.values().next().value.id);
  const rawState = JSON.parse(await readFile(store.stateFile, "utf8"));
  assert.equal(rawState.retired.length, 1);
  assert.equal(rawState.retired[0].agent_id, "alpha");
  await assert.rejects(
    () => store.update("alpha", { display_name: "Again" }, async () => owner),
    (error) => error.code === "mailbox_not_bound"
  );
});

test("concurrent create requests for one Agent serialize and create only one mailbox", async (t) => {
  const { store } = await tempStore(t);
  const owner = new FakeOwner();
  const results = await Promise.allSettled([
    store.create("alpha", { username: "parallel-alpha" }, async () => owner),
    store.create("alpha", { username: "parallel-alpha" }, async () => owner),
  ]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(results.filter((result) => result.status === "rejected").length, 1);
  assert.equal(owner.calls.filter((call) => call.method === "createAgent").length, 1);
});

test("caller idempotency keys are scoped to one Agent before reaching AgentMail", async (t) => {
  const { store } = await tempStore(t);
  const owner = new FakeOwner();
  await store.create("alpha", { username: "alpha-agent", idempotencyKey: "same-caller-key" }, async () => owner);
  await store.create("beta", { username: "beta-agent", idempotencyKey: "same-caller-key" }, async () => owner);
  const keys = owner.calls
    .filter((call) => call.method === "createAgent")
    .map((call) => call.idempotencyKey);
  assert.equal(keys.length, 2);
  assert.equal(keys[0].startsWith("agentmail-mcp-"), true);
  assert.notEqual(keys[0], keys[1]);
});

test("corrupt, public, symlinked, or unknown-Agent state files are refused", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "agentmail-store-bad-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "state.json");
  await writeFile(file, "{oops", { mode: 0o600 });
  await assert.rejects(() => openMailboxStore({ stateFile: file, agentIds: AGENTS }), /not valid JSON/);

  await writeFile(file, `${JSON.stringify({ version: 1, agents: {}, retired: [] })}\n`, { mode: 0o600 });
  await chmod(file, 0o644);
  await assert.rejects(
    () => openMailboxStore({ stateFile: file, agentIds: AGENTS }),
    /must not be readable or writable by group or others/
  );

  await chmod(file, 0o600);
  const link = path.join(dir, "link.json");
  await symlink(file, link);
  await assert.rejects(() => openMailboxStore({ stateFile: link, agentIds: AGENTS }), /not a symlink/);

  await writeFile(
    file,
    `${JSON.stringify({
      version: 1,
      agents: { ghost: { mailbox: null } },
      retired: [],
    })}\n`
  );
  await assert.rejects(
    () => openMailboxStore({ stateFile: file, agentIds: AGENTS }),
    /references unknown agent: ghost/
  );
});

test("public mailbox views never include the stored AgentMail API key", async (t) => {
  const { store } = await tempStore(t);
  const owner = new FakeOwner();
  await store.create("alpha", { username: "alpha-agent" }, async () => owner);
  const view = publicMailbox(store.get("alpha"));
  assert.equal(view.address, "alpha-agent@example.test");
  assert.equal("api_key" in view, false);
  assert.equal("api_key" in store.view("alpha"), false);
  assert.equal(JSON.stringify(store.activeMailboxes()).includes("mail-key"), true);
});
