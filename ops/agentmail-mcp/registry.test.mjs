import assert from "node:assert/strict";
import test from "node:test";

import {
  createAgentRegistry,
  generateAccessToken,
  hashAccessToken,
  parseAgentMailMcpConfig,
} from "./registry.mjs";

const MAIN_TOKEN = "amm_main-access-token";
const EDITOR_TOKEN = "amm_editor-access-token";

function fixture() {
  return {
    version: 1,
    site: "cpswang",
    stationOrigin: "https://cpswang.xknot.si",
    listen: { host: "127.0.0.1", port: 18791 },
    agents: [
      {
        id: "main",
        mailbox: "main@example.test",
        mode: "readonly",
        agentMailTokenEnv: "MAIN_AGENTMAIL_TOKEN",
        accessTokenHashes: [hashAccessToken(MAIN_TOKEN)],
      },
      {
        id: "editor",
        mailbox: "editor@example.test",
        mode: "full",
        agentMailTokenEnv: "EDITOR_AGENTMAIL_TOKEN",
        accessTokenHashes: [hashAccessToken(EDITOR_TOKEN)],
      },
    ],
  };
}

test("service config applies defaults and keeps credentials as env references", () => {
  const parsed = parseAgentMailMcpConfig(fixture());
  assert.equal(parsed.listen.host, "127.0.0.1");
  assert.equal(parsed.listen.port, 18791);
  assert.equal(parsed.agentMailBaseUrl, "https://agentmail.xknot.si");
  assert.equal(parsed.agentMailTimeoutMs, 120_000);
  assert.equal(parsed.agents[0].mode, "readonly");
  assert.equal(parsed.agents[0].agentMailTokenEnv, "MAIN_AGENTMAIL_TOKEN");
  assert.equal(JSON.stringify(parsed).includes(MAIN_TOKEN), false);
  assert.equal("credential" in parsed.agents[0], false);
});

test("one mailbox can belong to only one agent and one access token to one agent", () => {
  const sameMailbox = fixture();
  sameMailbox.agents[1].mailbox = "MAIN@example.test";
  assert.throws(() => parseAgentMailMcpConfig(sameMailbox), /duplicate mailbox/);

  const sharedToken = fixture();
  sharedToken.agents[1].accessTokenHashes = [hashAccessToken(MAIN_TOKEN)];
  assert.throws(() => parseAgentMailMcpConfig(sharedToken), /only one agent/);
});

test("invalid modes, env references, origins, and unknown fields are rejected", () => {
  const mode = fixture();
  mode.agents[0].mode = "admin";
  assert.throws(() => parseAgentMailMcpConfig(mode), /mode must be one of/);

  const env = fixture();
  env.agents[0].agentMailTokenEnv = "not-an-env-name";
  assert.throws(() => parseAgentMailMcpConfig(env), /uppercase environment variable/);

  const origin = fixture();
  origin.allowedOrigins = ["https://example.test/path"];
  assert.throws(() => parseAgentMailMcpConfig(origin), /only an origin/);

  const unknown = fixture();
  unknown.agents[0].mailboxSelector = "anything";
  assert.throws(() => parseAgentMailMcpConfig(unknown), /unknown field/);

  const stationOnly = fixture();
  delete stationOnly.site;
  assert.throws(() => parseAgentMailMcpConfig(stationOnly), /stationOrigin requires site/);
});

test("registry authenticates each bearer token to its own mailbox credential", () => {
  const config = parseAgentMailMcpConfig(fixture());
  const registry = createAgentRegistry(config, {
    MAIN_AGENTMAIL_TOKEN: "agentmail-key-main",
    EDITOR_AGENTMAIL_TOKEN: "agentmail-key-editor",
  });

  const main = registry.authenticate(`Bearer ${MAIN_TOKEN}`);
  assert.equal(main.id, "main");
  assert.equal(main.mailbox, "main@example.test");
  assert.equal(main.mode, "readonly");
  assert.equal(main.agentMailToken, "agentmail-key-main");

  const editor = registry.authenticate(`Bearer ${EDITOR_TOKEN}`);
  assert.equal(editor.id, "editor");
  assert.equal(editor.mailbox, "editor@example.test");
  assert.equal(editor.mode, "full");
  assert.equal(editor.agentMailToken, "agentmail-key-editor");

  assert.equal(registry.authenticate("Bearer amm_unknown"), null);
  assert.equal(registry.authenticate(`Basic ${MAIN_TOKEN}`), null);
  assert.equal(registry.authenticate(undefined), null);
  assert.equal(JSON.stringify(registry.agents).includes("agentmail-key"), false);
  assert.equal(JSON.stringify(registry.agents).includes(MAIN_TOKEN), false);
});

test("registry refuses missing AgentMail credentials and agents without access tokens", () => {
  const config = parseAgentMailMcpConfig(fixture());
  assert.throws(
    () => createAgentRegistry(config, { MAIN_AGENTMAIL_TOKEN: "only-main" }),
    /Missing AgentMail credential environment variable EDITOR_AGENTMAIL_TOKEN/
  );

  const noTokens = fixture();
  noTokens.agents[0].accessTokenHashes = [];
  const parsed = parseAgentMailMcpConfig(noTokens);
  assert.throws(
    () => createAgentRegistry(parsed, {
      MAIN_AGENTMAIL_TOKEN: "main",
      EDITOR_AGENTMAIL_TOKEN: "editor",
    }),
    /no MCP access tokens/
  );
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
