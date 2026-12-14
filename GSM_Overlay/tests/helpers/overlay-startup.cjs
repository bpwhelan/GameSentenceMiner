const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const overlay = path.resolve(__dirname, '../..');
const renderer = fs.readFileSync(path.join(overlay, 'index.html'), 'utf8');

function between(source, start, end) {
  const first = source.indexOf(start);
  const last = source.indexOf(end, first + start.length);
  assert(first >= 0 && last > first, `Missing startup source: ${start}`);
  return source.slice(first, last);
}

function rendererGamepadConfigSource(settingsPayload, gamepadSettings = {}) {
  return `(() => {
    const newsettings = ${JSON.stringify(settingsPayload)};
    const gamepadSettings = ${JSON.stringify(gamepadSettings)};
    const showFurigana = false;
    const gamepadInputSuppressed = false;
    const overlayCaptureAvailable = true;
    const pendingManualRevealForBackground = false;
    const isManualInteractionSuppressed = () => false;
    let dictionaryReader = 'yomitan';
    ${between(renderer, '  function normalizeDictionaryReader(', '  function shouldHideOverlayWhenManualInactive(')}
    ${between(renderer, '    dictionaryReader = normalizeDictionaryReader(newsettings.dictionaryReader);', '    applyFloatingWindowFontSize(newsettings.fontSize);')}
    ${between(renderer, '  function shouldUseGamepadHandler()', '  async function ensureGamepadModuleLoaded()')}
    return getGamepadHandlerConfig();
  })()`;
}

module.exports = { rendererGamepadConfigSource, between };
