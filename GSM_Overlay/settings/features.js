// Settings IPC updates, goals, tokenizer state, and recommended setups.
var _t =
  globalThis._gsmOverlayT ||
  (globalThis._gsmOverlayT = function (key, vars, fallback) {
    const i18n = globalThis.GSMOverlayI18n;
    if (i18n && typeof i18n.t === "function") return i18n.t(key, vars, fallback);
    const template = fallback !== undefined ? fallback : key;
    if (!vars || typeof template !== "string") return template;
    return template.replace(/\{(\w+)\}/g, (_, k) => (vars[k] != null ? String(vars[k]) : `{${k}}`));
  });

let lastCoverageHistory = null;
let lastMonitorList = null;

function updateCoverageIgnoreButtons(value) {
  const rules = new Set(String(value ?? '').split('\n').map(line => line.trim().toLowerCase().replace(/^class:\s*/, 'class:')));
  for (const button of document.querySelectorAll('#coverage-history button')) {
    button.disabled = rules.has(button.dataset.rule.toLowerCase());
    button.textContent = button.disabled
      ? _t('settingsFeatures.coverage.ignored', null, 'Ignored')
      : _t('settingsFeatures.coverage.ignore', null, 'Ignore');
  }
}

function renderCoverageHistory(history) {
  lastCoverageHistory = Array.isArray(history) ? history : [];
  const list = document.getElementById('coverage-history');
  list.replaceChildren();
  const field = document.getElementById('windowCoverageExclusions');
  for (const entry of lastCoverageHistory) {
    if (!entry || typeof entry.rule !== 'string' || !entry.rule.trim() || /[\r\n]/.test(entry.rule)) continue;
    const row = document.createElement('div');
    row.className = 'coverage-history-row';
    const info = document.createElement('div');
    const name = entry.rule.startsWith('window:') ? entry.rule.slice(7) : entry.rule;
    info.textContent = name;
    const status = document.createElement('div');
    status.className = 'hotkey-info';
    const time = new Date(entry.time).toLocaleTimeString(globalThis.GSMOverlayI18n?.intlLocale?.());
    if (entry.active) {
      status.textContent = entry.hiding
        ? _t('settingsFeatures.coverage.hidingNow', null, 'Hiding text now')
        : _t('settingsFeatures.coverage.overlappingOff', null, 'Overlapping text · hiding is off');
    } else {
      status.textContent = entry.hiding
        ? _t('settingsFeatures.coverage.lastHidAt', { time }, 'Last hid text at {time}')
        : _t('settingsFeatures.coverage.lastOverlappedAt', { time }, 'Last overlapped text at {time}');
    }
    info.append(status);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'secondary';
    button.dataset.rule = entry.rule;
    button.setAttribute('aria-label', _t('settingsFeatures.coverage.ignoreAria', { name }, 'Ignore {name}'));
    button.addEventListener('click', () => {
      const existing = field.value.trimEnd();
      void commitSettingValue('windowCoverageExclusions', existing ? existing + '\n' + entry.rule : entry.rule, field);
    });
    row.append(info, button);
    list.append(row);
  }
  if (!list.childElementCount) {
    const empty = document.createElement('p');
    empty.className = 'hotkey-info';
    empty.textContent = _t('settingsFeatures.coverage.empty', null, 'No windows have covered text this session.');
    list.append(empty);
  }
  updateCoverageIgnoreButtons(field.value);
}

ipcRenderer.on('coverage-history', (_event, history) => renderCoverageHistory(history));

document.getElementById("openOffsetHelper").addEventListener("click", () => {
  ipcRenderer.send("open-offset-helper");
});

document.getElementById("selectOcrAreaButton").addEventListener("click", () => {
  ipcRenderer.send("overlay-select-ocr-area");
});

