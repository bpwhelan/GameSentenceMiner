const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const FuriganaUtils = require('../furigana_utils');
const ReadingOverlay = require('../reading_overlay_utils');
const { between } = require('./helpers/overlay-startup.cjs');

const indexHtml = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
const highlighterSource = fs.readFileSync(path.join(__dirname, '../jiten_highlight.js'), 'utf8');

test('normalizeFuriganaWordFilter accepts supported modes and falls back to all', () => {
  assert.equal(FuriganaUtils.normalizeFuriganaWordFilter('all'), 'all');
  assert.equal(FuriganaUtils.normalizeFuriganaWordFilter(' NOT-KNOWN '), 'not-known');
  assert.equal(FuriganaUtils.normalizeFuriganaWordFilter('New-And-Due'), 'new-and-due');
  assert.equal(FuriganaUtils.normalizeFuriganaWordFilter('new'), 'new');
  assert.equal(FuriganaUtils.normalizeFuriganaWordFilter('highlighted'), 'highlighted');
  assert.equal(FuriganaUtils.normalizeFuriganaWordFilter('unknown-mode'), 'all');
  assert.equal(FuriganaUtils.normalizeFuriganaWordFilter(null), 'all');
});

test('shouldShowFuriganaForWordToken classifies every SRS state accurately across filter modes', () => {
  const cases = [
    // [token, expected: { all, notKnown, newAndDue, newOnly, highlighted }]
    [{ states: ['new'], highlighted: true }, { all: true, notKnown: true, newAndDue: true, newOnly: true, highlighted: true }],
    [{ states: ['young'], highlighted: true }, { all: true, notKnown: true, newAndDue: false, newOnly: false, highlighted: true }],
    [{ states: ['young', 'due'], highlighted: true }, { all: true, notKnown: true, newAndDue: true, newOnly: false, highlighted: true }],
    [{ states: ['mature', 'due'], highlighted: true }, { all: true, notKnown: true, newAndDue: true, newOnly: false, highlighted: true }],
    [{ states: ['mature'], highlighted: false }, { all: true, notKnown: false, newAndDue: false, newOnly: false, highlighted: false }],
    [{ states: ['mastered'], highlighted: false }, { all: true, notKnown: false, newAndDue: false, newOnly: false, highlighted: false }],
    [{ states: ['blacklisted'], highlighted: false }, { all: true, notKnown: false, newAndDue: false, newOnly: false, highlighted: false }],
    [{ states: ['young', 'suspended'], highlighted: false }, { all: true, notKnown: false, newAndDue: false, newOnly: false, highlighted: false }],
    [{ states: ['mature', 'redundant'], highlighted: false }, { all: true, notKnown: false, newAndDue: false, newOnly: false, highlighted: false }],
    [{ states: ['redundant'], highlighted: false }, { all: true, notKnown: false, newAndDue: false, newOnly: false, highlighted: false }],
    [{ states: ['new', 'redundant'], highlighted: true }, { all: true, notKnown: true, newAndDue: true, newOnly: true, highlighted: true }],
    // Custom highlight config: e.g. user highlighted mature words only
    [{ states: ['mature'], highlighted: true }, { all: true, notKnown: false, newAndDue: false, newOnly: false, highlighted: true }],
    [{ states: ['new'], highlighted: false }, { all: true, notKnown: true, newAndDue: true, newOnly: true, highlighted: false }],
  ];

  for (const [token, expected] of cases) {
    const label = JSON.stringify(token);
    assert.equal(FuriganaUtils.shouldShowFuriganaForWordToken(token, 'all'), expected.all, `${label} all`);
    assert.equal(FuriganaUtils.shouldShowFuriganaForWordToken(token, 'not-known'), expected.notKnown, `${label} not-known`);
    assert.equal(FuriganaUtils.shouldShowFuriganaForWordToken(token, 'new-and-due'), expected.newAndDue, `${label} new-and-due`);
    assert.equal(FuriganaUtils.shouldShowFuriganaForWordToken(token, 'new'), expected.newOnly, `${label} new`);
    assert.equal(FuriganaUtils.shouldShowFuriganaForWordToken(token, 'highlighted'), expected.highlighted, `${label} highlighted`);
  }
});

