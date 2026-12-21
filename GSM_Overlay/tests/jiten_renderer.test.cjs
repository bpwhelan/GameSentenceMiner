const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { textContainsJapanese } = require('../furigana_utils');

test('the assembled Reader keeps its extension identity and parser page scope', () => {
  const directory = path.join(__dirname, '../jiten.reader');
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'manifest.json')));
  assert.equal(manifest.key, 'RDnU8X9qESWlTcGD55Vsdlfna93HJo1g');
  assert.equal(manifest.name, 'Jiten Reader for GSM Overlay');
  const scripts = manifest.content_scripts.find(entry => entry.js.includes('js/ajb.js')).js;
  assert.ok(scripts.includes('js/gsm-settings-bridge.js'));
  assert.ok(scripts.every(file => fs.existsSync(path.join(directory, file))));

  const source = fs.readFileSync(path.join(directory, 'js/ajb.js'), 'utf8');
  const start = source.indexOf('const isBuiltInReader =');
  const end = source.indexOf('\n})();', start);
  assert.ok(start >= 0 && end > start);
  for (const [scope, url, builtIn, expected] of [
    [undefined, 'file:///overlay.html', false, 1],
    ['feed', 'file:///home.html', false, 0],
    ['disabled', 'file:///settings.html', false, 0],
    [undefined, 'about:blank', false, 0],
    [undefined, 'file:///reader.html', true, 0],
  ]) {
    let starts = 0;
    vm.runInNewContext(source.slice(start, end), {
      window: { addEventListener() {} },
      document: { documentElement: { dataset: { gsmReaderScope: scope } }, querySelector: () => builtIn },
      location: { href: url }, AJB: class { constructor() { starts++; } },
    });
    assert.equal(starts, expected, url);
  }

  // Feed scope activates lazily when opted in via gsmJitenFeed and reacts to config events.
  const listeners = new Map();
  const dataset = { gsmReaderScope: 'feed', gsmJitenFeed: 'disabled', gsmJitenPopup: 'off', gsmJitenStatusBar: 'off' };
  const statusBar = { _root: { style: { display: '' } }, _hasContent: true, showCalls: 0, hideCalls: 0, recalcCalls: 0, show() { this.showCalls++; }, hide() { this.hideCalls++; }, recalculateStats() { this.recalcCalls++; } };
  const popupManager = { leaveCalls: 0, leave() { this.leaveCalls++; } };
  const lifecycle = { starts: 0, installs: 0, destroys: 0 };
  vm.runInNewContext(source.slice(start, end), {
    window: { addEventListener(type, fn) { listeners.set(type, fn); } },
    document: { documentElement: { dataset }, querySelector: () => false },
    location: { href: 'http://gsm.localhost/' },
    AJB: class {
      constructor() { lifecycle.starts++; }
      installParsers() { lifecycle.installs++; }
      destroyParsers() { lifecycle.destroys++; }
      _gsmStatusBar() { return statusBar; }
      _gsmPopupManager() { return popupManager; }
    },
  });
  assert.equal(lifecycle.starts, 0);
  dataset.gsmJitenFeed = 'enabled';
  listeners.get('gsm-jiten-feed-config')();
  assert.equal(lifecycle.starts, 1);
  assert.equal(statusBar._root.style.display, 'none');
  assert.equal(popupManager.leaveCalls, 1);

  dataset.gsmJitenStatusBar = 'on';
  listeners.get('gsm-jiten-feed-config')();
  assert.equal(statusBar._root.style.display, '');
  assert.equal(statusBar.showCalls, 1);

  dataset.gsmJitenFeed = 'disabled';
  listeners.get('gsm-jiten-feed-config')();
  assert.equal(lifecycle.destroys, 1);
  assert.equal(statusBar._root.style.display, 'none');

  dataset.gsmJitenFeed = 'enabled';
  listeners.get('gsm-jiten-feed-config')();
  assert.equal(lifecycle.starts, 1);
  assert.equal(lifecycle.installs, 1);

  listeners.get('gsm-reader-feed-closed')();
  assert.equal(statusBar._root.style.display, 'none');
});

