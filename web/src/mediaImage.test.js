import assert from "node:assert/strict";
import test from "node:test";
import { IMAGE_FAILED, IMAGE_LOADED, IMAGE_LOADING, imageStatusAfter, imageStatusFromCache, rowSettled } from "./mediaImage.js";

test("load 算画出来了，error 算加载失败", () => {
  assert.equal(imageStatusAfter("load"), IMAGE_LOADED);
  assert.equal(imageStatusAfter("error"), IMAGE_FAILED);
});

test("没有图或还没完成时停在占位", () => {
  assert.equal(imageStatusFromCache(null), IMAGE_LOADING);
  assert.equal(imageStatusFromCache(undefined), IMAGE_LOADING);
  assert.equal(imageStatusFromCache({ complete: false, naturalWidth: 0 }), IMAGE_LOADING);
  // complete 但宽度还没量出来，说明浏览器还在解图，也是占位。
  assert.equal(imageStatusFromCache({ complete: false, naturalWidth: 800 }), IMAGE_LOADING);
});

test("缓存里已经完成的图直接算画出来，解不出来的算失败", () => {
  assert.equal(imageStatusFromCache({ complete: true, naturalWidth: 800, naturalHeight: 600 }), IMAGE_LOADED);
  assert.equal(imageStatusFromCache({ complete: true, naturalWidth: 0, naturalHeight: 0 }), IMAGE_FAILED);
});

test("一行里的图都有结果了才展开", () => {
  const settled = new Set(["a", "b"]);
  assert.equal(rowSettled(["a", "b"], settled), true);
  // 一张还没到，整行继续收着，卡片上不会先露出一块空的图片区。
  assert.equal(rowSettled(["a", "c"], settled), false);
  // 空行没有「等」这回事。
  assert.equal(rowSettled([], settled), true);
});

test("加载失败的图也算有了结果，不会让整行一直收着", () => {
  assert.equal(rowSettled(["bad"], new Set(["bad"])), true);
});
