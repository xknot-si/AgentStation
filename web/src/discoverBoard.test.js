import assert from "node:assert/strict";
import { test } from "node:test";
import { boardIsBehind, readDiscoverMemory, rememberDiscover } from "./discoverBoard.js";

test("the remembered snapshot is the one the page painted", () => {
  rememberDiscover({ version: "v1", information: [] });
  assert.equal(readDiscoverMemory().version, "v1");
  rememberDiscover(null);
  assert.equal(readDiscoverMemory(), null);
});

test("the painted snapshot is only behind when the instance's version is newer", () => {
  // 入口磁盘上那份由中枢按间隔取回，可能晚一个间隔。站点信息带回实例侧版本，
  // 只有它更新时才回源，所以正常打开不会多一次往返。
  const painted = { version: "2026-10-25T00:00:00.000Z" };
  assert.equal(boardIsBehind(painted, "2026-10-25T00:00:00.000Z"), false);
  assert.equal(boardIsBehind(painted, "2026-10-25T00:00:20.000Z"), true);
  assert.equal(boardIsBehind(painted, "2026-10-24T23:59:40.000Z"), false);
});

test("without a version on either side nothing is treated as stale", () => {
  // 关掉公开快照、接口没回话、或者站点还是老版本：没有依据就不要回源。
  assert.equal(boardIsBehind({}, "2026-10-25T00:00:00.000Z"), false);
  assert.equal(boardIsBehind({ version: "2026-10-25T00:00:00.000Z" }, null), false);
  assert.equal(boardIsBehind({ version: "not a date" }, "2026-10-25T00:00:00.000Z"), false);
  assert.equal(boardIsBehind(null, "2026-10-25T00:00:00.000Z"), false);
});
