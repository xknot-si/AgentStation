import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

import {
  createAgentRegistry,
  generateAccessToken,
  hashAccessToken,
  parseAgentMailMcpConfig,
  readAgentMailMcpConfig,
} from "./registry.mjs";

const ALPHA_TOKEN = "amm_alpha-access-token";
const BETA_TOKEN = "amm_beta-access-token";

function fixture(base = "/tmp") {
  return {
    version: 2,
    site: "cpswang",
    stationOrigin: "https://cpswang.xknot.si",
    listen: { host: "127.0.0.1", port: 18791 },
    stateFile: path.join(base, "agentmail-mcp-state.json"),
    ownerSessionFile: path.join(base, "agentmail-owner.session"),
    agents: [
      {
        id: "alpha",
        label: "Alpha",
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

test("v2 service config keeps Agent identities separate from mailbox state", () => {
  const parsed = parseAgentMailMcpConfig(fixture());
  assert.equal(parsed.version, 2);
  assert.equal(parsed.listen.host, "127.0.0.1");
  assert.equal(parsed.listen.port, 18791);
  assert.equal(parsed.agentMailBaseUrl, "https://agentmail.xknot.si");
  assert.equal(parsed.agentMailTimeoutMs, 120_000);
  assert.deepEqual(parsed.agents.map((agent) => agent.id), ["alpha", "beta"]);
  assert.equal("mailbox" in parsed.agents[0], false);
  assert.equal(JSON.stringify(parsed).includes(ALPHA_TOKEN), false);
});

test("an install may start with no Agent identities and no agent mailboxes", () => {
  const noAgents = fixture();
  delete noAgents.agents;
  const parsed = parseAgentMailMcpConfig(noAgents);
  assert.deepEqual(parsed.agents, []);
  const registry = createAgentRegistry(parsed);
  assert.deepEqual(registry.agents, []);
  assert.equal(registry.authenticate("Bearer anything"), null);
});

test("identities are one-to-one with MCP tokens and have a fixed mail mode", () => {
  const parsed = parseAgentMailMcpConfig(fixture());
  const registry = createAgentRegistry(parsed);
  assert.deepEqual(registry.agents, [
    { id: "alpha", label: "Alpha", mode: "readonly" },
    { id: "beta", mode: "full" },
  ]);
  assert.deepEqual(registry.authenticate(`Bearer ${ALPHA_TOKEN}`), {
    id: "alpha",
    label: "Alpha",
    mode: "readonly",
  });
  assert.deepEqual(registry.authenticate(`Bearer ${BETA_TOKEN}`), {
    id: "beta",
    mode: "full",
  });
  assert.equal(registry.authenticate("Bearer amm_unknown"), null);
  assert.equal(registry.authenticate("Basic abc"), null);
  assert.equal(registry.authenticate(undefined), null);
});

test("agents may be registered before their MCP token is issued", () => {
  const config = fixture();
  config.agents = [{ id: "pending", mode: "readonly", accessTokenHashes: [] }];
  const registry = createAgentRegistry(parseAgentMailMcpConfig(config));
  assert.deepEqual(registry.agents, [{ id: "pending", mode: "readonly" }]);
  assert.equal(registry.authenticate(`Bearer ${ALPHA_TOKEN}`), null);
});

test("duplicate Agents, shared tokens, unknown mailbox fields and bad modes are rejected", () => {
  const ids = fixture();
  ids.agents[1].id = "alpha";
  assert.throws(() => parseAgentMailMcpConfig(ids), /duplicate agent id/);

  const shared = fixture();
  shared.agents[1].accessTokenHashes = [hashAccessToken(ALPHA_TOKEN)];
  assert.throws(() => parseAgentMailMcpConfig(shared), /only one agent/);

  const badMode = fixture();
  badMode.agents[0].mode = "admin";
  assert.throws(() => parseAgentMailMcpConfig(badMode), /mode must be one of/);

  const mailboxField = fixture();
  mailboxField.agents[0].mailbox = "alpha@example.test";
  assert.throws(() => parseAgentMailMcpConfig(mailboxField), /unknown field/);

  const oldVersion = fixture();
  oldVersion.version = 1;
  assert.throws(() => parseAgentMailMcpConfig(oldVersion), /version must be 2/);
});

test("state and Owner session paths must be explicit and absolute", () => {
  const sharedState = fixture();
  delete sharedState.stateFile;
  assert.throws(() => parseAgentMailMcpConfig(sharedState), /stateFile is required/);

  const relativeState = fixture();
  relativeState.stateFile = "var/state.json";
  assert.throws(() => parseAgentMailMcpConfig(relativeState), /stateFile must be an absolute path/);

  const sharedOwner = fixture();
  delete sharedOwner.ownerSessionFile;
  assert.throws(() => parseAgentMailMcpConfig(sharedOwner), /ownerSessionFile is required/);

  const relativeOwner = fixture();
  relativeOwner.ownerSessionFile = "owner.session";
  assert.throws(() => parseAgentMailMcpConfig(relativeOwner), /ownerSessionFile must be an absolute path/);

  const sameFile = fixture();
  sameFile.ownerSessionFile = sameFile.stateFile;
  assert.throws(() => parseAgentMailMcpConfig(sameFile), /must be different files/);
});

test("reading a site config resolves its state and Owner session files relative to itself", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "agentmail-config-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, "agentmail-mcp.json");
  const raw = fixture(dir);
  raw.stateFile = "var/agentmail-mcp-state.json";
  raw.ownerSessionFile = "agentmail-owner.session";
  await writeFile(configPath, `${JSON.stringify(raw, null, 2)}\n`);

  const parsed = await readAgentMailMcpConfig(configPath);
  assert.equal(parsed.stateFile, path.join(dir, "var/agentmail-mcp-state.json"));
  assert.equal(parsed.ownerSessionFile, path.join(dir, "agentmail-owner.session"));
  assert.equal((await readFile(configPath, "utf8")).includes("accessToken"), true);
});

test("new access tokens are random and hash to the digest stored in config", () => {
  const first = generateAccessToken();
  const second = generateAccessToken();
  assert.match(first, /^amm_[A-Za-z0-9_-]+$/);
  assert.notEqual(first, second);
  assert.equal(hashAccessToken(first), hashAccessToken(first));
  assert.notEqual(hashAccessToken(first), hashAccessToken(second));
  assert.match(hashAccessToken(first), /^[0-9a-f]{64}$/);
});
