// Window actions, profile status, and platform-specific presentation.
var _t =
  globalThis._gsmOverlayT ||
  (globalThis._gsmOverlayT = function (key, vars, fallback) {
    const i18n = globalThis.GSMOverlayI18n;
    if (i18n && typeof i18n.t === "function") return i18n.t(key, vars, fallback);
    const template = fallback !== undefined ? fallback : key;
    if (!vars || typeof template !== "string") return template;
    return template.replace(/\{(\w+)\}/g, (_, k) => (vars[k] != null ? String(vars[k]) : `{${k}}`));
  });
const { ipcRenderer } = require("electron");

// Inject the shared Manual Mode card markup before the binding system runs so
// its element IDs (manualMode, showHotkey, etc.) are present for the bindings.
GSMManualModeCard.renderInto(document.getElementById("manualModeCardMount"));
const ELECTRON_DOCS_QUERY = "?docusaurus-data-navbar=false&docusaurus-data-sidebar=false&docusaurus-data-footer=false";
const DOCS_URLS = Object.freeze({
  overlay: `https://docs.gamesentenceminer.com/docs/features/overlay${ELECTRON_DOCS_QUERY}`,
  overlayGamepad: `https://docs.gamesentenceminer.com/docs/features/overlay-gamepad${ELECTRON_DOCS_QUERY}`,
});

async function openDocumentationLink(url) {
  try {
    const result = await ipcRenderer.invoke("docs.openWindow", { url });
    if (result && result.success === false) {
      window.open(url, "_blank");
    }
  } catch (error) {
    console.error("Failed to open documentation:", error);
    window.open(url, "_blank");
  }
}

document.querySelectorAll("[data-doc-key]").forEach((button) => {
  button.addEventListener("click", () => {
    const docKey = button.getAttribute("data-doc-key");
    const url = docKey ? DOCS_URLS[docKey] : "";
    if (url) {
      openDocumentationLink(url);
    }
  });
});

let mainBoxStartupWarningAcknowledged = false;
const dictionarySettingsInDesktop = window.gsmEnv?.shell === "tauri";
if (dictionarySettingsInDesktop) {
  document.querySelector('[data-page="system-dictionary"]')?.remove();
  document.getElementById("openYomitanSettings")?.remove();
  document.getElementById("openJitenReaderSettings")?.closest("label")?.remove();
}

let dictionaryReaderStatusMode = null;
let dictionaryReaderErrorDetail = "";
let manualModePlatformLocked = false;

function syncDictionaryReaderUi() {
  const reader = document.getElementById("dictionaryReaderSelection")?.selectedOptions[0]?.textContent || "Yomitan";
  document.querySelectorAll("[data-dictionary-settings-label]").forEach((label) => {
    const suffix = label.dataset.dictionarySettingsLabel || "";
    if (suffix.trim() === "Hotkey") {
      label.textContent = _t("settingsWindow.readerSettingsHotkey", { reader }, "{reader} Settings Hotkey");
    } else if (!suffix) {
      label.textContent = _t("settingsWindow.readerSettings", { reader }, "{reader} Settings");
    } else {
      label.textContent = _t("settingsWindow.readerSettings", { reader }, "{reader} Settings") + suffix;
    }
  });
}

function renderDictionaryReaderStatus() {
  if (dictionarySettingsInDesktop || !dictionaryReaderStatusMode) return;
  const statusEl = document.getElementById("dictionaryReaderStatus");
  if (!statusEl) return;
  if (dictionaryReaderStatusMode === "switching") {
    statusEl.textContent = _t("settingsWindow.switchingReader", null, "Switching dictionary reader…");
  } else if (dictionaryReaderStatusMode === "idle") {
    statusEl.textContent = _t(
      "settingsWindow.manageReaderDescription",
      null,
      "Manage dictionaries, appearance, and lookup behavior for the selected reader.",
    );
  } else if (dictionaryReaderStatusMode === "error") {
    statusEl.textContent = String(
      dictionaryReaderErrorDetail ||
        _t("settingsWindow.switchReaderError", null, "Could not switch dictionary reader."),
    );
  }
}

