<script setup>
import XknotMark from "./XknotMark.vue";
import { useSiteStore } from "../stores/site.js";

const site = useSiteStore();
</script>

<template>
  <footer class="site-footer">
    <XknotMark />
    <span class="footer-name">{{ site.brandName }}</span>
    <span v-if="site.brandTagline" class="footer-tagline">{{ site.brandTagline }}</span>
  </footer>
</template>
