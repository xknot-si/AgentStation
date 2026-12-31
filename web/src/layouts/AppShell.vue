<script setup>
import { computed, onMounted, onUnmounted, ref, watchEffect } from "vue";
import { useRoute } from "vue-router";
import AppButton from "../components/AppButton.vue";
import CardShareDialog from "../components/CardShareDialog.vue";
import FilterRail from "../components/FilterRail.vue";
import LocaleSwitch from "../components/LocaleSwitch.vue";
import SiteOwnerDialog from "../components/SiteOwnerDialog.vue";
import SubscriptionDialog from "../components/SubscriptionDialog.vue";
import XknotMark from "../components/XknotMark.vue";
import { MailIcon } from "../icons/index.js";
import { locale, t } from "../i18n/index.js";
import { canonicalUrl, pageTitle } from "../head.js";
import { clock } from "../time.js";
import { splitNumber, todayView } from "../today.js";
import { compactCount } from "../format.js";
import { runningEntry, startReleaseWatch } from "../release.js";
import { startPolling } from "../polling.js";
import { useSiteStore } from "../stores/site.js";
import { useTodayStore } from "../stores/today.js";

const route = useRoute();
const site = useSiteStore();
const today = useTodayStore();
let releaseWatch = null;

const siteName = computed(() => site.brandName);
const ownerDialog = ref(null);
const subscribeDialog = ref(null);
let todayPollHandle = null;

// 顶上那一行「今日」的数字在译文里的位置：各语种语序不同，先让译文标出来，
// 模板只给这一段加粗（见 today.js 的 splitNumber）。
const NUMBER_SLOT = "\u0000";
const todayState = computed(() => todayView(today.counts, clock.value));
const todayLine = computed(() =>
  todayState.value.known
    ? splitNumber(t("nav.todayPosts", { n: NUMBER_SLOT }), NUMBER_SLOT)
    : { before: t("nav.todayUnknown"), after: "" }
);
const todayPosts = computed(() => compactCount(todayState.value.posts, locale.value));

function openOwner() {
  ownerDialog.value?.open();
}

function openSubscribe() {
  subscribeDialog.value?.open();
}

watchEffect(() => {
  if (typeof document === "undefined") return;
  document.title = pageTitle({ routeName: route.name, siteName: siteName.value, t });
  const href = canonicalUrl(window.location.origin, route.path);
  let link = document.querySelector('link[rel="canonical"]');
  if (!link) {
    link = document.createElement("link");
    link.setAttribute("rel", "canonical");
    document.head.appendChild(link);
  }
  link.setAttribute("href", href);
});

onMounted(() => {
  today.seed();
  todayPollHandle = startPolling({
    fn: () => today.poll(),
    intervalMs: 60 * 1000,
    immediate: true,
  });
  releaseWatch = startReleaseWatch({
    current: () => runningEntry(document),
    fetchText: async () => {
      const response = await fetch("/index.html", { cache: "no-store" });
      if (!response.ok) throw new Error("release");
      return response.text();
    },
    blocked: () => false,
    reload: () => window.location.reload(),
    onPending: () => {},
    document,
  });
});

onUnmounted(() => {
  releaseWatch?.stop();
  releaseWatch = null;
  todayPollHandle?.stop();
  todayPollHandle = null;
});
</script>

<template>
  <div class="app-frame">
    <a href="#main-content" class="skip-link">{{ t("app.skipToContent") }}</a>
    <header class="site-header">
      <div class="header-bar">
        <div class="header-side header-side-start">
          <RouterLink to="/discover" class="brand" :aria-label="t('brand.xknotHome', { name: siteName })">
            <XknotMark class="brand-logo" />
          </RouterLink>
        </div>
        <button
          type="button"
          class="site-title"
          :title="siteName"
          :aria-label="t('owner.open', { name: siteName })"
          aria-haspopup="dialog"
          @click="openOwner"
        >
          <span class="site-name">{{ siteName }}</span>
          <span class="site-today" :class="{ 'is-live': todayState.live }">
            <span class="site-today-dot" aria-hidden="true"></span>
            <span class="site-today-count">{{ todayLine.before }}<b v-if="todayState.known">{{ todayPosts }}</b>{{ todayLine.after }}</span>
          </span>
        </button>
        <div class="header-side header-side-end">
          <AppButton
            v-if="site.subscriptionReady"
            variant="icon"
            class="header-subscribe"
            :aria-label="t('subscribe.open')"
            :title="t('subscribe.open')"
            @click="openSubscribe"
          >
            <MailIcon class="nav-icon" aria-hidden="true" />
          </AppButton>
          <div class="header-locale">
            <LocaleSwitch variant="menu" />
          </div>
        </div>
      </div>
    </header>
    <SiteOwnerDialog ref="ownerDialog" />
    <SubscriptionDialog ref="subscribeDialog" />
    <CardShareDialog />
    <div class="stage">
      <nav class="rail rail-filters" :aria-label="t('filter.title')">
        <FilterRail />
      </nav>
      <main id="main-content" class="layout">
        <slot />
      </main>
    </div>
  </div>
</template>