// Populate the monitor dropdown from the backend-provided monitor list, preserving selection.
function populateMonitorOptions(monitors) {
  const select = document.getElementById("monitor_to_capture");
  if (!select || !Array.isArray(monitors) || monitors.length === 0) {
    return;
  }
  lastMonitorList = monitors;
  select.innerHTML = "";
  monitors.forEach((label, index) => {
    const option = document.createElement("option");
    option.value = String(index);
    option.textContent =
      typeof label === "string" && label.trim()
        ? label
        : _t("settingsFeatures.monitorFallback", { number: index + 1 }, "Monitor {number}");
    select.appendChild(option);
  });
  // Restore the active monitor index (tracked even when options weren't populated yet).
  const current = String(desiredMonitorToCapture);
  if (select.querySelector(`option[value="${current}"]`)) {
    select.value = current;
  }
}

ipcRenderer.on("gsm-overlay-monitors", (event, monitors) => {
  populateMonitorOptions(monitors);
});

document.getElementById("resetOffset").addEventListener("click", () => {
  void commitSettingValue("offsetX", 0, document.getElementById("offsetX"));
  void commitSettingValue("offsetY", 0, document.getElementById("offsetY"));
});

document.getElementById("ack-main-box-warning").addEventListener("click", () => {
  acknowledgeMainBoxStartupWarning();
});

document.getElementById("openJitenReaderSettings")?.addEventListener("click", () => {
  ipcRenderer.send("open-jiten-reader-settings");
});

document.getElementById("openYomitanSettings")?.addEventListener("click", () => {
  ipcRenderer.send("open-yomitan-settings");
});

const openGSMProfileSettingsButton = document.getElementById("openGSMProfileSettings");
if (openGSMProfileSettingsButton) {
  openGSMProfileSettingsButton.addEventListener("click", () => {
    ipcRenderer.send("open-gsm-profile-settings");
  });
}

function buildResolvedUserSettings(userSettings = {}) {
  return {
    ...userSettings,
    hideCoveredText: userSettings.hideCoveredText !== false,
    showTextIndicators:
      userSettings.showTextIndicators !== undefined ? userSettings.showTextIndicators !== false : true,
    fadeTextIndicators:
      userSettings.fadeTextIndicators !== undefined
        ? userSettings.fadeTextIndicators === true
        : userSettings.showTextBackground === true,
    showRecycledIndicator: userSettings.showRecycledIndicator !== false,
    showLiveStats: userSettings.showLiveStats !== false,
    showLiveGoals: userSettings.showLiveGoals !== false,
    hideCompletedGoals: userSettings.hideCompletedGoals !== false,
    hideLiveStatsOnTextOverlap: userSettings.hideLiveStatsOnTextOverlap !== false,
    liveStatsScope: normalizeLiveStatsScopeValue(userSettings.liveStatsScope),
    liveStatsDisplayModeV2: normalizeLiveStatsDisplayModeValue(userSettings.liveStatsDisplayModeV2),
    liveStatsLayoutV2: normalizeLiveStatsLayoutValue(userSettings.liveStatsLayoutV2),
    liveStatsAutoHideSeconds: clampNumericValue(userSettings.liveStatsAutoHideSeconds, 5, 0, 60, true),
    liveStatsPositionMode: normalizeLiveStatsPositionModeValue(userSettings.liveStatsPositionMode),
    liveStatsFields: normalizeLiveStatsFieldsValue(userSettings.liveStatsFields),
    pomodoroEnabled: userSettings.pomodoroEnabled === true,
    pomodoroWorkMinutes: clampNumericValue(userSettings.pomodoroWorkMinutes, 25, 1, 180, true),
    pomodoroBreakMinutes: clampNumericValue(userSettings.pomodoroBreakMinutes, 5, 1, 180, true),
    pomodoroAutoStart: userSettings.pomodoroAutoStart === true,
    manualModeInactiveBehavior: normalizeManualModeInactiveBehaviorValue(userSettings.manualModeInactiveBehavior),
    furiganaWordFilter: normalizeFuriganaWordFilterValue(userSettings.furiganaWordFilter),
    enableJitenReader: userSettings.enableJitenReader !== false,
    jitenHighlightingEnabled: userSettings.jitenHighlightingEnabled === true,
    showJitenGradingButtons: userSettings.showJitenGradingButtons !== false,
    gamepadEnabled: userSettings.gamepadEnabled !== false,
    gamepadTokenMode: userSettings.gamepadTokenMode !== false,
    gamepadAutoConfirmSelection: userSettings.gamepadAutoConfirmSelection !== false,
    gamepadFocusOverlayOnEntry: userSettings.gamepadFocusOverlayOnEntry !== false,
    gamepadShowModeIndicator: userSettings.gamepadShowModeIndicator !== false,
    gamepadShowNavigationStatus: userSettings.gamepadShowNavigationStatus !== false,
    gamepadControllerEnabled: userSettings.gamepadControllerEnabled !== false,
    gamepadXinputEnabled: userSettings.gamepadXinputEnabled !== false,
    gamepadDinputEnabled: userSettings.gamepadDinputEnabled === true,
    gamepadKeyboardEnabled: userSettings.gamepadKeyboardEnabled !== false,
    gamepadDeviceBlacklist: normalizeGamepadDeviceBlacklistValue(userSettings.gamepadDeviceBlacklist),
  };
}

