import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  parseAgentMailBindings,
  patchAgentMailBindings,
  syncAgentMailBindings,
} from "./agentmail-mcp.mjs";

const BINDINGS = {
  url: "http://127.0.0.1:18791/mcp",
  agents: {
    main: { server: "agentmail_main", tokenEnv: "KNOT_AGENTMAIL_MCP_TOKEN_MAIN" },
    "knot-editor": { server: "agentmail_editor", tokenEnv: "KNOT_AGENTMAIL_MCP_TOKEN_EDITOR" },
  },
};

function fixture() {
  return {
    agents: {
      entries: {
        main: {},
        "knot-editor": {
          workspace: "/tmp/editor",
          tools: { allow: ["read"], deny: ["exec", "agentmail_old__*"] },
        },
        "knot-translate": {
          tools: { allow: ["read"] },
        },
      },
    },
    mcp: {
      servers: {
        other: { url: "https://other.example.test/mcp", transport: "streamable-http" },
        agentmail_old: { url: "http://127.0.0.1:18790/mcp", transport: "streamable-http" },
      },
    },
  };
}

test("bindings create one HTTP server per Agent identity with env-referenced bearer tokens", () => {
  const result = patchAgentMailBindings(fixture(), BINDINGS);
  assert.deepEqual(result.mcp.servers.agentmail_main, {
    url: "http://127.0.0.1:18791/mcp",
    transport: "streamable-http",
    enabled: true,
    connectionTimeoutMs: 10_000,
    requestTimeoutMs: 120_000,
    headers: { Authorization: "Bearer ${KNOT_AGENTMAIL_MCP_TOKEN_MAIN}" },
  });
  assert.deepEqual(result.mcp.servers.agentmail_editor.headers, {
    Authorization: "Bearer ${KNOT_AGENTMAIL_MCP_TOKEN_EDITOR}",
  });
  assert.equal("agentmail_old" in result.mcp.servers, false);
  assert.ok(result.mcp.servers.other);
  assert.equal(JSON.stringify(result).includes("amm_"), false);
});

test("each agent can see only its own AgentMail namespace; unbound agents see none", () => {
  const result = patchAgentMailBindings(fixture(), BINDINGS);
  const mainDeny = result.agents.entries.main.tools.deny;
  assert.deepEqual(mainDeny, ["agentmail_editor__*"]);
  assert.equal(mainDeny.includes("agentmail_main__*"), false);

  const editorDeny = result.agents.entries["knot-editor"].tools.deny;
  assert.equal(editorDeny.includes("exec"), true);
  assert.equal(editorDeny.includes("agentmail_old__*"), false);
  assert.equal(editorDeny.includes("agentmail_main__*"), true);
  assert.equal(editorDeny.includes("agentmail_editor__*"), false);
  assert.deepEqual(result.agents.entries["knot-editor"].tools.allow, ["read"]);

  assert.deepEqual(result.agents.entries["knot-translate"].tools, {
    allow: ["read"],
    deny: ["agentmail_main__*", "agentmail_editor__*"],
  });
});

test("bindings require an existing OpenClaw agent and reject ambiguous configuration", () => {
  const missing = fixture();
  delete missing.agents.entries["knot-editor"];
  assert.throws(() => patchAgentMailBindings(missing, BINDINGS), /agent knot-editor is not configured/);

  assert.throws(
    () => parseAgentMailBindings({
      url: "http://127.0.0.1:18791/mcp",
      agents: { main: { tokenEnv: "lowercase" } },
    }),
    /uppercase environment variable/
  );
  assert.throws(
    () => parseAgentMailBindings({
      url: "http://127.0.0.1:18791/mcp",
      agents: {
        a: { server: "agentmail_same", tokenEnv: "TOKEN_A" },
        b: { server: "agentmail_same", tokenEnv: "TOKEN_B" },
      },
    }),
    /duplicate server/
  );
  assert.throws(
    () => parseAgentMailBindings({
      url: "http://user:pass@127.0.0.1:18791/mcp",
      agents: { main: { tokenEnv: "TOKEN_MAIN" } },
    }),
    /must not contain credentials/
  );
  assert.throws(() => parseAgentMailBindings({ agents: { main: { tokenEnv: "TOKEN_MAIN" } } }), /url is required/);
  assert.throws(
    () => parseAgentMailBindings({ url: "http://127.0.0.1:1/mcp", agents: {}, extra: true }),
    /unknown field/
  );
});

test("rerunning bindings removes stale managed servers and obsolete deny entries", () => {
  const first = patchAgentMailBindings(fixture(), BINDINGS);
  const second = patchAgentMailBindings(first, {
    url: "http://127.0.0.1:18791/mcp",
    agents: {
      main: { server: "agentmail_main", tokenEnv: "KNOT_AGENTMAIL_MCP_TOKEN_MAIN" },
    },
  });
  assert.equal("agentmail_editor" in second.mcp.servers, false);
  assert.deepEqual(second.agents.entries.main.tools, undefined);
  assert.equal(second.agents.entries["knot-editor"].tools.deny.includes("agentmail_main__*"), true);
  assert.equal(second.agents.entries["knot-editor"].tools.deny.includes("agentmail_editor__*"), false);
  assert.equal(second.agents.entries["knot-editor"].tools.deny.includes("exec"), true);
  assert.deepEqual(second.agents.entries["knot-translate"].tools.deny, ["agentmail_main__*"]);

  const cleared = patchAgentMailBindings(second, { agents: {} });
  assert.deepEqual(Object.keys(cleared.mcp.servers), ["other"]);
  assert.equal(cleared.agents.entries.main.tools, undefined);
  assert.equal(cleared.agents.entries["knot-translate"].tools.deny, undefined);
  assert.equal(cleared.agents.entries["knot-editor"].tools.deny.includes("exec"), true);
});

test("sync writes the OpenClaw config with restrictive permissions and no secret", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "openclaw-agentmail-bindings-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateDir = path.join(dir, "state");
  const configPath = path.join(stateDir, "openclaw.json");
  const bindingsPath = path.join(dir, "bindings.json");
  await mkdir(stateDir, { recursive: true });
  await writeFile(configPath, `${JSON.stringify(fixture(), null, 2)}\n`, { mode: 0o600 });
  await writeFile(bindingsPath, `${JSON.stringify(BINDINGS, null, 2)}\n`);

  const result = await syncAgentMailBindings({ bindingsPath, stateDir });
  assert.equal(result.changed, true);
  assert.deepEqual(result.agents.map((agent) => agent.agentId), ["main", "knot-editor"]);
  const text = await readFile(configPath, "utf8");
  assert.match(text, /Bearer \$\{KNOT_AGENTMAIL_MCP_TOKEN_MAIN\}/);
  assert.equal((await stat(configPath)).mode & 0o777, 0o600);
  assert.equal(text.includes("amm_"), false);

  const second = await syncAgentMailBindings({ bindingsPath, stateDir });
  assert.equal(second.changed, false);
});
