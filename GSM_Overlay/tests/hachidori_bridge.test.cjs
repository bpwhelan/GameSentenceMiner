const { test } = require('node:test');
const assert = require('node:assert/strict');
const { install, isGsmHost, homeScanOptions, pageScanAllowed } = require('../integrations/hachidori/bridge.js');

test('the desktop accepts only feed text and disables lookup in embedded pages', () => {
  const word = { closest: selector => selector === '[data-gsm-reader-scan]' ? word : null };
  const control = { closest: () => null };
  assert.equal(pageScanAllowed('feed', word), true);
  assert.equal(pageScanAllowed('feed', control), false);
  assert.equal(pageScanAllowed('feed', null), false);
  assert.equal(pageScanAllowed('disabled', word), false);
  assert.equal(pageScanAllowed(undefined, control), true);
});

test('Home honors configured hover modifier while preserving overlay and popup controls', () => {
  const options = { lookupMode: 'hover', activationKey: 'Alt', hoverEnabled: true };
  const makeTarget = modifier => {
    const node = { getAttribute: attr => attr === 'data-gsm-reader-scan' ? modifier : null };
    return { closest: selector => selector === '[data-gsm-reader-scan]' ? node : null };
  };
  assert.deepEqual(homeScanOptions(options, makeTarget('shift')), { ...options, lookupMode: 'activationSticky', activationKey: 'Shift' });
  assert.deepEqual(homeScanOptions(options, makeTarget('ctrl')), { ...options, lookupMode: 'activationSticky', activationKey: 'Control' });
  assert.deepEqual(homeScanOptions(options, makeTarget('alt')), { ...options, lookupMode: 'activationSticky', activationKey: 'Alt' });
  assert.deepEqual(homeScanOptions(options, makeTarget('meta')), { ...options, lookupMode: 'activationSticky', activationKey: 'Meta' });
  assert.deepEqual(homeScanOptions(options, makeTarget('none')), { ...options, lookupMode: 'hover' });
  assert.deepEqual(homeScanOptions(options, makeTarget(null)), { ...options, lookupMode: 'activationSticky', activationKey: 'Shift' });
  assert.equal(options.lookupMode, 'hover');
  assert.equal(options.activationKey, 'Alt');
  assert.equal(homeScanOptions(options, { closest: () => null }), options);
  assert.equal(homeScanOptions(options, null), options);
});

function setup() {
  const events = new Map(), replies = [], calls = [];
  const window = {
    location: { href: 'file:///C:/GSM/GameSentenceMiner/GSM_Overlay/index.html' },
    addEventListener: (name, fn) => events.set(name, fn),
    removeEventListener: name => events.delete(name),
    postMessage: data => replies.push(data),
    dispatchEvent() {},
    queueMicrotask,
    GsmHachidoriPopup: { create: () => ({ control(action) { calls.push(action); return true; }, refresh() {}, destroy() {} }) },
  };
  const document = { documentElement: { dataset: {} }, querySelector: () => null };
  const api = {
    state: () => ({ disposed: false, levels: [], options: { scanLength: 20, maxResults: 5 }, dictionaries: [] }),
    ready: () => Promise.resolve(),
    sendRequest: async (...args) => { calls.push(args); return { ok: true }; },
    resolveCandidate: () => ({ query: '猫' }), resolveCandidateAt() {},
    candidateSignature: candidate => candidate.query,
    sameAnchorNode: (candidate, other) => !!other && candidate.anchor === other.anchor,
    lookupCandidate: candidate => calls.push(candidate), hide: () => calls.push('hide'),
    cancelHover: () => calls.push('cancelHover'), command: action => calls.push(action),
  };
  const bridge = install(api, { window, document });
  const send = async (action, body = {}, source = window) => {
    await events.get('message')({ source, data: { type: 'gsm-hachidori-api-request', requestId: String(replies.length), action, body } });
    return replies.at(-1);
  };
  return { bridge, api, window, document, events, replies, calls, send };
}

