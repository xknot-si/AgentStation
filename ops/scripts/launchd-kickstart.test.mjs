import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SITE_CONFIG = fileURLToPath(new URL("./lib/site-config.sh", import.meta.url));

function install(runAtLoad) {
  const root = mkdtempSync(path.join(os.tmpdir(), "knot-launchd-kick-"));
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const log = path.join(root, "launchctl.log");
  const source = path.join(root, "unit.plist");
  mkdirSync(path.join(root, "sites", "demo"), { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    path.join(root, "sites", "demo", "site.env"),
    "KNOT_PUBLIC_ORIGIN=http://127.0.0.1:8080\n",
  );
  writeFileSync(
    source,
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0"><dict>',
      '<key>Label</key><string>__KNOT_LABEL__</string>',
      `<key>RunAtLoad</key><${runAtLoad ? "true" : "false"}/>`,
      "</dict></plist>",
      "",
    ].join("\n"),
  );
  const launchctl = path.join(bin, "launchctl");
  writeFileSync(
    launchctl,
    [
      "#!/bin/sh",
      'printf "%s\\n" "$*" >> "$KNOT_TEST_LAUNCHCTL_LOG"',
      'if [ "$1" = "print" ]; then exit 1; fi',
      "exit 0",
      "",
    ].join("\n"),
  );
  execFileSync("chmod", ["+x", launchctl]);
  execFileSync(
    "bash",
    [
      "-c",
      [
        "set -euo pipefail",
        `source "${SITE_CONFIG}"`,
        `knot_install_launchd "${source}" com.knot.demo.quiet`,
      ].join("\n"),
    ],
    {
      env: {
        ...process.env,
        HOME: home,
        KNOT_DEPLOY_ROOT: root,
        KNOT_SITE: "demo",
        KNOT_INSTANCE: "demo",
        KNOT_TEST_LAUNCHCTL_LOG: log,
        PATH: `${bin}:${process.env.PATH}`,
      },
      encoding: "utf8",
    },
  );
  return readFileSync(log, "utf8");
}

test("安装 RunAtLoad=false 的单元时，部署不会顺手把备份/巡检立即唤醒", () => {
  const log = install(false);
  assert.match(log, /bootstrap/);
  assert.doesNotMatch(log, /^kickstart/m);
});

test("安装 RunAtLoad=true 的常驻单元时仍会立即启动", () => {
  assert.match(install(true), /^kickstart -k/m);
});
