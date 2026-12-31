<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import AppButton from "../components/AppButton.vue";
import InformationCard from "../components/InformationCard.vue";
import FilterRail from "../components/FilterRail.vue";
import { getFacets, getInformation, listInformation } from "../api.js";
import { browserStorage, readBoardCache } from "../boardCache.js";
import { boardIsBehind, fetchAuthoritativeBoard, fetchDiscoverBoard } from "../discoverBoard.js";
import { startPolling } from "../polling.js";
import { useSiteStore } from "../stores/site.js";
import { useFilterStore } from "../stores/filters.js";
import { cardProps } from "../cardProps.js";
import { t } from "../i18n/index.js";

const route = useRoute();
const router = useRouter();
const site = useSiteStore();
const filters = useFilterStore();

// 首帧先用本机留下的那一份快照：刷新后不必等一次往返就能画出内容。
const cached = readBoardCache(browserStorage());
const opening = Array.isArray(cached?.information) ? cached.information : [];
if (cached?.facets) filters.setFacets(cached.facets);
const items = ref(opening);
const feedReady = ref(opening.length > 0);
const cursor = ref(opening.length ? opening[opening.length - 1].id : null);
const loadingMore = ref(false);
const moreAvailable = ref(opening.length > 0);
const feedEnd = ref(null);

// 从地址栏读的三种状态：直达一条记录，以及左侧栏的两个筛选维度。
const postQ = computed(() => String(route.query.post || "").trim());
const categoryQ = computed(() => String(route.query.category || "").trim());
const topicQ = computed(() => String(route.query.topic || "").trim());
const hasFilter = computed(() => Boolean(categoryQ.value || topicQ.value));
const filterSummary = computed(() =>
  [
    categoryQ.value,
    topicQ.value ? `#${topicQ.value}` : "",
  ].filter(Boolean).join(" · ")
);

let feedObserver = null;
let feedPoll = null;
let refreshing = false;
let loadToken = 0;

function applyBoard(board) {
  if (board?.facets) filters.setFacets(board.facets);
  const info = Array.isArray(board?.information) ? board.information : [];
  items.value = info;
  feedReady.value = true;
  cursor.value = info.length ? info[info.length - 1].id : null;
  moreAvailable.value = info.length > 0;
}

async function ensureFacets() {
  try {
    filters.setFacets(await getFacets());
  } catch {
    /* 隧道抖动就沿用已缓存的候选 */
  }
}

async function catchUpBoard(board, token, showedCursor) {
  if (!site.boardVersion) await site.load();
  if (token !== loadToken) return;
  if (!boardIsBehind(board, site.boardVersion)) return;
  // 读者已经往下翻过页了：换上去会把翻到的位置退回首屏，下一次进页面再校正。
  if (cursor.value !== showedCursor || loadingMore.value) return;
  try {
    const latest = await fetchAuthoritativeBoard();
    if (token !== loadToken || cursor.value !== showedCursor || loadingMore.value) return;
    applyBoard(latest);
  } catch {
    /* 取不到就保留屏幕上这一屏：校正失败不该把已经画好的内容撤掉 */
  }
}

async function loadLive(token) {
  try {
    const data = await listInformation(null, { category: categoryQ.value, topic: topicQ.value });
    if (token !== loadToken) return;
    const info = Array.isArray(data?.information) ? data.information : [];
    items.value = info;
    feedReady.value = true;
    cursor.value = info.length ? info[info.length - 1].id : null;
    moreAvailable.value = info.length > 0;
  } catch {
    if (token !== loadToken) return;
    // 本机可能还有上一份快照；即使没有，也把空态画出来，别停在骨架屏。
    feedReady.value = true;
  }
}

async function load() {
  const token = ++loadToken;
  // 有筛选时不能拿未筛选的公开快照充数，改走实时接口；清掉筛选再回快照。
  if (hasFilter.value) {
    await loadLive(token);
    if (!filters.categories.length && !filters.topics.length) void ensureFacets();
    return;
  }
  try {
    const board = await fetchDiscoverBoard();
    if (token !== loadToken) return;
    applyBoard(board);
    void catchUpBoard(board, token, cursor.value);
    if (!filters.categories.length && !filters.topics.length) void ensureFacets();
  } catch {
    if (token !== loadToken) return;
    await loadLive(token);
    if (!filters.categories.length && !filters.topics.length) void ensureFacets();
  }
}