test('shipped Reader bundles reuse one request ID across retries', async () => {
  for (const name of ['background-worker.js', 'settings.js']) {
    const source = fs.readFileSync(path.join(__dirname, '../jiten.reader/js', name), 'utf8');
    const start = source.indexOf('const requestByUrl =');
    const end = source.indexOf('\n};', start) + 4;
    const calls = [];
    let sequence = 0;
    const context = vm.createContext({
      URL, AbortController, setTimeout, clearTimeout, MAX_RETRIES: 3, CONNECT_TIMEOUT_MS: 10000,
      rejectedApiToken: undefined, crypto: { randomUUID: () => `operation-${++sequence}` },
      waitBeforeRetry: async () => {}, isRetryable: () => true,
      readBody: response => response.text(), DOWNLOAD_STALLED: Symbol('download stalled'),
      fetch: async (_url, init) => {
        calls.push(init.headers['X-GSM-Request-Id']);
        return { status: calls.length % 2 ? 503 : 200, ok: calls.length % 2 === 0, text: async () => '{"ok":true}' };
      },
    });
    vm.runInContext(source.slice(start, end) + '\nglobalThis.request = requestByUrl;', context);
    await context.request('https://example.test/api', 'srs/review', {}, { apiToken: 'test' });
    await context.request('https://example.test/api', 'srs/review', {}, { apiToken: 'test' });
    assert.deepEqual(calls, ['operation-1', 'operation-1', 'operation-2', 'operation-2']);
  }
});

