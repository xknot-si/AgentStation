import { createRouter, createWebHistory } from "vue-router";

// WebUI 只有一个页面：公开内容流。根地址和旧书签（包括已经删掉的页面地址）
// 都回到这里；没有任何需要会话才能看的页面。
const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: "/", redirect: "/discover" },
    { path: "/discover", name: "discover", component: () => import("../views/DiscoverView.vue") },
    { path: "/:pathMatch(.*)*", redirect: "/discover" },
  ],
});

export default router;
