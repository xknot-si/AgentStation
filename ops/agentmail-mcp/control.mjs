#!/usr/bin/env node

// Operator helpers for the multi-tenant AgentMail MCP.
//
// Tokens are generated here, stored as SHA-256 digests in the service config,
// and delivered to one harness environment file at a time. The service itself
// never needs the raw access token.

import { chmod, lstat, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  generateAccessToken,
  hashAccessToken,
  parseAgentMailMcpConfig,
  readAgentMailMcpConfig,
} from "./registry.mjs";
import { invokedDirectly } from "../scripts/lib/main-module.mjs";

const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;

function optionValue(argv, index, name) {
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} requires a value`);
  return value;
}

function parseIssueOptions(argv) {
  const options = {
    config: "",
    agent: "",
    replace: false,
    writeEnv: "",
    envName: "",
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--config") {
      options.config = optionValue(argv, index, arg);
      index += 1;
    } else if (arg === "--agent") {
      options.agent = optionValue(argv, index, arg);
      index += 1;
    } else if (arg === "--replace") {
      options.replace = true;
    } else if (arg === "--write-env") {
      options.writeEnv = optionValue(argv, index, arg);
      index += 1;
    } else if (arg === "--env-name") {
      options.envName = optionValue(argv, index, arg);
      index += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!options.config) throw new Error("--config is required");
  if (!options.agent) throw new Error("--agent is required");
  if (Boolean(options.writeEnv) !== Boolean(options.envName)) {
    throw new Error("--write-env and --env-name must be used together");
  }
  if (options.envName && !ENV_NAME.test(options.envName)) {
    throw new Error("--env-name must be an uppercase environment variable name");
  }
  return options;
}

async function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(tmp, text, { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, file);
}

async function writeServiceConfig(configPath, config) {
  const normalized = parseAgentMailMcpConfig(config);
  await writeAtomic(configPath, `${JSON.stringify(normalized, null, 2)}\n`);
}

function replaceEnvValue(text, name, value) {
  const lines = text ? text.split(/\r?\n/) : [];
  const pattern = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`);
  const output = [];
  let replaced = false;
  for (const line of lines) {
    if (pattern.test(line)) {
      if (!replaced) {
        output.push(`${name}=${value}`);
        replaced = true;
      }
      continue;
    }
    output.push(line);
  }
  while (output.length && output[output.length - 1] === "") output.pop();
  if (!replaced) output.push(`${name}=${value}`);
  return `${output.join("\n")}\n`;
}

async function readEnvFile(file) {
  let info;
  try {
    info = await lstat(file);
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
  if (!info.isFile()) throw new Error(`Refusing to write to a non-regular env file: ${file}`);
  return readFile(file, "utf8");
}

async function issueToken(options) {
  const config = await readAgentMailMcpConfig(options.config);
  const agent = config.agents.find((item) => item.id === options.agent);
  if (!agent) throw new Error(`Unknown agent in config: ${options.agent}`);

  const token = generateAccessToken();
  const digest = hashAccessToken(token);
  agent.accessTokenHashes = options.replace
    ? [digest]
    : [...agent.accessTokenHashes, digest];
  await writeServiceConfig(options.config, config);

  if (options.writeEnv) {
    const text = await readEnvFile(options.writeEnv);
    await writeAtomic(options.writeEnv, replaceEnvValue(text, options.envName, token));
    return {
      ok: true,
      agent: agent.id,
      envName: options.envName,
      envFile: options.writeEnv,
      tokenDelivered: true,
    };
  }
  return {
    ok: true,
    agent: agent.id,
    token,
    tokenDelivered: false,
  };
}

function usage() {
  return [
    "Usage:",
    "  node control.mjs issue-token --config <config> --agent <id> [--replace]",
    "      [--write-env <file> --env-name <NAME>]",
    "",
    "Generates one MCP access token, stores only its SHA-256 digest in the service",
    "config, and optionally writes the raw token to a harness env file (mode 0600).",
    "Without --write-env the token is printed once. --replace revokes all of that",
    "agent's previous MCP tokens.",
    "",
  ].join("\n");
}

async function main(argv = process.argv.slice(2)) {
  if (!argv.length || argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(usage());
    return;
  }
  if (argv[0] !== "issue-token") throw new Error(`Unknown command: ${argv[0]}`);
  const options = parseIssueOptions(argv.slice(1));
  const result = await issueToken(options);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (invokedDirectly(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`control: ${error?.message || "unknown error"}\n`);
    process.exitCode = 1;
  });
}
