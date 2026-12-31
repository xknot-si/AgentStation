<script setup>
import { computed, ref } from "vue";
import { CheckIcon, CloseIcon, CopyIcon, LongImageIcon, ShareIcon } from "../icons/index.js";
import { t } from "../i18n/index.js";
import { downloadShare } from "../api.js";
import { cardShareUrl, copyCardLink } from "../share.js";
import { useCardDialog } from "../composers/cardDialog.js";
import { useCardActionsStore } from "../stores/cardActions.js";
import { splitStory } from "../story.js";

// 分享弹窗：卡片只负责把这条记录交出来，之后加多少种分享去向都长在这里。
// 标题和摘要先摆出读者要分享的那篇文章，去向排成三格入口。
const store = useCardActionsStore();
const copied = ref(false);
const imageState = ref("");
const error = ref("");
// 剪贴板被浏览器拒掉时，把链接露出来让人手动选中，否则用户拿不到东西。
const showLink = ref(false);
let copyTimer = 0;

const post = computed(() => store.share);
const origin = typeof window !== "undefined" ? window.location.origin : "";
const url = computed(() => (post.value?.id ? cardShareUrl(post.value.id, origin) : ""));
const story = computed(() => splitStory(String(post.value?.body || "")));
const shareTitle = computed(() => (story.value.showTitle ? story.value.title : ""));
const preview = computed(() => {
  const text = story.value.previewText.replace(/\s+/g, " ").trim();
  return text.length > 90 ? `${text.slice(0, 90)}…` : text;
});
// 系统分享只在支持 Web Share 的浏览器上出现，其它地方留复制链接。
const canNativeShare = typeof navigator !== "undefined" && typeof navigator.share === "function";

const { dialog, closeDialog, onBackdrop } = useCardDialog(() => store.share, { onOpen: reset });

function reset() {
  clearTimeout(copyTimer);
  copyTimer = 0;
  copied.value = false;
  imageState.value = "";
  error.value = "";
  showLink.value = false;
}

function close() {
  closeDialog();
  store.closeShare();
}

async function copyLink() {
  if (!post.value?.id) return;
  error.value = "";
  const result = await copyCardLink(post.value.id, origin);
  if (!result.copied) {
    // 复制失败时把地址露出来让人手动选中，别让按钮按下去什么都不发生。
    showLink.value = true;
    error.value = t("home.shareLinkManual");
    return;
  }
  copied.value = true;
  showLink.value = false;
  clearTimeout(copyTimer);
  copyTimer = setTimeout(() => {
    copied.value = false;
  }, 2000);
}

async function saveImage() {
  if (!post.value?.id || imageState.value === "saving") return;
  error.value = "";
  imageState.value = "saving";
  try {
    await downloadShare(post.value.id);
    imageState.value = "done";
  } catch {
    imageState.value = "";
    error.value = t("home.shareImageFailed");
  }
}

async function shareSystem() {
  if (!url.value) return;
  error.value = "";
  try {
    await navigator.share({ title: document.title || t("home.shareTitle"), text: preview.value, url: url.value });
  } catch (err) {
    // 用户自己取消不算失败。
    if (err?.name !== "AbortError") error.value = t("home.shareSystemFailed");
  }
}
</script>

<template>
  <dialog
    ref="dialog"
    class="dialog share-dialog"
    aria-labelledby="card-share-title"
    @cancel.prevent="close"
    @click="onBackdrop"
  >
    <header class="dialog-head">
      <h2 id="card-share-title" class="dialog-title">{{ t("home.shareTitle") }}</h2>
      <button type="button" class="icon-btn" :aria-label="t('home.shareClose')" @click="close">
        <CloseIcon aria-hidden="true" />
      </button>
    </header>
    <div v-if="shareTitle || preview" class="share-preview">
      <p v-if="shareTitle" class="share-preview-title">{{ shareTitle }}</p>
      <p v-if="preview" class="share-preview-text">{{ preview }}</p>
    </div>
    <div class="share-actions" :class="{ 'is-two': !canNativeShare }">
      <button type="button" class="share-action" :class="{ 'is-done': copied }" @click="copyLink">
        <CheckIcon v-if="copied" aria-hidden="true" />
        <CopyIcon v-else aria-hidden="true" />
        <span class="share-action-label" aria-live="polite">{{ copied ? t("home.shareLinkCopied") : t("home.shareCopyLink") }}</span>
      </button>
      <button
        type="button"
        class="share-action"
        :class="{ 'is-done': imageState === 'done' }"
        :disabled="imageState === 'saving'"
        @click="saveImage"
      >
        <CheckIcon v-if="imageState === 'done'" aria-hidden="true" />
        <LongImageIcon v-else aria-hidden="true" />
        <span class="share-action-label">{{ imageState === "done" ? t("home.shareImageDone") : t("home.shareSaveImage") }}</span>
      </button>
      <button v-if="canNativeShare" type="button" class="share-action" @click="shareSystem">
        <ShareIcon aria-hidden="true" />
        <span class="share-action-label">{{ t("home.shareSystem") }}</span>
      </button>
    </div>
    <p v-if="showLink" class="manual-link">{{ url }}</p>
    <p v-if="error" class="dialog-error" role="alert">{{ error }}</p>
  </dialog>
</template>
