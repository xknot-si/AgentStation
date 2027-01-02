#!/usr/bin/env node
// 打印申请 *.xknot.si 公网入口时需要提交给平台运营侧的信息。
//
// 这里只读站点自己的公开资料与隧道公钥，不发网络请求、不生成密钥、不写 DNS，
// 也不做联邦目录登记。部署脚本在没有完整入口配置时调用它；需要重新查看时可以
// 手动执行：
//   KNOT_SITE=<站点> KNOT_DEPLOY_ROOT=<部署根> node ops/scripts/entry-request.mjs
import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deployRootOf, readSiteEnv, resolveSitePaths } from "../config/sites.mjs";
import { parseEnv } from "../../packages/knot-config/src/schema.mjs";
import { invokedDirectly } from "./lib/main-module.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP = path.resolve(HERE, "../..");

function argValue(argv, name, fallback = null) {
  const index = argv.indexOf(name);
  if (index === -1) return fallback;
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) return fallback;
  return value;
}

function oneLine(value, fallback = "（未填写）") {
  const text = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text || fallback;
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function readProfile(file) {
  try {
    const payload = JSON.parse(readFileSync(file, "utf8"));
    return payload && typeof payload === "object" && payload.site && typeof payload.site === "object"
      ? payload.site
      : {};
  } catch {
    return {};
  }
}

function readTunnelEnv(file) {
  if (!existsSync(file)) return {};
  try {
    return parseEnv(readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}

function readBuild() {
  try {
    return JSON.parse(readFileSync(path.join(APP, "BUILD.json"), "utf8"));
  } catch {
    return null;
  }
}

function tunnelKeyBase(siteDir, siteEnv, tunnelEnv) {
  const raw = String(tunnelEnv.KNOT_TUNNEL_KEY || siteEnv.KNOT_TUNNEL_KEY || "tunnel_ed25519").trim();
  const name = raw || "tunnel_ed25519";
  const expanded = name.startsWith("~/") && process.env.HOME ? path.join(process.env.HOME, name.slice(2)) : name;
  return path.isAbsolute(expanded) ? expanded : path.join(siteDir, expanded);
}

export function formatEntryRequest({
  siteName,
  siteDir,
  siteEnv = {},
  profile = {},
  tunnelEnv = {},
  publicKey = "",
  keyBase = "",
  buildInfo = null,
}) {
  const domain = oneLine(siteEnv.KNOT_DOMAIN, "");
  const label = domain.endsWith(".xknot.si") ? domain.slice(0, -".xknot.si".length) : domain;
  const tags = Array.isArray(profile.tags)
    ? profile.tags.map((tag) => oneLine(tag, "")).filter(Boolean).join("、")
    : "";
  const missing = [
    ["name", "站点名称"],
    ["tagline", "一句话介绍"],
    ["owner", "主理人"],
    ["contact", "联系邮箱"],
    ["region", "地区"],
    ["timezone", "时区"],
  ]
    .filter(([key]) => !oneLine(profile[key], ""))
    .map(([, labelText]) => labelText);
  if (!tags) missing.push("标签");

  const lines = [
    "== 公网入口申请信息（提交给平台运营侧；本部署不会自动注册）",
    label
      ? `期望子域：${label}（https://${domain}）`
      : "期望子域：未确定（请提供一个标签，最终地址为 https://<标签>.xknot.si）",
    `站点名称：${oneLine(profile.name)}`,
    `一句话介绍：${oneLine(profile.tagline)}`,
    `主理人：${oneLine(profile.owner)}`,
    `联系邮箱：${oneLine(profile.contact)}`,
    `地区：${oneLine(profile.region)}`,
    `时区：${oneLine(profile.timezone)}`,
    `标签：${oneLine(tags)}`,
  ];
  if (buildInfo && buildInfo.version) {
    lines.push(
      `站点版本：${oneLine(buildInfo.version)}（${oneLine(buildInfo.commit, "?")}，${oneLine(buildInfo.platform, "?")}）`,
    );
  }
  if (missing.length) {
    lines.push(`注意：profile.json 还缺：${missing.join("、")}；提交前请先补全。`);
  }

  let next = [];
  if (publicKey) {
    lines.push(`隧道公钥：${oneLine(publicKey)}`);
  } else {
    const base = keyBase || path.join(siteDir, "tunnel_ed25519");
    next = [
      "隧道公钥：尚未生成",
      "需要时在实例上生成，只提交 .pub，私钥不要外发：",
      `  ssh-keygen -t ed25519 -N '' -C ${shellQuote(`knot-tunnel-${label || siteName}`)} -f ${shellQuote(base)}`,
      `  然后把 ${base}.pub 的内容作为“隧道公钥”提交。`,
    ];
  }

  lines.push(
    ...next,
    "运营侧负责 DNS、证书、入口 nginx、隧道账号与回环端口；入口开通后把交付的 tunnel.env 和私钥放到站点目录，再次部署即可启动隧道。",
    "联邦目录登记（AgentMail station）也不在本部署内自动完成；需 Owner 按 AgentMail Builder 协议另行办理。",
  );
  return `${lines.join("\n")}\n`;
}

function main(argv = process.argv.slice(2)) {
  const site = argValue(argv, "--site", process.env.KNOT_SITE || "");
  const deployRoot = path.resolve(
    argValue(argv, "--deploy-root", process.env.KNOT_DEPLOY_ROOT || deployRootOf(APP)),
  );
  const paths = resolveSitePaths(deployRoot, { site });
  const siteEnv = readSiteEnv(paths);
  const tunnelEnv = readTunnelEnv(path.join(paths.dir, "tunnel.env"));
  const keyBase = tunnelKeyBase(paths.dir, siteEnv, tunnelEnv);
  let publicKey = "";
  try {
    publicKey = readFileSync(`${keyBase}.pub`, "utf8");
  } catch {
    publicKey = "";
  }
  // 旧部署或手工搬运可能只有私钥。ssh-keygen -y 只推导公钥，私钥内容不会
  // 出现在输出里；带口令的私钥或坏文件在超时后按“没有公钥”处理。
  if (!publicKey.trim() && existsSync(keyBase)) {
    try {
      publicKey = execFileSync("ssh-keygen", ["-y", "-f", keyBase], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 3000,
      }).trim();
    } catch {
      publicKey = "";
    }
  }
  process.stdout.write(
    formatEntryRequest({
      siteName: paths.name,
      siteDir: paths.dir,
      siteEnv,
      profile: readProfile(path.join(paths.dir, "profile.json")),
      tunnelEnv,
      publicKey,
      keyBase,
      buildInfo: readBuild(),
    }),
  );
  return 0;
}

if (invokedDirectly(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
