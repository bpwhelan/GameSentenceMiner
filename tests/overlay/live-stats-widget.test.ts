import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';

type LiveStatsWidget = {
  applySettings: (settings: Record<string, unknown>) => void;
  handleGoalsUpdate: (payload: { goals: unknown[] }) => void;
  handleStatsUpdate: (payload: Record<string, unknown>) => void;
  handleTextBoundsUpdate: (rects: Array<Record<string, number>>) => void;
  handlePomodoroUpdate: (payload: Record<string, unknown>) => void;
};

const widgetSource = readFileSync(resolve(process.cwd(), 'GSM_Overlay/live_stats_widget.js'), 'utf8');
const settingsHtml = readFileSync(resolve(process.cwd(), 'GSM_Overlay/settings.html'), 'utf8');
const settingsBindings = readFileSync(resolve(process.cwd(), 'GSM_Overlay/settings/bindings.js'), 'utf8');
const overlayHtml = readFileSync(resolve(process.cwd(), 'GSM_Overlay/index.html'), 'utf8');

function loadWidget(): { dom: JSDOM; ipcSend: ReturnType<typeof vi.fn>; widget: LiveStatsWidget } {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    runScripts: 'outside-only',
    url: 'http://localhost/',
  });
  const ipcSend = vi.fn();
  (dom.window as unknown as { require: (moduleId: string) => unknown }).require = (moduleId) => {
    if (moduleId !== 'electron') {
      throw new Error(`Unexpected module request: ${moduleId}`);
    }
    return { ipcRenderer: { on: vi.fn(), send: ipcSend } };
  };
  vi.spyOn(dom.window.console, 'warn').mockImplementation(() => undefined);
  dom.window.eval(widgetSource);
  dom.window.document.dispatchEvent(new dom.window.Event('DOMContentLoaded'));

  return {
    dom,
    ipcSend,
    widget: (dom.window as unknown as { GSMLiveStatsWidget: LiveStatsWidget }).GSMLiveStatsWidget,
  };
}

function goal(id: string, view: 'today' | 'overall', completed: boolean) {
  return {
    id,
    name: id,
    metric_type: 'characters',
    today: { progress: completed ? 10 : 4, required: 10, has_target: true },
    overall: { progress: completed ? 100 : 40, target: 100, percent: completed ? 100 : 40 },
    view,
  };
}

function configureGoals(widget: LiveStatsWidget, hideCompletedGoals?: boolean) {
  widget.applySettings({
    showLiveStats: false,
    showLiveGoals: true,
    liveStatsVisibilityMode: 'goals',
    hideCompletedGoals,
    overlayGoals: {
      today_complete: { enabled: true, view: 'today' },
      today_incomplete: { enabled: true, view: 'today' },
      overall_complete: { enabled: true, view: 'overall' },
      overall_incomplete: { enabled: true, view: 'overall' },
    },
  });
}

function renderedGoalLabels(dom: JSDOM): string[] {
  return Array.from(dom.window.document.querySelectorAll('.gsm-live-goal-label'))
    .map((element) => element.getAttribute('data-text') || '');
}

