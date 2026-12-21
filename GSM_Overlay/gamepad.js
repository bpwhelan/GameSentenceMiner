/**
 * GSM Overlay Gamepad Handler
 * 
 * Comprehensive gamepad support for navigating text blocks and cursor positions.
 * Enables dictionary lookups via cursor positioning using gamepad controls.
 * 
 * This version connects to a standalone WebSocket server (gsm_overlay_server)
 * handles gamepad input at the OS level, allowing it to work regardless of
 * which window has focus.
 * 
 * Features:
 * - Receives gamepad input from middleware via WebSocket
 * - Two activation modes:
 *   1. Modifier mode: Hold a button (e.g., LB/RB) while using DPAD
 *   2. Toggle mode: Press a button to enter/exit controller navigation mode
 * - Text block navigation (Up/Down on DPAD)
 * - Cursor position navigation (Left/Right on DPAD) - AUTO-CONFIRMS lookups
 * - Thumbstick support for analog navigation
 * - Configurable button mappings
 * - Auto-confirm: dictionary lookups trigger automatically when navigating
 */

const TOGGLE_ACTION_COOLDOWN_MS = 250;

// Priority is deliberate: shared confirm/mine bindings confirm first. Forwarded
// game controls work outside navigation; popup actions also work for mouse lookups.
const INPUT_ACTIONS = [
  ['forwardEnterButton', 'forwardEnterKey', 'forwardEnterToTargetWindow'],
  ['forwardSpaceButton', 'forwardSpaceKey', 'forwardKeyToTargetWindow', null, 'space'],
  ['forwardCtrlButton', 'forwardCtrlKey', 'forwardKeyToTargetWindow', null, 'ctrl'],
  ['forwardEscapeButton', 'forwardEscapeKey', 'forwardKeyToTargetWindow', null, 'escape'],
  ['forwardClickButton', 'forwardClickKey', 'forwardClickToTargetWindow'],
  ['manualOverlayScanButton', 'manualOverlayScanKey', 'requestManualOverlayScan'],
  ['translateButton', null, 'requestTranslation'],
  ['nextEntryButton', 'nextEntryKey', 'navigateDictionaryNextEntry', 'popup'],
  ['prevEntryButton', 'prevEntryKey', 'navigateDictionaryPrevEntry', 'popup'],
  ['confirmButton', 'confirmKey', 'confirmSelection', 'navigation'],
  ['cancelButton', 'cancelKey', 'cancelSelection', 'navigation'],
  ['mineButton', null, 'triggerMining', 'navigation'],
  ['tokenModeToggleButton', 'tokenModeToggleKey', 'toggleTokenMode', 'navigation'],
  ['pauseToggleButton', 'pauseToggleKey', 'toggleNavigationPause', 'navigation'],
  [null, 'mineButton', 'triggerMining', 'navigation'],
];

const GAMEPAD_BUTTON_LABELS = {
  0: 'A',
  1: 'B',
  2: 'X',
  3: 'Y',
  4: 'LB',
  5: 'RB',
  6: 'LT',
  7: 'RT',
  8: 'Back',
  9: 'Start',
  10: 'LS',
  11: 'RS',
  12: 'DPad Up',
  13: 'DPad Down',
  14: 'DPad Left',
  15: 'DPad Right',
  16: 'Guide',
};

const GAMEPAD_BUTTON_SORT_PRIORITY = {
  4: 10,
  5: 11,
  6: 12,
  7: 13,
  8: 20,
  9: 21,
  10: 30,
  11: 31,
  0: 40,
  1: 41,
  2: 42,
  3: 43,
  12: 50,
  13: 51,
  14: 52,
  15: 53,
  16: 60,
};

function getGamepadButtonLabel(buttonIndex) {
  return GAMEPAD_BUTTON_LABELS[buttonIndex] || `Button ${buttonIndex}`;
}

function normalizeGamepadButtonToken(token) {
  return String(token || '')
    .trim()
    .toLowerCase()
    .replace(/\s*\/\s*/g, '/')
    .replace(/\s+/g, ' ');
}

function buildGamepadButtonAliasLookup() {
  const aliases = {};
  const registerAlias = (alias, index) => {
    aliases[normalizeGamepadButtonToken(alias)] = index;
  };

  Object.entries(GAMEPAD_BUTTON_LABELS).forEach(([index, label]) => {
    registerAlias(label, Number(index));
  });

  registerAlias('cross', 0);
  registerAlias('circle', 1);
  registerAlias('square', 2);
  registerAlias('triangle', 3);
  registerAlias('left bumper', 4);
  registerAlias('right bumper', 5);
  registerAlias('left trigger', 6);
  registerAlias('right trigger', 7);
  registerAlias('view', 8);
  registerAlias('select', 8);
  registerAlias('back/select/view', 8);
  registerAlias('menu', 9);
  registerAlias('start/menu', 9);
  registerAlias('left stick', 10);
  registerAlias('left stick click', 10);
  registerAlias('l3', 10);
  registerAlias('right stick', 11);
  registerAlias('right stick click', 11);
  registerAlias('r3', 11);
  registerAlias('d-pad up', 12);
  registerAlias('d-pad down', 13);
  registerAlias('d-pad left', 14);
  registerAlias('d-pad right', 15);
  registerAlias('home', 16);

  return aliases;
}

const GAMEPAD_BUTTON_ALIAS_LOOKUP = buildGamepadButtonAliasLookup();
const TOKENIZABLE_CJK_REGEX = /[\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Han}\p{Script_Extensions=Hangul}]/u;


function getGamepadButtonSortKey(buttonIndex) {
  return Object.prototype.hasOwnProperty.call(GAMEPAD_BUTTON_SORT_PRIORITY, buttonIndex)
    ? GAMEPAD_BUTTON_SORT_PRIORITY[buttonIndex]
    : 1000 + buttonIndex;
}

function normalizeGamepadButtonList(buttons) {
  const uniqueButtons = [];
  const seen = new Set();

  (Array.isArray(buttons) ? buttons : []).forEach((button) => {
    const numericButton = Number(button);
    if (!Number.isInteger(numericButton) || numericButton < 0 || seen.has(numericButton)) {
      return;
    }

    seen.add(numericButton);
    uniqueButtons.push(numericButton);
  });

  uniqueButtons.sort((a, b) => {
    const priorityDelta = getGamepadButtonSortKey(a) - getGamepadButtonSortKey(b);
    return priorityDelta !== 0 ? priorityDelta : a - b;
  });

  return uniqueButtons;
}

function createGamepadBindingDescriptor(buttons, valid = true, rawValue = undefined) {
  const normalizedButtons = normalizeGamepadButtonList(buttons);
  return {
    rawValue,
    valid,
    disabled: normalizedButtons.length === 0,
    buttons: normalizedButtons,
    label: normalizedButtons.length > 0
      ? normalizedButtons.map((buttonIndex) => getGamepadButtonLabel(buttonIndex)).join(' + ')
      : 'Disabled',
  };
}

function parseGamepadButtonToken(token) {
  const normalizedToken = normalizeGamepadButtonToken(token);
  if (!normalizedToken) {
    return null;
  }

  if (/^-?\d+$/.test(normalizedToken)) {
    const numericToken = Number(normalizedToken);
    return numericToken >= 0 ? numericToken : -1;
  }

  const buttonMatch = normalizedToken.match(/^button\s+(\d+)$/);
  if (buttonMatch) {
    return Number(buttonMatch[1]);
  }

  return Object.prototype.hasOwnProperty.call(GAMEPAD_BUTTON_ALIAS_LOOKUP, normalizedToken)
    ? GAMEPAD_BUTTON_ALIAS_LOOKUP[normalizedToken]
    : null;
}

function parseGamepadBindingValue(value) {
  if (value === null || value === undefined) {
    return createGamepadBindingDescriptor([], false, value);
  }

  if (Array.isArray(value)) {
    if (!value.every(button => (typeof button === 'number' ||
        (typeof button === 'string' && button.trim() !== '')) &&
        Number.isSafeInteger(Number(button)) && Number(button) >= 0)) {
      return createGamepadBindingDescriptor([], false, value);
    }
    return createGamepadBindingDescriptor(value, true, value);
  }

  if (typeof value === 'number' && Number.isSafeInteger(value)) {
    return value >= 0
      ? createGamepadBindingDescriptor([value], true, value)
      : createGamepadBindingDescriptor([], true, value);
  }

  if (typeof value === 'string') {
    const trimmedValue = value.trim();
    if (!trimmedValue || /^(disabled|none|off)$/i.test(trimmedValue)) {
      return createGamepadBindingDescriptor([], true, value);
    }

    if (/^-?\d+$/.test(trimmedValue)) {
      return parseGamepadBindingValue(Number(trimmedValue));
    }

    const tokens = trimmedValue.split(/\s*\+\s*/).filter((token) => token.trim().length > 0);
    if (tokens.length === 0) {
      return createGamepadBindingDescriptor([], false, value);
    }

    const parsedButtons = [];
    for (const token of tokens) {
      const buttonIndex = parseGamepadButtonToken(token);
      if (!Number.isSafeInteger(buttonIndex) || buttonIndex < 0) {
        return createGamepadBindingDescriptor([], false, value);
      }
      parsedButtons.push(buttonIndex);
    }

    return createGamepadBindingDescriptor(parsedButtons, true, value);
  }

  return createGamepadBindingDescriptor([], false, value);
}

function normalizeGamepadBindingValue(value, fallbackValue = null) {
  const parsedBinding = parseGamepadBindingValue(value);
  if (parsedBinding.valid) {
    return parsedBinding;
  }

  if (fallbackValue !== null && fallbackValue !== undefined && fallbackValue !== value) {
    const fallbackBinding = parseGamepadBindingValue(fallbackValue);
    if (fallbackBinding.valid) {
      return fallbackBinding;
    }
  }

  return createGamepadBindingDescriptor([], true, value);
}

// ==================== Keyboard Binding Utilities ====================

/**
 * Set of known modifier key identifiers (matching rdev_key_to_string output).
 */
const KEYBOARD_MODIFIER_KEYS = new Set([
  'ShiftLeft', 'ShiftRight',
  'ControlLeft', 'ControlRight',
  'AltLeft', 'AltRight',
  'MetaLeft', 'MetaRight',
]);

/**
 * Map human-readable modifier names to the modifier flag name.
 * Used when parsing binding strings like "Ctrl+Shift+A".
 */
const KEYBOARD_MODIFIER_ALIASES = {
  ctrl: 'ctrl',
  control: 'ctrl',
  alt: 'alt',
  shift: 'shift',
  meta: 'meta',
  cmd: 'meta',
  win: 'meta',
  super: 'meta',
};

/**
 * Map human-readable key names (lowercase) to the canonical key identifier
 * (matching rdev_key_to_string output from the Rust server).
 */
const KEYBOARD_KEY_ALIASES = (() => {
  const map = {};
  // Letters
  for (let i = 0; i < 26; i++) {
    const letter = String.fromCharCode(65 + i); // A-Z
    map[letter.toLowerCase()] = `Key${letter}`;
    map[`key${letter.toLowerCase()}`] = `Key${letter}`;
  }
  // Digits
  for (let i = 0; i <= 9; i++) {
    map[String(i)] = `Digit${i}`;
    map[`digit${i}`] = `Digit${i}`;
  }
  // Function keys
  for (let i = 1; i <= 12; i++) {
    map[`f${i}`] = `F${i}`;
  }
  // Arrows
  map['arrowup'] = 'ArrowUp';
  map['arrowdown'] = 'ArrowDown';
  map['arrowleft'] = 'ArrowLeft';
  map['arrowright'] = 'ArrowRight';
  map['up'] = 'ArrowUp';
  map['down'] = 'ArrowDown';
  map['left'] = 'ArrowLeft';
  map['right'] = 'ArrowRight';
  // Navigation
  map['home'] = 'Home';
  map['end'] = 'End';
  map['pageup'] = 'PageUp';
  map['pagedown'] = 'PageDown';
  map['insert'] = 'Insert';
  // Whitespace/control
  map['space'] = 'Space';
  map['enter'] = 'Enter';
  map['return'] = 'Enter';
  map['escape'] = 'Escape';
  map['esc'] = 'Escape';
  map['backspace'] = 'Backspace';
  map['delete'] = 'Delete';
  map['del'] = 'Delete';
  map['tab'] = 'Tab';
  map['capslock'] = 'CapsLock';
  // Symbols
  map['minus'] = 'Minus';
  map['-'] = 'Minus';
  map['equal'] = 'Equal';
  map['='] = 'Equal';
  map['bracketleft'] = 'BracketLeft';
  map['['] = 'BracketLeft';
  map['bracketright'] = 'BracketRight';
  map[']'] = 'BracketRight';
  map['backslash'] = 'Backslash';
  map['\\'] = 'Backslash';
  map['semicolon'] = 'Semicolon';
  map[';'] = 'Semicolon';
  map['quote'] = 'Quote';
  map["'"] = 'Quote';
  map['comma'] = 'Comma';
  map[','] = 'Comma';
  map['period'] = 'Period';
  map['.'] = 'Period';
  map['slash'] = 'Slash';
  map['/'] = 'Slash';
  map['backquote'] = 'Backquote';
  map['`'] = 'Backquote';
  return map;
})();

/**
 * Get human-readable label for a key identifier.
 */
function getKeyboardKeyLabel(keyId) {
  if (!keyId) return '';
  // Letters: KeyA -> A
  const letterMatch = keyId.match(/^Key([A-Z])$/);
  if (letterMatch) return letterMatch[1];
  // Digits: Digit0 -> 0
  const digitMatch = keyId.match(/^Digit(\d)$/);
  if (digitMatch) return digitMatch[1];
  // Arrows
  if (keyId === 'ArrowUp') return '↑';
  if (keyId === 'ArrowDown') return '↓';
  if (keyId === 'ArrowLeft') return '←';
  if (keyId === 'ArrowRight') return '→';
  // Symbols
  const symbolLabels = {
    Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']',
    Backslash: '\\', Semicolon: ';', Quote: "'", Comma: ',',
    Period: '.', Slash: '/', Backquote: '`',
  };
  if (symbolLabels[keyId]) return symbolLabels[keyId];
  // Default: use the key name directly
  return keyId;
}

/**
 * Create a keyboard binding descriptor (parallel to createGamepadBindingDescriptor).
 */
function createKeyboardBindingDescriptor(key, modifiers, valid = true, rawValue = undefined) {
  const normalizedModifiers = {
    ctrl: !!(modifiers && modifiers.ctrl),
    alt: !!(modifiers && modifiers.alt),
    shift: !!(modifiers && modifiers.shift),
    meta: !!(modifiers && modifiers.meta),
  };
  const hasModifier = normalizedModifiers.ctrl || normalizedModifiers.alt || normalizedModifiers.shift || normalizedModifiers.meta;
  const disabled = !key && !hasModifier;
  const parts = [];
  if (normalizedModifiers.ctrl) parts.push('Ctrl');
  if (normalizedModifiers.alt) parts.push('Alt');
  if (normalizedModifiers.shift) parts.push('Shift');
  if (normalizedModifiers.meta) parts.push('Meta');
  if (key) parts.push(getKeyboardKeyLabel(key));

  return {
    rawValue,
    valid,
    disabled,
    key: key || null,
    modifiers: normalizedModifiers,
    label: parts.length > 0 ? parts.join('+') : 'Disabled',
  };
}

/**
 * Parse a keyboard binding value from various formats into a descriptor.
 * Accepts: null, "Disabled", "Ctrl+A", "ArrowUp", {key, modifiers}, etc.
 */
function parseKeyboardBindingValue(value) {
  if (value === null || value === undefined) {
    return createKeyboardBindingDescriptor(null, null, false, value);
  }

  // Object format: {key: "KeyA", modifiers: {ctrl: true}}
  if (typeof value === 'object' && !Array.isArray(value)) {
    return createKeyboardBindingDescriptor(value.key, value.modifiers, true, value);
  }

  if (typeof value !== 'string') {
    return createKeyboardBindingDescriptor(null, null, false, value);
  }

  const trimmed = value.trim();
  if (!trimmed || /^(disabled|none|off)$/i.test(trimmed)) {
    return createKeyboardBindingDescriptor(null, null, true, value);
  }

  const tokens = trimmed.split(/\s*\+\s*/).filter((t) => t.length > 0);
  if (tokens.length === 0) {
    return createKeyboardBindingDescriptor(null, null, false, value);
  }

  const modifiers = { ctrl: false, alt: false, shift: false, meta: false };
  let key = null;

  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (KEYBOARD_MODIFIER_ALIASES[lower]) {
      modifiers[KEYBOARD_MODIFIER_ALIASES[lower]] = true;
      continue;
    }
    // Try to resolve as a key
    const resolvedKey = KEYBOARD_KEY_ALIASES[lower] || (KEYBOARD_MODIFIER_KEYS.has(token) ? null : token);
    if (!resolvedKey) {
      // Could be a raw modifier key identifier like "ShiftLeft" used as a key — skip
      continue;
    }
    if (key !== null) {
      // Multiple non-modifier keys — invalid
      return createKeyboardBindingDescriptor(null, null, false, value);
    }
    key = resolvedKey;
  }

  if (!key && !modifiers.ctrl && !modifiers.alt && !modifiers.shift && !modifiers.meta) {
    return createKeyboardBindingDescriptor(null, null, false, value);
  }

  return createKeyboardBindingDescriptor(key, modifiers, true, value);
}

/**
 * Normalize a keyboard binding value with fallback support.
 */
function normalizeKeyboardBindingValue(value, fallbackValue = null) {
  const parsed = parseKeyboardBindingValue(value);
  if (parsed.valid) return parsed;

  if (fallbackValue !== null && fallbackValue !== undefined && fallbackValue !== value) {
    const fallback = parseKeyboardBindingValue(fallbackValue);
    if (fallback.valid) return fallback;
  }

  return createKeyboardBindingDescriptor(null, null, true, value);
}

/**
 * Check if a keyboard event matches a keyboard binding descriptor.
 * @param {object} binding - A keyboard binding descriptor.
 * @param {string} keyName - The key identifier from the server event.
 * @param {Set} pressedKeys - Currently pressed key identifiers.
 * @param {object} modifiers - Current modifier state {ctrl, alt, shift, meta}.
 * @returns {boolean}
 */
function keyboardEventMatchesBinding(binding, keyName, pressedKeys, modifiers) {
  if (!binding || binding.disabled) return false;

  // Check modifier requirements
  if (binding.modifiers.ctrl && !modifiers.ctrl) return false;
  if (binding.modifiers.alt && !modifiers.alt) return false;
  if (binding.modifiers.shift && !modifiers.shift) return false;
  if (binding.modifiers.meta && !modifiers.meta) return false;

  // If the binding has a key, the pressed key must match
  if (binding.key) {
    return keyName === binding.key;
  }

  // A modifier-only action must be triggered by one of its own modifiers.
  // Otherwise every ordinary key pressed while Ctrl is held toggles Ctrl's action.
  const modifier = { ControlLeft: 'ctrl', ControlRight: 'ctrl', AltLeft: 'alt',
    AltRight: 'alt', ShiftLeft: 'shift', ShiftRight: 'shift', MetaLeft: 'meta', MetaRight: 'meta' }[keyName];
  return !!(modifier && binding.modifiers[modifier]);
}

/**
 * Check if a keyboard binding is currently held (all keys in pressedKeys).
 */
function isKeyboardBindingHeld(binding, pressedKeys, modifiers) {
  if (!binding || binding.disabled) return false;
  if (binding.modifiers.ctrl && !modifiers.ctrl) return false;
  if (binding.modifiers.alt && !modifiers.alt) return false;
  if (binding.modifiers.shift && !modifiers.shift) return false;
  if (binding.modifiers.meta && !modifiers.meta) return false;
  if (binding.key) return pressedKeys.has(binding.key);
  return true;
}

class GamepadHandler {
  constructor(options = {}) {
    this.destroyed = false;
    // Configuration
    this.config = {
      dictionaryReader: options.dictionaryReader || 'yomitan',
      // WebSocket server URL (gsm_overlay_server)
      serverUrl: options.serverUrl || 'ws://localhost:7276',
      
      // Activation modes: 'modifier' or 'toggle'
      activationMode: options.activationMode || 'modifier',
      
      // Button mappings (single button number or combo string, Xbox layout by default)
      // Standard Gamepad button indices:
      // 0: A, 1: B, 2: X, 3: Y
      // 4: LB, 5: RB, 6: LT, 7: RT
      // 8: Back/Select, 9: Start, 10: LS, 11: RS
      // 12: DPad Up, 13: DPad Down, 14: DPad Left, 15: DPad Right
      // 16: Home/Guide
      modifierButton: options.modifierButton ?? 4, // LB by default
      toggleButton: options.toggleButton ?? 8, // Back/Select by default
      confirmButton: options.confirmButton ?? 0, // A button (optional - auto-confirm enabled)
      cancelButton: options.cancelButton ?? 1, // B button
      forwardEnterButton: options.forwardEnterButton ?? -1, // Disabled by default; forwards Enter to target game window
      forwardSpaceButton: options.forwardSpaceButton ?? -1, // Disabled by default; forwards Space to target game window
      forwardCtrlButton: options.forwardCtrlButton ?? -1, // Disabled by default; forwards Ctrl (skip) to target game window
      forwardEscapeButton: options.forwardEscapeButton ?? -1, // Disabled by default; forwards Escape to target game window
      forwardClickButton: options.forwardClickButton ?? -1, // Disabled by default; left-clicks the center of the target game window
      manualOverlayScanButton: options.manualOverlayScanButton ?? -1, // Disabled by default; triggers manual overlay scan
      translateButton: options.translateButton ?? -1, // Disabled by default; requests/toggles translation
      pauseToggleButton: options.pauseToggleButton ?? -1, // Disabled by default; pauses/resumes the text source while navigation is active
      quickActionsButton: options.quickActionsButton ?? 9,
      getQuickActions: options.getQuickActions || null,
      tokenModeToggleButton: options.tokenModeToggleButton ?? 3, // Y button to toggle token/char mode
      mineButton: options.mineButton ?? 0, // A button to mine the current dictionary entry
      nextEntryButton: options.nextEntryButton ?? 7, // RT trigger - navigate to next dictionary entry
      prevEntryButton: options.prevEntryButton ?? 6, // LT trigger - navigate to previous dictionary entry
      prevJitenWordButton: options.prevJitenWordButton ?? -1, // Disabled - previous new or i+1 Jiten word
      nextJitenWordButton: options.nextJitenWordButton ?? -1, // Disabled - next new or i+1 Jiten word
      
      // Navigation bindings default to the standard D-pad, but also accept raw inputs/combos.
      dpadUp: options.dpadUp ?? 12,
      dpadDown: options.dpadDown ?? 13,
      dpadLeft: options.dpadLeft ?? 14,
      dpadRight: options.dpadRight ?? 15,
      
      // Navigation settings
      repeatDelay: options.repeatDelay ?? 400, // Initial delay before repeat
      repeatRate: options.repeatRate ?? 150, // Repeat rate in ms
      holdNavigation: options.holdNavigation || 'repeat',
      horizontalWrap: options.horizontalWrap || 'adjacent',
      verticalNavigation: options.verticalNavigation || 'lines',
      initialPosition: options.initialPosition || 'remember',
      blockJumpAnimation: options.blockJumpAnimation === true,
      analogAcceleration: options.analogAcceleration === true,
      thumbstickNavigationThreshold: options.thumbstickNavigationThreshold || 0.7,
      navigationHideDelay: Number.isFinite(options.navigationHideDelay) ? options.navigationHideDelay : 200,
      autoConfirmSelection: options.autoConfirmSelection !== false,
      focusOverlayOnEntry: options.focusOverlayOnEntry !== false,

      // Text processing backend
      // "sudachi": use gsm_overlay_server token/furigana via Sudachi
      // "yomitan-bridge": call the in-overlay Yomitan bridge (no external API server)
      // "yomitan-api": call Yomitan API /tokenize directly
      // "jiten-api": call JitenReader API /api/reader/parse directly
      // "jpdb-api": call JPDB API /api/v1/parse directly
      tokenizerBackend: options.tokenizerBackend || 'sudachi',
      localTokenizerFallbackBackend: options.localTokenizerFallbackBackend || 'sudachi',
      sudachiDictionary: options.sudachiDictionary || 'small',
      prepareSudachi: options.prepareSudachi || null,
      yomitanApiUrl: options.yomitanApiUrl || 'http://127.0.0.1:19633',
      yomitanScanLength: Number.isFinite(options.yomitanScanLength) ? options.yomitanScanLength : 10,
      yomitanRequestTimeout: Number.isFinite(options.yomitanRequestTimeout) ? options.yomitanRequestTimeout : 1800,
      jitenApiKey: options.jitenApiKey || '',
      jitenParseEndpoint: options.jitenParseEndpoint || 'https://api.jiten.moe/api/reader/parse',
      jitenRequestTimeout: Number.isFinite(options.jitenRequestTimeout) ? options.jitenRequestTimeout : 2200,
      jpdbApiKey: options.jpdbApiKey || '',
      jpdbParseEndpoint: options.jpdbParseEndpoint || 'https://jpdb.io/api/v1/parse',
      jpdbRequestTimeout: Number.isFinite(options.jpdbRequestTimeout) ? options.jpdbRequestTimeout : 2200,
      
      // Visual feedback
      highlightColor: options.highlightColor || 'rgba(0, 255, 136, 0.5)',
      cursorColor: options.cursorColor || 'rgba(255, 200, 0, 0.8)',
      showModeIndicator: options.showModeIndicator !== false,
      
      // Callbacks
      onBlockChange: options.onBlockChange || null,
      onCursorChange: options.onCursorChange || null,
      onModeChange: options.onModeChange || null,
      onButtonPress: options.onButtonPress || null,
      onConfirm: options.onConfirm || null,
      onCancel: options.onCancel || null,
      onConnectionChange: options.onConnectionChange || null,
      isOverlayReady: options.isOverlayReady || null,
      
      // Activation control
      controllerEnabled: options.controllerEnabled !== false, // Enable controller button activation
      keyboardEnabled: options.keyboardEnabled !== false, // Enable keyboard hotkey activation (handled by main process)
      connectToServer: options.connectToServer !== false, // Keep tokenizer requests usable without forcing controller activation
      inputSuppressed: options.inputSuppressed === true, // Temporarily suppress input handling (e.g., settings input test)
      
      // Keyboard bindings (parallel to gamepad buttons — each action can be triggered by keyboard OR controller)
      keyboardModifierKey: options.keyboardModifierKey || null,
      keyboardToggleKey: options.keyboardToggleKey || null,
      keyboardConfirmKey: options.keyboardConfirmKey || 'Enter',
      keyboardCancelKey: options.keyboardCancelKey || 'Escape',
      keyboardForwardEnterKey: options.keyboardForwardEnterKey || null,
      keyboardForwardSpaceKey: options.keyboardForwardSpaceKey || null,
      keyboardForwardCtrlKey: options.keyboardForwardCtrlKey || null,
      keyboardForwardEscapeKey: options.keyboardForwardEscapeKey || null,
      keyboardForwardClickKey: options.keyboardForwardClickKey || null,
      keyboardManualOverlayScanKey: options.keyboardManualOverlayScanKey || null,
      keyboardPauseToggleKey: options.keyboardPauseToggleKey || null,
      keyboardQuickActionsKey: options.keyboardQuickActionsKey ?? 'Tab',
      keyboardTokenModeToggleKey: options.keyboardTokenModeToggleKey || null,
      keyboardNextEntryKey: options.keyboardNextEntryKey || null,
      keyboardPrevEntryKey: options.keyboardPrevEntryKey || null,
      keyboardPrevJitenWordKey: options.keyboardPrevJitenWordKey || null,
      keyboardNextJitenWordKey: options.keyboardNextJitenWordKey || null,
      keyboardNavigateUp: options.keyboardNavigateUp || 'ArrowUp',
      keyboardNavigateDown: options.keyboardNavigateDown || 'ArrowDown',
      keyboardNavigateLeft: options.keyboardNavigateLeft || 'ArrowLeft',
      keyboardNavigateRight: options.keyboardNavigateRight || 'ArrowRight',
      keyboardMineButton: options.keyboardMineButton || null,
    };
    this.config.activationMode = this.normalizeActivationMode(this.config.activationMode);
    this.config.tokenizerBackend = this.normalizeTokenizerBackend(this.config.tokenizerBackend);
    this.config.localTokenizerFallbackBackend = this.normalizeLocalTokenizerFallbackBackend(this.config.localTokenizerFallbackBackend);
    this.config.yomitanApiUrl = String(this.config.yomitanApiUrl || 'http://127.0.0.1:19633').trim().replace(/\/+$/, '') || 'http://127.0.0.1:19633';
    this.config.yomitanScanLength = Math.max(1, Math.min(100, Number(this.config.yomitanScanLength) || 10));
    this.config.jitenApiKey = this.normalizeJitenApiKey(this.config.jitenApiKey);
    this.config.jitenParseEndpoint = this.getJitenApiEndpoint();
    this.config.jpdbApiKey = this.normalizeJpdbApiKey(this.config.jpdbApiKey);
    this.config.jpdbParseEndpoint = this.getJpdbApiEndpoint();
    this.refreshButtonBindings();
    this.refreshKeyboardBindings();
    this.normalizeInputTiming();
    
    // WebSocket connection
    this.ws = null;
    this.wsConnected = false;
    this.reconnectTimer = null;
    this.reconnectDelay = 2000; // ms
    this.overlayFocusHeld = false;
    
    // State
    this.gamepads = new Map(); // Connected gamepads from server
    this.isActive = false; // Whether controller navigation is active
    this.activationSource = null; // The input whose modifier owns this navigation session.
    this.toggleModeActive = false; // For toggle activation mode
    this.navigationPauseActive = false; // Manual pause-the-source toggle (only meaningful while navigation is active)
    this.currentBlockIndex = -1; // Currently selected text block
    this.currentCursorIndex = 0; // Cursor position within block (now token index)
    this.currentLineIndex = 0; // Line within the current block
    this.deactivatedSelection = null; // Character anchor to resume when re-entering unchanged text
    this.textBlocks = []; // Array of text block elements
    this.characters = []; // Characters in current block
    this.lines = []; // Line metadata for current block
    this.lineNavPrefersCharacters = false; // When true, treat up/down as character mode even in token mode
    
    // Token-based navigation
    this.tokens = []; // Array of tokens for current block {word, start, end, reading, headword}
    this.tokensBlockIndex = -1; // Block index these tokens belong to
    this.tokenMode = options.tokenMode === true; // Navigate by tokens (true) or characters (false)

    this.sudachiAvailable = false; // Whether Sudachi is available on the server
    this.yomitanBridgeReachable = false; // Whether in-overlay Yomitan bridge is reachable when selected
    this.yomitanApiReachable = false; // Whether Yomitan API is reachable when selected
    this.jitenApiReachable = false; // Whether JitenAPI is reachable when selected
    this.jpdbApiReachable = false; // Whether JPDB API is reachable when selected
    this.tokenCacheByBlock = new Map(); // blockIndex -> { text, tokens }
    this.pendingTokenizationByBlock = new Map(); // blockIndex -> text
    this.pendingTokenizationRequests = new Map(); // blockIndex -> cancellable request identity
    this.tokenizationRequestId = 0;
    this.pendingTokenizationStartedWhileNavigationActive = new Map(); // blockIndex -> boolean
    this.navigationActivationInProgress = false;
    this.pendingNavigationActivation = false;
    this.pendingJitenEntryPosition = null;
    
    // Button state tracking
    this.buttonStates = new Map(); // device -> {button: pressed}
    
    // Keyboard state tracking
    this.pressedKeys = new Set(); // Set of currently pressed key identifiers (e.g. "KeyA", "ArrowUp")
    this.keyboardModifiers = { ctrl: false, alt: false, shift: false, meta: false };
    
    // Repeat handling
    this.repeatTimers = new Map();
    this.lastNavigationTime = 0;
    this.lastToggleActionTimes = new Map();
    
    // Confirm-to-mine gating state
    this.pendingMineCandidate = null; // Set after lookup confirm; consumed by second confirm
    this.dictionaryPopupCount = 0;
    this.dictionaryPopupIds = new Set();
    this.dictionaryPopupVisible = false;
    this.dictionaryLookupTargetSequence = 0;
    this.lookupDismissToken = 0;
    this.lookupDismissTimer = null;
    this.lastLookupAnchorKey = null;
    this.activeLookup = null; // Lookup intent, including a request whose popup has not opened yet.
    this.navigationAwayHideToken = 0;
    this.navigationAwayHideTimer = null;
    this.deactivationHideTimer = null;

    // Thumbstick and virtual mouse state
    this.virtualMouse = {
      x: 0,
      y: 0,
      initialized: false,
      movedByAnalog: false,
      lastMoveTime: 0,
      lastUpdateTime: 0,
    };
    this.thumbstickLatch = new Map(); // axis -> latched boolean for one-shot actions
    this.lastPopupScrollTime = 0;
    this.popupActionSelectionActive = false;
    
    // Furigana request tracking
    this.furiganaRequestId = 0;
    this.pendingFuriganaRequests = new Map(); // requestId -> {resolve, reject, timeout}
    
    // Visual elements
    this.blockHighlight = null;
    this.cursorHighlight = null;
    this.cursorSegmentHighlights = [];
    this.virtualMouseCursor = null;
    this.modeIndicator = null;
    this.blockJumpTrail = null;
    this.blockJumpTrailAnimation = null;
    this.lastVisualNavigationAnchor = null;

    // DOM change tracking for live text updates
    this.textMutationObserver = null;
    this.pendingTextRefresh = false;
    this.textContentSignature = null;
    this.lastSelectionSnapshot = null; // Last known block rect + anchor position for redraw recovery
    
    // Bind methods
    this.onWebSocketMessage = this.onWebSocketMessage.bind(this);
    this.onWebSocketOpen = this.onWebSocketOpen.bind(this);
    this.onWebSocketClose = this.onWebSocketClose.bind(this);
    this.onWebSocketError = this.onWebSocketError.bind(this);
    this.onDictionaryPopupShown = this.onDictionaryPopupShown.bind(this);
    this.onDictionaryPopupHidden = this.onDictionaryPopupHidden.bind(this);
    
    // Shared state consumed by dictionary scanners.
    this.publishNavigationActiveState(false);

    // Initialize
    this.init();
  }
  
