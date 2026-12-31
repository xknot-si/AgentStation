<script setup>
import { computed, onMounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import PhotoGallery from "./PhotoGallery.vue";
import PhotoLightbox from "./PhotoLightbox.vue";
import VideoFrame from "./VideoFrame.vue";
import { t } from "../i18n/index.js";
import { AudioIcon, ChevronDownIcon, ImageIcon, LanguageIcon, PaperclipIcon, ShareIcon } from "../icons/index.js";
import { containsImage, toHtml } from "@knot/markdown";
import { lockedImages, packetAudio, packetFile, packetForm, packetVideos, photoItems } from "../packet.js";
import { altLabel } from "../mediaLabel.js";
import { splitStory } from "../story.js";
import { needsTranslation, translationKey } from "../translation.js";
import { useLocaleStore } from "../stores/locale.js";
import { useSiteStore } from "../stores/site.js";
import { useTranslationsStore } from "../stores/translations.js";
import { useCardActionsStore } from "../stores/cardActions.js";
import { timeAgo } from "../time.js";

const props = defineProps({
  postId: { type: String, default: "" },
  body: { type: String, default: "" },
  category: { type: String, default: "" },
  topics: { type: Array, default: () => [] },
  language: { type: String, default: "" },
  sourceLanguage: { type: String, default: "" },
  sourceHash: { type: String, default: "" },
  images: { type: Array, default: () => [] },
  audio: { type: Array, default: () => [] },
  videos: { type: Array, default: () => [] },
  attachments: { type: Array, default: () => [] },
  note: { type: String, default: "" },
  verdict: { type: String, default: "" },
  authorName: { type: String, default: "" },
  createdAt: { type: String, default: "" },
});

const route = useRoute();
const router = useRouter();
const cardActions = useCardActionsStore();
const locale = useLocaleStore();
const site = useSiteStore();
const translations = useTranslationsStore();

const story = computed(() => splitStory(props.body));
// 预览只展示文字；展开后才使用带排版的 Markdown。
const previewText = computed(() => story.value.previewText.replace(/\s+/g, " ").trim());
const photos = computed(() => photoItems(props.images));
const pendingImages = computed(() => lockedImages(props.images));
const clips = computed(() => packetAudio(props.audio));
const links = computed(() => packetVideos(props.videos));
const files = computed(() => packetFile(props.attachments));
const formLabel = computed(() => ({ text: "home.formText", image: "home.formImage", video: "home.formVideo" }[packetForm({ images: props.images, videos: props.videos })]));
const mediaLabel = computed(() => altLabel(story.value.plain));
const posted = computed(() => timeAgo(props.createdAt));
const fileNote = computed(() => String(props.note || "").trim() || (props.verdict === "pending" ? t("home.filePrechecked") : ""));
const hasBodyImage = computed(() => containsImage(story.value.contentBlocks));
const hasMedia = computed(() => photos.value.length > 0 || Boolean(links.value[0]));
const bodyHtml = computed(() => toHtml(story.value.contentBlocks));
const titleId = computed(() => `dispatch-title-${props.postId || "item"}`);
const bodyId = computed(() => `dispatch-body-${props.postId || "item"}`);

const activeCategory = computed(() => String(route.query.category || "").trim());
const activeTopic = computed(() => String(route.query.topic || "").trim());

const bodyOpen = ref(false);
const translationOpen = ref(false);
const viewer = ref({ open: false, index: 0, photos: [] });

const targetLanguage = computed(() => locale.current);
const canTranslate = computed(() =>
  Boolean(
    site.translationEnabled &&
      props.postId &&
      props.sourceHash &&
      story.value.hasContent &&
      needsTranslation(props.sourceLanguage, targetLanguage.value)
  )
);
const translationCacheKey = computed(() =>
  canTranslate.value ? translationKey(props.postId, targetLanguage.value, props.sourceHash) : ""
);
const translationEntry = computed(() =>
  translationCacheKey.value ? translations.entries[translationCacheKey.value] || null : null
);
const translationStatus = computed(() => translationEntry.value?.status || "none");
const translationBody = computed(() => (translationStatus.value === "ready" ? String(translationEntry.value?.body || "") : ""));
const translationStory = computed(() => splitStory(translationBody.value));
const translationPreview = computed(() => translationStory.value.previewText.replace(/\s+/g, " ").trim());
const translationHtml = computed(() => toHtml(translationStory.value.contentBlocks));
const translationReady = computed(() => translationStatus.value === "ready" && translationStory.value.hasContent);
const translationLabel = computed(() => t("home.aiTranslation", { language: t(`locale.${targetLanguage.value}`) }));
const translationSectionId = computed(() => `dispatch-translation-${props.postId || "item"}`);
const translationButtonLabel = computed(() => {
  if (translationStatus.value === "pending") return t("home.translating");
  if (translationStatus.value === "failed") return t("home.retryTranslation");
  if (translationStatus.value === "ready") return translationOpen.value ? t("home.hideTranslation") : t("home.showTranslation");
  return t("home.translate");
});

function pushFilter(next) {
  router.push({ name: "discover", query: next });
}

function chooseCategory(value) {
  const query = { ...route.query };
  if (activeCategory.value === value) delete query.category;
  else query.category = value;
  pushFilter(query);
}

function toggleTopic(value) {
  const query = { ...route.query };
  if (activeTopic.value === value) delete query.topic;
  else query.topic = value;
  pushFilter(query);
}

function toggleBody() {
  bodyOpen.value = !bodyOpen.value;
}

function toggleTranslation() {
  if (!canTranslate.value || !props.postId) return;
  if (translationStatus.value === "pending" || translationStatus.value === "not_needed") return;
  if (translationStatus.value === "ready") {
    translationOpen.value = !translationOpen.value;
    return;
  }
  translationOpen.value = true;
  void translations.ensure(props.postId, targetLanguage.value, props.sourceHash);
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

// 正文里带图时默认展开，否则整张图会被折叠在「阅读全文」后面。
onMounted(() => {
  bodyOpen.value = hasBodyImage.value;
});

watch(
  () => props.body,
  () => {
    bodyOpen.value = hasBodyImage.value;
  }
);

watch([targetLanguage, () => props.sourceHash, () => props.postId], () => {
  translationOpen.value = false;
});
</script>

<template>
  <article
    class="dispatch"
    :class="{ 'has-media': hasMedia, 'dispatch--note': !story.showTitle, 'is-expanded': bodyOpen }"
    :aria-labelledby="story.showTitle ? titleId : undefined"
  >
    <div class="dispatch-text">
      <div class="dispatch-kicker">
        <span class="byline-mark" aria-hidden="true"></span>
        <span class="byline-author">{{ authorName || t("home.author") }}</span>
        <template v-if="posted">
          <span class="meta-sep" aria-hidden="true">/</span>
          <span class="meta-time">{{ posted }}</span>
        </template>
        <template v-if="category">
          <span class="meta-sep" aria-hidden="true">/</span>
          <button
            type="button"
            class="meta-category"
            :aria-pressed="activeCategory === category"
            :title="`${t('index.sections')}: ${category}`"
            @click="chooseCategory(category)"
          >
            {{ category }}
          </button>
        </template>
        <template v-if="language">
          <span class="meta-sep" aria-hidden="true">/</span>
          <span class="meta-language">{{ language }}</span>
        </template>
        <span class="meta-form">{{ t(formLabel) }}</span>
      </div>

      <h2 v-if="story.showTitle" :id="titleId" class="dispatch-title" :title="story.title">{{ story.title }}</h2>

      <div :id="bodyId" class="dispatch-body">
        <div v-if="previewText" class="dispatch-preview">
          <p class="dispatch-excerpt">{{ previewText }}</p>
        </div>
        <p v-if="bodyOpen && !story.markdown" class="dispatch-full">{{ body }}</p>
        <div
          v-if="bodyOpen && story.markdown"
          class="dispatch-full markdown-body"
          v-html="bodyHtml"
          @click="openBodyImage"
        ></div>

        <section
          v-if="translationOpen && canTranslate"
          :id="translationSectionId"
          class="dispatch-translation"
          :lang="targetLanguage"
          :aria-label="translationLabel"
        >
          <div class="dispatch-translation-head">
            <span class="dispatch-translation-label">{{ translationLabel }}</span>
          </div>
          <template v-if="translationReady">
            <h3 v-if="translationStory.showTitle" class="dispatch-translation-title" :title="translationStory.title">
              {{ translationStory.title }}
            </h3>
            <div v-if="translationPreview" class="dispatch-preview">
              <p class="dispatch-excerpt">{{ translationPreview }}</p>
            </div>
            <p v-if="bodyOpen && !translationStory.markdown" class="dispatch-full">{{ translationBody }}</p>
            <div
              v-if="bodyOpen && translationStory.markdown"
              class="dispatch-full markdown-body"
              v-html="translationHtml"
              @click="openBodyImage"
            ></div>
          </template>
          <p v-else-if="translationStatus === 'pending'" class="dispatch-translation-status" role="status">
            {{ t("home.translating") }}
          </p>
          <p v-else class="dispatch-translation-status" role="status">{{ t("home.translationFailed") }}</p>
        </section>
      </div>

      <div v-if="story.hasContent" class="dispatch-actions">
        <button
          type="button"
          class="dispatch-read"
          :aria-expanded="bodyOpen"
          :aria-controls="bodyId"
          @click="toggleBody"
        >
          <span>{{ t(bodyOpen ? "home.collapse" : "home.read") }}</span>
          <ChevronDownIcon class="icon" aria-hidden="true" />
        </button>
        <button
          v-if="canTranslate"
          type="button"
          class="dispatch-translate"
          :class="{ 'is-open': translationOpen && translationReady }"
          :disabled="translationStatus === 'pending'"
          :aria-expanded="translationOpen && translationReady"
          :aria-controls="translationSectionId"
          :aria-busy="translationStatus === 'pending'"
          @click="toggleTranslation"
        >
          <LanguageIcon class="icon" aria-hidden="true" />
          <span>{{ translationButtonLabel }}</span>
        </button>
      </div>
    </div>

    <div v-if="photos.length" class="dispatch-media">
      <PhotoGallery :photos="photos" :label="mediaLabel" />
    </div>
    <ul v-if="!photos.length && pendingImages.length" class="dispatch-files file-list">
      <li v-for="(file, index) in pendingImages" :key="file.id || `${file.name}-${index}`" class="file-item">
        <span class="file-line">
          <ImageIcon class="file-icon" aria-hidden="true" />
          <span class="file-copy">
            <span class="file-name">{{ file.name || t("home.image") }}</span>
          </span>
        </span>
      </li>
    </ul>

    <div v-if="clips.length" class="dispatch-audio">
      <template v-for="file in clips" :key="file.id || file.url || file.name">
        <audio v-if="file.url" :src="file.url" controls :aria-label="file.name || t('home.audio')" />
        <p v-else class="dispatch-audio-missing">
          <AudioIcon class="icon" aria-hidden="true" />
          <span>{{ file.name || t("home.audio") }}</span>
        </p>
      </template>
    </div>

    <div v-if="links[0]" class="dispatch-media">
      <VideoFrame
        :url="links[0].url"
        :poster="links[0].poster || ''"
        :play-url="links[0].playUrl || ''"
        :label="mediaLabel"
      />
    </div>

    <div v-if="files.length" class="dispatch-files">
      <ul class="file-list">
        <li v-for="(file, index) in files" :key="file.id || `${file.name}-${index}`" class="file-item">
          <a v-if="file.url" class="file-line" :href="file.url" :download="file.name || true" rel="noopener">
            <PaperclipIcon class="file-icon" aria-hidden="true" />
            <span class="file-copy">
              <span class="file-name">{{ file.name || t("home.file") }}</span>
              <span v-if="fileNote" class="file-note">{{ t("home.fileNoteJoin", { note: fileNote }) }}</span>
            </span>
            <span class="file-arrow" aria-hidden="true">↓</span>
          </a>
          <span v-else class="file-line">
            <PaperclipIcon class="file-icon" aria-hidden="true" />
            <span class="file-copy">
              <span class="file-name">{{ file.name || t("home.file") }}</span>
              <span v-if="fileNote" class="file-note">{{ t("home.fileNoteJoin", { note: fileNote }) }}</span>
            </span>
          </span>
        </li>
      </ul>
    </div>

    <footer class="dispatch-footer">
      <div class="topic-list">
        <button
          v-for="value in topics"
          :key="value"
          type="button"
          class="topic-link"
          :class="{ 'is-active': activeTopic === value }"
          :aria-pressed="activeTopic === value"
          @click="toggleTopic(value)"
        >
          <span class="hash" aria-hidden="true">#</span><span>{{ value }}</span>
        </button>
      </div>
      <button
        type="button"
        class="share-button"
        :aria-label="t('home.share')"
        aria-haspopup="dialog"
        @click="openShare"
      >
        <ShareIcon class="icon" aria-hidden="true" />
        <span>{{ t("home.share") }}</span>
      </button>
    </footer>

    <PhotoLightbox :photos="viewer.photos" :label="mediaLabel" :open="viewer.open" :index="viewer.index" @close="viewer.open = false" />
  </article>
</template>
