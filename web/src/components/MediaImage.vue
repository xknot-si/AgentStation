<script setup>
import { computed, nextTick, onMounted, ref, watch } from "vue";
import { ImageIcon } from "../icons/index.js";
import { t } from "../i18n/index.js";
import { IMAGE_FAILED, IMAGE_LOADED, IMAGE_LOADING, imageStatusAfter, imageStatusFromCache } from "../mediaImage.js";

// 卡片里的图片都过这里。两件事只管在这：
// 失败的图从页面上摘掉（浏览器会给留在页面上的破图画一个「?」），换成占位图标；
// 画出来之后淡入，不直接闪出来。
// 「没画出来时占不占位置」不在这里定：图片行要等图到了才展开，头像则一直占着那个圆。
defineOptions({ inheritAttrs: false });

const emit = defineEmits(["settle"]);

const props = defineProps({
  src: { type: String, default: "" },
  // 替代文本。留空按装饰图处理，失败时也不念给读屏。
  alt: { type: String, default: "" },
  // 信息流一屏几十张图，默认交给浏览器懒加载。
  lazy: { type: Boolean, default: true },
  // 头像这种位置不能等图到了再撑开的格子：没画出来时就先显示占位图标，而不是空着一个圈。
  fallbackWhileLoading: { type: Boolean, default: false },
});

const el = ref(null);
const status = ref(props.src ? IMAGE_LOADING : IMAGE_FAILED);
const loaded = computed(() => status.value === IMAGE_LOADED);
const failed = computed(() => status.value === IMAGE_FAILED);
// 状态一落定就报给外层：图片行靠这个判断「这一行能不能展开了」。
const showFallback = computed(() => failed.value || (props.fallbackWhileLoading && !loaded.value));

watch(
  status,
  (value) => {
    if (value !== IMAGE_LOADING) emit("settle", value);
  },
  { immediate: true },
);

function settle(outcome) {
  status.value = imageStatusAfter(outcome);
}

function syncFromCache() {
  status.value = props.src ? imageStatusFromCache(el.value) : IMAGE_FAILED;
}

onMounted(syncFromCache);

// 卡片会被复用：地址一换就回到未定状态，别把上一张的结果留在这个格子里。
watch(
  () => props.src,
  async () => {
    status.value = props.src ? IMAGE_LOADING : IMAGE_FAILED;
    await nextTick();
    syncFromCache();
  },
);
</script>

<template>
  <span class="media-image" :class="{ 'is-loaded': loaded, 'is-failed': failed }">
    <img
      v-if="src && !failed"
      ref="el"
      v-bind="$attrs"
      :src="src"
      :alt="alt"
      :loading="lazy ? 'lazy' : 'eager'"
      decoding="async"
      @load="settle('load')"
      @error="settle('error')"
    />
    <span
      v-if="showFallback"
      class="media-image-fallback"
      :role="alt ? 'img' : undefined"
      :aria-label="alt || undefined"
      :aria-hidden="alt ? undefined : 'true'"
    >
      <!-- 头像这类有自己占位图标的地方从插槽传进来，其余用图片图标加一句说明。 -->
      <slot name="fallback">
        <ImageIcon aria-hidden="true" />
        <span class="media-image-fallback-text">{{ t("home.imageFailed") }}</span>
      </slot>
    </span>
  </span>
</template>
