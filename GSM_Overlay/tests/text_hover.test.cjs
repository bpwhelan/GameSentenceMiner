const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createTextHoverController, isClickableHoverTarget } = require('../text_hover');

function target(matches) {
  return { isConnected: true, events: [], closest(selector) {
    return selector.split(',').some(s => matches.includes(s.trim())) ? this : null;
  }, dispatchEvent(event) { this.events.push(event); } };
}

test('game text accepts clicks by default and passes them through when enabled', () => {
  for (const matches of [['.text-box', '.interactive'], ['.nav-char-box'], ['.big-interactive-area', '.interactive'], ['#text', '.interactive']]) {
    assert.equal(isClickableHoverTarget(target(matches)), true);
    assert.equal(isClickableHoverTarget(target(matches), true), false);
  }
  assert.equal(isClickableHoverTarget(target([])), false);
  for (const match of ['button', 'a[href]', 'input', '.interactive', 'iframe.yomitan-popup', 'yomitan-popup-tag-name', 'hachidori-host']) {
    assert.equal(isClickableHoverTarget(target([match])), true, match);
  }
  assert.equal(isClickableHoverTarget(target(['button', '.text-box']), true), true);
});

function setup(clickThrough = true) {
  const listeners = new Map(), ignores = [], hoverStates = [], lookupPolling = [];
  let current = target(['.text-box', '.interactive']);
  const win = {
    innerWidth: 960, innerHeight: 540,
    addEventListener(name, fn) { listeners.set(name, fn); }, removeEventListener() {},
    PointerEvent: class { constructor(type, init) { Object.assign(this, init, { type }); } },
    MouseEvent: class { constructor(type, init) { Object.assign(this, init, { type }); } },
    CustomEvent: class { constructor(type, init) { Object.assign(this, init, { type }); } },
    dispatchEvent(event) { if (event.type === 'gsm-overlay-hover') hoverStates.push(event.detail); },
  };
  const document = { documentElement: { dataset: {} }, elementFromPoint: () => current };
  const controller = createTextHoverController({ window: win,
    document, isClickThroughEnabled: () => clickThrough, onIgnore: value => ignores.push(value),
    onLookupPollingChange: fast => lookupPolling.push(fast) });
  return { controller, ignores, document, hoverStates, lookupPolling, setClickThrough: value => { clickThrough = value; },
    get target() { return current; }, setTarget: value => { current = value; },
    move: (x, y, buttons = 0) => listeners.get('pointermove')({ type: 'pointermove', clientX: x, clientY: y, buttons }),
    listeners };
}

test('click-through requests fast polling only while hovering lookup text', () => {
  for (const feed of ['forward', 'project']) {
    const f = setup();
    const move = x => f.controller[feed]({ x, y: 20 });
    move(10);
    move(11);
    f.setTarget(target(['.big-interactive-area', '.interactive']));
    move(12);
    f.setTarget(target(['.nav-char-box']));
    move(13);
    f.setTarget(target(['iframe.yomitan-popup']));
    move(14);
    f.setTarget(target(['#text']));
    f.setClickThrough(false);
    move(15);
    f.setClickThrough(true);
    move(15);
    f.setTarget(target(['button', '#text']));
    move(16);
    f.setTarget(target(['.text-box']));
    move(17);
    f.controller.reset();
    assert.deepEqual(f.lookupPolling, [true, false, true, false, true, false, true, false], feed);
  }
});

test('forwarded text hover remains click-through while a popup can be entered and left', () => {
  const f = setup();
  f.move(20, 20);
  assert.deepEqual(f.ignores, [true]);
  f.setTarget(target(['iframe.yomitan-popup']));
  f.move(40, 40);
  assert.deepEqual(f.ignores, [true, false]);
  f.setTarget(target(['.text-box', '.interactive']));
  f.move(20, 20);
  assert.deepEqual(f.ignores, [true, false, true]);
});

