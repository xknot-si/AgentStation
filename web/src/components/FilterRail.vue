<script setup>
import { computed, ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import { t } from "../i18n/index.js";
import { useFilterStore } from "../stores/filters.js";

defineProps({
  compact: { type: Boolean, default: false },
});

// 左栏筛选：类型与热门标签各单选，两个维度叠加。选中的值都写进 URL，
// 刷新、后退和分享链接都还认这份筛选。
const TOPIC_LIMIT = 12;

const route = useRoute();
const router = useRouter();
const filters = useFilterStore();
const showAllTopics = ref(false);

const category = computed(() => String(route.query.category || "").trim());
const topic = computed(() => String(route.query.topic || "").trim());
const hasFilter = computed(() => Boolean(category.value || topic.value));

// 选中的值可能不在当前 facets 里（例如它刚跌出最近 7 天的窗口）；仍要显示出来才能取消。
const categoryOptions = computed(() =>
  category.value && !filters.categories.includes(category.value)
    ? [category.value, ...filters.categories]
    : filters.categories
);
const topicOptions = computed(() => {
  const all = topic.value && !filters.topics.includes(topic.value) ? [topic.value, ...filters.topics] : filters.topics;
  if (showAllTopics.value) return all;
  // 当前标签可能不在前 12 个里。选择它之后要把它放到最前面，不然筛选已经
  // 生效，左栏却没有任何选中项，读者会以为点击没起作用。
  if (!topic.value) return all.slice(0, TOPIC_LIMIT);
  return [topic.value, ...all.filter((value) => value !== topic.value)].slice(0, TOPIC_LIMIT);
});
const hiddenTopics = computed(() =>
  Math.max(0, (topic.value && !filters.topics.includes(topic.value) ? filters.topics.length + 1 : filters.topics.length) - TOPIC_LIMIT)
);

function apply(next) {
  router.push({ name: "discover", query: next });
}

function chooseCategory(value) {
  const query = { ...route.query };
  if (!value || category.value === value) delete query.category;
  else query.category = value;
  apply(query);
}

function toggleTopic(value) {
  const query = { ...route.query };
  if (topic.value === value) delete query.topic;
  else query.topic = value;
  apply(query);
}

function clearAll() {
  apply({});
}
</script>

<template>
  <section class="filter-panel" :class="{ 'filter-panel--compact': compact }" :aria-label="t('index.title')">
    <div v-if="!compact" class="filter-head">
      <h2 class="filter-title">{{ t("index.title") }}</h2>
      <button v-if="hasFilter" type="button" class="filter-clear" @click="clearAll">{{ t("filter.clear") }}</button>
    </div>
    <div v-else-if="hasFilter" class="filter-head">
      <button type="button" class="filter-clear" @click="clearAll">{{ t("filter.clear") }}</button>
    </div>

    <section class="filter-group">
      <h3 class="filter-group-title">{{ t("index.sections") }}</h3>
      <div class="index-list">
        <button type="button" class="index-option" :class="{ 'is-active': !category }" :aria-pressed="!category" @click="chooseCategory('')">
          {{ t("index.all") }}
        </button>
        <button
          v-for="value in categoryOptions"
          :key="value"
          type="button"
          class="index-option"
          :class="{ 'is-active': category === value }"
          :aria-pressed="category === value"
          @click="chooseCategory(value)"
        >
          {{ value }}
        </button>
      </div>
    </section>

    <section class="filter-group">
      <h3 class="filter-group-title">{{ t("index.tags") }}</h3>
      <div v-if="topicOptions.length" class="tag-list">
        <button
          v-for="value in topicOptions"
          :key="value"
          type="button"
          class="tag-option"
          :class="{ 'is-active': topic === value }"
          :aria-pressed="topic === value"
          @click="toggleTopic(value)"
        >
          <span class="hash" aria-hidden="true">#</span><span>{{ value }}</span>
        </button>
      </div>
      <p v-else class="filter-empty">{{ t("filter.none") }}</p>
      <button
        v-if="hiddenTopics > 0"
        type="button"
        class="filter-more"
        :aria-expanded="showAllTopics"
        @click="showAllTopics = !showAllTopics"
      >
        {{ showAllTopics ? t("filter.less") : t("filter.more") }}
      </button>
    </section>
  </section>
</template>
