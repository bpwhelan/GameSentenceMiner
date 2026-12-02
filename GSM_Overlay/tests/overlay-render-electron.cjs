// Exact before/after DOM, pixel geometry and layout-cost comparison in Chromium.
const { app, BrowserWindow, session } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const { execFileSync } = require('node:child_process');
const { rendererFixtureSource, renderCases, line, overlayRoot, readRenderer } = require('./helpers/overlay-render.cjs');
const { between } = require('./helpers/overlay-startup.cjs');

const reference = execFileSync('git', ['rev-parse', process.argv[2] || 'HEAD'], { cwd: overlayRoot, encoding: 'utf8' }).trim();
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gsm-overlay-render-'));
app.setPath('userData', path.join(directory, 'profile'));
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND');
const timeout = setTimeout(() => { console.error('Overlay render comparison timed out'); app.exit(1); }, 120_000);

app.whenReady().then(async () => {
  const baseline = execFileSync('git', ['show', `${reference}:GSM_Overlay/index.html`], { cwd: overlayRoot, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
  const blocks = fs.readFileSync(path.join(overlayRoot, 'block_detection.js'), 'utf8');
  const referenceBlocks = execFileSync('git', ['show', `${reference}:GSM_Overlay/block_detection.js`], { cwd: overlayRoot, encoding: 'utf8' });
  const windows = [];
  for (const html of [baseline, readRenderer()]) {
    const window = new BrowserWindow({ show: false, width: 1920, height: 1080, webPreferences: { session: session.fromPartition(`render-${windows.length}`), backgroundThrottling: false } });
    window.webContents.on('console-message', event => { if (event.level === 'error') console.error(event.message); });
    await window.loadURL('about:blank');
    await window.webContents.executeJavaScript(rendererFixtureSource(html, windows.length === 0 ? referenceBlocks : blocks));
    if (windows.length === 1) {
      await window.webContents.executeJavaScript(fs.readFileSync(path.join(overlayRoot, 'window_occlusion.js'), 'utf8'));
    }
    window.webContents.debugger.attach('1.3');
    await window.webContents.debugger.sendCommand('Performance.enable');
    windows.push(window);
  }
  const run = (window, payload, options) => window.webContents.executeJavaScript(`renderFixture(${JSON.stringify(payload)}, ${JSON.stringify(options)})`);
  let comparisons = 0;
  for (const size of [[1920, 1080], [1280, 720], [1023, 767]]) {
    // Native window resize/menu updates can arrive asynchronously on Windows.
    // Pin the CSS viewport in Chromium so both versions see identical geometry.
    for (const window of windows) await window.webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', {
      width: size[0], height: size[1], screenWidth: size[0], screenHeight: size[1], deviceScaleFactor: 1, mobile: false,
    });
    for (const payload of renderCases()) {
      for (const options of [{}, { offsetX: -1.237, offsetY: 2.741, pinned: true, mainBoxBounds: { left: 100, top: 200, right: 1000, bottom: 750 } }, { recycled: true }, { magpie: {
        sourceWindowLeftEdgePosition: 321, sourceWindowTopEdgePosition: 157,
        sourceWindowRightEdgePosition: 1541, sourceWindowBottomEdgePosition: 867,
        magpieWindowLeftEdgePosition: 0, magpieWindowTopEdgePosition: 0,
        magpieWindowRightEdgePosition: 2560, magpieWindowBottomEdgePosition: 1440,
      } }]) {
        for (const window of windows) await window.webContents.executeJavaScript('resetFixture()');
        for (const frame of [options, { ...options, offsetX: 1.734, offsetY: -0.83 }, { ...options, supplemental: true }]) {
          const outputs = [];
          for (const window of windows) outputs.push(await run(window, payload, frame));
          if (frame.magpie) {
            // The rewrite deliberately removes invisible source-plane hit areas.
            // Compare all painted text/geometry, and assert those areas are gone.
            assert.equal(await windows[1].webContents.executeJavaScript("document.querySelectorAll('.big-interactive-area').length"), 0);
            for (const output of outputs) output.html = output.html.replace(/<div class="big-interactive-area[^>]*><\/div>/g, '');
          }
          try {
            assert.deepEqual(outputs[1], outputs[0]);
          } catch {
            const mismatchPath = path.join(directory, 'mismatch.json');
            fs.writeFileSync(mismatchPath, JSON.stringify({ comparisons, size, payload, frame, outputs }, null, 2));
            throw new Error(`Renderer mismatch at comparison ${comparisons}; details: ${mismatchPath}`);
          }
          comparisons++;
        }
      }
    }
  }
  const payload = renderCases().at(-1);
  const timings = [[], []], layoutCounts = [[], []];
  for (const window of windows) {
    await window.webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', {
      width: 1920, height: 1080, screenWidth: 1920, screenHeight: 1080, deviceScaleFactor: 1, mobile: false,
    });
    await window.webContents.executeJavaScript('resetFixture()');
    await run(window, payload, {});
  }
  for (let repeat = 0; repeat < 6; repeat++) {
    for (const side of (repeat % 2 ? [0, 1] : [1, 0])) {
      const window = windows[side];
      const measure = async () => Object.fromEntries((await window.webContents.debugger.sendCommand('Performance.getMetrics')).metrics.map(({ name, value }) => [name, value]));
      const before = await measure();
      const elapsed = await window.webContents.executeJavaScript(`(() => { const start = performance.now(); for (let i = 0; i < 4; i++) { resetFixture(); renderFixture(${JSON.stringify(payload)}, { measureOnly: true }); } return (performance.now() - start) / 4; })()`);
      const after = await measure();
      timings[side].push(elapsed);
      layoutCounts[side].push((after.LayoutCount - before.LayoutCount) / 4);
    }
  }
  const median = values => { const sorted = values.slice().sort((a, b) => a - b); return (sorted[2] + sorted[3]) / 2; };
  const metrics = windows.map((_, side) => ({ milliseconds: median(timings[side]), layoutsPerFrame: median(layoutCounts[side]), roundsMs: timings[side] }));
  console.log(JSON.stringify({ comparisons, reference, benchmarkViewport: [1920, 1080], metrics }, null, 2));
  assert(metrics[1].layoutsPerFrame <= 3, 'Rendering must batch layout reads across the frame');
  // Exercise real Chromium hit-testing with production-rendered OCR boxes.
  // Physical desktop pixels include a negative monitor origin and 200% scaling.
  const coverage = await windows[1].webContents.executeJavaScript(`(() => {
    resetFixture();
    GSMWindowOcclusion.setDisplayInfo({ physicalBounds: { x: -3840, y: -200, width: 3840, height: 2160 } });
    const payload = ${JSON.stringify({ data: [line('猫犬鳥', 0.1, 0.2, 0.3, 0.04, false, true)] })};
    renderFixture(payload);
    const boxes = [...document.querySelectorAll('.text-box')].filter(box => box.textContent.trim());
    const first = boxes[0], last = boxes.at(-1);
    const rect = first.getBoundingClientRect();
    const point = box => { const r = box.getBoundingClientRect(); return { x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2 }; };
    const hit = box => { const p = point(box); return document.elementFromPoint(p.x, p.y)?.closest('.text-box') === box; };
    const cover = { left: (rect.left - 1) * 2 - 3840, top: (rect.top - 1) * 2 - 200,
      right: rect.right * 2 - 3840, bottom: (rect.bottom + 1) * 2 - 200 };
    const before = hit(first);
    GSMWindowOcclusion.setHideCoveredText(true);
    window.dispatchEvent(new CustomEvent('gsm-window-state-update', { detail: { data: 'background', occlusion_rects: [cover] } }));
    const hidden = getComputedStyle(first).visibility === 'hidden';
    const coveredHit = hit(first), visibleHit = hit(last);
    // Recalibration/new OCR must reuse the mask before allowing a lookup.
    renderFixture(payload);
    const hiddenAfterRender = getComputedStyle(document.querySelector('.text-box')).visibility === 'hidden';
    window.dispatchEvent(new CustomEvent('gsm-window-state-update', { detail: { data: 'active', occlusion_rects: [] } }));
    const restoredHit = hit(document.querySelector('.text-box'));
    return { before, hidden, coveredHit, visibleHit, hiddenAfterRender, restoredHit };
  })()`);
  assert.deepEqual(coverage, { before: true, hidden: true, coveredHit: false, visibleHit: true, hiddenAfterRender: true, restoredHit: true });
  console.log('Partial coverage: covered text rejects pointer hits; visible and restored text remain lookupable.');

  // Use the bundled Yomitan scanner to verify that new margins contain actual
  // lookupable text, rather than merely a larger elementFromPoint target.
  const lookupPage = path.join(directory, 'lookup.html');
  fs.writeFileSync(lookupPage, '<!doctype html><meta charset="utf-8"><body></body>');
  const generatorUrl = pathToFileURL(path.join(overlayRoot, 'yomitan/js/dom/text-source-generator.js')).href;
  const lookupWindow = windows[1];
  await lookupWindow.loadFile(lookupPage);
  await lookupWindow.webContents.executeJavaScript(rendererFixtureSource(readRenderer(), blocks));
  await lookupWindow.webContents.executeJavaScript(`(async () => {
    const { TextSourceGenerator } = await import(${JSON.stringify(generatorUrl)});
    const generator = new TextSourceGenerator();
    window.scanPoint = ({ x, y }) => {
      const source = generator.getRangeFromPoint(x, y, { deepContentScan: false, normalizeCssZoom: false, language: 'japanese', browser: 'chrome' });
      if (!source) return null;
      source.setEndOffset(2, false, false);
      const text = source.text();
      source.cleanup();
      return text;
    };
  })()`);
  const magpieLookup = await lookupWindow.webContents.executeJavaScript(`(() => {
    const display = { physicalBounds: { x: -1920, y: 164 }, physicalSize: { width: 1920, height: 1080 } };
    renderFixture(${JSON.stringify({ data: [line('日本語', 0.2, 0.4, 0.3, 0.1)] })}, { display });
    const box = document.querySelector('.text-box');
    const range = document.createRange();
    range.selectNodeContents(box);
    const glyphCenter = () => {
      const rect = range.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    };
    const original = glyphCenter();
    const before = scanPoint(original);
    applyFixtureMagpieInfo({
      sourceWindowLeftEdgePosition: -1728, sourceWindowTopEdgePosition: 272,
      sourceWindowRightEdgePosition: -768, sourceWindowBottomEdgePosition: 812,
      magpieWindowLeftEdgePosition: -1920, magpieWindowTopEdgePosition: 164,
      magpieWindowRightEdgePosition: 0, magpieWindowBottomEdgePosition: 1244,
    });
    const scaled = scanPoint(glyphCenter());
    const stale = scanPoint(original);
    applyFixtureMagpieInfo(null);
    return { before, scaled, stale, restored: scanPoint(original) };
  })()`);
  assert.deepEqual(magpieLookup, { before: '日本', scaled: '日本', stale: null, restored: '日本' });
  console.log('Magpie scaling moves the active lookup target without a new OCR result.');

  let lookupChecks = 0;
  for (const vertical of [false, true]) {
    const words = Array.from('なんで本当に').map((text, i) => ({ text, bounding_rect: {
      x1: (100 + (vertical ? 0 : i * 52)) / 1920,
      y1: (200 + (vertical ? i * 52 : 0)) / 1080,
      x3: (100 + (vertical ? 56 : i * 52 + 34)) / 1920,
      y3: (200 + (vertical ? i * 52 + 34 : 56)) / 1080,
    } }));
    const payload = { data: [{ text: 'なんで本当に', words, isVertical: vertical, bounding_rect: {
      x1: words[0].bounding_rect.x1, y1: words[0].bounding_rect.y1,
      x3: words.at(-1).bounding_rect.x3, y3: words.at(-1).bounding_rect.y3,
    } }] };
    for (const size of [[1920, 1080], [1280, 720]]) {
      for (const options of [{}, { offsetX: 1.25, offsetY: -0.8 }, { magpie: {
        sourceWindowLeftEdgePosition: 0, sourceWindowTopEdgePosition: 0,
        sourceWindowRightEdgePosition: 1920, sourceWindowBottomEdgePosition: 1080,
        magpieWindowLeftEdgePosition: 0, magpieWindowTopEdgePosition: 0,
        magpieWindowRightEdgePosition: 2560, magpieWindowBottomEdgePosition: 1440,
      } }]) {
        await lookupWindow.webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', {
          width: size[0], height: size[1], deviceScaleFactor: 1, mobile: false,
        });
        await lookupWindow.webContents.executeJavaScript('resetFixture()');
        await run(lookupWindow, payload, options);
        const points = await lookupWindow.webContents.executeJavaScript(`(() => {
          const boxes = [...document.querySelectorAll('.text-box')];
          const box = boxes.find(box => box.textContent === '本');
          const r = box.getBoundingClientRect();
          const next = boxes.find(box => box.textContent === '当').getBoundingClientRect();
          return ${vertical} ? [
            { x: (r.left + r.right) / 2, y: r.top + 1 },
            { x: (r.left + r.right) / 2, y: r.bottom - 1 },
            { x: (next.left + next.right) / 2, y: next.top + 1 },
          ] : [
            { x: r.left + 1, y: (r.top + r.bottom) / 2 },
            { x: r.right - 1, y: (r.top + r.bottom) / 2 },
            { x: next.left + 1, y: (next.top + next.bottom) / 2 },
          ];
        })()`);
        const after = await lookupWindow.webContents.executeJavaScript(`${JSON.stringify(points)}.map(scanPoint)`);
        assert.deepEqual(after, ['本当', '本当', '当に'], 'the fixed start, extended end and next character must remain distinct lookup targets');
        lookupChecks += points.length;
      }
    }
  }
  console.log(`Character margins: ${lookupChecks} fixed-start, extended-end and neighbor points scan the correct word, including vertical text, offsets and Magpie scaling.`);

  // Verify production reading geometry and Jiten CSS in Chromium. jsdom cannot
  // resolve vertical writing modes, logical borders or transformed bounds.
  const readingWindow = windows[1];
  await readingWindow.webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', {
    width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false,
  });
  for (const name of ['furigana_utils.js', 'reading_overlay_utils.js', 'jiten_highlight.js']) {
    await readingWindow.webContents.executeJavaScript(fs.readFileSync(path.join(overlayRoot, name), 'utf8'));
  }
  const html = readRenderer();
  await readingWindow.webContents.executeJavaScript(`(() => {
    const FuriganaUtils = window.GSMFuriganaUtils, ReadingOverlay = window.GSMReadingOverlay;
    const readingLanguage = 'japanese', pinyinToneColorsEnabled = false;
    let offsetX = 0, offsetY = 0, magpie = null;
    const mapPercentToMagpie = (x, y) => window.GSMMagpie.mapPercentToMagpie(x, y, magpie, null);
    ${between(html, '  function isOverlayLineVertical(', '  function buildOverlayLineRenderUnits(')}
    ${between(html, '  function roundFuriganaSignatureValue(', '  function getFuriganaBackendCacheSignature(')}
    ${between(html, '  function buildLineCharacterBoxes(', '  async function renderFuriganaForFrame(')}
    ${between(html, "  const JITEN_GSM_STYLE_ID =", '  function pushJitenWordStyleConfigToHighlighter(')}
    window.isOverlayLineVertical = isOverlayLineVertical;
    window.renderReadingFixture = async (source, segments, options, config) => {
      offsetX = options.offsetX || 0; offsetY = options.offsetY || 0; magpie = options.magpie || null;
      document.querySelectorAll('.furigana-box').forEach(node => node.remove());
      const style = document.getElementById(JITEN_GSM_STYLE_ID) || document.createElement('style');
      style.id = JITEN_GSM_STYLE_ID;
      style.textContent = config ? generateGsmJitenWordStyleCSS(config) : '';
      document.head.appendChild(style);
      const boxes = createFuriganaBoxesForLine(source, segments);
      document.body.append(...boxes);
      const api = window.GsmJitenHighlight;
      api.clearJitenHighlighting();
      api.setStyleConfig(config);
      api.setLocalParser(async () => ({ tokens: [[
        { start: 0, end: 2, knownState: [0], headword: '日本' },
        { start: 2, end: 3, knownState: [0], headword: '猫' },
      ]] }));
      await new Promise(resolve => {
        const unsubscribe = api.subscribeNavigationTokens(() => { unsubscribe(); resolve(); });
        api.requestParse([source]);
      });
      return {
        readings: boxes.map(box => {
          const reading = box.firstChild, range = document.createRange();
          const glyphs = Array.from(reading.textContent, (_, i) => {
            range.setStart(reading.firstChild, i); range.setEnd(reading.firstChild, i + 1);
            return range.getBoundingClientRect().toJSON();
          });
          return { rect: box.getBoundingClientRect().toJSON(), mode: getComputedStyle(reading).writingMode, glyphs };
        }),
        highlights: [...document.querySelectorAll('.gsm-jiten-hl')].filter(el => el.style.display !== 'none').map(el => {
          const css = getComputedStyle(el);
          return { left: parseFloat(css.borderLeftWidth), bottom: parseFloat(css.borderBottomWidth),
            mode: css.writingMode, transform: css.transform };
        }),
      };
    };
  })()`);
  let readingChecks = 0;
  for (const vertical of [false, true]) {
    for (const perCharacter of [false, true]) {
      for (const explicit of [false, true]) {
        const source = line('日本猫', 0.2, 0.2, vertical ? 0.025 : 0.25, vertical ? 0.3 : 0.05, vertical, perCharacter);
        if (explicit) source.isVertical = vertical;
        const segments = [{ text: source.text, start: 0, end: 3, annotations: [
          { start: 0, end: 2, reading: 'にほん' }, { start: 2, end: 3, reading: 'ねこ' },
        ] }];
        for (const effect of [null, { type: 'underline', colour: '#123456', thickness: 5 }, { type: 'text-colour', colour: '#123456' }]) {
          const options = { offsetX: 1, offsetY: -1 };
          await readingWindow.webContents.executeJavaScript(`(() => {
            const layers = [...document.querySelectorAll('#jiten-parse-container, #jiten-highlight-layer')];
            resetFixture();
            document.body.append(...layers);
          })()`);
          await run(readingWindow, { data: [source] }, options);
          const config = effect ? { states: { new: { effects: [effect] } } } : null;
          const result = await readingWindow.webContents.executeJavaScript(`renderReadingFixture(${JSON.stringify(source)}, ${JSON.stringify(segments)}, ${JSON.stringify(options)}, ${JSON.stringify(config)})`);
          assert.equal(result.readings.length, 2, JSON.stringify({ vertical, perCharacter, explicit, effect, result }));
          assert.equal(result.highlights.length, 2, JSON.stringify({ vertical, perCharacter, explicit, effect, result }));
          for (const reading of result.readings) {
            assert.equal(reading.mode, vertical ? 'vertical-rl' : 'horizontal-tb');
            const first = reading.glyphs[0], last = reading.glyphs.at(-1);
            if (vertical) {
              assert.ok(Math.abs(reading.rect.left - ((0.225 + 0.01) * 1920 + 2)) < 1, 'readings sit to the right of the OCR column');
              assert.ok(last.top > first.top && Math.abs(first.left - last.left) < 1, 'reading glyphs stack downwards');
              assert.ok(first.top >= reading.rect.top - 1 && last.bottom <= reading.rect.bottom + 1, 'reading stays centered within its base glyphs');
            } else {
              assert.ok(reading.rect.bottom <= (0.2 - 0.01) * 1080, 'readings remain above horizontal text');
              assert.ok(last.left > first.left && Math.abs(first.top - last.top) < 1);
            }
          }
          for (const highlight of result.highlights) {
            assert.ok(vertical ? highlight.left > 0 && highlight.bottom === 0 : highlight.bottom > 0 && highlight.left === 0,
              'Jiten borders follow the line orientation for tokens of any length');
            assert.equal(highlight.transform, vertical ? 'matrix(1, 0, 0, 1, -3, 0)' : 'matrix(1, 0, 0, 1, 0, 3)');
          }
          readingChecks++;
        }
      }
    }
  }
  console.log(`Reading overlays: ${readingChecks} Chromium checks cover vertical furigana, left-side Jiten borders, Reader styling, inferred orientation and horizontal layout.`);
  for (const window of windows) window.destroy();
  clearTimeout(timeout);
  app.quit();
}).catch(error => { console.error(error); clearTimeout(timeout); app.exit(1); });