test('hover reports leaving the viewport even when no DOM target can receive a scan', () => {
  const f = setup();
  f.controller.project({ x: 200, y: 100, captured: true });
  assert.equal(f.hoverStates.at(-1)?.overText, true);
  f.setTarget(target(['iframe.yomitan-popup']));
  f.controller.project({ x: 300, y: 200, captured: false });
  assert.equal(f.hoverStates.at(-1)?.overPopup, true);
  f.controller.project({ x: -1, y: -1, captured: true });
  assert.deepEqual(f.hoverStates.at(-1), { active: true, x: -1, y: -1, overText: false, overPopup: false });
  const count = f.hoverStates.length;
  f.controller.project({ x: -1, y: -1, captured: true });
  assert.equal(f.hoverStates.length, count, 'stationary samples do not restart auto-hide');
  f.controller.reset();
  assert.equal(f.hoverStates.at(-1).active, false, 'explicit interaction restores normal reader behavior');
});

test('click-through can be disabled without disabling Magpie projection', () => {
  const f = setup(false);
  f.move(20, 20);
  assert.deepEqual(f.ignores, [false]);
  assert.equal(f.controller.project({ x: 200, y: 100, captured: true }), true);
  assert.ok(f.target.events.some(e => e.type === 'pointermove' && e.clientX === 200));
  f.setClickThrough(true);
  assert.equal(f.controller.project({ x: 200, y: 100, captured: true }), false);
});

test('captured cursor state reaches popup scanners and is cleared on explicit interaction', () => {
  const f = setup();
  const messages = [];
  const frame = { postMessage: message => messages.push(message) };
  f.controller.project({ x: 200, y: 100, captured: true });
  f.listeners.get('message')({ data: { type: 'gsm-magpie-pointer-state-request' }, source: frame });
  assert.deepEqual(messages.at(-1), { type: 'gsm-magpie-pointer-state', captured: true });
  f.controller.project({ x: 200, y: 100, captured: false });
  assert.equal(messages.at(-1).captured, false);
  f.controller.project({ x: 200, y: 100, captured: true });
  f.controller.reset();
  assert.equal(messages.at(-1).captured, false);
  frame.closed = true;
  const count = messages.length;
  f.controller.project({ x: 200, y: 100, captured: true });
  assert.equal(messages.length, count, 'closed popup frames are discarded');
});

test('a captured raw cursor cannot scan the projected popup or its shadow host', () => {
  const f = setup();
  f.setTarget(target(['hachidori-host']));
  f.controller.project({ x: 200, y: 100, captured: true });
  let stopped = false;
  f.listeners.get('pointermove')({ target: f.target, clientX: 100, clientY: 50,
    stopImmediatePropagation() { stopped = true; } });
  assert.equal(stopped, true);
  f.controller.project({ x: 200, y: 100, captured: false });
  stopped = false;
  f.listeners.get('pointermove')({ target: f.target, clientX: 200, clientY: 100,
    stopImmediatePropagation() { stopped = true; } });
  assert.equal(stopped, false, 'real popup interaction resumes after Magpie releases capture');
});

test('a button press stays with its original owner until release', () => {
  const f = setup();
  f.move(20, 20);
  f.setTarget(target(['button']));
  f.move(40, 40, 1);
  assert.deepEqual(f.ignores, [true]);
  f.move(40, 40, 0);
  assert.deepEqual(f.ignores, [true, false]);
  f.setTarget(target(['.text-box']));
  f.move(20, 20, 1);
  assert.deepEqual(f.ignores, [true, false]);
  f.move(20, 20, 0);
  assert.deepEqual(f.ignores, [true, false, true]);
});

