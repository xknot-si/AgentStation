// 卡片里的一张图只有三种状态：还没画出来、已经画出来、加载失败。
// 状态怎么切集中在这里，组件只管按状态决定画图、画占位图标，还是什么都不画。
export const IMAGE_LOADING = "loading";
export const IMAGE_LOADED = "loaded";
export const IMAGE_FAILED = "failed";

// load / error 事件只报告这一次的结果。
export function imageStatusAfter(outcome) {
  return outcome === "error" ? IMAGE_FAILED : IMAGE_LOADED;
}

// 缓存里的图可能在监听挂上之前就已经完成，`load` 不会再触发：
// 挂载后补判一次，否则已经有的图会被当成还在加载。
// 完成但 naturalWidth 为 0，说明浏览器连图头都没解出来，按失败算。
export function imageStatusFromCache(img) {
  if (!img || !img.complete) return IMAGE_LOADING;
  return img.naturalWidth > 0 ? IMAGE_LOADED : IMAGE_FAILED;
}

// 图片行能不能展开：这一行的图都得有结果，成功失败都算——
// 失败的格子里放占位图标，不能让整行一直收着。
export function rowSettled(urls, settled) {
  return urls.every((url) => settled.has(url));
}