function applyPreloadedSettings(userSettings = {}, defaultSettings = {}, runtimeSettings = {}) {
  renderCoverageHistory(runtimeSettings.coverageHistory);
  const resolvedSettings = buildResolvedUserSettings(userSettings);
  overlaySettingDefaults = {
    ...defaultSettings,
    platformOverride: null,
  };
  const waylandShortcutPortal = runtimeSettings.waylandShortcutPortal === true;
  const portalModeChanged = waylandShortcutPortal !== Boolean(manualHotkeyRuntimeState.waylandShortcutPortal);
  manualHotkeyRuntimeState = {
    ...manualHotkeyRuntimeState,
    waylandShortcutPortal,
    backend: runtimeSettings.manualHotkeyBackend || manualHotkeyRuntimeState.backend,
    backendReason: runtimeSettings.manualHotkeyBackendReason || manualHotkeyRuntimeState.backendReason,
    assignedHotkey: runtimeSettings.manualHotkeyAssigned || null,
    keyboardAvailable: runtimeSettings.manualHotkeyKeyboardAvailable !== false,
    keyboardError: runtimeSettings.manualHotkeyKeyboardError || null,
  };
  if (portalModeChanged) renderOverlayPresetCards();
  mainBoxStartupWarningAcknowledged = resolvedSettings.mainBoxStartupWarningAcknowledged === true;

  settingBindingMap.forEach((binding) => {
    const defaultValue = getBindingDefaultValue(binding);
    if (defaultValue !== undefined) {
      setSettingValueWithoutPersist(binding.key, defaultValue);
    }
  });

  Object.entries(resolvedSettings).forEach(([key, value]) => {
    if (settingBindingMap.has(key)) {
      setSettingValueWithoutPersist(key, value);
    }
  });

  if (resolvedSettings.weburl1 !== undefined) {
    const wsUrl1 = document.getElementById("wsUrl1");
    if (wsUrl1) wsUrl1.value = resolvedSettings.weburl1;
  }
  if (resolvedSettings.weburl2 !== undefined) {
    const wsUrl2 = document.getElementById("wsUrl2");
    if (wsUrl2) wsUrl2.value = resolvedSettings.weburl2;
  }
  if (resolvedSettings.texthookerUrl !== undefined) {
    document.getElementById("texthookerUrl").value = resolvedSettings.texthookerUrl;
  }

  syncShowMainBoxStartupUi();
  syncJitenReaderUi(resolvedSettings.enableJitenReader !== false);
  syncDisableInteractionSubOptionsUi();
  syncReadingLanguageUi();
  setGamepadDeviceBlacklist(resolvedSettings.gamepadDeviceBlacklist, { persist: false, send: false });
  updateControllerActivationFieldState();
  updateTokenizerBackendFieldState();
  syncManualHotkeyStatusUi();
  refreshAllResetButtons();

  setOverlayGoalsSelection(resolvedSettings.overlayGoals);
  loadOverlayGoalsPicker();

  const configuredPort = Number.parseInt(resolvedSettings.gamepadServerPort, 10) || 7276;
  checkGamepadServerStatus(configuredPort);
  connectGamepadStatusSocket(configuredPort);
  void applyPlatformSpecifics();
}

