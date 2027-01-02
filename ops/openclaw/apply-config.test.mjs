import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { agentMailMcpEntry, patchAgentMailMcp } from "./apply-config.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APPLY = path.join(HERE, "apply-config.mjs");
const ROOT = "/Users/bot00/knot/cpswang";
const OPTIONS = {
  site: "cpswang",
  deployRoot: ROOT,
  publicOrigin: "https://cpswang.xknot.si",
};

test("AgentMail MCP entry is a non-secret wrapper mount", () => {
  const entry = agentMailMcpEntry({ mode: "readonly", ...OPTIONS });
  assert.equal(entry.command, `${ROOT}/current/ops/scripts/run-agentmail-mcp.sh`);
  assert.equal(entry.enabled, true);
  assert.deepEqual(
    Object.keys(entry.env).sort(),
    [
      "AGENTMAIL_MCP_MODE",
      "AGENTMAIL_MCP_RELEASE",
      "AGENTMAIL_STATION_NAME",
      "AGENTMAIL_STATION_ORIGIN",
      "KNOT_DEPLOY_ROOT",
      "KNOT_SITE",
    ]
  );
  assert.equal(entry.env.KNOT_SITE, "cpswang");
  assert.equal(entry.env.AGENTMAIL_MCP_MODE, "readonly");
  assert.equal(entry.env.AGENTMAIL_STATION_ORIGIN, "https://cpswang.xknot.si");
  assert.equal(entry.env.AGENTMAIL_MCP_RELEASE.length > 0, true);
  const text = JSON.stringify(entry);
  assert.equal(/TOKEN|PASSWORD|SECRET|API_KEY/i.test(text), false);
});

test("AgentMail MCP patch adds, replaces and removes only its own server", () => {
  const base = {
    agents: { entries: {} },
    mcp: { servers: { other: { command: "other-mcp" } } },
  };
  const added = patchAgentMailMcp(base, { mode: "readonly", ...OPTIONS });
  assert.deepEqual(added.mcp.servers.other, { command: "other-mcp" });
  assert.equal(added.mcp.servers.agentmail.env.AGENTMAIL_MCP_MODE, "readonly");
  assert.equal(base.mcp.servers.agentmail, undefined, "input config must not be mutated");

  const full = patchAgentMailMcp(added, { mode: "full", ...OPTIONS });
  assert.equal(full.mcp.servers.agentmail.env.AGENTMAIL_MCP_MODE, "full");

  const removed = patchAgentMailMcp(full, { mode: "off" });
  assert.deepEqual(removed.mcp.servers, { other: { command: "other-mcp" } });

  const untouched = patchAgentMailMcp(full, {});
  assert.deepEqual(untouched, full);
  assert.throws(() => patchAgentMailMcp(full, { mode: "always", ...OPTIONS }), /unsupported/);
  assert.throws(() => patchAgentMailMcp(full, { mode: "readonly" }), /KNOT_SITE/);
});

test("removing the last MCP server drops the empty mcp containers", () => {
  const base = { agents: { entries: {} } };
  const added = patchAgentMailMcp(base, { mode: "readonly", ...OPTIONS });
  const removed = patchAgentMailMcp(added, { mode: "off" });
  assert.deepEqual(removed, base);
});

test("apply-config sync mounts, updates and removes the gateway-level AgentMail MCP", async (t) => {
  const state = await mkdtemp(path.join(tmpdir(), "knot-openclaw-mcp-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const configPath = path.join(state, "openclaw.json");
  await writeFile(configPath, `${JSON.stringify({ agents: { entries: {} } }, null, 2)}\n`);

  const run = (mode) => {
    const result = spawnSync(process.execPath, [APPLY, "sync"], {
      env: {
        ...process.env,
        OPENCLAW_STATE_DIR: state,
        KNOT_AGENTMAIL_MCP: mode,
        KNOT_SITE: "cpswang",
        KNOT_DEPLOY_ROOT: ROOT,
        KNOT_PUBLIC_ORIGIN: "https://cpswang.xknot.si",
      },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /"configChanged":true/);
    return JSON.parse(result.stdout);
  };

  run("readonly");
  let config = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(config.mcp.servers.agentmail.command, `${ROOT}/current/ops/scripts/run-agentmail-mcp.sh`);
  assert.equal(config.mcp.servers.agentmail.env.AGENTMAIL_MCP_MODE, "readonly");
  assert.equal(config.mcp.servers.agentmail.env.AGENTMAIL_STATION_NAME, "cpswang");
  assert.equal(JSON.stringify(config).includes("AGENTMAIL_API_KEY"), false);

  run("full");
  config = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(config.mcp.servers.agentmail.env.AGENTMAIL_MCP_MODE, "full");

  run("off");
  config = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(config.mcp, undefined);
});