test('only a new, connected root word gets an early placement measurement', () => {
  const {bridge, api} = setup();
  const root = {}, child = {}, word = {connected: true}, next = {connected: true};
  const measured = [];
  api.state = () => ({levels: [root, child]});
  api.anchorConnected = candidate => candidate.connected;
  api.anchorRectFor = candidate => { measured.push(candidate); return {top: measured.length}; };
  bridge.captureRootAnchor(root, word);
  bridge.captureRootAnchor(child, next);
  bridge.captureRootAnchor(root, word);
  bridge.captureRootAnchor(root, {connected: false});
  assert.deepEqual(root.placedAnchor, {candidate: word, rect: {top: 1}});
  bridge.captureRootAnchor(root, next);
  assert.deepEqual(root.placedAnchor, {candidate: next, rect: {top: 2}});
  assert.deepEqual(measured, [word, next]);
  assert.equal(child.placedAnchor, undefined);
});

test('GTK receives only visible popup bounds, including nested lookups in a closed shadow root', () => {
  const { JSDOM } = require('jsdom');
  const dom = new JSDOM('<body><hachidori-host></hachidori-host></body>', {
    url: 'http://gsm.localhost/overlay/index.html', runScripts: 'outside-only',
  });
  const win = dom.window, doc = win.document;
  const frames = [], sent = [];
  Object.assign(win, {
    innerWidth: 1000, innerHeight: 500, gsmEnv: {shell: 'tauri', platform: 'linux'},
    GsmHachidoriPopup: { create: () => ({ refresh() {}, destroy() {} }) },
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    requestAnimationFrame: fn => frames.push(fn),
    cancelAnimationFrame() {},
    ipcRenderer: {send: (channel, regions) => {
      assert.equal(channel, 'linux-overlay-input-regions');
      sent.push(JSON.parse(JSON.stringify(regions)));
    }},
  });
  win.eval(require('node:fs').readFileSync(require.resolve('../linux_input_regions.js'), 'utf8'));
  const shadow = doc.querySelector('hachidori-host').attachShadow({mode: 'closed'});
  const levels = [0, 1].map(depth => {
    const popup = doc.createElement('div');
    popup.getBoundingClientRect = () => ({left: depth * 500, top: 50, right: depth * 500 + 600, bottom: 350});
    shadow.append(popup);
    return {depth, popup};
  });
  const bridge = install({state: () => ({levels})}, {window: win, document: doc});
  win.GSMLinuxInputRegions.setEnabled(true);
  bridge.refresh();
  frames.shift()();
  assert.deepEqual(sent.at(-1), [[0, 0.1, 0.6, 0.7], [0.5, 0.1, 1, 0.7]]);
  levels[0].retired = true;
  levels[1].popup.hidden = true;
  bridge.refresh();
  frames.shift()();
  assert.deepEqual(sent.at(-1), []);
  bridge.destroy();
  win.GSMLinuxInputRegions.setEnabled(false);
  dom.window.close();
});

test('only GSM overlay URLs get a privileged bridge', () => {
  assert.equal(isGsmHost('https://example.com/GSM_Overlay/index.html'), false);
  assert.equal(isGsmHost('file:///C:/Downloads/index.html'), false);
  assert.equal(isGsmHost('file:///C:/GSM/GSM_Overlay/index.html'), true);
  assert.equal(isGsmHost('file:///C:/app/resources/app.asar/index.html'), true);
  assert.equal(isGsmHost('http://127.0.0.1:5174/'), true);
  assert.equal(isGsmHost('http://127.0.0.1:5174/unrelated'), false);
});

test('popup lifecycle bursts refresh once after binding and never after teardown', async () => {
  const h = setup();
  let refreshes = 0;
  h.window.GsmHachidoriPopup.create = () => ({ control() {}, refresh() { refreshes++; }, destroy() {} });
  h.bridge.destroy();
  const bridge = install(h.api, { window: h.window, document: h.document });
  bridge.scheduleRefresh();
  bridge.scheduleRefresh();
  bridge.scheduleRefresh();
  assert.equal(refreshes, 0, 'Wait until native entry buttons have been bound');
  await Promise.resolve();
  assert.equal(refreshes, 1);
  bridge.scheduleRefresh();
  bridge.destroy();
  await Promise.resolve();
  assert.equal(refreshes, 1);
});

