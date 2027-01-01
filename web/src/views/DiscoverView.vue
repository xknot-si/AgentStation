<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { firstLine } from "@knot/markdown";
import AppButton from "../components/AppButton.vue";
import InformationCard from "../components/InformationCard.vue";
import FilterRail from "../components/FilterRail.vue";
import XknotMark from "../components/XknotMark.vue";
import { ChevronDownIcon } from "../icons/index.js";
import { getFacets, getInformation, listInformation } from "../api.js";
import { browserStorage, readBoardCache } from "../boardCache.js";
import { boardIsBehind, fetchAuthoritativeBoard, fetchDiscoverBoard } from "../discoverBoard.js";
import { startPolling } from "../polling.js";
import { useSiteStore } from "../stores/site.js";
import { useFilterStore } from "../stores/filters.js";
import { cardProps } from "../cardProps.js";
import { pageTitle, postPageTitle } from "../head.js";
import { splitStory } from "../story.js";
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

function syncPostTitle() {
  if (typeof document === "undefined") return;
  if (!postQ.value) {
    document.title = pageTitle({ routeName: route.name, siteName: site.brandName, t });
    return;
  }
  const item = items.value.find((row) => row.id === postQ.value);
  if (!item) return;
  const story = splitStory(item.body || "");
  const title = story.title || firstLine(item.body || "") || item.kMeta?.note || "";
  document.title = postPageTitle({ siteName: site.brandName, title });
}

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
  const token = loadToken;
  const requestedCategory = categoryQ.value;
  const requestedTopic = topicQ.value;
  loadingMore.value = true;
  try {
    const data = await listInformation(cursor.value, { category: requestedCategory, topic: requestedTopic });
    // 翻页途中换了筛选条件时，这一次响应已经不属于当前信息流。继续套用会把
    // 旧筛选的游标或无结果状态写回来；新筛选会自己从第一页开始。
    if (token !== loadToken || requestedCategory !== categoryQ.value || requestedTopic !== topicQ.value) return;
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

function clearFilters() {
  router.push({ name: "discover", query: {} });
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

watch([postQ, () => items.value, () => site.brandName], syncPostTitle, { immediate: true });

watch([feedReady, () => items.value.length, moreAvailable], async () => {
  await nextTick();
  if (!feedObserver) return;
  feedObserver.disconnect();
  if (feedEnd.value && moreAvailable.value) feedObserver.observe(feedEnd.value);
});
</script>

<template>
  <details class="mobile-index">
    <summary class="mobile-index-summary">
      <span class="index-label">{{ t("index.title") }}</span>
      <span v-if="filterSummary" class="index-active">· {{ filterSummary }}</span>
      <ChevronDownIcon class="index-chevron" aria-hidden="true" />
    </summary>
    <div class="mobile-index-panel">
      <FilterRail compact />
    </div>
  </details>

  <div v-if="!feedReady" class="feed-skeleton" role="status" :aria-label="t('app.loading')">
    <div v-for="n in 2" :key="n" class="skeleton-card" aria-hidden="true">
      <span class="skeleton-line is-kicker"></span>
      <span class="skeleton-line is-title"></span>
      <span class="skeleton-line"></span>
      <span class="skeleton-line is-mid"></span>
    </div>
  </div>

  <template v-else>
    <div v-if="items.length" class="feed">
      <InformationCard
        v-for="item in items"
        :id="`intel-${item.id}`"
        :key="item.id"
        v-bind="cardProps(item)"
      />
    </div>
    <div v-else class="empty-state">
      <XknotMark class="empty-mark" />
      <h2>{{ t("home.empty") }}</h2>
      <p v-if="hasFilter">{{ filterSummary }}</p>
      <AppButton v-if="hasFilter" variant="outline" type="button" @click="clearFilters">
        {{ t("filter.clear") }}
      </AppButton>
    </div>
    <div v-if="items.length" class="feed-end">
      <div ref="feedEnd" class="feed-end-sentinel" aria-hidden="true"></div>
      <div v-if="moreAvailable" class="feed-more">
        <AppButton variant="outline" :disabled="loadingMore" @click="loadMore">
          {{ loadingMore ? t("home.loadingMore") : t("home.loadMore") }}
          <ChevronDownIcon v-if="!loadingMore" class="icon" aria-hidden="true" />
        </AppButton>
      </div>
      <div v-else class="feed-done">{{ t("home.noMore") }}</div>
    </div>
  </template>
</template>