ipcRenderer.on(
  "preload-settings",
  (event, { userSettings, websocketStates, defaultSettings, runtimeSettings, profileState }) => {
    applyPreloadedSettings(userSettings, defaultSettings, runtimeSettings);
    updateOverlayProfileState(profileState);
    updateWebSocketStatus("ws1", websocketStates.ws1);
    updateWebSocketStatus("ws2", websocketStates.ws2);
    // Reveal only after saved values and the requested tab have painted.
    requestAnimationFrame(() => requestAnimationFrame(() => {
      ipcRenderer.send('overlay-settings-painted');
    }));
  },
);

ipcRenderer.on("overlay-profile-state-updated", (event, profileState = {}) => {
  updateOverlayProfileState(profileState);
});

ipcRenderer.on("settings-updated", (event, updatedSettings = {}) => {
  Object.entries(updatedSettings).forEach(([key, value]) => {
    if (key === "manualHotkeyBackend") {
      manualHotkeyRuntimeState.backend = value || manualHotkeyRuntimeState.backend;
      return;
    }
    if (key === "manualHotkeyBackendReason") {
      manualHotkeyRuntimeState.backendReason = value || manualHotkeyRuntimeState.backendReason;
      return;
    }
    if (key === "manualHotkeyKeyboardAvailable") {
      manualHotkeyRuntimeState.keyboardAvailable = value !== false;
      return;
    }
    if (key === "manualHotkeyKeyboardError") {
      manualHotkeyRuntimeState.keyboardError = value || null;
      return;
    }
    if (key === "manualHotkeyAssigned") {
      manualHotkeyRuntimeState.assignedHotkey = value || null;
      return;
    }
    if (key === "gamepadDeviceBlacklist") {
      setGamepadDeviceBlacklist(value, { persist: false, send: true });
      return;
    }
    if (key === "overlayGoals") {
      setOverlayGoalsSelection(value);
      renderOverlayGoalsPicker();
      return;
    }

    if (settingBindingMap.has(key)) {
      setSettingValueWithoutPersist(key, value);
    }
  });

  syncManualHotkeyStatusUi();
  refreshAllResetButtons();
  refreshActivePresetHighlight();
});

// ---- Overlay goals picker (Stats tab) ----
// The goals page only defines goals; here the user picks which active goals the
// live-stats widget shows (and in which view). Selection persists as the
// overlayGoals overlay setting; the widget filters the server feed by it.
let overlayGoalsSelection = {};
let overlayGoalsActive = [];
let overlayGoalsRefreshBound = false;
let overlayGoalsLoadState = "idle";

function normalizeOverlayGoalsValue(value) {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const normalized = {};
  Object.keys(source).forEach((goalId) => {
    const cfg = source[goalId];
    if (!cfg || typeof cfg !== "object") return;
    normalized[goalId] = {
      enabled: cfg.enabled === true,
      view: cfg.view === "overall" ? "overall" : "today",
    };
  });
  return normalized;
}

function setOverlayGoalsSelection(value) {
  overlayGoalsSelection = normalizeOverlayGoalsValue(value);
}

