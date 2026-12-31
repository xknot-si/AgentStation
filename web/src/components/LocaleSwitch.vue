<script setup>
import { computed, onMounted, onUnmounted, ref } from "vue";
import { CheckIcon, ChevronDownIcon, LanguageIcon } from "../icons/index.js";
import { t } from "../i18n/index.js";
import { LOCALES } from "../locale.js";
import { useLocaleStore } from "../stores/locale.js";

defineProps({
  variant: {
    type: String,
    default: "field",
  },
});

const SHORT = { "zh-CN": "简", "zh-TW": "繁", en: "EN" };

const locale = useLocaleStore();
const open = ref(false);
const root = ref(null);
const trigger = ref(null);

const currentName = computed(() => {
  const item = LOCALES.find((entry) => entry.id === locale.current);
  return item ? t(item.nameKey) : locale.current;
});
const currentShort = computed(() => SHORT[locale.current] || "EN");

function onDoc(event) {
  if (!open.value) return;
  if (root.value && !root.value.contains(event.target)) open.value = false;
}

function onKey(event) {
  if (event.key !== "Escape" || !open.value) return;
  open.value = false;
  trigger.value?.focus();
}

onMounted(() => {
  document.addEventListener("pointerdown", onDoc);
  document.addEventListener("keydown", onKey);
});

onUnmounted(() => {
  document.removeEventListener("pointerdown", onDoc);
  document.removeEventListener("keydown", onKey);
});

function choose(id) {
  locale.choose(id);
  open.value = false;
}
</script>

<template>
  <div ref="root" class="locale" :class="{ 'locale-field': variant !== 'menu' }">
    <button
      v-if="variant === 'menu'"
      ref="trigger"
      type="button"
      class="locale-trigger"
      :aria-label="t('locale.current', { name: currentName })"
      :aria-expanded="open"
      aria-haspopup="listbox"
      @click="open = !open"
    >
      <LanguageIcon class="icon" weight="header" aria-hidden="true" />
      <span class="locale-trigger-code">{{ currentShort }}</span>
      <ChevronDownIcon class="icon" aria-hidden="true" />
    </button>
    <button
      v-else
      ref="trigger"
      type="button"
      class="locale-trigger locale-trigger--field"
      :aria-label="t('locale.current', { name: currentName })"
      :aria-expanded="open"
      aria-haspopup="listbox"
      @click="open = !open"
    >
      <LanguageIcon class="locale-trigger-icon" aria-hidden="true" />
      <span class="locale-trigger-name">{{ currentName }}</span>
      <ChevronDownIcon class="locale-trigger-chevron" aria-hidden="true" />
    </button>

    <div v-if="open" class="locale-menu">
      <p class="locale-menu-title">{{ t("locale.label") }}</p>
      <ul class="locale-options" role="listbox" :aria-label="t('locale.label')">
        <li v-for="item in LOCALES" :key="item.id">
          <button
            type="button"
            class="locale-option"
            role="option"
            :aria-selected="item.id === locale.current"
            @click="choose(item.id)"
          >
            <span class="locale-option-name">{{ t(item.nameKey) }}</span>
            <CheckIcon v-if="item.id === locale.current" class="icon locale-option-check" aria-hidden="true" />
          </button>
        </li>
      </ul>
    </div>
  </div>
</template>