test('filterAnnotationsByWordStates filters by word status, overlaps, unparsed words, astral offsets, and fallback', () => {
  // 彼女は図書館で霧島と勉強した
  const lineText = '彼女は図書館で霧島と勉強した';
  const annotations = [
    { start: 0, end: 2, text: '彼女', reading: 'かのじょ' }, // mature
    { start: 3, end: 6, text: '図書館', reading: 'としょかん' }, // new
    { start: 7, end: 9, text: '霧島', reading: 'きりしま' }, // unparsed
    { start: 10, end: 12, text: '勉強', reading: 'べんきょう' }, // young
  ];
  const wordTokens = [
    { start: 0, end: 2, states: ['mature'], highlighted: false },
    { start: 3, end: 6, states: ['new'], highlighted: true },
    { start: 10, end: 12, states: ['young'], highlighted: false },
  ];

  const readings = (mode, opts = { lineText, hasLineWordStates: true }) =>
    FuriganaUtils.filterAnnotationsByWordStates(annotations, wordTokens, mode, opts).map(a => a.text);

  assert.deepEqual(readings('all'), ['彼女', '図書館', '霧島', '勉強']);
  assert.deepEqual(readings('not-known'), ['図書館', '霧島', '勉強']);
  assert.deepEqual(readings('new-and-due'), ['図書館']);
  assert.deepEqual(readings('new'), ['図書館']);
  assert.deepEqual(readings('highlighted'), ['図書館']);

  // Fallback when no word-state source is active: keep all annotations.
  assert.deepEqual(readings('new', { lineText, hasLineWordStates: false }), ['彼女', '図書館', '霧島', '勉強']);

  // Compound split mismatch: one Sudachi annotation overlapping mature + new Jiten tokens stays visible.
  const compound = [{ start: 0, end: 3, text: '図書館', reading: 'としょかん' }];
  const splitTokens = [
    { start: 0, end: 2, states: ['mature'], highlighted: false },
    { start: 2, end: 3, states: ['new'], highlighted: true },
  ];
  assert.deepEqual(
    FuriganaUtils.filterAnnotationsByWordStates(compound, splitTokens, 'new', { lineText: '図書館', hasLineWordStates: true }).map(a => a.text),
    ['図書館']
  );

  // Astral prefix: Sudachi code-point offsets [2, 4) map cleanly onto UTF-16 Jiten token [3, 5).
  const astralLine = '😀 図書館';
  const sudachiAnnotation = [{ start: 2, end: 5, text: '図書館', reading: 'としょかん' }];
  const jitenUtf16Tokens = [{ start: 3, end: 6, states: ['mature'], highlighted: false }];
  assert.deepEqual(
    FuriganaUtils.filterAnnotationsByWordStates(sudachiAnnotation, jitenUtf16Tokens, 'new', { lineText: astralLine, hasLineWordStates: true }),
    []
  );
});

test('gamepad JitenAPI and JPDB API furigana segments carry normalized knownStates through ReadingOverlay', async () => {
  let jpdbRequestBody = null;
  const context = vm.createContext({
    module: { exports: {} },
    console,
    window: { GSMFuriganaUtils: FuriganaUtils },
    fetch: async (_url, init) => {
      jpdbRequestBody = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          tokens: [
            [0, 0, 2, [['彼女', 'かのじょ']]],
            [1, 3, 3, [['図書館', 'としょかん']]],
            [2, 7, 2, [['勉強', 'べんきょう']]],
          ],
          vocabulary: [
            [1, 1, 0, '彼女', 'かのじょ', 100, [], ['known']],
            [2, 1, 0, '図書館', 'としょかん', 500, [], null],
            [3, 1, 0, '勉強', 'べんきょう', 300, [], ['learning', 'due']],
          ],
        }),
      };
    },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../dictionary_navigation.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../gamepad.js'), 'utf8'), context);
  const handler = Object.create(context.module.exports.prototype);
  handler.config = {
    tokenizerBackend: 'jpdb-api',
    jpdbApiKey: 'test-token',
    jpdbApiEndpoint: 'https://jpdb.io/api/v1/parse',
    jpdbRequestTimeout: 2000,
  };

  // JitenAPI payload -> segments -> ReadingOverlay annotations
  const jitenSegments = handler.normalizeFuriganaSegments(
    handler.convertJitenPayloadToFuriganaSegments({
      tokens: [[
        { wordId: 10, readingIndex: 0, start: 0, length: 2 },
        { wordId: 20, readingIndex: 1, start: 3, length: 3 },
      ]],
      vocabulary: [
        { wordId: 10, readingIndex: 0, spelling: '彼女', reading: '彼女[かのじょ]', knownState: [2] },
        { wordId: 20, readingIndex: 1, spelling: '図書館', reading: '図書館[としょかん]', knownState: [0] },
      ],
    }, '彼女は図書館'),
    '彼女は図書館',
    'jiten-api'
  );
  assert.deepEqual(jitenSegments[0].knownStates, ['mature']);
  assert.equal(jitenSegments[0].wordId, 10);
  assert.deepEqual(jitenSegments[1].knownStates, ['new']);
  assert.equal(jitenSegments[1].wordId, 20);
  assert.equal(jitenSegments[1].readingIndex, 1);

  const jitenAnnotations = ReadingOverlay.buildJapaneseAnnotations('彼女は図書館', jitenSegments);
  assert.deepEqual(jitenAnnotations[0].knownStates, ['mature']);
  assert.deepEqual(jitenAnnotations[1].knownStates, ['new']);

  // JPDB API request includes card_state and maps all card states cleanly.
  const jpdbResult = await handler.requestFuriganaFromJpdbApi('彼女は図書館で勉強', 0, 2000);
  assert.ok(jpdbRequestBody.vocabulary_fields.includes('card_state'));
  assert.deepEqual(JSON.parse(JSON.stringify(jpdbResult.segments.map(s => s.knownStates))), [
    ['mature'],
    ['new'],
    ['young', 'due'],
  ]);
});

