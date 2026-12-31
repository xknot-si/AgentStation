<script setup>
import { nextTick, ref } from "vue";
import AppButton from "./AppButton.vue";
import { CloseIcon, MailIcon } from "../icons/index.js";
import { locale, t } from "../i18n/index.js";
import { useSiteStore } from "../stores/site.js";
import { subscribeEmail } from "../api.js";

// 邮件订阅：留下邮箱之后先发一封确认信，点了信里的链接才会真的收到摘要。
// 页面不显示「已订阅 / 未订阅」这种可由邮箱探测出来的区别：回答永远只是「请查收邮件」。
const site = useSiteStore();
const dialog = ref(null);
const emailInput = ref(null);
const email = ref("");
const view = ref("form");
const busy = ref(false);
const error = ref("");

const KNOWN_ERRORS = new Set(["bad_email", "too_many", "mail_unavailable", "mail_failed"]);

function open() {
  view.value = "form";
  error.value = "";
  busy.value = false;
  const el = dialog.value;
  if (el && !el.open) el.showModal();
  void nextTick(() => emailInput.value?.focus());
}

function close() {
  dialog.value?.close();
}

function onBackdrop(event) {
  if (event.target === event.currentTarget) close();
}

function again() {
  view.value = "form";
  error.value = "";
  email.value = "";
  void nextTick(() => emailInput.value?.focus());
}

async function submit() {
  if (busy.value) return;
  const value = String(email.value || "").trim();
  if (!value) {
    error.value = t("error.bad_email");
    emailInput.value?.focus();
    return;
  }
  busy.value = true;
  error.value = "";
  try {
    await subscribeEmail(value, locale.value);
    view.value = "sent";
  } catch (failure) {
    const code = String(failure?.code || "");
    error.value = t(KNOWN_ERRORS.has(code) ? `error.${code}` : "error.process_unavailable");
  } finally {
    busy.value = false;
  }
}

defineExpose({ open });
</script>

<template>
  <dialog
    ref="dialog"
    class="dialog subscribe-dialog"
    aria-labelledby="subscribe-title"
    aria-describedby="subscribe-lead"
    @cancel.prevent="close"
    @click="onBackdrop"
  >
    <header class="dialog-head">
      <h2 id="subscribe-title" class="dialog-title">{{ t("subscribe.title") }}</h2>
      <button type="button" class="icon-btn" :aria-label="t('subscribe.close')" @click="close">
        <CloseIcon aria-hidden="true" />
      </button>
    </header>
    <p id="subscribe-lead" class="subscribe-lead">{{ t("subscribe.lead", { name: site.brandName }) }}</p>

    <form v-if="view === 'form'" class="subscribe-form" novalidate @submit.prevent="submit">
      <label class="subscribe-label" for="subscribe-email">{{ t("subscribe.email") }}</label>
      <div class="subscribe-row">
        <input
          id="subscribe-email"
          ref="emailInput"
          v-model="email"
          class="subscribe-input"
          type="email"
          name="email"
          inputmode="email"
          autocomplete="email"
          autocapitalize="none"
          spellcheck="false"
          maxlength="254"
          required
          :placeholder="t('subscribe.placeholder')"
          :disabled="busy"
          :aria-invalid="error ? 'true' : undefined"
          aria-describedby="subscribe-privacy"
        />
        <AppButton variant="primary" type="submit" :disabled="busy">
          {{ busy ? t("subscribe.sending") : t("subscribe.submit") }}
        </AppButton>
      </div>
      <p v-if="error" class="subscribe-error" role="alert">{{ error }}</p>
      <p id="subscribe-privacy" class="subscribe-privacy">{{ t("subscribe.privacy") }}</p>
    </form>

    <div v-else class="subscribe-sent" role="status">
      <span class="subscribe-sent-icon" aria-hidden="true"><MailIcon class="icon" /></span>
      <p class="subscribe-sent-title">{{ t("subscribe.sentTitle") }}</p>
      <p class="subscribe-sent-copy">{{ t("subscribe.sent") }}</p>
      <div class="dialog-actions">
        <AppButton variant="outline" type="button" @click="again">{{ t("subscribe.again") }}</AppButton>
        <AppButton variant="primary" type="button" @click="close">{{ t("subscribe.close") }}</AppButton>
      </div>
    </div>
  </dialog>
</template>