  isNavigationEnabled() {
    if (!this.config) return true;
    return Boolean(this.config.controllerEnabled || this.config.keyboardEnabled);
  }

  init() {
    // Create visual elements
    this.createVisualElements();
    
    // Connect to gamepad server only when the selected backend needs it.
    if (this.config.connectToServer !== false) {
      this.connectWebSocket();
    }

    // Keep overlays in sync with new text only when gamepad/keyboard navigation is enabled
    // (the handler may also stay mounted purely for WebSocket furigana).
    if (this.isNavigationEnabled()) {
      this.setupTextObserver();
    }
    this.setupDictionaryPopupTracking();
    this.stopJitenNavigationTracking = window.GsmJitenHighlight?.subscribeNavigationTokens?.(
      () => this.retryPendingJitenEntryPosition(),
    );
    
    console.log('[GamepadHandler] Initialized with config:', this.getConfigForLogging());
  }

  getIpcRenderer() {
    if (typeof window !== 'undefined' && window.ipcRenderer) {
      return window.ipcRenderer;
    }
    if (typeof require === 'function') {
      try {
        const electron = require('electron');
        if (electron && electron.ipcRenderer) {
          return electron.ipcRenderer;
        }
      } catch (e) {
        // Ignore - renderer may not expose Electron APIs in all contexts.
      }
    }
    return null;
  }

  requestOverlayFocus() {
    if (this.overlayFocusHeld || this.config.focusOverlayOnEntry === false) {
      return;
    }

    const ipc = this.getIpcRenderer();
    if (!ipc) {
      return;
    }

    ipc.send('gamepad-request-focus');
    this.overlayFocusHeld = true;
  }

  releaseOverlayFocus() {
    if (!this.overlayFocusHeld) {
      return;
    }

    const ipc = this.getIpcRenderer();
    if (ipc) {
      ipc.send('gamepad-release-focus');
    }
    this.overlayFocusHeld = false;
  }

  syncOverlayFocusState() {
    if (this.isActive && this.config.focusOverlayOnEntry !== false) {
      this.requestOverlayFocus();
      return;
    }

    this.releaseOverlayFocus();
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.deactivateNavigation();
    this.pendingNavigationActivation = false;
    this.pendingJitenEntryPosition = null;
    this.stopJitenNavigationTracking?.();
    this.publishNavigationActiveState(false);
    this.releaseOverlayFocus();
    this.clearPendingMineCandidate();
    this.tokenCacheByBlock.clear();
    this.disconnectWebSocket();
    
    // Clear reconnect timer
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    
    // Clear repeat timers
    this.repeatTimers.forEach(timer => clearTimeout(timer));
    this.repeatTimers.clear();
    this.clearDeactivationHideTimer();

    if (this.lookupDismissTimer) {
      clearTimeout(this.lookupDismissTimer);
      this.lookupDismissTimer = null;
    }

    if (this.navigationAwayHideTimer) {
      clearTimeout(this.navigationAwayHideTimer);
      this.navigationAwayHideTimer = null;
    }
    
    // Remove visual elements
    this.removeVisualElements();

    // Disconnect DOM observer
    if (this.textMutationObserver) {
      this.textMutationObserver.disconnect();
      this.textMutationObserver = null;
    }

    if (typeof window !== 'undefined') {
      this.stopDictionaryPopupTracking?.();
    }
    
    console.log('[GamepadHandler] Destroyed');
  }
  
  // ==================== WebSocket Connection ====================