test('projected hover supplies dictionary pointer movement without synthesizing clicks or repeatedly resetting its delay', () => {
  const f = setup();
  const sample = { x: 200, y: 100, buttons: 0, shiftKey: true };
  assert.equal(f.controller.project(sample), false);
  const events = f.target.events;
  assert.ok(events.some(e => e.type === 'pointermove' && e.clientX === 200 && e.shiftKey && e.pointerType === 'mouse' && e.isPrimary));
  assert.ok(events.some(e => e.type === 'mousemove'));
  const count = events.length;
  f.controller.project(sample);
  assert.equal(events.length, count);
  f.controller.project({ ...sample, ctrlKey: true });
  assert.ok(events.length > count, 'modifier-only changes must reach the scanner');
  assert.ok(events.every(e => !['click', 'mousedown', 'mouseup', 'pointerdown', 'pointerup'].includes(e.type)));
  assert.deepEqual(f.ignores, [], 'projected ownership is acknowledged through its sequenced native session');
});

test('a newly attached reader gets the stationary forwarded hover that preceded its listeners', async () => {
  const f = setup();
  const point = { x: 20, y: 20, shiftKey: true };
  f.controller.forward(point);
  f.target.events.length = 0;
  f.listeners.get('gsm-overlay-hover-request')();
  await Promise.resolve();
  const moves = () => f.target.events.filter(event => event.type === 'pointermove');
  assert.equal(moves().length, 1);
  assert.equal(moves()[0].shiftKey, true);
  f.controller.forward(point);
  assert.equal(moves().length, 1, 'later stationary polls must still be deduplicated');
  f.controller.reset();
  f.listeners.get('gsm-overlay-hover-request')();
  await Promise.resolve();
  assert.equal(moves().length, 1, 'a new reader must not replay a cleared hover');
});

test('raw source-coordinate movement cannot race projected movement', () => {
  const f = setup();
  f.controller.project({ x: 200, y: 100 });
  let stopped = false;
  f.listeners.get('pointermove')({ clientX: 10, clientY: 10, stopImmediatePropagation() { stopped = true; } });
  assert.equal(stopped, true);
  assert.deepEqual(f.ignores, []);
  f.controller.reset();
  assert.ok(f.target.events.some(e => e.type === 'pointerout'), 'mode changes cancel the old delayed hover');
  f.move(10, 10);
  assert.deepEqual(f.ignores, [true]);
});

test('leaving text cancels pending hover and hidden or removed controls release input on refresh', () => {
  const f = setup();
  const text = f.target;
  f.controller.project({ x: 200, y: 100 });
  f.setTarget(null);
  f.controller.project({ x: -1, y: -1 });
  assert.ok(text.events.some(e => e.type === 'pointerout'));
  f.controller.reset();
  f.setTarget(target(['button']));
  f.move(20, 20);
  f.setTarget(null);
  f.controller.refresh();
  assert.deepEqual(f.ignores, [false, true]);
});

test('native passthrough samples scan text with either mouse policy and release ownership over popups', () => {
  for (const clickThrough of [true, false]) {
    const f = setup(clickThrough);
    f.controller.forward({ x: 20, y: 20, shiftKey: true });
    assert.deepEqual(f.ignores, [clickThrough]);
    assert.ok(f.target.events.some(event => event.type === 'pointermove' && event.shiftKey));
    const count = f.target.events.length;
    f.controller.forward({ x: 20, y: 20, shiftKey: true });
    assert.equal(f.target.events.length, count, 'stationary polling preserves the scan delay');
    f.setTarget(target(['iframe.yomitan-popup']));
    f.controller.forward({ x: 40, y: 40 });
    assert.equal(f.ignores.at(-1), false);
    assert.equal(f.target.events.length, 0, 'the popup receives its own native input');
    f.setTarget(null);
    f.move(800, 500);
    assert.equal(f.ignores.at(-1), true, 'native input resumes without entering Magpie projection mode');
  }
});

test('forwarding never takes a held click from the game and cannot override Magpie', () => {
  const f = setup(false);
  f.setTarget(null);
  f.controller.forward({ x: 20, y: 20 });
  f.setTarget(target(['.text-box']));
  f.controller.forward({ x: 20, y: 20, buttons: 1 });
  assert.deepEqual(f.ignores, [true]);
  f.controller.forward({ x: 20, y: 20, buttons: 0 });
  assert.deepEqual(f.ignores, [true, false]);
  f.controller.project({ x: 25, y: 25, captured: true });
  const count = f.target.events.length;
  f.controller.forward({ x: 100, y: 100 });
  assert.equal(f.target.events.length, count);
});

