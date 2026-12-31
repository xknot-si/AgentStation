<script setup>
import { computed, ref } from "vue";
import SiteMark from "./SiteMark.vue";
import { CloseIcon } from "../icons/index.js";
import { t } from "../i18n/index.js";
import { useSiteStore } from "../stores/site.js";

// 阅读页顶部或侧栏的「关于本站」点开后显示：这是哪个站点、谁在负责（主理人 / owner）。
// 资料来自站点档案 sites/<站点>/profile.json，主理人在 /admin 里填写；没填时只显示站点信息和一个空态。
const site = useSiteStore();
const dialog = ref(null);

const owner = computed(() => site.owner);
const ownerName = computed(() => String(owner.value?.name || "").trim());
const note = computed(() => String(owner.value?.note || "").trim());
const contact = computed(() => String(owner.value?.contact || "").trim());
const hasOwner = computed(() => Boolean(ownerName.value || note.value || contact.value));
const contactHref = computed(() => {
  const value = contact.value;
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return `mailto:${value}`;
  if (/^https?:\/\//i.test(value)) return value;
  return "";
});

const siteOrigin = typeof window !== "undefined" ? window.location.origin : "";
const siteHost = typeof window !== "undefined" ? window.location.host : "";

function open() {
  const el = dialog.value;
  if (el && !el.open) el.showModal();
}

function close() {
  dialog.value?.close();
}

function onBackdrop(event) {
  if (event.target === event.currentTarget) close();
}

defineExpose({ open });
</script>

<template>
  <dialog
    ref="dialog"
    class="dialog owner-dialog"
    aria-labelledby="owner-dialog-title"
    @cancel.prevent="close"
    @click="onBackdrop"
  >
    <div class="dialog-head">
      <p class="eyebrow">{{ t("owner.about") }}</p>
      <button type="button" class="icon-btn" :aria-label="t('owner.close')" @click="close">
        <CloseIcon aria-hidden="true" />
      </button>
    </div>

    <div class="owner-brand">
      <SiteMark class="site-seal" :text="site.brandName" />
      <div class="owner-brand-copy">
        <h2 id="owner-dialog-title" class="owner-brand-name">{{ site.brandName }}</h2>
        <p v-if="site.brandTagline" class="owner-brand-tagline">{{ site.brandTagline }}</p>
      </div>
    </div>

    <div class="owner-detail">
      <p class="eyebrow">{{ t("owner.title") }}</p>
      <template v-if="hasOwner">
        <p v-if="ownerName" class="owner-name">{{ ownerName }}</p>
        <p v-if="note" class="owner-intro">{{ note }}</p>
        <p v-if="contact" class="owner-contact">
          <a v-if="contactHref" :href="contactHref" target="_blank" rel="noopener noreferrer">{{ contact }}</a>
          <span v-else>{{ contact }}</span>
        </p>
      </template>
      <p v-else class="owner-intro">{{ t("owner.empty") }}</p>
    </div>

    <p class="owner-site-line">
      <span class="eyebrow">{{ t("owner.site") }}</span>
      <a :href="siteOrigin" target="_blank" rel="noopener noreferrer" :title="t('owner.siteLink')">{{ siteHost }}</a>
    </p>
  </dialog>
</template>
