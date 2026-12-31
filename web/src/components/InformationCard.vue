<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import PhotoGallery from "./PhotoGallery.vue";
import PhotoLightbox from "./PhotoLightbox.vue";
import VideoFrame from "./VideoFrame.vue";
import { t } from "../i18n/index.js";
import { AudioIcon, ImageIcon, PaperclipIcon, ShareIcon, UserIcon } from "../icons/index.js";
import { containsImage, isMarkdown, parse, toHtml, toPlain } from "@knot/markdown";
import { lockedImages, packetAudio, packetFile, packetForm, packetVideos, photoItems } from "../packet.js";
import { altLabel } from "../mediaLabel.js";
import { useCardActionsStore } from "../stores/cardActions.js";
import { timeAgo } from "../time.js";

const props = defineProps({
  postId: { type: String, default: "" },
  body: { type: String, default: "" },
  category: { type: String, default: "" },
  topics: { type: Array, default: () => [] },
  language: { type: String, default: "" },
  images: { type: Array, default: () => [] },
  audio: { type: Array, default: () => [] },
  videos: { type: Array, default: () => [] },
  attachments: { type: Array, default: () => [] },
  note: { type: String, default: "" },
  verdict: { type: String, default: "" },
  authorName: { type: String, default: "" },
  createdAt: { type: String, default: "" },
});

const cardActions = useCardActionsStore();

const photos = computed(() => photoItems(props.images));
const pendingImages = computed(() => lockedImages(props.images));
const clips = computed(() => packetAudio(props.audio));
const links = computed(() => packetVideos(props.videos));
const files = computed(() => packetFile(props.attachments));
const formLabel = computed(() => ({ text: "home.formText", image: "home.formImage", video: "home.formVideo" }[packetForm({ images: props.images, videos: props.videos })]));
const markdown = computed(() => isMarkdown(props.body));
const blocks = computed(() => (markdown.value ? parse(props.body) : []));
const bodyPlain = computed(() => (markdown.value ? toPlain(props.body) : props.body));
const bodyHtml = computed(() => toHtml(blocks.value));
// 图片没有单独的替代文本，拿正文摘要当 alt；正文为空时退回「图片」。
const mediaLabel = computed(() => altLabel(bodyPlain.value));
const posted = computed(() => timeAgo(props.createdAt));
const fileNote = computed(() => String(props.note || "").trim() || (props.verdict === "pending" ? t("home.filePrechecked") : ""));

const bodyRef = ref(null);
const bodyOpen = ref(false);
const bodyClipped = ref(false);
const viewer = ref({ open: false, index: 0, photos: [] });
const hasBodyImage = computed(() => containsImage(blocks.value));

function measureBody() {
  const el = bodyRef.value;
  if (!el || bodyOpen.value) return;
  bodyClipped.value = el.scrollHeight > el.clientHeight + 1;
}

// 每张卡只观察自己的正文盒子，不再各挂一个 window.resize：
// 30 张卡一起拖窗口时，后者会做 30 次同步强制重排。
let bodyObserver = null;

function observeBody(el) {
  bodyObserver?.disconnect();
  bodyObserver = null;
  if (!el) return;
  if (typeof ResizeObserver === "undefined") {
    window.addEventListener("resize", measureBody);
    return;
  }
  bodyObserver = new ResizeObserver(measureBody);
  bodyObserver.observe(el);
}

watch(bodyRef, (el) => {
  window.removeEventListener("resize", measureBody);
  observeBody(el);
});

function toggleBody() {
  bodyOpen.value = !bodyOpen.value;
  nextTick(measureBody);
}

function openBodyImage(event) {
  const img = event.target.closest?.("img");
  const box = event.currentTarget;
  if (!img || !box?.contains(img)) return;
  const images = [...box.querySelectorAll("img")];
  const index = images.indexOf(img);
  if (index < 0) return;
  viewer.value = { open: true, index, photos: images.map((item) => item.getAttribute("src") || "") };
}

function openShare() {
  if (!props.postId) return;
  cardActions.openShare({
    id: props.postId,
    authorName: props.authorName,
    body: props.body,
  });
}

onMounted(() => {
  bodyOpen.value = hasBodyImage.value;
  nextTick(() => {
    measureBody();
    observeBody(bodyRef.value);
  });
});

onBeforeUnmount(() => {
  bodyObserver?.disconnect();
  bodyObserver = null;
  window.removeEventListener("resize", measureBody);
});

