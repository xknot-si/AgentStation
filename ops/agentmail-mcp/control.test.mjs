import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { hashAccessToken, readAgentMailMcpConfig } from "./registry.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONTROL = path.join(HERE, "control.mjs");

function initialConfig(base) {
  return {
    version: 2,
    site: "cpswang",
    stationOrigin: "https://cpswang.xknot.si",
    listen: { host: "127.0.0.1", port: 18791 },
    stateFile: path.join(base, "state.json"),
    ownerSessionFile: path.join(base, "owner.session"),
    agents: [
      {
        id: "main",
        mode: "readonly",
        accessTokenHashes: [],
      },
    ],
  };
}

function run(args) {
  return spawnSync(process.execPath, [CONTROL, ...args], { encoding: "utf8" });
}

test("issue-token stores a digest and writes the raw token only to the harness env file", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "agentmail-mcp-control-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, "agentmail-mcp.json");
  const envPath = path.join(dir, "openclaw.env");
  await writeFile(configPath, `${JSON.stringify(initialConfig(dir), null, 2)}\n`);
  await writeFile(envPath, "OTHER_SETTING=keep\n", { mode: 0o600 });

  const first = run([
    "issue-token",
    "--config",
    configPath,
    "--agent",
    "main",
    "--replace",
    "--write-env",
    envPath,
    "--env-name",
    "KNOT_AGENTMAIL_MCP_TOKEN_MAIN",
  ]);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(/amm_/.test(first.stdout), false);
  assert.equal(/amm_/.test(first.stderr), false);

  const envText = await readFile(envPath, "utf8");
  assert.match(envText, /^OTHER_SETTING=keep$/m);
  const token = envText.match(/^KNOT_AGENTMAIL_MCP_TOKEN_MAIN=(amm_[A-Za-z0-9_-]+)$/m)?.[1];
  assert.ok(token);
  assert.equal((await stat(envPath)).mode & 0o777, 0o600);
  assert.equal((await stat(configPath)).mode & 0o777, 0o600);

  const configText = await readFile(configPath, "utf8");
  assert.equal(configText.includes(token), false);
  const config = await readAgentMailMcpConfig(configPath);
  assert.deepEqual(config.agents[0].accessTokenHashes, [hashAccessToken(token)]);
});

test("issue-token can add a rotation token and --replace revokes all previous digests", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "agentmail-mcp-control-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, "agentmail-mcp.json");
  const envPath = path.join(dir, "openclaw.env");
  await writeFile(configPath, `${JSON.stringify(initialConfig(dir), null, 2)}\n`);

  const first = run([
    "issue-token",
    "--config",
    configPath,
    "--agent",
    "main",
    "--replace",
    "--write-env",
    envPath,
    "--env-name",
    "TOKEN_A",
  ]);
  assert.equal(first.status, 0, first.stderr);
  const second = run([
    "issue-token",
    "--config",
    configPath,
    "--agent",
    "main",
    "--write-env",
    envPath,
    "--env-name",
    "TOKEN_B",
  ]);
  assert.equal(second.status, 0, second.stderr);
  let config = await readAgentMailMcpConfig(configPath);
  assert.equal(config.agents[0].accessTokenHashes.length, 2);

  const third = run([
    "issue-token",
    "--config",
    configPath,
    "--agent",
    "main",
    "--replace",
    "--write-env",
    envPath,
    "--env-name",
    "TOKEN_A",
  ]);
  assert.equal(third.status, 0, third.stderr);
  config = await readAgentMailMcpConfig(configPath);
  assert.equal(config.agents[0].accessTokenHashes.length, 1);
  const envText = await readFile(envPath, "utf8");
  assert.match(envText, /^TOKEN_A=amm_[A-Za-z0-9_-]+$/m);
  assert.match(envText, /^TOKEN_B=amm_[A-Za-z0-9_-]+$/m);
  assert.equal(envText.match(/^TOKEN_A=/gm).length, 1);
  assert.equal(configTextHasHashOfEnv(envText, "TOKEN_A", config), true);
  assert.equal(configTextHasHashOfEnv(envText, "TOKEN_B", config), false);
});

function configTextHasHashOfEnv(envText, name, config) {
  const token = envText.match(new RegExp(`^${name}=(amm_[A-Za-z0-9_-]+)$`, "m"))?.[1];
  return Boolean(token) && config.agents[0].accessTokenHashes.includes(hashAccessToken(token));
}

test("issue-token prints a token once when no harness env file is requested", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "agentmail-mcp-control-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, "agentmail-mcp.json");
  await writeFile(configPath, `${JSON.stringify(initialConfig(dir), null, 2)}\n`);

  const result = run(["issue-token", "--config", configPath, "--agent", "main"]);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.ok, true);
  assert.equal(output.tokenDelivered, false);
  assert.match(output.token, /^amm_/);
  const config = await readAgentMailMcpConfig(configPath);
  assert.deepEqual(config.agents[0].accessTokenHashes, [hashAccessToken(output.token)]);
});

test("issue-token validates options before touching a config", async () => {
  const result = run(["issue-token", "--config", "/tmp/does-not-matter", "--agent", "main", "--write-env", "/tmp/x"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--write-env and --env-name must be used together/);
});