function setupRendererIntegration(t, {
  jitenHighlightingEnabled = true,
  jitenReaderEnabled = true,
  furiganaWordFilter = 'new',
  tokenizerBackend = 'sudachi',
  jitenApiKey = '',
  segmentsByLine = {},
} = {}) {
  const dom = new JSDOM(
    '<!doctype html><body><div id="jiten-parse-container"></div><div id="furigana-layer"></div></body>',
    { runScripts: 'outside-only' }
  );
  t.after(() => dom.window.close());
  const { window } = dom;
  const { document } = window;
  let now = 10_000;
  let nextTimerId = 0;
  const timers = new Map();

  window.Date.now = () => now;
  window.setTimeout = (fn, delay = 0) => {
    const id = ++nextTimerId;
    timers.set(id, { fn, at: now + delay });
    return id;
  };
  window.clearTimeout = (id) => timers.delete(id);
  window.console.log = () => {};
  window.innerWidth = 1000;
  window.innerHeight = 800;

  const tick = (duration) => {
    const end = now + duration;
    while (true) {
      const next = [...timers.entries()]
        .filter(([, timer]) => timer.at <= end)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      timers.delete(next[0]);
      now = next[1].at;
      next[1].fn();
    }
    now = end;
  };

  window.eval(highlighterSource);

  const ipcSent = [];
  Object.assign(window, {
    FuriganaUtils,
    GSMFuriganaUtils: FuriganaUtils,
    ReadingOverlay,
    ipcRenderer: {
      send: (...args) => ipcSent.push(args),
      on: () => {},
      invoke: async () => ({}),
    },
    gamepadSettings: {
      tokenizerBackend,
      jitenApiKey,
      jpdbApiKey: '',
    },
    gamepadHandler: {
      canRequestFurigana: () => true,
      isUsingJitenApi: () => false,
      requestFurigana: async (text) => ({ segments: segmentsByLine[text] || [] }),
    },
    offsetX: 0,
    offsetY: 0,
    manualMode: false,
    manualHotkeyPressed: false,
    shouldHideOverlayWhenManualInactive: () => false,
    pinyinToneColorsEnabled: false,
    mapPercentToMagpie: (x, y) => ({ x, y }),
    furiganaLayer: document.getElementById('furigana-layer'),
  });

  window.eval(`
    let showFurigana = true;
    let furiganaVisible = true;
    let hideFuriganaOnStartup = false;
    let hideFuriganaAfterSeconds = 0;
    let furiganaWordFilter = ${JSON.stringify(furiganaWordFilter)};
    let furiganaAutoHidden = false;
    let furiganaAutoHideTimer = null;
    let readingLanguage = 'japanese';
    let overlayRenderGeneration = 1;
    let lastFuriganaRenderSignature = null;
    let lastResolvedFuriganaFrame = null;
    let overlayTextBoxesVisible = true;
    let furiganaDictionaryGeneration = 0;
    let jitenFuriganaFrameTimer = null;
    let releaseJitenFuriganaFrame = null;
    let jitenFuriganaFrameSignature = null;
    let jitenFuriganaFrameReady = null;
    let textIntakePaused = false;
    let intakePauseGeneration = 0;
    let jitenHighlightingEnabled = ${JSON.stringify(jitenHighlightingEnabled)};
    let jitenReaderEnabled = ${JSON.stringify(jitenReaderEnabled)};
    let localVocabularyEnabled = false;
    let jitenHighlightAvailable = ${JSON.stringify(jitenReaderEnabled)};
    let lastJitenHighlightLines = null;
    let lastJitenHighlightMeta = null;
    let lastJitenHighlightLineBlocks = null;
    let lastJitenSettingsSyncAt = Date.now();
    const JITEN_SETTINGS_RESYNC_THROTTLE_MS = 1000;
    const furiganaLineCache = new Map();
    function getCachedFuriganaLine() { return null; }
    function setCachedFuriganaLine() {}
    function cancelPendingJitenFuriganaFrame() {}
    function syncJitenSettings() {}
    function pushJitenWordStyleConfigToHighlighter() {}
    ${between(indexHtml, '  function normalizeFuriganaWordFilterValue(', '  function setLocalVocabularyEnabled(')}
    ${between(indexHtml, '  function applyJitenHighlightingForLines(', '  // Enabling the reader re-loads')}
    ${between(indexHtml, '  function applyOptimisticHighlightState(', '  async function handleJitenGradeRequest(')}
    ${between(indexHtml, '  function shouldShowFuriganaLayer(', '  function getFuriganaBackendCacheSignature(')}
    ${between(indexHtml, '  function isOverlayLineVertical(', '  function buildOverlayLineRenderUnits(')}
    ${between(indexHtml, '  function buildLineCharacterBoxes(', '  function isTextInMainBox(')}
    window.__testApi = {
      renderFuriganaForFrame,
      rerenderCachedFuriganaFrame,
      applyOptimisticHighlightState,
      setFilter(mode) {
        furiganaWordFilter = normalizeFuriganaWordFilterValue(mode);
        syncJitenWordStateParsing('test-filter-change');
        rerenderCachedFuriganaFrame();
      },
      setHighlighting(enabled) {
        setJitenHighlightingEnabled(enabled);
        rerenderCachedFuriganaFrame();
      },
      setGeneration(gen) { overlayRenderGeneration = gen; },
      syncParsing() { syncJitenWordStateParsing('test-init'); },
    };
  `);

  window.__testApi.syncParsing();

  const furiganaReadings = () =>
    Array.from(document.querySelectorAll('#furigana-layer .furigana-reading')).map(el => el.textContent);
  const visibleHighlights = () =>
    Array.from(document.querySelectorAll('.gsm-jiten-hl')).filter(el => el.style.display !== 'none');

  return {
    window,
    document,
    tick,
    api: window.__testApi,
    jiten: window.GsmJitenHighlight,
    furiganaReadings,
    visibleHighlights,
    paragraphs: () => Array.from(document.querySelectorAll('#jiten-parse-container p[data-line-index]')),
  };
}

