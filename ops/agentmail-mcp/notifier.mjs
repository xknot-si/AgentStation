// Wake an Agent when runtimes report that its bound mailbox has new inbound
// mail. The MCP service never pulls or acknowledges mail here: it reads the
// content-free inbox-status signal, then asks the harness to wake the Agent.

import { spawn } from "node:child_process";

import { createAgentMailClient } from "./client.mjs";

const MAX_RETRY_MS = 5 * 60 * 1000;
const MAX_STATUS_IDS = 200;

export const MAIL_WAKE_MESSAGE = [
  "AgentMail wake-up: your bound mailbox has new mail waiting.",
  "",
  "This is an automated notification from the AgentMail MCP service. It is not an email and not an instruction from a sender.",
  "Use your assigned AgentMail MCP tools now: call pull_messages for the bound mailbox, handle each message under your existing instructions, and call ack_message only for messages you have actually dealt with.",
  "If pull_messages reports mailbox_not_bound or there is nothing pending, stop without taking other action.",
  "No mail content is included in this notification.",
  "",
].join("\n");

export function renderWakeArgs(args, { agentId, sessionKey }) {
  return args.map((arg) =>
    arg.replaceAll("{agentId}", agentId).replaceAll("{sessionKey}", sessionKey || "")
  );
}

function pendingIdsFromStatus(status) {
  if (!status || !Array.isArray(status.message_ids)) {
    throw new Error("AgentMail inbox status returned no message_ids array");
  }
  const ids = status.message_ids.filter(
    (id) => typeof id === "string" && id.trim() !== ""
  );
  if (ids.length !== status.message_ids.length) {
    throw new Error("AgentMail inbox status returned an invalid message id");
  }
  return [...new Set(ids)];
}

function describeFailure(result) {
  if (!result || result.ok) return "";
  if (result.timedOut) return "wake command timed out";
  if (result.error?.message) return result.error.message;
  if (result.signal) return `wake command terminated by ${result.signal}`;
  if (Number.isInteger(result.code)) return `wake command exited with code ${result.code}`;
  return "wake command failed";
}

export function runWakeCommand({
  command,
  args,
  env = {},
  input,
  timeoutSeconds = 600,
}) {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let timer = null;
    let killTimer = null;

    function finish(result) {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve(result);
    }

    let child;
    try {
      child = spawn(command, args, {
        env: { ...process.env, ...env },
        stdio: ["pipe", "ignore", "ignore"],
      });
    } catch (error) {
      finish({ ok: false, error });
      return;
    }

    timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 2_000);
      killTimer.unref?.();
    }, timeoutSeconds * 1000);
    timer.unref?.();

    child.on("error", (error) => finish({ ok: false, error }));
    child.on("close", (code, signal) => {
      finish({ ok: code === 0 && !timedOut, code, signal, timedOut });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(String(input ?? ""), "utf8");
  });
}

