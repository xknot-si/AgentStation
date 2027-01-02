#!/usr/bin/env node
// Configuration helper for a site deployment.
//
//   node ops/scripts/config.mjs check --site local
//   node ops/scripts/config.mjs check --platform --site local
//   node ops/scripts/config.mjs check --xknot --site local
//   node ops/scripts/config.mjs env --site local
//
// The deployment scripts call the same check/env commands. Site creation,
// federation joining and documentation generation are no longer part of the tool.

import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { invokedDirectly } from "./lib/main-module.mjs";
import {
  KEYS,
  FORBIDDEN_PLATFORM_KEYS,
  RETIRED_PLATFORM_KEYS,
  checkJoin,
  checkPlatform,
  checkSite,
  isBlank,
  parseEnv,
  removeEnvKeys,
  renderJoinFile,
  renderPlatformFile,
  resolve,
  updateEnvText,
} from "../../packages/knot-config/src/schema.mjs";
import { deployRootOf, readSiteEnv, resolveSitePaths } from "../config/sites.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP = path.resolve(HERE, "../..");
const DEPLOY = process.env.KNOT_DEPLOY_ROOT ? path.resolve(process.env.KNOT_DEPLOY_ROOT) : deployRootOf(APP);

function argValue(argv, name, fallback = null) {
  const index = argv.indexOf(name);
  if (index === -1) return fallback;
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} 后面要跟一个值`);
  return value;
}

function has(argv, name) {
  return argv.includes(name);
}

function optionalArgValue(argv, name, fallback = null) {
  const index = argv.indexOf(name);
  if (index === -1) return fallback;
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) return fallback;
  return value;
}

function readText(file) {
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

function selectedSite(argv) {
  const site = argValue(argv, "--site", process.env.KNOT_SITE || "");
  const file = argValue(argv, "--site-file", process.env.KNOT_SITE_FILE || "");
  return resolveSitePaths(DEPLOY, { site, file });
}

function report(title, { errors, warnings }) {
  for (const message of warnings) console.error(`警告：${message}`);
  for (const message of errors) console.error(`错误：${message}`);
  if (errors.length) {
    console.error(`\n${title} 未通过：${errors.length} 个错误，${warnings.length} 个警告。`);
    return 1;
  }
  if (!warnings.length) console.log(`${title} 通过。`);
  else console.log(`${title} 通过，有 ${warnings.length} 个警告。`);
  return 0;
}

function cmdCheck(argv) {
  const paths = selectedSite(argv);
  const label = `sites/${paths.name}/site.env`;

  if (has(argv, "--xknot")) {
    const joinPath = path.resolve(optionalArgValue(argv, "--xknot", paths.joinEnv));
    if (!existsSync(joinPath)) {
      console.log(`${path.basename(joinPath)} 不存在：这个站点还没有接入 XKnot。`);
      return 0;
    }
    const mode = statSync(joinPath).mode;
    return report("XKnot 接入配置", checkJoin(readText(joinPath), { mode }));
  }

  if (has(argv, "--platform")) {
    const platformPath = path.resolve(optionalArgValue(argv, "--platform", paths.platformEnv));
    const text = readText(platformPath);
    if (!text) {
      console.error(`错误：找不到实例运行时配置 ${platformPath}`);
      return 1;
    }
    const mode = statSync(platformPath).mode;
    return report(`实例运行时配置 ${path.basename(platformPath)}`, checkPlatform(text, { mode }));
  }

  return report(`站点配置 ${label}`, checkSite(readSiteEnv(paths)));
}

function writeOut(file, text, mode = 0o644) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text, { mode });
  chmodSync(file, mode);
  console.log(`写入 ${path.relative(DEPLOY, file)}`);
}

function computedValue(key, env, ctx) {
  switch (key) {
    case "KNOT_SITE":
      return ctx.site;
    case "DATABASE_URL": {
      if (!isBlank(process.env.DATABASE_URL)) return process.env.DATABASE_URL;
      if (env.KNOT_DB_MODE === "external") return env.KNOT_DATABASE_URL || "";
      const port = resolve(KEYS.find((entry) => entry.key === "KNOT_PGPORT"), env, ctx);
      return `postgres://knot@127.0.0.1:${port}/knot`;
    }
    case "STATIC_WEB_DIR":
      return path.join(ctx.root, "web/dist");
    case "KNOT_NODE_BIN":
      return isBlank(process.env.KNOT_NODE_BIN) ? "" : String(process.env.KNOT_NODE_BIN).trim();
    case "KNOT_AGENT_ENV_DIR":
      return path.join(ctx.deployRoot || ctx.root, "sites", ctx.site, "agents");
    case "KNOT_PROFILE_FILE":
      return path.join(ctx.deployRoot || ctx.root, "sites", ctx.site, "profile.json");
    default:
      return "";
  }
}