function makeOcrLine(text) {
  return {
    text,
    isVertical: false,
    words: [{ text, bounding_rect: { x1: 0.1, y1: 0.2, x3: 0.7, y3: 0.28 } }],
  };
}

test('overlay waits for pending Jiten parse without flashing known furigana, filters by mode, and updates live on grade/style', async (t) => {
  const lineText = '彼女は図書館で勉強';
  const env = setupRendererIntegration(t, {
    jitenHighlightingEnabled: true,
    jitenReaderEnabled: true,
    furiganaWordFilter: 'new',
    segmentsByLine: {
      [lineText]: [
        { text: '彼女', start: 0, end: 2, reading: 'かのじょ' },
        { text: 'は', start: 2, end: 3, reading: 'は' },
        { text: '図書館', start: 3, end: 6, reading: 'としょかん' },
        { text: 'で', start: 6, end: 7, reading: 'で' },
        { text: '勉強', start: 7, end: 9, reading: 'べんきょう' },
      ],
    },
  });

  // Render an OCR frame while Jiten has not completed parsing yet.
  await env.api.renderFuriganaForFrame([makeOcrLine(lineText)], 1, { lineId: '1', isFinal: true }, null);
  env.tick(0);

  // Must not flash unfiltered furigana while Jiten parse is pending!
  assert.deepEqual(env.furiganaReadings(), []);

  // Jiten Reader completes parsing into #jiten-parse-container.
  env.paragraphs()[0].innerHTML =
    '<span class="jiten-word mature" wordId="1" readingIndex="0">彼女</span>は' +
    '<span class="jiten-word new" wordId="2" readingIndex="0">図書館</span>で' +
    '<span class="jiten-word young" wordId="3" readingIndex="0">勉強</span>';
  await Promise.resolve();
  env.tick(200);

  // 'new' mode shows furigana only on 図書館.
  assert.deepEqual(env.furiganaReadings(), ['としょかん']);

  // Switching modes live immediately updates furigana without re-requesting OCR/tokenizer.
  env.api.setFilter('not-known');
  assert.deepEqual(env.furiganaReadings(), ['としょかん', 'べんきょう']);

  env.api.setFilter('all');
  assert.deepEqual(env.furiganaReadings(), ['かのじょ', 'としょかん', 'べんきょう']);

  // 'highlighted' follows Jiten wordStyleConfig live.
  env.jiten.setStyleConfig({
    states: {
      new: { effects: [{ type: 'underline', colour: '#ffff00', style: 'solid', thickness: 3 }] },
      young: { effects: [] },
      mature: { effects: [] },
    },
  });
  env.api.setFilter('highlighted');
  assert.deepEqual(env.furiganaReadings(), ['としょかん']);

  env.jiten.setStyleConfig({
    states: {
      new: { effects: [{ type: 'underline', colour: '#ffff00', style: 'solid', thickness: 3 }] },
      young: { effects: [{ type: 'underline', colour: '#ff9900', style: 'solid', thickness: 2 }] },
      mature: { effects: [] },
    },
  });
  assert.deepEqual(env.furiganaReadings(), ['としょかん', 'べんきょう']);

  // Grading 図書館 as mastered (Never Forget) removes its furigana immediately!
  env.api.setFilter('new');
  assert.deepEqual(env.furiganaReadings(), ['としょかん']);
  env.api.applyOptimisticHighlightState(2, 0, 'state', null, 'neverForget');
  assert.deepEqual(env.furiganaReadings(), []);
});