test('capability discovery and native requests use fixed routes and preserve lookup defaults', async () => {
  const h = setup();
  const capabilities = await h.send('capabilities');
  assert.equal(capabilities.data.version, 1);
  assert.ok(capabilities.data.actions.includes('terms'));
  await h.send('terms', { text: '猫', target: 'attacker', type: 'hd_remove' });
  assert.deepEqual(h.calls.at(-1), ['hd_lookup', { text: '猫', scanLength: 20, maxResults: 5, options: {} }, 'hoshidicts-offscreen']);
  const response = await h.send('unknown');
  assert.equal(response.responseStatusCode, 404);
  h.bridge.destroy();
  assert.equal(h.events.size, 0);
});

test('foreign messages are ignored and invalid commands return errors without side effects', async () => {
  const h = setup();
  await h.send('terms', { text: 'cat' }, {});
  assert.equal(h.replies.length, 0);
  const bad = await h.send('control', { action: 'eval', code: 'malicious' });
  assert.equal(bad.responseStatusCode, 404);
  assert.equal(h.calls.length, 0);
  h.bridge.destroy();
});

test('hide cancels a lookup that is still waiting for reader startup', async () => {
  const h = setup();
  let ready;
  h.api.ready = () => new Promise(resolve => { ready = resolve; });
  const lookup = h.send('control', { action: 'lookup-point', x: 10, y: 20 });
  await h.send('control', { action: 'hide-popup' });
  ready();
  await lookup;
  assert.ok(h.calls.includes('hide'));
  assert.equal(h.calls.some(call => call?.query === '猫'), false);
  h.bridge.destroy();
});

test('navigation state suppresses hover and is cleaned up on destroy', async () => {
  const h = setup();
  await h.send('control', { action: 'navigation-active', active: true });
  assert.equal(h.bridge.navigationActive, true);
  assert.ok(h.calls.includes('cancelHover'));
  h.bridge.destroy();
  assert.equal(h.bridge.navigationActive, false);
});

test('controller lookup reuses a matching pending or visible native lookup', async () => {
  for (const pending of [true, false]) {
    const h = setup();
    const candidate = { query: '猫', anchor: { isConnected: true } };
    const root = { lookupToken: 7, popup: { hidden: false, inert: pending },
      activeCandidate: candidate, activeSignature: '猫' };
    h.api.resolveCandidate = () => ({ ...candidate });
    h.api.state = () => ({ levels: [root], pendingCandidateLookup: pending
      ? { token: 7, candidate, signature: '猫' } : null });
    assert.equal((await h.send('control', { action: 'lookup-point', x: 10, y: 20 })).data, true);
    assert.equal(h.calls.some(call => call?.query === '猫'), false);
    h.bridge.destroy();
  }
});

test('controller retargeting stops hover timers without clearing the pending popup', async () => {
  const h = setup();
  let hoverOptions;
  h.api.cancelHover = options => { hoverOptions = options; };
  await h.send('control', { action: 'lookup-point', x: 10, y: 20 });
  assert.deepEqual(hoverOptions, { preserveLookup: true });
  assert.ok(h.calls.some(call => call?.query === '猫'));
  h.bridge.destroy();
});

test('hidden, invalidated, or differently anchored lookups do not suppress a new request', async () => {
  for (const scenario of ['hidden', 'invalidated', 'different-anchor']) {
    const h = setup();
    const candidate = { query: '猫', anchor: { isConnected: true } };
    const root = { lookupToken: 8, popup: { hidden: scenario === 'hidden', inert: scenario === 'invalidated' },
      activeCandidate: candidate, activeSignature: '猫' };
    h.api.resolveCandidate = () => scenario === 'different-anchor'
      ? { ...candidate, anchor: { isConnected: true } } : candidate;
    h.api.state = () => ({ levels: [root], pendingCandidateLookup: scenario === 'invalidated'
      ? { token: 7, candidate, signature: '猫' } : null });
    await h.send('control', { action: 'lookup-point', x: 10, y: 20 });
    assert.ok(h.calls.some(call => call?.query === '猫'), scenario);
    h.bridge.destroy();
  }
});
