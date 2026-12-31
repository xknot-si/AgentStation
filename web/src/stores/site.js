import { defineStore } from "pinia";
import { DEFAULT_SITE_LOCALE, isLocale } from "@knot/locale";
import { getSite } from "../api.js";
import { browserStorage, readBoardCache } from "../boardCache.js";

// WebUI 没有登录，也没有「我的」；这里只剩站点身份与公开开关，
// 供顶栏、站点弹窗和默认语种使用。
const INITIAL_SITE = { publicBoard: true };

const INITIAL_BRAND = { name: null, tagline: null, logo: "", owner: null, intro: null, contact: "" };
const INITIAL_SUBSCRIPTION = { enabled: false, mailReady: false };

const cachedBoard = readBoardCache(browserStorage());
const cachedBrand = cachedBoard?.brand && typeof cachedBoard.brand === "object" ? cachedBoard.brand : null;
const cachedSite = cachedBoard?.site && typeof cachedBoard.site === "object" ? cachedBoard.site : null;
const cachedLocale = isLocale(cachedBoard?.locale) ? cachedBoard.locale : null;

let loading = null;

export const useSiteStore = defineStore("site", {
  state: () => ({
    brand: { ...INITIAL_BRAND, ...(cachedBrand || {}) },
    site: { ...INITIAL_SITE, ...(cachedSite || {}) },
    defaultLocale: cachedLocale || DEFAULT_SITE_LOCALE,
    subscription: { ...INITIAL_SUBSCRIPTION },
    translationEnabled: false,
    boardVersion: null,
    // 有本机快照就先画；没有快照时等一次 /api/web/site。
    ready: Boolean(cachedBoard),
    loaded: false,
    failed: false,
  }),
  getters: {
    brandName: (state) => String(state.brand?.name || "").trim() || "Knot",
    brandTagline: (state) => String(state.brand?.tagline || "").trim(),
    siteLogo: (state) => String(state.brand?.logo || "").trim(),
    owner: (state) => ({
      name: String(state.brand?.owner || "").trim(),
      note: String(state.brand?.intro || "").trim(),
      contact: String(state.brand?.contact || "").trim(),
    }),
    subscriptionReady: (state) => Boolean(state.subscription?.enabled && state.subscription?.mailReady),
  },
  actions: {
    load() {
      if (this.loaded) return Promise.resolve();
      if (loading) return loading;
      loading = (async () => {
        try {
          const data = await getSite();
          if (data.brand && typeof data.brand === "object") this.brand = { ...INITIAL_BRAND, ...data.brand };
          if (data.site && typeof data.site === "object") this.site = { ...INITIAL_SITE, ...data.site };
          if (typeof data.defaultLocale === "string" && data.defaultLocale) this.defaultLocale = data.defaultLocale;
          if (data.subscription && typeof data.subscription === "object") {
            this.subscription = { ...INITIAL_SUBSCRIPTION, ...data.subscription };
          }
          if (data.translation && typeof data.translation === "object") {
            this.translationEnabled = Boolean(data.translation.enabled);
          }
          if (typeof data.boardVersion === "string") this.boardVersion = data.boardVersion;
          this.loaded = true;
          this.failed = false;
        } catch {
          // 拿不到站点信息时保留上一次（或缓存的）一份，让内容仍能由公开快照画出来。
          this.failed = true;
        } finally {
          this.ready = true;
          loading = null;
        }
      })();
      return loading;
    },
  },
});
