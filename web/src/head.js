// 页面在 <head> 里对外声明的两件事：标题与规范地址。
//
// 抽成纯函数是因为它是「爬虫读到什么」的一部分，而这个仓库的单测跑在 node 里，
// 挂不了 DOM。组件只负责把结果写进去，规则留在这里可以逐条断言。
//
// SPA 内跳转不会重新取 HTML。站内导航之后，head 也要跟着换成当前地址。

/** WebUI 只有一页：公开内容流。没列进来的路由用站点名。 */
export const PAGE_TITLE_KEYS = {
  discover: "discover.pageTitle",
};

/** 「站点名 · 页面名」；页面没有名字时只留站点名。 */
export function pageTitle({ routeName, siteName, t }) {
  const key = PAGE_TITLE_KEYS[routeName];
  return key ? `${siteName} · ${t(key)}` : siteName;
}

/** 单篇文章的标题：文章名在前，站点名在后。 */
export function postPageTitle({ siteName, title }) {
  const postTitle = String(title || "").trim();
  const site = String(siteName || "").trim();
  if (!postTitle) return site;
  return site ? `${postTitle} · ${site}` : postTitle;
}

/** 规范地址只留路径：查询串与尾斜杠都不进 canonical，根地址仍写成一个 /。 */
export function canonicalPath(routePath, query = {}) {
  const value = String(routePath || "/");
  const trimmed = value.replace(/\/+$/, "");
  const pathname = trimmed === "" ? "/" : trimmed;
  const post = typeof query?.post === "string" ? query.post.trim() : "";
  // 文章深链的唯一身份在查询串里：过滤条件不改变规范地址，但 post 必须保留。
  return pathname === "/discover" && post ? `/discover?post=${encodeURIComponent(post)}` : pathname;
}

/** 绝对地址：入口生成的 canonical 带域名，客户端更新时必须用同一个域名。 */
export function canonicalUrl(origin, routePath, query) {
  return `${String(origin || "").replace(/\/+$/, "")}${canonicalPath(routePath, query)}`;
}
