// Shared localization runtime for GSM Overlay windows and widgets.
// Works in Tauri webviews (including strict-CSP HUD windows), Electron, and JSDOM tests.
(function (root, factory) {
  const api = factory(root);
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.GSMOverlayI18n = api;
})(typeof window !== "undefined" ? window : globalThis, function (root) {
  "use strict";

  const SUPPORTED_LOCALES = ["en", "ja", "ukr", "zh", "ko", "es"];
  const LOCALE_SET = new Set(SUPPORTED_LOCALES);
  const BCP47_MAP = {
    en: "en",
    ja: "ja",
    ukr: "uk",
    zh: "zh",
    ko: "ko",
    es: "es",
  };
  const LOCALE_ALIASES = {
    en: "en",
    en_us: "en",
    "en-us": "en",
    ja: "ja",
    ja_jp: "ja",
    "ja-jp": "ja",
    jp: "ja",
    uk: "ukr",
    ukr: "ukr",
    uk_ua: "ukr",
    "uk-ua": "ukr",
    ukr_ua: "ukr",
    "ukr-ua": "ukr",
    zh: "zh",
    zh_cn: "zh",
    "zh-cn": "zh",
    ko: "ko",
    ko_kr: "ko",
    "ko-kr": "ko",
    es: "es",
    es_es: "es",
    "es-es": "es",
  };

  function normalizeLocale(value) {
    if (typeof value !== "string") return "en";
    const cleaned = value.trim().toLowerCase();
    if (!cleaned) return "en";
    if (LOCALE_SET.has(cleaned)) return cleaned;
    if (LOCALE_ALIASES[cleaned]) return LOCALE_ALIASES[cleaned];
    const prefix = cleaned.split(/[-_]/)[0];
    return LOCALE_ALIASES[prefix] || "en";
  }

  function intlLocale(locale) {
    return BCP47_MAP[normalizeLocale(locale || currentLocale)] || "en";
  }

  function flatten(obj, prefix, out) {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return out;
    for (const key of Object.keys(obj)) {
      const nextKey = prefix ? `${prefix}.${key}` : key;
      const val = obj[key];
      if (typeof val === "string") {
        out[nextKey] = val;
      } else if (val && typeof val === "object" && !Array.isArray(val)) {
        flatten(val, nextKey, out);
      }
    }
    return out;
  }

  const catalogs = {};
  const rawCatalogs = {};

  function registerLocale(code, data) {
    const normalized = normalizeLocale(code);
    catalogs[normalized] = flatten(data, "", {});
    delete rawCatalogs[normalized];
  }

  function ensureLocaleLoaded(code) {
    const normalized = normalizeLocale(code);
    if (catalogs[normalized]) return catalogs[normalized];
    if (rawCatalogs[normalized]) {
      catalogs[normalized] = flatten(rawCatalogs[normalized], "", {});
      delete rawCatalogs[normalized];
      return catalogs[normalized];
    }
    // Node/CommonJS fallback for unit tests that load modules without bundle.js
    if (typeof require === "function" && typeof __dirname === "string") {
      try {
        const fs = require("node:fs");
        const path = require("node:path");
        const filePath = path.join(__dirname, "locales", `${normalized}.json`);
        if (fs.existsSync(filePath)) {
          catalogs[normalized] = flatten(JSON.parse(fs.readFileSync(filePath, "utf8")), "", {});
          return catalogs[normalized];
        }
      } catch {
        // Ignore in sandboxed browser environments
      }
    }
    return null;
  }

  function loadInitialCatalogs() {
    const preloaded = root && root.__GSM_OVERLAY_LOCALES__;
    if (preloaded && typeof preloaded === "object") {
      for (const code of SUPPORTED_LOCALES) {
        if (preloaded[code]) rawCatalogs[code] = preloaded[code];
      }
    }
  }

  loadInitialCatalogs();

  function interpolate(template, vars) {
    if (!vars || typeof template !== "string") return template;
    return template.replace(/\{(\w+)\}/g, function (_, key) {
      return vars[key] != null ? String(vars[key]) : `{${key}}`;
    });
  }

  function readConfiguredLocale() {
    const envLocale = root && root.gsmEnv && root.gsmEnv.locale;
    if (typeof envLocale === "string" && envLocale.trim()) {
      return normalizeLocale(envLocale);
    }
    const isNative = root && root.gsmEnv && root.gsmEnv.shell === "tauri";
    if (!isNative && typeof require === "function") {
      try {
        const fs = require("node:fs");
        const path = require("node:path");
        const os = require("node:os");
        const dataDir =
          (typeof process !== "undefined" && process.env && process.env.GSM_DATA_DIR) ||
          path.join(
            (typeof process !== "undefined" && process.env && process.env.APPDATA) ||
              path.join(os.homedir(), ".config"),
            "GameSentenceMiner",
          );
        const configPath = path.join(dataDir, "electron", "config.json");
        const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
        if (parsed && typeof parsed.locale === "string" && parsed.locale.trim()) {
          return normalizeLocale(parsed.locale);
        }
      } catch {
        // Standalone or test environment without saved config
      }
    }
    return "en";
  }

  let currentLocale = readConfiguredLocale();
  ensureLocaleLoaded("en");
  ensureLocaleLoaded(currentLocale);
  const listeners = new Set();

  function resolve(key, fallback) {
    const dict = ensureLocaleLoaded(currentLocale);
    if (dict && Object.prototype.hasOwnProperty.call(dict, key)) return dict[key];
    const enDict = ensureLocaleLoaded("en");
    if (enDict && Object.prototype.hasOwnProperty.call(enDict, key)) return enDict[key];
    return fallback !== undefined ? fallback : key;
  }

  function t(key, vars, fallback) {
    return interpolate(resolve(key, fallback), vars);
  }

  function setLeadText(el, text) {
    for (let i = 0; i < el.childNodes.length; i++) {
      const node = el.childNodes[i];
      if (node.nodeType === 3 && node.textContent.trim().length > 0) {
        const leading = node.textContent.match(/^\s*/)[0];
        const trailing = node.textContent.match(/\s*$/)[0];
        node.textContent = leading + text + trailing;
        return;
      }
    }
    el.insertBefore(el.ownerDocument.createTextNode(text), el.firstChild);
  }

  function apply(target) {
    const doc = target || (typeof document !== "undefined" ? document : null);
    if (!doc) return;
    if (doc.documentElement) {
      doc.documentElement.lang = intlLocale(currentLocale);
    }
    const scope = doc.querySelectorAll ? doc : null;
    if (!scope) return;

    scope.querySelectorAll("[data-i18n]").forEach(function (el) {
      const key = el.getAttribute("data-i18n");
      if (!key) return;
      const val = resolve(key, null);
      if (val !== null) el.textContent = val;
    });

    scope.querySelectorAll("[data-i18n-lead]").forEach(function (el) {
      const key = el.getAttribute("data-i18n-lead");
      if (!key) return;
      const val = resolve(key, null);
      if (val !== null) setLeadText(el, val);
    });

    scope.querySelectorAll("[data-i18n-html]").forEach(function (el) {
      const key = el.getAttribute("data-i18n-html");
      if (!key) return;
      const val = resolve(key, null);
      if (val !== null) el.innerHTML = val;
    });

    scope.querySelectorAll("[data-i18n-placeholder]").forEach(function (el) {
      const key = el.getAttribute("data-i18n-placeholder");
      if (!key) return;
      const val = resolve(key, null);
      if (val !== null) el.setAttribute("placeholder", val);
    });

    scope.querySelectorAll("[data-i18n-title]").forEach(function (el) {
      const key = el.getAttribute("data-i18n-title");
      if (!key) return;
      const val = resolve(key, null);
      if (val !== null) el.setAttribute("title", val);
    });

    scope.querySelectorAll("[data-i18n-aria-label]").forEach(function (el) {
      const key = el.getAttribute("data-i18n-aria-label");
      if (!key) return;
      const val = resolve(key, null);
      if (val !== null) el.setAttribute("aria-label", val);
    });
  }

  function notify() {
    apply(typeof document !== "undefined" ? document : null);
    listeners.forEach(function (fn) {
      try {
        fn(currentLocale);
      } catch (err) {
        if (typeof console !== "undefined" && console.error) console.error(err);
      }
    });
  }

  function setLocale(next) {
    const normalized = normalizeLocale(next);
    if (normalized === currentLocale) {
      apply(typeof document !== "undefined" ? document : null);
      return currentLocale;
    }
    currentLocale = normalized;
    notify();
    return currentLocale;
  }

  function onChange(listener) {
    if (typeof listener !== "function") return function () {};
    listeners.add(listener);
    return function () {
      listeners.delete(listener);
    };
  }

  // Subscribe to desktop IPC locale updates (Tauri & Electron)
  let ipcRenderer = null;
  try {
    if (root && root.ipcRenderer) {
      ipcRenderer = root.ipcRenderer;
    } else if (typeof require === "function") {
      ipcRenderer = require("electron").ipcRenderer;
    }
  } catch {
    ipcRenderer = null;
  }

  let revision = 0;
  function refreshLocale() {
    const reqRev = ++revision;
    if (ipcRenderer && typeof ipcRenderer.invoke === "function") {
      const isNative = root && root.gsmEnv && root.gsmEnv.shell === "tauri";
      const inProc = typeof process !== "undefined" && process.env && process.env.GSM_OVERLAY_IN_PROCESS === "1";
      if (isNative || inProc) {
        Promise.resolve(ipcRenderer.invoke("settings.getLocale"))
          .then(function (next) {
            if (revision === reqRev && typeof next === "string" && next.trim()) {
              setLocale(next);
            }
          })
          .catch(function () {});
      }
    }
  }

  if (ipcRenderer && typeof ipcRenderer.on === "function") {
    ipcRenderer.on("settings.localeChanged", function (_event, next) {
      ++revision;
      if (typeof next === "string" && next.trim()) {
        setLocale(next);
      }
    });
  }

  if (root && root.vnGuide && typeof root.vnGuide.onLocaleChanged === "function") {
    root.vnGuide.onLocaleChanged(function (next) {
      ++revision;
      if (typeof next === "string" && next.trim()) {
        setLocale(next);
      }
    });
  }

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", function () {
        apply(document);
        refreshLocale();
      });
    } else {
      apply(document);
      refreshLocale();
    }
  }

  if (root && typeof root.addEventListener === "function") {
    root.addEventListener("focus", refreshLocale);
  }

  return {
    SUPPORTED_LOCALES,
    normalizeLocale,
    intlLocale,
    getLocale: function () {
      return currentLocale;
    },
    setLocale,
    registerLocale,
    t,
    apply,
    onChange,
  };
});