ipcRenderer.on("select-settings-tab", (_event, tab) => {
  const aliases = { system: dictionarySettingsInDesktop ? "system-tokenizer" : "system-dictionary", lookup: "reading-jiten", hotkeys: "interaction-hotkeys", general: "overview-start" };
  if (typeof tab === "string" && tab) updateSettingsTabVisibility(aliases[tab] || tab);
});
ipcRenderer.on("dictionary-reader-switching", (_event, switching) => {
  if (dictionarySettingsInDesktop) return;
  document.getElementById("dictionaryReaderSelection").disabled = switching;
  document.getElementById("openDictionarySettings").disabled = switching;
  document.getElementById("openYomitanSettings").disabled = switching;
  dictionaryReaderStatusMode = switching ? "switching" : "idle";
  dictionaryReaderErrorDetail = "";
  renderDictionaryReaderStatus();
});
ipcRenderer.on("dictionary-reader-error", (_event, message) => {
  if (dictionarySettingsInDesktop) return;
  dictionaryReaderStatusMode = "error";
  dictionaryReaderErrorDetail = message ? String(message) : "";
  renderDictionaryReaderStatus();
});
document.getElementById("openDictionarySettings")?.addEventListener("click", () => {
  ipcRenderer.send("open-yomitan-settings");
});
let overlayProfileState = {
  enabled: false,
  activeProfileName: "Default",
  currentGSMProfileName: "Default",
  profiles: [],
};
function normalizeProfileState(profileState = {}) {
  const profiles = Array.isArray(profileState.profiles) ? profileState.profiles : [];
  return {
    enabled: profileState.enabled === true,
    activeProfileName: String(profileState.activeProfileName || "Default"),
    currentGSMProfileName: String(profileState.currentGSMProfileName || "Default"),
    profiles: profiles
      .filter((profile) => profile && typeof profile === "object" && typeof profile.name === "string")
      .map((profile) => ({
        name: profile.name,
        scenes: Array.isArray(profile.scenes)
          ? profile.scenes.filter((scene) => typeof scene === "string" && scene.trim())
          : [],
        active: profile.active === true,
        current: profile.current === true,
        hasOverlaySettings: profile.hasOverlaySettings === true,
      })),
  };
}

function renderOverlayProfileState() {
  window.GSMSettingsHome?.refresh();
  const activeName = document.getElementById("overlayActiveProfileName");
  const currentName = document.getElementById("overlayCurrentGsmProfileName");
  const list = document.getElementById("overlayProfilesList");

  if (activeName) {
    activeName.textContent = overlayProfileState.enabled
      ? overlayProfileState.activeProfileName
      : _t("settingsWindow.profileDisabled", null, "Disabled");
  }
  if (currentName) {
    currentName.textContent = overlayProfileState.currentGSMProfileName;
  }
  if (!list) return;

  if (overlayProfileState.profiles.length === 0) {
    const card = document.createElement("div");
    card.className = "profile-card";
    const empty = document.createElement("div");
    empty.className = "profile-card-scenes";
    empty.textContent = _t("settingsWindow.noProfilesFound", null, "No GSM profiles found.");
    card.appendChild(empty);
    list.replaceChildren(card);
    return;
  }

  list.replaceChildren(
    ...overlayProfileState.profiles.map((profile) => {
      const card = document.createElement("div");
      card.className = "profile-card";
      card.classList.toggle(
        "active",
        overlayProfileState.enabled && profile.name === overlayProfileState.activeProfileName,
      );
      card.classList.toggle("current", profile.current);

      const header = document.createElement("div");
      header.className = "profile-card-header";

      const name = document.createElement("div");
      name.className = "profile-card-name";
      name.textContent = profile.name;
      header.appendChild(name);

      if (overlayProfileState.enabled && profile.name === overlayProfileState.activeProfileName) {
        const badge = document.createElement("span");
        badge.className = "profile-card-badge";
        badge.textContent = _t("settingsWindow.profileActiveBadge", null, "Active");
        header.appendChild(badge);
      } else if (profile.current) {
        const badge = document.createElement("span");
        badge.className = "profile-card-badge";
        badge.textContent = _t("settingsWindow.profileGsmBadge", null, "GSM");
        header.appendChild(badge);
      }

      const scenes = document.createElement("div");
      scenes.className = "profile-card-scenes";
      scenes.textContent =
        profile.scenes.length > 0
          ? _t("settingsWindow.profileScenes", { scenes: profile.scenes.join(", ") }, "Scenes: {scenes}")
          : _t("settingsWindow.noScenesAssigned", null, "No scenes assigned");

      card.appendChild(header);
      card.appendChild(scenes);
      return card;
    }),
  );
}

