import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { hashAccessToken, readAgentMailMcpConfig } from "./registry.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONTROL = path.join(HERE, "control.mjs");

function initialConfig(base, baseUrl = "https://agentmail.xknot.si") {
  return {
    version: 2,
    site: "cpswang",
    stationOrigin: "https://cpswang.xknot.si",
    listen: { host: "127.0.0.1", port: 18791 },
    agentMailBaseUrl: baseUrl,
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

function run(args, input) {
  return spawnSync(process.execPath, [CONTROL, ...args], { encoding: "utf8", ...(input === undefined ? {} : { input }) });
}

function runAsync(args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CONTROL, ...args], { stdio: ["pipe", "pipe", "pipe"] });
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
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(input ?? "");
  });
}

async function ownerEndpoint(expectedToken) {
  const server = http.createServer((req, res) => {
    const ok = req.method === "GET" && req.url === "/v1/owner/me" && req.headers.authorization === `Bearer ${expectedToken}`;
    res.writeHead(ok ? 200 : 401, { "Content-Type": "application/json" });
    res.end(JSON.stringify(ok ? { id: "own_control", email: "owner@example.test" } : { error: { code: "unauthorized", message: "invalid or expired owner session" } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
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

test("set-owner-session verifies stdin and writes a private Owner session file", async (t) => {
  const token = "owner-session-control-fixture";
  const api = await ownerEndpoint(token);
  t.after(() => api.close());
  const dir = await mkdtemp(path.join(tmpdir(), "agentmail-mcp-owner-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, "agentmail-mcp.json");
  const ownerSessionFile = path.join(dir, "owner.session");
  await writeFile(configPath, `${JSON.stringify(initialConfig(dir, api.baseUrl), null, 2)}\n`);

  const result = await runAsync(["set-owner-session", "--config", configPath], `${token}\n`);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.includes(token), false);
  assert.equal(result.stderr.includes(token), false);
  const output = JSON.parse(result.stdout);
  assert.equal(output.ok, true);
  assert.equal(output.ownerSessionFile, ownerSessionFile);
  assert.equal(output.ownerId, "own_control");
  assert.equal(await readFile(ownerSessionFile, "utf8"), `${token}\n`);
  assert.equal((await stat(ownerSessionFile)).mode & 0o777, 0o600);
});

test("set-owner-session does not replace the file when the Owner credential is rejected", async (t) => {
  const api = await ownerEndpoint("expected-owner-token");
  t.after(() => api.close());
  const dir = await mkdtemp(path.join(tmpdir(), "agentmail-mcp-owner-bad-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, "agentmail-mcp.json");
  const ownerSessionFile = path.join(dir, "owner.session");
  await writeFile(configPath, `${JSON.stringify(initialConfig(dir, api.baseUrl), null, 2)}\n`);
  await writeFile(ownerSessionFile, "older-owner-session\n", { mode: 0o600 });

  const rejected = "wrong-owner-session";
  const result = await runAsync(["set-owner-session", "--config", configPath], `${rejected}\n`);
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr.includes(rejected), false);
  assert.match(result.stderr, /invalid or expired/);
  assert.equal(await readFile(ownerSessionFile, "utf8"), "older-owner-session\n");

  const malformed = await runAsync(["set-owner-session", "--config", configPath], "not one token\n");
  assert.notEqual(malformed.status, 0);
  assert.match(malformed.stderr, /one Owner session token/);
  assert.equal(await readFile(ownerSessionFile, "utf8"), "older-owner-session\n");
});