function rect(left: number, top: number, right: number, bottom: number) {
  return {
    left,
    top,
    right,
    bottom,
    width: right - left,
    height: bottom - top,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('stats intake pause warning', () => {
  it.each(['one-line', 'stacked'])('stays visible with stats disabled in %s layout and clears on resume', (layout) => {
    const { dom, widget } = loadWidget();
    widget.applySettings({ showLiveStats: false, showLiveGoals: false, liveStatsVisibilityMode: 'hidden', liveStatsLayoutV2: layout });
    dom.window.dispatchEvent(new dom.window.CustomEvent('gsm-live-stats-update', {
      detail: { reason: 'connect', updated_at: 100, text_intake_paused: true, session_active: false },
    }));

    const root = dom.window.document.querySelector('#gsm-live-stats')!;
    const warning = root.querySelector('.gsm-live-stats-intake-warning');
    expect(root.classList.contains('gsm-live-stats-visible')).toBe(true);
    expect(root.classList.contains('gsm-live-stats-intake-paused')).toBe(true);
    expect(warning?.getAttribute('data-text')).toBe('Stats intake paused');
    expect(warning?.getAttribute('aria-label')).toBe('Stats intake paused');
    // Keep the warning out of dictionary text scans, like the other stats text.
    expect(warning?.textContent).toBe('');

    widget.handleStatsUpdate({ updated_at: 101, text_intake_paused: false });
    expect(root.classList.contains('gsm-live-stats-intake-paused')).toBe(false);
    expect(root.classList.contains('gsm-live-stats-visible')).toBe(false);
    dom.window.close();
  });

  it('survives auto-hide and text overlap until intake resumes', () => {
    vi.useFakeTimers();
    const { dom, widget } = loadWidget();
    dom.window.setTimeout = setTimeout as unknown as typeof dom.window.setTimeout;
    dom.window.clearTimeout = clearTimeout as unknown as typeof dom.window.clearTimeout;
    widget.applySettings({ liveStatsDisplayModeV2: 'new-line', liveStatsAutoHideSeconds: 1 });
    widget.handleStatsUpdate({ updated_at: 100, text_intake_paused: true });
    const root = dom.window.document.querySelector<HTMLElement>('#gsm-live-stats')!;
    root.getBoundingClientRect = vi.fn(() => rect(800, 10, 1000, 110) as DOMRect);
    widget.handleTextBoundsUpdate([rect(850, 40, 900, 80)]);
    vi.advanceTimersByTime(15 * 60 * 1000);
    expect(root.classList.contains('gsm-live-stats-visible')).toBe(true);

    widget.handleStatsUpdate({ updated_at: 101, text_intake_paused: false });
    expect(root.classList.contains('gsm-live-stats-visible')).toBe(false);
    dom.window.close();
  });

  it('updates immediately in Today mode and ignores stale daily pause state', () => {
    const { dom, widget } = loadWidget();
    widget.applySettings({ liveStatsScope: 'today', showLiveStats: false });
    const root = dom.window.document.querySelector('#gsm-live-stats')!;
    widget.handleStatsUpdate({ scope: 'session', updated_at: 200, text_intake_paused: true });
    expect(root.classList.contains('gsm-live-stats-intake-paused')).toBe(true);
    widget.handleStatsUpdate({ scope: 'today', updated_at: 199, text_intake_paused: false });
    expect(root.classList.contains('gsm-live-stats-intake-paused')).toBe(true);
    widget.handleStatsUpdate({ scope: 'session', updated_at: 201, text_intake_paused: false });
    expect(root.classList.contains('gsm-live-stats-intake-paused')).toBe(false);
    widget.handleStatsUpdate({ scope: 'today', updated_at: 200, text_intake_paused: true });
    expect(root.classList.contains('gsm-live-stats-intake-paused')).toBe(false);
    dom.window.close();
  });
});

describe('live stats Session/Today scope', () => {
  const now = new Date('2026-10-05T12:00:00Z').getTime();

  function payload(scope: 'session' | 'today', totalCharacters: number, active = false) {
    return {
      type: 'live_stats_update',
      scope,
      reason: 'refresh',
      updated_at: now / 1000,
      session_active: active,
      session_start_time: now / 1000 - 30,
      last_line_time: now / 1000 - 10,
      session_expires_at: now / 1000 + 1800,
      period_end: now / 1000 + 3600,
      values: {
        chars_per_hour: 7200,
        total_characters: totalCharacters,
        active_reading_time: 30,
        raw_reading_time: scope === 'today' ? 120 : 30,
        cards_mined: 2,
      },
    };
  }

  function value(dom: JSDOM, key: string) {
    return dom.window.document.querySelector(`[data-field-key="${key}"]`)?.getAttribute('data-text');
  }

  it('offers Session by default and Today in saved overlay settings', () => {
    const dom = new JSDOM(settingsHtml);
    const select = dom.window.document.querySelector<HTMLSelectElement>('#liveStatsScope');
    expect(select?.value).toBe('session');
    expect(Array.from(select?.options ?? []).map((option) => option.value)).toEqual(['session', 'today']);
    expect(settingsBindings).toContain('createSelectBinding("liveStatsScope", "#liveStatsScope",');
    dom.window.close();
  });

  it('keeps the session default and switches to cached day totals immediately', () => {
    const { dom, widget } = loadWidget();
    vi.spyOn(dom.window.Date, 'now').mockReturnValue(now);
    // Existing backends send session snapshots without a scope.
    const session = payload('session', 20);
    delete (session as { scope?: string }).scope;
    widget.handleStatsUpdate(session);
    widget.handleStatsUpdate(payload('today', 500));
    expect(value(dom, 'total_characters')).toBe('20');

    widget.applySettings({ liveStatsScope: 'today' });
    expect(value(dom, 'total_characters')).toBe('500');
    widget.handleStatsUpdate(payload('session', 0));
    expect(value(dom, 'total_characters')).toBe('500');

    widget.applySettings({ liveStatsScope: 'unknown' });
    expect(value(dom, 'total_characters')).toBe('0');
    dom.window.close();
  });

  it('clears the previous game and immediately requests the selected game totals', () => {
    const { dom, ipcSend, widget } = loadWidget();
    vi.spyOn(dom.window.Date, 'now').mockReturnValue(now);
    widget.applySettings({ liveStatsScope: 'today' });
    widget.handleStatsUpdate({ ...payload('today', 500), game_name: 'First Game' });
    expect(value(dom, 'total_characters')).toBe('500');
    ipcSend.mockClear();

    widget.handleStatsUpdate({
      ...payload('session', 0), game_name: 'Second Game', reason: 'game_changed', updated_at: now / 1000 + 1,
    });
    expect(value(dom, 'total_characters')).not.toBe('500');
    expect(ipcSend).toHaveBeenCalledWith('request-live-stats-today', { reason: 'game_changed' });
    widget.handleStatsUpdate({ ...payload('today', 40), game_name: 'Second Game', updated_at: now / 1000 + 2 });
    expect(value(dom, 'total_characters')).toBe('40');

    // A query started before the switch must not bring back the old game.
    widget.handleStatsUpdate({ ...payload('today', 500), game_name: 'First Game' });
    expect(value(dom, 'total_characters')).toBe('40');

    widget.handleStatsUpdate({
      ...payload('session', 0), game_name: 'First Game', reason: 'game_changed', updated_at: now / 1000 + 3,
    });
    widget.handleStatsUpdate({ ...payload('today', 520), game_name: 'First Game', updated_at: now / 1000 + 4 });
    expect(value(dom, 'total_characters')).toBe('520');
    dom.window.close();
  });

  it('follows daily game changes after reconnect before the first live line', () => {
    const { dom, widget } = loadWidget();
    vi.spyOn(dom.window.Date, 'now').mockReturnValue(now);
    widget.applySettings({ liveStatsScope: 'today' });
    widget.handleStatsUpdate({ ...payload('session', 0), game_name: '', reason: 'connect' });
    widget.handleStatsUpdate({ ...payload('today', 500), game_name: 'First Game' });
    widget.handleStatsUpdate({ ...payload('today', 40), game_name: 'Second Game', updated_at: now / 1000 + 1 });
    expect(value(dom, 'total_characters')).toBe('40');
    // Old session metadata must not undo the newer active game.
    widget.handleStatsUpdate({ ...payload('session', 500), game_name: 'First Game' });
    expect(value(dom, 'total_characters')).toBe('40');
    dom.window.close();
  });

  it('ticks daily raw time from the accumulated total and freezes it while inactive', () => {
    vi.useFakeTimers();
    const { dom, widget } = loadWidget();
    let clock = now;
    vi.spyOn(dom.window.Date, 'now').mockImplementation(() => clock);
    widget.applySettings({ liveStatsScope: 'today' });
    widget.handleStatsUpdate(payload('today', 500, true));
    expect(value(dom, 'raw_reading_time')).toBe('2:00');

    clock += 10000;
    vi.advanceTimersByTime(1000);
    expect(value(dom, 'raw_reading_time')).toBe('2:10');
    widget.handleStatsUpdate(payload('today', 500, false));
    clock += 1800000;
    vi.advanceTimersByTime(1000);
    expect(value(dom, 'raw_reading_time')).toBe('2:00');
    dom.window.close();
  });

  it('replaces a pending daily gap with active time after thirty minutes without a refresh', () => {
    vi.useFakeTimers();
    const { dom, widget } = loadWidget();
    let clock = now;
    vi.spyOn(dom.window.Date, 'now').mockImplementation(() => clock);
    widget.applySettings({ liveStatsScope: 'today' });
    widget.handleStatsUpdate({
      ...payload('today', 500, true),
      session_expires_at: now / 1000 + 7200,
      raw_time_gap_limit_seconds: 1800,
      raw_time_pending_active_seconds: 25,
    });

    clock += 1790000;
    vi.advanceTimersByTime(1000);
    expect(value(dom, 'raw_reading_time')).toBe('31:50');
    clock += 1000;
    vi.advanceTimersByTime(1000);
    expect(value(dom, 'raw_reading_time')).toBe('2:15');

    widget.handleStatsUpdate({
      ...payload('today', 500, true),
      updated_at: clock / 1000,
      session_expires_at: now / 1000 + 7200,
      raw_time_gap_limit_seconds: 1800,
      raw_time_pending_active_seconds: 25,
      values: { ...payload('today', 500, true).values, raw_reading_time: 135 },
    });
    clock += 10000;
    vi.advanceTimersByTime(1000);
    expect(value(dom, 'raw_reading_time')).toBe('2:15');
    dom.window.close();
  });

  it('clears every daily field at cutover even without a new backend update', () => {
    vi.useFakeTimers();
    const { dom, widget } = loadWidget();
    let clock = now;
    vi.spyOn(dom.window.Date, 'now').mockImplementation(() => clock);
    widget.applySettings({ liveStatsScope: 'today' });
    const today = payload('today', 500, true);
    today.period_end = now / 1000 + 1;
    widget.handleStatsUpdate(today);

    clock += 1000;
    vi.advanceTimersByTime(1000);
    expect(value(dom, 'total_characters')).toBe('0');
    expect(value(dom, 'cards_mined')).toBe('0');
    expect(value(dom, 'active_reading_time')).toBe('0:00');
    expect(value(dom, 'raw_reading_time')).toBe('0:00');
    widget.handleStatsUpdate(today);
    expect(value(dom, 'total_characters')).toBe('0');
    dom.window.close();
  });

  it('requests fresh day totals only while Today stats are enabled', () => {
    vi.useFakeTimers();
    const { dom, ipcSend, widget } = loadWidget();
    vi.spyOn(dom.window.Date, 'now').mockReturnValue(now);
    ipcSend.mockClear();
    vi.advanceTimersByTime(6000);
    expect(ipcSend).not.toHaveBeenCalledWith('request-live-stats-today', expect.anything());

    widget.applySettings({ liveStatsScope: 'today' });
    expect(ipcSend).toHaveBeenCalledWith('request-live-stats-today', { reason: 'scope_changed' });
    ipcSend.mockClear();
    widget.applySettings({ showLiveStats: false });
    vi.advanceTimersByTime(6000);
    expect(ipcSend).not.toHaveBeenCalledWith('request-live-stats-today', expect.anything());
    dom.window.close();
  });

  it('allows brief daily stats to hide between background refreshes', () => {
    vi.useFakeTimers();
    const { dom, widget } = loadWidget();
    vi.spyOn(dom.window.Date, 'now').mockReturnValue(now);
    widget.applySettings({ liveStatsScope: 'today', liveStatsDisplayModeV2: 'new-line', liveStatsAutoHideSeconds: 1 });
    widget.handleStatsUpdate(payload('today', 500));
    expect(dom.window.document.querySelector('#gsm-live-stats')?.classList.contains('gsm-live-stats-visible')).toBe(true);
    vi.advanceTimersByTime(1000);
    widget.handleStatsUpdate(payload('today', 500));
    expect(dom.window.document.querySelector('#gsm-live-stats')?.classList.contains('gsm-live-stats-visible')).toBe(false);
    dom.window.close();
  });
});

describe('live stats resilience to system clock changes', () => {
  const baseWallMs = new Date('2026-10-05T12:00:00Z').getTime();

  function value(dom: JSDOM, key: string) {
    return dom.window.document.querySelector(`[data-field-key="${key}"]`)?.getAttribute('data-text');
  }

  it('keeps counting session stats, pause state, and raw time when the system clock jumps backward or forward', () => {
    vi.useFakeTimers();
    const { dom, widget } = loadWidget();
    let wallMs = baseWallMs;
    let monoMs = 10_000;
    vi.spyOn(dom.window.Date, 'now').mockImplementation(() => wallMs);
    vi.spyOn(dom.window.performance, 'now').mockImplementation(() => monoMs);

    widget.handleStatsUpdate({
      type: 'live_stats_update',
      reason: 'line',
      updated_seq: 1,
      updated_at: wallMs / 1000,
      game_name: 'Game A',
      text_intake_paused: false,
      session_active: true,
      session_start_time: wallMs / 1000 - 30,
      session_elapsed_seconds: 30,
      values: { total_characters: 100, active_reading_time: 25, raw_reading_time: 30, chars_per_hour: 14400, cards_mined: 0 },
    });
    expect(value(dom, 'total_characters')).toBe('100');
    expect(value(dom, 'raw_reading_time')).toBe('0:30');

    // System clock jumps backward 5 hours while 5 real seconds pass.
    wallMs -= 5 * 3600 * 1000;
    monoMs += 5000;
    vi.advanceTimersByTime(1000);
    expect(value(dom, 'raw_reading_time')).toBe('0:35');

    // Subsequent line updates and pause toggles must not be dropped by the earlier wall-clock timestamp.
    widget.handleStatsUpdate({
      type: 'live_stats_update',
      reason: 'line',
      updated_seq: 2,
      updated_at: wallMs / 1000,
      game_name: 'Game A',
      text_intake_paused: true,
      session_active: true,
      session_start_time: baseWallMs / 1000 - 30,
      session_elapsed_seconds: 35,
      values: { total_characters: 150, active_reading_time: 30, raw_reading_time: 35, chars_per_hour: 18000, cards_mined: 1 },
    });
    expect(value(dom, 'total_characters')).toBe('150');
    expect(value(dom, 'cards_mined')).toBe('1');
    expect(dom.window.document.querySelector('#gsm-live-stats')?.classList.contains('gsm-live-stats-intake-paused')).toBe(true);

    // System clock jumps forward 3 hours while 10 real seconds pass: raw time must not jump ahead.
    wallMs += 3 * 3600 * 1000;
    monoMs += 10_000;
    vi.advanceTimersByTime(1000);
    expect(value(dom, 'raw_reading_time')).toBe('0:45');

    // A stale out-of-order snapshot with a lower sequence is still ignored.
    widget.handleStatsUpdate({
      type: 'live_stats_update',
      scope: 'today',
      reason: 'refresh',
      updated_seq: 1,
      updated_at: baseWallMs / 1000,
      game_name: 'Game A',
      text_intake_paused: false,
      session_active: true,
      values: { total_characters: 999 },
    });
    expect(dom.window.document.querySelector('#gsm-live-stats')?.classList.contains('gsm-live-stats-intake-paused')).toBe(true);
    dom.window.close();
  });

  it('keeps updating and polling Today stats after a backward system clock jump and resets on prior-day rollover', () => {
    vi.useFakeTimers();
    const { dom, ipcSend, widget } = loadWidget();
    let wallMs = baseWallMs;
    let monoMs = 10_000;
    vi.spyOn(dom.window.Date, 'now').mockImplementation(() => wallMs);
    vi.spyOn(dom.window.performance, 'now').mockImplementation(() => monoMs);

    widget.applySettings({ liveStatsScope: 'today' });
    ipcSend.mockClear();

    const dayStart = wallMs / 1000 - 8 * 3600;
    const dayEnd = dayStart + 24 * 3600;
    widget.handleStatsUpdate({
      type: 'live_stats_update',
      scope: 'today',
      reason: 'refresh',
      updated_seq: 10,
      updated_at: wallMs / 1000,
      period_start: dayStart,
      period_end: dayEnd,
      game_name: 'Game A',
      session_active: true,
      last_line_age_seconds: 10,
      session_expires_in_seconds: 1790,
      raw_time_gap_limit_seconds: 1800,
      raw_time_pending_active_seconds: 25,
      values: { total_characters: 500, active_reading_time: 100, raw_reading_time: 120, chars_per_hour: 18000, cards_mined: 2 },
    });
    expect(value(dom, 'total_characters')).toBe('500');
    expect(value(dom, 'raw_reading_time')).toBe('2:00');

    // Jump wall clock backward 2 hours within the same stats day while 6 real seconds pass.
    wallMs -= 2 * 3600 * 1000;
    monoMs += 6000;
    vi.advanceTimersByTime(1000);
    expect(value(dom, 'raw_reading_time')).toBe('2:06');
    expect(ipcSend).toHaveBeenCalledWith('request-live-stats-today', { reason: 'refresh' });

    // Newer Today snapshot with lower wall-clock updated_at must be accepted via updated_seq.
    widget.handleStatsUpdate({
      type: 'live_stats_update',
      scope: 'today',
      reason: 'line',
      updated_seq: 11,
      updated_at: wallMs / 1000,
      period_start: dayStart,
      period_end: dayEnd,
      game_name: 'Game A',
      session_active: true,
      last_line_age_seconds: 0,
      session_expires_in_seconds: 1800,
      raw_time_gap_limit_seconds: 1800,
      raw_time_pending_active_seconds: 25,
      values: { total_characters: 540, active_reading_time: 106, raw_reading_time: 126, chars_per_hour: 18339, cards_mined: 2 },
    });
    expect(value(dom, 'total_characters')).toBe('540');

    // Jumping wall clock backward before period_start clears stale day totals and requests the new day.
    ipcSend.mockClear();
    wallMs = (dayStart - 60) * 1000;
    monoMs += 1000;
    vi.advanceTimersByTime(1000);
    expect(value(dom, 'total_characters')).toBe('0');
    expect(ipcSend).toHaveBeenCalledWith('request-live-stats-today', { reason: 'refresh' });
    dom.window.close();
  });

  it('resets sequence watermarks on reconnect when a restarted backend resumes from sequence 1', () => {
    const { dom, widget } = loadWidget();
    widget.handleStatsUpdate({
      type: 'live_stats_update',
      reason: 'line',
      updated_seq: 50,
      game_name: 'Game A',
      text_intake_paused: true,
      session_active: true,
      values: { total_characters: 200 },
    });
    expect(value(dom, 'total_characters')).toBe('200');

    widget.handleStatsUpdate({
      type: 'live_stats_update',
      reason: 'connect',
      updated_seq: 1,
      game_name: 'Game A',
      text_intake_paused: false,
      session_active: true,
      values: { total_characters: 25 },
    });
    expect(value(dom, 'total_characters')).toBe('25');
    expect(dom.window.document.querySelector('#gsm-live-stats')?.classList.contains('gsm-live-stats-intake-paused')).toBe(false);
    dom.window.close();
  });

  it('keeps Pomodoro countdown monotonic across wall-clock jumps', () => {
    vi.useFakeTimers();
    const { dom, widget } = loadWidget();
    let wallMs = baseWallMs;
    let monoMs = 10_000;
    vi.spyOn(dom.window.Date, 'now').mockImplementation(() => wallMs);
    vi.spyOn(dom.window.performance, 'now').mockImplementation(() => monoMs);

    widget.handlePomodoroUpdate({
      enabled: true,
      phase: 'work',
      running: true,
      remainingMs: 60_000,
      endTimestamp: wallMs + 60_000,
    });
    expect(dom.window.document.querySelector('.gsm-live-stats-pomodoro')?.getAttribute('data-text')).toBe('🍅 1:00');

    // Jump wall clock backward by 1 hour while 10 real seconds pass.
    wallMs -= 3600 * 1000;
    monoMs += 10_000;
    vi.advanceTimersByTime(1000);
    expect(dom.window.document.querySelector('.gsm-live-stats-pomodoro')?.getAttribute('data-text')).toBe('🍅 0:50');

    // Jump wall clock forward by 2 hours while 5 more real seconds pass.
    wallMs += 2 * 3600 * 1000;
    monoMs += 5000;
    vi.advanceTimersByTime(1000);
    expect(dom.window.document.querySelector('.gsm-live-stats-pomodoro')?.getAttribute('data-text')).toBe('🍅 0:45');
    dom.window.close();
  });
});

describe('live stats idle work', () => {
  it('has no heartbeat with disabled or inactive session stats, and restarts for live time', () => {
    vi.useFakeTimers();
    const { dom, widget } = loadWidget();
    widget.applySettings({ showLiveStats: false, showLiveGoals: false });
    expect(vi.getTimerCount()).toBe(0);
    widget.applySettings({ showLiveStats: true });
    widget.handleStatsUpdate({ session_active: false, values: { raw_reading_time: 30 } });
    expect(vi.getTimerCount()).toBe(0);
    widget.handleStatsUpdate({ session_active: true, session_start_time: Date.now() / 1000 - 30 });
    expect(vi.getTimerCount()).toBe(1);
    widget.applySettings({ showLiveStats: false });
    expect(vi.getTimerCount()).toBe(0);
    dom.window.close();
  });

  it('stops live time work for an obscured game and catches up immediately when restored', () => {
    vi.useFakeTimers();
    const { dom, widget } = loadWidget();
    let now = Date.now();
    vi.spyOn(dom.window.Date, 'now').mockImplementation(() => now);
    widget.handleStatsUpdate({ session_active: true, session_start_time: now / 1000 - 30 });
    expect(vi.getTimerCount()).toBe(1);
    dom.window.dispatchEvent(new dom.window.CustomEvent('gsm-window-state-update', { detail: { data: 'obscured' } }));
    expect(vi.getTimerCount()).toBe(0);
    now += 10000;
    dom.window.dispatchEvent(new dom.window.CustomEvent('gsm-window-state-update', { detail: { data: 'active' } }));
    expect(vi.getTimerCount()).toBe(1);
    expect(dom.window.document.querySelector('[data-field-key="raw_reading_time"]')?.getAttribute('data-text')).toBe('0:40');
    dom.window.close();
  });

  it('keeps running Pomodoro countdowns live and sleeps while paused', () => {
    vi.useFakeTimers();
    const { dom, widget } = loadWidget();
    const publish = (running: boolean) => widget.handlePomodoroUpdate({
      enabled: true, running, remainingMs: 60000, endTimestamp: Date.now() + 60000,
    });
    publish(true);
    expect(vi.getTimerCount()).toBe(1);
    publish(false);
    expect(vi.getTimerCount()).toBe(0);
    dom.window.close();
  });
});

describe('live stats completed goals', () => {
  it('exposes a default-on completed-goal setting', () => {
    const dom = new JSDOM(settingsHtml);
    const checkbox = dom.window.document.querySelector<HTMLInputElement>('#hideCompletedGoals');

    expect(checkbox).not.toBeNull();
    expect(checkbox?.checked).toBe(true);
    expect(settingsBindings).toContain('createCheckboxBinding("hideCompletedGoals", "#hideCompletedGoals")');
  });

  it('hides completed today and overall goals by default', () => {
    const { dom, widget } = loadWidget();
    configureGoals(widget);

    widget.handleGoalsUpdate({
      goals: [
        goal('today_complete', 'today', true),
        goal('today_incomplete', 'today', false),
        goal('overall_complete', 'overall', true),
        goal('overall_incomplete', 'overall', false),
      ],
    });

    expect(renderedGoalLabels(dom)).toEqual([
      '🎯 today_incomplete',
      '🎯 overall_incomplete',
    ]);
  });

  it('collapses the goals line when every selected goal is completed', () => {
    const { dom, widget } = loadWidget();
    configureGoals(widget);

    widget.handleGoalsUpdate({
      goals: [
        goal('today_complete', 'today', true),
        goal('overall_complete', 'overall', true),
      ],
    });

    const goals = dom.window.document.querySelector('.gsm-live-stats-goals');
    expect(goals?.children).toHaveLength(0);
    expect(goals?.classList.contains('visible')).toBe(false);
    expect(dom.window.document.querySelector('#gsm-live-stats')?.classList.contains('gsm-live-stats-visible')).toBe(false);
  });

  it('keeps completed goals visible when the option is disabled', () => {
    const { dom, widget } = loadWidget();
    configureGoals(widget, false);

    widget.handleGoalsUpdate({
      goals: [goal('today_complete', 'today', true)],
    });

    expect(renderedGoalLabels(dom)).toEqual(['🎯 today_complete']);
  });

  it('reports whether any goal can render independently of the current visibility mode', () => {
    const { ipcSend, widget } = loadWidget();
    configureGoals(widget);

    widget.handleGoalsUpdate({ goals: [goal('today_incomplete', 'today', false)] });
    expect(ipcSend).toHaveBeenLastCalledWith('live-goals-availability-changed', { available: true });

    widget.handleGoalsUpdate({ goals: [goal('today_complete', 'today', true)] });
    expect(ipcSend).toHaveBeenLastCalledWith('live-goals-availability-changed', { available: false });
  });
});

describe('live stats hover avoidance', () => {
  function hover(dom: JSDOM, x?: number, y?: number) {
    dom.window.dispatchEvent(new dom.window.CustomEvent('gsm-overlay-hover', {
      detail: { active: x !== undefined, x, y, overText: false, overPopup: false },
    }));
  }

  it.each(['one-line', 'stacked'])('hides over its click-through bounds in %s layout until the pointer leaves', (layout) => {
    const { dom, widget, ipcSend } = loadWidget();
    widget.applySettings({ liveStatsLayoutV2: layout, hideLiveStatsOnTextOverlap: false });
    widget.handleStatsUpdate({ values: {}, session_active: false });
    const root = dom.window.document.querySelector<HTMLElement>('#gsm-live-stats')!;
    root.getBoundingClientRect = vi.fn(() => rect(800, 10, 1000, 110) as DOMRect);
    ipcSend.mockClear();

    hover(dom, 850, 109);
    expect(root.classList.contains('gsm-live-stats-visible')).toBe(false);
    widget.handleStatsUpdate({ values: { total_characters: 10 }, session_active: false });
    expect(root.classList.contains('gsm-live-stats-visible')).toBe(false);
    expect(ipcSend).not.toHaveBeenCalled();

    hover(dom, 850, 111);
    expect(root.classList.contains('gsm-live-stats-visible')).toBe(true);
    hover(dom, 850, 50);
    hover(dom);
    expect(root.classList.contains('gsm-live-stats-visible')).toBe(true);
    dom.window.close();
  });

  it('rechecks a stationary pointer when the widget moves or changes layout', () => {
    const { dom, widget } = loadWidget();
    widget.handleStatsUpdate({ values: {}, session_active: false });
    const root = dom.window.document.querySelector<HTMLElement>('#gsm-live-stats')!;
    let bounds = rect(800, 10, 1000, 110);
    root.getBoundingClientRect = vi.fn(() => bounds as DOMRect);
    hover(dom, 700, 50);
    expect(root.classList.contains('gsm-live-stats-visible')).toBe(true);

    bounds = rect(600, 10, 800, 110);
    dom.window.dispatchEvent(new dom.window.Event('resize'));
    expect(root.classList.contains('gsm-live-stats-visible')).toBe(false);
    bounds = rect(800, 10, 1000, 110);
    widget.applySettings({ liveStatsLayoutV2: 'stacked' });
    expect(root.classList.contains('gsm-live-stats-visible')).toBe(true);
    dom.window.close();
  });

  it('keeps text overlap and expired auto-hide in effect after the pointer leaves', () => {
    vi.useFakeTimers();
    const { dom, widget } = loadWidget();
    dom.window.setTimeout = setTimeout as unknown as typeof dom.window.setTimeout;
    dom.window.clearTimeout = clearTimeout as unknown as typeof dom.window.clearTimeout;
    widget.applySettings({ liveStatsDisplayModeV2: 'new-line', liveStatsAutoHideSeconds: 1 });
    widget.handleStatsUpdate({ values: {}, session_active: false });
    const root = dom.window.document.querySelector<HTMLElement>('#gsm-live-stats')!;
    root.getBoundingClientRect = vi.fn(() => rect(800, 10, 1000, 110) as DOMRect);

    hover(dom, 850, 50);
    expect(root.classList.contains('gsm-live-stats-visible')).toBe(false);
    widget.handleTextBoundsUpdate([rect(850, 40, 900, 80)]);
    hover(dom, 100, 300);
    expect(root.classList.contains('gsm-live-stats-visible')).toBe(false);
    widget.handleTextBoundsUpdate([]);
    expect(root.classList.contains('gsm-live-stats-visible')).toBe(true);
    hover(dom, 850, 50);
    vi.advanceTimersByTime(1000);
    hover(dom, 100, 300);
    expect(root.classList.contains('gsm-live-stats-visible')).toBe(false);
    dom.window.close();
  });

  it('also hides the pinned intake warning while hovered and restores it on exit', () => {
    const { dom, widget } = loadWidget();
    widget.applySettings({ showLiveStats: false, showLiveGoals: false, liveStatsVisibilityMode: 'hidden' });
    widget.handleStatsUpdate({ text_intake_paused: true });
    const root = dom.window.document.querySelector<HTMLElement>('#gsm-live-stats')!;
    root.getBoundingClientRect = vi.fn(() => rect(800, 10, 1000, 110) as DOMRect);

    hover(dom, 850, 50);
    expect(root.classList.contains('gsm-live-stats-visible')).toBe(false);
    hover(dom, -1, -1);
    expect(root.classList.contains('gsm-live-stats-visible')).toBe(true);
    widget.handleStatsUpdate({ text_intake_paused: false });
    hover(dom, 850, 50);
    hover(dom, 100, 300);
    expect(root.classList.contains('gsm-live-stats-visible')).toBe(false);
    dom.window.close();
  });
});

describe('live stats text overlap avoidance', () => {
  it('exposes a default-on setting and forwards authoritative rendered text bounds', () => {
    const dom = new JSDOM(settingsHtml);
    const checkbox = dom.window.document.querySelector<HTMLInputElement>('#hideLiveStatsOnTextOverlap');

    expect(checkbox).not.toBeNull();
    expect(checkbox?.checked).toBe(true);
    expect(settingsBindings).toContain(
      'createCheckboxBinding("hideLiveStatsOnTextOverlap", "#hideLiveStatsOnTextOverlap")',
    );
    expect(overlayHtml).toMatch(
      /handleTextBoundsUpdate\(\s*renderedTextBoxes\.map\(box => box\.getBoundingClientRect\(\)\)\s*\)/,
    );
  });

  it('stays hidden after an overlap until a later non-overlapping text event', () => {
    const { dom, widget } = loadWidget();
    widget.handleStatsUpdate({ values: {}, session_active: true });

    const root = dom.window.document.querySelector<HTMLElement>('#gsm-live-stats');
    expect(root).not.toBeNull();
    root!.getBoundingClientRect = vi.fn(() => rect(800, 10, 1000, 110) as DOMRect);

    widget.handleTextBoundsUpdate([rect(850, 40, 900, 80)]);
    expect(root?.classList.contains('gsm-live-stats-visible')).toBe(false);

    widget.handleStatsUpdate({ values: { total_characters: 10 }, session_active: true });
    expect(root?.classList.contains('gsm-live-stats-visible')).toBe(false);

    widget.applySettings({ liveStatsLayoutV2: 'stacked' });
    expect(root?.classList.contains('gsm-live-stats-visible')).toBe(false);

    widget.handleTextBoundsUpdate([rect(100, 300, 300, 360)]);
    expect(root?.classList.contains('gsm-live-stats-visible')).toBe(true);
  });

  it('does not hide for overlaps when the option is disabled', () => {
    const { dom, widget } = loadWidget();
    widget.handleStatsUpdate({ values: {}, session_active: true });

    const root = dom.window.document.querySelector<HTMLElement>('#gsm-live-stats');
    expect(root).not.toBeNull();
    root!.getBoundingClientRect = vi.fn(() => rect(800, 10, 1000, 110) as DOMRect);

    widget.applySettings({ hideLiveStatsOnTextOverlap: false });
    widget.handleTextBoundsUpdate([rect(850, 40, 900, 80)]);

    expect(root?.classList.contains('gsm-live-stats-visible')).toBe(true);
  });
});

describe('live stats window move deferral', () => {
  it('hides while the tracked window is moving in active-window mode and redraws once settled', () => {
    const { dom, widget } = loadWidget();
    Object.defineProperty(dom.window, 'innerWidth', { value: 1920, configurable: true });
    Object.defineProperty(dom.window, 'innerHeight', { value: 1080, configurable: true });
    widget.setDisplayInfo({ physicalBounds: { x: 0, y: 0, width: 1920, height: 1080 } });
    widget.applySettings({ liveStatsPositionMode: 'active-window' });
    widget.handleStatsUpdate({ values: { total_characters: 42 }, session_active: true });

    const root = dom.window.document.querySelector<HTMLElement>('#gsm-live-stats')!;
    root.getBoundingClientRect = vi.fn(() => rect(0, 0, 220, 100) as DOMRect);

    widget.handleWindowState({
      data: 'active',
      window_moving: false,
      target_client_rect: { left: 100, top: 80, right: 900, bottom: 680, width: 800, height: 600 },
    });
    expect(root.classList.contains('gsm-live-stats-visible')).toBe(true);
    expect(root.classList.contains('gsm-live-stats-window-moving-hidden')).toBe(false);
    expect(root.style.getPropertyValue('--gsm-live-stats-scale')).toBe('0.72');
    expect(root.style.getPropertyValue('--gsm-live-stats-x')).toBe('668px');
    expect(root.style.getPropertyValue('--gsm-live-stats-y')).toBe('92px');

    widget.handleWindowState({
      data: 'active',
      window_moving: true,
      target_client_rect: { left: 100, top: 80, right: 900, bottom: 680, width: 800, height: 600 },
    });
    expect(root.classList.contains('gsm-live-stats-visible')).toBe(false);
    expect(root.classList.contains('gsm-live-stats-window-moving-hidden')).toBe(true);

    widget.handleWindowState({
      data: 'active',
      window_moving: false,
      target_client_rect: { left: 500, top: 200, right: 1500, bottom: 900, width: 1000, height: 700 },
    });
    expect(root.classList.contains('gsm-live-stats-visible')).toBe(true);
    expect(root.classList.contains('gsm-live-stats-window-moving-hidden')).toBe(false);
    expect(root.style.getPropertyValue('--gsm-live-stats-x')).toBe('1268px');
    expect(root.style.getPropertyValue('--gsm-live-stats-y')).toBe('212px');
    dom.window.close();
  });

  it('stays visible while moving when pinned to the overlay monitor', () => {
    const { dom, widget } = loadWidget();
    widget.applySettings({ liveStatsPositionMode: 'overlay' });
    widget.handleStatsUpdate({ values: { total_characters: 42 }, session_active: true });

    const root = dom.window.document.querySelector<HTMLElement>('#gsm-live-stats')!;
    widget.handleWindowState({ data: 'active', window_moving: true });

    expect(root.classList.contains('gsm-live-stats-visible')).toBe(true);
    expect(root.classList.contains('gsm-live-stats-window-moving-hidden')).toBe(false);
    dom.window.close();
  });
});

describe('live stats scaling and corner anchoring', () => {
  it('scales proportionally from 2560x1440 max and respects liveStatsScaleWithWindow', () => {
    const { dom, widget } = loadWidget();
    Object.defineProperty(dom.window, 'innerWidth', { value: 2560, configurable: true });
    Object.defineProperty(dom.window, 'innerHeight', { value: 1440, configurable: true });
    widget.setDisplayInfo({ physicalBounds: { x: 0, y: 0, width: 2560, height: 1440 } });
    const root = dom.window.document.querySelector<HTMLElement>('#gsm-live-stats')!;

    widget.handleWindowState({
      data: 'active',
      target_client_rect: { left: 0, top: 0, right: 2560, bottom: 1440, width: 2560, height: 1440 },
    });
    expect(root.style.getPropertyValue('--gsm-live-stats-scale')).toBe('1');

    widget.handleWindowState({
      data: 'active',
      target_client_rect: { left: 100, top: 100, right: 2020, bottom: 1180, width: 1920, height: 1080 },
    });
    expect(root.style.getPropertyValue('--gsm-live-stats-scale')).toBe('0.75');

    widget.handleWindowState({
      data: 'active',
      target_client_rect: { left: 100, top: 100, right: 1380, bottom: 820, width: 1280, height: 720 },
    });
    expect(root.style.getPropertyValue('--gsm-live-stats-scale')).toBe('0.72');

    widget.applySettings({ liveStatsScaleWithWindow: false });
    expect(root.style.getPropertyValue('--gsm-live-stats-scale')).toBe('1');
    dom.window.close();
  });

  it('anchors to all four corners in active-window and overlay modes and exposes settings bindings', () => {
    const { dom, widget } = loadWidget();
    Object.defineProperty(dom.window, 'innerWidth', { value: 2560, configurable: true });
    Object.defineProperty(dom.window, 'innerHeight', { value: 1440, configurable: true });
    widget.setDisplayInfo({ physicalBounds: { x: 0, y: 0, width: 2560, height: 1440 } });
    const root = dom.window.document.querySelector<HTMLElement>('#gsm-live-stats')!;
    root.getBoundingClientRect = vi.fn(() => rect(0, 0, 200, 80) as DOMRect);

    widget.applySettings({ liveStatsPositionMode: 'active-window', liveStatsScaleWithWindow: false });
    widget.handleWindowState({
      data: 'active',
      target_client_rect: { left: 200, top: 100, right: 1200, bottom: 700, width: 1000, height: 600 },
    });

    widget.applySettings({ liveStatsAnchor: 'top-left' });
    expect(root.style.getPropertyValue('--gsm-live-stats-x')).toBe('216px');
    expect(root.style.getPropertyValue('--gsm-live-stats-y')).toBe('116px');

    widget.applySettings({ liveStatsAnchor: 'bottom-left' });
    expect(root.style.getPropertyValue('--gsm-live-stats-x')).toBe('216px');
    expect(root.style.getPropertyValue('--gsm-live-stats-y')).toBe('604px');

    widget.applySettings({ liveStatsAnchor: 'bottom-right' });
    expect(root.style.getPropertyValue('--gsm-live-stats-x')).toBe('984px');
    expect(root.style.getPropertyValue('--gsm-live-stats-y')).toBe('604px');

    widget.applySettings({ liveStatsPositionMode: 'overlay', liveStatsAnchor: 'bottom-left' });
    expect(root.style.getPropertyValue('--gsm-live-stats-x')).toBe('16px');
    expect(root.style.getPropertyValue('--gsm-live-stats-bottom')).toBe('16px');
    expect(root.style.getPropertyValue('--gsm-live-stats-y')).toBe('auto');

    const settingsDom = new JSDOM(settingsHtml);
    expect(settingsDom.window.document.querySelector('#liveStatsAnchor')).not.toBeNull();
    expect(settingsDom.window.document.querySelector<HTMLInputElement>('#liveStatsScaleWithWindow')?.checked).toBe(true);
    expect(settingsDom.window.document.querySelector('#vnGuideAnchor')).not.toBeNull();
    expect(settingsBindings).toContain('createSelectBinding("liveStatsAnchor", "#liveStatsAnchor"');
    expect(settingsBindings).toContain('createCheckboxBinding("liveStatsScaleWithWindow", "#liveStatsScaleWithWindow")');
    expect(settingsBindings).toContain('createSelectBinding("vnGuideAnchor", "#vnGuideAnchor"');
    settingsDom.window.close();
    dom.window.close();
  });
});
