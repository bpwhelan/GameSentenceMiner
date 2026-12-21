// Central content for the overlay-settings discoverability layer.
//
// Two globals consumed by settings-enhancer.js:
//   GSM_SETTING_DESCRIPTIONS  id -> optional tooltip for settings whose titles
//                             need context and have no hand-written help.
//   GSM_GROUP_KEYWORDS        group-heading substring -> extra search synonyms, so a
//                             search like "controller" finds the Gamepad settings.
//
// Descriptions are keyed by the control's element id (which equals its setting key).
(function (global) {
  "use strict";

  const _t = (key, vars, fallback) => {
    const i18n = global.GSMOverlayI18n;
    if (i18n && typeof i18n.t === "function") return i18n.t(key, vars, fallback);
    const template = fallback !== undefined ? fallback : key;
    if (!vars || typeof template !== "string") return template;
    return template.replace(/\{(\w+)\}/g, (_, k) => (vars[k] != null ? String(vars[k]) : `{${k}}`));
  };

  // Keep only useful context. Straightforward titles do not need a second
  // explanation or a help icon; existing markup supplies the detailed help.
  const RAW_SETTING_DESCRIPTIONS = {
    // Visibility / capture indicators
    showReadyIndicator: "Show a small dot when the overlay is connected and ready to capture.",
    showTextIndicators:
      "Show subtle blue-gray borders around captured text so you can see where lookups are available. Turn this off to hide the borders.",
    showTextHitboxes: "Show red outlines around individual text lookup areas for debugging. Some languages use word-sized areas.",
    showRecycledIndicator: "Mark lines the overlay has already shown before (recycled text).",

    // Behavior / startup
    showMainBoxOnStartup: "Show the floating debug box on startup. Not recommended — use the tray instead.",

    // OCR / capture
    last_sent_ocr_presence_invalidate_lookups:
      "Remove stale OCR text targets so Yomitan and controller lookups cannot select text that is no longer visible.",

    // Live stats fields
    liveStatsFieldActiveReadingTime: "Show time spent actively reading this session.",
    liveStatsFieldRawReadingTime: "Show raw elapsed session time, including idle gaps.",
  };

  const GSM_SETTING_DESCRIPTIONS = {};
  Object.entries(RAW_SETTING_DESCRIPTIONS).forEach(([id, fallback]) => {
    Object.defineProperty(GSM_SETTING_DESCRIPTIONS, id, {
      enumerable: true,
      get() {
        return _t(`settingsMeta.descriptions.${id}`, null, fallback);
      },
    });
  });

  // Matched case-insensitively against each group's heading (<h4>/<summary>) text.
  // Every label inside a matching group inherits these terms in the search index.
  const GSM_GROUP_KEYWORDS = {
    visibility: "indicator border boxes box rectangle red remove hide ready recycled status outline",
    "live stats": "speed cph characters per hour reading time goals widget corner anchor position scale size resize",
    pomodoro: "timer focus break work countdown",
    furigana: "reading ruby kana pronunciation rubytext known unknown new due hide filter srs jiten",
    pinyin: "chinese tone pronunciation mandarin",
    ocr: "capture screen recognize text screenshot scan",
    "periodic scanning": "auto timer interval rescan",
    jiten: "dictionary srs jpdb anki grade lookup",
    "overlay integration": "srs highlight jpdb grade dictionary",
    gamepad: "controller xbox playstation joystick dpad hands-free navigation",
    hotkeys: "shortcut keybind keyboard hotkey",
    textfeed: "texthooker feed history lines re-read clipboard window",
    "custom page": "vn-guide vnguide kanjieater walkthrough route guide website url browser shortcut",
    "vn guide": "vn-guide kanjieater catalogue catalog search github fork local folder directory walkthrough route choice choices save load step advance undo spoiler follow window position corner anchor drag custom scale size resize compact small hover controls buttons",
    translation: "translate ai deepl machine translation",
    "text offset": "position align nudge calibrate",
    profiles: "per-game scene per profile",
    behavior: "startup launch auto-minimize afk",
  };

  global.GSM_SETTING_DESCRIPTIONS = GSM_SETTING_DESCRIPTIONS;
  global.GSM_SETTING_DESCRIPTIONS_EN = RAW_SETTING_DESCRIPTIONS;
  global.GSM_GROUP_KEYWORDS = GSM_GROUP_KEYWORDS;
})(typeof window !== "undefined" ? window : globalThis);
