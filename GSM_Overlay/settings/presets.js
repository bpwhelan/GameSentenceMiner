// Small, explicit bundles: applying a setup uses the same bindings as editing
// its controls. A recipe never resets unrelated capture, dictionary, or API settings.
var _t =
  globalThis._gsmOverlayT ||
  (globalThis._gsmOverlayT = function (key, vars, fallback) {
    const i18n = globalThis.GSMOverlayI18n;
    if (i18n && typeof i18n.t === "function") return i18n.t(key, vars, fallback);
    const template = fallback !== undefined ? fallback : key;
    if (!vars || typeof template !== "string") return template;
    return template.replace(/\{(\w+)\}/g, (_, k) => (vars[k] != null ? String(vars[k]) : `{${k}}`));
  });

const OVERLAY_PRESETS = [
  {
    id: "automatic",
    family: "activation",
    name: "Always available",
    kicker: "Mouse & keyboard",
    blurb: "Show the overlay with your game. Best when your mouse cursor stays visible.",
    effect: "Turns Push to show off.",
    values: { manualMode: false },
  },
  {
    id: "manual-hold",
    family: "activation",
    name: "Hold to look up",
    kicker: "Recommended for most games",
    blurb: "Hold Shift to reveal the overlay. Release it to return to your game.",
    effect: "Push to show · Hold · Shift · Hide when released.",
    values: {
      manualMode: true,
      manualModeType: "hold",
      showHotkey: "Shift",
      manualModeInactiveBehavior: "hide-overlay",
    },
  },
  {
    id: "manual-toggle",
    family: "activation",
    name: "Toggle on demand",
    kicker: "A shortcut instead of a held key",
    blurb: "Press Shift+Space to show the overlay. Press again to hide it.",
    effect: "Push to show · Toggle · Shift+Space · Hide when inactive.",
    values: {
      manualMode: true,
      manualModeType: "toggle",
      showHotkey: "Shift+Space",
      manualModeInactiveBehavior: "hide-overlay",
    },
  },
  {
    id: "clean-screen",
    family: "recipe",
    name: "Clean screen",
    blurb: "Hide readings and capture indicators.",
    effect: "Turns off readings, text borders, ready and recycled-line indicators.",
    values: { showFurigana: false, showTextIndicators: false, showReadyIndicator: false, showRecycledIndicator: false },
  },
  {
    id: "japanese-readings",
    family: "recipe",
    name: "Japanese readings",
    blurb: "Keep furigana visible.",
    effect: "Japanese · Readings on · Visible on startup.",
    values: { readingLanguage: "japanese", showFurigana: true, hideFuriganaOnStartup: false },
  },
  {
    id: "chinese-readings",
    family: "recipe",
    name: "Chinese readings",
    blurb: "Keep pinyin visible.",
    effect: "Chinese · Readings on · Visible on startup.",
    values: { readingLanguage: "chinese", showFurigana: true, hideFuriganaOnStartup: false },
  },
  {
    id: "controller-ready",
    family: "recipe",
    name: "Controller navigation",
    blurb: "Hold your modifier button + D-pad to select text.",
    effect: "Enables controller navigation in hold mode and hides the overlay until you activate it. Hold your assigned modifier button and use the D-pad to select text. Existing button assignments are kept.",
    values: {
      manualMode: true,
      manualModeInactiveBehavior: "hide-overlay",
      gamepadEnabled: true,
      gamepadControllerEnabled: true,
      gamepadActivationMode: "modifier",
    },
  },
  {
    id: "reading-progress",
    family: "recipe",
    name: "Reading progress",
    blurb: "Show stats and unfinished goals.",
    effect: "Stats on · Goals on · Completed goals hidden. Your selected goals are kept.",
    values: { showLiveStats: true, showLiveGoals: true, hideCompletedGoals: true },
  },
];
let applyingOverlayPreset = false;
let lastAppliedPresetId = null;

function localizeOverlayPreset(preset, useWaylandManualHold) {
  const baseKey = `presets.items.${preset.id}`;
  const isWaylandHold = useWaylandManualHold && preset.id === "manual-hold";
  return {
    ...preset,
    name: _t(`${baseKey}.name`, null, preset.name),
    kicker: preset.kicker ? _t(`${baseKey}.kicker`, null, preset.kicker) : undefined,
    blurb: isWaylandHold
      ? _t(
          "presets.items.manual-hold.blurbWayland",
          null,
          "Hold Shift+Space to reveal the overlay. Release it to return to your game.",
        )
      : _t(`${baseKey}.blurb`, null, preset.blurb),
    effect: isWaylandHold
      ? _t(
          "presets.items.manual-hold.effectWayland",
          null,
          "Push to show · Hold · Shift+Space · Hide when released.",
        )
      : _t(`${baseKey}.effect`, null, preset.effect),
    values: isWaylandHold ? { ...preset.values, showHotkey: "Shift+Space" } : preset.values,
  };
}

