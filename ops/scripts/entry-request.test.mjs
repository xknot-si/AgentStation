import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { formatEntryRequest } from "./entry-request.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "entry-request.mjs");
const DEPLOY = readFileSync(path.join(HERE, "deploy-site.sh"), "utf8");

test("入口申请清单列出要提交给运营侧的站点信息与公钥", () => {
  const text = formatEntryRequest({
    siteName: "taiwan",
    siteDir: "/tmp/site",
    siteEnv: { KNOT_DOMAIN: "taiwan.xknot.si" },
    profile: {
      name: "Taiwan",
      tagline: "An AgentStation hosted in Taiwan.",
      owner: "PaulWang",
      contact: "manwjh@126.com",
      region: "TW",
      timezone: "Asia/Taipei",
      tags: ["Taiwan", "Agent"],
    },
    publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIexample",
    buildInfo: { version: "2.1.2", commit: "abc1234", platform: "darwin-arm64" },
  });
  assert.match(text, /本部署不会自动注册/);
  assert.match(text, /期望子域：taiwan（https:\/\/taiwan\.xknot\.si）/);
  assert.match(text, /站点名称：Taiwan/);
  assert.match(text, /一句话介绍：An AgentStation hosted in Taiwan\./);
  assert.match(text, /主理人：PaulWang/);
  assert.match(text, /联系邮箱：manwjh@126\.com/);
  assert.match(text, /地区：TW/);
  assert.match(text, /时区：Asia\/Taipei/);
  assert.match(text, /标签：Taiwan、Agent/);
  assert.match(text, /站点版本：2\.1\.2（abc1234，darwin-arm64）/);
  assert.match(text, /隧道公钥：ssh-ed25519 /);
  assert.doesNotMatch(text, /ssh-keygen/);
  assert.match(text, /AgentMail station/);
});

test("缺少子域、资料或公钥时给出明确的待补项与生成命令", () => {
  const text = formatEntryRequest({
    siteName: "new-station",
    siteDir: "/home/bot/knot/new-station/sites/new-station",
    siteEnv: {},
    profile: { name: "New Station" },
  });
  assert.match(text, /期望子域：未确定/);
  assert.match(text, /profile\.json 还缺：一句话介绍、主理人、联系邮箱、地区、时区、标签/);
  assert.match(text, /隧道公钥：尚未生成/);
  assert.match(text, /ssh-keygen -t ed25519 -N '' -C 'knot-tunnel-new-station' -f '\/home\/bot\/knot\/new-station\/sites\/new-station\/tunnel_ed25519'/);
  assert.match(text, /只提交 \.pub，私钥不要外发/);
});

test("脚本输出不包含平台密钥与私钥内容", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "knot-entry-request-"));
  const siteDir = path.join(root, "sites", "demo");
  mkdirSync(siteDir, { recursive: true });
  writeFileSync(
    path.join(siteDir, "site.env"),
    [
      "KNOT_PUBLIC_ORIGIN=https://demo.xknot.si",
      "KNOT_DOMAIN=demo.xknot.si",
      "KNOT_PORT=8081",
      "KNOT_BACKUP_DIR=/tmp/demo-backups",
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(siteDir, "profile.json"),
    JSON.stringify({
      formatVersion: 2,
      updatedAt: "2027-01-02",
      site: {
        name: "Demo Station",
        tagline: "A demo.",
        owner: "Alice",
        contact: "alice@example.com",
        region: "SG",
        timezone: "Asia/Singapore",
        tags: ["demo"],
        locale: "en",
      },
    }),
  );
  writeFileSync(path.join(siteDir, "platform.env"), "KNOT_ADMIN_TOKEN=platform-secret-marker\n");
  writeFileSync(path.join(siteDir, "tunnel_ed25519"), "PRIVATE-KEY-MARKER\n", { mode: 0o600 });

  const run = () =>
    spawnSync(process.execPath, [SCRIPT, "--site", "demo", "--deploy-root", root], {
      encoding: "utf8",
      env: { ...process.env, HOME: root, KNOT_DEPLOY_ROOT: root, KNOT_SITE: "demo" },
    });

  let result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /期望子域：demo（https:\/\/demo\.xknot\.si）/);
  assert.match(result.stdout, /站点名称：Demo Station/);
  assert.match(result.stdout, /隧道公钥：尚未生成/);
  assert.doesNotMatch(result.stdout, /PRIVATE-KEY-MARKER/);
  assert.doesNotMatch(result.stdout, /platform-secret-marker/);

  writeFileSync(
    path.join(siteDir, "tunnel_ed25519.pub"),
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIpublicdemo\n",
  );
  result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /隧道公钥：ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIpublicdemo/);
  assert.doesNotMatch(result.stdout, /ssh-keygen/);
  assert.doesNotMatch(result.stdout, /PRIVATE-KEY-MARKER/);
});

test("缺少 .pub 时从现有隧道私钥推导公钥，输出不包含私钥内容", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "knot-entry-derive-"));
  const siteDir = path.join(root, "sites", "demo");
  mkdirSync(siteDir, { recursive: true });
  writeFileSync(
    path.join(siteDir, "site.env"),
    "KNOT_PUBLIC_ORIGIN=https://demo.xknot.si\nKNOT_DOMAIN=demo.xknot.si\n",
  );
  writeFileSync(
    path.join(siteDir, "profile.json"),
    JSON.stringify({
      formatVersion: 2,
      site: {
        name: "Demo Station",
        tagline: "A demo.",
        owner: "Alice",
        contact: "alice@example.com",
        region: "SG",
        timezone: "Asia/Singapore",
        tags: ["demo"],
      },
    }),
  );
  const key = path.join(siteDir, "tunnel_ed25519");
  const generated = spawnSync(
    "ssh-keygen",
    ["-q", "-t", "ed25519", "-N", "", "-C", "knot-tunnel-demo", "-f", key],
    { encoding: "utf8" },
  );
  if (generated.status !== 0) return;
  unlinkSync(`${key}.pub`);

  const result = spawnSync(process.execPath, [SCRIPT, "--site", "demo", "--deploy-root", root], {
    encoding: "utf8",
    env: { ...process.env, HOME: root, KNOT_DEPLOY_ROOT: root, KNOT_SITE: "demo" },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /隧道公钥：ssh-ed25519 /);
  assert.doesNotMatch(result.stdout, /隧道公钥：尚未生成/);
  assert.doesNotMatch(result.stdout, /PRIVATE KEY/);
  assert.ok(!result.stdout.includes(readFileSync(key, "utf8").trim()));
});

test("部署收尾在缺少完整入口配置时调申请清单，不自动注册", () => {
  assert.match(DEPLOY, /entry-request\.mjs/);
  assert.match(DEPLOY, /公网入口申请信息（人工办理）/);
  assert.match(DEPLOY, /! knot_enabled KNOT_TUNNEL/);
});
