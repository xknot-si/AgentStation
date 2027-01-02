#!/usr/bin/env node
// 打印外网访问提示与申请 *.xknot.si 公网入口时需要提交的信息。
//
// 这里只读部署前填写的站点身份（slug / Owner / 管理 Agent）与隧道公钥，不发网络请求、不生成密钥、不写 DNS，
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

function readTunnelEnv(file) {
  if (!existsSync(file)) return {};
  try {
    return parseEnv(readFileSync(file, "utf8"));
  } catch {
    return {};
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
  publicKey = "",
  keyBase = "",
}) {
  const domain = oneLine(siteEnv.KNOT_DOMAIN, "");
  const domainLabel = domain.endsWith(".xknot.si") ? domain.slice(0, -".xknot.si".length) : "";
  const configuredSlug = oneLine(siteEnv.KNOT_STATION_SLUG, "");
  const label = configuredSlug || domainLabel || siteName;
  const publicHost = domain || `${label}.xknot.si`;
  const owner = oneLine(siteEnv.KNOT_OWNER_EMAIL, "");
  const manager = oneLine(siteEnv.KNOT_MANAGER_AGENT_EMAIL, "");
  const note = [];
  if (!owner || !manager) {
    note.push(
      `申请前请在 sites/${siteName}/site.env 补全 KNOT_OWNER_EMAIL 与 KNOT_MANAGER_AGENT_EMAIL（仅内网使用可以留空）`,
    );
  }
  if (!/^(?=.{2,63}$)(?!.*--)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)) {
    note.push(`期望子域 "${label}" 不符合 2-63 位小写字母/数字/连字符格式；请在 site.env 设置 KNOT_STATION_SLUG`);
  }
  if (configuredSlug && domainLabel && configuredSlug !== domainLabel) {
    note.push(`KNOT_STATION_SLUG=${configuredSlug} 与 KNOT_DOMAIN 的标签 ${domainLabel} 不一致`);
  }

  const lines = [
    "== 外网访问提示（可选；本部署不会自动注册）",
    "如果只需要内网访问，可以停在这里。外网访问可选：",
    "  - 仅内网访问",
    "  - 自有域名：自行处理 DNS、证书和反向代理（不在本部署内）",
    "  - 申请 xknot.si 二级域名：以下是基本方法",
    "",
    "申请 xknot.si 子域时，把以下信息提交给平台运营侧：",
    `  期望子域：${label}（https://${publicHost}）`,
    `  AgentMail Owner：${owner || "（未填写）"}`,
    `  管理 Agent：${manager || "（未填写）"}`,
  ];

  let next = [];
  if (publicKey) {
    lines.push(`  隧道公钥：${oneLine(publicKey)}`);
  } else {
    const base = keyBase || path.join(siteDir, "tunnel_ed25519");
    next = [
      "  隧道公钥：尚未生成",
      "申请前在实例上生成，只提交 .pub，私钥不要外发：",
      `  ssh-keygen -t ed25519 -N '' -C ${shellQuote(`knot-tunnel-${label || siteName}`)} -f ${shellQuote(base)}`,
      `  然后把 ${base}.pub 的内容作为“隧道公钥”提交。`,
    ];
  }

  if (note.length) lines.push(`注意：${note.join("；")}。`);

  lines.push(
    ...next,
    "",
    "站点名称、简介、地区/时区/标签和公开联系邮箱等展示资料可在站点上线后完善 profile.json，不作为外网申请的前置条件。",
    "运营侧负责 DNS、证书、入口 nginx、隧道账号与回环端口；开通后把交付的 tunnel.env 和私钥放入站点目录，把公网地址填入 KNOT_PUBLIC_ORIGIN 与 KNOT_DOMAIN 并再次部署。",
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
      publicKey,
      keyBase,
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