async function loadMore() {
  if (loadingMore.value || !moreAvailable.value) return;
  loadingMore.value = true;
  try {
    const data = await listInformation(cursor.value, { category: categoryQ.value, topic: topicQ.value });
    const incoming = Array.isArray(data?.information) ? data.information : [];
    const seen = new Set(items.value.map((item) => item.id));
    const fresh = incoming.filter((row) => row?.id && !seen.has(row.id));
    if (fresh.length) items.value = [...items.value, ...fresh];
    // 游标取本页最后一条（incoming 的末项），不能取去重后的 fresh 末项：
    // refreshFeed 可能已经把本页新增的几条并进 items，fresh 的末项早于本页末尾，
    // 下一页就会从中间开始，重复返回同一批。
    if (incoming.length) cursor.value = incoming[incoming.length - 1].id;
    moreAvailable.value = incoming.length > 0;
  } catch {
    /* keep the button so the user can retry */
  } finally {
    loadingMore.value = false;
  }
}

async function refreshFeed() {
  if (refreshing || !feedReady.value || loadingMore.value) return;
  refreshing = true;
  try {
    const data = await listInformation(null, { category: categoryQ.value, topic: topicQ.value });
    const incoming = Array.isArray(data?.information) ? data.information : [];
    const byId = new Map(items.value.map((item) => [item.id, item]));
    const fresh = [];
    for (const row of incoming) {
      if (!row?.id) continue;
      const existing = byId.get(row.id);
      if (existing) Object.assign(existing, row);
      else fresh.push(row);
    }
    if (!cursor.value && incoming.length) {
      cursor.value = incoming[incoming.length - 1].id;
      moreAvailable.value = true;
    }
    if (fresh.length && window.scrollY < 200) {
      items.value = [...fresh, ...items.value];
    }
  } catch {
    /* keep the current feed; the next round retries */
  } finally {
    refreshing = false;
  }
}

async function focusPost() {
  let id = postQ.value;
  if (!id) return;
  if (!items.value.some((item) => item.id === id)) {
    try {
      const info = await getInformation(id);
      if (info?.id) {
        items.value = [info, ...items.value.filter((row) => row.id !== info.id)];
        feedReady.value = true;
        if (info.id !== id) {
          id = info.id;
          router.replace({ query: { ...route.query, post: id } });
        }
      }
    } catch {
      /* 帖子可能已下架，保留当前信息流 */
    }
  }
  await nextTick();
  document.getElementById(`intel-${id}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
}

onMounted(() => {
  load().then(() => focusPost());
  feedPoll = startPolling({ fn: refreshFeed, intervalMs: 60 * 1000 });
  if (typeof IntersectionObserver !== "undefined") {
    feedObserver = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) loadMore();
      },
      { rootMargin: "400px 0px" }
    );
  }
});

watch([categoryQ, topicQ], () => {
  load();
});

onBeforeUnmount(() => {
  feedObserver?.disconnect();
  feedObserver = null;
  feedPoll?.stop();
  feedPoll = null;
});

watch([feedReady, () => items.value.length, moreAvailable], async () => {
  await nextTick();
  if (!feedObserver) return;
  feedObserver.disconnect();
  if (feedEnd.value && moreAvailable.value) feedObserver.observe(feedEnd.value);
});
</script>

<template>
  <details class="filter-mobile card">
    <summary class="filter-mobile-summary">
      {{ t("filter.title") }}<span v-if="filterSummary"> · {{ filterSummary }}</span>
    </summary>
    <FilterRail />
  </details>

  <div v-if="!feedReady" class="card feed-skeleton" role="status" :aria-label="t('app.loading')" />
  <div v-if="!feedReady" class="card feed-skeleton" aria-hidden="true" />

  <InformationCard
    v-for="item in items"
    :id="`intel-${item.id}`"
    :key="item.id"
    v-bind="cardProps(item)"
  />
  <p v-if="feedReady && items.length === 0" class="muted feed-empty">{{ t("home.empty") }}</p>
  <div v-else-if="feedReady" class="feed-more">
    <div ref="feedEnd" class="feed-end" aria-hidden="true"></div>
    <AppButton v-if="moreAvailable" variant="secondary" :disabled="loadingMore" @click="loadMore">
      {{ loadingMore ? t("home.loadingMore") : t("home.loadMore") }}
    </AppButton>
    <p v-else class="muted feed-end-note">{{ t("home.noMore") }}</p>
  </div>
</template>