test('furigana filtering works via background Jiten parsing even when Jiten highlighting underlines are disabled', async (t) => {
  const lineText = '彼女は図書館';
  const env = setupRendererIntegration(t, {
    jitenHighlightingEnabled: false,
    jitenReaderEnabled: true,
    furiganaWordFilter: 'new',
    segmentsByLine: {
      [lineText]: [
        { text: '彼女', start: 0, end: 2, reading: 'かのじょ' },
        { text: 'は', start: 2, end: 3, reading: 'は' },
        { text: '図書館', start: 3, end: 6, reading: 'としょかん' },
      ],
    },
  });

  // Add .text-box nodes so highlights WOULD render if visible were true.
  [...lineText].forEach((ch, idx) => {
    const box = env.document.createElement('span');
    box.className = 'text-box';
    box.dataset.lineIndex = '0';
    box.textContent = ch;
    box.getBoundingClientRect = () => ({ left: idx * 20, right: idx * 20 + 20, top: 20, bottom: 40, width: 20, height: 20 });
    env.document.body.appendChild(box);
  });

  await env.api.renderFuriganaForFrame([makeOcrLine(lineText)], 1, { lineId: '1', isFinal: true }, null);
  env.tick(0);

  env.paragraphs()[0].innerHTML =
    '<span class="jiten-word mature" wordId="1" readingIndex="0">彼女</span>は' +
    '<span class="jiten-word new" wordId="2" readingIndex="0">図書館</span>';
  await Promise.resolve();
  env.tick(200);

  assert.deepEqual(env.furiganaReadings(), ['としょかん']);
  assert.equal(env.visibleHighlights().length, 0, 'underlines stay hidden when jitenHighlightingEnabled is off');
});

