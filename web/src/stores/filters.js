import { defineStore } from "pinia";

// 左侧栏的「标签」来自公开快照的 facets（或 /api/web/facets）。这里只放候选项；
// 当前选中了哪个维度由 URL 查询串表达，刷新和分享后仍然成立。
export const useFilterStore = defineStore("filters", {
  state: () => ({
    categories: [],
    topics: [],
  }),
  actions: {
    setFacets(data) {
      if (!data || typeof data !== "object") return;
      if (Array.isArray(data.categories)) {
        this.categories = [...new Set(data.categories.filter((value) => typeof value === "string" && value.trim()))];
      }
      if (Array.isArray(data.topics)) {
        this.topics = [...new Set(data.topics.filter((value) => typeof value === "string" && value.trim()))];
      }
    },
  },
});
