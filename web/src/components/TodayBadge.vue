<script setup>
import { computed } from "vue";
import { locale, t } from "../i18n/index.js";
import { compactCount } from "../format.js";
import { clock } from "../time.js";
import { splitNumber, todayView } from "../today.js";
import { useTodayStore } from "../stores/today.js";

// 顶栏和移动端 hero 共用的一份「今日」状态。轮询由 AppShell 发起，
// 这里只读 store，避免两处各算一份 pulse。
const today = useTodayStore();
const NUMBER_SLOT = "\u0000";
const todayState = computed(() => todayView(today.counts, clock.value));
const todayLine = computed(() =>
  todayState.value.known
    ? splitNumber(t("nav.todayPosts", { n: NUMBER_SLOT }), NUMBER_SLOT)
    : { before: t("nav.todayUnknown"), after: "" }
);
const todayPosts = computed(() => compactCount(todayState.value.posts, locale.value));
</script>

<template>
  <span class="today-badge" :class="{ 'is-live': todayState.live }">
    <span class="pulse-dot" aria-hidden="true"></span>
    <span class="today-copy">{{ todayLine.before }}<b v-if="todayState.known">{{ todayPosts }}</b>{{ todayLine.after }}</span>
  </span>
</template>