test('provisional OCR frame does not reuse stale Jiten word states or flash unfiltered furigana', async (t) => {
  const oldLine = '彼女は図書館';
  const newLine = '新しい世界';
  const env = setupRendererIntegration(t, {
    jitenHighlightingEnabled: true,
    jitenReaderEnabled: true,
    furiganaWordFilter: 'new',
    segmentsByLine: {
      [oldLine]: [
        { text: '彼女', start: 0, end: 2, reading: 'かのじょ' },
        { text: '図書館', start: 3, end: 6, reading: 'としょかん' },
      ],
      [newLine]: [
        { text: '新しい', start: 0, end: 3, reading: 'あたらしい' },
        { text: '世界', start: 3, end: 5, reading: 'せかい' },
      ],
    },
  });

  await env.api.renderFuriganaForFrame([makeOcrLine(oldLine)], 1, { lineId: '1', isFinal: true }, null);
  env.tick(0);
  env.paragraphs()[0].innerHTML =
    '<span class="jiten-word mature">彼女</span>は<span class="jiten-word new">図書館</span>';
  await Promise.resolve();
  env.tick(200);
  assert.deepEqual(env.furiganaReadings(), ['としょかん']);

  // New provisional frame arrives — must not flash all furigana or apply oldLine states.
  env.api.setGeneration(2);
  await env.api.renderFuriganaForFrame([makeOcrLine(newLine)], 2, { lineId: '2', isFinal: false }, null);
  assert.deepEqual(env.furiganaReadings(), []);

  // Final frame arrives and Jiten parses it.
  env.api.setGeneration(3);
  await env.api.renderFuriganaForFrame([makeOcrLine(newLine)], 3, { lineId: '2', isFinal: true }, null);
  env.tick(0);
  env.paragraphs()[0].innerHTML =
    '<span class="jiten-word mature">新しい</span><span class="jiten-word new">世界</span>';
  await Promise.resolve();
  env.tick(200);
  assert.deepEqual(env.furiganaReadings(), ['せかい']);
});

test('segment-level knownStates filter immediately without Jiten Reader and fall back when no source is active', async (t) => {
  const lineText = '彼女は図書館';
  const envWithStates = setupRendererIntegration(t, {
    jitenHighlightingEnabled: false,
    jitenReaderEnabled: false,
    furiganaWordFilter: 'new',
    tokenizerBackend: 'jiten-api',
    jitenApiKey: 'test-key',
    segmentsByLine: {
      [lineText]: [
        { text: '彼女', start: 0, end: 2, reading: 'かのじょ', knownStates: ['mature'], wordId: 10, readingIndex: 0 },
        { text: '図書館', start: 3, end: 6, reading: 'としょかん', knownStates: ['new'], wordId: 20, readingIndex: 0 },
      ],
    },
  });

  await envWithStates.api.renderFuriganaForFrame([makeOcrLine(lineText)], 1, { lineId: '1', isFinal: true }, null);
  assert.deepEqual(envWithStates.furiganaReadings(), ['としょかん']);

  // Grading updates cached JitenAPI segment states immediately too.
  envWithStates.api.applyOptimisticHighlightState(20, 0, 'state', null, 'neverForget');
  assert.deepEqual(envWithStates.furiganaReadings(), []);

  // No word-status source at all (Sudachi + Jiten Reader disabled) -> fallback shows all furigana.
  const envNoSource = setupRendererIntegration(t, {
    jitenHighlightingEnabled: false,
    jitenReaderEnabled: false,
    furiganaWordFilter: 'new',
    tokenizerBackend: 'sudachi',
    segmentsByLine: {
      [lineText]: [
        { text: '彼女', start: 0, end: 2, reading: 'かのじょ' },
        { text: '図書館', start: 3, end: 6, reading: 'としょかん' },
      ],
    },
  });
  await envNoSource.api.renderFuriganaForFrame([makeOcrLine(lineText)], 1, { lineId: '1', isFinal: true }, null);
  assert.deepEqual(envNoSource.furiganaReadings(), ['かのじょ', 'としょかん']);
});

test('settings UI exposes furiganaWordFilter options and hides the filter for Chinese pinyin', (t) => {
  const settingsHtml = fs.readFileSync(path.join(__dirname, '../settings.html'), 'utf8');
  const bindingsJs = fs.readFileSync(path.join(__dirname, '../settings/bindings.js'), 'utf8');
  const dom = new JSDOM(settingsHtml, { runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const { window } = dom;
  const { document } = window;

  const select = document.getElementById('furiganaWordFilter');
  const label = document.getElementById('furiganaWordFilterLabel');
  assert.ok(select, 'furiganaWordFilter select exists');
  assert.ok(label, 'furiganaWordFilterLabel exists');
  assert.deepEqual(
    Array.from(select.options, opt => opt.value),
    ['all', 'not-known', 'new-and-due', 'new', 'highlighted']
  );

  window.eval(between(bindingsJs, 'function syncReadingLanguageUi(', 'function syncLastSentOcrPresenceUi('));
  const langSelect = document.getElementById('readingLanguage');
  langSelect.value = 'chinese';
  window.syncReadingLanguageUi();
  assert.equal(label.style.display, 'none');
  langSelect.value = 'japanese';
  window.syncReadingLanguageUi();
  assert.equal(label.style.display, '');
});
