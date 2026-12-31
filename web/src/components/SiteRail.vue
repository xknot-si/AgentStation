<script setup>
import { t } from "../i18n/index.js";
import { MailIcon } from "../icons/index.js";
import XknotMark from "./XknotMark.vue";
import { useSiteStore } from "../stores/site.js";

const site = useSiteStore();
const emit = defineEmits(["open-owner", "open-subscribe"]);
</script>

<template>
  <section class="rail-panel owner-rail">
    <p class="eyebrow">{{ t("owner.title") }}</p>
    <h2 v-if="site.owner.name" class="owner-rail-name">{{ site.owner.name }}</h2>
    <p class="owner-rail-intro">{{ site.owner.note || t("owner.empty") }}</p>
    <button class="text-link" type="button" @click="emit('open-owner')">
      {{ t("owner.about") }}<span aria-hidden="true">→</span>
    </button>
  </section>

  <section v-if="site.subscriptionReady" class="rail-panel subscribe-rail" aria-labelledby="rail-subscribe-title">
    <span class="subscribe-rail-mark" aria-hidden="true"><MailIcon class="icon" /></span>
    <h2 id="rail-subscribe-title" class="subscribe-rail-title">{{ t("subscribe.title") }}</h2>
    <p class="subscribe-rail-lead">{{ t("subscribe.lead", { name: site.brandName }) }}</p>
    <button class="btn btn-primary" type="button" @click="emit('open-subscribe')">
      {{ t("subscribe.submit") }}<span aria-hidden="true">→</span>
    </button>
    <p class="subscribe-rail-privacy">{{ t("subscribe.privacy") }}</p>
  </section>

  <div class="rail-sig">
    <XknotMark />
    <span>XKnot</span>
  </div>
</template>