function overlayPresetsForSession() {
  const useWayland = Boolean(manualHotkeyRuntimeState.waylandShortcutPortal);
  return OVERLAY_PRESETS.map((preset) => localizeOverlayPreset(preset, useWayland));
}

function getOverlayPresetCardsContainer() {
  return document.getElementById("overlayPresetCards");
}

function isManualModeLocked() {
  return Boolean(document.getElementById("manualMode")?.disabled);
}

function isOverlayPresetUnavailable(preset) {
  return preset.values.manualMode === false && isManualModeLocked();
}

function presetValueMatchesCurrent(key, value) {
  const current = settingBindingState.get(key);
  if (key === "showHotkey") return normalizeHotkeyForComparison(current) === normalizeHotkeyForComparison(value);
  const binding = settingBindingMap.get(key);
  return binding ? areBindingValuesEqual(binding, current, value) : current === value;
}

function isOverlayPresetActive(preset) {
  return Object.entries(preset.values).every(([key, value]) => presetValueMatchesCurrent(key, value));
}

function refreshOverlayPresetStatusLocale() {
  if (!lastAppliedPresetId) return;
  const status = document.getElementById("homePresetStatus");
  if (!status || !status.textContent) return;
  const preset = overlayPresetsForSession().find((entry) => entry.id === lastAppliedPresetId);
  if (preset) {
    status.textContent = _t(
      "presets.appliedStatus",
      { name: preset.name },
      "{name} applied. You can fine-tune the settings below.",
    );
  }
}

async function applyOverlayPreset(presetId) {
  const preset = overlayPresetsForSession().find((entry) => entry.id === presetId);
  if (!preset || applyingOverlayPreset || isOverlayPresetUnavailable(preset)) return;
  applyingOverlayPreset = true;
  refreshActivePresetHighlight();
  try {
    for (const [key, value] of Object.entries(preset.values)) await commitSettingValue(key, value, null);
    lastAppliedPresetId = preset.id;
    const status = document.getElementById("homePresetStatus");
    if (status) {
      status.textContent = _t(
        "presets.appliedStatus",
        { name: preset.name },
        "{name} applied. You can fine-tune the settings below.",
      );
    }
  } finally {
    applyingOverlayPreset = false;
    refreshActivePresetHighlight();
  }
}

function renderOverlayPresetCards() {
  for (const [id, family] of [
    ["overlayPresetCards", "activation"],
    ["overlayRecipeCards", "recipe"],
  ]) {
    const container = document.getElementById(id);
    if (!container) continue;
    container.replaceChildren(
      ...overlayPresetsForSession().filter((preset) => preset.family === family).map((preset) => {
        const card = document.createElement("button");
        card.type = "button";
        card.className = `preset-card ${family === "activation" ? "home-mode-card" : "home-recipe-card"}`;
        card.dataset.presetId = preset.id;
        card.title = preset.effect;
        card.setAttribute("aria-describedby", `preset-effect-${preset.id}`);
        const name = document.createElement("span");
        name.className = "preset-card-name";
        const title = document.createElement("span");
        title.textContent = preset.name;
        const badge = document.createElement("span");
        badge.className = "preset-card-badge";
        badge.textContent = _t("presets.activeBadge", null, "Active");
        name.append(title, badge);
        const blurb = document.createElement("span");
        blurb.className = "preset-card-blurb";
        blurb.textContent = preset.blurb;
        const effect = document.createElement("span");
        effect.className = family === "activation" ? "home-preset-effect" : "sr-only";
        effect.id = `preset-effect-${preset.id}`;
        effect.textContent = preset.effect;
        if (preset.kicker) {
          const kicker = document.createElement("span");
          kicker.className = "home-preset-kicker";
          kicker.textContent = preset.kicker;
          card.append(kicker);
        }
        card.append(name, blurb, effect);
        card.addEventListener("click", () => {
          void applyOverlayPreset(preset.id);
        });
        return card;
      }),
    );
  }
  refreshActivePresetHighlight();
}

function refreshActivePresetHighlight() {
  overlayPresetsForSession().forEach((preset) => {
    const card = document.querySelector(`[data-preset-id="${preset.id}"]`);
    if (!card) return;
    const unavailable = isOverlayPresetUnavailable(preset);
    const active = !unavailable && isOverlayPresetActive(preset);
    card.disabled = unavailable || applyingOverlayPreset;
    card.classList.toggle("active", active);
    card.setAttribute("aria-pressed", String(active));
    card.title = unavailable
      ? _t("presets.pushToShowRequired", null, "Push to show is required on this platform.")
      : preset.effect;
  });
}