function updateOverlayProfileState(profileState = {}) {
  overlayProfileState = normalizeProfileState(profileState);
  if (settingBindingMap.has("overlaySettingsProfilesEnabled")) {
    setSettingValueWithoutPersist("overlaySettingsProfilesEnabled", overlayProfileState.enabled);
  }
  renderOverlayProfileState();
}

function updateFadeTextIndicatorsState() {
  const showIndicators = document.getElementById("showTextIndicators");
  const fadeIndicators = document.getElementById("fadeTextIndicators");
  if (!showIndicators || !fadeIndicators) return;
  const enabled = showIndicators.checked;
  fadeIndicators.disabled = !enabled;
  const fadeLabel = fadeIndicators.closest("label");
  if (fadeLabel) {
    fadeLabel.style.opacity = enabled ? "1" : "0.55";
  }
}

function showMainBoxStartupWarning() {
  const modal = document.getElementById("main-box-warning-modal");
  if (modal) modal.classList.add("visible");
}

function acknowledgeMainBoxStartupWarning() {
  const modal = document.getElementById("main-box-warning-modal");
  if (modal) modal.classList.remove("visible");
  if (!mainBoxStartupWarningAcknowledged) {
    mainBoxStartupWarningAcknowledged = true;
    handleSettingChange("mainBoxStartupWarningAcknowledged", true);
  }
}

async function applyPlatformSpecifics() {
  const platform = await ipcRenderer.invoke("get-effective-platform");
  document.getElementById("windows-gamepad-listeners").hidden = (window.gsmEnv?.platform || globalThis.process?.platform) !== "win32";

  GSMSettingsNavigation.setPageAvailable("capture-alignment", platform !== "win32");
  const textOffsetGroup = document.getElementById("text-offset-group");
  if (textOffsetGroup) textOffsetGroup.style.display = platform === "win32" ? "none" : "";
  const magpieLabel = document.getElementById("magpie-compatibility-label");
  if (magpieLabel) magpieLabel.style.display = platform === "win32" ? "" : "none";
  const manualModeCheckbox = document.getElementById("manualMode");
  if (manualModeCheckbox) {
    const locked = platform !== "win32" && !(platform === "linux" && window.gsmEnv?.shell === "tauri");
    manualModePlatformLocked = locked;
    if (locked) {
      if (settingBindingMap.has("manualMode")) setSettingValueWithoutPersist("manualMode", true);
      else manualModeCheckbox.checked = true;
    }
    manualModeCheckbox.disabled = locked;
    const label = manualModeCheckbox.closest("label");
    if (label) {
      label.title = locked
        ? _t("settingsWindow.pushToShowRequired", null, "Push to Show is required on this platform.")
        : "";
    }
  }

  const platformOverrideInput = document.getElementById("platform-override");
  const derivedPlatformOverride = platform !== (window.gsmEnv?.platform || globalThis.process?.platform) ? platform : null;
  if (platformOverrideInput) {
    platformOverrideInput.value = derivedPlatformOverride || "null";
  }
  if (settingBindingMap.has("platformOverride")) {
    setSettingValueWithoutPersist("platformOverride", derivedPlatformOverride);
  }
  syncManualHotkeyStatusUi();
  refreshAllResetButtons();
  refreshActivePresetHighlight();
}

// Unified settings change handler
// element is optional - if provided we'll check element.disabled there
async function handleSettingChange(settingKey, value, element) {
  // If the control element is disabled, ignore the change
  try {
    if (element && element.disabled) return;
  } catch (e) {
    // ignore
  }

  // Linux-specific setting restrictions can be added here if needed

  console.log(`Setting changed: ${settingKey} = ${value}`);
  ipcRenderer.send("setting-changed", { key: settingKey, value: value });
}

function refreshSettingsWindowLocale() {
  syncDictionaryReaderUi();
  renderDictionaryReaderStatus();
  renderOverlayProfileState();
  const manualModeCheckbox = document.getElementById("manualMode");
  const label = manualModeCheckbox?.closest("label");
  if (label) {
    label.title = manualModePlatformLocked
      ? _t("settingsWindow.pushToShowRequired", null, "Push to Show is required on this platform.")
      : "";
  }
}
