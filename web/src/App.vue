<script setup>
import { onBeforeUnmount, onMounted, watch } from "vue";
import XknotMark from "./components/XknotMark.vue";
import AppShell from "./layouts/AppShell.vue";
import { t } from "./i18n/index.js";
import { useLocaleStore } from "./stores/locale.js";
import { useSiteStore } from "./stores/site.js";
import { startClock, stopClock } from "./time.js";

const site = useSiteStore();
const locale = useLocaleStore();

// 「刚刚 / N 分钟前」要在原地自己往前走，定时器挂在应用根上，随页面卸下一起停。
onMounted(() => {
  startClock();
  void site.load();
});
onBeforeUnmount(() => stopClock());

// 站点默认语种由主理人定；访客自己选过就保持这台浏览器上的选择。
watch(
  () => [site.ready, site.defaultLocale],
  () => {
    if (!site.ready) return;
    locale.applySite(site.defaultLocale);
  },
  { immediate: true }
);
</script>

<template>
  <AppShell v-if="site.ready">
    <RouterView />
  </AppShell>
  <div v-else class="boot-screen" role="status">
    <div class="boot-panel">
      <XknotMark class="boot-mark" />
      <p class="boot-name">{{ site.brandName }}</p>
      <p class="boot-line">{{ t("app.loading") }}</p>
    </div>
  </div>
</template>
