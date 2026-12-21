(() => {
  function _t(key, vars, fallback) {
    const i18n = typeof window !== "undefined" ? window.GSMOverlayI18n : globalThis.GSMOverlayI18n;
    if (i18n && typeof i18n.t === "function") return i18n.t(key, vars, fallback);
    if (!vars) return fallback;
    return String(fallback).replace(/\{(\w+)\}/g, (_, k) => (vars[k] != null ? String(vars[k]) : `{${k}}`));
  }

  const FIELD_LABEL_KEYS = Object.freeze({
    chars_per_hour: "liveStats.charsPerHour",
    total_characters: "liveStats.characters",
    active_reading_time: "liveStats.activeTime",
    raw_reading_time: "liveStats.rawTime",
    cards_mined: "liveStats.cardsMined",
  });

  function getFieldLabel(field) {
    const key = FIELD_LABEL_KEYS[field.key];
    return key ? _t(key, null, field.label) : field.label;
  }

  const DEFAULT_FIELD_DEFINITIONS = Object.freeze([
    { key: "chars_per_hour", label: "Chars/hour", format: "integer", default_visible: true },
    { key: "total_characters", label: "Characters", format: "integer", default_visible: true },
    { key: "active_reading_time", label: "Active time", format: "duration", default_visible: true },
    { key: "raw_reading_time", label: "Raw time", format: "duration", default_visible: true },
    { key: "cards_mined", label: "Cards mined", format: "integer", default_visible: true },
  ]);

  const DEFAULT_SETTINGS = Object.freeze({
    showLiveStats: true,
    showLiveGoals: true,
    hideCompletedGoals: true,
    hideLiveStatsOnTextOverlap: true,
    liveStatsVisibilityMode: "all",
    liveStatsScope: "session",
    liveStatsDisplayModeV2: "always",
    liveStatsLayoutV2: "one-line",
    liveStatsAutoHideSeconds: 5,
    liveStatsPositionMode: "active-window",
    liveStatsAnchor: "top-right",
    liveStatsScaleWithWindow: true,
    liveStatsFields: {
      chars_per_hour: true,
      total_characters: true,
      active_reading_time: true,
      raw_reading_time: true,
      cards_mined: true,
    },
    // Per-goal overlay selection, configured in the overlay settings window:
    //   { [goalId]: { enabled: boolean, view: "today" | "overall" } }
    overlayGoals: {},
  });

  const VALID_DISPLAY_MODES = new Set(["always", "new-line"]);
  const VALID_SCOPES = new Set(["session", "today"]);
  const VALID_LAYOUTS = new Set(["stacked", "one-line"]);
  const VALID_POSITION_MODES = new Set(["active-window", "overlay"]);
  const VALID_ANCHORS = new Set(["top-left", "top-right", "bottom-left", "bottom-right"]);
  const VALID_VISIBILITY_MODES = new Set(["all", "stats", "goals", "hidden"]);
  const LIVE_STATS_SCALE_REF_WIDTH = 2560;
  const LIVE_STATS_SCALE_REF_HEIGHT = 1440;
  const LIVE_STATS_MIN_SCALE = 0.72;
  const LIVE_STATS_MAX_SCALE = 1.0;
  const FIELD_KEYS = DEFAULT_FIELD_DEFINITIONS.map((field) => field.key);

  let ipcRenderer = null;
  try {
    ({ ipcRenderer } = require("electron"));
  } catch (error) {
    console.warn("[LiveStatsWidget] Electron ipcRenderer is unavailable:", error);
  }

  const state = {
    root: null,
    intakeWarning: null,
    title: null,
    grid: null,
    status: null,
    textIntakePaused: false,
    intakeStateOrder: null,
    settings: { ...DEFAULT_SETTINGS, liveStatsFields: { ...DEFAULT_SETTINGS.liveStatsFields } },
    fieldDefinitions: DEFAULT_FIELD_DEFINITIONS.map((field) => ({ ...field })),
    payload: null,
    todayPayload: null,
    gameName: null,
    gameChangedOrder: null,
    lastTodayStatsRequest: null,
    pomodoro: null,
    pomodoroEl: null,
    goals: [],
    goalsEl: null,
    goalsAvailable: null,
    displayInfo: null,
    targetWindowRect: null,
    targetClientRect: null,
    magpieInfo: null,
    hideTimer: null,
    tickTimer: null,
    temporarilyVisible: false,
    hiddenForTextOverlap: false,
    pointerPosition: null,
    widgetRect: null,
    visible: false,
    windowAvailable: true,
    windowMoving: false,
  };

  function normalizeBoolean(value, fallback = false) {
    if (value === undefined) {
      return fallback;
    }
    return value === true;
  }

  function clampNumber(value, fallback, min, max) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) {
      return fallback;
    }
    return Math.min(max, Math.max(min, numeric));
  }

  function normalizeDisplayMode(value) {
    const normalized = String(value || "").trim().toLowerCase();
    return VALID_DISPLAY_MODES.has(normalized) ? normalized : DEFAULT_SETTINGS.liveStatsDisplayModeV2;
  }

  function normalizeScope(value) {
    const normalized = String(value || "").trim().toLowerCase();
    return VALID_SCOPES.has(normalized) ? normalized : DEFAULT_SETTINGS.liveStatsScope;
  }

  function normalizePositionMode(value) {
    const normalized = String(value || "").trim().toLowerCase();
    return VALID_POSITION_MODES.has(normalized) ? normalized : DEFAULT_SETTINGS.liveStatsPositionMode;
  }

  function normalizeAnchor(value) {
    const normalized = String(value || "").trim().toLowerCase();
    return VALID_ANCHORS.has(normalized) ? normalized : DEFAULT_SETTINGS.liveStatsAnchor;
  }

  function normalizeLayout(value) {
    const normalized = String(value || "").trim().toLowerCase();
    return VALID_LAYOUTS.has(normalized) ? normalized : DEFAULT_SETTINGS.liveStatsLayoutV2;
  }

  function normalizeVisibilityMode(value) {
    const normalized = String(value || "").trim().toLowerCase();
    return VALID_VISIBILITY_MODES.has(normalized) ? normalized : DEFAULT_SETTINGS.liveStatsVisibilityMode;
  }

  function normalizeLiveStatsFields(value = {}) {
    const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
    const normalized = {};
    FIELD_KEYS.forEach((key) => {
      normalized[key] = source[key] !== false;
    });
    return normalized;
  }

  function normalizeOverlayGoals(value) {
    const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
    const normalized = {};
    Object.keys(source).forEach((goalId) => {
      const cfg = source[goalId];
      if (!cfg || typeof cfg !== "object") {
        return;
      }
      normalized[goalId] = {
        enabled: cfg.enabled === true,
        view: cfg.view === "overall" ? "overall" : "today",
      };
    });
    return normalized;
  }

  function normalizeSettings(settings = {}) {
    return {
      showLiveStats: normalizeBoolean(settings.showLiveStats, state.settings.showLiveStats),
      showLiveGoals: normalizeBoolean(settings.showLiveGoals ?? state.settings.showLiveGoals, true),
      hideCompletedGoals: normalizeBoolean(settings.hideCompletedGoals ?? state.settings.hideCompletedGoals, true),
      hideLiveStatsOnTextOverlap: normalizeBoolean(
        settings.hideLiveStatsOnTextOverlap ?? state.settings.hideLiveStatsOnTextOverlap,
        true
      ),
      liveStatsVisibilityMode: normalizeVisibilityMode(settings.liveStatsVisibilityMode ?? state.settings.liveStatsVisibilityMode),
      liveStatsScope: normalizeScope(settings.liveStatsScope ?? state.settings.liveStatsScope),
      overlayGoals: normalizeOverlayGoals(settings.overlayGoals ?? state.settings.overlayGoals),
      liveStatsDisplayModeV2: normalizeDisplayMode(settings.liveStatsDisplayModeV2 ?? state.settings.liveStatsDisplayModeV2),
      liveStatsLayoutV2: normalizeLayout(settings.liveStatsLayoutV2 ?? state.settings.liveStatsLayoutV2),
      liveStatsAutoHideSeconds: clampNumber(
        settings.liveStatsAutoHideSeconds ?? state.settings.liveStatsAutoHideSeconds,
        DEFAULT_SETTINGS.liveStatsAutoHideSeconds,
        0,
        60
      ),
      liveStatsPositionMode: normalizePositionMode(settings.liveStatsPositionMode ?? state.settings.liveStatsPositionMode),
      liveStatsAnchor: normalizeAnchor(settings.liveStatsAnchor ?? state.settings.liveStatsAnchor),
      liveStatsScaleWithWindow: normalizeBoolean(
        settings.liveStatsScaleWithWindow ?? state.settings.liveStatsScaleWithWindow,
        true
      ),
      liveStatsFields: normalizeLiveStatsFields(settings.liveStatsFields ?? state.settings.liveStatsFields),
    };
  }

  function normalizeFieldDefinitions(fields) {
    const source = Array.isArray(fields) && fields.length > 0 ? fields : DEFAULT_FIELD_DEFINITIONS;
    const byKey = new Map();

    source.forEach((field) => {
      if (!field || typeof field !== "object") {
        return;
      }
      const key = String(field.key || "").trim();
      if (!FIELD_KEYS.includes(key)) {
        return;
      }
      byKey.set(key, {
        key,
        label: String(field.label || key),
        format: String(field.format || "integer"),
        default_visible: field.default_visible !== false,
      });
    });

    return FIELD_KEYS
      .map((key) => byKey.get(key) || DEFAULT_FIELD_DEFINITIONS.find((field) => field.key === key))
      .filter(Boolean)
      .map((field) => ({ ...field }));
  }

  function monotonicNowMs() {
    if (typeof performance !== "undefined" && typeof performance.now === "function") {
      return performance.now();
    }
    return Date.now();
  }

  function finiteNumber(value) {
    if (value === null || value === undefined || value === "") {
      return null;
    }
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : null;
  }

  function payloadOrder(payload) {
    const seq = finiteNumber(payload?.updated_seq);
    if (seq !== null) {
      return { kind: "seq", value: seq };
    }
    const updatedAt = finiteNumber(payload?.updated_at);
    if (updatedAt !== null) {
      return { kind: "wall", value: updatedAt };
    }
    return null;
  }

  function isOlderOrder(incoming, existing) {
    return !!(incoming && existing && incoming.kind === existing.kind && incoming.value < existing.value);
  }

  function normalizeStatsPayload(payload) {
    if (!payload || typeof payload !== "object") {
      return null;
    }
    const values = payload.values && typeof payload.values === "object" ? payload.values : {};
    return {
      ...payload,
      values,
      session_active: payload.session_active === true,
      _receivedAtMonoSec: monotonicNowMs() / 1000,
    };
  }

  function normalizeTargetWindowRect(rect) {
    if (!rect || typeof rect !== "object") {
      return null;
    }

    const left = Number(rect.left);
    const top = Number(rect.top);
    const right = Number(rect.right ?? (left + Number(rect.width)));
    const bottom = Number(rect.bottom ?? (top + Number(rect.height)));
    if (![left, top, right, bottom].every(Number.isFinite) || right <= left || bottom <= top) {
      return null;
    }

    return {
      left,
      top,
      right,
      bottom,
      width: right - left,
      height: bottom - top,
    };
  }

  function normalizeMagpieInfo(rawInfo) {
    return window.GSMMagpie?.normalizeMagpieInfo(rawInfo) || null;
  }

  function formatInteger(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) {
      return "0";
    }
    const i18n = typeof window !== "undefined" ? window.GSMOverlayI18n : globalThis.GSMOverlayI18n;
    const locale = i18n && typeof i18n.intlLocale === "function" ? i18n.intlLocale() : undefined;
    return locale ? Math.round(numeric).toLocaleString(locale) : Math.round(numeric).toLocaleString();
  }

  function formatDuration(value) {
    const totalSeconds = Math.max(0, Math.floor(Number(value) || 0));
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    if (hours > 0) {
      return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
    }
    return `${minutes}:${String(seconds).padStart(2, "0")}`;
  }

  function formatValue(value, format) {
    if (format === "duration") {
      return formatDuration(value);
    }
    return formatInteger(value);
  }

  function selectedStatsPayload() {
    return state.settings.liveStatsScope === "today" ? state.todayPayload : state.payload;
  }

  function requestTodayStats(reason = "refresh", force = false) {
    if (state.settings.liveStatsScope !== "today" || !state.settings.showLiveStats || !ipcRenderer) {
      return;
    }
    const now = monotonicNowMs();
    if (!force && state.lastTodayStatsRequest !== null) {
      const elapsed = now - state.lastTodayStatsRequest;
      if (elapsed >= 0 && elapsed < 1000) {
        return;
      }
    }
    state.lastTodayStatsRequest = now;
    ipcRenderer.send("request-live-stats-today", { reason });
  }

  function expireTodayPayload() {
    const payload = state.todayPayload;
    if (!payload || payload.expired) {
      return false;
    }
    const nowSec = Date.now() / 1000;
    const periodEnd = finiteNumber(payload.period_end);
    const periodStart = finiteNumber(payload.period_start);
    const pastEnd = periodEnd !== null && nowSec >= periodEnd;
    const beforeStart = periodStart !== null && nowSec < periodStart;
    if (!pastEnd && !beforeStart) {
      return false;
    }
    state.todayPayload = {
      ...payload,
      expired: true,
      session_active: false,
      values: Object.fromEntries(FIELD_KEYS.map((key) => [key, 0])),
    };
    return true;
  }

  // Daily raw time advances within the current session, replacing gaps over
  // the raw-time limit with their active-time estimate.
  function liveFieldValue(key, payloadValue) {
    if (key === "raw_reading_time") {
      const payload = selectedStatsPayload();
      if (payload?.scope === "today" && payload.session_active) {
        const lastLineAge = finiteNumber(payload.last_line_age_seconds);
        const receivedAt = finiteNumber(payload._receivedAtMonoSec);
        if (lastLineAge !== null && receivedAt !== null) {
          const sinceReceived = Math.max(0, monotonicNowMs() / 1000 - receivedAt);
          const expiresIn = finiteNumber(payload.session_expires_in_seconds);
          const elapsed = expiresIn !== null ? Math.min(sinceReceived, Math.max(0, expiresIn)) : sinceReceived;
          const gapLimit = finiteNumber(payload.raw_time_gap_limit_seconds);
          const activeGap = finiteNumber(payload.raw_time_pending_active_seconds);
          if (gapLimit !== null && activeGap !== null) {
            const initialGap = Math.max(0, lastLineAge);
            const creditedGap = (gap) => gap > gapLimit ? Math.min(gap, activeGap) : gap;
            return Number(payloadValue || 0) - creditedGap(initialGap) + creditedGap(initialGap + elapsed);
          }
          return Number(payloadValue || 0) + elapsed;
        }
        const updatedAt = finiteNumber(payload.updated_at);
        if (updatedAt !== null) {
          const expiresAt = finiteNumber(payload.session_expires_at);
          const periodEnd = finiteNumber(payload.period_end);
          const end = Math.min(
            Date.now() / 1000,
            periodEnd !== null ? periodEnd : Infinity,
            expiresAt !== null ? expiresAt : Infinity
          );
          const elapsed = Math.max(0, end - updatedAt);
          const gapLimit = finiteNumber(payload.raw_time_gap_limit_seconds);
          const activeGap = finiteNumber(payload.raw_time_pending_active_seconds);
          const lastLineTime = finiteNumber(payload.last_line_time);
          if (gapLimit !== null && activeGap !== null && lastLineTime !== null) {
            const initialGap = Math.max(0, updatedAt - lastLineTime);
            const creditedGap = (gap) => gap > gapLimit ? Math.min(gap, activeGap) : gap;
            return Number(payloadValue || 0) - creditedGap(initialGap) + creditedGap(initialGap + elapsed);
          }
          return Number(payloadValue || 0) + elapsed;
        }
      }
      if (payload?.scope !== "today" && payload?.session_active) {
        const baseElapsed = finiteNumber(payload.session_elapsed_seconds);
        const receivedAt = finiteNumber(payload._receivedAtMonoSec);
        if (baseElapsed !== null && receivedAt !== null) {
          return Math.max(0, baseElapsed + Math.max(0, monotonicNowMs() / 1000 - receivedAt));
        }
        const sessionStart = finiteNumber(payload.session_start_time);
        if (sessionStart !== null) {
          return Math.max(0, Date.now() / 1000 - sessionStart);
        }
      }
    }
    return payloadValue;
  }

  // Re-render only the value cells that advance on their own (raw time), plus
  // the Pomodoro countdown.
  function updateLiveTimes() {
    if (expireTodayPayload() && state.settings.liveStatsScope === "today") {
      render();
      requestTodayStats("refresh", true);
    }
    if (state.settings.liveStatsScope === "today") {
      const elapsedSinceRequest = state.lastTodayStatsRequest === null
        ? Infinity
        : monotonicNowMs() - state.lastTodayStatsRequest;
      if (elapsedSinceRequest < 0 || elapsedSinceRequest >= 5000) {
        requestTodayStats();
      }
    }
    const payload = selectedStatsPayload();
    if (state.grid && payload?.session_active) {
      const values = payload.values || {};
      state.grid.querySelectorAll('[data-field-key="raw_reading_time"]').forEach((cell) => {
        setText(cell, formatValue(liveFieldValue("raw_reading_time", values.raw_reading_time), cell.dataset.fieldFormat));
      });
    }
    renderPomodoro();
  }

  function syncTickTimer() {
    const statsVisible = isStatsModeVisible() && state.windowAvailable && document.visibilityState !== "hidden";
    const needsTick = statsVisible && (
      state.settings.liveStatsScope === "today" ||
      (state.visible && selectedStatsPayload()?.session_active && state.settings.liveStatsFields.raw_reading_time !== false) ||
      (state.visible && state.pomodoro?.enabled && state.pomodoro.running)
    );
    if (needsTick && state.tickTimer === null) {
      state.tickTimer = setInterval(updateLiveTimes, 1000);
    } else if (!needsTick && state.tickTimer !== null) {
      clearInterval(state.tickTimer);
      state.tickTimer = null;
    }
  }

  function isStatsModeVisible() {
    const mode = normalizeVisibilityMode(state.settings.liveStatsVisibilityMode);
    return state.settings.showLiveStats === true && (mode === "all" || mode === "stats");
  }

  function isGoalsModeVisible() {
    const mode = normalizeVisibilityMode(state.settings.liveStatsVisibilityMode);
    return state.settings.showLiveGoals === true && (mode === "all" || mode === "goals");
  }

  function pomodoroRemainingSeconds(pomodoro) {
    const remainingMs = finiteNumber(pomodoro.remainingMs);
    if (pomodoro.running) {
      const receivedAt = finiteNumber(pomodoro.receivedAtMono);
      if (remainingMs !== null && receivedAt !== null) {
        const elapsedMs = Math.max(0, monotonicNowMs() - receivedAt);
        return Math.max(0, (remainingMs - elapsedMs) / 1000);
      }
      const endTimestamp = finiteNumber(pomodoro.endTimestamp);
      if (endTimestamp !== null) {
        return Math.max(0, (endTimestamp - Date.now()) / 1000);
      }
    }
    return Math.max(0, (remainingMs ?? 0) / 1000);
  }

  function renderPomodoro() {
    const el = state.pomodoroEl;
    if (!el) {
      return;
    }
    const pomodoro = state.pomodoro;
    if (!isStatsModeVisible() || !pomodoro || !pomodoro.enabled) {
      el.classList.remove("visible", "break", "paused");
      return;
    }

    const isBreak = pomodoro.phase === "break";
    const remaining = pomodoroRemainingSeconds(pomodoro);
    const icon = isBreak ? "☕" : "🍅";
    let text = `${icon} ${formatDuration(remaining)}`;
    if (!pomodoro.running) {
      text += " ⏸";
    }
    setText(el, text);
    el.classList.add("visible");
    el.classList.toggle("break", isBreak);
    el.classList.toggle("paused", !pomodoro.running);
  }

  // Hours-based goals carry their progress/target in hours; show them in minutes
  // so the today view reads e.g. 31 / 120 instead of a rounded 0 / 2.
  function formatGoalTodayValue(value, metricType) {
    const base = String(metricType || "").replace(/_static$/, "");
    if (base === "hours") {
      return formatInteger((Number(value) || 0) * 60);
    }
    return formatInteger(value);
  }

  function isGoalCompleted(goal) {
    if (goal.view === "overall") {
      const progress = Number(goal.overall?.progress);
      const target = Number(goal.overall?.target);
      if (Number.isFinite(progress) && Number.isFinite(target) && target > 0) {
        return progress >= target;
      }
      return Number(goal.overall?.percent) >= 100;
    }

    const progress = Number(goal.today?.progress);
    const required = Number(goal.today?.required);
    return Number.isFinite(progress) && Number.isFinite(required) && required > 0 && progress >= required;
  }

  // Resolve goals that can render independently of the current hotkey visibility
  // mode, so the main process can omit an empty goals-only step from the cycle.
  function getRenderableGoals() {
    const goals = Array.isArray(state.goals) ? state.goals : [];
    const overlayGoals = state.settings.overlayGoals || {};
    return goals
      .map((goal) => {
        const cfg = overlayGoals[goal.id];
        if (!cfg || cfg.enabled !== true) {
          return null;
        }
        return { ...goal, view: cfg.view === "overall" ? "overall" : "today" };
      })
      .filter((goal) => goal && (!state.settings.hideCompletedGoals || !isGoalCompleted(goal)));
  }

  // The server feeds every active goal; the overlay decides which to show (and in
  // which view) via the overlayGoals setting configured in the settings window.
  function getVisibleGoals() {
    return isGoalsModeVisible() ? getRenderableGoals() : [];
  }

  function publishGoalsAvailability() {
    const available = getRenderableGoals().length > 0;
    if (state.goalsAvailable === available) {
      return;
    }
    state.goalsAvailable = available;
    if (ipcRenderer) {
      ipcRenderer.send("live-goals-availability-changed", { available });
    }
  }

  function renderGoals() {
    const el = state.goalsEl;
    if (!el) {
      return;
    }
    publishGoalsAvailability();
    const goals = getVisibleGoals();
    if (goals.length === 0) {
      el.replaceChildren();
      el.classList.remove("visible");
      return;
    }

    el.replaceChildren();
    goals.forEach((goal) => {
      const row = document.createElement("div");
      row.className = "gsm-live-goal";

      const label = document.createElement("span");
      label.className = "gsm-live-goal-label";
      setText(label, `${goal.icon || "🎯"} ${goal.name || _t("liveStats.goalFallback", null, "Goal")}`);
      row.appendChild(label);

      if (goal.view === "overall") {
        const percent = Math.max(0, Math.min(100, Number(goal.overall?.percent) || 0));
        const bar = document.createElement("span");
        bar.className = "gsm-live-goal-bar";
        const fill = document.createElement("span");
        fill.className = "gsm-live-goal-bar-fill";
        fill.style.width = `${percent}%`;
        bar.appendChild(fill);
        row.appendChild(bar);

        const value = document.createElement("span");
        value.className = "gsm-live-goal-value";
        setText(value, `${percent}%`);
        row.appendChild(value);
      } else {
        const value = document.createElement("span");
        value.className = "gsm-live-goal-value";
        const progress = formatGoalTodayValue(goal.today?.progress, goal.metric_type);
        const required = formatGoalTodayValue(goal.today?.required, goal.metric_type);
        const met = Number(goal.today?.progress) >= Number(goal.today?.required) && Number(goal.today?.required) > 0;
        setText(value, met ? `${progress} / ${required} ✓` : `${progress} / ${required}`);
        row.classList.toggle("met", met);
        row.appendChild(value);
      }

      el.appendChild(row);
    });
    el.classList.add("visible");
  }

  function handleGoalsUpdate(payload) {
    if (!payload || typeof payload !== "object" || !Array.isArray(payload.goals)) {
      return;
    }
    state.goals = payload.goals;
    renderGoals();
    updateVisibility();
    if (state.root) window.GSMWindowOcclusion?.refresh(state.root);
  }

  function handlePomodoroUpdate(payload) {
    if (!payload || typeof payload !== "object") {
      return;
    }
    state.pomodoro = {
      enabled: payload.enabled === true,
      phase: payload.phase === "break" ? "break" : "work",
      running: payload.running === true,
      endTimestamp: payload.endTimestamp,
      remainingMs: payload.remainingMs,
      receivedAtMono: monotonicNowMs(),
    };
    renderPomodoro();
    updateVisibility();
    if (state.root) window.GSMWindowOcclusion?.refresh(state.root);
  }

  // Render text as CSS generated content (data-text -> ::after) instead of a
  // DOM text node. Yomitan finds text via caretRangeFromPoint, which ignores
  // user-select/pointer-events but only returns real text nodes — so generated
  // content keeps the stats out of Yomitan scans/sentence extraction.
  function setText(element, text) {
    element.dataset.text = text;
  }

  function ensureRoot() {
    if (state.root) {
      return state.root;
    }

    const root = document.createElement("section");
    root.id = "gsm-live-stats";
    root.setAttribute("aria-live", "polite");

    const intakeWarning = document.createElement("div");
    intakeWarning.className = "gsm-live-stats-intake-warning";
    intakeWarning.setAttribute("role", "status");
    const intakePausedText = _t("liveStats.intakePaused", null, "Stats intake paused");
    intakeWarning.setAttribute("aria-label", intakePausedText);
    setText(intakeWarning, intakePausedText);

    const header = document.createElement("div");
    header.className = "gsm-live-stats-header";

    const title = document.createElement("span");
    setText(title, _t("liveStats.session", null, "Session"));
    header.appendChild(title);

    const status = document.createElement("span");
    status.className = "gsm-live-stats-status";
    status.setAttribute("aria-hidden", "true");
    header.appendChild(status);

    const pomodoro = document.createElement("div");
    pomodoro.className = "gsm-live-stats-pomodoro";

    const grid = document.createElement("div");
    grid.className = "gsm-live-stats-grid";

    const goals = document.createElement("div");
    goals.className = "gsm-live-stats-goals";

    root.appendChild(intakeWarning);
    root.appendChild(header);
    root.appendChild(pomodoro);
    root.appendChild(grid);
    root.appendChild(goals);
    document.body.appendChild(root);

    state.root = root;
    state.intakeWarning = intakeWarning;
    state.title = title;
    state.grid = grid;
    state.status = status;
    state.pomodoroEl = pomodoro;
    state.goalsEl = goals;
    updatePosition();
    return root;
  }

  function render() {
    ensureRoot();
    const intakePausedText = _t("liveStats.intakePaused", null, "Stats intake paused");
    state.intakeWarning.setAttribute("aria-label", intakePausedText);
    setText(state.intakeWarning, intakePausedText);
    setText(state.title, _t("liveStats.session", null, "Session"));
    renderPomodoro();
    renderGoals();
    state.root.classList.toggle("gsm-live-stats-one-line", state.settings.liveStatsLayoutV2 === "one-line");
    state.root.classList.toggle("gsm-live-stats-intake-paused", state.textIntakePaused);
    const statsVisible = isStatsModeVisible();
    state.root.classList.toggle("gsm-live-stats-stats-hidden", !statsVisible);
    const payload = selectedStatsPayload();
    state.status.classList.toggle("active", !!payload?.session_active && !state.textIntakePaused);
    state.grid.replaceChildren();

    if (!statsVisible) {
      updatePosition();
      updateVisibility();
      return;
    }

    if (!payload) {
      const empty = document.createElement("div");
      empty.className = "gsm-live-stats-empty";
      setText(empty, _t("liveStats.waitingForStats", null, "Waiting for stats"));
      state.grid.appendChild(empty);
      updateVisibility();
      window.GSMWindowOcclusion?.refresh(state.root);
      return;
    }

    const values = payload.values || {};
    state.fieldDefinitions = normalizeFieldDefinitions(payload.fields);
    const visibleFields = state.fieldDefinitions.filter((field) => state.settings.liveStatsFields[field.key] !== false);
    if (visibleFields.length === 0) {
      const empty = document.createElement("div");
      empty.className = "gsm-live-stats-empty";
      setText(empty, _t("liveStats.noFieldsSelected", null, "No fields selected"));
      state.grid.appendChild(empty);
      updateVisibility();
      window.GSMWindowOcclusion?.refresh(state.root);
      return;
    }

    visibleFields.forEach((field) => {
      const row = document.createElement("div");
      row.className = "gsm-live-stats-row";

      const label = document.createElement("span");
      label.className = "gsm-live-stats-label";
      setText(label, getFieldLabel(field));

      const value = document.createElement("span");
      value.className = "gsm-live-stats-value";
      value.dataset.fieldKey = field.key;
      value.dataset.fieldFormat = field.format;
      setText(value, formatValue(liveFieldValue(field.key, values[field.key]), field.format));

      row.appendChild(label);
      row.appendChild(value);
      state.grid.appendChild(row);
    });

    updatePosition();
    state.widgetRect = null;
    updateVisibility();
  }

  function clampPosition(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function getContentRect() {
    if (state.targetClientRect) {
      return state.targetClientRect;
    }

    if (!state.targetWindowRect) {
      return null;
    }

    const titleBarInset = Math.min(52, Math.max(30, state.targetWindowRect.height * 0.06));
    const top = Math.min(state.targetWindowRect.bottom, state.targetWindowRect.top + titleBarInset);
    return {
      ...state.targetWindowRect,
      top,
      height: Math.max(1, state.targetWindowRect.bottom - top),
    };
  }

  function mapRectThroughMagpie(rect) {
    if (!rect || !state.magpieInfo?.sourceRect || !state.magpieInfo?.destinationRect) {
      return rect;
    }

    const { sourceRect } = state.magpieInfo;
    const overlapsSource = (
      rect.right > sourceRect.left &&
      rect.left < sourceRect.right &&
      rect.bottom > sourceRect.top &&
      rect.top < sourceRect.bottom
    );
    if (!overlapsSource) {
      return rect;
    }

    return window.GSMMagpie.mapRectToMagpie(rect, state.magpieInfo);
  }

  function computeLiveStatsScale(areaWidth, areaHeight) {
    if (state.settings.liveStatsScaleWithWindow === false) {
      return LIVE_STATS_MAX_SCALE;
    }
    const w = Number(areaWidth);
    const h = Number(areaHeight);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
      return LIVE_STATS_MAX_SCALE;
    }
    const raw = Math.min(w / LIVE_STATS_SCALE_REF_WIDTH, h / LIVE_STATS_SCALE_REF_HEIGHT);
    const clamped = Math.min(LIVE_STATS_MAX_SCALE, Math.max(LIVE_STATS_MIN_SCALE, raw));
    return Math.round(clamped * 100) / 100;
  }

  function updatePosition() {
    const root = ensureRoot();
    const rect = mapRectThroughMagpie(getContentRect());
    const physicalBounds = state.displayInfo?.physicalBounds;
    const anchor = normalizeAnchor(state.settings.liveStatsAnchor);
    const hasActiveWindowArea = (
      state.settings.liveStatsPositionMode === "active-window" &&
      rect &&
      physicalBounds &&
      Number(physicalBounds.width) > 0 &&
      Number(physicalBounds.height) > 0
    );

    const scaleX = hasActiveWindowArea ? window.innerWidth / Number(physicalBounds.width) : 1;
    const scaleY = hasActiveWindowArea ? window.innerHeight / Number(physicalBounds.height) : 1;
    const scaleAreaW = hasActiveWindowArea ? rect.width * scaleX : window.innerWidth;
    const scaleAreaH = hasActiveWindowArea ? rect.height * scaleY : window.innerHeight;
    const hudScale = computeLiveStatsScale(scaleAreaW, scaleAreaH);
    const margin = Math.round(16 * hudScale);
    root.style.setProperty("--gsm-live-stats-scale", String(hudScale));

    const isLeft = anchor.endsWith("left");
    const isBottom = anchor.startsWith("bottom");

    if (hasActiveWindowArea) {
      const widgetRect = root.getBoundingClientRect();
      const widgetWidth = widgetRect.width || Math.round(220 * hudScale);
      const widgetHeight = widgetRect.height || Math.round(100 * hudScale);
      const areaLeft = (rect.left - Number(physicalBounds.x || 0)) * scaleX;
      const areaRight = (rect.right - Number(physicalBounds.x || 0)) * scaleX;
      const areaTop = (rect.top - Number(physicalBounds.y || 0)) * scaleY;
      const areaBottom = (rect.bottom - Number(physicalBounds.y || 0)) * scaleY;
      const left = isLeft ? areaLeft + margin : areaRight - widgetWidth - margin;
      const top = isBottom ? areaBottom - widgetHeight - margin : areaTop + margin;

      root.style.setProperty("--gsm-live-stats-x", `${Math.round(clampPosition(left, margin, window.innerWidth - widgetWidth - margin))}px`);
      root.style.setProperty("--gsm-live-stats-y", `${Math.round(clampPosition(top, margin, window.innerHeight - widgetHeight - margin))}px`);
      root.style.setProperty("--gsm-live-stats-right", "auto");
      root.style.setProperty("--gsm-live-stats-bottom", "auto");
    } else {
      root.style.setProperty("--gsm-live-stats-x", isLeft ? `${margin}px` : "auto");
      root.style.setProperty("--gsm-live-stats-right", isLeft ? "auto" : `${margin}px`);
      root.style.setProperty("--gsm-live-stats-y", isBottom ? "auto" : `${margin}px`);
      root.style.setProperty("--gsm-live-stats-bottom", isBottom ? `${margin}px` : "auto");
    }

    // The game window or widget layout can move beneath a stationary pointer.
    state.widgetRect = null;
    updateVisibility();
    window.GSMWindowOcclusion?.refresh(root);
  }

  function clearHideTimer() {
    if (state.hideTimer !== null) {
      clearTimeout(state.hideTimer);
      state.hideTimer = null;
    }
  }

  function setVisible(visible) {
    ensureRoot().classList.toggle("gsm-live-stats-visible", visible);
    state.visible = visible;
    syncTickTimer();
  }

  function updateVisibility() {
    const statsVisible = isStatsModeVisible();
    const statsActive = statsVisible && selectedStatsPayload() !== null;
    const pomodoroActive = statsVisible && !!(state.pomodoro && state.pomodoro.enabled);
    const goalsActive = getVisibleGoals().length > 0;
    const enabled = statsActive || pomodoroActive || goalsActive;
    const root = ensureRoot();
    const hiddenForWindowMove = state.settings.liveStatsPositionMode === "active-window" && state.windowMoving;
    root.classList.toggle("gsm-live-stats-window-moving-hidden", hiddenForWindowMove);
    if (hiddenForWindowMove) {
      setVisible(false);
      return;
    }
    const hiddenForTextOverlap = state.settings.hideLiveStatsOnTextOverlap && state.hiddenForTextOverlap;
    root.classList.toggle("gsm-live-stats-text-overlap-hidden", hiddenForTextOverlap);
    // The widget stays click-through, so use the shared viewport pointer feed
    // instead of DOM hover targets (including Magpie's projected cursor).
    const pointer = state.pointerPosition;
    let rect = null;
    if (pointer) {
      rect = state.widgetRect;
      if (!rect) {
        rect = root.getBoundingClientRect();
        if (rect && (rect.width > 0 || rect.height > 0)) {
          state.widgetRect = rect;
        }
      }
    }
    const hiddenForPointerHover = !!(pointer && rect &&
      pointer.x >= rect.left && pointer.x < rect.right &&
      pointer.y >= rect.top && pointer.y < rect.bottom);
    root.classList.toggle("gsm-live-stats-hover-hidden", hiddenForPointerHover);
    if (hiddenForPointerHover) {
      setVisible(false);
      return;
    }
    // Intake can stay paused with no new text or visible stats. Keep the warning
    // pinned; CSS collapses overlapping stats to just the compact warning.
    if (state.textIntakePaused) {
      setVisible(true);
      return;
    }
    if (!enabled) {
      setVisible(false);
      return;
    }

    if (hiddenForTextOverlap) {
      setVisible(false);
      return;
    }

    // Keep the widget pinned while a Pomodoro is enabled so the countdown stays
    // on screen even in auto-hide / new-line display modes.
    if (state.settings.liveStatsDisplayModeV2 === "always" || pomodoroActive || goalsActive) {
      setVisible(true);
      return;
    }

    setVisible(state.temporarilyVisible);
  }

  function rectanglesOverlap(a, b) {
    return a.right > b.left && a.left < b.right && a.bottom > b.top && a.top < b.bottom;
  }

  function handleTextBoundsUpdate(bounds) {
    if (!Array.isArray(bounds)) {
      return;
    }

    if (!state.settings.hideLiveStatsOnTextOverlap) {
      state.hiddenForTextOverlap = false;
      updateVisibility();
      return;
    }

    const measured = ensureRoot().getBoundingClientRect();
    state.widgetRect = measured && (measured.width > 0 || measured.height > 0) ? measured : null;
    const widgetRect = normalizeTargetWindowRect(measured);
    if (!widgetRect) {
      return;
    }

    const textRects = bounds
      .map((rect) => normalizeTargetWindowRect(rect))
      .filter(Boolean);
    if (bounds.length > 0 && textRects.length === 0) {
      return;
    }

    state.hiddenForTextOverlap = textRects.some((rect) => rectanglesOverlap(rect, widgetRect));
    updateVisibility();
  }

  function revealForUpdate() {
    if (state.settings.liveStatsDisplayModeV2 === "always") {
      state.temporarilyVisible = true;
      updateVisibility();
      return;
    }

    clearHideTimer();
    state.temporarilyVisible = true;
    updateVisibility();

    const hideAfterSeconds = state.settings.liveStatsAutoHideSeconds;
    if (hideAfterSeconds > 0) {
      state.hideTimer = setTimeout(() => {
        state.temporarilyVisible = false;
        state.hideTimer = null;
        updateVisibility();
      }, hideAfterSeconds * 1000);
    }
  }

  function handleStatsUpdate(payload) {
    const normalizedPayload = normalizeStatsPayload(payload);
    if (!normalizedPayload) {
      return;
    }

    const order = payloadOrder(normalizedPayload);
    if (normalizedPayload.reason === "connect" && order?.kind === "seq") {
      if (isOlderOrder(order, state.intakeStateOrder)) state.intakeStateOrder = null;
      if (isOlderOrder(order, state.gameChangedOrder)) state.gameChangedOrder = null;
      if (state.todayPayload && isOlderOrder(order, payloadOrder(state.todayPayload))) {
        state.todayPayload = null;
      }
    }

    // Pause state belongs to intake, not the selected Session/Today scope.
    // A slow daily snapshot must not undo a newer pause/resume notification.
    if (typeof normalizedPayload.text_intake_paused === "boolean") {
      if (!isOlderOrder(order, state.intakeStateOrder)) {
        const changed = state.textIntakePaused !== normalizedPayload.text_intake_paused;
        state.textIntakePaused = normalizedPayload.text_intake_paused;
        if (order) state.intakeStateOrder = order;
        if (changed) render();
      }
    }

    const scope = normalizedPayload.scope === "today" ? "today" : "session";
    const hasGameName = typeof normalizedPayload.game_name === "string" && (
      scope === "today" || normalizedPayload.game_name !== "" || normalizedPayload.reason === "game_changed"
    );
    let gameChanged = false;
    if (hasGameName) {
      if (isOlderOrder(order, state.gameChangedOrder)) return;
      if (normalizedPayload.game_name !== state.gameName) {
        gameChanged = state.gameName !== null;
        state.gameName = normalizedPayload.game_name;
        state.gameChangedOrder = order;
        if (gameChanged) {
          state.payload = null;
          state.todayPayload = null;
        }
      }
    }
    const hadPayload = selectedStatsPayload() !== null;
    if (scope === "today") {
      if (state.todayPayload && isOlderOrder(order, payloadOrder(state.todayPayload))) {
        return;
      }
      state.todayPayload = normalizedPayload;
      expireTodayPayload();
    } else {
      state.payload = normalizedPayload;
    }
    if (scope !== state.settings.liveStatsScope) {
      if (gameChanged) render();
      if (state.settings.liveStatsScope === "today") {
        requestTodayStats(gameChanged ? "game_changed" : normalizedPayload.reason || "update", gameChanged);
      }
      return;
    }
    render();
    // Refreshing saved totals must not keep brief display mode visible forever.
    if (scope === "session" || !hadPayload || normalizedPayload.reason !== "refresh") {
      revealForUpdate();
    }
  }

  function handleWindowState(payload) {
    if (!payload || typeof payload !== "object") {
      return;
    }
    state.targetWindowRect = normalizeTargetWindowRect(payload.target_window_rect);
    state.targetClientRect = normalizeTargetWindowRect(payload.target_client_rect);
    state.magpieInfo = normalizeMagpieInfo(payload.magpie_info);
    const wasAvailable = state.windowAvailable;
    const wasMoving = state.windowMoving;
    state.windowAvailable = !["minimized", "obscured", "closed"].includes(payload.data);
    state.windowMoving = payload.window_moving === true;
    if ((state.windowAvailable && !wasAvailable) || (wasMoving && !state.windowMoving)) updateLiveTimes();
    syncTickTimer();
    updatePosition();
  }

  function applySettings(settings = {}) {
    const wasTodayEnabled = state.settings.liveStatsScope === "today" && state.settings.showLiveStats;
    state.settings = normalizeSettings(settings);
    if (!wasTodayEnabled && state.settings.liveStatsScope === "today" && state.settings.showLiveStats) {
      requestTodayStats("scope_changed", true);
    }
    expireTodayPayload();
    if (!state.settings.hideLiveStatsOnTextOverlap) {
      state.hiddenForTextOverlap = false;
    }
    updatePosition();
    render();
  }

  function setDisplayInfo(displayInfo) {
    state.displayInfo = displayInfo && typeof displayInfo === "object" ? displayInfo : null;
    updatePosition();
  }

  function init() {
    ensureRoot();
    render();
    window.dispatchEvent(new Event("gsm-overlay-hover-request"));
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "hidden") updateLiveTimes();
    syncTickTimer();
  });

  window.GSMLiveStatsWidget = {
    applySettings,
    handleStatsUpdate,
    handleWindowState,
    handlePomodoroUpdate,
    handleGoalsUpdate,
    handleTextBoundsUpdate,
    setDisplayInfo,
  };

  window.addEventListener("gsm-live-goals-update", (event) => {
    handleGoalsUpdate(event.detail);
  });

  window.addEventListener("gsm-live-stats-update", (event) => {
    handleStatsUpdate(event.detail);
  });

  window.addEventListener("gsm-window-state-update", (event) => {
    handleWindowState(event.detail);
  });

  window.addEventListener("gsm-overlay-hover", (event) => {
    const point = event.detail;
    state.pointerPosition = point?.active && Number.isFinite(point.x) && Number.isFinite(point.y)
      ? { x: point.x, y: point.y }
      : null;
    updateVisibility();
  });

  window.addEventListener("resize", () => {
    updatePosition();
  });

  if (ipcRenderer) {
    ipcRenderer.on("load-settings", (_event, settings) => {
      applySettings(settings);
    });
    ipcRenderer.on("settings-updated", (_event, settings) => {
      applySettings(settings);
    });
    ipcRenderer.on("display-info", (_event, displayInfo) => {
      setDisplayInfo(displayInfo);
    });
    ipcRenderer.on("pomodoro-update", (_event, payload) => {
      handlePomodoroUpdate(payload);
    });
  }

  const i18n = typeof window !== "undefined" ? window.GSMOverlayI18n : globalThis.GSMOverlayI18n;
  if (i18n && typeof i18n.onChange === "function") {
    i18n.onChange(() => {
      if (state.root) {
        render();
      }
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    init();
  }
})();
