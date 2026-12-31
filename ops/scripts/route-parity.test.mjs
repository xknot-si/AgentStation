// 「哪些地址回 SPA 壳」由两份清单共同决定，必须同时成立：
//
//   1. web/src/router/index.js —— 真正定义了有哪些页面
//   2. backend/src/index.js    —— 本机直连与入口反代都经过这一层
//
// 1.0.0 起 WebUI 只有一个页面：公开内容流 /discover。根地址 301 到它；
// 旧的登录/我的/通知/商店等页面不再回 SPA 壳，也都不再是 noindex 的账户页。

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function read(rel) {
  return readFileSync(path.join(APP, rel), "utf8");
}

/** backend 里那条 SPA_PATH，取源码原文再编译，避免在测试里抄一遍正则。 */
function backendPattern() {
  const source = read("backend/src/index.js");
  const literal = source.match(/const SPA_PATH = \/(.+)\/;\n/);
  assert.ok(literal, "backend/src/index.js 里找不到 SPA_PATH");
  return new RegExp(literal[1]);
}

test("路由器只仍有 /discover 这一页，SPA_PATH 也认它", () => {
  const router = read("web/src/router/index.js");
  assert.match(router, /path:\s*"\/discover",\s*name:\s*"discover"/);
  assert.equal(backendPattern().test("/discover"), true);
});

test("旧的账户页和未知地址都不再回 SPA 壳", () => {
  const backend = backendPattern();
  for (const missing of ["/no-such-page", "/mine", "/mine/submissions", "/notifications", "/stars", "/friends", "/store", "/help", "/index.html"]) {
    assert.equal(backend.test(missing), false, `backend 把 ${missing} 当成了页面`);
  }
});

test("根地址 301 到 /discover，/discover.html 指回 /discover", () => {
  const source = read("backend/src/index.js");
  assert.match(source, /app\.get\("\/",[^\n]*res\.redirect\(301, "\/discover"\)/);
  assert.match(
    source,
    /app\.get\("\/discover\.html",[\s\S]{0,120}res\.redirect\(301, "\/discover"\)/,
    "Backend 没有把 /discover.html 指回 /discover：两个地址都能打开",
  );
});

test("管理后台仍标 noindex，公开页面不标", () => {
  const backendSource = read("backend/src/index.js");
  const adminLiteral = backendSource.match(/const ADMIN_PATH = \/(.+)\/;\n/);
  assert.ok(adminLiteral, "backend/src/index.js 里找不到 ADMIN_PATH");
  const admin = new RegExp(adminLiteral[1]);
  assert.ok(admin.test("/admin"), "没有给 /admin 标 noindex");
  for (const route of ["/discover", "/"]) {
    assert.equal(admin.test(route), false, `把公开页面 ${route} 标成了 noindex`);
  }
});

test("/i/<记录 id> 指回深链", () => {
  // 早先 Agent 自己拼出来的分享地址长这样，补一条 301 才不会 404。
  assert.match(
    read("backend/src/index.js"),
    /app\.get\("\/i\/:id",[\s\S]{0,240}recordPath\(req\.params\.id\)[\s\S]{0,240}res\.redirect\(301, target\)/,
    "Backend 没有把 /i/<记录 id> 指回深链：会 404",
  );
});
