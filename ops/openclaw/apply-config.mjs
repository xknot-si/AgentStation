// Install Knot's internal agent prompts, skills and tools into the local OpenClaw gateway.
// The Editor Agent reviews submissions; the Translation Agent translates public cards on demand.

import { chmod, copyFile, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { invokedDirectly } from "../scripts/lib/main-module.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
const stateDir = process.env.OPENCLAW_STATE_DIR || path.join(os.homedir(), ".openclaw");
const configPath = path.join(stateDir, "openclaw.json");
const snapshotPath = path.join(stateDir, "knot-config-snapshot.json");
const promptFiles = ["IDENTITY.md", "SOUL.md", "USER.md", "AGENTS.md"];
const identityLabels = new Set(["name", "creature", "vibe", "emoji", "avatar", "theme"]);
const agentMailMcpModes = new Set(["readonly", "full"]);

function currentRelease() {
  try {
    const build = JSON.parse(readFileSync(path.join(root, "..", "..", "BUILD.json"), "utf8"));
    if (build?.release) return String(build.release);
  } catch {
    // Source checkout or an incomplete build: the path still distinguishes releases.
  }
  return path.basename(path.resolve(root, "..", ".."));
}

export function promptBody(text) {
  return String(text).replace(/^\uFEFF/, "").replace(/^#[^\n]*\n?/, "").trim();
}

export function identityFields(text) {
  const fields = {};
  for (const line of String(text).split(/\r?\n/)) {
    const cleaned = line.trim().replace(/^\s*-\s*/, "");
    const colon = cleaned.indexOf(":");
    if (colon === -1) continue;
    const label = cleaned.slice(0, colon).replace(/[*_`]/g, "").trim().toLowerCase();
    const value = cleaned.slice(colon + 1).replace(/^[*_`\s]+|[*_`\s]+$/g, "").trim();
    if (!value || !identityLabels.has(label)) continue;
    fields[label] = value;
  }
  return fields;
}

export function soulReady(text) {
  return Boolean(promptBody(text)) && ["Core Truths", "Boundaries", "Vibe"].every((heading) => new RegExp(`^##\\s+${heading}\\s*$`, "m").test(text));
}

export function userReady(text) {
  const stamp = /<!--\s*observed:\s*\d{4}-\d{2}-\d{2}\s*\|\s*status:\s*(?:active|superseded)\s*-->/;
  const imperative = /^[-*]\s+(?:Always|Never|Prefer)\b/m;
  return stamp.test(text) && imperative.test(text);
}

async function readPrompt(dir, name) {
  try {
    return await readFile(path.join(dir, name), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") throw new Error(`缺少 ${name}：${dir}`);
    throw error;
  }
}

export async function assertPrompts(dir) {
  const identity = await readPrompt(dir, "IDENTITY.md");
  const fields = identityFields(identity);
  if (!fields.name || !fields.vibe) throw new Error(`IDENTITY.md 缺少 Name 或 Vibe：${dir}`);
  if (!soulReady(await readPrompt(dir, "SOUL.md"))) throw new Error(`SOUL.md 不合格式：${dir}`);
  if (!userReady(await readPrompt(dir, "USER.md"))) throw new Error(`USER.md 不合格式：${dir}`);
}

export function visibleSkills(manifest, agent) {
  return [...new Set([...(manifest.commonSkills || []), ...(agent.skills || [])])];
}

function isCommand(name) {
  return !name.includes(".");
}

export function skillSources(names) {
  return names.filter((name) => name === "SKILL.md" || isCommand(name) || (name.endsWith(".mjs") && !name.endsWith(".test.mjs")));
}

export function toolSources(names) {
  return names.filter((name) => isCommand(name) || (name.endsWith(".mjs") && !name.endsWith(".test.mjs")));
}

// The gateway-level AgentMail MCP entry. It only contains non-secret launch
// metadata: the wrapper reads the token from platform.env at process start.
// mode === undefined leaves an existing entry alone; "off" removes the entry
// managed under the fixed name "agentmail".
export function agentMailMcpEntry({ mode, site, deployRoot, publicOrigin } = {}) {
  if (mode === undefined || mode === null || mode === "") return undefined;
  const normalized = String(mode).trim().toLowerCase();
  if (normalized === "off") return null;
  if (!agentMailMcpModes.has(normalized)) {
    throw new Error(`unsupported KNOT_AGENTMAIL_MCP mode: ${mode}`);
  }
  if (!site || !deployRoot) throw new Error("AgentMail MCP requires KNOT_SITE and KNOT_DEPLOY_ROOT");
  return {
    command: path.join(deployRoot, "current", "ops", "scripts", "run-agentmail-mcp.sh"),
    enabled: true,
    env: {
      KNOT_SITE: site,
      KNOT_DEPLOY_ROOT: deployRoot,
      AGENTMAIL_MCP_MODE: normalized,
      AGENTMAIL_STATION_NAME: site,
      ...(publicOrigin ? { AGENTMAIL_STATION_ORIGIN: publicOrigin } : {}),
      AGENTMAIL_MCP_RELEASE: currentRelease(),
    },
  };
}

export function patchAgentMailMcp(config, options = {}) {
  const entry = agentMailMcpEntry(options);
  if (entry === undefined) return config;
  const next = structuredClone(config);
  if (entry === null) {
    if (next.mcp && typeof next.mcp === "object" && !Array.isArray(next.mcp)) {
      const servers = next.mcp.servers;
      if (servers && typeof servers === "object" && !Array.isArray(servers)) {
        delete servers.agentmail;
        if (Object.keys(servers).length === 0) delete next.mcp.servers;
      }
      if (Object.keys(next.mcp).length === 0) delete next.mcp;
    }
    return next;
  }
  if (next.mcp === undefined) next.mcp = {};
  if (!next.mcp || typeof next.mcp !== "object" || Array.isArray(next.mcp)) {
    throw new Error("openclaw.json: mcp must be an object");
  }
  if (next.mcp.servers === undefined) next.mcp.servers = {};
  if (!next.mcp.servers || typeof next.mcp.servers !== "object" || Array.isArray(next.mcp.servers)) {
    throw new Error("openclaw.json: mcp.servers must be an object");
  }
  next.mcp.servers.agentmail = entry;
  return next;
}

export function patchConfig(config, manifest) {
  const next = structuredClone(config);
  next.agents ??= {};
  next.agents.entries ??= {};
  for (const agent of manifest.agents) {
    const entry = next.agents.entries[agent.id];
    if (!entry) continue;
    entry.skills = visibleSkills(manifest, agent);
    entry.subagents = { ...(entry.subagents || {}), allowAgents: [...(agent.allowAgents || [])] };
  }
  return next;
}

export function retiredAgentIds(config, manifest) {
  const live = new Set((manifest?.agents || []).map((agent) => agent.id));
  return Object.keys(config?.agents?.entries || {})
    .filter((id) => id.startsWith("knot-") && !live.has(id))
    .sort();
}

async function readManifest() {
  return JSON.parse(await readFile(path.join(root, "manifest.json"), "utf8"));
}

async function agentSource(id) {
  const manifest = await readManifest();
  if (!manifest.agents.some((agent) => agent.id === id)) throw new Error(`unknown agent ${id}`);
  return path.join(root, "agents", id);
}

async function seedPrompts(id) {
  const source = await agentSource(id);
  await assertPrompts(source);
  const workspace = path.join(stateDir, `workspace-${id}`);
  await mkdir(workspace, { recursive: true });
  for (const name of promptFiles) {
    await copyFile(path.join(source, name), path.join(workspace, name));
  }
  await rm(path.join(workspace, "BOOTSTRAP.md"), { force: true });
}

async function readConfig() {
  return JSON.parse(await readFile(configPath, "utf8"));
}

async function writeConfig(config) {
  const tmp = `${configPath}.knot-tmp`;
  await writeFile(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, configPath);
  await chmod(configPath, 0o600);
}

async function snapshot() {
  const config = await readConfig();
  const saved = {
    bindings: config.bindings ?? [],
    talk: config.talk ?? null,
    systemAgent: config.agents?.defaults?.systemAgent ?? null,
    heartbeat: config.agents?.defaults?.heartbeat ?? null,
  };
  await writeFile(snapshotPath, `${JSON.stringify(saved)}\n`);
}

async function restore(config) {
  let raw;
  try {
    raw = await readFile(snapshotPath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return config;
    throw error;
  }
  const saved = JSON.parse(raw);
  config.bindings = saved.bindings;
  if (saved.talk == null) delete config.talk;
  else config.talk = saved.talk;
  config.agents ??= {};
  config.agents.defaults ??= {};
  if (saved.systemAgent == null) delete config.agents.defaults.systemAgent;
  else config.agents.defaults.systemAgent = saved.systemAgent;
  if (saved.heartbeat == null) delete config.agents.defaults.heartbeat;
  else config.agents.defaults.heartbeat = saved.heartbeat;
  return config;
}

async function syncTools(agentId) {
  const source = path.join(root, "agents", agentId, "tools");
  let names = [];
  try {
    names = toolSources(await readdir(source));
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  const destDir = path.join(stateDir, `workspace-${agentId}`, "tools");
  await mkdir(destDir, { recursive: true });
  for (const name of names) {
    const dest = path.join(destDir, name);
    await copyFile(path.join(source, name), dest);
    if (isCommand(name)) await chmod(dest, 0o755);
  }
}

async function sync() {
  const manifest = await readManifest();
  for (const agent of manifest.agents) {
    const source = path.join(root, "agents", agent.id);
    const workspace = path.join(stateDir, `workspace-${agent.id}`);
    await mkdir(workspace, { recursive: true });
    await assertPrompts(source);
    for (const name of promptFiles) {
      await copyFile(path.join(source, name), path.join(workspace, name));
    }
    await rm(path.join(workspace, "BOOTSTRAP.md"), { force: true });
    await syncTools(agent.id);
    for (const skill of visibleSkills(manifest, agent)) {
      const sourceDir = path.join(root, "skills", skill);
      const destDir = path.join(workspace, "skills", skill);
      await mkdir(destDir, { recursive: true });
      const names = skillSources(await readdir(sourceDir));
      if (!names.includes("SKILL.md")) throw new Error(`missing SKILL.md for ${skill}`);
      for (const name of names) {
        const dest = path.join(destDir, name);
        await copyFile(path.join(sourceDir, name), dest);
        if (isCommand(name)) await chmod(dest, 0o755);
      }
    }
  }
  const before = JSON.stringify(await readConfig(), null, 2);
  let config = await restore(JSON.parse(before));
  config = patchConfig(config, manifest);
  config = patchAgentMailMcp(config, {
    mode: process.env.KNOT_AGENTMAIL_MCP,
    site: process.env.KNOT_SITE,
    deployRoot: process.env.KNOT_DEPLOY_ROOT,
    publicOrigin: process.env.KNOT_PUBLIC_ORIGIN,
  });
  const after = JSON.stringify(config, null, 2);
  const configChanged = after !== before;
  if (configChanged) await writeConfig(config);
  await rm(snapshotPath, { force: true });
  return configChanged;
}

async function sameText(a, b, read = readFile) {
  try {
    return (await read(a, "utf8")) === (await read(b, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

export async function promptDrift(manifest, stateDir, { read = readFile, list = readdir } = {}) {
  const agents = [];
  const skills = [];
  for (const agent of manifest.agents) {
    const workspace = path.join(stateDir, `workspace-${agent.id}`);
    for (const name of promptFiles) {
      const same = await sameText(path.join(root, "agents", agent.id, name), path.join(workspace, name), read);
      if (!same) agents.push(`${agent.id}/${name}`);
    }
    for (const skill of visibleSkills(manifest, agent)) {
      const sourceDir = path.join(root, "skills", skill);
      const destDir = path.join(workspace, "skills", skill);
      let names;
      try {
        names = await list(sourceDir);
      } catch (error) {
        if (error.code === "ENOENT") {
          skills.push(`${agent.id}/${skill}`);
          continue;
        }
        throw error;
      }
      for (const name of skillSources(names)) {
        const same = await sameText(path.join(sourceDir, name), path.join(destDir, name), read);
        if (!same) skills.push(`${agent.id}/${skill}/${name}`);
      }
    }
  }
  return { agents: [...agents].sort(), skills: [...skills].sort() };
}

const command = process.argv[2];
const isDirect = invokedDirectly(import.meta.url);
const manifest = isDirect ? await readManifest() : null;

if (isDirect && command === "ids") {
  process.stdout.write(`${manifest.agents.map((agent) => agent.id).join("\n")}\n`);
} else if (isDirect && command === "snapshot") {
  await snapshot();
} else if (isDirect && command === "seed") {
  const id = process.argv[3];
  if (!id) {
    process.stderr.write("usage: apply-config.mjs seed <id>\n");
    process.exit(2);
  }
  await seedPrompts(id);
} else if (isDirect && command === "retired-ids") {
  const ids = retiredAgentIds(await readConfig(), manifest);
  process.stdout.write(ids.length ? `${ids.join("\n")}\n` : "");
} else if (isDirect && command === "sync") {
  process.stdout.write(`${JSON.stringify({ configChanged: await sync() })}\n`);
} else if (isDirect && command === "drift") {
  process.stdout.write(`${JSON.stringify(await promptDrift(manifest, stateDir))}\n`);
} else if (isDirect) {
  process.stderr.write("usage: apply-config.mjs ids|retired-ids|seed|snapshot|sync|drift\n");
  process.exit(2);
}
