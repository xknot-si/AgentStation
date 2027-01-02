import assert from "node:assert/strict";
import test from "node:test";

import {
  MAIL_WAKE_MESSAGE,
  createMailboxNotifier,
  renderWakeArgs,
  runWakeCommand,
} from "./notifier.mjs";
import { parseAgentMailMcpConfig } from "./registry.mjs";

function testConfig(overrides = {}) {
  return parseAgentMailMcpConfig({
    version: 2,
    site: "cpswang",
    listen: { host: "127.0.0.1", port: 0 },
    stateFile: "/tmp/agentmail-notifier-state.json",
    ownerSessionFile: "/tmp/agentmail-notifier-owner.session",
    notifications: {
      intervalSeconds: 15,
      commands: {
        openclaw: {
          command: "/fake/openclaw",
          args: [
            "agent",
            "--agent",
            "{agentId}",
            "--session-key",
            "{sessionKey}",
            "--message-file",
            "-",
          ],
          env: { OPENCLAW_GATEWAY_PORT: "18789" },
          timeoutSeconds: 30,
        },
      },
    },
    agents: [
      {
        id: "film",
        mode: "full",
        accessTokenHashes: [],
        notify: { command: "openclaw", sessionKey: "agentmail-inbox" },
      },
      {
        id: "quiet",
        mode: "readonly",
        accessTokenHashes: [],
      },
    ],
    ...overrides,
  });
}

function fakeMailboxes() {
  return {
    values: [
      {
        agentId: "film",
        mailboxId: "agt_film",
        address: "film@example.test",
        apiKey: "film-agent-key",
      },
      {
        agentId: "quiet",
        mailboxId: "agt_quiet",
        address: "quiet@example.test",
        apiKey: "quiet-agent-key",
      },
    ],
    activeMailboxes() {
      return this.values;
    },
  };
}

function fakeRuntime({ ids = ["msg_one"], wakeResult = { ok: true }, failWakes = 0 } = {}) {
  const pending = new Set(ids);
  const calls = { status: [], wakes: [], errors: [], logs: [] };
  let failuresLeft = failWakes;
  return {
    pending,
    calls,
    store: fakeMailboxes(),
    createClient: ({ agentId }) => ({
      async getInboxStatus({ limit }) {
        calls.status.push({ agentId, limit });
        return { message_ids: [...pending] };
      },
    }),
    async runWake(wake) {
      calls.wakes.push(wake);
      if (failuresLeft > 0) {
        failuresLeft -= 1;
        return wakeResult && wakeResult.ok === false
          ? wakeResult
          : { ok: false, code: 1 };
      }
      return wakeResult;
    },
    logger: {
      log(line) {
        calls.logs.push(line);
      },
      error(line) {
        calls.errors.push(line);
      },
    },
  };
}

function notifierFor(config, runtime, options = {}) {
  return createMailboxNotifier({
    config,
    store: runtime.store,
    createClient: runtime.createClient,
    runWake: runtime.runWake,
    logger: runtime.logger,
    ...options,
  });
}

test("pending mail wakes only the notified Agent and duplicate polling is suppressed", async () => {
  const config = testConfig();
  const runtime = fakeRuntime();
  const notifier = notifierFor(config, runtime);

  await notifier.tick();
  assert.equal(runtime.calls.wakes.length, 1);
  const wake = runtime.calls.wakes[0];
  assert.equal(wake.agentId, "film");
  assert.equal(wake.commandName, "openclaw");
  assert.equal(wake.command, "/fake/openclaw");
  assert.deepEqual(wake.args, [
    "agent",
    "--agent",
    "film",
    "--session-key",
    "agentmail-inbox",
    "--message-file",
    "-",
  ]);
  assert.deepEqual(wake.env, { OPENCLAW_GATEWAY_PORT: "18789" });
  assert.equal(wake.timeoutSeconds, 30);
  assert.equal(wake.input, MAIL_WAKE_MESSAGE);
  assert.equal(wake.input.includes("msg_one"), false);
  assert.equal(wake.input.includes("film@example.test"), false);
  assert.match(wake.input, /pull_messages/);
  assert.match(wake.input, /ack_message/);
  assert.deepEqual(runtime.calls.status, [{ agentId: "film", limit: 200 }]);
  assert.match(runtime.calls.logs[0], /woke agent film through openclaw/);

  await notifier.tick();
  assert.equal(runtime.calls.wakes.length, 1);

  runtime.pending.add("msg_two");
  await notifier.tick();
  assert.equal(runtime.calls.wakes.length, 2);

  runtime.pending.clear();
  runtime.pending.add("msg_three");
  await notifier.tick();
  assert.equal(runtime.calls.wakes.length, 3);
  assert.equal(runtime.calls.status.every((entry) => entry.agentId === "film"), true);
});

