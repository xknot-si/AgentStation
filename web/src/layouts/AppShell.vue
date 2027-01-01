<script setup>
import { computed, onMounted, onUnmounted, ref, watchEffect } from "vue";
import { useRoute } from "vue-router";
import AppButton from "../components/AppButton.vue";
import CardShareDialog from "../components/CardShareDialog.vue";
import FilterRail from "../components/FilterRail.vue";
import LocaleSwitch from "../components/LocaleSwitch.vue";
import SiteFooter from "../components/SiteFooter.vue";
import SiteMasthead from "../components/SiteMasthead.vue";
import SiteOwnerDialog from "../components/SiteOwnerDialog.vue";
import SiteRail from "../components/SiteRail.vue";
import SubscriptionDialog from "../components/SubscriptionDialog.vue";
import TodayBadge from "../components/TodayBadge.vue";
import XknotMark from "../components/XknotMark.vue";
import { MailIcon } from "../icons/index.js";
import { t } from "../i18n/index.js";
import { canonicalUrl, pageTitle } from "../head.js";
import { runningEntry, startReleaseWatch } from "../release.js";
import { startPolling } from "../polling.js";
import { useSiteStore } from "../stores/site.js";
import { useTodayStore } from "../stores/today.js";

const route = useRoute();
const site = useSiteStore();
const today = useTodayStore();
const siteName = computed(() => site.brandName);
const ownerDialog = ref(null);
const subscribeDialog = ref(null);

let todayPollHandle = null;
let releaseWatch = null;

function openOwner() {
  ownerDialog.value?.open();
}

function openSubscribe() {
  subscribeDialog.value?.open();
}

watchEffect(() => {
  if (typeof document === "undefined") return;
  document.title = pageTitle({ routeName: route.name, siteName: siteName.value, t });
});

watchEffect(() => {
  if (typeof document === "undefined") return;
  const href = canonicalUrl(window.location.origin, route.path, route.query);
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
    <header class="topbar">
      <div class="topbar-inner">
        <RouterLink to="/discover" class="brand" :aria-label="t('brand.xknotHome', { name: siteName })">
          <XknotMark class="brand-mark" />
          <span class="brand-name">{{ siteName }}</span>
        </RouterLink>
        <div class="topbar-pulse"><TodayBadge /></div>
        <div class="topbar-actions">
          <AppButton
            v-if="site.subscriptionReady"
            variant="outline"
            class="btn-subscribe"
            :aria-label="t('subscribe.open')"
            :title="t('subscribe.open')"
            aria-haspopup="dialog"
            @click="openSubscribe"
          >
            <MailIcon class="icon" aria-hidden="true" />
            <span class="btn-label">{{ t("subscribe.open") }}</span>
          </AppButton>
          <div class="locale-wrap header-locale"><LocaleSwitch variant="menu" /></div>
        </div>
      </div>
    </header>

    <div class="page-shell">
      <nav class="rail index-rail" :aria-label="t('index.title')">
        <FilterRail />
      </nav>
      <main id="main-content" class="main-column" tabindex="-1">
        <SiteMasthead @open-owner="openOwner" @open-subscribe="openSubscribe" />
        <slot />
      </main>
      <aside class="rail side-rail" :aria-label="t('owner.about')">
        <SiteRail @open-owner="openOwner" @open-subscribe="openSubscribe" />
      </aside>
    </div>

    <SiteFooter />
    <SiteOwnerDialog ref="ownerDialog" />
    <SubscriptionDialog ref="subscribeDialog" />
    <CardShareDialog />
  </div>
</template>