test('toggleClickThroughHotkey toggles textHoverClickThrough, notifies windows, and persists', () => {
  const mainSource = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(mainSource, /"toggleClickThroughHotkey": "Alt\+Shift\+C"/);
  assert.match(mainSource, /CONFIGURED_HOTKEY_SETTING_KEYS[\s\S]*?"toggleClickThroughHotkey"/);

  const start = mainSource.indexOf('  function toggleTextHoverClickThrough()');
  const end = mainSource.indexOf('  // Register toggle furigana hotkey', start);
  assert.ok(start > 0 && end > start, 'toggleClickThroughHotkey helpers must exist in main.js');

  const hotkeys = new Map();
  const mainMessages = [];
  const settingsMessages = [];
  let invalidated = 0;
  let saved = 0;
  let trayUpdated = 0;
  const userSettings = { textHoverClickThrough: false, toggleClickThroughHotkey: 'Alt+Shift+C' };

  const context = vm.createContext({
    userSettings,
    TOGGLE_HOTKEY_COOLDOWN_MS: 250,
    setOverlaySettingValue(key, value) { userSettings[key] = value; },
    canTrackMagpiePointer() { return true; },
    magpieSession: { invalidatePointer(opts) { invalidated += opts?.keepProjection ? 1 : 0; } },
    mainWindow: { isDestroyed: () => false, webContents: { send: (...args) => mainMessages.push(args) } },
    settingsWindow: { isDestroyed: () => false, webContents: { send: (...args) => settingsMessages.push(args) } },
    saveSettings() { saved += 1; },
    updateTrayMenu() { trayUpdated += 1; },
    setAppHotkey(id, accelerator, callback, opts) { hotkeys.set(id, { accelerator, callback, opts }); },
  });

  vm.runInContext(mainSource.slice(start, end), context);
  const entry = hotkeys.get('toggleClickThrough');
  assert.ok(entry, 'toggleClickThrough hotkey must be registered');
  assert.equal(entry.accelerator, 'Alt+Shift+C');
  assert.equal(entry.opts.settingKey, 'toggleClickThroughHotkey');

  entry.callback();
  assert.equal(userSettings.textHoverClickThrough, true);
  assert.deepEqual(JSON.parse(JSON.stringify(mainMessages.at(-1))), ['settings-updated', { textHoverClickThrough: true }]);
  assert.deepEqual(JSON.parse(JSON.stringify(settingsMessages.at(-1))), ['settings-updated', { textHoverClickThrough: true }]);
  assert.equal(invalidated, 1);
  assert.equal(saved, 1);
  assert.equal(trayUpdated, 1);

  entry.callback();
  assert.equal(userSettings.textHoverClickThrough, false);
  assert.deepEqual(JSON.parse(JSON.stringify(mainMessages.at(-1))), ['settings-updated', { textHoverClickThrough: false }]);
  assert.deepEqual(JSON.parse(JSON.stringify(settingsMessages.at(-1))), ['settings-updated', { textHoverClickThrough: false }]);
  assert.equal(invalidated, 2);
  assert.equal(saved, 2);
  assert.equal(trayUpdated, 2);
});


test('refresh(true) re-synthesizes a forwarded hover with modifiers after text boxes reveal', () => {
  const f = setup(false);
  const box = f.target;
  f.setTarget(null);
  f.controller.forward({ x: 40, y: 50, buttons: 0, shiftKey: true });
  assert.equal(box.events.length, 0);

  f.setTarget(box);
  f.controller.refresh(true);
  assert.equal(box.events.some(e => e.type === 'pointermove' && e.shiftKey === true), true);
  assert.equal(box.events.some(e => e.type === 'mousemove' && e.shiftKey === true), true);
});