function loadHighlighter() {
  let now = 10_000;
  let nextId = 0;
  const timers = new Map();
  const elements = [];
  let observer;
  const events = [];
  const createElement = (tag) => {
    const element = {
      tag, style: {}, dataset: {}, children: [], isConnected: true, words: false, unparsedWords: false,
      get childNodes() { return this.children; },
      replaceChildren(...children) { this.children = children; },
      appendChild(child) { this.children.push(child); },
      set innerHTML(_value) { this.children = []; this.words = false; this.unparsedWords = false; },
      querySelectorAll(selector) {
        if (selector === '.jiten-word:not(.unparsed)') return this.words ? [{}] : [];
        if (selector === '.jiten-word') return (this.words || this.unparsedWords) ? [{}] : [];
        if (selector === 'p[data-line-index]') return this.children;
        return [];
      },
    };
    elements.push(element);
    return element;
  };
  const document = {
    body: { appendChild() {} }, createElement,
    getElementById: id => elements.find(el => el.id === id),
    querySelectorAll: () => [], createTreeWalker: () => ({ nextNode: () => null }),
  };
  const context = vm.createContext({
    window: { addEventListener() {}, dispatchEvent: event => events.push(event) },
    document, console, module: { exports: {} }, NodeFilter: { SHOW_TEXT: 4 },
    MutationObserver: class { constructor(callback) { observer = callback; } observe() {} },
    KeyboardEvent: class { constructor(type) { this.type = type; } },
    Date: class extends Date { static now() { return now; } },
    setTimeout: (fn, delay) => { const id = ++nextId; timers.set(id, { fn, at: now + delay }); return id; },
    clearTimeout: id => timers.delete(id),
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../jiten_highlight.js'), 'utf8'), context);
  const tick = duration => {
    const end = now + duration;
    while (true) {
      const next = [...timers.entries()].filter(([_id, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      timers.delete(next[0]); now = next[1].at; next[1].fn();
    }
    now = end;
  };
  return {
    api: context.module.exports, tick,
    parses: () => events.filter(event => event.type === 'keydown').length,
    paragraphs: () => document.getElementById('jiten-parse-container').children,
    complete: () => { document.getElementById('jiten-parse-container').words = true; observer(); tick(200); },
    completeUnparsed: () => { document.getElementById('jiten-parse-container').unparsedWords = true; observer(); tick(200); },
  };
}

test('highlight coalescing emits the newest frame on the next task and keeps original line indices', () => {
  const { api, tick, parses, paragraphs } = loadHighlighter();
  api.requestParse([{ text: '古い' }]);
  api.requestParse([{ text: 'English — café' }, { text: '新しい' }]);
  assert.equal(parses(), 0);
  tick(0);
  assert.equal(parses(), 1);
  assert.equal(paragraphs().length, 1);
  assert.equal(paragraphs()[0].textContent, '新しい');
  assert.equal(paragraphs()[0].dataset.lineIndex, '1');
});

test('identical pending and active highlight frames do not retrigger the Reader', () => {
  const { api, tick, parses, complete } = loadHighlighter();
  for (let i = 0; i < 30; i++) { api.requestParse([{ text: '猫' }]); tick(20); }
  assert.equal(parses(), 1);
  complete();
  for (let i = 0; i < 100; i++) { api.requestParse([{ text: '猫' }]); tick(20); }
  assert.equal(parses(), 1);
});

test('slow Reader parsing retains just the latest waiting frame', () => {
  const { api, tick, parses, complete, paragraphs } = loadHighlighter();
  api.requestParse([{ text: '猫' }]); tick(0);
  for (let i = 0; i < 10; i++) { api.requestParse([{ text: `犬${i}` }]); tick(30); }
  assert.equal(parses(), 1);
  assert.equal(paragraphs()[0].textContent, '猫');
  complete();
  assert.equal(parses(), 2);
  assert.equal(paragraphs()[0].textContent, '犬9');
});

test('an all-unparsed Reader result releases the newest waiting frame', () => {
  const { api, tick, parses, completeUnparsed, paragraphs } = loadHighlighter();
  api.requestParse([{ text: '猫' }]); tick(0);
  api.requestParse([{ text: '犬' }]);
  assert.equal(parses(), 1);

  completeUnparsed();

  assert.equal(parses(), 2);
  assert.equal(paragraphs()[0].textContent, '犬');
});

test('disabling highlighting or clearing text cancels a pending parse', () => {
  const { api, tick, parses } = loadHighlighter();
  api.requestParse([{ text: '猫' }]);
  api.setEnabled(false); tick(1000);
  assert.equal(parses(), 0);
  api.setEnabled(true);
  api.requestParse([{ text: '犬' }]);
  api.clearJitenHighlighting(); tick(1000);
  assert.equal(parses(), 0);
});

test('furigana script filter includes kana and extended kanji, excludes wide Latin', () => {
  for (const text of ['ひらがな', 'カタカナ', 'ｶﾅ', '𠮷', '猫']) assert.equal(textContainsJapanese(text), true);
  for (const text of ['café', 'English — text', 'ＡＢＣ', 'Привет', '한국어', '…']) assert.equal(textContainsJapanese(text), false);
});

function loadGamepad(invoke) {
  const context = vm.createContext({ module: { exports: {} }, window: { ipcRenderer: { invoke } }, console });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../dictionary_navigation.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../gamepad.js'), 'utf8'), context);
  const handler = Object.create(context.module.exports.prototype);
  handler.config = { tokenizerBackend: 'jiten-api', jitenApiKey: 'test' };
  handler.normalizeFuriganaSegments = segments => segments;
  handler.getBackendAttemptOrder = () => ['jiten-api', 'sudachi'];
  return { handler, context };
}

test('furigana sends one IPC batch and maps every response row to its source line', async () => {
  const calls = [];
  const { handler } = loadGamepad(async (channel, args) => {
    calls.push({ channel, args });
    return { tokens: [[{ start: 0 }], [{ start: 3 }]], vocabulary: [] };
  });
  handler.convertJitenPayloadToFuriganaSegments = (payload, text) => [{ text, start: payload.tokens[0][0].start }];
  const results = await handler.requestJitenFuriganaFrame([{ text: '猫' }, { text: '犬' }]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].channel, 'gsm-jiten-parse-frame');
  assert.equal(results[0].segments[0].text, '猫');
  assert.equal(results[1].segments[0].start, 3);
});

test('failed batch falls back locally without one Jiten retry per line', async () => {
  let calls = 0;
  const { handler } = loadGamepad(async () => { calls++; throw new Error('429'); });
  const backends = [];
  handler.requestFuriganaWithBackend = async (backend, text) => { backends.push(backend); return { segments: [{ text }] }; };
  const results = await handler.requestJitenFuriganaFrame([{ text: '猫' }, { text: '犬' }]);
  assert.equal(calls, 1);
  assert.deepEqual(backends, ['sudachi', 'sudachi']);
  assert.equal(results.length, 2);
});

test('unchanged furigana frames share pending and completed IPC results', async () => {
  let calls = 0;
  let resolve;
  const { handler } = loadGamepad(() => { calls++; return new Promise(done => { resolve = done; }); });
  handler.convertJitenPayloadToFuriganaSegments = () => [];
  const pending = Array.from({ length: 10 }, () => handler.requestJitenFuriganaFrame([{ text: '猫' }]));
  resolve({ tokens: [[]], vocabulary: [] });
  await Promise.all(pending);
  for (let i = 0; i < 100; i++) await handler.requestJitenFuriganaFrame([{ text: '猫' }]);
  assert.equal(calls, 1);
});

test('obsolete responses and account changes do not render or trigger fallback', async () => {
  let resolve;
  const { handler } = loadGamepad(() => new Promise(done => { resolve = done; }));
  handler.requestFuriganaWithBackend = () => assert.fail('stale fallback');
  const pending = handler.requestJitenFuriganaFrame([{ text: '猫' }]);
  handler.config.jitenApiKey = 'changed';
  resolve({ tokens: [[]], vocabulary: [] });
  assert.equal((await pending).length, 0);
});

test('missing IPC cannot bypass the broker with a direct fetch', async () => {
  const { handler, context } = loadGamepad();
  context.window.ipcRenderer = null;
  context.fetch = () => assert.fail('direct Jiten fetch');
  await assert.rejects(handler.requestJitenParse('猫'), /broker is unavailable/);
});

test('OCR highlighting reserves Jiten parsing for the authoritative final payload', () => {
  const html = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
  assert.match(html, /const JITEN_SETTINGS_RESYNC_THROTTLE_MS = 1000;/);
  const start = html.indexOf('function applyJitenHighlightingForLines');
  const end = html.indexOf('// Initialize highlight module', start);
  const calls = [];
  const context = vm.createContext({
    jitenHighlightingEnabled: true,
    textIntakePaused: false,
    jitenReaderEnabled: true,
    jitenHighlightAvailable: true,
    lastJitenSettingsSyncAt: Date.now(),
    JITEN_SETTINGS_RESYNC_THROTTLE_MS: 1000,
    jitenHighlightParsedLineId: false,
    syncJitenSettings() {},
    Date,
    console,
    window: {
      GsmJitenHighlight: {
        requestParse: (lines, lineBlocks) => { calls.push({ lines, lineBlocks }); return Promise.resolve(); },
        reposition() {},
      },
    },
  });
  vm.runInContext(`${html.slice(start, end)}\nglobalThis.applyHighlight = applyJitenHighlightingForLines;`, context);

  context.applyHighlight([{ text: '途中' }], { lineId: 'line-1', isFinal: false });
  assert.equal(calls.length, 0);
  const lineBlocks = new Map([[0, 0], [1, 0]]);
  context.applyHighlight([{ text: '確定' }, { text: 'しました' }], { lineId: 'line-1', isFinal: true }, lineBlocks);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].lineBlocks, lineBlocks);
  context.applyHighlight([{ text: '単発' }], { lineId: null, isFinal: false });
  assert.equal(calls.length, 2);
  context.textIntakePaused = true;
  context.applyHighlight([{ text: '停止中' }], null);
  assert.equal(calls.length, 2);
});

test('Jiten availability recovery preserves authoritative OCR metadata', () => {
  const html = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
  const start = html.indexOf('function applyVerifiedJitenAvailability');
  const end = html.indexOf('function jitenSettingTruthy', start);
  const calls = [];
  const context = vm.createContext({
    jitenHighlightAvailable: false,
    textIntakePaused: false,
    localVocabularyEnabled: false,
    jitenReaderEnabled: true,
    jitenHighlightingEnabled: true,
    lastJitenHighlightLines: [{ text: '途中' }],
    lastJitenHighlightMeta: { lineId: 'line-1', isFinal: false },
    lastJitenHighlightLineBlocks: new Map([[0, 0]]),
    applyJitenHighlightingForLines: (lines, meta, lineBlocks) => calls.push({ lines, meta, lineBlocks }),
    console,
    window: {
      GsmJitenHighlight: {
        setAvailable() {},
        refresh: () => calls.push({ bypassedGate: true }),
      },
    },
  });
  vm.runInContext(`${html.slice(start, end)}\nglobalThis.applyAvailability = applyVerifiedJitenAvailability;`, context);

  context.applyAvailability(true, false);

  assert.deepEqual(calls, [{
    lines: context.lastJitenHighlightLines,
    meta: context.lastJitenHighlightMeta,
    lineBlocks: context.lastJitenHighlightLineBlocks,
  }]);
});

test('intake pause suppresses automatic highlighting and Jiten furigana until resumed', () => {
  const html = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
  const start = html.indexOf('function setOverlayTextIntakePaused');
  const end = html.indexOf('// Jiten SRS Highlighting state', start);
  assert.ok(start >= 0 && end > start, 'pause handling is present');
  const calls = [];
  const context = vm.createContext({
    textIntakePaused: false, intakePauseGeneration: 0,
    jitenHighlightingEnabled: true, localVocabularyEnabled: false,
    lastJitenHighlightLines: [{ text: '猫' }], lastJitenHighlightMeta: { isFinal: true },
    lastJitenHighlightLineBlocks: null, overlayRenderGeneration: 3,
    gamepadHandler: { isUsingJitenApi: () => true },
    window: { GsmJitenHighlight: { setEnabled: value => calls.push(['enabled', value]) } },
    cancelPendingJitenFuriganaFrame: () => calls.push(['cancel']),
    resetFuriganaRenderState: () => calls.push(['clear']),
    renderFuriganaForFrame: (...args) => { calls.push(['render', ...args]); return Promise.resolve(); },
  });
  vm.runInContext(`${html.slice(start, end)}\nglobalThis.setPaused = setOverlayTextIntakePaused;`, context);
  context.setPaused(true);
  context.setPaused(true);
  assert.deepEqual(calls, [['enabled', false], ['cancel'], ['clear']]);
  context.setPaused(false);
  assert.equal(calls[3][0], 'enabled');
  assert.equal(calls[3][1], true);
  assert.equal(calls[4][0], 'render');
  assert.equal(context.intakePauseGeneration, 2);
});

test('paused Jiten furigana is not requested and an in-flight response is discarded', async () => {
  const html = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
  const start = html.indexOf('async function renderFuriganaForFrame');
  const end = html.indexOf('function isTextInMainBox', start);
  let resolveRequest;
  let calls = 0;
  const context = vm.createContext({
    intakePauseGeneration: 0, textIntakePaused: true, furiganaDictionaryGeneration: 0,
    lastJitenHighlightLines: null, lastJitenHighlightMeta: null, lastJitenHighlightLineBlocks: null,
    jitenHighlightingEnabled: false, showFurigana: true, overlayRenderGeneration: 1,
    ReadingOverlay: null, readingLanguage: 'ja',
    gamepadHandler: {
      canRequestFurigana: () => true, isUsingJitenApi: () => true,
      requestJitenFuriganaFrame: () => { calls++; return new Promise(resolve => { resolveRequest = resolve; }); },
    },
    jitenFuriganaFrameSignature: null, jitenFuriganaFrameTimer: null,
    jitenFuriganaFrameReady: null, releaseJitenFuriganaFrame: null,
    setTimeout: fn => { queueMicrotask(fn); return 1; }, clearTimeout() {},
    window: {}, document: { createDocumentFragment: () => assert.fail('stale result rendered') },
  });
  vm.runInContext(`${html.slice(start, end)}\nglobalThis.render = renderFuriganaForFrame;`, context);
  const lines = [{ text: '猫' }];
  await context.render(lines, 1, null, null);
  assert.equal(calls, 0);
  context.textIntakePaused = false;
  const pending = context.render(lines, 1, null, null);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  context.textIntakePaused = true;
  context.intakePauseGeneration++;
  resolveRequest([{ segments: [] }]);
  await pending;
});

test('all overlay inline scripts remain syntactically valid', () => {
  const settings = require('./helpers/settings-source.cjs').readSettingsSource();
  assert.ok(settings.scripts.length && settings.styles.length, 'Settings assets must load from the HTML shell');
  new vm.Script(settings.scripts);
  for (const file of ['index.html', 'settings.html']) {
    const html = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
      if (/\bsrc\s*=|type\s*=\s*["'](?:module|application\/json)/i.test(match[1])) continue;
      new vm.Script(match[2]);
    }
  }
});

test('local highlighting remains available without the Reader or API key', () => {
  const html = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
  const start = html.indexOf('function applyVerifiedJitenAvailability');
  const end = html.indexOf('function jitenSettingTruthy', start);
  const calls = [];
  const context = vm.createContext({ localVocabularyEnabled: true, jitenHighlightAvailable: false,
    jitenReaderEnabled: false, jitenHighlightingEnabled: true,
    window: { GsmJitenHighlight: { setAvailable: value => calls.push(value) } } });
  vm.runInContext(`${html.slice(start, end)}\nglobalThis.applyAvailability = applyVerifiedJitenAvailability;`, context);
  context.applyAvailability(false, true);
  assert.deepEqual(calls, [], 'Reader availability must not disable the independent local parser');
});