function persistOverlayGoalsSelection() {
  ipcRenderer.send("setting-changed", { key: "overlayGoals", value: overlayGoalsSelection });
}

function handleOverlayGoalToggle(goalId, enabled) {
  const existing = overlayGoalsSelection[goalId] || { enabled: false, view: "today" };
  overlayGoalsSelection[goalId] = { ...existing, enabled: enabled === true };
  persistOverlayGoalsSelection();
}

function handleOverlayGoalViewChange(goalId, view) {
  const existing = overlayGoalsSelection[goalId] || { enabled: false, view: "today" };
  overlayGoalsSelection[goalId] = { ...existing, view: view === "overall" ? "overall" : "today" };
  persistOverlayGoalsSelection();
}

function renderOverlayGoalsPicker() {
  const list = document.getElementById("overlayGoalsList");
  if (!list) return;
  list.replaceChildren();

  if (overlayGoalsLoadState === "loading") {
    const loading = document.createElement("div");
    loading.className = "overlay-goals-empty";
    loading.textContent = _t("settingsFeatures.goals.loading", null, "Loading goals…");
    list.appendChild(loading);
    return;
  }

  if (overlayGoalsLoadState === "error") {
    const err = document.createElement("div");
    err.className = "overlay-goals-empty";
    err.textContent = _t("settingsFeatures.goals.loadError", null, "Could not load goals (is GSM running?).");
    list.appendChild(err);
    return;
  }

  if (!Array.isArray(overlayGoalsActive) || overlayGoalsActive.length === 0) {
    const empty = document.createElement("div");
    empty.className = "overlay-goals-empty";
    empty.textContent = _t(
      "settingsFeatures.goals.empty",
      null,
      "No active goals. Create goals on the Goals page, then refresh.",
    );
    list.appendChild(empty);
    return;
  }

  overlayGoalsActive.forEach((goal) => {
    const cfg = overlayGoalsSelection[goal.id] || { enabled: false, view: "today" };

    const row = document.createElement("div");
    row.className = "overlay-goal-row";

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "overlay-goal-checkbox";
    checkbox.checked = cfg.enabled === true;
    checkbox.addEventListener("change", () => handleOverlayGoalToggle(goal.id, checkbox.checked));
    row.appendChild(checkbox);

    const name = document.createElement("span");
    name.className = "overlay-goal-name";
    name.textContent = `${goal.icon || "🎯"} ${goal.name || _t("settingsFeatures.goals.defaultName", null, "Goal")}`;
    name.title = name.textContent;
    row.appendChild(name);

    const view = document.createElement("select");
    view.className = "overlay-goal-view";
    const todayOpt = document.createElement("option");
    todayOpt.value = "today";
    todayOpt.textContent = _t("settingsFeatures.goals.viewToday", null, "Today");
    const overallOpt = document.createElement("option");
    overallOpt.value = "overall";
    overallOpt.textContent = _t("settingsFeatures.goals.viewOverall", null, "Overall");
    view.appendChild(todayOpt);
    view.appendChild(overallOpt);
    view.value = cfg.view === "overall" ? "overall" : "today";
    view.addEventListener("change", () => handleOverlayGoalViewChange(goal.id, view.value));
    row.appendChild(view);

    list.appendChild(row);
  });
}

async function loadOverlayGoalsPicker() {
  if (!overlayGoalsRefreshBound) {
    const refreshBtn = document.getElementById("overlayGoalsRefresh");
    if (refreshBtn) {
      refreshBtn.addEventListener("click", () => loadOverlayGoalsPicker());
      overlayGoalsRefreshBound = true;
    }
  }
  overlayGoalsLoadState = "loading";
  renderOverlayGoalsPicker();
  try {
    const result = await ipcRenderer.invoke("overlay-get-active-goals");
    overlayGoalsActive = Array.isArray(result?.goals) ? result.goals : [];
    overlayGoalsLoadState = "loaded";
    renderOverlayGoalsPicker();
  } catch (error) {
    console.error("Failed to load overlay goals:", error);
    overlayGoalsLoadState = "error";
    renderOverlayGoalsPicker();
  }
}

