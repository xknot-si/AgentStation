import { defineStore } from "pinia";

// 卡片底栏只做一件事：把这条记录交给分享弹窗。复制链接、保存长图和系统分享
// 都长在弹窗里，以后要加更多分享去向也只改弹窗，不再回头改卡片。
export const useCardActionsStore = defineStore("cardActions", {
  state: () => ({
    share: null,
  }),
  actions: {
    openShare(post) {
      this.share = post || null;
    },
    closeShare() {
      this.share = null;
    },
  },
});