  disconnectWebSocket() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      socket.onopen = socket.onclose = socket.onerror = socket.onmessage = null;
      socket.close();
    }
    this.resetServerState();
  }

  resetServerState() {
    this.wsConnected = false;

    this.sudachiAvailable = false;
    this.cancelPendingTokenization('Input server disconnected');
    this.rejectPendingFuriganaRequests('Input server disconnected');
    this.gamepads.clear();
    this.resetInputState();
    this.deactivateNavigation();
  }

  stopNavigationRepeats() {
    this.repeatTimers?.forEach(timer => clearTimeout(timer));
    this.repeatTimers?.clear();
  }

  resetInputState() {
    this.stopNavigationRepeats();
    this.buttonStates.clear();
    this.pressedKeys.clear();
    this.keyboardModifiers = { ctrl: false, alt: false, shift: false, meta: false };
    this.thumbstickLatch.clear();
    this.virtualMouse.lastUpdateTime = 0;
  }
  
  connectWebSocket() {
    if (this.destroyed || this.config.connectToServer === false) {
      return;
    }

    if (this.ws && this.ws.readyState <= WebSocket.OPEN) {
      return;
    }
    
    console.log(`[GamepadHandler] Connecting to gamepad server: ${this.config.serverUrl}`);
    
    try {
      const socket = new WebSocket(this.config.serverUrl);
      this.ws = socket;
      for (const [event, method] of Object.entries({ open: 'onWebSocketOpen',
        close: 'onWebSocketClose', error: 'onWebSocketError', message: 'onWebSocketMessage' })) {
        socket[`on${event}`] = data => {
          if (!this.destroyed && this.ws === socket) this[method](data);
        };
      }
    } catch (e) {
      console.error('[GamepadHandler] WebSocket connection error:', e);
      this.scheduleReconnect();
    }
  }

  getRequestedServiceFeatures() {
    const features = new Set();
    if (this.config.keyboardEnabled) {
      features.add('keyboard');
    }
    for (const backend of [
      this.config.tokenizerBackend,
      this.config.localTokenizerFallbackBackend,
    ]) {
      const normalized = String(backend || '').trim().toLowerCase();
      if (normalized === 'sudachi') {
        features.add(normalized);
      }
    }
    return [...features];
  }

  sendServiceFeatureConfiguration() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return;
    }
    this.ws.send(JSON.stringify({
      type: 'configure_features',
      features: this.getRequestedServiceFeatures(),
    }));
    this.ws.send(JSON.stringify({
      type: 'configure_sudachi',
      dictionary: this.config.sudachiDictionary || 'small',
    }));
  }
  
  onWebSocketOpen() {
    console.log('[GamepadHandler] Connected to gamepad server');
    this.wsConnected = true;
    this.primeConfiguredLocalTokenizerAvailability();
    this.cancelPendingTokenization('Input server reconnected');
    
    // Clear any pending reconnect
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    
    this.sendServiceFeatureConfiguration();

    // Request current state
    this.ws.send(JSON.stringify({ type: 'get_state' }));

    // Tell the server which keys we react to, so it only broadcasts those.
    this.sendKeyboardCaptureAllowlist();

    // Dispatch event
    window.dispatchEvent(new CustomEvent('gsm-gamepad-server-connected'));
    
    if (this.config.onConnectionChange) {
      this.config.onConnectionChange({ connected: true });
    }

    // Proactively pre-tokenize current text so token mode is ready before activation.
    this.refreshTextBlocks();
    this.prefetchTokenizationForAllBlocks();
  }
  
  onWebSocketClose() {
    console.log('[GamepadHandler] Disconnected from gamepad server');
    this.ws = null;
    this.resetServerState();
    
    // Dispatch event
    window.dispatchEvent(new CustomEvent('gsm-gamepad-server-disconnected'));
    
    if (this.config.onConnectionChange) {
      this.config.onConnectionChange({ connected: false });
    }
    
    // Schedule reconnect
    this.scheduleReconnect();
  }
  
  onWebSocketError(error) {
    console.error('[GamepadHandler] WebSocket error:', error);
  }
  
  scheduleReconnect() {
    if (this.destroyed || this.config.connectToServer === false) {
      return;
    }

    if (this.reconnectTimer) return;
    
    console.log(`[GamepadHandler] Reconnecting in ${this.reconnectDelay}ms...`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectWebSocket();
    }, this.reconnectDelay);
  }
  
  onWebSocketMessage(event) {
    try {
      const data = JSON.parse(event.data);
      this.processServerMessage(data);
    } catch (e) {
      console.error('[GamepadHandler] Error parsing message:', e);
    }
  }
  
  // ==================== Message Processing ====================
  
  processServerMessage(data) {
    switch (data.type) {
      case 'gamepad_connected':
        this.onGamepadConnected(data);
        break;
        
      case 'gamepad_disconnected':
        this.onGamepadDisconnected(data);
        break;
        
      case 'gamepad_state':
        this.onGamepadState(data);
        break;
        
      case 'button':
        this.onButtonEvent(data);
        break;
        
      case 'axis':
        this.onAxisEvent(data);
        break;
        
      case 'sudachi_dictionary_changed':
        if (this.sudachiPreparing) break;
        this.cancelPendingTokenization('Japanese dictionary changed');
        if (data.dictionary) this.config.sudachiDictionary = data.dictionary;
        this.tokenCacheByBlock.clear();
        this.tokens = [];
        this.dictionarySetupError = null;
        this.sudachiAvailable = data.state === 'ready' || data.state === 'installed';
        if (this.sudachiAvailable) {
          window.dispatchEvent(new CustomEvent('gsm-sudachi-ready'));
          this.prefetchTokenizationForAllBlocks();
        } else {
          this.reportDictionarySetup(data.error);
        }
        break;
      case 'sudachi_configuration':
        if (data.dictionary) this.config.sudachiDictionary = data.dictionary;
        if (!this.getRequestedServiceFeatures().includes('sudachi')) break;
        if (data.state === 'setup_required' && this.config.prepareSudachi && !this.sudachiAutoSetupAttempted) {
          void this.prepareMissingSudachi();
        } else if (data.state === 'setup_required' || data.state === 'error') {
          this.reportDictionarySetup(data.error);
        } else if (data.state === 'ready' || data.state === 'installed') {
          this.dictionarySetupError = null;
          this.sudachiAvailable = true;
          window.dispatchEvent(new CustomEvent('gsm-sudachi-ready'));
        }
        break;
      case 'tokens':
        this.onTokensReceived(data);
        break;
      
      case 'furigana':
        this.onFuriganaReceived(data);
        break;

      case 'keyboard_event':
      case 'mouse_event':
        this.onKeyboardEvent(data);
        break;
        
      case 'pong':
        // Heartbeat response
        break;
    }
  }
  
  onTokensReceived(data, request = null) {
    if (this.destroyed) return;
    const pending = this.pendingTokenizationRequests?.get(data.blockIndex);
    if (!request && pending?.resolveServer) {
      // New servers echo requestId; text/backend checks also support older servers.
      if (data.requestId != null && data.requestId !== pending.id) return;
      if (data.text !== pending.text || data.tokenSource !== pending.backend) return;
      pending.resolveServer(data);
      return;
    }
    if (request && !this.isTokenizationRequestCurrent(data.blockIndex, request)) return;
    if (!request && (pending || data.requestId != null)) return;
    if (!request && data.tokenSource && !this.pendingTokenizationByBlock.has(data.blockIndex)) return;
    if (!Number.isInteger(data.blockIndex) || data.blockIndex < 0 || data.blockIndex >= this.textBlocks.length) return;
    const currentBlockText = this.getBlockText(data.blockIndex, data.blockIndex === this.currentBlockIndex);
    if (typeof data.text === 'string' && data.text !== currentBlockText) return;

    const {
      blockIndex,
      tokens,

      sudachiAvailable,
      tokenSource,
      yomitanBridgeAvailable,
      yomitanApiAvailable,
      jitenApiAvailable,
      jpdbApiAvailable,
      text,
    } = data;

    if (typeof sudachiAvailable === 'boolean') {
      this.sudachiAvailable = sudachiAvailable;
      if (sudachiAvailable && this.dictionarySetupError) {
        this.dictionarySetupError = null;
        window.dispatchEvent(new CustomEvent('gsm-sudachi-ready'));
      }
    } else if (tokenSource === 'sudachi') {
      this.sudachiAvailable = true;
    }
    if (typeof yomitanBridgeAvailable === 'boolean') {
      this.yomitanBridgeReachable = yomitanBridgeAvailable;
    } else if (tokenSource === 'yomitan-bridge') {
      this.yomitanBridgeReachable = true;
    }
    if (typeof yomitanApiAvailable === 'boolean') {
      this.yomitanApiReachable = yomitanApiAvailable;
    } else if (tokenSource === 'yomitan-api') {
      this.yomitanApiReachable = true;
    }
    if (typeof jitenApiAvailable === 'boolean') {
      this.jitenApiReachable = jitenApiAvailable;
    } else if (tokenSource === 'jiten-api') {
      this.jitenApiReachable = true;
    }
    if (typeof jpdbApiAvailable === 'boolean') {
      this.jpdbApiReachable = jpdbApiAvailable;
    } else if (tokenSource === 'jpdb-api') {
      this.jpdbApiReachable = true;
    }
    
    const resolvedText = typeof text === 'string' ? text : currentBlockText;
    const pendingNavigationStates = this.pendingTokenizationStartedWhileNavigationActive;
    const startedWhileActive = pendingNavigationStates?.has(blockIndex)
      ? pendingNavigationStates.get(blockIndex)
      : this.isNavigationActive();
    this.pendingTokenizationByBlock.delete(blockIndex);
    pendingNavigationStates?.delete(blockIndex);
    if (!this.shouldTokenizeText(resolvedText)) {
      this.tokenCacheByBlock.delete(blockIndex);
      if (blockIndex === this.currentBlockIndex) {
        this.tokens = [];
        this.tokensBlockIndex = -1;
      }
      this.updateModeIndicatorText();
      return;
    }

    const tokenList = data.setupRequired ? [] : this.normalizeNavigationTokens(tokens, resolvedText, tokenSource);
    if (data.setupRequired) this.tokenCacheByBlock.delete(blockIndex);
    else this.tokenCacheByBlock.set(blockIndex, { text: resolvedText, tokens: tokenList });
    if (blockIndex === this.currentBlockIndex) {
      const anchorCharIndex = Math.max(0, this.getCurrentAnchorCharIndex());
      this.tokens = tokenList;
      this.tokensBlockIndex = blockIndex;

      // Sentence/Jiten jumps retain an exact character anchor. Other selections
      // must be remapped when token boundaries change, including empty results.
      if (this.tokenMode && !this.lineNavPrefersCharacters && this.isNavigationActive()) {
        const hasTokens = tokenList.length > 0;
        const shouldConfirm = !startedWhileActive && Boolean(this.activeLookup);
        const syncedFromMouse = hasTokens && this.syncSelectionFromVirtualMouse(
          null, { autoConfirm: shouldConfirm },
        );
        if (!syncedFromMouse) {
          this.currentCursorIndex = hasTokens ? this.charIndexToTokenIndex(anchorCharIndex) : anchorCharIndex;
          this.currentLineIndex = this.getLineIndexForCursor();
          this.updateVisuals();
        }
        this.syncVirtualMouseToCurrentSelection();
        if (this.pendingJitenEntryPosition?.blockIndex === blockIndex) {
          this.pendingJitenEntryPosition.charIndex = this.getCurrentAnchorCharIndex();
        }
        if (hasTokens && !syncedFromMouse && shouldConfirm) this.autoConfirmSelection();
      }
    }
    this.updateModeIndicatorText();
  }
  
  onFuriganaReceived(data) {
    if (this.destroyed) return;
    const pendingRequest = this.pendingFuriganaRequests.get(data.requestId);
    // A timed-out or cancelled reply must not repaint a newer text frame.
    if (data.requestId != null && !pendingRequest) return;
    if (data.setupRequired || data.sudachiAvailable === false || data.error) {
      if (pendingRequest) {
        clearTimeout(pendingRequest.timeout);
        this.pendingFuriganaRequests.delete(data.requestId);
        pendingRequest.reject(new Error(data.error || 'Open Japanese dictionary setup and retry.'));
      }
      this.reportDictionarySetup(data.error);
      return;
    }
    if (data.sudachiAvailable && this.dictionarySetupError) {
      this.dictionarySetupError = null;
      window.dispatchEvent(new CustomEvent('gsm-sudachi-ready'));
    }
    // Handle furigana response from server
    const {
      lineIndex,
      segments,

      sudachiAvailable,
      text,
      requestId,
      yomitanBridgeAvailable,
      yomitanApiAvailable,
      jitenApiAvailable,
      jpdbApiAvailable,
    } = data;

    if (typeof sudachiAvailable === 'boolean') {
      this.sudachiAvailable = sudachiAvailable;
    }
    if (typeof yomitanBridgeAvailable === 'boolean') {
      this.yomitanBridgeReachable = yomitanBridgeAvailable;
    }
    if (typeof yomitanApiAvailable === 'boolean') {
      this.yomitanApiReachable = yomitanApiAvailable;
    }
    if (typeof jitenApiAvailable === 'boolean') {
      this.jitenApiReachable = jitenApiAvailable;
    }
    if (typeof jpdbApiAvailable === 'boolean') {
      this.jpdbApiReachable = jpdbApiAvailable;
    }
    
    // Check if there's a pending request for this
    const normalizedSegments = this.normalizeFuriganaSegments(
      segments || [],
      text,
      pendingRequest?.backend || this.normalizeTokenizerBackend(this.config.tokenizerBackend)
    );

    if (pendingRequest) {
      const { resolve, timeout } = pendingRequest;
      clearTimeout(timeout);
      this.pendingFuriganaRequests.delete(requestId);
      
      resolve({
        lineIndex,
        text,
        segments: normalizedSegments,

        sudachiAvailable,
      });
    }
    
    // Also dispatch an event for non-Promise based usage
    window.dispatchEvent(new CustomEvent('gsm-furigana-received', {
      detail: { lineIndex, text, segments: normalizedSegments, sudachiAvailable }
    }));

    this.updateModeIndicatorText();
  }
  
  /**
   * Request furigana readings for text.
   * Uses the selected backend (Sudachi service, Yomitan bridge/API, Jiten, or JPDB).
   * Returns a Promise that resolves with the furigana segments.
   * 
   * @param {string} text - The text to get furigana for
   * @param {number} lineIndex - Optional line index for tracking
   * @param {number} timeout - Timeout in ms (default 5000)
   * @returns {Promise<{lineIndex: number, text: string, segments: Array, sudachiAvailable: boolean}>}
   */
  async requestFurigana(text, lineIndex = 0, timeout = 5000) {
    if (!text || this.destroyed) {
      return {
        lineIndex,
        text: '',
        segments: [],
        sudachiAvailable: this.sudachiAvailable,
      };
    }

    let lastError = null;
    for (const backend of this.getBackendAttemptOrder()) {
      if (this.destroyed) return this.buildFallbackFuriganaResponse(text, lineIndex);
      try {
        return await this.requestFuriganaWithBackend(backend, text, lineIndex, timeout);
      } catch (error) {
        lastError = error;
        console.warn(`[GamepadHandler] Furigana backend "${backend}" failed: ${error.message}`);
      }
    }

    if (lastError) {
      console.warn(`[GamepadHandler] Furigana fallback exhausted for line ${lineIndex}: ${lastError.message}`);
    }
    this.reportDictionarySetup(lastError?.message);
    throw lastError || new Error("Open Japanese dictionary setup and retry.");
  }
  
  /**
   * Check if furigana requests are available for the current backend.
   * @returns {boolean}
   */
  isFuriganaAvailable() {
    return this.canRequestFurigana();
  }

  canRequestFurigana() {
    const primaryBackend = this.normalizeTokenizerBackend(this.config.tokenizerBackend);
    if (primaryBackend === 'yomitan-bridge') {
      // Allow trying requests even before first successful ping; request handles fallback.
      return true;
    }
    if (primaryBackend === 'yomitan-api') {
      // Allow trying requests even before first successful ping; request handles fallback.
      return true;
    }
    if (primaryBackend === 'jiten-api') {
      return !!this.getJitenApiKey() || this.isLocalTokenizerBackendReady(this.config.localTokenizerFallbackBackend);
    }
    if (primaryBackend === 'jpdb-api') {
      return !!this.getJpdbApiKey() || this.isLocalTokenizerBackendReady(this.config.localTokenizerFallbackBackend);
    }
    if (primaryBackend === 'sudachi') {
      return this.isLocalTokenizerBackendReady('sudachi') || this.isLocalTokenizerBackendReady(this.config.localTokenizerFallbackBackend);
    }
    return this.isLocalTokenizerBackendReady('sudachi') || this.isLocalTokenizerBackendReady(this.config.localTokenizerFallbackBackend);
  }

  normalizeTokenizerBackend(value) {
    const normalized = String(value || 'sudachi').trim().toLowerCase();
    if (normalized === 'sudachi' || normalized === 'yomitan-bridge' || normalized === 'yomitan-api' || normalized === 'jiten-api' || normalized === 'jpdb-api') {
      return normalized;
    }
    return 'sudachi';
  }

  normalizeLocalTokenizerFallbackBackend(_value) {
    return 'sudachi';
  }

  isLocalTokenizerBackend(value) {
    const normalized = this.normalizeLocalTokenizerFallbackBackend(value);
    return normalized === 'sudachi';
  }

  isLocalTokenizerBackendReady(_value) {
    if (!this.wsConnected || !this.ws) {
      return false;
    }
    return true; // Requests retry after setup without requiring a reconnect.
  }

  getConfiguredLocalTokenizerBackends(preferredBackend = this.config.tokenizerBackend) {
    const backends = new Set();
    const primaryBackend = this.normalizeTokenizerBackend(preferredBackend);
    if (primaryBackend === 'sudachi') {
      backends.add(primaryBackend);
    }

    const fallbackBackend = this.getConfiguredLocalTokenizerFallbackBackend();
    if (fallbackBackend === 'sudachi') {
      backends.add(fallbackBackend);
    }

    return backends;
  }

  primeConfiguredLocalTokenizerAvailability() {
    if (!this.wsConnected || !this.ws) {
      return;
    }

    const localBackends = this.getConfiguredLocalTokenizerBackends();
    if (localBackends.has('sudachi')) {
      this.sudachiAvailable = true;
    }
  }

  getConfiguredLocalTokenizerFallbackBackend() {
    return this.normalizeLocalTokenizerFallbackBackend(this.config.localTokenizerFallbackBackend);
  }

  getBackendAttemptOrder(preferredBackend = this.config.tokenizerBackend) {
    const normalizedPreferred = this.normalizeTokenizerBackend(preferredBackend);
    const fallbackLocalBackend = this.getConfiguredLocalTokenizerFallbackBackend();
    const backends = [normalizedPreferred];
    if (!backends.includes(fallbackLocalBackend)) {
      backends.push(fallbackLocalBackend);
    }
    return backends;
  }

  buildFallbackFuriganaResponse(text, lineIndex = 0, backend = null) {
    return {
      lineIndex,
      text: String(text || ''),
      segments: this.normalizeFuriganaSegments([], text, backend || this.config.tokenizerBackend),

      sudachiAvailable: this.sudachiAvailable,
    };
  }

  emitFallbackTokenizationResult(blockIndex, text, tokenSource = null, request = null) {
    this.onTokensReceived({
      type: 'tokens',
      blockIndex,
      text,
      tokens: [],
      setupRequired: Boolean(this.dictionarySetupError),
      tokenSource: tokenSource || this.normalizeTokenizerBackend(this.config.tokenizerBackend),

      sudachiAvailable: this.sudachiAvailable,
      yomitanBridgeAvailable: this.yomitanBridgeReachable,
      yomitanApiAvailable: this.yomitanApiReachable,
      jitenApiAvailable: this.jitenApiReachable,
      jpdbApiAvailable: this.jpdbApiReachable,
    }, request);
  }

  normalizeActivationMode(value) {
    const normalized = String(value || 'modifier').trim().toLowerCase();
    return normalized === 'toggle' ? 'toggle' : 'modifier';
  }

  refreshButtonBindings() {
    this.buttonBindings = {
      modifierButton: normalizeGamepadBindingValue(this.config.modifierButton, 4),
      toggleButton: normalizeGamepadBindingValue(this.config.toggleButton, 8),
      confirmButton: normalizeGamepadBindingValue(this.config.confirmButton, 0),
      cancelButton: normalizeGamepadBindingValue(this.config.cancelButton, 1),
      forwardEnterButton: normalizeGamepadBindingValue(this.config.forwardEnterButton, -1),
      forwardSpaceButton: normalizeGamepadBindingValue(this.config.forwardSpaceButton, -1),
      forwardCtrlButton: normalizeGamepadBindingValue(this.config.forwardCtrlButton, -1),
      forwardEscapeButton: normalizeGamepadBindingValue(this.config.forwardEscapeButton, -1),
      forwardClickButton: normalizeGamepadBindingValue(this.config.forwardClickButton, -1),
      manualOverlayScanButton: normalizeGamepadBindingValue(this.config.manualOverlayScanButton, -1),
      translateButton: normalizeGamepadBindingValue(this.config.translateButton, -1),
      pauseToggleButton: normalizeGamepadBindingValue(this.config.pauseToggleButton, -1),
      quickActionsButton: normalizeGamepadBindingValue(this.config.quickActionsButton, 9),
      tokenModeToggleButton: normalizeGamepadBindingValue(this.config.tokenModeToggleButton, 3),
      mineButton: normalizeGamepadBindingValue(this.config.mineButton, 0),
      nextEntryButton: normalizeGamepadBindingValue(this.config.nextEntryButton, 7),
      prevEntryButton: normalizeGamepadBindingValue(this.config.prevEntryButton, 6),
      prevJitenWordButton: normalizeGamepadBindingValue(this.config.prevJitenWordButton, -1),
      nextJitenWordButton: normalizeGamepadBindingValue(this.config.nextJitenWordButton, -1),
      dpadUp: normalizeGamepadBindingValue(this.config.dpadUp, 12),
      dpadDown: normalizeGamepadBindingValue(this.config.dpadDown, 13),
      dpadLeft: normalizeGamepadBindingValue(this.config.dpadLeft, 14),
      dpadRight: normalizeGamepadBindingValue(this.config.dpadRight, 15),
    };
  }

  refreshKeyboardBindings() {
    this.keyboardBindings = {
      modifierKey: normalizeKeyboardBindingValue(this.config.keyboardModifierKey),
      toggleKey: normalizeKeyboardBindingValue(this.config.keyboardToggleKey),
      confirmKey: normalizeKeyboardBindingValue(this.config.keyboardConfirmKey, 'Enter'),
      cancelKey: normalizeKeyboardBindingValue(this.config.keyboardCancelKey, 'Escape'),
      forwardEnterKey: normalizeKeyboardBindingValue(this.config.keyboardForwardEnterKey),
      forwardSpaceKey: normalizeKeyboardBindingValue(this.config.keyboardForwardSpaceKey),
      forwardCtrlKey: normalizeKeyboardBindingValue(this.config.keyboardForwardCtrlKey),
      forwardEscapeKey: normalizeKeyboardBindingValue(this.config.keyboardForwardEscapeKey),
      forwardClickKey: normalizeKeyboardBindingValue(this.config.keyboardForwardClickKey),
      manualOverlayScanKey: normalizeKeyboardBindingValue(this.config.keyboardManualOverlayScanKey),
      pauseToggleKey: normalizeKeyboardBindingValue(this.config.keyboardPauseToggleKey),
      quickActionsKey: normalizeKeyboardBindingValue(this.config.keyboardQuickActionsKey, 'Tab'),
      tokenModeToggleKey: normalizeKeyboardBindingValue(this.config.keyboardTokenModeToggleKey),
      nextEntryKey: normalizeKeyboardBindingValue(this.config.keyboardNextEntryKey),
      prevEntryKey: normalizeKeyboardBindingValue(this.config.keyboardPrevEntryKey),
      prevJitenWordKey: normalizeKeyboardBindingValue(this.config.keyboardPrevJitenWordKey),
      nextJitenWordKey: normalizeKeyboardBindingValue(this.config.keyboardNextJitenWordKey),
      navigateUp: normalizeKeyboardBindingValue(this.config.keyboardNavigateUp, 'ArrowUp'),
      navigateDown: normalizeKeyboardBindingValue(this.config.keyboardNavigateDown, 'ArrowDown'),
      navigateLeft: normalizeKeyboardBindingValue(this.config.keyboardNavigateLeft, 'ArrowLeft'),
      navigateRight: normalizeKeyboardBindingValue(this.config.keyboardNavigateRight, 'ArrowRight'),
      mineButton: normalizeKeyboardBindingValue(this.config.keyboardMineButton),
    };
    this.sendKeyboardCaptureAllowlist();
  }

  /**
   * Build the set of key identifiers the overlay actually reacts to. The server
   * only broadcasts these keys (plus the modifier keys, needed so combos can be
   * tracked) — every other key the user types is never transmitted. This is the
   * allowlist that keeps the input server from behaving like a keylogger.
   */
  buildKeyboardCaptureAllowlist() {
    // Modifier keys are always needed so the client can track modifier state for
    // combos and modifier-only hotkeys. They reveal no typed content.
    const keys = new Set([
      'ShiftLeft', 'ShiftRight',
      'ControlLeft', 'ControlRight',
      'AltLeft', 'AltRight',
      'MetaLeft', 'MetaRight',
    ]);
    const bindings = this.keyboardBindings || {};
    for (const binding of Object.values(bindings)) {
      if (binding && !binding.disabled && binding.key) {
        keys.add(binding.key);
      }
    }
    return Array.from(keys);
  }

  sendKeyboardCaptureAllowlist() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(JSON.stringify({
        type: 'configure_keyboard_capture',
        keys: this.buildKeyboardCaptureAllowlist(),
      }));
    } catch (error) {
      console.warn('[GamepadHandler] Failed to send keyboard capture allowlist:', error);
    }
  }

  syncButtonStatesFromSnapshot(device, buttons) {
    const normalizedStates = {};

    if (Array.isArray(buttons)) {
      buttons.forEach((buttonValue, index) => {
        if (!Number.isInteger(index)) {
          return;
        }

        const pressed = typeof buttonValue === 'object' && buttonValue !== null
          ? (buttonValue.pressed === true || Number(buttonValue.value) > 0.5)
          : !!buttonValue;
        if (pressed) {
          normalizedStates[index] = true;
        }
      });
    } else if (buttons && typeof buttons === 'object') {
      Object.entries(buttons).forEach(([buttonIndex, buttonValue]) => {
        const numericIndex = Number(buttonIndex);
        if (!Number.isInteger(numericIndex) || numericIndex < 0) {
          return;
        }

        const pressed = typeof buttonValue === 'object' && buttonValue !== null
          ? (buttonValue.pressed === true || Number(buttonValue.value) > 0.5)
          : !!buttonValue;
        if (pressed) {
          normalizedStates[numericIndex] = true;
        }
      });
    }

    this.buttonStates.set(device, normalizedStates);
    if (this.config.activationMode === 'modifier' && this.activationSource?.type === 'gamepad' &&
        this.activationSource.device === device && !this.isButtonBindingHeld(this.buttonBindings.modifierButton, device)) {
      this.deactivateNavigation();
    }
  }

  bindingContainsButton(binding, buttonIndex) {
    return !!(binding && Array.isArray(binding.buttons) && binding.buttons.includes(buttonIndex));
  }

  isButtonBindingHeld(binding, device) {
    if (!binding || binding.disabled || !Array.isArray(binding.buttons) || binding.buttons.length === 0) {
      return false;
    }

    const buttonStates = this.buttonStates.get(device) || {};
    return binding.buttons.every((buttonIndex) => buttonStates[buttonIndex] === true);
  }

  matchesButtonBindingDown(binding, device, buttonIndex) {
    return this.bindingContainsButton(binding, buttonIndex) && this.isButtonBindingHeld(binding, device);
  }


  describeButtonBinding(binding) {
    return binding && typeof binding.label === 'string' ? binding.label : 'Disabled';
  }

  normalizeJitenApiKey(value) {
    return String(value || '').trim();
  }

  isUsingYomitanApi() {
    return String(this.config.tokenizerBackend || 'sudachi').toLowerCase() === 'yomitan-api';
  }

  isUsingSudachi() {
    return String(this.config.tokenizerBackend || 'sudachi').toLowerCase() === 'sudachi';
  }

  isUsingYomitanBridge() {
    return String(this.config.tokenizerBackend || 'sudachi').toLowerCase() === 'yomitan-bridge';
  }

  isUsingJitenApi() {
    return String(this.config.tokenizerBackend || 'sudachi').toLowerCase() === 'jiten-api';
  }

  isUsingJpdbApi() {
    return String(this.config.tokenizerBackend || 'sudachi').toLowerCase() === 'jpdb-api';
  }

  getYomitanApiBaseUrl() {
    const raw = String(this.config.yomitanApiUrl || 'http://127.0.0.1:19633').trim();
    return raw.replace(/\/+$/, '') || 'http://127.0.0.1:19633';
  }

  getJitenApiEndpoint() {
    const raw = String(this.config.jitenParseEndpoint || 'https://api.jiten.moe/api/reader/parse').trim();
    return raw || 'https://api.jiten.moe/api/reader/parse';
  }

  getJitenApiKey() {
    return this.normalizeJitenApiKey(this.config.jitenApiKey);
  }

  getApiClientHeaders() {
    return {
      'X-Client-Name': 'GameSentenceMiner',
      'X-Client-Component': 'GSM-Overlay',
      'X-Client-Version': 'unknown',
    };
  }

  normalizeJpdbApiKey(value) {
    return String(value || '').trim();
  }

  getJpdbApiEndpoint() {
    const raw = String(this.config.jpdbParseEndpoint || 'https://jpdb.io/api/v1/parse').trim();
    return raw || 'https://jpdb.io/api/v1/parse';
  }

  getJpdbApiKey() {
    return this.normalizeJpdbApiKey(this.config.jpdbApiKey);
  }

  getYomitanBridge() {
    if (typeof window === 'undefined') {
      return null;
    }
    const bridge = window.gsmYomitanBridge;
    if (!bridge || typeof bridge.invoke !== 'function') {
      return null;
    }
    return bridge;
  }

  getFuriganaUtils() {
    if (typeof window === 'undefined') {
      return null;
    }
    const utils = window.GSMFuriganaUtils;
    if (!utils || typeof utils.normalizeBackendSegments !== 'function') {
      return null;
    }
    return utils;
  }

  normalizeFuriganaSegments(segments, text, source = null) {
    const utils = this.getFuriganaUtils();
    if (!utils) {
      return Array.isArray(segments) ? segments : [];
    }
    return utils.normalizeBackendSegments(text, segments, {
      source: source || String(this.config.tokenizerBackend || 'sudachi').toLowerCase(),
    });
  }

  normalizeNavigationTokens(tokens, text, source) {
    // Overlay boxes and local tokenizers count Unicode characters. Remote
    // tokenizers use JavaScript/.NET UTF-16 positions, which differ for astral
    // characters (for example 𠮷). Convert exactly once, when storing the result.
    const utf16Offsets = ['yomitan-bridge', 'yomitan-api', 'jiten-api', 'jpdb-api'].includes(source);
    const offsets = new Map([[0, 0]]);
    let utf16Index = 0;
    let characterIndex = 0;
    for (const character of text) {
      utf16Index += character.length;
      offsets.set(utf16Index, ++characterIndex);
    }
    return (Array.isArray(tokens) ? tokens : []).flatMap(token => {
      if (!token || !Number.isInteger(token.start)) return [];
      const rawEnd = token.end ?? (token.start + (token.length ?? 1));
      const start = utf16Offsets ? offsets.get(token.start) : token.start;
      const end = utf16Offsets ? offsets.get(rawEnd) : rawEnd;
      if (!Number.isInteger(start) || !Number.isInteger(end)
        || start < 0 || end <= start || end > characterIndex) return [];
      return [{ ...token, start, end }];
    });
  }

  buildCharacterTokens(text) {
    const tokens = [];
    let start = 0;
    for (const word of text) {
      const end = start + word.length;
      if (word.trim()) tokens.push({ word, start, end });
      start = end;
    }
    return tokens;
  }

  requestFuriganaWithBackend(backend, text, lineIndex = 0, timeout = 5000) {
    const normalizedBackend = this.normalizeTokenizerBackend(backend);
    if (normalizedBackend === 'yomitan-bridge') {
      return this.requestFuriganaFromYomitanBridge(text, lineIndex, timeout);
    }
    if (normalizedBackend === 'yomitan-api') {
      return this.requestFuriganaFromYomitanApi(text, lineIndex, timeout);
    }
    if (normalizedBackend === 'jiten-api') {
      return this.requestFuriganaFromJitenApi(text, lineIndex, timeout);
    }
    if (normalizedBackend === 'jpdb-api') {
      return this.requestFuriganaFromJpdbApi(text, lineIndex, timeout);
    }
    return this.requestFuriganaFromServer(text, lineIndex, timeout, normalizedBackend);
  }

  requestFuriganaFromServer(text, lineIndex = 0, timeout = 5000, backend = 'sudachi') {
    return new Promise((resolve, reject) => {
      const normalizedBackend = this.normalizeLocalTokenizerFallbackBackend(backend);
      if (this.destroyed || !this.wsConnected || !this.ws) {
        reject(new Error('Not connected to server'));
        return;
      }


      if (normalizedBackend === 'sudachi' && this.sudachiPreparing) {
        reject(new Error('Downloading Japanese dictionary'));
        return;
      }

      const requestId = ++this.furiganaRequestId;

      const timeoutId = setTimeout(() => {
        if (this.pendingFuriganaRequests.has(requestId)) {
          this.pendingFuriganaRequests.delete(requestId);
          reject(new Error('Furigana request timed out'));
        }
      }, timeout);

      this.pendingFuriganaRequests.set(requestId, {
        resolve,
        reject,
        timeout: timeoutId,
        backend: normalizedBackend,
      });

      try {
        this.ws.send(JSON.stringify({
          type: 'get_furigana',
          text,
          lineIndex,
          requestId,
          backend: normalizedBackend,
        }));
      } catch (error) {
        clearTimeout(timeoutId);
        this.pendingFuriganaRequests.delete(requestId);
        reject(error);
      }
    });
  }

  rejectPendingFuriganaRequests(reason = 'Tokenizer connection closed') {
    for (const { reject, timeout } of this.pendingFuriganaRequests?.values() || []) {
      clearTimeout(timeout);
      reject(new Error(reason));
    }
    this.pendingFuriganaRequests?.clear();
  }

  async requestYomitanBridgeTokenize(text, timeout = null) {
    const bridge = this.getYomitanBridge();
    if (!bridge) {
      this.yomitanBridgeReachable = false;
      throw new Error('Yomitan overlay bridge is unavailable');
    }

    const requestTimeout = Number.isFinite(timeout) ? timeout : this.config.yomitanRequestTimeout;
    const safeTimeout = Math.max(200, Math.min(15000, Number(requestTimeout) || 1800));
    const scanLength = Math.max(1, Math.min(100, Number(this.config.yomitanScanLength) || 10));

    try {
      const payload = await bridge.tokenize(text, scanLength, { timeoutMs: safeTimeout });
      this.yomitanBridgeReachable = true;
      return this.extractYomitanContent(payload);
    } catch (error) {
      this.yomitanBridgeReachable = false;
      throw error;
    }
  }

  async requestFuriganaFromYomitanBridge(text, lineIndex = 0, timeout = 5000) {
    if (!text) {
      return {
        lineIndex,
        text: '',
        segments: [],
      };
    }

    try {
      const content = await this.requestYomitanBridgeTokenize(text, timeout);
      const segments = this.normalizeFuriganaSegments(
        this.convertYomitanContentToFuriganaSegments(content, text),
        text,
        'yomitan-bridge'
      );
      return {
        lineIndex,
        text,
        segments,
        yomitanBridgeAvailable: true,
      };
    } catch (error) {
      throw error;
    }
  }

  async requestFuriganaFromYomitanApi(text, lineIndex = 0, timeout = 5000) {
    if (!text) {
      return {
        lineIndex,
        text: '',
        segments: [],
      };
    }

    try {
      const content = await this.requestYomitanTokenize(text, timeout);
      const segments = this.normalizeFuriganaSegments(
        this.convertYomitanContentToFuriganaSegments(content, text),
        text,
        'yomitan-api'
      );
      return {
        lineIndex,
        text,
        segments,
        yomitanApiAvailable: true,
      };
    } catch (error) {
      throw error;
    }
  }

  async requestFuriganaFromJitenApi(text, lineIndex = 0, timeout = 5000) {
    if (!text) {
      return {
        lineIndex,
        text: '',
        segments: [],
      };
    }

    if (!this.getJitenApiKey()) {
      throw new Error('JitenAPI key is missing');
    }

    try {
      const payload = await this.requestJitenParse(text, timeout);
      const segments = this.normalizeFuriganaSegments(
        this.convertJitenPayloadToFuriganaSegments(payload, text),
        text,
        'jiten-api'
      );
      return {
        lineIndex,
        text,
        segments,
        jitenApiAvailable: true,
        jitenPayload: payload,
      };
    } catch (error) {
      throw error;
    }
  }

  async requestFuriganaFromJpdbApi(text, lineIndex = 0, timeout = 5000) {
    if (!text) {
      return {
        lineIndex,
        text: '',
        segments: [],
      };
    }

    if (!this.getJpdbApiKey()) {
      throw new Error('JPDB API key is missing');
    }

    try {
      const payload = await this.requestJpdbParse(text, timeout);
      const segments = this.normalizeFuriganaSegments(
        this.convertJpdbPayloadToFuriganaSegments(payload, text),
        text,
        'jpdb-api'
      );
      return {
        lineIndex,
        text,
        segments,
        jpdbApiAvailable: true,
      };
    } catch (error) {
      throw error;
    }
  }

  async requestJitenParse(text, timeout = null) {
    const apiKey = this.getJitenApiKey();
    if (!apiKey) {
      throw new Error('JitenAPI key is missing');
    }

    const requestTimeout = Number.isFinite(timeout) ? timeout : this.config.jitenRequestTimeout;
    const safeTimeout = Math.max(400, Math.min(20000, Number(requestTimeout) || 2200));
    const endpoint = this.getJitenApiEndpoint();

    // All Jiten traffic must pass through the shared main-process broker.
    const ipc = (typeof window !== 'undefined') ? window.ipcRenderer : null;
    if (ipc && typeof ipc.invoke === 'function') {
      try {
        const payload = await ipc.invoke('gsm-jiten-parse', {
          text,
          apiKey,
          endpoint,
          timeout: safeTimeout,
        });
        this.jitenApiReachable = true;
        return payload;
      } catch (error) {
        this.jitenApiReachable = false;
        throw error;
      }
    }

    this.jitenApiReachable = false;
    throw new Error('Jiten request broker is unavailable');
  }

  async requestJitenFuriganaFrame(lines, isCurrent = () => true) {
    const ipc = typeof window !== 'undefined' ? window.ipcRenderer : null;
    const apiKey = this.getJitenApiKey();
    const endpoint = this.getJitenApiEndpoint();
    const stillCurrent = () => isCurrent() && this.isUsingJitenApi() && this.getJitenApiKey() === apiKey && this.getJitenApiEndpoint() === endpoint;
    try {
      if (!ipc?.invoke) throw new Error('Jiten request broker is unavailable');
      const texts = lines.map((line) => line.text);
      const signature = JSON.stringify([apiKey, endpoint, texts]);
      let frame = this._jitenFuriganaFrame;
      if (!frame || frame.signature !== signature || frame.expiresAt <= Date.now()) {
        frame = { signature, expiresAt: Date.now() + 1_800_000 };
        frame.promise = ipc.invoke('gsm-jiten-parse-frame', { texts, apiKey, endpoint }).catch((err) => {
          if (this._jitenFuriganaFrame === frame) this._jitenFuriganaFrame = null;
          throw err;
        });
        this._jitenFuriganaFrame = frame;
      }
      // Geometry-only rerenders share both pending and completed readings.
      const payload = await frame.promise;
      if (!stillCurrent()) return [];
      this.jitenApiReachable = true;
      return lines.map((line, i) => ({
        segments: this.normalizeFuriganaSegments(this.convertJitenPayloadToFuriganaSegments({
          tokens: [payload.tokens[i]], vocabulary: payload.vocabulary,
        }, line.text), line.text, 'jiten-api'),
      }));
    } catch (err) {
      if (!stillCurrent()) return [];
      this.jitenApiReachable = false;
      // Respect the existing fallback configuration, without issuing another
      // Jiten request for every line after a batch fails or is rate-limited.
      return Promise.all(lines.map(async (line, i) => {
        for (const backend of this.getBackendAttemptOrder().filter((name) => name !== 'jiten-api')) {
          if (!stillCurrent()) return { segments: [] };
          try { return await this.requestFuriganaWithBackend(backend, line.text, i, 1200); }
          catch (_) { /* try the next configured local fallback */ }
        }
        return this.buildFallbackFuriganaResponse(line.text, i);
      }));
    }
  }

  async requestJpdbParse(text, timeout = null) {
    if (typeof fetch !== 'function') {
      throw new Error('Fetch API unavailable in renderer context');
    }

    const apiKey = this.getJpdbApiKey();
    if (!apiKey) {
      throw new Error('JPDB API key is missing');
    }

    const requestTimeout = Number.isFinite(timeout) ? timeout : this.config.jpdbRequestTimeout;
    const safeTimeout = Math.max(400, Math.min(20000, Number(requestTimeout) || 2200));
    const endpoint = this.getJpdbApiEndpoint();

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let timeoutId = null;
    if (controller) {
      timeoutId = setTimeout(() => controller.abort(), safeTimeout);
    }

    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Accept': 'application/json',
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`,
          ...this.getApiClientHeaders(),
        },
        body: JSON.stringify({
          text,
          token_fields: ['vocabulary_index', 'position', 'length', 'furigana'],
          vocabulary_fields: ['vid', 'sid', 'rid', 'spelling', 'reading', 'frequency_rank', 'meanings', 'card_state'],
          position_length_encoding: 'utf16',
        }),
        signal: controller ? controller.signal : undefined,
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const payload = await response.json();
      this.jpdbApiReachable = true;
      return payload;
    } catch (error) {
      this.jpdbApiReachable = false;
      throw error;
    } finally {
      if (timeoutId) {
        clearTimeout(timeoutId);
      }
    }
  }

  isKanjiCodePoint(codePoint) {
    return (
      (codePoint >= 0x4E00 && codePoint <= 0x9FFF) ||
      (codePoint >= 0x3400 && codePoint <= 0x4DBF) ||
      (codePoint >= 0x20000 && codePoint <= 0x2A6DF)
    );
  }

  isKanaCharacter(char) {
    return /[\u3040-\u30ff\u31f0-\u31ff\uff66-\uff9f]/u.test(char);
  }

  normalizeJitenReading(rawReading) {
    const source = typeof rawReading === 'string' ? rawReading.trim() : '';
    if (!source) return '';

    let result = '';
    let inBracket = false;
    let bracketBuffer = '';

    for (const char of source) {
      if (char === '[') {
        inBracket = true;
        bracketBuffer = '';
        continue;
      }
      if (char === ']') {
        if (bracketBuffer) {
          result += bracketBuffer;
        }
        inBracket = false;
        bracketBuffer = '';
        continue;
      }

      if (inBracket) {
        bracketBuffer += char;
        continue;
      }

      const codePoint = char.codePointAt(0);
      if (this.isKanaCharacter(char) || char === 'ー') {
        result += char;
      } else if (!this.isKanjiCodePoint(codePoint) && !/\s/u.test(char)) {
        result += char;
      }
    }

    if (inBracket && bracketBuffer) {
      result += bracketBuffer;
    }

    return result || source.replace(/[\[\]]/g, '');
  }

  buildJitenVocabularyLookup(vocabulary) {
    const byTokenKey = new Map();
    const byWordId = new Map();

    (Array.isArray(vocabulary) ? vocabulary : []).forEach((entry) => {
      if (!entry || typeof entry !== 'object') return;
      const wordId = Number(entry.wordId);
      if (!Number.isFinite(wordId)) return;
      const readingIndex = Number.isFinite(Number(entry.readingIndex)) ? Number(entry.readingIndex) : 0;
      byTokenKey.set(`${wordId}:${readingIndex}`, entry);
      if (!byWordId.has(wordId)) {
        byWordId.set(wordId, []);
      }
      byWordId.get(wordId).push(entry);
    });

    return { byTokenKey, byWordId };
  }

  getJitenVocabularyEntry(token, vocabularyLookup) {
    if (!token || !vocabularyLookup) return null;
    const wordId = Number(token.wordId);
    if (!Number.isFinite(wordId)) return null;
    const readingIndex = Number.isFinite(Number(token.readingIndex)) ? Number(token.readingIndex) : 0;
    const tokenKey = `${wordId}:${readingIndex}`;
    if (vocabularyLookup.byTokenKey.has(tokenKey)) {
      return vocabularyLookup.byTokenKey.get(tokenKey);
    }
    const byWordIdEntries = vocabularyLookup.byWordId.get(wordId);
    if (Array.isArray(byWordIdEntries) && byWordIdEntries.length > 0) {
      return byWordIdEntries[0];
    }
    return null;
  }

  getJitenTokenText(token, text, vocabularyEntry) {
    let start = Number.isFinite(Number(token.start)) ? Number(token.start) : 0;
    let end = Number.isFinite(Number(token.end)) ? Number(token.end) : start;
    start = Math.max(0, Math.min(text.length, Math.floor(start)));
    end = Math.max(start, Math.min(text.length, Math.floor(end)));

    if (end <= start) {
      const tokenLength = Number.isFinite(Number(token.length)) ? Number(token.length) : 0;
      if (tokenLength > 0) {
        end = Math.max(start, Math.min(text.length, start + tokenLength));
      }
    }

    let tokenText = text.slice(start, end);
    if (!tokenText && vocabularyEntry && typeof vocabularyEntry.spelling === 'string') {
      const spelling = vocabularyEntry.spelling;
      const nextIndex = text.indexOf(spelling, Math.max(0, start));
      if (nextIndex >= 0) {
        start = nextIndex;
        end = Math.min(text.length, nextIndex + spelling.length);
        tokenText = text.slice(start, end);
      }
    }

    if (!tokenText) return null;
    if (end <= start) {
      end = Math.min(text.length, start + tokenText.length);
    }
    if (end <= start) return null;

    return { start, end, text: tokenText };
  }

  normalizeJitenKnownStates(rawStates) {
    const stateMap = ['new', 'young', 'mature', 'blacklisted', 'due', 'mastered', 'redundant', 'suspended'];
    if (!Array.isArray(rawStates) || rawStates.length === 0) {
      return null;
    }
    const states = [];
    for (const raw of rawStates) {
      let mapped = null;
      if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw < stateMap.length) {
        mapped = stateMap[raw];
      } else if (typeof raw === 'string') {
        const clean = raw.trim().toLowerCase();
        if (stateMap.includes(clean)) {
          mapped = clean;
        }
      }
      if (mapped && !states.includes(mapped)) {
        states.push(mapped);
      }
    }
    return states.length > 0 ? states : null;
  }

  normalizeJpdbCardStates(rawStates) {
    // JPDB returns null or [] when a word is not in any deck (treat as new).
    if (rawStates === null || (Array.isArray(rawStates) && rawStates.length === 0)) {
      return ['new'];
    }
    if (!Array.isArray(rawStates)) {
      return null;
    }
    const map = {
      'new': 'new',
      'not-in-deck': 'new',
      'locked': 'new',
      'learning': 'young',
      'due': 'due',
      'overdue': 'due',
      'failed': 'due',
      'known': 'mature',
      'never-forget': 'mastered',
      'blacklisted': 'blacklisted',
      'redundant': 'redundant',
      'suspended': 'suspended',
    };
    const states = [];
    for (const raw of rawStates) {
      const clean = String(raw || '').trim().toLowerCase();
      const mapped = map[clean];
      if (mapped && !states.includes(mapped)) {
        states.push(mapped);
      }
    }
    return states.length > 0 ? states : null;
  }

  extractJitenEntries(payload, text) {
    const tokenGroups = Array.isArray(payload && payload.tokens) ? payload.tokens : [];
    const tokenRows = Array.isArray(tokenGroups[0]) ? tokenGroups[0] : [];
    const vocabularyLookup = this.buildJitenVocabularyLookup(payload && payload.vocabulary);

    const entries = [];
    (Array.isArray(tokenRows) ? tokenRows : []).forEach((token) => {
      if (!token || typeof token !== 'object') return;

      const vocabularyEntry = this.getJitenVocabularyEntry(token, vocabularyLookup);
      const tokenTextInfo = this.getJitenTokenText(token, text, vocabularyEntry);
      if (!tokenTextInfo) return;

      const wordId = Number(token.wordId);
      const readingIndex = Number.isInteger(Number(token.readingIndex)) ? Number(token.readingIndex) : 0;
      const knownStates = this.normalizeJitenKnownStates(vocabularyEntry && vocabularyEntry.knownState);

      entries.push({
        word: tokenTextInfo.text,
        start: tokenTextInfo.start,
        end: tokenTextInfo.end,
        reading: this.normalizeJitenReading(vocabularyEntry && vocabularyEntry.reading),
        readingMarkup: vocabularyEntry && typeof vocabularyEntry.reading === 'string'
          ? vocabularyEntry.reading
          : null,
        headword: vocabularyEntry && typeof vocabularyEntry.spelling === 'string'
          ? vocabularyEntry.spelling
          : null,
        wordId: Number.isSafeInteger(wordId) && wordId > 0 ? wordId : null,
        readingIndex: readingIndex >= 0 ? readingIndex : 0,
        knownStates,
      });
    });

    entries.sort((a, b) => (a.start === b.start ? a.end - b.end : a.start - b.start));
    return entries;
  }

  convertJitenPayloadToTokens(payload, text) {
    const entries = this.extractJitenEntries(payload, text);
    const tokens = [];

    entries.forEach((entry) => {
      if (!entry.word || !entry.word.trim()) return;
      const token = {
        word: entry.word,
        start: entry.start,
        end: entry.end,
      };
      if (entry.reading) {
        token.reading = entry.reading;
      }
      if (entry.headword) {
        token.headword = entry.headword;
      }
      tokens.push(token);
    });

    return tokens.length > 0 ? tokens : this.buildCharacterTokens(text);
  }

  convertJitenPayloadToFuriganaSegments(payload, text) {
    const entries = this.extractJitenEntries(payload, text);
    const segments = [];

    entries.forEach((entry) => {
      if (!entry.word) return;
      const reading = entry.reading || '';
      const hasReading = !!reading && reading !== entry.word && this.textContainsKanji(entry.word);
      const segment = {
        text: entry.word,
        start: entry.start,
        end: entry.end,
        hasReading,
        reading: hasReading ? reading : null,
        jitenReadingMarkup: entry.readingMarkup || null,
      };
      if (Array.isArray(entry.knownStates) && entry.knownStates.length > 0) {
        segment.knownStates = entry.knownStates;
      }
      if (entry.wordId !== null && entry.wordId !== undefined) {
        segment.wordId = entry.wordId;
        segment.readingIndex = entry.readingIndex || 0;
      }
      segments.push(segment);
    });

    if (segments.length === 0) {
      return [{
        text,
        start: 0,
        end: text.length,
        hasReading: false,
        reading: null,
      }];
    }

    return segments;
  }

  getJpdbTokenRows(payload) {
    const tokens = Array.isArray(payload && payload.tokens) ? payload.tokens : [];
    if (tokens.length === 0) return [];

    // JPDB can return nested rows for multi-text requests. We only submit a single text.
    if (Array.isArray(tokens[0]) && Array.isArray(tokens[0][0])) {
      return Array.isArray(tokens[0]) ? tokens[0] : [];
    }
    return tokens;
  }

  getJpdbVocabularyRows(payload) {
    const vocabulary = Array.isArray(payload && payload.vocabulary) ? payload.vocabulary : [];
    if (vocabulary.length === 0) return [];
    if (Array.isArray(vocabulary[0]) && Array.isArray(vocabulary[0][0])) {
      return Array.isArray(vocabulary[0]) ? vocabulary[0] : [];
    }
    return vocabulary;
  }

  normalizeJpdbReading(value) {
    return typeof value === 'string' ? value.trim() : '';
  }

  readingFromJpdbFurigana(furigana) {
    if (!Array.isArray(furigana)) return '';

    let reading = '';
    furigana.forEach((part) => {
      if (typeof part === 'string') {
        reading += part;
        return;
      }
      if (Array.isArray(part) && typeof part[1] === 'string') {
        reading += part[1];
      }
    });
    return this.normalizeJpdbReading(reading);
  }

  extractJpdbEntries(payload, text) {
    const tokenRows = this.getJpdbTokenRows(payload);
    const vocabularyRows = this.getJpdbVocabularyRows(payload);
    const entries = [];

    tokenRows.forEach((row) => {
      if (!Array.isArray(row)) return;

      const vocabularyIndex = Number(row[0]);
      const position = Number.isFinite(Number(row[1])) ? Math.floor(Number(row[1])) : 0;
      const length = Number.isFinite(Number(row[2])) ? Math.floor(Number(row[2])) : 0;
      const furigana = row[3];

      const vocabularyEntry = (
        Number.isFinite(vocabularyIndex) &&
        vocabularyIndex >= 0 &&
        vocabularyIndex < vocabularyRows.length &&
        Array.isArray(vocabularyRows[vocabularyIndex])
      ) ? vocabularyRows[vocabularyIndex] : null;

      const spelling = vocabularyEntry && typeof vocabularyEntry[3] === 'string' ? vocabularyEntry[3] : null;
      const readingFromVocabulary = this.normalizeJpdbReading(vocabularyEntry && vocabularyEntry[4]);
      const tokenTextInfo = this.getJitenTokenText({ start: position, length }, text, { spelling });
      if (!tokenTextInfo) return;

      const readingFromFurigana = this.readingFromJpdbFurigana(furigana);
      const reading = readingFromFurigana || readingFromVocabulary;
      const hasCardStateField = vocabularyEntry && vocabularyEntry.length > 7 && vocabularyEntry[7] !== undefined;
      const knownStates = hasCardStateField ? this.normalizeJpdbCardStates(vocabularyEntry[7]) : null;

      entries.push({
        word: tokenTextInfo.text,
        start: tokenTextInfo.start,
        end: tokenTextInfo.end,
        reading,
        furigana,
        headword: spelling,
        knownStates,
      });
    });

    entries.sort((a, b) => (a.start === b.start ? a.end - b.end : a.start - b.start));
    return entries;
  }

  convertJpdbPayloadToTokens(payload, text) {
    const entries = this.extractJpdbEntries(payload, text);
    const tokens = [];

    entries.forEach((entry) => {
      if (!entry.word || !entry.word.trim()) return;
      const token = {
        word: entry.word,
        start: entry.start,
        end: entry.end,
      };
      if (entry.reading) {
        token.reading = entry.reading;
      }
      if (entry.headword) {
        token.headword = entry.headword;
      }
      tokens.push(token);
    });

    return tokens.length > 0 ? tokens : this.buildCharacterTokens(text);
  }

  convertJpdbPayloadToFuriganaSegments(payload, text) {
    const entries = this.extractJpdbEntries(payload, text);
    const segments = [];

    entries.forEach((entry) => {
      if (!entry.word) return;
      const reading = entry.reading || '';
      const hasReading = !!reading && reading !== entry.word && this.textContainsKanji(entry.word);
      const segment = {
        text: entry.word,
        start: entry.start,
        end: entry.end,
        hasReading,
        reading: hasReading ? reading : null,
        jpdbFurigana: Array.isArray(entry.furigana) ? entry.furigana : null,
      };
      if (Array.isArray(entry.knownStates) && entry.knownStates.length > 0) {
        segment.knownStates = entry.knownStates;
      }
      segments.push(segment);
    });

    if (segments.length === 0) {
      return [{
        text,
        start: 0,
        end: text.length,
        hasReading: false,
        reading: null,
      }];
    }

    return segments;
  }

  async requestYomitanTokenize(text, timeout = null) {
    if (typeof fetch !== 'function') {
      throw new Error('Fetch API unavailable in renderer context');
    }

    const requestTimeout = Number.isFinite(timeout) ? timeout : this.config.yomitanRequestTimeout;
    const safeTimeout = Math.max(200, Math.min(15000, Number(requestTimeout) || 1800));
    const endpoint = `${this.getYomitanApiBaseUrl()}/tokenize`;
    const scanLength = Math.max(1, Math.min(100, Number(this.config.yomitanScanLength) || 10));

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let timeoutId = null;
    if (controller) {
      timeoutId = setTimeout(() => controller.abort(), safeTimeout);
    }

    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          text,
          scanLength,
        }),
        signal: controller ? controller.signal : undefined,
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const payload = await response.json();
      this.yomitanApiReachable = true;
      return this.extractYomitanContent(payload);
    } catch (error) {
      this.yomitanApiReachable = false;
      throw error;
    } finally {
      if (timeoutId) {
        clearTimeout(timeoutId);
      }
    }
  }

  extractYomitanContent(payload) {
    if (!Array.isArray(payload) || payload.length === 0) {
      return [];
    }

    const indexed = payload.filter(entry => entry && Number(entry.index) === 0 && Array.isArray(entry.content));
    const candidates = indexed.length > 0
      ? indexed
      : payload.filter(entry => entry && Array.isArray(entry.content));

    if (candidates.length === 0) {
      return [];
    }

    // Prefer the parser result with the most groups; it usually gives the best segmentation.
    let selected = candidates[0];
    for (const entry of candidates) {
      if ((entry.content || []).length > (selected.content || []).length) {
        selected = entry;
      }
    }

    return Array.isArray(selected.content) ? selected.content : [];
  }

  getYomitanGroupText(group) {
    if (!Array.isArray(group)) return '';
    return group.map(segment => String(segment && segment.text ? segment.text : '')).join('');
  }

  getYomitanGroupReading(group) {
    if (!Array.isArray(group)) return '';
    return group
      .map(segment => (segment && typeof segment.reading === 'string' ? segment.reading : ''))
      .join('')
      .trim();
  }

  extractHeadwordFromYomitanGroup(group) {
    if (!Array.isArray(group) || group.length === 0) return null;
    const headwords = group[0] && Array.isArray(group[0].headwords) ? group[0].headwords : [];
    for (const entry of headwords) {
      if (Array.isArray(entry)) {
        for (const item of entry) {
          if (item && typeof item.term === 'string' && item.term) {
            return item.term;
          }
        }
      } else if (entry && typeof entry.term === 'string' && entry.term) {
        return entry.term;
      }
    }
    return null;
  }

  buildYomitanAnnotations(group, groupStart) {
    const utils = this.getFuriganaUtils();
    if (!utils || typeof utils.buildAnnotationsFromSurfaceAndReading !== 'function') {
      return [];
    }

    const annotations = [];
    let cursor = groupStart;

    for (const segment of group || []) {
      const segmentText = typeof (segment && segment.text) === 'string' ? segment.text : '';
      if (!segmentText) {
        continue;
      }

      const start = cursor;
      const end = start + segmentText.length;
      cursor = end;

      const reading = typeof (segment && segment.reading) === 'string' ? segment.reading : '';
      if (!reading || !this.textContainsKanji(segmentText)) {
        continue;
      }

      const built = utils.buildAnnotationsFromSurfaceAndReading(segmentText, reading, start);
      annotations.push(...built);
    }

    return annotations;
  }

  findSegmentStart(text, segmentText, searchStart) {
    if (!segmentText) return searchStart;
    const idx = text.indexOf(segmentText, Math.max(0, searchStart));
    return idx >= 0 ? idx : Math.max(0, searchStart);
  }

  textContainsKanji(text) {
    if (!text) return false;
    for (let i = 0; i < text.length; i++) {
      const codePoint = text.codePointAt(i);
      if (codePoint > 0xFFFF) i++;
      if (
        (codePoint >= 0x4E00 && codePoint <= 0x9FFF) ||
        (codePoint >= 0x3400 && codePoint <= 0x4DBF) ||
        (codePoint >= 0x20000 && codePoint <= 0x2A6DF)
      ) {
        return true;
      }
    }
    return false;
  }

  convertYomitanContentToTokens(content, text) {
    const tokens = [];
    let searchStart = 0;

    for (const group of content || []) {
      const word = this.getYomitanGroupText(group);
      if (!word) continue;

      const start = this.findSegmentStart(text, word, searchStart);
      const end = Math.min(text.length, start + word.length);
      searchStart = end;

      if (!word.trim()) continue;

      const token = {
        word,
        start,
        end,
      };

      const reading = this.getYomitanGroupReading(group);
      if (reading) {
        token.reading = reading;
      }

      const headword = this.extractHeadwordFromYomitanGroup(group);
      if (headword) {
        token.headword = headword;
      }

      tokens.push(token);
    }

    // Fallback to character tokens to keep navigation working if parsing returns no usable tokens.
    return tokens.length > 0 ? tokens : this.buildCharacterTokens(text);
  }

  convertYomitanContentToFuriganaSegments(content, text) {
    const segments = [];
    let searchStart = 0;

    for (const group of content || []) {
      const segmentText = this.getYomitanGroupText(group);
      if (!segmentText) continue;

      const start = this.findSegmentStart(text, segmentText, searchStart);
      const end = Math.min(text.length, start + segmentText.length);
      searchStart = end;

      const reading = this.getYomitanGroupReading(group);
      const annotations = this.buildYomitanAnnotations(group, start);
      const hasReading = annotations.length > 0 || (!!reading && reading !== segmentText && this.textContainsKanji(segmentText));

      segments.push({
        text: segmentText,
        start,
        end,
        hasReading,
        reading: hasReading ? reading : null,
        annotations,
      });
    }

    if (segments.length === 0) {
      return [{
        text,
        start: 0,
        end: text.length,
        hasReading: false,
        reading: null,
      }];
    }

    return segments;
  }

  onGamepadConnected(data) {
    const device = data.device;
    console.log(`[GamepadHandler] Gamepad connected: ${device}`);
    
    this.gamepads.set(device, {
      name: device,
      buttons: data.state?.buttons || {},
      axes: data.state?.axes || {},
    });
    this.syncButtonStatesFromSnapshot(device, data.state?.buttons);
    
    // Dispatch custom event
    window.dispatchEvent(new CustomEvent('gsm-gamepad-connected', {
      detail: { device }
    }));
  }
  
  onGamepadDisconnected(data) {
    const device = data.device;
    console.log(`[GamepadHandler] Gamepad disconnected: ${device}`);
    
    for (const button of Object.keys(this.buttonStates.get(device) || {})) {
      const timerKey = `${device}-${button}`;
      if (this.repeatTimers.has(timerKey)) {
        clearTimeout(this.repeatTimers.get(timerKey));
        this.repeatTimers.delete(timerKey);
      }
    }
    this.gamepads.delete(device);
    this.buttonStates.delete(device);
    this.thumbstickLatch.delete(device);
    if (this.activationSource?.type === 'gamepad' && this.activationSource.device === device) {
      this.deactivateNavigation();
    }
    
    // Dispatch custom event
    window.dispatchEvent(new CustomEvent('gsm-gamepad-disconnected', {
      detail: { device }
    }));
  }
  
  onGamepadState(data) {
    const device = data.device;
    if (!this.gamepads.has(device)) {
      this.gamepads.set(device, { name: device, buttons: {}, axes: {} });
      this.buttonStates.set(device, {});
    }
    
    const gamepad = this.gamepads.get(device);
    gamepad.buttons = data.buttons || {};
    gamepad.axes = data.axes || {};
    this.syncButtonStatesFromSnapshot(device, gamepad.buttons);
  }
  
  onButtonEvent(data) {
    const { device, button, pressed, name } = data;
    if (this.destroyed || !Number.isSafeInteger(button) || button < 0 || typeof pressed !== 'boolean') return;
    
    // Update button state
    if (!this.buttonStates.has(device)) {
      this.buttonStates.set(device, {});
    }
    const wasPressed = this.buttonStates.get(device)[button] === true;
    this.buttonStates.get(device)[button] = pressed;
    
    // Update gamepad state
    if (this.gamepads.has(device)) {
      this.gamepads.get(device).buttons[button] = pressed;
    }

    if (this.isInputSuppressed() || wasPressed === pressed) {
      return;
    }
    
    console.log(`[GamepadHandler] Button ${name || button}: ${pressed ? 'pressed' : 'released'}`);
    
    // Fire callback for any button press
    if (this.config.onButtonPress) {
      this.config.onButtonPress({
        button,
        name,
        device,
        pressed,
      });
    }
    
    if (pressed) {
      this.onButtonDown(button, device);
    } else {
      this.onButtonUp(button, device);
    }
  }
  
  onAxisEvent(data) {
    const { device, axis, value } = data;
    if (this.destroyed || !Number.isFinite(value)) return;
    
    // Update gamepad state
    if (this.gamepads.has(device)) {
      this.gamepads.get(device).axes[axis] = value;
    }

    if (this.isInputSuppressed()) {
      return;
    }
    
    // Handle thumbstick navigation
    this.processThumbstick(device, axis, value);
    
    // Dispatch event
    window.dispatchEvent(new CustomEvent('gsm-gamepad-axis', {
      detail: { device, axis, value }
    }));
  }

  // ==================== Keyboard Event Handling ====================

  onKeyboardEvent(data) {
    const { key: keyName, pressed, modifiers } = data;
    if (this.destroyed || typeof keyName !== 'string' || !keyName || typeof pressed !== 'boolean') return;

    if (!this.config.keyboardEnabled) return;

    const wasPressed = this.pressedKeys.has(keyName);
    // Track key state
    if (pressed) {
      this.pressedKeys.add(keyName);
    } else {
      this.pressedKeys.delete(keyName);
    }
    this.keyboardModifiers = {
      ctrl: !!(modifiers && modifiers.ctrl),
      alt: !!(modifiers && modifiers.alt),
      shift: !!(modifiers && modifiers.shift),
      meta: !!(modifiers && modifiers.meta),
    };

    if (this.isInputSuppressed()) {
      // Dispatch raw event for settings capture even when suppressed
      window.dispatchEvent(new CustomEvent('gsm-keyboard-event', {
        detail: { key: keyName, pressed, modifiers: this.keyboardModifiers }
      }));
      return;
    }

    // Dispatch raw event
    window.dispatchEvent(new CustomEvent('gsm-keyboard-event', {
      detail: { key: keyName, pressed, modifiers: this.keyboardModifiers }
    }));

    if (wasPressed === pressed) return;
    if (pressed) {
      this.onKeyboardKeyDown(keyName);
    } else {
      this.onKeyboardKeyUp(keyName);
    }
  }

  onKeyboardKeyDown(keyName) {
    const matches = binding => keyboardEventMatchesBinding(binding, keyName,
      this.pressedKeys, this.keyboardModifiers);
    if (this.handleQuickActionsInput('keyboard', matches)) return;
    if (this.config.getQuickActions?.()?.isOpen) {
      if (this.navigateDirection(this.getKeyboardDirection(keyName))) {
        this.startInputRepeat(`keyboard-${keyName}`, () =>
          this.pressedKeys.has(keyName) && this.config.getQuickActions?.()?.isOpen
            ? this.getKeyboardDirection(keyName) : null);
      }
      return;
    }
    if (this.config.activationMode === 'toggle' && matches(this.keyboardBindings.toggleKey)) {
      this.toggleNavigationMode({ type: 'keyboard' });
      return;
    }
    if (this.dispatchInputAction('keyboard', matches)) return;
    if (!this.shouldProcessKeyboardNavigation()) return;
    if (matches(this.keyboardBindings.prevJitenWordKey)) return this.navigateJitenWord(-1);
    if (matches(this.keyboardBindings.nextJitenWordKey)) return this.navigateJitenWord(1);
    if (this.navigateDirection(this.getKeyboardDirection(keyName))) {
      this.startInputRepeat(`keyboard-${keyName}`, () =>
        this.pressedKeys.has(keyName) && this.shouldProcessKeyboardNavigation()
          ? this.getKeyboardDirection(keyName) : null);
    }
  }

  dispatchInputAction(source, matches) {
    const bindings = source === 'keyboard' ? this.keyboardBindings : this.buttonBindings;
    for (const [button, key, method, scope, argument] of INPUT_ACTIONS) {
      const bindingKey = source === 'keyboard' ? key : button;
      if (!bindingKey || (scope === 'popup' && !this.dictionaryPopupVisible) ||
          (scope === 'navigation' && !this.isNavigationActive())) continue;
      if (!matches(bindings[bindingKey])) continue;
      this[method](argument);
      return true;
    }
    return false;
  }

  onKeyboardKeyUp(keyName) {
    // Clear repeat timer for this key
    const timerKey = `keyboard-${keyName}`;
    if (this.repeatTimers.has(timerKey)) {
      clearTimeout(this.repeatTimers.get(timerKey));
      this.repeatTimers.delete(timerKey);
    }

    // Handle modifier release in modifier mode
    if (this.config.activationMode === 'modifier' && this.isActive && this.activationSource?.type === 'keyboard') {
      const kb = this.keyboardBindings;
      if (!kb.modifierKey.disabled && !isKeyboardBindingHeld(kb.modifierKey, this.pressedKeys, this.keyboardModifiers)) {
        this.deactivateNavigation();
      }
    }
  }

  /**
   * Check if keyboard navigation should be processed (parallel to shouldProcessNavigation for gamepad).
   */
  shouldProcessKeyboardNavigation() {
    if (this.destroyed || this.isInputSuppressed() || this.config.keyboardEnabled === false) return false;

    if (this.config.activationMode === 'modifier') {
      const modifierHeld = !this.keyboardBindings.modifierKey.disabled
        && isKeyboardBindingHeld(this.keyboardBindings.modifierKey, this.pressedKeys, this.keyboardModifiers);

      if (modifierHeld && !this.isActive) {
        this.activateNavigation({ type: 'keyboard' });
      }

      // Allow navigation if modifier is held OR if already active (e.g., via gamepad activation)
      return modifierHeld || this.isActive;
    } else {
      // Toggle mode — navigation is active when toggle is on
      return this.toggleModeActive;
    }
  }

  getKeyboardDirection(keyName) {
    return ['Up', 'Down', 'Left', 'Right'].find(direction =>
      keyboardEventMatchesBinding(this.keyboardBindings[`navigate${direction}`],
        keyName, this.pressedKeys, this.keyboardModifiers));
  }


  // One repeat scheduler for both devices. Each tick resolves current bindings,
  // so a released chord or changed setting cannot keep an old action alive.
  startInputRepeat(timerKey, getDirection) {
    if (this.repeatTimers.has(timerKey)) return;
    const startedAt = Date.now();
    const schedule = delay => {
      const timer = setTimeout(() => {
        if (this.repeatTimers.get(timerKey) !== timer) return;
        run();
      }, delay);
      this.repeatTimers.set(timerKey, timer);
    };
    const run = () => {
      const direction = !this.destroyed && !this.isInputSuppressed() && getDirection();
      if (!direction) {
        this.repeatTimers.delete(timerKey);
        return;
      }
      const timer = this.repeatTimers.get(timerKey);
      this.navigateDirection(direction, true);
      // An action may synchronously deactivate navigation and cancel this timer.
      if (this.repeatTimers.get(timerKey) !== timer) return;
      schedule(this.getNavigationRepeatRate(Date.now() - startedAt));
    };
    schedule(this.config.repeatDelay);
  }

  navigateDirection(direction, isRepeat = false) {
    const methods = { Up: 'navigateBlockUp', Down: 'navigateBlockDown',
      Left: 'navigateCursorLeft', Right: 'navigateCursorRight' };
    const method = methods[direction];
    if (!method) return false;
    const panel = this.config.getQuickActions?.();
    if (panel?.isOpen) { panel.navigate(direction); return true; }
    this.hideVirtualMouseCursorForDpadNavigation();
    if (direction === 'Up' || direction === 'Down') this[method]();
    else this[method](isRepeat);
    if (this.config.autoConfirmSelection === false) this.closeDictionaryPopups();
    return true;
  }
  
  // ==================== Button Handling ====================
  
  onButtonDown(buttonIndex, device) {
    const matches = binding => this.matchesButtonBindingDown(binding, device, buttonIndex);
    if (!this.isNavigationActive() && matches(this.buttonBindings.quickActionsButton)) this.shouldProcessNavigation(device);
    if (this.handleQuickActionsInput('gamepad', matches)) return;
    if (this.config.getQuickActions?.()?.isOpen) {
      if (this.shouldProcessNavigation(device)) this.handleDPadNavigation(buttonIndex, device);
      return;
    }
    if (this.config.activationMode === 'toggle' && matches(this.buttonBindings.toggleButton)) {
      if (this.config.controllerEnabled) this.toggleNavigationMode({ type: 'gamepad', device });
      return;
    }
    if (this.dispatchInputAction('gamepad', matches)) return;
    if (!this.shouldProcessNavigation(device)) return;
    if (matches(this.buttonBindings.prevJitenWordButton)) return this.navigateJitenWord(-1);
    if (matches(this.buttonBindings.nextJitenWordButton)) return this.navigateJitenWord(1);
    this.handleDPadNavigation(buttonIndex, device);
  }

  handleQuickActionsInput(source, matches) {
    const panel = this.config.getQuickActions?.();
    if (!panel || !this.isNavigationActive()) return false;
    const bindings = source === 'keyboard' ? this.keyboardBindings : this.buttonBindings;
    const opening = matches(bindings[source === 'keyboard' ? 'quickActionsKey' : 'quickActionsButton']);
    if (opening) {
      if (!this.shouldAcceptToggleAction('quick-actions')) return true;
      this.stopNavigationRepeats();
      if (panel.isOpen) panel.close();
      else {
        this.closeDictionaryPopups(); this.hideVisuals();
        const confirm = bindings[source === 'keyboard' ? 'confirmKey' : 'confirmButton']?.label || 'Confirm';
        const cancel = bindings[source === 'keyboard' ? 'cancelKey' : 'cancelButton']?.label || 'Back';
        panel.configure({ hints: `D-pad / stick: move · ${confirm}: select · ${cancel}: back` });
        void panel.open();
      }
      return true;
    }
    if (!panel.isOpen) return false;
    if (matches(bindings[source === 'keyboard' ? 'cancelKey' : 'cancelButton'])) {
      this.stopNavigationRepeats(); panel.back(); return true;
    }
    if (matches(bindings[source === 'keyboard' ? 'confirmKey' : 'confirmButton'])) {
      if (this.shouldAcceptToggleAction('quick-action-confirm')) void panel.confirm();
      return true;
    }
    return false;
  }

  forwardEnterToTargetWindow() {
    const ipc = this.getIpcRenderer();
    if (!ipc) {
      return;
    }

    ipc.send('gamepad-forward-enter');
  }


  forwardKeyToTargetWindow(key) {
    const ipc = this.getIpcRenderer();
    if (!ipc) {
      return;
    }

    ipc.send('gamepad-forward-key', key);
  }

  forwardClickToTargetWindow() {
    const ipc = this.getIpcRenderer();
    if (!ipc) {
      return;
    }

    ipc.send('gamepad-forward-click');
  }

  requestManualOverlayScan() {
    const ipc = this.getIpcRenderer();
    if (!ipc) {
      return;
    }

    ipc.send('gamepad-manual-overlay-scan');
  }

  requestTranslation() {
    if (!this.config.controllerEnabled || this.isInputSuppressed()) {
      return;
    }
    const ipc = this.getIpcRenderer();
    if (!ipc || !this.shouldAcceptToggleAction('translation')) {
      return;
    }
    ipc.send('gamepad-translate');
  }

  // Ask main to pause/resume the text source. Main owns the authoritative state
  // (it only acts while navigation is active) and echoes it back via setNavigationPauseActive().
  toggleNavigationPause() {
    if (!this.isNavigationActive()) {
      return false;
    }
    const ipc = this.getIpcRenderer();
    if (!ipc) {
      return false;
    }
    if (!this.shouldAcceptToggleAction('navigation-pause')) {
      return false;
    }
    ipc.send('gamepad-toggle-pause');
    return true;
  }

  // Apply the authoritative pause state reported by main (or local reset on deactivate).
  setNavigationPauseActive(active) {
    const nextActive = active === true;
    if (this.navigationPauseActive === nextActive) {
      return;
    }
    this.navigationPauseActive = nextActive;
    this.updateModeIndicatorText();
  }

  onButtonUp(buttonIndex, device) {
    // Clear repeat timer for this button
    const timerKey = `${device}-${buttonIndex}`;
    if (this.repeatTimers.has(timerKey)) {
      clearTimeout(this.repeatTimers.get(timerKey));
      this.repeatTimers.delete(timerKey);
    }
    
    // Handle modifier release ONLY in modifier mode when controller activation is enabled.
    if (
      this.config.controllerEnabled &&
      this.config.activationMode === 'modifier' &&
      this.activationSource?.type === 'gamepad' && this.activationSource.device === device &&
      this.bindingContainsButton(this.buttonBindings.modifierButton, buttonIndex) &&
      !this.isButtonBindingHeld(this.buttonBindings.modifierButton, device)
    ) {
      if (this.isActive) {
        this.deactivateNavigation();
      }
    }
    // In toggle mode, button releases don't affect navigation state
  }
  

  getDPadDirection(buttonIndex, device) {
    return ['dpadUp', 'dpadDown', 'dpadLeft', 'dpadRight'].find(key =>
      this.matchesButtonBindingDown(this.buttonBindings[key], device, buttonIndex));
  }
  
  handleDPadNavigation(buttonIndex, device) {
    const direction = this.getDPadDirection(buttonIndex, device)?.slice(4);
    if (!this.navigateDirection(direction)) return;
    this.startInputRepeat(`${device}-${buttonIndex}`, () =>
      this.shouldProcessNavigation(device)
        ? this.getDPadDirection(buttonIndex, device)?.slice(4) : null);
  }


  hideVirtualMouseCursorForDpadNavigation() {
    this.virtualMouse.movedByAnalog = false;
    this.virtualMouse.lastMoveTime = 0;
    this.updateVirtualMouseCursor();
  }
  
  // ==================== Thumbstick Handling ====================
  
  processThumbstick(device, axis, value) {
    // Neutral events must release a latch even outside navigation.
    if (axis === 'right_x' && Math.abs(value) <= 0.2) this.thumbstickLatch.delete(device);
    if (!this.shouldProcessNavigation(device)) return;

    const panel = this.config.getQuickActions?.();
    if (panel?.isOpen && ['left_x', 'left_y', 'right_x', 'right_y'].includes(axis)) {
      const timerKey = `quick-actions-${device}-${axis}`;
      const threshold = Math.max(0.45, this.config.thumbstickNavigationThreshold * 0.75);
      const direction = Math.abs(value) >= threshold
        ? (axis.endsWith('_x') ? (value > 0 ? 'Right' : 'Left') : (value > 0 ? 'Up' : 'Down')) : null;
      if (!direction) {
        clearTimeout(this.repeatTimers.get(timerKey)); this.repeatTimers.delete(timerKey);
      } else if (!this.repeatTimers.has(timerKey)) {
        panel.navigate(direction);
        this.startInputRepeat(timerKey, () => {
          const current = this.gamepads.get(device)?.axes?.[axis] || 0;
          return panel.isOpen && this.shouldProcessNavigation(device) && Math.abs(current) >= threshold
            ? (axis.endsWith('_x') ? (current > 0 ? 'Right' : 'Left') : (current > 0 ? 'Up' : 'Down')) : null;
        });
      }
      return;
    }

    const gamepad = this.gamepads.get(device);
    const axes = gamepad && gamepad.axes ? gamepad.axes : {};
    const threshold = this.config.thumbstickNavigationThreshold;

    // LEFT stick: emulate mouse movement for word targeting.
    if (axis === 'left_x' || axis === 'left_y') {
      this.processLeftStickAsVirtualMouse(axes);
      return;
    }

    // RIGHT stick while popup is visible:
    // - up/down: scroll popup content (up at the top enters Jiten grading)
    // - left/right: choose action button for confirm
    if (axis === 'right_x') {
      this.processRightStickHorizontalForPopup(value, threshold, device);
      return;
    }

    if (axis === 'right_y') {
      this.processRightStickVerticalForPopup(value, threshold);
    }
  }

  processLeftStickAsVirtualMouse(axes) {
    const rawX = Number(axes.left_x) || 0;
    const rawY = Number(axes.left_y) || 0;
    const x = this.applyStickDeadzone(rawX);
    // Flip Y so pushing stick up moves the cursor up in screen space.
    const y = this.applyStickDeadzone(-rawY);

    if (x === 0 && y === 0) {
      this.virtualMouse.lastUpdateTime = 0;
      return;
    }

    if (!this.virtualMouse.initialized) {
      this.initializeVirtualMousePosition();
    }

    const now = (typeof performance !== 'undefined' && typeof performance.now === 'function')
      ? performance.now()
      : Date.now();
    const dtMs = this.virtualMouse.lastUpdateTime > 0
      ? Math.max(8, Math.min(40, now - this.virtualMouse.lastUpdateTime))
      : 16;
    this.virtualMouse.lastUpdateTime = now;

    // A soft tilt remains precise; full tilt traverses large text regions faster.
    const magnitude = Math.min(1, Math.hypot(x, y));
    const speedPxPerSecond = this.config.analogAcceleration ? 450 + 1350 * magnitude * magnitude : 900;
    const dx = x * speedPxPerSecond * (dtMs / 1000);
    const dy = y * speedPxPerSecond * (dtMs / 1000);

    this.pendingJitenEntryPosition = null;
    this.virtualMouse.movedByAnalog = true;
    this.setVirtualMousePosition(this.virtualMouse.x + dx, this.virtualMouse.y + dy, true);
    this.virtualMouse.lastMoveTime = Date.now();
  }

  applyStickDeadzone(value, deadzone = 0.2) {
    if (!Number.isFinite(value)) return 0;
    const magnitude = Math.min(1, Math.abs(value));
    if (magnitude <= deadzone) return 0;
    const normalized = (magnitude - deadzone) / (1 - deadzone);
    return Math.sign(value) * normalized;
  }

  processRightStickVerticalForPopup(value, threshold) {
    if (!this.dictionaryPopupVisible) return;

    const activeThreshold = Math.max(0.45, threshold * 0.75);
    if (Math.abs(value) < activeThreshold) return;

    const now = Date.now();
    if (now - this.lastPopupScrollTime < this.config.repeatRate) return;

    // Right-stick Y is positive when pushed down on most controllers.
    const direction = value > 0 ? -1 : 1;
    this.sendDictionaryControlMessage('scroll', {
      direction,
      step: 110,
    });
    this.lastPopupScrollTime = now;
  }

  processRightStickHorizontalForPopup(value, threshold, device = 'default') {
    if (!this.dictionaryPopupVisible) {
      this.setThumbstickLatch(device, false);
      return;
    }

    const activeThreshold = Math.max(0.45, threshold * 0.75);
    const releaseThreshold = activeThreshold * 0.55;
    if (Math.abs(value) <= releaseThreshold) {
      this.setThumbstickLatch(device, false);
      return;
    }

    if (Math.abs(value) < activeThreshold || this.getThumbstickLatch(device)) return;

    if (!this.popupActionSelectionActive) {
      this.resetDictionaryPopupActionSelection();
    }

    const direction = value > 0 ? 1 : -1;
    this.popupActionSelectionActive = true;
    this.sendDictionaryControlMessage('select-action', { direction });
    this.setThumbstickLatch(device, true);
  }

  getThumbstickLatch(axis) {
    return this.thumbstickLatch.get(axis) === true;
  }

  setThumbstickLatch(axis, value) {
    this.thumbstickLatch.set(axis, value === true);
  }

  publishNavigationActiveState(active) {
    const nextActive = active === true;
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      return;
    }

    try {
      window.gsmGamepadNavigationActive = nextActive;
    } catch (e) {
      // Ignore write failures in restricted contexts.
    }

    try {
      const root = document.documentElement;
      if (root && root.dataset) {
        root.dataset.gsmGamepadNavigationActive = nextActive ? 'true' : 'false';
      }
    } catch (e) {
      // Ignore document update failures.
    }

    this.getDictionaryNavigation().setNavigationActive(nextActive);
  }

  getDictionaryNavigation() {
    if (!this.dictionaryNavigation) {
      this.dictionaryNavigation = window.GsmDictionaryNavigation.createDictionaryNavigation(this.config?.dictionaryReader || 'yomitan');
    }
    return this.dictionaryNavigation;
  }

  sendDictionaryControlMessage(action, params = {}) {
    this.getDictionaryNavigation().control(action, params);
  }

  resetDictionaryPopupActionSelection() {
    if (!this.dictionaryPopupVisible) return;
    this.popupActionSelectionActive = true;
    this.sendDictionaryControlMessage('reset-action-selection');
  }

  confirmDictionaryPopupActionSelection() {
    if (!this.dictionaryPopupVisible) return false;
    if (!this.getDictionaryNavigation().canConfirm()) return false;
    if (!this.popupActionSelectionActive) {
      this.resetDictionaryPopupActionSelection();
    }
    this.sendDictionaryControlMessage('confirm-action');
    return true;
  }

  navigateDictionaryNextEntry() {
    if (!this.dictionaryPopupVisible) return;
    // Yomitan also uses this to return from the grading bar to the first entry.
    this.sendDictionaryControlMessage('next-entry');
  }

  navigateDictionaryPrevEntry() {
    if (!this.dictionaryPopupVisible) return;
    // Moving above the first entry selects the Jiten grading bar when available.
    this.sendDictionaryControlMessage('previous-entry');
  }
  
  // ==================== Navigation Logic ====================
  
  shouldProcessNavigation(device) {
    if (this.destroyed || this.isInputSuppressed()) {
      return false;
    }

    if (this.config.activationMode === 'modifier') {
      const modifierPressed = this.isButtonBindingHeld(this.buttonBindings.modifierButton, device);

      if (this.config.controllerEnabled) {
        if (modifierPressed && !this.isActive) {
          this.activateNavigation({ type: 'gamepad', device });
        }
        return modifierPressed;
      }

      // With controller activation disabled, allow navigation only while already active
      // (for example, when keyboard hotkey/manual activation enabled navigation mode).
      return this.isActive;
    } else {
      // Toggle mode - navigation is active when toggle is on, regardless of button state
      return this.toggleModeActive;
    }
  }
  
  isNavigationActive() {
    if (this.config.activationMode === 'modifier') {
      return this.isActive;
    }
    // Toggle mode - only check toggle flag
    return this.toggleModeActive;
  }

  getToggleTimestamp() {
    return Date.now();
  }

  shouldAcceptToggleAction(action, cooldownMs = TOGGLE_ACTION_COOLDOWN_MS) {
    if (!this.lastToggleActionTimes || typeof this.lastToggleActionTimes.get !== 'function') {
      this.lastToggleActionTimes = new Map();
    }

    const now = this.getToggleTimestamp();
    const lastTriggeredAt = this.lastToggleActionTimes.get(action);
    const elapsed = now - lastTriggeredAt;
    this.lastToggleActionTimes.set(action, now);
    if (Number.isFinite(lastTriggeredAt) && elapsed >= 0 && elapsed < cooldownMs) {
      console.log(`[GamepadHandler] Ignoring duplicate ${action} toggle after ${elapsed}ms`);
      return false;
    }

    return true;
  }
  
  toggleNavigationMode(source = null) {
    if (this.destroyed || this.isInputSuppressed()) return false;
    const action = 'navigation-mode';
    if (!this.shouldAcceptToggleAction(action)) {
      return false;
    }
    try {
      this.toggleModeActive = !this.toggleModeActive;

      if (this.toggleModeActive) {
        this.activateNavigation(source);
      } else {
        this.deactivateNavigation();
      }

      console.log(`[GamepadHandler] Toggle mode: ${this.toggleModeActive ? 'ON' : 'OFF'}`);
      return true;
    } finally {
      // Activation can scan and focus synchronously. Measure the debounce from
      // completion so a Steam-generated event queued during that work stays blocked.
      this.lastToggleActionTimes.set(action, this.getToggleTimestamp());
    }
  }
  
  activateNavigation(source = null) {
    if (this.destroyed || this.isInputSuppressed() || this.isActive) return;

    this.clearDeactivationHideTimer();
    this.isActive = true;
    this.activationSource = source;
    if (this.config.activationMode === 'toggle') this.toggleModeActive = true;
    this.pendingNavigationActivation = true;
    this.pendingJitenEntryPosition = null;
    this.publishNavigationActiveState(true);
    this.virtualMouse.movedByAnalog = false;
    this.virtualMouse.lastMoveTime = 0;

    // Manual mode reveals through a main-process round trip (and possibly a
    // frozen-frame capture). Request that reveal before selecting or looking up.
    if (this.config.onModeChange) {
      this.config.onModeChange({ active: true });
    }
    this.syncOverlayFocusState();
    this.completeNavigationActivation();

    window.dispatchEvent(new CustomEvent('gsm-gamepad-navigation-active', {
      detail: { active: true }
    }));
    console.log('[GamepadHandler] Navigation activated');
  }

  isOverlayReady() {
    return this.config.isOverlayReady?.() !== false;
  }

  completeNavigationActivation() {
    if (!this.isActive || !this.pendingNavigationActivation || !this.isOverlayReady()) return false;

    this.navigationActivationInProgress = true;
    try {
      this.refreshTextBlocks();
    } finally {
      this.navigationActivationInProgress = false;
    }
    // OCR may arrive after the reveal. Keep the entry pending until it supplies
    // selectable text; ordinary redraws after entry must never reopen a lookup.
    if (!this.characters.length) return false;
    this.pendingNavigationActivation = false;

    if (!this.restoreDeactivatedSelection()) {
      this.applyPreferredEntryPosition();
    }
    this.initializeVirtualMousePosition();
    
    this.updateVisuals();
    this.showModeIndicator(true);
    this.autoConfirmSelection();
    return true;
  }
  
  deactivateNavigation() {
    this.stopNavigationRepeats();
    this.config.getQuickActions?.()?.close();
    this.toggleModeActive = false;
    this.activationSource = null;
    this.thumbstickLatch?.clear();
    this.clearDeactivationHideTimer();
    const entryWasPending = this.pendingNavigationActivation;
    this.pendingNavigationActivation = false;
    this.pendingJitenEntryPosition = null;
    if (!this.isActive) {
      // Exit requests can still happen while already inactive (state drift);
      // always attempt to dismiss any lingering dictionary popup.
      this.releaseOverlayFocus();
      this.closeDictionaryPopups();
      return;
    }
    
    // Cancelling before reveal must not replace the last usable selection with
    // an empty/hidden character cache.
    if (!entryWasPending) {
      this.deactivatedSelection = this.config.initialPosition === 'first-new' && this.characters.length > 0
        ? {
          blockIndex: this.currentBlockIndex,
          text: this.getBlockText(this.currentBlockIndex, true),
          charIndex: this.getCurrentAnchorCharIndex(),
        }
        : null;
    }

    this.closeDictionaryPopups();
    this.isActive = false;
    this.publishNavigationActiveState(false);
    this.navigationPauseActive = false;
    this.clearPendingMineCandidate();
    this.virtualMouse.movedByAnalog = false;
    this.virtualMouse.lastMoveTime = 0;
    if (this.navigationAwayHideTimer) {
      clearTimeout(this.navigationAwayHideTimer);
      this.navigationAwayHideTimer = null;
    }
    this.navigationAwayHideToken += 1;
    
    this.hideVisuals();
    this.showModeIndicator(false);
    
    // Clear cursor position
    this.clearCursorPosition();
    this.releaseOverlayFocus();
    
    if (this.config.onModeChange) {
      this.config.onModeChange({ active: false });
    }
    
    // Dispatch event
    window.dispatchEvent(new CustomEvent('gsm-gamepad-navigation-active', {
      detail: { active: false }
    }));
    
    console.log('[GamepadHandler] Navigation deactivated');

    // Repeat dismissal after a short delay to catch a pending popup
    if (!this.destroyed) {
      this.deactivationHideTimer = setTimeout(() => {
        this.deactivationHideTimer = null;
        if (!this.destroyed && !this.isActive) this.closeDictionaryPopups();
      }, 500);
    }
  }

  clearDeactivationHideTimer() {
    if (this.deactivationHideTimer != null) clearTimeout(this.deactivationHideTimer);
    this.deactivationHideTimer = null;
  }
  
  // ==================== Text Block Management ====================

  setupTextObserver() {
    if (this.textMutationObserver || typeof MutationObserver === 'undefined') return;

    this.textMutationObserver = new MutationObserver((mutations) => {
      let relevant = false;
      for (const mutation of mutations) {
        if (mutation.type === 'childList') {
          const added = Array.from(mutation.addedNodes || []);
          const removed = Array.from(mutation.removedNodes || []);
          const nodes = added.concat(removed);
          if (this.isInsideOverlayText(mutation.target) || nodes.some(node => this.isTextNodeRelevant(node))) {
            relevant = true;
            break;
          }
        } else if (mutation.type === 'characterData') {
          if (this.isInsideOverlayText(mutation.target)) {
            relevant = true;
            break;
          }
        } else if (mutation.type === 'attributes') {
          if (this.isTextNodeRelevant(mutation.target)) {
            relevant = true;
            break;
          }
        }
      }

      if (relevant) {
        this.scheduleTextRefresh();
      }
    });

    this.textMutationObserver.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['style', 'class', 'hidden', 'data-line-index', 'data-selectable'],
    });
  }

  setupDictionaryPopupTracking() {
    if (typeof window === 'undefined') return;
    this.stopDictionaryPopupTracking?.();
    this.stopDictionaryPopupTracking = this.getDictionaryNavigation().subscribe(this.onDictionaryPopupShown, this.onDictionaryPopupHidden);
  }

  onDictionaryPopupShown(event) {
    const popupId = event?.detail?.popupId;
    if (popupId) {
      if (this.dictionaryPopupIds.has(popupId)) return;
      this.dictionaryPopupIds.add(popupId);
      this.dictionaryPopupCount += 1;
    } else {
      this.dictionaryPopupCount += 1;
    }
    this.dictionaryPopupVisible = this.dictionaryPopupCount > 0;
    this.popupActionSelectionActive = true;
    this.resetDictionaryPopupActionSelection();
  }

  onDictionaryPopupHidden(event) {
    const popupId = event?.detail?.popupId;
    if (popupId && this.dictionaryPopupIds.has(popupId)) {
      this.dictionaryPopupIds.delete(popupId);
      this.dictionaryPopupCount -= 1;
    } else if (!popupId && this.dictionaryPopupCount > 0) {
      this.dictionaryPopupCount -= 1;
    }

    if (this.dictionaryPopupCount <= 0) {
      this.dictionaryPopupCount = 0;
      this.dictionaryPopupIds.clear();
      this.dictionaryPopupVisible = false;
      this.popupActionSelectionActive = false;
      this.lastLookupAnchorKey = null;
      this.activeLookup = null;
      this.thumbstickLatch.clear();
      this.sendDictionaryControlMessage('clear-action-selection');
      this.clearPendingMineCandidate();
    } else {
      this.dictionaryPopupVisible = true;
      // The parent popup retains its own selection while a nested popup is
      // open. Resetting here would move the selection to the parent's default
      // mining action as soon as the child closes.
    }
  }

  isTextNodeRelevant(node) {
    if (!node) return false;
    if (node.nodeType === Node.ELEMENT_NODE) {
      const el = node;
      if (el.classList?.contains('text-block-container') || el.classList?.contains('text-box')) {
        return true;
      }
      if (el.querySelector?.('.text-block-container, .text-box')) {
        return true;
      }
    }
    return false;
  }

  isInsideOverlayText(node) {
    const element = node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement;
    return Boolean(element?.closest?.('.text-box, .text-block-container'));
  }

  isElementVisible(element) {
    if (!element || !element.isConnected) return false;
    if (
      element.hidden ||
      element.style?.display === 'none' ||
      element.style?.visibility === 'hidden' ||
      element.classList?.contains('gsm-window-occluded')
    ) {
      return false;
    }

    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const computed = window.getComputedStyle(element);
      if (computed.display === 'none' || computed.visibility === 'hidden') {
        return false;
      }
    }

    return true;
  }

  isTextBoxSelectable(box) {
    if (!this.isElementVisible(box)) return false;
    const text = box.textContent || '';
    if (!text || text === '\n') return false;
    if (typeof box.getClientRects === 'function' && box.getClientRects().length === 0) return false;
    return box.dataset?.selectable !== 'false';
  }

  blockHasSelectableCharacters(block) {
    if (!this.isElementVisible(block)) return false;

    const textBoxes = block.querySelectorAll('.text-box');
    if (!textBoxes.length) {
      const text = block.textContent || '';
      return text.trim().length > 0;
    }

    for (let i = 0; i < textBoxes.length; i++) {
      const box = textBoxes[i];
      if (this.isTextBoxSelectable(box)) {
        return true;
      }
    }
    return false;
  }

  getBlockSelectionMetrics(block) {
    if (!block) {
      return { area: 0, textLength: 0 };
    }

    const rect = this.getBlockBoundingRect(block);
    const width = Number.isFinite(rect?.width) ? Math.max(0, rect.width) : 0;
    const height = Number.isFinite(rect?.height) ? Math.max(0, rect.height) : 0;
    const textLength = (block.textContent || '').trim().length;

    return {
      area: width * height,
      textLength,
    };
  }

  getBlockRectSnapshot(block) {
    const rect = this.getBlockBoundingRect(block);
    if (!rect) return null;

    const left = Number.isFinite(rect.left) ? rect.left : 0;
    const top = Number.isFinite(rect.top) ? rect.top : 0;
    const width = Number.isFinite(rect.width) ? Math.max(0, rect.width) : 0;
    const height = Number.isFinite(rect.height) ? Math.max(0, rect.height) : 0;

    return {
      left,
      top,
      width,
      height,
      right: left + width,
      bottom: top + height,
    };
  }

  captureCurrentSelectionSnapshot() {
    if (this.currentBlockIndex < 0 || this.currentBlockIndex >= this.textBlocks.length) {
      return null;
    }

    const block = this.textBlocks[this.currentBlockIndex];
    if (!block || !block.isConnected) {
      return null;
    }

    const rect = this.getBlockRectSnapshot(block);
    if (!rect) {
      return null;
    }

    const anchorCenter = this.getNavigationUnitCenter(this.currentCursorIndex);
    const normalizedWidth = Math.max(1, rect.width);
    const normalizedHeight = Math.max(1, rect.height);

    const relativeX = anchorCenter
      ? Math.max(0, Math.min(1, (anchorCenter.x - rect.left) / normalizedWidth))
      : 0;
    const relativeY = anchorCenter
      ? Math.max(0, Math.min(1, (anchorCenter.y - rect.top) / normalizedHeight))
      : 0;

    return {
      blockIndex: this.currentBlockIndex,
      rect,
      relativeX,
      relativeY,
    };
  }

  rememberCurrentSelectionSnapshot() {
    const snapshot = this.captureCurrentSelectionSnapshot();
    if (snapshot) {
      this.lastSelectionSnapshot = snapshot;
    }
    return snapshot;
  }

  getBlockRectGap(referenceRect, candidateRect) {
    if (!referenceRect || !candidateRect) return Infinity;

    const gapX = Math.max(
      0,
      candidateRect.left - referenceRect.right,
      referenceRect.left - candidateRect.right
    );
    const gapY = Math.max(
      0,
      candidateRect.top - referenceRect.bottom,
      referenceRect.top - candidateRect.bottom
    );

    return Math.hypot(gapX, gapY);
  }

  findNearbySelectableBlockIndex(snapshot = this.lastSelectionSnapshot) {
    if (!snapshot?.rect || this.textBlocks.length === 0) {
      return -1;
    }

    const referenceRect = snapshot.rect;
    const referenceCenterX = referenceRect.left + referenceRect.width / 2;
    const referenceCenterY = referenceRect.top + referenceRect.height / 2;
    const proximityThreshold = Math.max(
      80,
      Math.min(320, Math.hypot(referenceRect.width, referenceRect.height) * 0.6)
    );

    let bestCandidate = null;

    for (let i = 0; i < this.textBlocks.length; i++) {
      const block = this.textBlocks[i];
      if (!this.blockHasSelectableCharacters(block)) continue;

      const rect = this.getBlockRectSnapshot(block);
      if (!rect) continue;

      const edgeGap = this.getBlockRectGap(referenceRect, rect);
      if (edgeGap > proximityThreshold) continue;

      const centerX = rect.left + rect.width / 2;
      const centerY = rect.top + rect.height / 2;
      const score = (
        edgeGap * 1000 +
        Math.abs(centerY - referenceCenterY) * 4 +
        Math.abs(centerX - referenceCenterX)
      );

      if (!bestCandidate || score < bestCandidate.score) {
        bestCandidate = { index: i, score };
      }
    }

    return bestCandidate ? bestCandidate.index : -1;
  }

  findBottomNvlChainBlockIndex(selectableBlocks) {
    const chainCounts = new Map();
    for (const { index } of selectableBlocks) {
      const chainId = this.textBlocks[index]?.dataset?.nvlChainId;
      if (chainId !== undefined && chainId !== '') {
        chainCounts.set(chainId, (chainCounts.get(chainId) || 0) + 1);
      }
    }

    let bottomBlock = null;
    for (const { index } of selectableBlocks) {
      const block = this.textBlocks[index];
      const chainId = block?.dataset?.nvlChainId;
      if (!chainId || chainCounts.get(chainId) < 2) continue;

      const rect = this.getBlockBoundingRect(block);
      const bottom = Number.isFinite(rect?.bottom)
        ? rect.bottom
        : (Number.isFinite(rect?.top) && Number.isFinite(rect?.height)
          ? rect.top + rect.height
          : index);
      if (!bottomBlock || bottom > bottomBlock.bottom || (bottom === bottomBlock.bottom && index > bottomBlock.index)) {
        bottomBlock = { index, bottom };
      }
    }

    return bottomBlock ? bottomBlock.index : -1;
  }

  findLatestLineBlockIndex(selectableBlocks) {
    for (let i = selectableBlocks.length - 1; i >= 0; i--) {
      const blockIndex = selectableBlocks[i].index;
      if (this.textBlocks[blockIndex]?.dataset?.latestLineBlock === 'true') {
        return blockIndex;
      }
    }
    return -1;
  }

  focusLatestLineBlock() {
    const selectableBlocks = [];
    for (let index = 0; index < this.textBlocks.length; index++) {
      if (this.blockHasSelectableCharacters(this.textBlocks[index])) {
        selectableBlocks.push({ index });
      }
    }

    const latestLineBlockIndex = this.findLatestLineBlockIndex(selectableBlocks);
    if (latestLineBlockIndex < 0) return false;

    this.currentBlockIndex = latestLineBlockIndex;
    this.currentCursorIndex = 0;
    this.currentLineIndex = 0;
    this.lineNavPrefersCharacters = false;
    this.refreshCharacters();
    this.rememberCurrentSelectionSnapshot();
    return true;
  }

  findFirstSelectableBlockIndex() {
    const selectableBlocks = [];

    for (let i = 0; i < this.textBlocks.length; i++) {
      if (this.blockHasSelectableCharacters(this.textBlocks[i])) {
        selectableBlocks.push({
          index: i,
          ...this.getBlockSelectionMetrics(this.textBlocks[i]),
        });
      }
    }

    if (selectableBlocks.length === 0) {
      return this.textBlocks.length > 0 ? 0 : -1;
    }

    const nonNameBlocks = selectableBlocks.filter(({ index }) => (
      this.textBlocks[index]?.dataset?.blockRole !== 'character-name'
    ));
    const preferredBlocks = nonNameBlocks.length > 0 ? nonNameBlocks : selectableBlocks;
    const latestLineBlockIndex = this.findLatestLineBlockIndex(preferredBlocks);
    if (latestLineBlockIndex >= 0) {
      return latestLineBlockIndex;
    }
    const bottomNvlChainBlockIndex = this.findBottomNvlChainBlockIndex(preferredBlocks);
    if (bottomNvlChainBlockIndex >= 0) {
      return bottomNvlChainBlockIndex;
    }

    if (preferredBlocks.length >= 3) {
      const rankedBlocks = [...preferredBlocks].sort((a, b) => (
        (b.area - a.area) ||
        (b.textLength - a.textLength) ||
        (a.index - b.index)
      ));

      const largestBlock = rankedBlocks[0];
      const secondLargestBlock = rankedBlocks[1];
      const compareByArea = largestBlock.area > 0 || secondLargestBlock.area > 0;
      const dominantMetric = compareByArea ? 'area' : 'textLength';
      const dominantValue = largestBlock[dominantMetric];
      const nextValue = secondLargestBlock[dominantMetric];

      if (dominantValue > 0 && dominantValue >= nextValue * 2) {
        return largestBlock.index;
      }
    }

    return preferredBlocks[0].index;
  }

  resetSelectionToSingleBlockStart() {
    if (this.textBlocks.length !== 1) return false;
    this.currentBlockIndex = 0;
    this.currentCursorIndex = 0;
    this.currentLineIndex = 0;
    this.lineNavPrefersCharacters = false;
    this.refreshCharacters();
    return true;
  }

  prepareForOverlayTextRender() {
    return this.rememberCurrentSelectionSnapshot();
  }

  restoreSelectionFromSnapshot(snapshot = this.lastSelectionSnapshot) {
    if (!snapshot || this.textBlocks.length === 0) {
      return false;
    }

    const nearbyBlockIndex = this.findNearbySelectableBlockIndex(snapshot);
    const currentBlockIsUsable = (
      this.currentBlockIndex >= 0 &&
      this.currentBlockIndex < this.textBlocks.length &&
      this.blockHasSelectableCharacters(this.textBlocks[this.currentBlockIndex])
    );
    const targetBlockIndex = nearbyBlockIndex >= 0
      ? nearbyBlockIndex
      : (currentBlockIsUsable ? this.currentBlockIndex : this.findFirstSelectableBlockIndex());

    if (targetBlockIndex < 0 || targetBlockIndex >= this.textBlocks.length) {
      return false;
    }

    this.currentBlockIndex = targetBlockIndex;
    this.refreshCharacters();
    this.currentCursorIndex = this.restoreCursorFromSelectionSnapshot(snapshot);
    this.currentLineIndex = this.getLineIndexForCursor();
    this.rememberCurrentSelectionSnapshot();
    return true;
  }

  handleOverlayTextRenderComplete(options = {}) {
    if (this.destroyed) return;
    if (!this.isNavigationEnabled() && !this.isActive && !this.pendingNavigationActivation) {
      this.textMutationObserver?.takeRecords();
      return;
    }
    const preserveSelection = options.preserveSelection !== false;
    const snapshot = options.snapshot || this.lastSelectionSnapshot;
    const navigationActive = this.isNavigationActive();
    const previousContentSignature = this.textContentSignature;

    if (snapshot) {
      this.lastSelectionSnapshot = snapshot;
    }

    // Consume only the mutations represented by this render. Skipping the next
    // observer callback also skipped unrelated changes arriving after completion.
    this.textMutationObserver?.takeRecords();
    this.virtualMouse.movedByAnalog = false;
    this.virtualMouse.lastMoveTime = 0;
    this.updateVirtualMouseCursor();

    if (this.pendingNavigationActivation) {
      this.completeNavigationActivation();
      return;
    }

    this.refreshTextBlocks();
    const contentChanged = previousContentSignature == null || previousContentSignature !== this.textContentSignature;
    const focusedLatestLine = options.focusLatestLine === true && contentChanged && this.focusLatestLineBlock();
    if (!focusedLatestLine && preserveSelection && snapshot) {
      this.restoreSelectionFromSnapshot(snapshot);
    }
    if (this.pendingJitenEntryPosition) this.applyPreferredEntryPosition();
    this.prefetchTokenizationForAllBlocks();
    this.syncVirtualMouseToCurrentSelection();

    if (navigationActive) {
      this.updateVisuals();
      this.refreshActiveLookup();
    }
  }

  scheduleTextRefresh() {
    if (this.destroyed || this.pendingTextRefresh) return;
    this.pendingTextRefresh = true;

    requestAnimationFrame(() => {
      this.pendingTextRefresh = false;
      if (this.destroyed) return;
      this.refreshOnTextChange();
    });
  }

  refreshOnTextChange() {
    if (this.destroyed) return;
    if (!this.isNavigationEnabled() && !this.isActive && !this.pendingNavigationActivation) {
      return;
    }
    if (this.pendingNavigationActivation) {
      this.completeNavigationActivation();
      return;
    }
    const navigationActive = this.isNavigationActive();
    const previousAnchor = this.getCurrentAnchorCharIndex();
    const previousContentSignature = this.textContentSignature;
    this.virtualMouse.movedByAnalog = false;
    this.virtualMouse.lastMoveTime = 0;
    this.updateVirtualMouseCursor();

    const previousBlockCount = this.textBlocks.length;
    const wasOnLastBlock = previousBlockCount > 0 && this.currentBlockIndex === previousBlockCount - 1;

    this.refreshTextBlocks();
    // Jiten temporarily hides/restores OCR boxes while starting its parse, and
    // highlighting changes their styles. Neither changes the lookupable text.
    const preserveSelection = previousContentSignature === this.textContentSignature;
    this.prefetchTokenizationForAllBlocks();

    if (this.textBlocks.length === 0) {
      if (navigationActive) {
        this.hideVisuals();
        this.closeDictionaryPopups();
      }
      return;
    }

    // When content collapses to a single block, default selection to its first position.
    if (!preserveSelection && this.textBlocks.length === 1 && (previousBlockCount !== 1 || this.currentBlockIndex !== 0 || this.currentCursorIndex !== 0)) {
      this.resetSelectionToSingleBlockStart();
    }

    // If we were on the last block, follow newly appended text while active.
    if (!preserveSelection && navigationActive && wasOnLastBlock && this.textBlocks.length > previousBlockCount) {
      this.currentBlockIndex = this.textBlocks.length - 1;
      this.currentCursorIndex = 0;
      this.currentLineIndex = 0;
      this.lineNavPrefersCharacters = false;
      this.refreshCharacters();
    }

    if (preserveSelection && previousAnchor >= 0) {
      this.currentCursorIndex = this.isUsingTokenNavigation()
        ? this.charIndexToTokenIndex(previousAnchor) : Math.min(previousAnchor, Math.max(0, this.characters.length - 1));
      this.currentLineIndex = this.getLineIndexForCursor();
    }
    if (!preserveSelection && this.pendingJitenEntryPosition) this.applyPreferredEntryPosition();

    this.syncVirtualMouseToCurrentSelection();

    if (navigationActive) {
      this.updateVisuals();
      this.refreshActiveLookup();
    }
  }
  
  refreshTextBlocks() {
    const previousSelectionSnapshot = this.lastSelectionSnapshot;

    // Find all text block containers
    this.textBlocks = Array.from(document.querySelectorAll('.text-block-container'))
      .filter(block => this.isElementVisible(block));
    
    // If no block containers, try individual text boxes
    if (this.textBlocks.length === 0) {
      this.textBlocks = Array.from(document.querySelectorAll('.text-box'))
        .filter(box => this.isTextBoxSelectable(box));
    }
    
    console.log(`[GamepadHandler] Found ${this.textBlocks.length} text blocks`);

    for (const blockIndex of Array.from(this.tokenCacheByBlock.keys())) {
      if (blockIndex < 0 || blockIndex >= this.textBlocks.length) {
        this.tokenCacheByBlock.delete(blockIndex);
      }
    }
    for (const blockIndex of Array.from(this.pendingTokenizationByBlock.keys())) {
      if (blockIndex < 0 || blockIndex >= this.textBlocks.length) {
        this.cancelTokenizationForBlock(blockIndex);
      }
    }

    if (this.textBlocks.length === 0) {
      this.textContentSignature = '[]';
      this.currentBlockIndex = -1;
      this.currentCursorIndex = 0;
      this.currentLineIndex = 0;
      this.characters = [];
      this.lines = [];
      this.tokens = [];
      this.tokensBlockIndex = -1;
      return;
    }

    const currentBlock = this.textBlocks[this.currentBlockIndex];
    const needsBlockReset = (
      this.currentBlockIndex < 0 ||
      this.currentBlockIndex >= this.textBlocks.length ||
      !this.blockHasSelectableCharacters(currentBlock)
    );
    let restoredFromNearbyBlock = false;

    if (needsBlockReset) {
      const nearbyBlockIndex = this.findNearbySelectableBlockIndex(previousSelectionSnapshot);
      this.currentBlockIndex = nearbyBlockIndex >= 0
        ? nearbyBlockIndex
        : this.findFirstSelectableBlockIndex();
      this.currentCursorIndex = 0;
      this.currentLineIndex = 0;
      this.lineNavPrefersCharacters = false;
      restoredFromNearbyBlock = nearbyBlockIndex >= 0;
    }
    
    // Update characters for current block
    this.refreshCharacters();

    if (restoredFromNearbyBlock) {
      this.currentCursorIndex = this.restoreCursorFromSelectionSnapshot(previousSelectionSnapshot);
      this.currentLineIndex = this.getLineIndexForCursor();
    }

    this.rememberCurrentSelectionSnapshot();
    this.textContentSignature = JSON.stringify(this.textBlocks.map((_, index) => this.getBlockText(index)));
  }
  
  refreshCharacters() {
    this.characters = [];
    this.lines = [];
    
    if (this.currentBlockIndex < 0 || this.currentBlockIndex >= this.textBlocks.length) {
      return;
    }
    
    const block = this.textBlocks[this.currentBlockIndex];

    // Prefer invisible navigation glyph boxes when present; visible lexical word boxes
    // are for Yomitan/mouse interaction and do not preserve character offsets.
    const navBoxes = block.querySelectorAll('.nav-char-box');
    const textBoxes = navBoxes.length > 0
      ? navBoxes
      : block.querySelectorAll('.text-box');

    if (textBoxes.length > 0) {
      this.characters = Array.from(textBoxes).filter(box => this.isTextBoxSelectable(box));
    } else {
      // Fallback: treat the block itself as a single unit
      this.characters = [block];
    }
    
    console.log(`[GamepadHandler] Block ${this.currentBlockIndex} has ${this.characters.length} characters`);

    const currentBlockText = this.getBlockText(this.currentBlockIndex, true);
    const shouldTokenizeCurrentBlock = this.shouldTokenizeText(currentBlockText);
    const cachedTokens = shouldTokenizeCurrentBlock
      ? this.tokenCacheByBlock.get(this.currentBlockIndex)
      : null;
    if (cachedTokens && cachedTokens.text === currentBlockText) {
      this.tokens = Array.isArray(cachedTokens.tokens) ? cachedTokens.tokens : [];
      this.tokensBlockIndex = this.currentBlockIndex;
    } else {
      this.tokens = [];
      this.tokensBlockIndex = -1;
    }
    if (!shouldTokenizeCurrentBlock) {
      this.tokenCacheByBlock.delete(this.currentBlockIndex);
      this.cancelTokenizationForBlock(this.currentBlockIndex);
    }
    
    // Validate cursor index
    if (this.currentCursorIndex >= this.characters.length) {
      this.currentCursorIndex = Math.max(0, this.characters.length - 1);
    }
    if (this.currentCursorIndex === 0) {
      this.currentCursorIndex = this.findFirstNavigableUnitIndex(1);
    }

    // Rebuild line metadata for intra-block navigation
    this.buildLines();
    this.currentLineIndex = this.getLineIndexForCursor();
    
    console.log(`[GamepadHandler] Block ${this.currentBlockIndex}: ${this.lines.length} lines, current line: ${this.currentLineIndex}, cursor: ${this.currentCursorIndex}`);
    
    // Proactive tokenization keeps token mode responsive even before activation.
    if (shouldTokenizeCurrentBlock) {
      this.requestTokenizationForBlock(this.currentBlockIndex, currentBlockText);
    } else {
      this.updateModeIndicatorText();
    }
  }

  buildLines() {
    this.lines = [];
    if (!this.characters.length) return;
    // Prefer explicit line metadata if present on character spans
    const linesById = new Map();
    let hasCompleteLineMetadata = true;
    this.characters.forEach((char, idx) => {
      if (!char || !char.isConnected) return;
      const lineAttr = char.dataset ? char.dataset.lineIndex : undefined;
      const lineId = Number(lineAttr);
      if (lineAttr === undefined || String(lineAttr).trim() === '' || !Number.isInteger(lineId)) {
        hasCompleteLineMetadata = false;
        return;
      }
      if (!linesById.has(lineId)) linesById.set(lineId, []);
      linesById.get(lineId).push(idx);
    });

    // Partial metadata must not silently drop unlabelled glyphs. Geometry can
    // recover all lines consistently until the complete metadata is available.
    if (hasCompleteLineMetadata && linesById.size > 0) {
      const lineEntries = [];
      const sortedIds = Array.from(linesById.keys()).sort((a, b) => a - b);
      sortedIds.forEach(lineId => {
        const indices = linesById.get(lineId);
        const positioned = [];

        indices.forEach(idx => {
          const char = this.characters[idx];
          if (!char || !char.isConnected) return;
          const rect = char.getBoundingClientRect();
          positioned.push({
            idx,
            centerX: rect.left + rect.width / 2,
            centerY: rect.top + rect.height / 2,
          });
        });

        positioned.sort((a, b) => a.centerX - b.centerX);
        const orderedIndices = positioned.length
          ? positioned.map(p => p.idx)
          : [...indices].sort((a, b) => a - b);
        const averageY = positioned.length
          ? positioned.reduce((sum, p) => sum + p.centerY, 0) / positioned.length
          : null;

        lineEntries.push({
          lineId,
          indices: orderedIndices,
          y: averageY,
        });
      });

      lineEntries.sort((a, b) => {
        if (a.y === null && b.y === null) return a.lineId - b.lineId;
        if (a.y === null) return 1;
        if (b.y === null) return -1;
        return a.y - b.y;
      });

      this.lines = lineEntries.map(entry => ({
        indices: entry.indices,
        y: entry.y,
      }));

      console.log(`[GamepadHandler] Built ${this.lines.length} lines from explicit data-line-index:`, 
        this.lines.map((line, idx) => `Line ${idx}: ${line.indices.length} chars`).join(', '));
      return;
    }

    // Fallback: geometry-based grouping
    const lineThreshold = 12; // px tolerance for grouping by Y (slightly looser)
    const positioned = [];
    this.characters.forEach((char, idx) => {
      if (!char || !char.isConnected) return;
      const rect = char.getBoundingClientRect();
      positioned.push({ idx, centerY: rect.top + rect.height / 2, centerX: rect.left + rect.width / 2 });
    });
    positioned.sort((a, b) => a.centerY === b.centerY ? a.centerX - b.centerX : a.centerY - b.centerY);

    let currentLine = { indices: [], y: null };
    positioned.forEach(p => {
      if (currentLine.y === null || Math.abs(p.centerY - currentLine.y) <= lineThreshold) {
        currentLine.indices.push(p.idx);
        currentLine.y = currentLine.y === null ? p.centerY : (currentLine.y + p.centerY) / 2;
      } else {
        this.lines.push(currentLine);
        currentLine = { indices: [p.idx], y: p.centerY };
      }
    });
    if (currentLine.indices.length) {
      this.lines.push(currentLine);
    }
  }

  getCurrentAnchorCharIndex() {
    if (!this.characters.length) return -1;

    if (this.isUsingTokenNavigation() && this.currentCursorIndex >= 0 && this.currentCursorIndex < this.tokens.length) {
      const token = this.tokens[this.currentCursorIndex];
      if (token && typeof token.start === 'number') {
        return Math.max(0, Math.min(token.start, this.characters.length - 1));
      }
    }

    return Math.max(0, Math.min(this.currentCursorIndex, this.characters.length - 1));
  }

  getLineIndexForCharIndex(charIndex) {
    if (!this.lines || !this.lines.length || charIndex < 0) return 0;
    const idx = this.lines.findIndex(line => line.indices.includes(charIndex));
    return idx >= 0 ? idx : 0;
  }

  getLineIndexForCursor() {
    return this.getLineIndexForCharIndex(this.getCurrentAnchorCharIndex());
  }

  getCursorCenterX(charIndex = null) {
    if (!this.characters.length) return null;

    const resolvedCharIndex = charIndex === null ? this.getCurrentAnchorCharIndex() : charIndex;
    if (resolvedCharIndex < 0) return null;

    const clampedIndex = Math.max(0, Math.min(resolvedCharIndex, this.characters.length - 1));
    const char = this.characters[clampedIndex];
    if (!char || !char.isConnected) return null;
    const rect = char.getBoundingClientRect();
    return rect.left + rect.width / 2;
  }

  getNearestIndexInLine(lineIdx, targetX) {
    if (!this.lines || lineIdx < 0 || lineIdx >= this.lines.length) return 0;
    const line = this.lines[lineIdx];
    if (!line.indices.length) return 0;
    if (targetX === null) return line.indices[0];
    let bestIdx = line.indices[0];
    let bestDelta = Infinity;
    line.indices.forEach(idx => {
      const char = this.characters[idx];
      if (!char || !char.isConnected) return;
      const rect = char.getBoundingClientRect();
      const centerX = rect.left + rect.width / 2;
      const delta = Math.abs(centerX - targetX);
      if (delta < bestDelta) {
        bestDelta = delta;
        bestIdx = idx;
      }
    });
    return bestIdx;
  }

  isTextPunctuationLike(text) {
    const rawText = typeof text === 'string' ? text : String(text || '');
    const compactText = rawText.replace(/\s+/gu, '');
    if (!compactText) return true;
    if (/[\p{L}\p{N}\p{M}]/u.test(compactText)) {
      return false;
    }

    // OCR can emit dash-like CJK glyphs for lexical characters; keep them selectable.
    if (/[㇐ー゠‐‑‒–—―﹘﹣－−]/u.test(compactText)) {
      return false;
    }

    return true;
  }

  getNavigationUnitText(unitIndex, useTokenNavigation = this.isUsingTokenNavigation()) {
    if (useTokenNavigation) {
      if (unitIndex < 0 || unitIndex >= this.tokens.length) return '';
      const token = this.tokens[unitIndex];
      if (!token) return '';
      if (typeof token.word === 'string' && token.word.length > 0) {
        return token.word;
      }
      if (typeof token.start !== 'number') return '';

      const tokenStart = token.start;
      const tokenEnd = typeof token.end === 'number'
        ? token.end
        : (typeof token.length === 'number' ? tokenStart + token.length : tokenStart + 1);
      let text = '';
      for (let i = tokenStart; i < tokenEnd && i < this.characters.length; i++) {
        const char = this.characters[i];
        text += char?.textContent || '';
      }
      return text;
    }

    if (unitIndex < 0 || unitIndex >= this.characters.length) return '';
    const char = this.characters[unitIndex];
    return char?.textContent || '';
  }

  isNavigationUnitSkippable(unitIndex, useTokenNavigation = this.isUsingTokenNavigation()) {
    const unitText = this.getNavigationUnitText(unitIndex, useTokenNavigation);
    return this.isTextPunctuationLike(unitText);
  }

  getNavigableUnitIndices(useTokenNavigation = this.isUsingTokenNavigation()) {
    const unitCount = useTokenNavigation ? this.tokens.length : this.characters.length;
    const indices = [];
    for (let i = 0; i < unitCount; i++) {
      if (!this.isNavigationUnitSkippable(i, useTokenNavigation)) {
        indices.push(i);
      }
    }
    return indices;
  }

  findFirstNavigableUnitIndex(direction = 1, useTokenNavigation = this.isUsingTokenNavigation()) {
    const unitCount = useTokenNavigation ? this.tokens.length : this.characters.length;
    if (unitCount <= 0) return 0;

    if (direction < 0) {
      for (let i = unitCount - 1; i >= 0; i--) {
        if (!this.isNavigationUnitSkippable(i, useTokenNavigation)) {
          return i;
        }
      }
      return unitCount - 1;
    }

    for (let i = 0; i < unitCount; i++) {
      if (!this.isNavigationUnitSkippable(i, useTokenNavigation)) {
        return i;
      }
    }
    return 0;
  }

  findNextNavigableUnitIndex(fromIndex, direction, useTokenNavigation = this.isUsingTokenNavigation()) {
    if (direction !== -1 && direction !== 1) return null;
    const unitCount = useTokenNavigation ? this.tokens.length : this.characters.length;
    if (unitCount <= 0) return null;

    for (let i = fromIndex + direction; i >= 0 && i < unitCount; i += direction) {
      if (!this.isNavigationUnitSkippable(i, useTokenNavigation)) {
        return i;
      }
    }

    return null;
  }

  getBlockText(blockIndex, preferCurrentCharacters = false) {
    if (blockIndex < 0 || blockIndex >= this.textBlocks.length) return '';

    const block = this.textBlocks[blockIndex];
    if (!block || !block.isConnected) return '';

    const navBoxes = block.querySelectorAll('.nav-char-box');
    if (preferCurrentCharacters && blockIndex === this.currentBlockIndex && this.characters.length > 0) {
      let textFromCharacters = '';
      this.characters.forEach(char => {
        textFromCharacters += char.textContent || '';
      });
      if (textFromCharacters) return textFromCharacters;
    }

    if (navBoxes.length > 0) {
      let text = '';
      navBoxes.forEach(box => {
        if (this.isTextBoxSelectable(box)) {
          text += box.textContent || '';
        }
      });
      if (text) return text;
    }

    const textBoxes = block.querySelectorAll('.text-box');
    if (textBoxes.length > 0) {
      let text = '';
      textBoxes.forEach(box => {
        if (this.isTextBoxSelectable(box)) {
          text += box.textContent || '';
        }
      });
      if (text) return text;
    }

    return block.textContent || '';
  }

  prefetchTokenizationForAllBlocks() {
    if (!this.textBlocks.length || (!this.isNavigationEnabled() && !this.isActive)) return;

    for (let blockIndex = 0; blockIndex < this.textBlocks.length; blockIndex++) {
      this.requestTokenizationForBlock(blockIndex);
    }
  }

  async requestTokenizationForBlock(blockIndex, textOverride = null) {
    if (this.destroyed || blockIndex < 0 || blockIndex >= this.textBlocks.length) {
      return;
    }

    const text = typeof textOverride === 'string'
      ? textOverride
      : this.getBlockText(blockIndex, blockIndex === this.currentBlockIndex);
    if (!text || !this.shouldTokenizeText(text)) {
      this.cancelTokenizationForBlock(blockIndex);
      this.tokenCacheByBlock.delete(blockIndex);
      if (blockIndex === this.currentBlockIndex) {
        this.tokens = [];
        this.tokensBlockIndex = -1;
        this.updateModeIndicatorText();
      }
      return;
    }

    const cached = this.tokenCacheByBlock.get(blockIndex);
    if (cached && cached.text === text && Array.isArray(cached.tokens) && cached.tokens.length > 0) {
      return;
    }

    const pendingRequest = this.pendingTokenizationRequests?.get(blockIndex);
    if (pendingRequest?.text === text) {
      return;
    }

    this.cancelTokenizationForBlock(blockIndex);
    const request = { id: this.tokenizationRequestId = (this.tokenizationRequestId || 0) + 1, text };
    if (!this.pendingTokenizationRequests) this.pendingTokenizationRequests = new Map();
    this.pendingTokenizationRequests.set(blockIndex, request);
    this.pendingTokenizationByBlock.set(blockIndex, text);
    // Only suppress the lookup for responses requested while navigation was
    // already open. A request started while entering navigation should still
    // confirm the cursor once its tokens are available.
    this.pendingTokenizationStartedWhileNavigationActive.set(
      blockIndex,
      this.isNavigationActive() && !this.navigationActivationInProgress,
    );
    try {
      let lastError = null;
      for (const backend of this.getBackendAttemptOrder()) {
        if (!this.isTokenizationRequestCurrent(blockIndex, request)) return;
        try {
          const result = await this.requestTokenizationWithBackend(blockIndex, text, backend);
          if (!this.isTokenizationRequestCurrent(blockIndex, request)) return;
          this.onTokensReceived(result, request);
          return;
        } catch (error) {
          if (!this.isTokenizationRequestCurrent(blockIndex, request)) return;
          lastError = error;
          console.warn(`[GamepadHandler] Tokenization backend "${backend}" failed: ${error.message}`);
        }
      }

      if (lastError) {
        console.warn(`[GamepadHandler] Tokenization fallback exhausted for block ${blockIndex}: ${lastError.message}`);
      }
      this.reportDictionarySetup(lastError?.message);
      this.emitFallbackTokenizationResult(blockIndex, text, null, request);
    } finally {
      // A superseded request must never clear the newer request's state.
      if (this.pendingTokenizationRequests.get(blockIndex) === request) {
        this.cancelTokenizationForBlock(blockIndex);
      }
    }
  }

  isTokenizationRequestCurrent(blockIndex, request) {
    return !this.destroyed
      && this.pendingTokenizationRequests?.get(blockIndex) === request
      && this.pendingTokenizationByBlock.get(blockIndex) === request.text
      && this.getBlockText(blockIndex, blockIndex === this.currentBlockIndex) === request.text;
  }

  cancelTokenizationForBlock(blockIndex, reason = 'Tokenization request cancelled') {
    const request = this.pendingTokenizationRequests?.get(blockIndex);
    this.pendingTokenizationRequests?.delete(blockIndex);
    this.pendingTokenizationByBlock.delete(blockIndex);
    this.pendingTokenizationStartedWhileNavigationActive?.delete(blockIndex);
    request?.rejectServer?.(new Error(reason));
  }

  cancelPendingTokenization(reason = 'Tokenization requests cancelled') {
    for (const blockIndex of this.pendingTokenizationRequests?.keys() || []) {
      this.cancelTokenizationForBlock(blockIndex, reason);
    }
    this.pendingTokenizationByBlock?.clear();
    this.pendingTokenizationStartedWhileNavigationActive?.clear();
  }
  
  requestTokenization() {
    this.requestTokenizationForBlock(this.currentBlockIndex);
  }

  shouldTokenizeText(text) {
    return TOKENIZABLE_CJK_REGEX.test(String(text || ''));
  }

  currentBlockSupportsTokenization() {
    if (this.currentBlockIndex < 0 || this.currentBlockIndex >= this.textBlocks.length) {
      return false;
    }
    return this.shouldTokenizeText(this.getBlockText(this.currentBlockIndex, true));
  }

  requestTokenizationWithBackend(blockIndex, text, backend) {
    const normalizedBackend = this.normalizeTokenizerBackend(backend);
    console.log(`[GamepadHandler] Requesting tokenization for block ${blockIndex} via ${normalizedBackend}: "${text.slice(0, 30)}..."`);

    if (normalizedBackend === 'yomitan-bridge') {
      return this.requestTokenizationFromYomitanBridge(blockIndex, text);
    }
    if (normalizedBackend === 'yomitan-api') {
      return this.requestTokenizationFromYomitanApi(blockIndex, text);
    }
    if (normalizedBackend === 'jiten-api') {
      return this.requestTokenizationFromJitenApi(blockIndex, text);
    }
    if (normalizedBackend === 'jpdb-api') {
      return this.requestTokenizationFromJpdbApi(blockIndex, text);
    }
    return this.requestTokenizationFromServer(blockIndex, text, normalizedBackend);
  }

  requestTokenizationFromServer(blockIndex, text, backend = 'sudachi') {
    const normalizedBackend = this.normalizeLocalTokenizerFallbackBackend(backend);
    if (normalizedBackend === 'sudachi' && this.sudachiPreparing) {
      throw new Error('Downloading Japanese dictionary');
    }
    if (!this.wsConnected || !this.ws) {
      throw new Error('Not connected to server');
    }

    const request = this.pendingTokenizationRequests?.get(blockIndex);
    if (!request || request.text !== text) throw new Error('Tokenization request cancelled');
    request.backend = normalizedBackend;
    return new Promise((resolve, reject) => {
      const finish = (error, result) => {
        clearTimeout(request.timeout);
        request.resolveServer = null;
        request.rejectServer = null;
        error ? reject(error) : resolve(result);
      };
      request.timeout = setTimeout(() => finish(new Error('Tokenization request timed out')), 5000);
      request.rejectServer = error => finish(error);
      request.resolveServer = result => {
        const available = result.sudachiAvailable;
        if (available === false) {
          if (normalizedBackend === 'sudachi') this.sudachiAvailable = false;
          this.reportDictionarySetup(result.error);
          finish(new Error(result.error || "Open Japanese dictionary setup and retry."));
        } else {
          finish(null, result);
        }
      };
      try {
        this.ws.send(JSON.stringify({
          type: 'tokenize', blockIndex, text, requestId: request.id,
          backend: normalizedBackend,
        }));
      } catch (error) {
        finish(error);
      }
    });
  }

  async requestTokenizationFromYomitanBridge(blockIndex, text) {
    const content = await this.requestYomitanBridgeTokenize(text, this.config.yomitanRequestTimeout);
    const tokens = this.convertYomitanContentToTokens(content, text);

    return {
      type: 'tokens',
      blockIndex,
      text,
      tokens,
      tokenSource: 'yomitan-bridge',
      yomitanBridgeAvailable: true,
    };
  }

  async requestTokenizationFromYomitanApi(blockIndex, text) {
    const content = await this.requestYomitanTokenize(text, this.config.yomitanRequestTimeout);
    const tokens = this.convertYomitanContentToTokens(content, text);

    return {
      type: 'tokens',
      blockIndex,
      text,
      tokens,
      tokenSource: 'yomitan-api',
      yomitanApiAvailable: true,
    };
  }

  async requestTokenizationFromJitenApi(blockIndex, text) {
    if (!this.getJitenApiKey()) {
      throw new Error('JitenAPI key is missing');
    }

    const payload = await this.requestJitenParse(text, this.config.jitenRequestTimeout);
    const tokens = this.convertJitenPayloadToTokens(payload, text);

    return {
      type: 'tokens',
      blockIndex,
      text,
      tokens,
      tokenSource: 'jiten-api',
      jitenApiAvailable: true,
    };
  }

  async requestTokenizationFromJpdbApi(blockIndex, text) {
    if (!this.getJpdbApiKey()) {
      throw new Error('JPDB API key is missing');
    }

    const payload = await this.requestJpdbParse(text, this.config.jpdbRequestTimeout);
    const tokens = this.convertJpdbPayloadToTokens(payload, text);

    return {
      type: 'tokens',
      blockIndex,
      text,
      tokens,
      tokenSource: 'jpdb-api',
      jpdbApiAvailable: true,
    };
  }
  
  getNavigationUnits() {
    // Return tokens if available and in token mode, otherwise characters
    if (this.isUsingTokenNavigation()) {
      return this.tokens;
    }
    return this.characters;
  }
  
  getNavigationUnitCount() {
    if (this.isUsingTokenNavigation()) {
      return this.tokens.length;
    }
    return this.characters.length;
  }

  isUsingTokenNavigation() {
    return this.tokenMode && this.currentBlockSupportsTokenization() && this.tokens.length > 0 && !this.lineNavPrefersCharacters;
  }

  getNavigationUnitRect(unitIndex) {
    if (this.isUsingTokenNavigation()) {
      if (unitIndex < 0 || unitIndex >= this.tokens.length) return null;

      const tokenRect = this.getTokenBoundingRect(unitIndex);
      if (tokenRect) return tokenRect;

      const token = this.tokens[unitIndex];
      if (token && typeof token.start === 'number' && token.start >= 0 && token.start < this.characters.length) {
        const char = this.characters[token.start];
        if (char && char.isConnected) {
          return char.getBoundingClientRect();
        }
      }
      return null;
    }

    if (unitIndex < 0 || unitIndex >= this.characters.length) return null;
    const char = this.characters[unitIndex];
    if (!char || !char.isConnected) return null;
    return char.getBoundingClientRect();
  }

  getNavigationUnitCenter(unitIndex) {
    if (this.isUsingTokenNavigation()) {
      if (unitIndex < 0 || unitIndex >= this.tokens.length) return null;
      const token = this.tokens[unitIndex];

      // Use the first character of the token as the navigation anchor.
      // This matches lookup anchoring and avoids right-bias on long tokens.
      if (token && typeof token.start === 'number' && token.start >= 0 && token.start < this.characters.length) {
        const anchorChar = this.characters[token.start];
        if (anchorChar && anchorChar.isConnected) {
          const anchorRect = anchorChar.getBoundingClientRect();
          return {
            x: anchorRect.left + anchorRect.width / 2,
            y: anchorRect.top + anchorRect.height / 2,
            width: anchorRect.width,
            height: anchorRect.height,
          };
        }
      }

      // Fallback to whole-token geometry when anchor character is unavailable.
      const tokenRect = this.getTokenBoundingRect(unitIndex);
      if (!tokenRect) return null;
      return {
        x: tokenRect.left + tokenRect.width / 2,
        y: tokenRect.top + tokenRect.height / 2,
        width: tokenRect.width,
        height: tokenRect.height,
      };
    }

    const rect = this.getNavigationUnitRect(unitIndex);
    if (!rect) return null;

    return {
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height / 2,
      width: rect.width,
      height: rect.height,
    };
  }

  findClosestVerticalUnit(direction) {
    if (direction !== -1 && direction !== 1) return null;

    const unitCount = this.getNavigationUnitCount();
    if (unitCount <= 0) return null;

    const currentCenter = this.getNavigationUnitCenter(this.currentCursorIndex);
    if (!currentCenter) return null;

    // Ignore near-same-row units so we don't jump sideways between misaligned columns.
    const minVerticalStep = Math.max(8, currentCenter.height * 0.55);
    const horizontalBand = Math.max(120, currentCenter.width * 4);

    const candidateIndices = this.getNavigableUnitIndices();
    const candidates = [];
    for (const i of candidateIndices) {
      if (i === this.currentCursorIndex) continue;

      const center = this.getNavigationUnitCenter(i);
      if (!center) continue;

      const dy = center.y - currentCenter.y;
      const forwardDistance = direction === 1 ? dy : -dy;
      if (forwardDistance <= minVerticalStep) continue;

      const dx = Math.abs(center.x - currentCenter.x);
      candidates.push({
        index: i,
        forwardDistance,
        dx,
      });
    }

    if (!candidates.length) return null;

    // Step 1: identify the nearest Y-level in the requested direction.
    const nearestForwardDistance = candidates.reduce(
      (min, candidate) => Math.min(min, candidate.forwardDistance),
      Infinity
    );
    const yLevelTolerance = Math.max(12, currentCenter.height * 0.9);
    const nearestYLevel = candidates.filter(candidate =>
      candidate.forwardDistance <= nearestForwardDistance + yLevelTolerance
    );

    // Step 2: within that Y-level, prefer X-aligned units.
    const inBand = nearestYLevel.filter(candidate => candidate.dx <= horizontalBand);
    const pool = inBand.length > 0 ? inBand : nearestYLevel;

    pool.sort((a, b) => {
      if (a.dx !== b.dx) {
        return a.dx - b.dx;
      }
      return a.forwardDistance - b.forwardDistance;
    });

    return pool[0].index;
  }

  findAdjacentLineUnit(direction, preferredX = null, anchorCharIndex = this.getCurrentAnchorCharIndex()) {
    if (direction !== -1 && direction !== 1) return null;
    if (!this.lines || !this.lines.length || !this.characters.length) return null;

    if (anchorCharIndex < 0) return null;

    const currentLineIndex = this.getLineIndexForCharIndex(anchorCharIndex);
    const targetLineIndex = currentLineIndex + direction;
    if (targetLineIndex < 0 || targetLineIndex >= this.lines.length) return null;

    const targetX = typeof preferredX === 'number'
      ? preferredX
      : this.getCursorCenterX(anchorCharIndex);
    return this.findLineEntryTarget(targetLineIndex, targetX);
  }

  findLineEntryTarget(targetLineIndex, targetX = null) {
    const line = this.lines[targetLineIndex];
    if (!line || !line.indices || !line.indices.length) return null;

    const orderedCharIndices = [...line.indices];
    if (typeof targetX === 'number') {
      orderedCharIndices.sort((a, b) => {
        const aCenterX = this.getCursorCenterX(a);
        const bCenterX = this.getCursorCenterX(b);
        const aDelta = Math.abs((aCenterX ?? targetX) - targetX);
        const bDelta = Math.abs((bCenterX ?? targetX) - targetX);
        return aDelta - bDelta;
      });
    }

    const usingTokenNavigation = this.isUsingTokenNavigation();
    for (const charIndex of orderedCharIndices) {
      if (this.isNavigationUnitSkippable(charIndex, false)) continue;
      if (!usingTokenNavigation) return { index: charIndex, useCharacters: false };

      const tokenIndex = this.charIndexToTokenIndex(charIndex);
      const token = this.tokens[tokenIndex];
      if (token && this.getLineIndexForCharIndex(token.start) === targetLineIndex &&
          !this.isNavigationUnitSkippable(tokenIndex, true)) {
        return { index: tokenIndex, useCharacters: false };
      }

      // A word can span visual lines, or tokenization can omit this glyph.
      // Keep the line reachable instead of jumping to a token on another line.
      return { index: charIndex, useCharacters: true };
    }

    return null;
  }

  findEdgeEntryUnit(direction, preferredX = null) {
    if (direction !== -1 && direction !== 1) return 0;

    const unitCount = this.getNavigationUnitCount();
    if (unitCount <= 0) return 0;

    const navigableUnitIndices = this.getNavigableUnitIndices();
    const sourceIndices = navigableUnitIndices.length > 0
      ? navigableUnitIndices
      : Array.from({ length: unitCount }, (_, i) => i);

    const centers = [];
    for (const i of sourceIndices) {
      const center = this.getNavigationUnitCenter(i);
      if (!center) continue;
      centers.push({ index: i, ...center });
    }

    if (!centers.length) return 0;

    const edgeY = direction === 1
      ? Math.min(...centers.map(center => center.y))
      : Math.max(...centers.map(center => center.y));
    const avgHeight = centers.reduce((sum, center) => sum + center.height, 0) / centers.length;
    const edgeTolerance = Math.max(10, avgHeight * 0.7);

    const edgeUnits = centers.filter(center => Math.abs(center.y - edgeY) <= edgeTolerance);
    const pool = edgeUnits.length ? edgeUnits : centers;

    if (typeof preferredX === 'number') {
      pool.sort((a, b) => {
        const dxA = Math.abs(a.x - preferredX);
        const dxB = Math.abs(b.x - preferredX);
        if (dxA !== dxB) return dxA - dxB;
        if (direction === 1) return a.y - b.y;
        return b.y - a.y;
      });
      return pool[0].index;
    }

    pool.sort((a, b) => {
      if (direction === 1) {
        if (a.y !== b.y) return a.y - b.y;
        return a.x - b.x;
      }
      if (a.y !== b.y) return b.y - a.y;
      return a.x - b.x;
    });

    return pool[0].index;
  }

  findClosestNavigableUnitToPoint(targetX, targetY) {
    if (!Number.isFinite(targetX) || !Number.isFinite(targetY)) {
      return null;
    }

    const candidateIndices = this.getNavigableUnitIndices();
    const unitCount = this.getNavigationUnitCount();
    const sourceIndices = candidateIndices.length > 0
      ? candidateIndices
      : Array.from({ length: unitCount }, (_, i) => i);

    let bestIndex = null;
    let bestScore = Infinity;

    for (const index of sourceIndices) {
      const center = this.getNavigationUnitCenter(index);
      if (!center) continue;

      const score = Math.abs(center.y - targetY) * 4 + Math.abs(center.x - targetX);
      if (score < bestScore) {
        bestScore = score;
        bestIndex = index;
      }
    }

    return bestIndex;
  }

  restoreCursorFromSelectionSnapshot(snapshot = this.lastSelectionSnapshot) {
    const fallbackIndex = this.findFirstNavigableUnitIndex(1);
    if (!snapshot?.rect) {
      return fallbackIndex;
    }

    const block = this.textBlocks[this.currentBlockIndex];
    const blockRect = this.getBlockRectSnapshot(block);
    if (!blockRect) {
      return fallbackIndex;
    }

    const targetX = blockRect.left + blockRect.width * snapshot.relativeX;
    const targetY = blockRect.top + blockRect.height * snapshot.relativeY;
    const restoredIndex = this.findClosestNavigableUnitToPoint(targetX, targetY);

    return restoredIndex === null ? fallbackIndex : restoredIndex;
  }

  positionCursorAtCurrentUnit() {
    if (this.isUsingTokenNavigation()) {
      this.positionCursorAtToken();
    } else {
      this.positionCursorAtCharacter();
    }
  }
  
  // Convert character index to token index (for token mode navigation)
  charIndexToTokenIndex(charIndex) {
    if (!this.tokenMode || this.tokens.length === 0) {
      return charIndex;
    }

    let nearestTokenIndex = 0;
    let nearestDistance = Infinity;

    // Find the token that contains this character index
    for (let i = 0; i < this.tokens.length; i++) {
      const token = this.tokens[i];
      if (!token || typeof token.start !== 'number') continue;

      const tokenStart = token.start;
      const tokenEnd = typeof token.end === 'number'
        ? token.end
        : (typeof token.length === 'number' ? tokenStart + token.length : tokenStart + 1);

      if (tokenStart <= charIndex && charIndex < tokenEnd) {
        return i;
      }

      const distanceToRange = charIndex < tokenStart
        ? tokenStart - charIndex
        : charIndex >= tokenEnd
          ? charIndex - tokenEnd + 1
          : 0;

      if (distanceToRange < nearestDistance) {
        nearestDistance = distanceToRange;
        nearestTokenIndex = i;
      }
    }
    // If not found, return nearest token by character distance
    return nearestTokenIndex;
  }
  
  // ==================== Navigation Methods ====================

  dismissLookupForNavigation() {
    this.pendingJitenEntryPosition = null;
    this.clearPendingMineCandidate();

    if (this.lookupDismissTimer) {
      clearTimeout(this.lookupDismissTimer);
      this.lookupDismissTimer = null;
    }

    // When auto-confirm is enabled, allow navigation lookups to replace the popup directly.
    // Pre-hide clicks can race with the next lookup click and suppress it.
    if (this.config.autoConfirmSelection !== false) {
      this.lookupDismissToken += 1;
      return;
    }

    // Dismiss immediately, then once more shortly after to catch delayed popup creation.
    this.closeDictionaryPopups();

    const dismissToken = ++this.lookupDismissToken;
    this.lookupDismissTimer = setTimeout(() => {
      if (dismissToken !== this.lookupDismissToken) return;
      this.closeDictionaryPopups();
      this.lookupDismissTimer = null;
    }, 90);
  }
  
  navigateBlockUp(allowDirectBlockNavigation = true) {
    return this.navigateVertical(-1, allowDirectBlockNavigation);
  }

  navigateBlockDown(allowDirectBlockNavigation = true) {
    return this.navigateVertical(1, allowDirectBlockNavigation);
  }

  resumeConfiguredNavigation() {
    const anchor = this.getCurrentAnchorCharIndex();
    this.lineNavPrefersCharacters = false;
    this.currentCursorIndex = this.isUsingTokenNavigation()
      ? this.charIndexToTokenIndex(anchor)
      : Math.max(0, anchor);
  }

  finishNavigation(previousBlockIndex, previousAnchor, { entryOrigin } = {}) {
    const blockChanged = previousBlockIndex !== this.currentBlockIndex;
    const anchorChanged = previousAnchor !== this.getCurrentAnchorCharIndex();
    this.currentLineIndex = this.getLineIndexForCursor();
    if (!blockChanged && !anchorChanged) {
      // A character override may have returned to token mode at the same anchor.
      this.updateVisuals();
      return false;
    }

    this.dismissLookupForNavigation();
    // Resolve the new block's entry position after cancelling the old lookup:
    // first-new may schedule a fresh position while Reader parsing is pending.
    if (entryOrigin !== undefined) this.applyPreferredEntryPosition(entryOrigin);
    this.currentLineIndex = this.getLineIndexForCursor();
    this.updateVisuals();
    this.positionCursorAtCurrentUnit();
    this.autoConfirmSelection();
    this.notifyNavigationSelectionChanged(blockChanged);
    return true;
  }

  notifyNavigationSelectionChanged(blockChanged) {
    if (blockChanged && this.config.onBlockChange) {
      this.config.onBlockChange({
        blockIndex: this.currentBlockIndex,
        block: this.textBlocks[this.currentBlockIndex],
        totalBlocks: this.textBlocks.length,
      });
    }
    if (this.config.onCursorChange) {
      const isToken = this.isUsingTokenNavigation();
      const unit = this.getNavigationUnits()[this.currentCursorIndex];
      this.config.onCursorChange({
        cursorIndex: this.currentCursorIndex,
        character: isToken ? unit?.word : unit,
        totalCharacters: this.getNavigationUnitCount(),
        isToken,
      });
    }
  }

  findAdjacentSelectableBlockIndex(direction) {
    const count = this.textBlocks.length;
    for (let step = 1; step <= count; step++) {
      const index = ((this.currentBlockIndex + direction * step) % count + count) % count;
      if (this.blockHasSelectableCharacters(this.textBlocks[index])) return index;
    }
    return this.currentBlockIndex;
  }

  enterNavigationBlock(blockIndex) {
    this.currentBlockIndex = blockIndex;
    this.currentCursorIndex = 0;
    this.lineNavPrefersCharacters = false;
    this.refreshCharacters();
    this.currentCursorIndex = this.findFirstNavigableUnitIndex(1);
  }

  navigateVertical(direction, allowDirectBlockNavigation = true) {
    if (allowDirectBlockNavigation && this.navigateDirectBlock(direction)) return;
    if (!this.textBlocks.length) this.refreshTextBlocks();
    if (!this.textBlocks.length) return;

    const previousBlockIndex = this.currentBlockIndex;
    const previousAnchor = this.getCurrentAnchorCharIndex();
    const origin = this.getNavigationUnitCenter(this.currentCursorIndex);
    const targetX = origin?.x ?? null;
    this.resumeConfiguredNavigation();

    // Horizontal edges call with false: proceed directly to an adjacent block,
    // without revisiting a visual line in the block we just finished.
    let target = null;
    if (allowDirectBlockNavigation) {
      target = this.findAdjacentLineUnit(direction, targetX, previousAnchor);
      if (!target) {
        const index = this.findClosestVerticalUnit(direction);
        if (index !== null) target = { index, useCharacters: false };
      }
    }
    if (target) {
      this.lineNavPrefersCharacters = target.useCharacters;
      this.currentCursorIndex = target.index;
    } else {
      const nextBlockIndex = this.findAdjacentSelectableBlockIndex(direction);
      if (nextBlockIndex !== this.currentBlockIndex) {
        this.enterNavigationBlock(nextBlockIndex);
      } else {
        const edgeTarget = allowDirectBlockNavigation
          ? this.findLineEntryTarget(direction === 1 ? 0 : this.lines.length - 1, targetX)
          : null;
        if (edgeTarget) {
          this.lineNavPrefersCharacters = edgeTarget.useCharacters;
          this.currentCursorIndex = edgeTarget.index;
        } else {
          this.currentCursorIndex = allowDirectBlockNavigation
            ? this.findEdgeEntryUnit(direction, targetX)
            : this.findFirstNavigableUnitIndex(direction);
        }
      }
    }
    return this.finishNavigation(previousBlockIndex, previousAnchor,
      previousBlockIndex !== this.currentBlockIndex ? { entryOrigin: origin } : {});
  }
  
  findDirectionalBlockIndex(direction) {
    const currentRect = this.getBlockBoundingRect(this.textBlocks[this.currentBlockIndex]);
    if (!currentRect) return this.currentBlockIndex;
    const origin = { x: currentRect.left + currentRect.width / 2, y: currentRect.top + currentRect.height / 2 };
    let bestIndex = this.currentBlockIndex;
    let bestDistance = Infinity;
    this.textBlocks.forEach((block, index) => {
      if (index === this.currentBlockIndex || !this.blockHasSelectableCharacters(block)) return;
      const rect = this.getBlockBoundingRect(block);
      if (!rect) return;
      const dx = rect.left + rect.width / 2 - origin.x;
      const dy = rect.top + rect.height / 2 - origin.y;
      if (direction * dy <= 1) return;
      // Prefer blocks in the same column, without requiring strict alignment.
      const distance = dy * dy + dx * dx * 2;
      if (distance < bestDistance) {
        bestDistance = distance;
        bestIndex = index;
      }
    });
    return bestIndex;
  }

  navigateDirectBlock(direction) {
    if (!['blocks', 'spatial'].includes(this.config.verticalNavigation)) return false;
    if (!this.textBlocks.length) this.refreshTextBlocks();
    if (!this.textBlocks.length) return true;
    const nextIndex = this.config.verticalNavigation === 'spatial'
      ? this.findDirectionalBlockIndex(direction)
      : this.findAdjacentSelectableBlockIndex(direction);
    if (nextIndex === this.currentBlockIndex) return true;
    const previousBlockIndex = this.currentBlockIndex;
    const previousAnchor = this.getCurrentAnchorCharIndex();
    const origin = this.getNavigationUnitCenter(this.currentCursorIndex);
    this.enterNavigationBlock(nextIndex);
    this.finishNavigation(previousBlockIndex, previousAnchor, { entryOrigin: origin });
    return true;
  }

  getNavigationRepeatRate(heldMs) {
    const base = Math.max(1, Number(this.config.repeatRate) || 150);
    if (this.config.holdNavigation !== 'accelerate') return base;
    const progress = Math.max(0, Math.min(1, heldMs / 1200));
    return Math.round(base + (Math.min(base, 50) - base) * progress);
  }

  findHorizontalNavigationIndex(direction) {
    if (this.config.horizontalWrap !== 'line' && this.config.horizontalWrap !== 'block') {
      return this.findNextNavigableUnitIndex(this.currentCursorIndex, direction);
    }
    let indices = this.getNavigableUnitIndices();
    if (this.config.horizontalWrap === 'line') {
      const lineIndex = this.getLineIndexForCursor();
      indices = indices.filter(index => this.getLineIndexForCharIndex(
        this.isUsingTokenNavigation() ? this.tokens[index].start : index
      ) === lineIndex);
    }
    if (!indices.length) return this.currentCursorIndex;
    return (direction > 0
      ? indices.find(index => index > this.currentCursorIndex)
      : indices.slice().reverse().find(index => index < this.currentCursorIndex))
      ?? indices[direction > 0 ? 0 : indices.length - 1];
  }

  getJitenNavigationTargets() {
    const tokens = window.GsmJitenHighlight?.getNavigationTokens?.() || [];
    if (!tokens.length) return [];
    const tokensByLine = new Map();
    for (const token of tokens) {
      if (!tokensByLine.has(token.lineIndex)) tokensByLine.set(token.lineIndex, []);
      tokensByLine.get(token.lineIndex).push(token);
    }
    const targets = [];
    this.textBlocks.forEach((_block, blockIndex) => {
      const chars = this.getCharactersForNavigationBlock(blockIndex);
      const lines = new Map();
      chars.forEach((char, index) => {
        const lineId = char.dataset?.lineIndex;
        if (lineId === undefined) return;
        if (!lines.has(Number(lineId))) lines.set(Number(lineId), []);
        lines.get(Number(lineId)).push({ char, index });
      });
      for (const [lineIndex, entries] of lines) {
        // Jiten offsets are UTF-16 positions in the source line. Glyph boxes can
        // omit whitespace or contain a surrogate pair; map offsets explicitly.
        const compactText = entries.map(({ char }) => char.textContent || '').join('').replace(/\s/gu, '');
        const offsets = [];
        for (const { char, index } of entries) {
          const text = (char.textContent || '').replace(/\s/gu, '');
          for (let i = 0; i < text.length; i++) offsets.push(index);
        }
        for (const token of tokensByLine.get(lineIndex) || []) {
          if (token.text.replace(/\s/gu, '') !== compactText) continue;
          const start = token.text.slice(0, token.start).replace(/\s/gu, '').length;
          const end = token.text.slice(0, token.end).replace(/\s/gu, '').length;
          if (start >= end || offsets[start] === undefined || offsets[end - 1] === undefined) continue;
          targets.push({ ...token, blockIndex, charIndex: offsets[start], charEnd: offsets[end - 1] + 1 });
        }
      }
    });
    // Block grouping and DOM insertion can interleave source lines. Follow the
    // Reader's line/offset order, finishing each line before advancing to the next.
    return targets.sort((a, b) => a.lineIndex - b.lineIndex || a.start - b.start);
  }

  getCharactersForNavigationBlock(blockIndex) {
    if (blockIndex === this.currentBlockIndex) return this.characters;
    const block = this.textBlocks[blockIndex];
    const navBoxes = block.querySelectorAll('.nav-char-box');
    const boxes = navBoxes.length ? navBoxes : block.querySelectorAll('.text-box');
    return Array.from(boxes.length ? boxes : [block]).filter(box => this.isTextBoxSelectable(box));
  }

  navigateSentenceTarget(direction) {
    if (this.config.holdNavigation !== 'sentence') return false;
    const anchor = this.getCurrentAnchorCharIndex();
    const targets = [];
    this.textBlocks.forEach((_block, blockIndex) => {
      if (['line', 'block'].includes(this.config.horizontalWrap) && blockIndex !== this.currentBlockIndex) return;
      const chars = this.getCharactersForNavigationBlock(blockIndex);
      let sentenceStart = true;
      chars.forEach((char, charIndex) => {
        const text = char.textContent || '';
        const onCurrentLine = blockIndex === this.currentBlockIndex &&
          this.getLineIndexForCharIndex(charIndex) === this.getLineIndexForCursor();
        if (this.config.horizontalWrap === 'line' && !onCurrentLine) {
          sentenceStart = true;
          return;
        }
        if (sentenceStart && !this.isTextPunctuationLike(text)) {
          targets.push({ blockIndex, charIndex });
          sentenceStart = false;
        }
        const decimalPoint = text === '.' && /\d$/.test(chars[charIndex - 1]?.textContent || '') &&
          /^\d/.test(chars[charIndex + 1]?.textContent || '');
        if (/[。！？!?…\n.]/u.test(text) && !decimalPoint) sentenceStart = true;
      });
    });
    if (!targets.length) return false;
    if (direction < 0) targets.reverse();
    const target = targets.find(target => direction * (target.blockIndex - this.currentBlockIndex ||
      target.charIndex - anchor) > 0) || targets[0];
    return this.selectNavigationCharacterTarget(target);
  }

  navigateJitenWord(direction) {
    this.hideVirtualMouseCursorForDpadNavigation();
    return this.navigateJitenTarget(direction, 'new-or-i-plus-one');
  }

  navigateJitenTarget(direction, mode = this.config.holdNavigation) {
    if (!['new', 'new-or-i-plus-one', 'highlighted', 'status-change'].includes(mode)) return false;
    const anchor = this.getCurrentAnchorCharIndex();
    const lineIndex = Number(this.characters[anchor]?.dataset?.lineIndex);
    if (!Number.isInteger(lineIndex)) return false;
    let targets = this.getJitenNavigationTargets();
    const current = targets.find(target => target.blockIndex === this.currentBlockIndex &&
      target.lineIndex === lineIndex && anchor >= target.charIndex && anchor < target.charEnd);
    if (this.config.horizontalWrap === 'line' || this.config.horizontalWrap === 'block') {
      targets = targets.filter(target => target.blockIndex === this.currentBlockIndex &&
        (this.config.horizontalWrap !== 'line' ||
          this.getLineIndexForCharIndex(target.charIndex) === this.getLineIndexForCursor()));
    }
    const stateKey = target => target.states.slice().sort().join('|');
    targets = targets.filter(target => mode === 'new' ? target.states.includes('new') :
      mode === 'new-or-i-plus-one' ? target.states.includes('new') || target.iPlusOne :
      mode === 'highlighted' ? target.highlighted : !current || stateKey(target) !== stateKey(current));
    // No suitable data: ordinary navigation stays available without a network wait.
    if (!targets.length) return false;
    if (direction < 0) targets.reverse();
    const target = targets.find(target => direction * (target.lineIndex - lineIndex ||
      target.charIndex - anchor) > 0 && target !== current) || targets[0];
    return this.selectNavigationCharacterTarget(target);
  }

  selectNavigationCharacterTarget(target) {
    if (target.blockIndex === this.currentBlockIndex && target.charIndex === this.getCurrentAnchorCharIndex()) return true;
    const previousBlockIndex = this.currentBlockIndex;
    const previousAnchor = this.getCurrentAnchorCharIndex();
    if (target.blockIndex !== this.currentBlockIndex) {
      this.currentBlockIndex = target.blockIndex;
      this.currentCursorIndex = 0;
      this.refreshCharacters();
    }
    // Reader and tokenizer word boundaries may differ. Land at the exact Reader
    // character; the next ordinary tap restores the user's token/character mode.
    this.lineNavPrefersCharacters = true;
    this.currentCursorIndex = target.charIndex;
    this.finishNavigation(previousBlockIndex, previousAnchor);
    return true;
  }

  restoreDeactivatedSelection() {
    const selection = this.deactivatedSelection;
    this.deactivatedSelection = null;
    if (this.config.initialPosition !== 'first-new' || !selection ||
      selection.blockIndex !== this.currentBlockIndex ||
      selection.text !== this.getBlockText(this.currentBlockIndex, true) ||
      selection.charIndex < 0 || selection.charIndex >= this.characters.length) {
      return false;
    }

    // Preserve the exact anchor even if token boundaries changed while inactive.
    // Ordinary navigation restores the configured character/token mode on its next tap.
    this.lineNavPrefersCharacters = true;
    this.currentCursorIndex = selection.charIndex;
    this.currentLineIndex = this.getLineIndexForCursor();
    this.syncVirtualMouseToCurrentSelection();
    return true;
  }

  applyPreferredEntryPosition(origin = null) {
    this.pendingJitenEntryPosition = null;
    const mode = this.config.initialPosition;
    if (!['start', 'middle', 'first-new', 'nearest'].includes(mode)) return;
    if (mode === 'nearest' && !origin) return;
    this.lineNavPrefersCharacters = false;
    const indices = this.getNavigableUnitIndices();
    this.currentCursorIndex = indices[mode === 'middle' ? Math.floor(indices.length / 2) : 0] ?? 0;
    if (mode === 'nearest') {
      this.currentCursorIndex = this.findClosestNavigableUnitToPoint(origin.x, origin.y) ?? this.currentCursorIndex;
    }
    if (mode === 'first-new') {
      const target = this.getJitenNavigationTargets().find(target =>
        target.blockIndex === this.currentBlockIndex && target.states.includes('new'));
      if (target) {
        this.lineNavPrefersCharacters = true;
        this.currentCursorIndex = target.charIndex;
      } else if (this.isActive && window.GsmJitenHighlight?.isParsePending?.()) {
        this.pendingJitenEntryPosition = {
          blockIndex: this.currentBlockIndex,
          text: this.getBlockText(this.currentBlockIndex, true),
          charIndex: this.getCurrentAnchorCharIndex(),
        };
      }
    }
    this.currentLineIndex = this.getLineIndexForCursor();
    this.syncVirtualMouseToCurrentSelection();
  }

  retryPendingJitenEntryPosition() {
    const pending = this.pendingJitenEntryPosition;
    if (!pending || !this.isActive || !this.isOverlayReady()) return;
    if (pending.blockIndex !== this.currentBlockIndex ||
      pending.text !== this.getBlockText(this.currentBlockIndex, true) ||
      pending.charIndex !== this.getCurrentAnchorCharIndex() ||
      this.config.initialPosition !== 'first-new') {
      this.pendingJitenEntryPosition = null;
      return;
    }
    if (window.GsmJitenHighlight?.isParsePending?.()) return;

    this.pendingJitenEntryPosition = null;
    const target = this.getJitenNavigationTargets().find(target =>
      target.blockIndex === this.currentBlockIndex && target.states.includes('new'));
    if (target) this.selectNavigationCharacterTarget(target);
  }

  navigateCursorLeft(isRepeat = false) {
    return this.navigateHorizontal(-1, isRepeat);
  }
  
  navigateCursorRight(isRepeat = false) {
    return this.navigateHorizontal(1, isRepeat);
  }

  navigateHorizontal(direction, isRepeat = false) {
    if (isRepeat && this.navigateSentenceTarget(direction)) return;
    if (isRepeat && this.navigateJitenTarget(direction)) return;
    const previousBlockIndex = this.currentBlockIndex;
    const previousAnchor = this.getCurrentAnchorCharIndex();
    this.resumeConfiguredNavigation();
    const unitCount = this.getNavigationUnitCount();
    if (unitCount === 0) return;

    let nextNavigableIndex = this.findHorizontalNavigationIndex(direction);
    if (nextNavigableIndex === null) {
      if (this.textBlocks.length === 1) {
        nextNavigableIndex = this.findFirstNavigableUnitIndex(direction);
      } else {
        return direction < 0 ? this.navigateBlockUp(false) : this.navigateBlockDown(false);
      }
    }
    this.currentCursorIndex = nextNavigableIndex;
    return this.finishNavigation(previousBlockIndex, previousAnchor);
  }

  // ==================== Cursor Positioning for Dictionary Lookups ====================

  syncVirtualMouseToCurrentSelection() {
    if (!this.virtualMouse || !Array.isArray(this.characters) || this.characters.length === 0) {
      if (this.virtualMouse) {
        this.virtualMouse.initialized = false;
        this.virtualMouse.movedByAnalog = false;
        this.virtualMouse.lastMoveTime = 0;
        this.virtualMouse.lastUpdateTime = 0;
      }
      return false;
    }

    const lookupTarget = this.getTargetCharForLookup();
    if (!lookupTarget.targetChar) {
      this.virtualMouse.initialized = false;
      this.virtualMouse.movedByAnalog = false;
      this.virtualMouse.lastMoveTime = 0;
      this.virtualMouse.lastUpdateTime = 0;
      return false;
    }

    this.virtualMouse.movedByAnalog = false;
    this.virtualMouse.lastMoveTime = 0;
    this.virtualMouse.lastUpdateTime = 0;
    this.setVirtualMousePosition(lookupTarget.centerX, lookupTarget.centerY, false);
    return true;
  }

  initializeVirtualMousePosition(force = false) {
    if (this.virtualMouse.initialized && !force) return;

    let x = Math.max(1, window.innerWidth || 1) / 2;
    let y = Math.max(1, window.innerHeight || 1) / 2;

    const lookupTarget = this.getTargetCharForLookup();
    if (lookupTarget.targetChar) {
      x = lookupTarget.centerX;
      y = lookupTarget.centerY;
    }

    this.setVirtualMousePosition(x, y, false);
  }

  getVirtualMouseConstraintRects() {
    if ((!Array.isArray(this.textBlocks) || this.textBlocks.length === 0) && typeof this.refreshTextBlocks === 'function') {
      this.refreshTextBlocks();
    }

    const rects = [];
    (Array.isArray(this.textBlocks) ? this.textBlocks : []).forEach((block, index) => {
      if (!block || !block.isConnected) return;
      if (typeof this.blockHasSelectableCharacters === 'function' && !this.blockHasSelectableCharacters(block)) return;

      const rawRect = this.getBlockBoundingRect(block);
      if (!rawRect) return;

      const left = Number.isFinite(rawRect.left) ? rawRect.left : 0;
      const top = Number.isFinite(rawRect.top) ? rawRect.top : 0;
      const width = Number.isFinite(rawRect.width)
        ? Math.max(0, rawRect.width)
        : Math.max(0, (Number.isFinite(rawRect.right) ? rawRect.right : left) - left);
      const height = Number.isFinite(rawRect.height)
        ? Math.max(0, rawRect.height)
        : Math.max(0, (Number.isFinite(rawRect.bottom) ? rawRect.bottom : top) - top);
      const right = Number.isFinite(rawRect.right) ? rawRect.right : left + width;
      const bottom = Number.isFinite(rawRect.bottom) ? rawRect.bottom : top + height;

      if (width <= 0 || height <= 0 || right <= left || bottom <= top) return;

      rects.push({
        block,
        index,
        left,
        top,
        right,
        bottom,
        width,
        height,
      });
    });

    return rects;
  }

  isPointInRect(x, y, rect) {
    return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
  }

  clampPointToRect(x, y, rect) {
    return {
      x: Math.max(rect.left, Math.min(x, rect.right)),
      y: Math.max(rect.top, Math.min(y, rect.bottom)),
    };
  }

  constrainVirtualMousePointToBlocks(x, y) {
    const rects = this.getVirtualMouseConstraintRects();
    if (rects.length === 0) {
      return { x, y, block: null, blockIndex: -1, constrained: false };
    }

    // Only physically contain the cursor when there is a single block. With
    // multiple blocks the cursor must roam freely across the whole layout;
    // clamping to the nearest block here would otherwise snap every analog
    // step back onto the current block and prevent crossing into neighbors.
    if (rects.length > 1) {
      const containingRect = rects.find(rect => this.isPointInRect(x, y, rect));
      return containingRect
        ? { x, y, block: containingRect.block, blockIndex: containingRect.index, constrained: false }
        : { x, y, block: null, blockIndex: -1, constrained: false };
    }

    const currentRect = rects.find(rect => rect.index === this.currentBlockIndex && this.isPointInRect(x, y, rect));
    if (currentRect) {
      return { x, y, block: currentRect.block, blockIndex: currentRect.index, constrained: false };
    }

    const containingRect = rects.find(rect => this.isPointInRect(x, y, rect));
    if (containingRect) {
      return { x, y, block: containingRect.block, blockIndex: containingRect.index, constrained: false };
    }

    let best = null;
    for (const rect of rects) {
      const point = this.clampPointToRect(x, y, rect);
      const dx = point.x - x;
      const dy = point.y - y;
      const score = (dx * dx) + (dy * dy);
      const isCurrentBlock = rect.index === this.currentBlockIndex;

      if (
        !best ||
        score < best.score ||
        (score === best.score && isCurrentBlock && best.blockIndex !== this.currentBlockIndex)
      ) {
        best = {
          ...point,
          block: rect.block,
          blockIndex: rect.index,
          score,
        };
      }
    }

    return best
      ? { x: best.x, y: best.y, block: best.block, blockIndex: best.blockIndex, constrained: true }
      : { x, y, block: null, blockIndex: -1, constrained: false };
  }

  setVirtualMousePosition(x, y, dispatchMove = false) {
    const viewportWidth = Math.max(1, window.innerWidth || document.documentElement?.clientWidth || 1);
    const viewportHeight = Math.max(1, window.innerHeight || document.documentElement?.clientHeight || 1);
    let clampedX = Math.min(viewportWidth - 1, Math.max(0, Number(x) || 0));
    let clampedY = Math.min(viewportHeight - 1, Math.max(0, Number(y) || 0));
    const constrainedPoint = dispatchMove
      ? this.constrainVirtualMousePointToBlocks(clampedX, clampedY)
      : null;

    if (constrainedPoint) {
      clampedX = Math.min(viewportWidth - 1, Math.max(0, constrainedPoint.x));
      clampedY = Math.min(viewportHeight - 1, Math.max(0, constrainedPoint.y));
    }

    this.virtualMouse.x = clampedX;
    this.virtualMouse.y = clampedY;
    this.virtualMouse.initialized = true;
    this.updateVirtualMouseCursor();

    if (!dispatchMove) return;

    const targetElement = typeof document.elementFromPoint === 'function'
      ? document.elementFromPoint(clampedX, clampedY)
      : null;
    let sourceElement = targetElement;
    if (constrainedPoint?.block && (!targetElement || this.getBlockIndexForElement(targetElement) < 0)) {
      sourceElement = constrainedPoint.block;
    }

    if (sourceElement) {
      // Autoconfirm performs the dictionary lookup directly from the selected
      // text source. Do not also feed the position into the reader's hover
      // scanner: an intermediate empty hover result can hide the popup while
      // the virtual cursor is still inside the current token.
      this.syncSelectionFromVirtualMouse(sourceElement);
    }
  }

  updateVirtualMouseCursor() {
    if (!this.virtualMouseCursor) return;
    if (this.config.getQuickActions?.()?.isOpen || !this.isNavigationActive() || !this.virtualMouse.initialized || !this.virtualMouse.movedByAnalog) {
      this.virtualMouseCursor.style.display = 'none';
      return;
    }

    const size = 12;
    this.virtualMouseCursor.style.display = 'block';
    this.virtualMouseCursor.style.left = `${this.virtualMouse.x - size / 2}px`;
    this.virtualMouseCursor.style.top = `${this.virtualMouse.y - size / 2}px`;
  }

  isVirtualMouseLookupPreferred() {
    if (!this.virtualMouse.initialized || !this.virtualMouse.movedByAnalog) return false;
    const elapsed = Date.now() - (this.virtualMouse.lastMoveTime || 0);
    return elapsed >= 0 && elapsed <= 2500;
  }

  getLookupTargetFromVirtualMouse() {
    if (!this.virtualMouse.initialized) {
      return { targetChar: null };
    }

    const targetElement = document.elementFromPoint(this.virtualMouse.x, this.virtualMouse.y);
    if (!targetElement) {
      return { targetChar: null };
    }

    let targetChar = targetElement.closest?.('.text-box') || targetElement;
    if (!targetChar || typeof targetChar.getBoundingClientRect !== 'function') {
      return { targetChar: null };
    }

    let targetIndex = this.characters.indexOf(targetChar);
    let label = targetIndex >= 0
      ? `virtual mouse char ${targetIndex}`
      : 'virtual mouse target';

    // In token mode, always target the start character of the token.
    if (this.isUsingTokenNavigation() && targetIndex >= 0) {
      const tokenIndex = this.charIndexToTokenIndex(targetIndex);
      const token = this.tokens[tokenIndex];
      if (token && typeof token.start === 'number' && token.start >= 0 && token.start < this.characters.length) {
        targetIndex = token.start;
        targetChar = this.characters[targetIndex];
        label = `virtual mouse token '${token.word || ''}' (char ${targetIndex})`;
      }
    }

    const rect = targetChar.getBoundingClientRect();
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;
    const anchorKey = targetIndex >= 0
      ? `${this.currentBlockIndex}:${targetIndex}`
      : `mouse:${Math.round(centerX)}:${Math.round(centerY)}`;

    return {
      targetChar,
      centerX,
      centerY,
      label,
      targetIndex,
      anchorKey,
    };
  }

  getCurrentSelectionAnchorKey() {
    const lookup = this.getTargetCharForLookup();
    return lookup && lookup.anchorKey ? lookup.anchorKey : null;
  }

  scheduleHideDictionaryAfterLeavingAnchor(previousAnchorKey) {
    if (!previousAnchorKey) return;

    // With autoconfirm enabled, the next lookup replaces the current popup
    // directly. A delayed hide from the previous anchor would close that new
    // popup, especially when analog hit-testing briefly crosses a boundary.
    if (this.config.autoConfirmSelection !== false) {
      this.navigationAwayHideToken += 1;
      if (this.navigationAwayHideTimer) {
        clearTimeout(this.navigationAwayHideTimer);
        this.navigationAwayHideTimer = null;
      }
      return;
    }

    const delay = Math.max(40, Number(this.config.navigationHideDelay) || 200);
    const token = ++this.navigationAwayHideToken;
    if (this.navigationAwayHideTimer) {
      clearTimeout(this.navigationAwayHideTimer);
    }

    this.navigationAwayHideTimer = setTimeout(() => {
      if (token !== this.navigationAwayHideToken) return;
      this.navigationAwayHideTimer = null;

      const currentAnchorKey = this.getCurrentSelectionAnchorKey();
      if (currentAnchorKey === previousAnchorKey) return;

      // Aggressive behavior: if we've moved off the last lookup text, force hide.
      this.closeDictionaryPopups();
    }, delay);
  }

  getBlockIndexForElement(element) {
    if (!element || !this.textBlocks.length) return -1;

    const blockContainer = element.closest?.('.text-block-container');
    if (blockContainer) {
      const containerIndex = this.textBlocks.indexOf(blockContainer);
      if (containerIndex >= 0) return containerIndex;
    }

    const directTextBox = element.closest?.('.text-box');
    if (directTextBox) {
      const directIndex = this.textBlocks.indexOf(directTextBox);
      if (directIndex >= 0) return directIndex;
    }

    for (let i = 0; i < this.textBlocks.length; i++) {
      const block = this.textBlocks[i];
      if (!block || !block.isConnected) continue;
      if (block === element) return i;
      if (typeof block.contains === 'function' && block.contains(element)) {
        return i;
      }
    }
    return -1;
  }

  getCharacterIndexFromPoint(x, y, sourceElement = null) {
    if (!this.characters.length) return -1;

    const sourceChar = sourceElement?.closest?.('.text-box');
    if (sourceChar) {
      const sourceIndex = this.characters.indexOf(sourceChar);
      if (sourceIndex >= 0) return sourceIndex;
    }

    let nearestIndex = -1;
    let nearestDistance = Infinity;

    for (let i = 0; i < this.characters.length; i++) {
      const char = this.characters[i];
      if (!char || !char.isConnected) continue;
      const rect = char.getBoundingClientRect();
      if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
        return i;
      }

      const clampedX = Math.max(rect.left, Math.min(x, rect.right));
      const clampedY = Math.max(rect.top, Math.min(y, rect.bottom));
      const dx = clampedX - x;
      const dy = clampedY - y;
      const distanceSq = (dx * dx) + (dy * dy);
      if (distanceSq < nearestDistance) {
        nearestDistance = distanceSq;
        nearestIndex = i;
      }
    }

    return nearestIndex;
  }

  syncSelectionFromVirtualMouse(sourceElement = null, options = {}) {
    if (!this.isNavigationActive() || !this.virtualMouse.initialized) return false;
    const lastLookupAnchorKey = this.lastLookupAnchorKey;

    if (!this.textBlocks.length) {
      this.refreshTextBlocks();
      if (!this.textBlocks.length) return false;
    }

    const x = this.virtualMouse.x;
    const y = this.virtualMouse.y;
    const element = sourceElement || document.elementFromPoint(x, y);
    if (!element) return false;

    let blockIndex = this.getBlockIndexForElement(element);
    if (blockIndex < 0) {
      // DOM may have transitioned (e.g. multi-block -> single-block) while cached block list is stale.
      this.refreshTextBlocks();
      blockIndex = this.getBlockIndexForElement(element);
    }
    if (blockIndex < 0) return false;

    const blockChanged = blockIndex !== this.currentBlockIndex;
    if (blockChanged) {
      this.currentBlockIndex = blockIndex;
      this.currentCursorIndex = 0;
      this.currentLineIndex = 0;
      this.lineNavPrefersCharacters = false;
      this.refreshCharacters();
    } else if (!this.ensureCurrentBlockConnected()) {
      this.refreshCharacters();
    }

    if (!this.characters.length) return false;

    const charIndex = this.getCharacterIndexFromPoint(x, y, element);
    if (charIndex < 0) return false;

    let nextCursorIndex = charIndex;
    if (this.isUsingTokenNavigation()) {
      nextCursorIndex = this.charIndexToTokenIndex(charIndex);
    }

    const unitCount = this.getNavigationUnitCount();
    if (unitCount <= 0) return false;
    nextCursorIndex = Math.max(0, Math.min(nextCursorIndex, unitCount - 1));

    const cursorChanged = nextCursorIndex !== this.currentCursorIndex;
    if (!blockChanged && !cursorChanged) return false;

    this.currentCursorIndex = nextCursorIndex;
    this.currentLineIndex = this.getLineIndexForCursor();
    this.updateVisuals();
    const currentAnchorKey = this.getCurrentSelectionAnchorKey();
    if (lastLookupAnchorKey && currentAnchorKey && currentAnchorKey !== lastLookupAnchorKey) {
      this.scheduleHideDictionaryAfterLeavingAnchor(lastLookupAnchorKey);
    } else {
      this.navigationAwayHideToken += 1;
      if (this.navigationAwayHideTimer) {
        clearTimeout(this.navigationAwayHideTimer);
        this.navigationAwayHideTimer = null;
      }
    }
    if (options.autoConfirm !== false) {
      this.autoConfirmSelection();
    }

    this.notifyNavigationSelectionChanged(blockChanged);
    return true;
  }
  
  positionCursorAtCharacter() {
    if (this.characters.length === 0 || this.currentCursorIndex < 0) {
      return;
    }
    if (!this.ensureCurrentBlockConnected()) return;
    
    const character = this.characters[this.currentCursorIndex];
    if (!character || !character.isConnected) return;
    
    const rect = character.getBoundingClientRect();
    
    // Calculate center of the character
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;
    this.setVirtualMousePosition(centerX, centerY, false);
    
    // Notify overlay listeners without generating mouse input. Yomitan lookup is
    // initiated directly from autoConfirmSelection/confirmSelection.
    window.dispatchEvent(new CustomEvent('gsm-gamepad-cursor-position', {
      detail: {
        x: centerX,
        y: centerY,
        character: character.textContent,
        element: character,
        blockIndex: this.currentBlockIndex,
        cursorIndex: this.currentCursorIndex,
      }
    }));
  }
  
  positionCursorAtToken() {
    // Position cursor at the first character of the current token
    if (this.tokens.length === 0 || this.currentCursorIndex < 0) {
      return;
    }
    if (!this.ensureCurrentBlockConnected()) return;
    
    const token = this.tokens[this.currentCursorIndex];
    if (!token) return;
    
    // Find the first character element that corresponds to this token
    const startCharIndex = token.start;
    
    if (startCharIndex >= 0 && startCharIndex < this.characters.length) {
      const character = this.characters[startCharIndex];
      if (!character || !character.isConnected) return;
      
      const rect = character.getBoundingClientRect();
      
      // Calculate center of the first character of the token
      const centerX = rect.left + rect.width / 2;
      const centerY = rect.top + rect.height / 2;
      this.setVirtualMousePosition(centerX, centerY, false);
      
      // Notify overlay listeners without generating mouse input. Yomitan lookup
      // is initiated directly from autoConfirmSelection/confirmSelection.
      window.dispatchEvent(new CustomEvent('gsm-gamepad-cursor-position', {
        detail: {
          x: centerX,
          y: centerY,
          character: character.textContent,
          element: character,
          blockIndex: this.currentBlockIndex,
          cursorIndex: this.currentCursorIndex,
          token: token,
          isToken: true,
        }
      }));
      
      console.log(`[GamepadHandler] Positioned cursor at token "${token.word}" (chars ${token.start}-${token.end})`);
    } else {
      // Fallback to character positioning
      this.positionCursorAtCharacter();
    }
  }
  
  simulateMousePosition(x, y, targetElement) {
    // Create a mousemove event at the target position
    // This helps Yomitan (which uses cursor position scanning) to find the text
    
    const mouseEvent = new MouseEvent('mousemove', {
      bubbles: true,
      cancelable: true,
      clientX: x,
      clientY: y,
      view: window,
    });
    
    // Dispatch on the target element first
    if (targetElement) {
      targetElement.dispatchEvent(mouseEvent);
    }
    
    // Also dispatch on document for global listeners
    document.dispatchEvent(mouseEvent);
    
    // For Yomitan specifically, we may need to also trigger mouseenter
    if (targetElement) {
      const enterEvent = new MouseEvent('mouseenter', {
        bubbles: true,
        cancelable: true,
        clientX: x,
        clientY: y,
        view: window,
      });
      targetElement.dispatchEvent(enterEvent);
    }
  }
  
  clearCursorPosition() {
    // Dispatch a mouseleave to clear any active Yomitan scan
    const mouseEvent = new MouseEvent('mouseleave', {
      bubbles: true,
      cancelable: true,
      view: window,
    });
    document.dispatchEvent(mouseEvent);
  }
  
  // ==================== Confirm/Cancel Actions ====================
  
  simulateKeyboardShortcut(key, modifiers = {}) {
    // Create keyboard events that will be picked up by Yomitan
    const eventOptions = {
      bubbles: true,
      cancelable: true,
      key: key,
      code: `Key${key.toUpperCase()}`,
      altKey: modifiers.alt || false,
      ctrlKey: modifiers.ctrl || false,
      shiftKey: modifiers.shift || false,
      metaKey: modifiers.meta || false,
      view: window
    };
    
    // Fire keydown event
    const keydownEvent = new KeyboardEvent('keydown', eventOptions);
    document.dispatchEvent(keydownEvent);
    
    // Fire keyup event after a short delay
    setTimeout(() => {
      const keyupEvent = new KeyboardEvent('keyup', eventOptions);
      document.dispatchEvent(keyupEvent);
    }, 50);
    
    console.log(`[GamepadHandler] Simulated keyboard shortcut: ${modifiers.alt ? 'Alt+' : ''}${modifiers.ctrl ? 'Ctrl+' : ''}${modifiers.shift ? 'Shift+' : ''}${key}`);
  }
  
  confirmSelection() {
    this.pendingJitenEntryPosition = null;
    if (this.pendingNavigationActivation || !this.isOverlayReady()) return;
    if (this.confirmDictionaryPopupActionSelection()) {
      console.log('[GamepadHandler] Confirm routed to selected dictionary popup action');
      return;
    }

    const lookupInfo = this.getLookupInfoForConfirm();

    const { targetChar, centerX, centerY, label, anchorKey } = lookupInfo;
    if (!targetChar) return;
    
    // Second confirm mines only if popup is still open and cursor/target hasn't changed.
    if (this.canMineFromCurrentConfirm({ anchorKey })) {
      console.log('[GamepadHandler] Confirm pressed again on active popup target - triggering mining');
      this.triggerMining();
      this.clearPendingMineCandidate();
      return;
    }
    
    // First press - perform normal lookup
    console.log(`Confirming selection at ${label}: ${targetChar.textContent}`);

    this.triggerDictionaryLookup(lookupInfo);
    this.rememberActiveLookup(lookupInfo);
    this.lastLookupAnchorKey = anchorKey || null;
    
    if (this.config.onConfirm) {
      this.config.onConfirm({
        character: targetChar.textContent,
        element: targetChar,
        position: { x: centerX, y: centerY },
      });
    }
    
    // Arm mining for a second confirm on this exact target while popup remains visible.
    this.setPendingMineCandidate({ anchorKey });
    
    console.log(`[GamepadHandler] Confirmed selection at ${label}: ${targetChar.textContent}`);
  }
  
  autoConfirmSelection() {
    // Automatically trigger dictionary lookup when cursor moves
    if (this.config.getQuickActions?.()?.isOpen) return;
    if (this.config.autoConfirmSelection === false) return;
    if (this.pendingNavigationActivation || !this.isOverlayReady()) return;
    
    this.clearPendingMineCandidate();
    
    const result = this.getLookupInfoForConfirm();
    if (!result.targetChar) return;

    this.triggerDictionaryLookup(result);
    this.rememberActiveLookup(result);
    this.lastLookupAnchorKey = result.anchorKey || null;
    
    console.log(`[GamepadHandler] Auto-confirmed selection at ${result.label}: ${result.targetChar.textContent}`);
  }

  getLookupInfoForConfirm() {
    let lookupInfo = this.isUsingTokenNavigation()
      ? this.getTargetCharForLookup()
      : (
        this.isVirtualMouseLookupPreferred()
          ? this.getLookupTargetFromVirtualMouse()
          : { targetChar: null }
      );

    if (!lookupInfo.targetChar && this.characters.length > 0 && this.currentCursorIndex >= 0) {
      lookupInfo = this.getTargetCharForLookup();
    }

    return lookupInfo;
  }

  rememberActiveLookup({ targetChar }) {
    this.activeLookup = { targetChar, text: this.getBlockText(this.currentBlockIndex, true) };
  }

  refreshActiveLookup() {
    if (!this.activeLookup || this.destroyed || !this.isActive) return;
    const { targetChar } = this.getLookupInfoForConfirm();
    if (!targetChar || !this.isOverlayReady()) {
      this.closeDictionaryPopups();
      return;
    }
    if (targetChar === this.activeLookup.targetChar &&
      this.getBlockText(this.currentBlockIndex, true) === this.activeLookup.text) return;

    // OCR retries/regrouping can replace the selected node while the reader is
    // still searching it. Replace that request directly; a hide would race the
    // new lookup and invalidate its result in Yomitan.
    if (this.config.autoConfirmSelection !== false) this.autoConfirmSelection();
    else this.closeDictionaryPopups();
  }

  triggerDictionaryLookup(lookupInfo) {
    const { targetChar, centerX, centerY } = lookupInfo;
    if (!targetChar) return;
    const targetAttribute = this.getDictionaryNavigation().targetAttribute;

    let targetId = null;
    if (typeof targetChar.setAttribute === 'function') {
      targetId = `${Date.now().toString(36)}-${++this.dictionaryLookupTargetSequence}`;
      targetChar.setAttribute(targetAttribute, targetId);

      // The reader bridge removes the marker as soon as it resolves the target.
      // Clean it up here as well when the reader is disabled or still starting.
      setTimeout(() => {
        if (targetChar.getAttribute?.(targetAttribute) === targetId) {
          targetChar.removeAttribute(targetAttribute);
        }
      }, 1000);
    }

    this.sendDictionaryControlMessage('lookup-point', {
      targetId,
      x: centerX,
      y: centerY,
    });
  }

  getTargetCharForLookup() {
    // In token mode, look up the first character of the current token.
    let targetIndex = this.currentCursorIndex;
    let label = 'character index';
    if (this.isUsingTokenNavigation() && this.currentCursorIndex < this.tokens.length) {
      const token = this.tokens[this.currentCursorIndex];
      if (token && typeof token.start === 'number') {
        targetIndex = token.start;
        label = `token '${token.word}' (char ${token.start})`;
      }
    }
    
    if (targetIndex < 0 || targetIndex >= this.characters.length) {
      return { targetChar: null };
    }
    
    const targetChar = this.characters[targetIndex];
    if (!targetChar) return { targetChar: null };
    
    const rect = targetChar.getBoundingClientRect();
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;
    const anchorKey = `${this.currentBlockIndex}:${targetIndex}`;
    
    return { targetChar, centerX, centerY, label, targetIndex, anchorKey };
  }

  clearPendingMineCandidate() {
    this.pendingMineCandidate = null;
  }

  setPendingMineCandidate(lookupInfo) {
    this.pendingMineCandidate = {
      anchorKey: lookupInfo.anchorKey,
      blockIndex: this.currentBlockIndex,
      cursorIndex: this.currentCursorIndex,
    };
  }

  canMineFromCurrentConfirm(lookupInfo) {
    const pending = this.pendingMineCandidate;
    if (!pending || !this.dictionaryPopupVisible) return false;

    return (
      pending.anchorKey === lookupInfo.anchorKey &&
      pending.blockIndex === this.currentBlockIndex &&
      pending.cursorIndex === this.currentCursorIndex
    );
  }

  triggerMining() {
    this.getDictionaryNavigation().mine();
  }
  
  cancelSelection() {
    this.clearPendingMineCandidate();
    
    // Dismiss dictionary popup but keep navigation mode intact.
    // In toggle mode, exiting navigation should only happen via toggle button.
    this.closeDictionaryPopups();
    
    if (this.config.onCancel) {
      this.config.onCancel();
    }
    
    console.log('[GamepadHandler] Selection cancelled');
  }
  
  // ==================== Visual Feedback ====================
  
  createVisualElements() {
    // Create block highlight
    this.blockHighlight = document.createElement('div');
    this.blockHighlight.id = 'gamepad-block-highlight';
    this.blockHighlight.style.cssText = `
      position: fixed;
      pointer-events: none;
      border: 3px solid ${this.config.highlightColor};
      border-radius: 4px;
      background: transparent;
      z-index: 10003;
      display: none;
      transition: all 0.15s ease-out;
      box-shadow: 0 0 10px ${this.config.highlightColor};
    `;
    document.body.appendChild(this.blockHighlight);
    
    // Create cursor highlight
    this.cursorHighlight = document.createElement('div');
    this.cursorHighlight.id = 'gamepad-cursor-highlight';
    this.cursorHighlight.style.cssText = `
      position: fixed;
      pointer-events: none;
      border: 2px solid ${this.config.cursorColor};
      background: ${this.config.cursorColor.replace('0.8', '0.2')};
      z-index: 10004;
      display: none;
      transition: all 0.1s ease-out;
      box-shadow: 0 0 8px ${this.config.cursorColor};
    `;
    document.body.appendChild(this.cursorHighlight);

    // Create virtual mouse cursor (left stick mouse emulation)
    this.virtualMouseCursor = document.createElement('div');
    this.virtualMouseCursor.id = 'gamepad-virtual-mouse-cursor';
    this.virtualMouseCursor.style.cssText = `
      position: fixed;
      width: 12px;
      height: 12px;
      border-radius: 50%;
      border: 2px solid rgba(255, 255, 255, 0.95);
      background: rgba(255, 80, 80, 0.9);
      box-shadow: 0 0 10px rgba(255, 80, 80, 0.65);
      pointer-events: none;
      z-index: 10006;
      display: none;
      transform: translateZ(0);
    `;
    document.body.appendChild(this.virtualMouseCursor);
    
    // Create mode indicator
    this.modeIndicator = document.createElement('div');
    this.modeIndicator.id = 'gamepad-mode-indicator';
    this.modeIndicator.setAttribute('aria-hidden', 'true');
    this.modeIndicator.style.cssText = `
      position: fixed;
      top: 60px;
      left: 15px;
      padding: 8px 16px;
      background: rgba(0, 0, 0, 0.85);
      color: ${this.config.highlightColor};
      border: 2px solid ${this.config.highlightColor};
      border-radius: 8px;
      font-size: 14px;
      font-weight: bold;
      z-index: 10005;
      display: none;
      pointer-events: none;
      box-shadow: 0 0 15px rgba(0, 255, 136, 0.3);
    `;
    this.setGeneratedText(this.modeIndicator, '🎮 Controller Mode');
    document.body.appendChild(this.modeIndicator);
  }

  setGeneratedText(element, text) {
    if (element) {
      element.dataset.text = text;
    }
  }

  createCursorSegmentHighlight() {
    const segment = document.createElement('div');
    segment.className = 'gamepad-cursor-highlight-segment';
    segment.style.cssText = `
      position: fixed;
      pointer-events: none;
      border: 2px solid ${this.config.cursorColor};
      background: ${this.config.cursorColor.replace('0.8', '0.2')};
      z-index: 10004;
      display: none;
      transition: all 0.1s ease-out;
      box-shadow: 0 0 8px ${this.config.cursorColor};
    `;
    document.body.appendChild(segment);
    this.cursorSegmentHighlights.push(segment);
    return segment;
  }

  ensureCursorSegmentHighlightCount(count) {
    while (this.cursorSegmentHighlights.length < count) {
      this.createCursorSegmentHighlight();
    }
  }

  hideCursorSegmentHighlights() {
    this.cursorSegmentHighlights.forEach(segment => {
      segment.style.display = 'none';
    });
  }

  removeCursorSegmentHighlights() {
    this.cursorSegmentHighlights.forEach(segment => {
      if (segment && segment.parentNode) {
        segment.remove();
      }
    });
    this.cursorSegmentHighlights = [];
  }

  applyHighlightRect(highlight, rect) {
    highlight.style.display = 'block';
    highlight.style.left = `${rect.left - 2}px`;
    highlight.style.top = `${rect.top - 2}px`;
    highlight.style.width = `${rect.width + 4}px`;
    highlight.style.height = `${rect.height + 4}px`;
  }

  renderTokenSegmentHighlights(rects) {
    if (!Array.isArray(rects) || rects.length === 0) {
      this.hideCursorSegmentHighlights();
      return;
    }

    this.ensureCursorSegmentHighlightCount(rects.length);
    rects.forEach((rect, idx) => {
      this.applyHighlightRect(this.cursorSegmentHighlights[idx], rect);
    });

    for (let i = rects.length; i < this.cursorSegmentHighlights.length; i++) {
      this.cursorSegmentHighlights[i].style.display = 'none';
    }
  }
  
  removeVisualElements() {
    this.clearBlockJumpAnimation();
    if (this.blockHighlight && this.blockHighlight.parentNode) {
      this.blockHighlight.remove();
    }
    if (this.cursorHighlight && this.cursorHighlight.parentNode) {
      this.cursorHighlight.remove();
    }
    if (this.virtualMouseCursor && this.virtualMouseCursor.parentNode) {
      this.virtualMouseCursor.remove();
    }
    this.removeCursorSegmentHighlights();
    if (this.modeIndicator && this.modeIndicator.parentNode) {
      this.modeIndicator.remove();
    }
  }
  
  updateVisuals() {
    if (!this.isActive || this.config.getQuickActions?.()?.isOpen) {
      this.hideVisuals();
      return;
    }

    // Bail out if the cached block/characters were removed from the DOM (common after redraws)
    if (!this.ensureCurrentBlockConnected()) {
      this.hideVisuals();
      return;
    }
    this.updateVirtualMouseCursor();
    this.updateBlockJumpAnimation();
    this.rememberCurrentSelectionSnapshot();
    
    // Update block highlight
    if (this.currentBlockIndex >= 0 && this.currentBlockIndex < this.textBlocks.length) {
      const block = this.textBlocks[this.currentBlockIndex];
      const blockRect = this.getBlockBoundingRect(block);
      
      if (blockRect) {
        this.blockHighlight.style.display = 'block';
        this.blockHighlight.style.left = `${blockRect.left - 5}px`;
        this.blockHighlight.style.top = `${blockRect.top - 5}px`;
        this.blockHighlight.style.width = `${blockRect.width + 10}px`;
        this.blockHighlight.style.height = `${blockRect.height + 10}px`;
      }
    }
    
    // Update cursor highlight - handle token mode
    const unitCount = this.lineNavPrefersCharacters ? this.characters.length : this.getNavigationUnitCount();
    if (this.currentCursorIndex >= 0 && this.currentCursorIndex < unitCount) {
      let cursorRect;
      
      const highlightToken = this.tokenMode && this.tokens.length > 0 && !this.lineNavPrefersCharacters;
      if (highlightToken) {
        // Token mode: highlight token per visual line to avoid oversized boxes on wrapped tokens.
        const tokenRects = this.getTokenLineRects(this.currentCursorIndex);
        if (tokenRects.length) {
          this.cursorHighlight.style.display = 'none';
          this.renderTokenSegmentHighlights(tokenRects);
          return;
        }
        cursorRect = this.getTokenBoundingRect(this.currentCursorIndex);
        this.hideCursorSegmentHighlights();
      } else {
        // Character mode: highlight single character
        this.hideCursorSegmentHighlights();
        const character = this.characters[this.currentCursorIndex];
        if (character && character.isConnected) {
          cursorRect = character.getBoundingClientRect();
        }
      }
      
      if (cursorRect) {
        this.applyHighlightRect(this.cursorHighlight, cursorRect);
      } else {
        this.cursorHighlight.style.display = 'none';
      }
    } else {
      this.cursorHighlight.style.display = 'none';
      this.hideCursorSegmentHighlights();
    }
  }

  clearBlockJumpAnimation() {
    this.blockJumpTrailAnimation?.cancel();
    this.blockJumpTrailAnimation = null;
    this.blockJumpTrail?.remove();
    this.blockJumpTrail = null;
    this.lastVisualNavigationAnchor = null;
  }

  updateBlockJumpAnimation() {
    if (!this.config.blockJumpAnimation || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      this.clearBlockJumpAnimation();
      return;
    }
    const previous = this.lastVisualNavigationAnchor;
    const block = this.textBlocks[this.currentBlockIndex];
    const point = this.getNavigationUnitCenter(this.currentCursorIndex);
    this.lastVisualNavigationAnchor = point ? { block, point } : null;
    if (!point || !previous?.block?.isConnected || previous.block === block) return;
    this.blockJumpTrailAnimation?.cancel();
    this.blockJumpTrail?.remove();
    const trail = document.createElement('div');
    trail.className = 'gsm-gamepad-jump-trail';
    trail.setAttribute('aria-hidden', 'true');
    const dx = point.x - previous.point.x;
    const dy = point.y - previous.point.y;
    Object.assign(trail.style, {
      position: 'fixed', left: `${previous.point.x}px`, top: `${previous.point.y}px`,
      width: `${Math.hypot(dx, dy)}px`, height: '2px', pointerEvents: 'none',
      zIndex: '999998', transformOrigin: 'left center',
      background: 'linear-gradient(90deg, transparent, rgba(160, 240, 255, 0.9))',
      boxShadow: '0 0 5px rgba(160, 240, 255, 0.6)',
    });
    const rotation = `rotate(${Math.atan2(dy, dx)}rad)`;
    document.body.appendChild(trail);
    this.blockJumpTrail = trail;
    if (typeof trail.animate !== 'function') {
      trail.remove();
      this.blockJumpTrail = null;
      return;
    }
    const animation = trail.animate([
      { transform: `${rotation} scaleX(0)`, opacity: 0.7 },
      { transform: `${rotation} scaleX(1)`, opacity: 0.8, offset: 0.45 },
      { transform: `${rotation} scaleX(1)`, opacity: 0 },
    ], { duration: 220, easing: 'ease-out' });
    this.blockJumpTrailAnimation = animation;
    animation.onfinish = () => {
      trail.remove();
      if (this.blockJumpTrail === trail) {
        this.blockJumpTrail = null;
        this.blockJumpTrailAnimation = null;
      }
    };
  }

  getTokenLineRects(tokenIndex) {
    if (tokenIndex < 0 || tokenIndex >= this.tokens.length) {
      return [];
    }
    if (!this.ensureCurrentBlockConnected()) return [];

    const token = this.tokens[tokenIndex];
    if (!token || typeof token.start !== 'number') return [];

    const startIndex = Math.max(0, token.start);
    const tokenEnd = typeof token.end === 'number'
      ? token.end
      : (typeof token.length === 'number' ? token.start + token.length : token.start + 1);
    const endIndex = Math.max(startIndex + 1, tokenEnd);

    const rects = [];
    const addRectFromIndices = (indices) => {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;

      indices.forEach(idx => {
        const char = this.characters[idx];
        if (!char || !char.isConnected) return;
        const rect = char.getBoundingClientRect();
        minX = Math.min(minX, rect.left);
        minY = Math.min(minY, rect.top);
        maxX = Math.max(maxX, rect.right);
        maxY = Math.max(maxY, rect.bottom);
      });

      if (minX === Infinity) return;
      rects.push({
        left: minX,
        top: minY,
        right: maxX,
        bottom: maxY,
        width: maxX - minX,
        height: maxY - minY,
      });
    };

    if (this.lines && this.lines.length) {
      this.lines.forEach(line => {
        if (!line || !Array.isArray(line.indices) || line.indices.length === 0) return;
        const inLine = line.indices.filter(idx => idx >= startIndex && idx < endIndex);
        if (inLine.length) {
          addRectFromIndices(inLine);
        }
      });
    }

    if (rects.length) {
      return rects;
    }

    // Fallback when line metadata is unavailable or stale.
    const fallback = this.getTokenBoundingRect(tokenIndex);
    return fallback ? [fallback] : [];
  }
  
  getTokenBoundingRect(tokenIndex) {
    // Get bounding rect for all characters in the token
    if (tokenIndex < 0 || tokenIndex >= this.tokens.length) {
      return null;
    }
    if (!this.ensureCurrentBlockConnected()) return null;
    
    const token = this.tokens[tokenIndex];
    const startIndex = token.start;
    const endIndex = token.end;
    
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    
    for (let i = startIndex; i < endIndex && i < this.characters.length; i++) {
      const char = this.characters[i];
      if (!char || !char.isConnected) continue;
      
      const rect = char.getBoundingClientRect();
      minX = Math.min(minX, rect.left);
      minY = Math.min(minY, rect.top);
      maxX = Math.max(maxX, rect.right);
      maxY = Math.max(maxY, rect.bottom);
    }
    
    if (minX === Infinity) return null;
    
    return {
      left: minX,
      top: minY,
      right: maxX,
      bottom: maxY,
      width: maxX - minX,
      height: maxY - minY,
    };
  }
  
  getBlockBoundingRect(block) {
    // Get the bounding rect that encompasses all visible text boxes in the block
    if (!block || !block.isConnected) return null;
    const textBoxes = block.querySelectorAll('.text-box');
    
    if (textBoxes.length === 0) {
      return block.getBoundingClientRect();
    }
    
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    
    textBoxes.forEach(box => {
      if (!this.isTextBoxSelectable(box)) return;
      
      const rect = box.getBoundingClientRect();
      minX = Math.min(minX, rect.left);
      minY = Math.min(minY, rect.top);
      maxX = Math.max(maxX, rect.right);
      maxY = Math.max(maxY, rect.bottom);
    });
    
    if (minX === Infinity) return null;
    
    return {
      left: minX,
      top: minY,
      right: maxX,
      bottom: maxY,
      width: maxX - minX,
      height: maxY - minY,
    };
  }
  
  hideVisuals() {
    this.clearBlockJumpAnimation();
    if (this.blockHighlight) {
      this.blockHighlight.style.display = 'none';
    }
    if (this.cursorHighlight) {
      this.cursorHighlight.style.display = 'none';
    }
    if (this.virtualMouseCursor) {
      this.virtualMouseCursor.style.display = 'none';
    }
    this.hideCursorSegmentHighlights();
  }
  
  showModeIndicator(show) {
    if (this.modeIndicator) {
      const visible = show && this.config.showModeIndicator !== false;
      this.modeIndicator.style.display = visible ? 'block' : 'none';
      if (visible) {
        this.updateModeIndicatorText();
        window.GSMWindowOcclusion?.refresh(this.modeIndicator);
      }
    }
  }
  
  // ==================== Configuration ====================
  
  toggleTokenMode() {
    if (this.destroyed || !this.shouldAcceptToggleAction('token-mode')) {
      return false;
    }
    this.setTokenMode(!this.tokenMode);
    
    // Dispatch event so the main application can save this preference
    window.dispatchEvent(new CustomEvent('gsm-gamepad-token-mode-changed', {
      detail: { tokenMode: this.tokenMode }
    }));
    
    console.log(`[GamepadHandler] Token mode: ${this.tokenMode ? 'ON' : 'OFF'}`);
    return true;
  }
  
  async prepareMissingSudachi() {
    this.sudachiAutoSetupAttempted = true;
    this.sudachiPreparing = true;
    this.updateModeIndicatorText();
    let result;
    try {
      result = await this.config.prepareSudachi();
    } catch (error) {
      result = { state: 'error', error: error.message };
    } finally {
      this.sudachiPreparing = false;
    }
    if (this.destroyed) return;
    if (result?.state === 'ready' || result?.state === 'installed') {
      this.processServerMessage({ ...result, type: 'sudachi_dictionary_changed' });
    } else {
      this.reportDictionarySetup(result?.error);
    }
    this.updateModeIndicatorText();
  }

  reportDictionarySetup(error) {
    if (this.sudachiPreparing) return;
    this.dictionarySetupError = error || 'Open Settings > Furigana and Tokenization, set up the Japanese dictionary, and retry.';
    this.sudachiAvailable = false;
    window.dispatchEvent(new CustomEvent('gsm-sudachi-setup-required', { detail: { error: this.dictionarySetupError } }));
    this.updateModeIndicatorText();
  }

  updateModeIndicatorText() {
    if (this.modeIndicator) {
      const pausedSuffix = this.navigationPauseActive ? ' · ⏸ Paused' : '';
      if (!this.currentBlockSupportsTokenization()) {
        this.setGeneratedText(this.modeIndicator, `Character Mode${pausedSuffix}`);
        return;
      }
      let tokenBackendReady = (this.sudachiAvailable && this.wsConnected) || this.tokens.length > 0;
      if (this.isUsingSudachi()) {
        tokenBackendReady = (this.sudachiAvailable && this.wsConnected) || this.tokens.length > 0;
      } else if (this.isUsingYomitanBridge()) {
        tokenBackendReady = this.yomitanBridgeReachable || this.tokens.length > 0;
      } else if (this.isUsingYomitanApi()) {
        tokenBackendReady = this.yomitanApiReachable || this.tokens.length > 0;
      } else if (this.isUsingJitenApi()) {
        tokenBackendReady = this.jitenApiReachable || this.tokens.length > 0;
      } else if (this.isUsingJpdbApi()) {
        tokenBackendReady = this.jpdbApiReachable || this.tokens.length > 0;
      }
      if (this.sudachiPreparing) {
        this.setGeneratedText(this.modeIndicator, 'Downloading Japanese dictionary…');
        return;
      }
      if (this.dictionarySetupError) {
        this.setGeneratedText(this.modeIndicator, 'Japanese dictionary setup required - open Settings and retry');
        return;
      }
      const modeText = this.tokenMode && tokenBackendReady ? 'Token Mode' : 'Character Mode';
      this.setGeneratedText(this.modeIndicator, `${modeText}${pausedSuffix}`);
    }
  }

  normalizeInputTiming() {
    for (const [key, fallback, minimum, maximum] of [
      ['repeatDelay', 400, 0, 10000], ['repeatRate', 150, 16, 10000],
      ['thumbstickNavigationThreshold', 0.7, 0.2, 1], ['navigationHideDelay', 200, 0, 10000],
    ]) {
      const value = Number(this.config[key]);
      this.config[key] = Number.isFinite(value) ? Math.max(minimum, Math.min(maximum, value)) : fallback;
    }
  }

  updateConfig(newConfig) {
    if (this.destroyed) return;
    const previousConfig = { ...this.config };
    const oldDictionaryReader = this.config.dictionaryReader;
    const oldServerUrl = this.config.serverUrl;
    const oldActivationMode = this.config.activationMode;
    const oldTokenizerBackend = this.config.tokenizerBackend;
    const oldLocalTokenizerFallbackBackend = this.config.localTokenizerFallbackBackend;
    const oldYomitanApiUrl = this.config.yomitanApiUrl;
    const oldYomitanScanLength = this.config.yomitanScanLength;
    const oldJitenApiKey = this.config.jitenApiKey;
    const oldJpdbApiKey = this.config.jpdbApiKey;
    const oldConnectToServer = this.config.connectToServer !== false;
    const oldNavigationEnabled = this.isNavigationEnabled();
    const oldKeyboardEnabled = this.config.keyboardEnabled !== false;
    const oldSudachiDictionary = this.config.sudachiDictionary;
    const oldInputSuppressed = this.config.inputSuppressed === true;
    const oldFocusOverlayOnEntry = this.config.focusOverlayOnEntry !== false;

    Object.assign(this.config, newConfig);
    this.normalizeInputTiming();
    if (this.config.dictionaryReader !== oldDictionaryReader) {
      this.stopDictionaryPopupTracking?.();
      this.dictionaryNavigation?.control('hide-popup');
      this.dictionaryNavigation?.setNavigationActive(false);
      this.dictionaryNavigation = null;
      this.dictionaryPopupIds.clear();
      this.dictionaryPopupCount = 0;
      this.dictionaryPopupVisible = false;
      this.popupActionSelectionActive = false;
      this.clearPendingMineCandidate();
      this.setupDictionaryPopupTracking();
      this.publishNavigationActiveState(this.isActive);
    }
    this.config.activationMode = this.normalizeActivationMode(this.config.activationMode);
    this.config.tokenizerBackend = this.normalizeTokenizerBackend(this.config.tokenizerBackend);
    this.config.localTokenizerFallbackBackend = this.normalizeLocalTokenizerFallbackBackend(this.config.localTokenizerFallbackBackend);
    this.config.yomitanApiUrl = this.getYomitanApiBaseUrl();
    this.config.yomitanScanLength = Math.max(1, Math.min(100, Number(this.config.yomitanScanLength) || 10));
    this.config.jitenApiKey = this.normalizeJitenApiKey(this.config.jitenApiKey);
    this.config.jitenParseEndpoint = this.getJitenApiEndpoint();
    this.config.jpdbApiKey = this.normalizeJpdbApiKey(this.config.jpdbApiKey);
    this.config.jpdbParseEndpoint = this.getJpdbApiEndpoint();
    this.refreshButtonBindings();
    this.refreshKeyboardBindings();
    const inputChanged = Object.keys(newConfig).some(key =>
      (key.startsWith('keyboard') || key.endsWith('Button') || key.startsWith('dpad') ||
        ['activationMode', 'controllerEnabled', 'repeatRate', 'repeatDelay', 'holdNavigation'].includes(key)) &&
      JSON.stringify(previousConfig[key]) !== JSON.stringify(this.config[key]));
    if (inputChanged) {
      this.resetInputState();
      if (this.activationSource) this.deactivateNavigation();
    }
    this.config.connectToServer = this.config.connectToServer !== false;
    this.config.inputSuppressed = this.config.inputSuppressed === true;
    this.config.focusOverlayOnEntry = this.config.focusOverlayOnEntry !== false;
    this.config.showModeIndicator = this.config.showModeIndicator !== false;
    console.log('[GamepadHandler] Config updated:', this.getConfigForLogging());

    const nowNavigationEnabled = this.isNavigationEnabled();
    if (!oldNavigationEnabled && nowNavigationEnabled) {
      this.setupTextObserver();
      this.scheduleTextRefresh();
    } else if (oldNavigationEnabled && !nowNavigationEnabled) {
      if (this.textMutationObserver) {
        this.textMutationObserver.disconnect();
        this.textMutationObserver = null;
      }
      this.tokenCacheByBlock.clear();
      this.cancelPendingTokenization('Navigation disabled');
      if (this.isActive) {
        this.deactivateNavigation();
      }
    }

    if (oldFocusOverlayOnEntry !== this.config.focusOverlayOnEntry) {
      this.syncOverlayFocusState();
    }

    if (oldActivationMode !== this.config.activationMode) {
      this.toggleModeActive = false;
      if (this.isActive) {
        this.deactivateNavigation();
      }
    }

    if (!oldInputSuppressed && this.config.inputSuppressed) {
      this.enforceInputSuppressedState();
    }

    if (oldConnectToServer && !this.config.connectToServer) {
      this.disconnectWebSocket();
    } else if (!oldConnectToServer && this.config.connectToServer) {
      this.connectWebSocket();
    } else if (this.config.connectToServer && newConfig.serverUrl && newConfig.serverUrl !== oldServerUrl) {
      this.disconnectWebSocket();
      this.connectWebSocket();
    }

    // Update visual elements colors if changed
    if (this.blockHighlight) {
      this.blockHighlight.style.borderColor = this.config.highlightColor;
      this.blockHighlight.style.boxShadow = `0 0 10px ${this.config.highlightColor}`;
    }
    if (this.cursorHighlight) {
      this.cursorHighlight.style.borderColor = this.config.cursorColor;
      this.cursorHighlight.style.background = this.config.cursorColor.replace('0.8', '0.2');
      this.cursorHighlight.style.boxShadow = `0 0 8px ${this.config.cursorColor}`;
    }
    if (this.modeIndicator) {
      this.modeIndicator.style.color = this.config.highlightColor;
      this.modeIndicator.style.borderColor = this.config.highlightColor;
      if (this.isActive) {
        this.showModeIndicator(true);
      }
    }

    const backendChanged = (
      this.config.tokenizerBackend !== oldTokenizerBackend ||
      this.config.localTokenizerFallbackBackend !== oldLocalTokenizerFallbackBackend ||
      this.config.yomitanApiUrl !== oldYomitanApiUrl ||
      this.config.yomitanScanLength !== oldYomitanScanLength ||
      this.config.jitenApiKey !== oldJitenApiKey ||
      this.config.jpdbApiKey !== oldJpdbApiKey ||
      ['jitenParseEndpoint', 'jpdbParseEndpoint', 'sudachiDictionary',
        'yomitanRequestTimeout', 'jitenRequestTimeout', 'jpdbRequestTimeout']
        .some(key => this.config[key] !== previousConfig[key])
    );
    if (
      this.wsConnected &&
      (backendChanged ||
        oldKeyboardEnabled !== (this.config.keyboardEnabled !== false) ||
        oldSudachiDictionary !== this.config.sudachiDictionary)
    ) {
      this.sendServiceFeatureConfiguration();
    }
    if (backendChanged) {

      this.sudachiAvailable = false;
      this.primeConfiguredLocalTokenizerAvailability();
      this.yomitanBridgeReachable = false;
      this.yomitanApiReachable = false;
      this.jitenApiReachable = false;
      this.jpdbApiReachable = false;
      this.tokenCacheByBlock.clear();
      this.cancelPendingTokenization('Tokenizer configuration changed');
      this.rejectPendingFuriganaRequests('Tokenizer configuration changed');
      if (this.wsConnected && this.ws && this.ws.readyState === WebSocket.OPEN) {
        try {
          this.ws.send(JSON.stringify({ type: 'get_state' }));
        } catch (error) {
          console.warn('[GamepadHandler] Failed to refresh tokenizer state after backend change:', error);
        }
      }
      this.prefetchTokenizationForAllBlocks();
      this.updateModeIndicatorText();
    }
  }

  getConfigForLogging() {
    const safeConfig = { ...this.config };
    if (this.buttonBindings) {
      safeConfig.modifierButton = this.describeButtonBinding(this.buttonBindings.modifierButton);
      safeConfig.toggleButton = this.describeButtonBinding(this.buttonBindings.toggleButton);
      safeConfig.confirmButton = this.describeButtonBinding(this.buttonBindings.confirmButton);
      safeConfig.cancelButton = this.describeButtonBinding(this.buttonBindings.cancelButton);
      safeConfig.forwardEnterButton = this.describeButtonBinding(this.buttonBindings.forwardEnterButton);
      safeConfig.forwardSpaceButton = this.describeButtonBinding(this.buttonBindings.forwardSpaceButton);
      safeConfig.forwardCtrlButton = this.describeButtonBinding(this.buttonBindings.forwardCtrlButton);
      safeConfig.forwardEscapeButton = this.describeButtonBinding(this.buttonBindings.forwardEscapeButton);
      safeConfig.forwardClickButton = this.describeButtonBinding(this.buttonBindings.forwardClickButton);
      safeConfig.manualOverlayScanButton = this.describeButtonBinding(this.buttonBindings.manualOverlayScanButton);
      safeConfig.translateButton = this.describeButtonBinding(this.buttonBindings.translateButton);
      safeConfig.pauseToggleButton = this.describeButtonBinding(this.buttonBindings.pauseToggleButton);
      safeConfig.tokenModeToggleButton = this.describeButtonBinding(this.buttonBindings.tokenModeToggleButton);
      safeConfig.mineButton = this.describeButtonBinding(this.buttonBindings.mineButton);
      safeConfig.nextEntryButton = this.describeButtonBinding(this.buttonBindings.nextEntryButton);
      safeConfig.prevEntryButton = this.describeButtonBinding(this.buttonBindings.prevEntryButton);
    }
    if (safeConfig.jitenApiKey) {
      safeConfig.jitenApiKey = '***';
    }
    if (safeConfig.jpdbApiKey) {
      safeConfig.jpdbApiKey = '***';
    }
    return safeConfig;
  }

  // ==================== Public API ====================

  isInputSuppressed() {
    return this.config.inputSuppressed === true;
  }

  enforceInputSuppressedState() {
    this.resetInputState();
    this.deactivateNavigation();
  }

  setInputSuppressed(suppressed) {
    const nextValue = suppressed === true;
    if (this.config.inputSuppressed === nextValue) {
      return;
    }

    this.config.inputSuppressed = nextValue;
    if (nextValue) {
      this.enforceInputSuppressedState();
    }
  }
  
  getConnectedGamepads() {
    return Array.from(this.gamepads.values());
  }
  
  isGamepadConnected() {
    return this.gamepads.size > 0;
  }
  
  isServerConnected() {
    return this.wsConnected;
  }
  
  getCurrentState() {
    return {
      isActive: this.isActive,
      toggleModeActive: this.toggleModeActive,
      currentBlockIndex: this.currentBlockIndex,
      currentCursorIndex: this.currentCursorIndex,
      totalBlocks: this.textBlocks.length,
      totalCharacters: this.characters.length,
      totalTokens: this.tokens.length,
      tokenMode: this.tokenMode,
      autoConfirmSelection: this.config.autoConfirmSelection !== false,
      focusOverlayOnEntry: this.config.focusOverlayOnEntry !== false,

      sudachiAvailable: this.sudachiAvailable,
      tokenizerBackend: this.config.tokenizerBackend,
      yomitanBridgeReachable: this.yomitanBridgeReachable,
      yomitanApiReachable: this.yomitanApiReachable,
      jitenApiReachable: this.jitenApiReachable,
      jpdbApiReachable: this.jpdbApiReachable,
      inputSuppressed: this.config.inputSuppressed === true,
      connectedGamepads: this.gamepads.size,
      serverConnected: this.wsConnected,
    };
  }
  
  // Manual navigation methods (can be called from keyboard shortcuts too)
  manualBlockUp() {
    if (this.isInputSuppressed()) return;
    this.activateNavigation();
    this.navigateBlockUp();
  }
  
  manualBlockDown() {
    if (this.isInputSuppressed()) return;
    this.activateNavigation();
    this.navigateBlockDown();
  }
  
  manualCursorLeft() {
    if (this.isInputSuppressed()) return;
    this.activateNavigation();
    this.navigateCursorLeft();
  }
  
  manualCursorRight() {
    if (this.isInputSuppressed()) return;
    this.activateNavigation();
    this.navigateCursorRight();
  }
  
  manualActivate() {
    if (this.isInputSuppressed()) return;
    this.activateNavigation();
  }
  
  manualDeactivate() {
    this.deactivateNavigation();
    this.closeDictionaryPopups();
  }
  
  manualToggle() {
    if (this.isInputSuppressed()) return;
    this.toggleNavigationMode();
  }
  
  manualToggleTokenMode() {
    if (this.isInputSuppressed()) return;
    this.toggleTokenMode();
  }
  
  setTokenMode(enabled) {
    const nextMode = enabled === true;
    if (this.destroyed || this.tokenMode === nextMode) return false;
    this.pendingJitenEntryPosition = null;
    const anchorCharIndex = this.getCurrentAnchorCharIndex();
    const normalizedAnchorCharIndex = this.characters.length > 0
      ? Math.max(0, Math.min(anchorCharIndex >= 0 ? anchorCharIndex : 0, this.characters.length - 1))
      : 0;

    this.tokenMode = nextMode;
    this.clearPendingMineCandidate();
    this.lineNavPrefersCharacters = false;
    this.currentCursorIndex = this.isUsingTokenNavigation()
      ? this.charIndexToTokenIndex(normalizedAnchorCharIndex)
      : normalizedAnchorCharIndex;
    if (nextMode) this.prefetchTokenizationForAllBlocks();
    this.currentLineIndex = this.getLineIndexForCursor();
    this.updateVisuals();
    this.updateModeIndicatorText();
    console.log(`[GamepadHandler] Token mode set to: ${nextMode}`);
    return true;
  }

  /**
   * Ensure current block and character cache point to live DOM nodes.
   * Returns false when the DOM was rebuilt and caches are stale.
   */
  ensureCurrentBlockConnected() {
    if (this.currentBlockIndex < 0) return false;
    const block = this.textBlocks[this.currentBlockIndex];
    if (!block || !block.isConnected) {
      this.refreshTextBlocks();
      return false;
    }
    return true;
  }
  
  /**
   * Requests popup dismissal through the active reader adapter.
   */
  closeDictionaryPopups() {
    this.activeLookup = null;
    this.pendingJitenEntryPosition = null;
    this.clearPendingMineCandidate();
    this.sendDictionaryControlMessage('hide-popup');
  }
}

GamepadHandler.BUTTON_LABELS = GAMEPAD_BUTTON_LABELS;
GamepadHandler.parseButtonBindingValue = parseGamepadBindingValue;
GamepadHandler.normalizeButtonBindingValue = normalizeGamepadBindingValue;
GamepadHandler.getButtonLabel = getGamepadButtonLabel;
GamepadHandler.parseKeyboardBindingValue = parseKeyboardBindingValue;
GamepadHandler.normalizeKeyboardBindingValue = normalizeKeyboardBindingValue;
GamepadHandler.getKeyboardKeyLabel = getKeyboardKeyLabel;
GamepadHandler.KEYBOARD_MODIFIER_KEYS = KEYBOARD_MODIFIER_KEYS;

// Export for use in other modules
if (typeof module !== 'undefined' && module.exports) {
  module.exports = GamepadHandler;
  module.exports.parseButtonBindingValue = parseGamepadBindingValue;
  module.exports.normalizeButtonBindingValue = normalizeGamepadBindingValue;
  module.exports.getButtonLabel = getGamepadButtonLabel;
  module.exports.parseKeyboardBindingValue = parseKeyboardBindingValue;
  module.exports.normalizeKeyboardBindingValue = normalizeKeyboardBindingValue;
  module.exports.getKeyboardKeyLabel = getKeyboardKeyLabel;
  module.exports.KEYBOARD_MODIFIER_KEYS = KEYBOARD_MODIFIER_KEYS;
}

// Also expose globally for direct script access
if (typeof window !== 'undefined') {
  window.GamepadHandler = GamepadHandler;
}
