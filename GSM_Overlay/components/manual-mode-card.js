/*
 * Shared "Manual Mode" settings card component.
 *
 * Single source of truth for the Manual Mode card markup + hotkey-capture
 * behaviour, used by BOTH the full settings window (settings.html) and the
 * lightweight manual-mode recommendation window (manual-mode-recommendation.html).
 *
 * Loaded as a plain script (not a CommonJS module) so it works whether the host
 * page is served from file:// (production) or the dev server (http://). It
 * exposes a single global: window.GSMManualModeCard.
 *
 * Two integration styles:
 *   - settings.html calls renderInto() to inject the markup (same element IDs),
 *     then its own binding system wires the controls. It also delegates its
 *     generic hotkey helpers to the ones exported here so the capture logic is
 *     genuinely shared.
 *   - The recommendation window calls mount(), which both renders AND wires the
 *     controls, reporting changes through an onChange callback.
 */
(function (global) {
  "use strict";

  function _t(key, vars, fallback) {
    const i18n = typeof window !== "undefined" ? window.GSMOverlayI18n : globalThis.GSMOverlayI18n;
    if (i18n && typeof i18n.t === "function") return i18n.t(key, vars, fallback);
    if (!vars) return fallback;
    return String(fallback).replace(/\{(\w+)\}/g, (_, k) => (vars[k] != null ? String(vars[k]) : `{${k}}`));
  }

  // --- Pure hotkey helpers (extracted verbatim from settings.html) ---

  function splitHotkeyParts(hotkey) {
    return String(hotkey || "")
      .split("+")
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
  }

  function isModifierOnlyHotkey(hotkey) {
    const modifierTokens = new Set(["ctrl", "cmd", "alt", "shift"]);
    const parts = splitHotkeyParts(hotkey).map((part) => part.toLowerCase());
    return parts.length > 0 && parts.every((part) => modifierTokens.has(part));
  }

  function isMouseHotkey(hotkey) {
    const parts = splitHotkeyParts(hotkey).map((part) => part.toLowerCase());
    const primaryParts = parts.filter((part) => !["ctrl", "cmd", "alt", "shift"].includes(part));
    return primaryParts.length === 1 && ["mouse4", "mouse5"].includes(primaryParts[0]);
  }

  const MOUSE_HOLD_WARNING =
    "Yomitan may miss lookups while Mouse4 or Mouse5 is held. Use a keyboard shortcut for Hold or Hybrid, or use Toggle with a mouse button.";

  function getMouseHotkeyHoldWarning(hotkey, manualModeType) {
    return isMouseHotkey(hotkey) && normalizeManualModeType(manualModeType) !== "toggle"
      ? _t("manualMode.mouseHoldWarning", null, MOUSE_HOLD_WARNING)
      : "";
  }

  function predictManualHotkeyBackend(hotkey) {
    return isModifierOnlyHotkey(hotkey) || isMouseHotkey(hotkey) ? "input_server" : "electron";
  }

  function captureMouseEvent(event) {
    if (!event) return null;
    if (event.button === 3) return "Mouse4";
    if (event.button === 4) return "Mouse5";
    return null;
  }

  function captureKeyboardEvent(event) {
    const modifiers = [];

    // Capture modifiers in the correct order for Electron
    if (event.ctrlKey || event.metaKey) modifiers.push(event.metaKey ? "Cmd" : "Ctrl");
    if (event.altKey) modifiers.push("Alt");
    if (event.shiftKey) modifiers.push("Shift");

    // Map special keys to Electron accelerator format
    const keyMap = {
      " ": "Space",
      Enter: "Return",
      Escape: "Escape",
      Backspace: "Backspace",
      Delete: "Delete",
      Tab: "Tab",
      ArrowUp: "Up",
      ArrowDown: "Down",
      ArrowLeft: "Left",
      ArrowRight: "Right",
      Home: "Home",
      End: "End",
      PageUp: "PageUp",
      PageDown: "PageDown",
      Insert: "Insert",
      F1: "F1", F2: "F2", F3: "F3", F4: "F4",
      F5: "F5", F6: "F6", F7: "F7", F8: "F8",
      F9: "F9", F10: "F10", F11: "F11", F12: "F12",
      F13: "F13", F14: "F14", F15: "F15", F16: "F16",
      F17: "F17", F18: "F18", F19: "F19", F20: "F20",
      F21: "F21", F22: "F22", F23: "F23", F24: "F24",
    };

    // Get the main key
    let mainKey = "";
    if (keyMap[event.key]) {
      mainKey = keyMap[event.key];
    } else if (event.key.length === 1) {
      mainKey = event.key.toUpperCase();
    } else if (event.key.startsWith("Digit")) {
      mainKey = event.key.replace("Digit", "");
    } else if (event.key.startsWith("Key")) {
      mainKey = event.key.replace("Key", "");
    } else {
      mainKey = event.key;
    }

    if (!mainKey) {
      return null;
    }

    const modifierOnlyTokens = [];
    if (modifiers.includes("Ctrl")) modifierOnlyTokens.push("Ctrl");
    if (modifiers.includes("Cmd")) modifierOnlyTokens.push("Cmd");
    if (modifiers.includes("Alt")) modifierOnlyTokens.push("Alt");
    if (modifiers.includes("Shift")) modifierOnlyTokens.push("Shift");

    if (["Control", "Alt", "Shift", "Meta", "Cmd"].includes(mainKey)) {
      return modifierOnlyTokens.length > 0 ? modifierOnlyTokens.join("+") : null;
    }

    // Build the accelerator string
    let accelerator;
    if (modifiers.length > 0) {
      accelerator = [...modifiers, mainKey].join("+");
    } else {
      accelerator = mainKey;
    }

    return accelerator;
  }

  function validateHotkey(hotkey) {
    if (
      !hotkey ||
      hotkey.trim() === "" ||
      hotkey === "Press keys..." ||
      hotkey === _t("manualMode.pressKeys", null, "Press keys...") ||
      hotkey === "Add a modifier key (Ctrl, Alt, Shift)"
    ) {
      return false;
    }

    const validModifiers = ["Ctrl", "Cmd", "Alt", "Shift"];
    const validKeys = [
      "A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "M",
      "N", "O", "P", "Q", "R", "S", "T", "U", "V", "W", "X", "Y", "Z",
      "0", "1", "2", "3", "4", "5", "6", "7", "8", "9",
      "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12",
      "F13", "F14", "F15", "F16", "F17", "F18", "F19", "F20", "F21", "F22", "F23", "F24",
      "Space", "Return", "Escape", "Backspace", "Delete", "Tab",
      "Up", "Down", "Left", "Right", "Home", "End", "PageUp", "PageDown", "Insert",
      "Mouse4", "Mouse5",
      "+", "-", "=", "[", "]", "\\", ";", "'", ",", ".", "/", "`",
      "!", "@", "#", "$", "%", "^", "&", "*", "(", ")", "_",
    ];

    const parts = hotkey.split("+").map((part) => part.trim());

    if (parts.every((part) => validModifiers.includes(part))) {
      return true;
    }

    if (parts.length === 1) {
      return validKeys.includes(parts[0]);
    }

    const mainKey = parts[parts.length - 1];
    const modifiers = parts.slice(0, -1);

    for (const modifier of modifiers) {
      if (!validModifiers.includes(modifier)) {
        return false;
      }
    }

    return validKeys.includes(mainKey);
  }

  function resolveElement(elementOrId) {
    if (!elementOrId) return null;
    return typeof elementOrId === "string" ? document.getElementById(elementOrId) : elementOrId;
  }

  function updateCtrlWarning(hotkey, warningElementOrId) {
    const warningElement = resolveElement(warningElementOrId);
    if (!warningElement) return;
    warningElement.style.display = hotkey && hotkey.includes("Ctrl") ? "block" : "none";
  }

  // --- Value normalizers ---

  function normalizeManualModeType(value) {
    return value === "hybrid" || value === "toggle" ? value : "hold";
  }

  function normalizeManualModeInactiveBehavior(value) {
    return value === "disable-interaction" ? "disable-interaction" : "hide-overlay";
  }

  // --- Backend status (pure logic extracted from settings' syncManualHotkeyStatusUi) ---

  function computeManualHotkeyStatus({ hotkey, manualModeType, runtimeState = {}, platform } = {}) {
    const predictedBackend = predictManualHotkeyBackend(hotkey || "");
    const backend = runtimeState.backend || predictedBackend;
    const backendLabel = backend === "input_server"
      ? _t("manualMode.backendInputServer", null, "Input Server")
      : _t("manualMode.backendElectron", null, "Electron");
    const type = normalizeManualModeType(manualModeType);
    const waylandPortal = runtimeState.backendReason?.startsWith("wayland-portal");

    let statusText = _t("manualMode.statusBackend", { backend: backendLabel }, "Backend: {backend}");
    if (backend === "electron" && predictedBackend !== "electron") {
      statusText = _t("manualMode.statusElectronPending", null, "Backend: Electron (pending reconfiguration)");
    } else if (backend === "input_server" && waylandPortal) {
      statusText = _t("manualMode.statusWaylandPortal", null, "Backend: Wayland Portal");
    } else if (backend === "input_server" && runtimeState.backendReason === "electron-registration-failed") {
      statusText = _t("manualMode.statusInputServerFallback", null, "Backend: Input Server (Electron registration fallback)");
    }
    if (backend === "electron" && type !== "toggle") {
      statusText = _t("manualMode.statusWithHoldBestEffort", { status: statusText }, "{status} | Hold detection is best-effort");
    }

    let platformWarning = "";
    let runtimeWarning = "";

    if (backend === "input_server") {
      if (platform === "darwin") {
        platformWarning = _t(
          "manualMode.warningMacosAccessibility",
          null,
          "Input-server manual hotkeys on macOS require Accessibility permission."
        );
      } else if (waylandPortal) {
        platformWarning = runtimeState.assignedHotkey
          ? _t("manualMode.warningWaylandAssigned", { hotkey: runtimeState.assignedHotkey }, "Desktop shortcut: {hotkey}")
          : _t(
              "manualMode.warningWaylandPortal",
              null,
              "GSM requests this shortcut through the desktop portal when Push to Show is enabled."
            );
        if (isModifierOnlyHotkey(hotkey)) {
          platformWarning += " " + _t(
            "manualMode.warningWaylandRegularKey",
            null,
            "Wayland shortcuts need a regular key. Try Shift+Space or F8."
          );
        }
      } else if (platform === "linux") {
        platformWarning = _t(
          "manualMode.warningLinuxBestEffort",
          null,
          "Linux manual hotkeys are best-effort. Wayland may block global keyboard hooks."
        );
      }
    } else if (backend === "electron" && type !== "toggle") {
      platformWarning = _t(
        "manualMode.warningElectronHold",
        null,
        "Electron hold mode uses repeat/watchdog release detection because global shortcuts do not expose key-up."
      );
    }

    if (backend === "input_server" && (runtimeState.keyboardAvailable === false || runtimeState.keyboardError)) {
      runtimeWarning = runtimeState.keyboardError || _t(
        "manualMode.warningInputServerUnavailable",
        null,
        "Input-server keyboard listener unavailable."
      );
    }

    return {
      statusText,
      platformWarning,
      runtimeWarning,
      mouseHoldWarning: getMouseHotkeyHoldWarning(hotkey, type),
    };
  }

  // --- Host-agnostic hotkey capture (the shared "hotkey handler") ---

  function attachHotkeyCapture(input, options = {}) {
    const {
      placeholder: customPlaceholder = null,
      showCtrlWarning = false,
      warningElement = null,
      onValidate = null,
      onCapture = null,
      onStatus = null,
    } = options;

    if (!input) return;

    const getPlaceholder = () => customPlaceholder || _t("manualMode.pressKeys", null, "Press keys...");
    let isCapturing = false;
    let previousValue = input.value;
    let activePlaceholder = getPlaceholder();

    input.addEventListener("focus", (event) => {
      isCapturing = true;
      previousValue = event.target.value;
      activePlaceholder = getPlaceholder();
      event.target.value = activePlaceholder;
      event.target.classList.add("capturing-hotkey");
    });

    input.addEventListener("blur", (event) => {
      isCapturing = false;
      event.target.classList.remove("capturing-hotkey");

      if (event.target.value === activePlaceholder || event.target.value.trim() === "") {
        event.target.value = previousValue;
        if (onStatus) onStatus();
        return;
      }

      if (showCtrlWarning && warningElement) {
        updateCtrlWarning(event.target.value, warningElement);
      }

      if (validateHotkey(event.target.value)) {
        previousValue = event.target.value;
        if (onValidate) onValidate(event.target.value);
      } else {
        alert(_t(
          "manualMode.invalidHotkeyAlert",
          null,
          "Invalid hotkey format. Use a key like Shift+Space or a modifier-only hotkey like Shift."
        ));
        event.target.value = previousValue;
      }
      if (onStatus) onStatus();
    });

    input.addEventListener("keydown", (event) => {
      if (!isCapturing) return;
      event.preventDefault();
      event.stopPropagation();

      const accelerator = captureKeyboardEvent(event);
      if (accelerator) {
        event.target.value = accelerator;
        if (onCapture) onCapture(accelerator);
        if (onStatus) onStatus();
      }
    });

    input.addEventListener("keyup", (event) => {
      if (isCapturing && event.target.value !== activePlaceholder) {
        if (showCtrlWarning && warningElement) {
          updateCtrlWarning(event.target.value, warningElement);
        }
        setTimeout(() => {
          if (validateHotkey(event.target.value)) {
            if (onValidate) onValidate(event.target.value);
            event.target.blur();
          }
        }, 500);
      }
    });

    input.addEventListener("mousedown", (event) => {
      if (!isCapturing) return;

      const accelerator = captureMouseEvent(event);
      if (!accelerator) return;

      event.preventDefault();
      event.stopPropagation();
      event.target.value = accelerator;
      if (onCapture) onCapture(accelerator);
      if (showCtrlWarning && warningElement) {
        updateCtrlWarning(accelerator, warningElement);
      }
      if (onStatus) onStatus();

      setTimeout(() => {
        if (isCapturing && validateHotkey(event.target.value)) {
          event.target.blur();
        }
      }, 0);
    });

    input.addEventListener("mouseup", (event) => {
      if (isCapturing && captureMouseEvent(event)) {
        event.preventDefault();
        event.stopPropagation();
      }
    });

    input.addEventListener("auxclick", (event) => {
      if (isCapturing && captureMouseEvent(event)) {
        event.preventDefault();
        event.stopPropagation();
      }
    });
  }

  // --- Card markup ---
  // Inner markup only (no outer .setting-group); the host supplies the container.
  // Element IDs match settings.html so its binding system keeps working unchanged.
  const HOTKEY_INPUT_TITLE =
    "Enter a valid hotkey (e.g., Shift + Space or Mouse4)\n\n" +
    "⚠️ WARNING: Avoid Ctrl key in games/visual novels\n" +
    "(Ctrl is commonly used for text skipping)\n\n" +
    "Note: Some keys may not work (e.g., numpad +, certain special keys)\n" +
    "Use regular keyboard keys for best compatibility";

  const CARD_HTML = `
    <h4 data-i18n="manualMode.heading">Push to Show</h4>
    <label>
      <span class="label-text" data-i18n-lead="manualMode.enabledLabel">
        Manual Mode (Enabled)
        <div class="hotkey-info" data-i18n="manualMode.enabledInfo">Activate with the hotkey or by entering gamepad/keyboard navigation.</div>
      </span>
      <input type="checkbox" id="manualMode" />
    </label>
    <label>
      <span class="label-text" data-i18n="manualMode.typeLabel">Push to Show Type</span>
      <select id="manualModeType">
        <option value="hold" data-i18n="manualMode.typeHold">Hold (press and hold to show)</option>
        <option value="hybrid" data-i18n="manualMode.typeHybrid">Hybrid (hold to show, keep open until the last lookup closes)</option>
        <option value="toggle" data-i18n="manualMode.typeToggle">Toggle (press once to show, press again to hide)</option>
      </select>
    </label>
    <label>
      <span class="label-text" data-i18n-lead="manualMode.inactiveBehaviorLabel">
        Inactive Behavior
        <div class="hotkey-info" data-i18n="manualMode.inactiveBehaviorInfo">Hide text and navigation highlights until activation, or keep text visible with interaction disabled. Leaving navigation restores this behavior unless the manual hotkey is still active.</div>
      </span>
      <select id="manualModeInactiveBehavior">
        <option value="hide-overlay" data-i18n="manualMode.inactiveHideOverlay">Hide overlay until activation</option>
        <option value="disable-interaction" data-i18n="manualMode.inactiveDisableInteraction">Keep overlay visible, disable interaction</option>
      </select>
    </label>
    <label class="sub-option" id="manualModeDisableInteractionFocusOverlayLabel">
      <span class="label-text" data-i18n="manualMode.focusOverlayLabel">Focus Overlay on Activate</span>
      <input type="checkbox" id="manualModeDisableInteractionFocusOverlay" />
    </label>
    <div id="manual-hotkey-platform-warning" class="hotkey-info ctrl-warning" style="display: none;"></div>
    <div id="manual-hotkey-runtime-warning" class="hotkey-info ctrl-warning" style="display: none;"></div>
    <div id="manual-hotkey-mouse-hold-warning" class="hotkey-info ctrl-warning" style="display: none;"></div>
    <label>
      <span class="label-text" data-i18n-lead="manualMode.hotkeyLabel">
        Hotkey
        <div class="hotkey-info" data-i18n-lead="manualMode.hotkeyInfo">Click input and press a key or Mouse4/Mouse5 (modifiers optional). <span id="manualHotkeyBackendStatus">Backend: Electron</span></div>
        <div id="ctrl-warning" class="hotkey-info ctrl-warning" style="display: none;" data-i18n="manualMode.ctrlWarning">Warning: Ctrl key may interfere with game controls (text skipping)</div>
      </span>
      <div class="input-container">
        <input type="text" id="showHotkey" value="Shift + Space" title="${HOTKEY_INPUT_TITLE.replace(/"/g, "&quot;").replace(/\n/g, "&#10;")}" data-i18n-title="manualMode.hotkeyInputTitle" />
      </div>
    </label>
    <label>
      <span class="label-text" data-i18n-lead="manualMode.requireGameFocusLabel">
        Require Game Focus for All Push to Show Hotkeys
        <span class="hotkey-info" data-i18n="manualMode.requireGameFocusInfo">When off, only modifier-only shortcuts like Shift or Ctrl+Alt require game focus.</span>
      </span>
      <input type="checkbox" id="requireGameFocusForPushToShow" checked />
    </label>
  `;

  function renderInto(container, options = {}) {
    if (!container) return;
    const { intro = "", introKey = "" } = options;
    const introAttr = introKey ? ` data-i18n="${introKey}"` : "";
    const introHtml = intro ? `<div class="shared-setting-note"${introAttr}>${intro}</div>` : "";
    container.innerHTML = introHtml + CARD_HTML;
    const i18n = typeof window !== "undefined" ? window.GSMOverlayI18n : globalThis.GSMOverlayI18n;
    if (i18n && typeof i18n.apply === "function") {
      i18n.apply(container);
    }
  }

  // --- High-level mount: render + wire controls (used by the recommendation window) ---

  function mount(container, options = {}) {
    const { initial = {}, runtimeState = {}, platform, onChange = () => {}, intro = "", introKey = "" } = options;
    renderInto(container, { intro, introKey });

    const get = (id) => container.querySelector(`#${id}`);
    const manualMode = get("manualMode");
    const manualModeType = get("manualModeType");
    const inactiveBehavior = get("manualModeInactiveBehavior");
    const focusOverlayLabel = get("manualModeDisableInteractionFocusOverlayLabel");
    const focusOverlayCheckbox = get("manualModeDisableInteractionFocusOverlay");
    const showHotkey = get("showHotkey");
    const requireGameFocus = get("requireGameFocusForPushToShow");
    const statusEl = get("manualHotkeyBackendStatus");
    const platformWarn = get("manual-hotkey-platform-warning");
    const runtimeWarn = get("manual-hotkey-runtime-warning");
    const mouseHoldWarn = get("manual-hotkey-mouse-hold-warning");
    const ctrlWarn = get("ctrl-warning");

    let runtime = { ...runtimeState };

    function syncFocusOverlayVisibility() {
      if (!focusOverlayLabel) return;
      const isDisableInteraction = inactiveBehavior && inactiveBehavior.value === "disable-interaction";
      focusOverlayLabel.style.display = isDisableInteraction ? "" : "none";
    }

    function applyStatus() {
      const { statusText, platformWarning, runtimeWarning, mouseHoldWarning } = computeManualHotkeyStatus({
        hotkey: showHotkey ? showHotkey.value : "",
        manualModeType: manualModeType ? manualModeType.value : "hold",
        runtimeState: runtime,
        platform,
      });
      if (statusEl) statusEl.textContent = statusText;
      if (platformWarn) {
        platformWarn.textContent = platformWarning;
        platformWarn.style.display = platformWarning ? "block" : "none";
      }
      if (runtimeWarn) {
        runtimeWarn.textContent = runtimeWarning;
        runtimeWarn.style.display = runtimeWarning ? "block" : "none";
      }
      if (mouseHoldWarn) {
        mouseHoldWarn.textContent = mouseHoldWarning;
        mouseHoldWarn.style.display = mouseHoldWarning ? "block" : "none";
      }
    }

    // Seed initial values.
    if (manualMode) manualMode.checked = !!initial.manualMode;
    if (manualModeType) manualModeType.value = normalizeManualModeType(initial.manualModeType);
    if (inactiveBehavior) inactiveBehavior.value = normalizeManualModeInactiveBehavior(initial.manualModeInactiveBehavior);
    if (focusOverlayCheckbox) focusOverlayCheckbox.checked = !!initial.manualModeDisableInteractionFocusOverlay;
    requireGameFocus.checked = initial.requireGameFocusForPushToShow !== false;
    if (showHotkey && typeof initial.showHotkey === "string" && initial.showHotkey) {
      showHotkey.value = initial.showHotkey;
    }
    updateCtrlWarning(showHotkey ? showHotkey.value : "", ctrlWarn);
    syncFocusOverlayVisibility();
    applyStatus();

    if (manualMode) {
      manualMode.addEventListener("change", () => onChange("manualMode", manualMode.checked));
    }
    if (manualModeType) {
      manualModeType.addEventListener("change", () => {
        const value = normalizeManualModeType(manualModeType.value);
        manualModeType.value = value;
        onChange("manualModeType", value);
        applyStatus();
      });
    }
    if (inactiveBehavior) {
      inactiveBehavior.addEventListener("change", () => {
        const value = normalizeManualModeInactiveBehavior(inactiveBehavior.value);
        inactiveBehavior.value = value;
        syncFocusOverlayVisibility();
        onChange("manualModeInactiveBehavior", value);
      });
    }
    if (focusOverlayCheckbox) {
      focusOverlayCheckbox.addEventListener("change", () =>
        onChange("manualModeDisableInteractionFocusOverlay", focusOverlayCheckbox.checked)
      );
    }
    requireGameFocus.addEventListener("change", () =>
      onChange("requireGameFocusForPushToShow", requireGameFocus.checked)
    );
    if (showHotkey) {
      attachHotkeyCapture(showHotkey, {
        showCtrlWarning: true,
        warningElement: ctrlWarn,
        onValidate: (value) => {
          onChange("showHotkey", value);
          applyStatus();
        },
        onStatus: applyStatus,
      });
    }

    const i18n = typeof window !== "undefined" ? window.GSMOverlayI18n : globalThis.GSMOverlayI18n;
    const unsubscribeLocale = i18n && typeof i18n.onChange === "function"
      ? i18n.onChange(() => {
          if (typeof i18n.apply === "function") i18n.apply(container);
          applyStatus();
        })
      : null;

    return {
      applyValues(partial = {}) {
        if (!partial) return;
        if ("manualMode" in partial && manualMode) manualMode.checked = !!partial.manualMode;
        if ("manualModeType" in partial && manualModeType) {
          manualModeType.value = normalizeManualModeType(partial.manualModeType);
        }
        if ("manualModeInactiveBehavior" in partial && inactiveBehavior) {
          inactiveBehavior.value = normalizeManualModeInactiveBehavior(partial.manualModeInactiveBehavior);
          syncFocusOverlayVisibility();
        }
        if ("manualModeDisableInteractionFocusOverlay" in partial && focusOverlayCheckbox) {
          focusOverlayCheckbox.checked = !!partial.manualModeDisableInteractionFocusOverlay;
        }
        if ("requireGameFocusForPushToShow" in partial) {
          requireGameFocus.checked = partial.requireGameFocusForPushToShow !== false;
        }
        if ("showHotkey" in partial && showHotkey && typeof partial.showHotkey === "string" && partial.showHotkey) {
          showHotkey.value = partial.showHotkey;
          updateCtrlWarning(showHotkey.value, ctrlWarn);
        }
        applyStatus();
      },
      setRuntimeState(state = {}) {
        runtime = { ...runtime, ...state };
        applyStatus();
      },
      destroy() {
        if (unsubscribeLocale) unsubscribeLocale();
      },
    };
  }

  global.GSMManualModeCard = {
    splitHotkeyParts,
    isModifierOnlyHotkey,
    isMouseHotkey,
    getMouseHotkeyHoldWarning,
    predictManualHotkeyBackend,
    captureKeyboardEvent,
    captureMouseEvent,
    validateHotkey,
    updateCtrlWarning,
    normalizeManualModeType,
    normalizeManualModeInactiveBehavior,
    computeManualHotkeyStatus,
    attachHotkeyCapture,
    renderInto,
    mount,
    CARD_HTML,
  };
})(typeof window !== "undefined" ? window : globalThis);
