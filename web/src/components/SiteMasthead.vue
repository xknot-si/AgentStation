<script setup>
import TodayBadge from "./TodayBadge.vue";
import { t } from "../i18n/index.js";
import { useSiteStore } from "../stores/site.js";

const site = useSiteStore();
const emit = defineEmits(["open-owner", "open-subscribe"]);
</script>

<template>
  <section class="masthead" aria-labelledby="site-masthead-title">
    <p class="eyebrow masthead-eyebrow">{{ t("discover.pageTitle") }}</p>
    <h1 id="site-masthead-title" class="masthead-title">{{ site.brandName }}</h1>
    <p v-if="site.brandTagline" class="masthead-tagline">{{ site.brandTagline }}</p>
    <div class="masthead-meta">
      <div class="masthead-pulse"><TodayBadge /></div>
      <div class="masthead-links">
        <button class="text-link masthead-about" type="button" @click="emit('open-owner')">
          {{ t("owner.about") }}<span aria-hidden="true">→</span>
        </button>
        <button
          v-if="site.subscriptionReady"
          class="text-link masthead-subscribe"
          type="button"
          @click="emit('open-subscribe')"
        >
          {{ t("subscribe.open") }}<span aria-hidden="true">→</span>
        </button>
      </div>
    </div>
    <div class="masthead-rule" aria-hidden="true"></div>
  </section>
</template>