// Handle websocket status updates
function updateWebSocketStatus(type, isConnected) {
  const statusElement = document.getElementById(type === "ws1" ? "wsstatus1" : "wsstatus2");
  if (!statusElement) return;
  statusElement.className = `status-indicator ${isConnected ? "connected" : "disconnected"}`;
}

ipcRenderer.on("websocket-closed", (event, type) => {
  updateWebSocketStatus(type, false);
});

ipcRenderer.on("websocket-opened", (event, type) => {
  updateWebSocketStatus(type, true);
});

// ==================== Sudachi Download Progress ====================

const SUDACHI_STAGE_FALLBACKS = {
  ready: "Dictionary already downloaded ✓",
  downloading: "Downloading Sudachi dictionary...",
  verifying: "Verifying checksum...",
  extracting: "Extracting dictionary...",
  done: "Sudachi dictionary ready!",
  error: "Download failed",
};
let lastSudachiProgressData = null;

function getSudachiStageLabel(stage) {
  return Object.prototype.hasOwnProperty.call(SUDACHI_STAGE_FALLBACKS, stage)
    ? _t(`settingsFeatures.sudachi.stage.${stage}`, null, SUDACHI_STAGE_FALLBACKS[stage])
    : stage;
}

function renderSudachiProgressText(data) {
  const label = document.getElementById("sudachiProgressLabel");
  const percent = document.getElementById("sudachiProgressPercent");
  const errorEl = document.getElementById("sudachiProgressError");
  if (!label || !percent || !errorEl) return;

  const stage = data.stage || "downloading";
  const pct = Math.min(100, Math.max(0, data.percent || 0));

  label.textContent = getSudachiStageLabel(stage);
  if (stage === "error") {
    percent.textContent = "";
    errorEl.textContent = data.error || _t("settingsFeatures.sudachi.unknownError", null, "Unknown error");
  } else if (stage === "downloading") {
    if (data.totalBytes) {
      const downloadedMB = ((data.totalBytes * pct) / 100 / 1024 / 1024).toFixed(1);
      const totalMB = (data.totalBytes / 1024 / 1024).toFixed(1);
      percent.textContent = _t(
        "settingsFeatures.sudachi.downloadProgress",
        { downloaded: downloadedMB, total: totalMB, percent: pct },
        "{downloaded} / {total} MB ({percent}%)",
      );
    } else {
      percent.textContent = pct > 0 ? pct + "%" : "";
    }
  } else {
    percent.textContent = "";
  }
}

function updateSudachiProgress(data) {
  lastSudachiProgressData = data;
  const container = document.getElementById("sudachiProgressContainer");
  const fill = document.getElementById("sudachiProgressFill");
  const errorEl = document.getElementById("sudachiProgressError");
  if (!container) return;

  const stage = data.stage || "downloading";
  const pct = Math.min(100, Math.max(0, data.percent || 0));

  // Remove all state classes
  container.classList.remove("error", "done", "extracting", "verifying", "ready");

  if (stage === "ready") {
    container.classList.add("visible", "done", "ready");
    renderSudachiProgressText(data);
    fill.style.width = "100%";
    errorEl.style.display = "none";
    // Auto-hide after 3 seconds
    setTimeout(() => {
      container.classList.remove("visible");
    }, 3000);
    return;
  }

  if (stage === "error") {
    container.classList.add("visible", "error");
    renderSudachiProgressText(data);
    fill.style.width = "100%";
    errorEl.style.display = "block";
    return;
  }

  if (stage === "done") {
    container.classList.add("visible", "done");
    renderSudachiProgressText(data);
    fill.style.width = "100%";
    errorEl.style.display = "none";
    // Auto-hide after 4 seconds
    setTimeout(() => {
      container.classList.remove("visible");
    }, 4000);
    return;
  }

  container.classList.add("visible");
  if (stage === "extracting" || stage === "verifying") {
    container.classList.add(stage);
  }
  renderSudachiProgressText(data);
  errorEl.style.display = "none";

  if (stage === "downloading") {
    fill.style.width = pct + "%";
  } else {
    fill.style.width = "100%";
  }
}

