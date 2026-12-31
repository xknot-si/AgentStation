// 隧道看门狗：什么时候不动、什么时候踢一脚、踢完还不行说什么。
//
// 用真的 bash 跑 watch-tunnel.sh，只把 curl / launchctl / sleep 换成假的：
// 判定写在 shell 里，用 JS 复刻一遍测不出两边是否一致。这台机器上真的
// LaunchAgents 与真的入口都不会被碰到（HOME 与 KNOT_DEPLOY_ROOT 都在临时目录）。

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./watch-tunnel.sh", import.meta.url));

function tmp(prefix) {
  return realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
}

// 假命令：curl 按「本机 / 公网」两个方向分别返回通或不通，launchctl 只记一笔，
// sleep 立即返回（脚本重启后要等 10 秒再复探，测试不该真的等）。
function makeShims() {
  const bin = tmp("knot-watch-bin-");
  const ctrl = tmp("knot-watch-ctrl-");
  const calls = path.join(ctrl, "calls.log");
  writeFileSync(calls, "");

  writeFileSync(
    path.join(bin, "curl"),
    `#!/bin/sh
url=""
for arg in "$@"; do
  case "$arg" in http*) url="$arg" ;; esac
done
printf 'curl %s\\n' "$url" >> "$CALLS"
case "$url" in
  *127.0.0.1:8099*) [ -f "$CTRL/local_down" ] && exit 22 ;;
  *) [ -f "$CTRL/public_down" ] && exit 22 ;;
esac
printf '{"ok":true,"service":"knot-backend"}'
`,
    { mode: 0o755 },
  );
  writeFileSync(path.join(bin, "launchctl"), `#!/bin/sh\nprintf 'launchctl %s\\n' "$*" >> "$CALLS"\n`, {
    mode: 0o755,
  });
  writeFileSync(path.join(bin, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  return { bin, ctrl, calls };
}

function makeRoot({ origin = "https://demo.xknot.si", tunnel = true } = {}) {
  const root = tmp("knot-watch-root-");
  const site = path.join(root, "sites", "demo");
  mkdirSync(site, { recursive: true });
  writeFileSync(
    path.join(site, "site.env"),
    `KNOT_INSTANCE="demo"\nKNOT_PUBLIC_ORIGIN="${origin}"\nKNOT_PORT=8099\n`,
    { mode: 0o600 },
  );
  if (tunnel) {
    writeFileSync(
      path.join(site, "tunnel.env"),
      "KNOT_TUNNEL=1\nKNOT_TUNNEL_SSH=knot-tunnel-demo@192.0.2.10\nKNOT_TUNNEL_LOCAL_PORT=8099\nKNOT_TUNNEL_REMOTE_PORT=18080\n",
      { mode: 0o600 },
    );
  }
  return { root, site };
}

function run({ root, site, shims, extraEnv = {} }) {
  return spawnSync("bash", [SCRIPT], {
    env: {
      ...process.env,
      HOME: path.join(root, "home"),
      PATH: `${shims.bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
      KNOT_SITE_FILE: path.join(site, "site.env"),
      KNOT_DEPLOY_ROOT: root,
      CALLS: shims.calls,
      CTRL: shims.ctrl,
      ...extraEnv,
    },
    encoding: "utf8",
  });
}

function setDown(shims, { local = false, public: isPublic = false }) {
  const flag = (name, on) => {
    const file = path.join(shims.ctrl, name);
    if (on) writeFileSync(file, "");
    else if (existsSync(file)) spawnSync("rm", ["-f", file]);
  };
  flag("local_down", local);
  flag("public_down", isPublic);
}

const calls = (shims) => readFileSync(shims.calls, "utf8");
const stateOf = (root) => {
  const file = path.join(root, "var", "run", "tunnel-watch.state");
  return existsSync(file) ? readFileSync(file, "utf8") : "";
};

test("watchdog: 没有隧道时不探测，也不碰 launchctl", () => {
  const { root, site } = makeRoot({ tunnel: false });
  const shims = makeShims();
  const result = run({ root, site, shims });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /不看看门狗/);
  assert.equal(calls(shims), "");
});

test("watchdog: 对外地址是回环时不探——那是本机直连，不看门狗", () => {
  const { root, site } = makeRoot({ origin: "http://127.0.0.1:8099" });
  const shims = makeShims();
  const result = run({ root, site, shims });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /不经过入口/);
  assert.equal(calls(shims), "");
});

test("watchdog: 入口正常就把失败计数清零，不动隧道", () => {
  const { root, site } = makeRoot();
  const shims = makeShims();
  mkdirSync(path.join(root, "var", "run"), { recursive: true });
  writeFileSync(path.join(root, "var", "run", "tunnel-watch.state"), "failures=2\nlast_restart=0\n");
  setDown(shims, {});
  const result = run({ root, site, shims });
  assert.equal(result.status, 0, result.stderr);
  assert.match(calls(shims), /curl https:\/\/demo\.xknot\.si\/api\/health/);
  assert.doesNotMatch(calls(shims), /launchctl/);
  assert.match(stateOf(root), /failures=0/);
});

test("watchdog: 连续三次失败才重启隧道，单位是 com.knot.<实例>.entry-tunnel", () => {
  const { root, site } = makeRoot();
  const shims = makeShims();
  setDown(shims, { public: true });

  const first = run({ root, site, shims });
  assert.match(first.stdout, /第 1\/3 次/);
  assert.doesNotMatch(calls(shims), /launchctl/);

  const second = run({ root, site, shims });
  assert.match(second.stdout, /第 2\/3 次/);
  assert.doesNotMatch(calls(shims), /launchctl/);

  const third = run({ root, site, shims });
  assert.match(calls(shims), /launchctl kickstart -k gui\/\d+\/com\.knot\.demo\.entry-tunnel/);
  // 重启成功一次就记下时间：失败计清零、冷却起点落下。
  assert.match(stateOf(root), /failures=0/);
  assert.match(stateOf(root), /last_restart=[1-9]\d*/);
  // 复探仍然失败时要留下证据，而不是安静地结束。
  assert.match(third.stderr, /重启后仍不通/);
});

test("watchdog: 刚重启过就不重复踢，冷却窗口内只观察", () => {
  const { root, site } = makeRoot();
  const shims = makeShims();
  setDown(shims, { public: true });
  mkdirSync(path.join(root, "var", "run"), { recursive: true });
  // 模拟「三分钟前刚重启过、入口还不通」。
  writeFileSync(path.join(root, "var", "run", "tunnel-watch.state"), `failures=2\nlast_restart=${Math.floor(Date.now() / 1000) - 60}\n`);

  const result = run({ root, site, shims });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /等冷却结束/);
  assert.doesNotMatch(calls(shims), /launchctl/);
});

test("watchdog: 本机 Backend 也不通时不重启隧道，把原因还给它", () => {
  const { root, site } = makeRoot();
  const shims = makeShims();
  setDown(shims, { public: true, local: true });

  for (let i = 0; i < 3; i += 1) {
    const result = run({ root, site, shims });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /本机 Backend 也不通/);
  }
  assert.doesNotMatch(calls(shims), /launchctl/);
});

test("watchdog: 重启后仍失败且日志报端口占用时，指向入口那侧的旧会话", () => {
  const { root, site } = makeRoot();
  const shims = makeShims();
  setDown(shims, { public: true });
  mkdirSync(path.join(root, "var", "log"), { recursive: true });
  writeFileSync(
    path.join(root, "var", "log", "entry-tunnel.err.log"),
    "Error: remote port forwarding failed for listen port 18080\n",
  );
  mkdirSync(path.join(root, "var", "run"), { recursive: true });
  writeFileSync(path.join(root, "var", "run", "tunnel-watch.state"), "failures=2\nlast_restart=0\n");

  const result = run({ root, site, shims });
  assert.match(calls(shims), /launchctl kickstart/);
  assert.match(result.stderr, /remote port forwarding failed/);
  assert.match(result.stderr, /占着回源端口 18080/);
});