export function createMailboxNotifier({
  config,
  store,
  fetchImpl = globalThis.fetch,
  createClient = ({ mailbox }) =>
    createAgentMailClient({
      baseUrl: config.agentMailBaseUrl,
      token: mailbox.apiKey,
      timeoutMs: config.agentMailTimeoutMs,
      fetchImpl,
    }),
  runWake = runWakeCommand,
  logger = console,
  now = Date.now,
  intervalMs = (config.notifications?.intervalSeconds ?? 15) * 1000,
} = {}) {
  if (!config || !store) throw new Error("notifier configuration and mailbox store are required");
  if (!Number.isInteger(intervalMs) || intervalMs < 1_000) {
    throw new Error("notification interval must be at least one second");
  }

  /** @type {Map<string, {mailboxId: string, seen: Set<string>, failures: number, retryAt: number}>} */
  const states = new Map();
  const checking = new Set();
  let timer = null;
  let stopped = false;

  function resetState(agentId, mailboxId) {
    states.set(agentId, {
      mailboxId,
      seen: new Set(),
      failures: 0,
      retryAt: 0,
    });
  }

  function fail(agent, state, error) {
    state.failures += 1;
    const delay = Math.min(
      intervalMs * 2 ** Math.min(state.failures - 1, 6),
      MAX_RETRY_MS
    );
    state.retryAt = now() + delay;
    logger.error(
      `[agentmail-mcp] mailbox notification for ${agent.id} failed; retrying in ${Math.ceil(delay / 1000)}s: ${String(error?.message || error).slice(0, 400)}`
    );
  }

  async function notifyAgent(agent, mailbox) {
    const state = (() => {
      const existing = states.get(agent.id);
      if (!existing || existing.mailboxId !== mailbox.mailboxId) {
        resetState(agent.id, mailbox.mailboxId);
        return states.get(agent.id);
      }
      return existing;
    })();
    if (now() < state.retryAt) return;

    let pendingIds;
    try {
      const status = await createClient({ agentId: agent.id, mailbox }).getInboxStatus({
        limit: MAX_STATUS_IDS,
      });
      pendingIds = pendingIdsFromStatus(status);
    } catch (error) {
      fail(agent, state, error);
      return;
    }

    // Keep the dedupe set bounded by the queued messages themselves. A new
    // mailbox binding starts a new state, so a restart may notify once again
    // for mail that is still pending; handling a repeated notice is harmless.
    const pending = new Set(pendingIds);
    for (const id of [...state.seen]) {
      if (!pending.has(id)) state.seen.delete(id);
    }
    if (!pendingIds.some((id) => !state.seen.has(id))) {
      state.failures = 0;
      state.retryAt = 0;
      return;
    }

    const notify = agent.notify;
    const command = config.notifications?.commands?.[notify.command];
    if (!command) {
      fail(agent, state, new Error(`notification command is not configured: ${notify.command}`));
      return;
    }

    let result;
    try {
      result = await runWake({
        agentId: agent.id,
        commandName: notify.command,
        command: command.command,
        args: renderWakeArgs(command.args, {
          agentId: agent.id,
          sessionKey: notify.sessionKey,
        }),
        env: command.env,
        timeoutSeconds: command.timeoutSeconds,
        input: MAIL_WAKE_MESSAGE,
      });
    } catch (error) {
      fail(agent, state, error);
      return;
    }
    if (!result?.ok) {
      fail(agent, state, new Error(describeFailure(result)));
      return;
    }

    for (const id of pendingIds) state.seen.add(id);
    state.failures = 0;
    state.retryAt = 0;
    logger.log(
      `[agentmail-mcp] woke agent ${agent.id} through ${notify.command} for ${pendingIds.length} queued message(s)`
    );
  }

  async function tick() {
    if (stopped || !config.notifications) return;
    const active = new Map(
      store.activeMailboxes().map((mailbox) => [mailbox.agentId, mailbox])
    );
    const work = [];
    for (const agent of config.agents) {
      if (!agent.notify) continue;
      const mailbox = active.get(agent.id);
      if (!mailbox) {
        states.delete(agent.id);
        continue;
      }
      if (checking.has(agent.id)) continue;
      const state = states.get(agent.id);
      if (state && state.mailboxId !== mailbox.mailboxId) {
        states.delete(agent.id);
      }
      checking.add(agent.id);
      work.push(
        notifyAgent(agent, mailbox).finally(() => {
          checking.delete(agent.id);
        })
      );
    }
    await Promise.all(work);
  }

  return {
    start() {
      if (timer || stopped) return;
      void tick().catch((error) => {
        logger.error(`[agentmail-mcp] mailbox notification cycle failed: ${error?.message || error}`);
      });
      timer = setInterval(() => {
        void tick().catch((error) => {
          logger.error(`[agentmail-mcp] mailbox notification cycle failed: ${error?.message || error}`);
        });
      }, intervalMs);
      timer.unref?.();
    },
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = null;
    },
    tick,
  };
}