ipcRenderer.on("sudachi-progress", (event, data) => {
  updateSudachiProgress(data);
});

ipcRenderer.on("update-offset-values", (event, { offsetX, offsetY }) => {
  setSettingValueWithoutPersist("offsetX", offsetX);
  setSettingValueWithoutPersist("offsetY", offsetY);
});

const tokenizerFields = document.querySelectorAll("[data-tokenizer-setting]");

function updateTokenizerBackendFieldState() {
  const backend = normalizeTokenizerBackendValue(
    settingBindingState.get("gamepadTokenizerBackend") || document.getElementById("gamepadTokenizerBackend")?.value,
  );
  const usesSudachi = backend === "sudachi";
  const usesYomitanBridge = backend === "yomitan-bridge";
  const usesYomitanApi = backend === "yomitan-api";
  const usesYomitan = usesYomitanBridge || usesYomitanApi;
  const usesJiten = backend === "jiten-api";
  const usesJpdb = backend === "jpdb-api";

  const visible = {
    sudachi: usesSudachi,
    "yomitan-url": usesYomitanApi,
    "yomitan-scan": usesYomitan,
    "jiten-key": usesJiten,
    "jpdb-key": usesJpdb,
  };
  for (const field of tokenizerFields) {
    field.style.display = visible[field.dataset.tokenizerSetting] ? "" : "none";
  }

  [
    { ids: ["gamepadSudachiDictionary", "furiganaSudachiDictionary"], disabled: !usesSudachi },
    { ids: ["gamepadYomitanApiUrl", "furiganaYomitanApiUrl"], disabled: !usesYomitanApi },
    { ids: ["gamepadYomitanScanLength", "furiganaYomitanScanLength"], disabled: !usesYomitan },
    { ids: ["gamepadJitenApiKey", "furiganaJitenApiKey"], disabled: !usesJiten },
    { ids: ["gamepadJpdbApiKey", "furiganaJpdbApiKey"], disabled: !usesJpdb },
  ].forEach(({ ids, disabled }) => {
    ids.forEach((id) => {
      const input = document.getElementById(id);
      if (input) {
        input.disabled = disabled;
      }
    });
  });

  refreshAllResetButtons();
}

function updateControllerActivationFieldState() {
  const gamepadEnabledInput = document.getElementById("gamepadEnabled");
  const activationModeInput = document.getElementById("gamepadActivationMode");
  const controllerEnabledInput = document.getElementById("gamepadControllerEnabled");
  const modifierButtonInput = document.getElementById("gamepadModifierButton");
  const toggleButtonInput = document.getElementById("gamepadToggleButton");

  if (
    !gamepadEnabledInput ||
    !activationModeInput ||
    !controllerEnabledInput ||
    !modifierButtonInput ||
    !toggleButtonInput
  ) {
    return;
  }

  const gamepadEnabled = gamepadEnabledInput.checked !== false;
  const controllerActivationEnabled = controllerEnabledInput.checked !== false;
  const disableActivationButtons = !gamepadEnabled || !controllerActivationEnabled;
  const isModifierMode = activationModeInput.value === "modifier";

  modifierButtonInput.disabled = disableActivationButtons;
  toggleButtonInput.disabled = disableActivationButtons;
  stopGamepadBindingCaptureIfDisabled();

  const modifierLabel = modifierButtonInput.closest("label");
  const toggleLabel = toggleButtonInput.closest("label");
  const activeOpacity = disableActivationButtons ? "0.5" : "1";
  const inactiveOpacity = "0.5";

  if (modifierLabel) {
    modifierLabel.style.opacity = isModifierMode ? activeOpacity : inactiveOpacity;
  }
  if (toggleLabel) {
    toggleLabel.style.opacity = isModifierMode ? inactiveOpacity : activeOpacity;
  }
  refreshAllResetButtons();
}