test("a wake in flight is not duplicated by another tick", async () => {
  const config = testConfig();
  const runtime = fakeRuntime();
  let release;
  let started;
  const startedPromise = new Promise((resolve) => {
    started = resolve;
  });
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  runtime.runWake = async (wake) => {
    runtime.calls.wakes.push(wake);
    started();
    return gate;
  };
  const notifier = notifierFor(config, runtime);

  const first = notifier.tick();
  await startedPromise;
  await notifier.tick();
  assert.equal(runtime.calls.wakes.length, 1);
  release({ ok: true });
  await first;
  await notifier.tick();
  assert.equal(runtime.calls.wakes.length, 1);
});

test("a failed wake is retried with backoff and is only marked after success", async () => {
  const config = testConfig();
  const runtime = fakeRuntime({ failWakes: 1 });
  let now = 1_000_000;
  const notifier = notifierFor(config, runtime, { now: () => now });

  await notifier.tick();
  assert.equal(runtime.calls.wakes.length, 1);
  assert.equal(runtime.calls.errors.length, 1);
  assert.match(runtime.calls.errors[0], /retrying in 15s/);

  await notifier.tick();
  assert.equal(runtime.calls.wakes.length, 1);
  now += 15_000;
  await notifier.tick();
  assert.equal(runtime.calls.wakes.length, 2);
  assert.equal(runtime.calls.logs.length, 1);

  await notifier.tick();
  assert.equal(runtime.calls.wakes.length, 2);
});

test("rebinding a mailbox resets dedupe while an unbound Agent is never polled", async () => {
  const config = testConfig();
  const runtime = fakeRuntime();
  const notifier = notifierFor(config, runtime);
  await notifier.tick();
  assert.equal(runtime.calls.wakes.length, 1);

  runtime.store.values[0].mailboxId = "agt_film_replacement";
  await notifier.tick();
  assert.equal(runtime.calls.wakes.length, 2);

  runtime.store.values = [];
  await notifier.tick();
  await notifier.tick();
  assert.equal(runtime.calls.wakes.length, 2);
});

test("wake args substitute only validated Agent and session values", () => {
  assert.deepEqual(
    renderWakeArgs(["--agent", "{agentId}", "--session", "{sessionKey}"], {
      agentId: "film",
      sessionKey: "agentmail-inbox",
    }),
    ["--agent", "film", "--session", "agentmail-inbox"]
  );
});

test("the wake runner sends the prompt on stdin and reports the exit status", async () => {
  const readStdin = [
    'let input = "";',
    'process.stdin.on("data", (chunk) => { input += chunk; });',
    'process.stdin.on("end", () => process.exit(input.includes("AgentMail wake-up") ? 0 : 2));',
  ].join(" ");
  const delivered = await runWakeCommand({
    command: process.execPath,
    args: ["-e", readStdin],
    input: MAIL_WAKE_MESSAGE,
    timeoutSeconds: 5,
  });
  assert.equal(delivered.ok, true);

  const failed = await runWakeCommand({
    command: process.execPath,
    args: ["-e", "process.exit(3)"],
    input: "",
    timeoutSeconds: 5,
  });
  assert.deepEqual({ ok: failed.ok, code: failed.code, timedOut: failed.timedOut }, {
    ok: false,
    code: 3,
    timedOut: false,
  });
});