function cmdEnv(argv) {
  const paths = selectedSite(argv);
  const outPath = path.resolve(argValue(argv, "--out", paths.platformEnv));
  const root = path.resolve(argValue(argv, "--root", APP));
  const deployRoot = path.resolve(argValue(argv, "--deploy-root", DEPLOY));
  const home = process.env.HOME || "";

  const env = readSiteEnv(paths);
  for (const entry of KEYS) {
    if (entry.file !== "site") continue;
    if (!isBlank(process.env[entry.key])) env[entry.key] = process.env[entry.key];
  }
  const ctx = { root, deployRoot, home, expand: true, site: paths.name };

  const existing = parseEnv(readText(outPath));
  const always = {};
  for (const entry of KEYS) {
    if (entry.file === "site" && entry.runtime) always[entry.runtime] = resolve(entry, env, ctx);
    if (entry.file === "platform" && entry.computed) always[entry.key] = computedValue(entry.key, env, ctx);
  }
  if (isBlank(process.env.KNOT_NODE_BIN) && !isBlank(existing.KNOT_NODE_BIN)) {
    always.KNOT_NODE_BIN = String(existing.KNOT_NODE_BIN).trim();
  }

  const seeds = {};
  for (const entry of KEYS) {
    if (entry.file !== "platform" || entry.computed) continue;
    if (isBlank(entry.default)) continue;
    if (Object.hasOwn(existing, entry.key)) continue;
    seeds[entry.key] = resolve(entry, env, ctx);
  }

  let base = existsSync(outPath) ? readText(outPath) : renderPlatformFile({ ...always, ...seeds });
  if (existsSync(outPath)) {
    const cleaned = removeEnvKeys(base, FORBIDDEN_PLATFORM_KEYS);
    base = cleaned.text;
    if (cleaned.removed.length) {
      console.error(`警告：从运行时配置里移除了不属于实例主机的键：${cleaned.removed.join("、")}`);
    }
    const retired = removeEnvKeys(base, RETIRED_PLATFORM_KEYS);
    base = retired.text;
    if (retired.removed.length) {
      console.error(`警告：从运行时配置里移除了已删除的键：${retired.removed.join("、")}`);
    }
    const joinKeys = KEYS.filter((entry) => entry.file === "xknot").map((entry) => entry.key);
    const leftover = {};
    for (const key of joinKeys) {
      if (!isBlank(existing[key])) leftover[key] = String(existing[key]).trim();
    }
    if (Object.keys(leftover).length) {
      const joinPath = path.resolve(argValue(argv, "--out-join", paths.joinEnv));
      const joinText = existsSync(joinPath) ? readText(joinPath) : renderJoinFile({});
      const joinExisting = parseEnv(joinText);
      const move = {};
      for (const [key, value] of Object.entries(leftover)) {
        if (isBlank(joinExisting[key])) move[key] = value;
      }
      if (Object.keys(move).length) writeOut(joinPath, updateEnvText(joinText, move), 0o600);
      base = removeEnvKeys(base, Object.keys(leftover)).text;
      console.error(`警告：platform.env 里的 XKnot 接入项已迁到 ${path.relative(DEPLOY, joinPath)}。`);
    }
  }
  let text = existsSync(outPath) ? updateEnvText(base, { ...always, ...seeds }) : base;
  // /admin 的令牌必须有值才能使用；站点配置里不允许放平台键，建站工具也不再
  // 生成模板，所以首次写运行时配置时在这里生成一次，之后沿用实例上那一份。
  if (isBlank(parseEnv(text).KNOT_ADMIN_TOKEN)) {
    text = updateEnvText(text, { KNOT_ADMIN_TOKEN: randomBytes(24).toString("hex") });
    console.error(`警告：已生成 KNOT_ADMIN_TOKEN → ${path.relative(DEPLOY, outPath)}（/admin 需要它，从实例主机读取）。`);
  }
  writeOut(outPath, text, 0o600);
  return 0;
}

const COMMANDS = { check: cmdCheck, env: cmdEnv };

function main(argv) {
  const [command, ...rest] = argv;
  const run = COMMANDS[command];
  if (!run) {
    console.error("用法：config.mjs <check|env> [options]");
    return 2;
  }
  try {
    return run(rest);
  } catch (error) {
    console.error(error.message);
    return 1;
  }
}

if (invokedDirectly(import.meta.url)) process.exitCode = main(process.argv.slice(2));
