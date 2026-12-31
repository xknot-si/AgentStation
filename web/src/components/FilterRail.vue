<script setup>
import { computed, ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import { t } from "../i18n/index.js";
import { useFilterStore } from "../stores/filters.js";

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
  return showAllTopics.value ? all : all.slice(0, TOPIC_LIMIT);
});
const hiddenTopics = computed(() =>
  Math.max(0, (topic.value && !filters.topics.includes(topic.value) ? filters.topics.length + 1 : filters.topics.length) - TOPIC_LIMIT)
);

function apply(next) {
  router.push({ name: "discover", query: next });
}

function toggle(key, value) {
  const query = { ...route.query };
  if (String(query[key] || "").trim() === value) delete query[key];
  else query[key] = value;
  apply(query);
}

function clearAll() {
  apply({});
}
</script>

<template>
  <section class="filter-panel" :aria-label="t('filter.title')">
    <div class="filter-panel-head">
      <h2 class="filter-title">{{ t("filter.title") }}</h2>
      <button v-if="hasFilter" type="button" class="filter-clear" @click="clearAll">{{ t("filter.clear") }}</button>
    </div>

    <section class="filter-group">
      <h3 class="filter-group-title">{{ t("filter.categories") }}</h3>
      <div v-if="categoryOptions.length" class="filter-options">
        <button
          v-for="value in categoryOptions"
          :key="value"
          type="button"
          class="filter-pill"
          :class="{ 'is-on': category === value }"
          :aria-pressed="category === value"
          @click="toggle('category', value)"
        >
          {{ value }}
        </button>
      </div>
      <p v-else class="muted filter-empty">{{ t("filter.none") }}</p>
    </section>

    <section v-if="filters.topics.length" class="filter-group">
      <h3 class="filter-group-title">{{ t("filter.topics") }}</h3>
      <div class="filter-options">
        <button
          v-for="value in topicOptions"
          :key="value"
          type="button"
          class="filter-pill filter-pill-topic"
          :class="{ 'is-on': topic === value }"
          :aria-pressed="topic === value"
          @click="toggle('topic', value)"
        >
          <span class="filter-topic-hash" aria-hidden="true">#</span><span>{{ value }}</span>
        </button>
      </div>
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