// Status requests never download; only this explicit setup/retry action does.
let sudachiSetupBusy = false;
let lastSudachiSetupState = null;
let lastSudachiSetupError = null;

function renderSudachiSetupStatus() {
  const statusEl = document.getElementById('sudachiSetupStatus');
  if (!statusEl) return;
  if (lastSudachiSetupError !== null) {
    statusEl.textContent = _t(
      'settingsFeatures.sudachi.setup.unreachable',
      { error: lastSudachiSetupError },
      'Could not reach Japanese dictionary setup. Start GSM and retry. {error}',
    );
    return;
  }
  if (!lastSudachiSetupState) return;
  const state = lastSudachiSetupState;
  const labels = {
    ready: _t('settingsFeatures.sudachi.setup.ready', null, 'Japanese dictionary ready.'),
    installed: _t('settingsFeatures.sudachi.setup.ready', null, 'Japanese dictionary ready.'),
    installing: _t('settingsFeatures.sudachi.setup.installing', null, 'Downloading and preparing the shared Japanese dictionary...'),
    setup_required: _t(
      'settingsFeatures.sudachi.setup.required',
      null,
      'Japanese dictionary setup required. Choose an edition and click Download / Retry.',
    ),
    error: _t('settingsFeatures.sudachi.setup.error', null, 'Dictionary setup failed. Check your connection and retry.'),
  };
  statusEl.textContent =
    (labels[state.state] || labels.setup_required)
    + (state.dictionary
      ? ' ' + _t('settingsFeatures.sudachi.setup.sharedEdition', { dictionary: state.dictionary }, 'Shared edition: {dictionary}.')
      : '')
    + (state.error ? ` ${state.error}` : '');
}

async function refreshSudachiSetup(action = 'status') {
  const statusEl = document.getElementById('sudachiSetupStatus');
  const button = document.getElementById('sudachiSetupRetry');
  if (!statusEl || !button || sudachiSetupBusy) return;
  sudachiSetupBusy = true;
  try {
    const state = await ipcRenderer.invoke('sudachi-setup', {
      action,
      dictionary: action === 'install' ? settingBindingState.get('gamepadSudachiDictionary') : undefined,
    });
    button.disabled = state.state === 'installing';
    lastSudachiSetupState = state;
    lastSudachiSetupError = null;
    renderSudachiSetupStatus();
  } catch (error) {
    button.disabled = false;
    lastSudachiSetupState = null;
    lastSudachiSetupError = error.message;
    renderSudachiSetupStatus();
  } finally { sudachiSetupBusy = false; }
}

function refreshSettingsFeaturesLocale() {
  if (lastCoverageHistory !== null) renderCoverageHistory(lastCoverageHistory);
  if (lastMonitorList !== null) populateMonitorOptions(lastMonitorList);
  if (overlayGoalsLoadState !== "idle") renderOverlayGoalsPicker();
  if (lastSudachiProgressData && document.getElementById("sudachiProgressContainer")?.classList.contains("visible")) {
    renderSudachiProgressText(lastSudachiProgressData);
  }
  if (lastSudachiSetupState !== null || lastSudachiSetupError !== null) {
    renderSudachiSetupStatus();
  }
}
document.getElementById('sudachiSetupRetry')?.addEventListener('click', () => refreshSudachiSetup('install'));
void refreshSudachiSetup();
const sudachiSetupTimer = setInterval(() => refreshSudachiSetup(), 3000);
window.addEventListener('unload', () => clearInterval(sudachiSetupTimer));