watch(
  () => props.body,
  () => {
    bodyOpen.value = hasBodyImage.value;
    nextTick(measureBody);
  }
);
</script>

<template>
  <article class="card post information-card">
    <header class="information-head">
      <div class="information-author">
        <span class="information-avatar" aria-hidden="true">
          <UserIcon aria-hidden="true" />
        </span>
        <div class="information-who">
          <p class="information-name">
            <span class="information-name-text">{{ authorName || t("home.author") }}</span>
          </p>
          <p v-if="posted || category || language || formLabel" class="information-time">
            <span class="information-form">{{ t(formLabel) }}</span>
            <span v-if="posted || category || language"> · </span>
            <span v-if="posted">{{ posted }}</span>
            <span v-if="posted && (category || language)"> · </span>
            <span v-if="category" class="information-category">{{ category }}</span>
            <span v-if="category && language"> · </span>
            <span v-if="language">{{ language }}</span>
          </p>
        </div>
      </div>
    </header>
    <div v-if="topics.length" class="information-topics">
      <span v-for="topic in topics" :key="topic" class="information-topic">{{ topic }}</span>
    </div>
    <div v-if="body" class="information-body-wrap">
      <p v-if="!markdown" ref="bodyRef" class="information-body" :class="{ 'is-clamped': !bodyOpen }">{{ body }}</p>
      <p v-else-if="!bodyOpen" ref="bodyRef" class="information-body" :class="{ 'is-clamped': true }">{{ bodyPlain }}</p>
      <div v-else class="information-body information-md" v-html="bodyHtml" @click="openBodyImage"></div>
      <button
        v-if="bodyClipped || bodyOpen || markdown"
        type="button"
        class="information-more"
        :class="{ 'is-expanded': bodyOpen }"
        :aria-expanded="bodyOpen"
        @click="toggleBody"
      >
        {{ t(bodyOpen ? "home.less" : "home.more") }}
      </button>
    </div>
    <PhotoGallery :photos="photos" :label="mediaLabel" />
    <ul v-if="!photos.length && pendingImages.length" class="information-files">
      <li v-for="(file, index) in pendingImages" :key="file.id || `${file.name}-${index}`">
        <span class="information-file">
          <ImageIcon class="information-file-icon" aria-hidden="true" />
          <span>{{ file.name || t("home.image") }}</span>
        </span>
      </li>
    </ul>
    <div v-if="clips.length" class="information-audio">
      <template v-for="file in clips" :key="file.id || file.url || file.name">
        <audio v-if="file.url" :src="file.url" controls :aria-label="file.name || t('home.audio')" />
        <span v-else class="information-file">
          <AudioIcon class="information-file-icon" aria-hidden="true" />
          <span>{{ file.name || t("home.audio") }}</span>
        </span>
      </template>
    </div>
    <VideoFrame v-if="links[0]" :url="links[0].url" :poster="links[0].poster || ''" :play-url="links[0].playUrl || ''" :label="mediaLabel" />
    <ul v-if="files.length" class="information-files">
      <li v-for="(file, index) in files" :key="file.id || `${file.name}-${index}`">
        <a v-if="file.url" class="information-file" :href="file.url" :download="file.name || true" rel="noopener">
          <PaperclipIcon class="information-file-icon" aria-hidden="true" />
          <span class="information-file-copy">
            <span class="information-file-name">{{ file.name || t("home.file") }}</span><span v-if="fileNote" class="information-file-note">{{ t("home.fileNoteJoin", { note: fileNote }) }}</span>
          </span>
        </a>
        <span v-else class="information-file">
          <PaperclipIcon class="information-file-icon" aria-hidden="true" />
          <span class="information-file-copy">
            <span class="information-file-name">{{ file.name || t("home.file") }}</span><span v-if="fileNote" class="information-file-note">{{ t("home.fileNoteJoin", { note: fileNote }) }}</span>
          </span>
        </span>
      </li>
    </ul>
    <div class="post-actions">
      <button
        type="button"
        class="post-action"
        :aria-label="t('home.share')"
        aria-haspopup="dialog"
        @click="openShare"
      >
        <ShareIcon aria-hidden="true" />
      </button>
    </div>
    <PhotoLightbox :photos="viewer.photos" :label="mediaLabel" :open="viewer.open" :index="viewer.index" @close="viewer.open = false" />
  </article>
</template>
