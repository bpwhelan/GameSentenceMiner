(async () => {
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  // Home polls OBS for its selected game before reading that game's SQLite history.
  const scene = {id: 'dictionary-fixture', name: 'Dictionary fixture'};
  const invoke = window.ipcRenderer.invoke;
  window.ipcRenderer.invoke = (channel, ...args) => {
    if (channel === 'obs.getScenes') return Promise.resolve([scene]);
    if (channel === 'obs.getActiveScene') return Promise.resolve(scene);
    return invoke(channel, ...args);
  };
  let shown = false;
  const blocked = [];
  document.addEventListener('securitypolicyviolation', event => blocked.push(`${event.violatedDirective}: ${event.blockedURI}`));
  window.addEventListener('yomitan-popup-shown', () => { shown = true; });
  window.addEventListener('yomitan-popup-hidden', () => { shown = false; });
  window.addEventListener('hachidori-popup-shown', () => { shown = true; });
  window.addEventListener('hachidori-popup-hidden', () => { shown = false; });
  const visible = reader => {
    if (shown || reader === 'hachidori') return shown;
    const popup = document.querySelector('iframe.yomitan-popup');
    return !!popup && popup.getBoundingClientRect().width > 0 && getComputedStyle(popup).visibility !== 'hidden';
  };
  for (let i = 0; i < 100 && !document.querySelector('.reading-text'); i++) await wait(100);
  const text = document.querySelector('.reading-text');
  if (text?.textContent !== '食べる' || text.dataset.gsmReaderScan !== 'shift') {
    throw Error('Home transcript/Shift marker missing: ' + JSON.stringify({
      visibility: document.visibilityState, nativeVisible: window.__GSM_NATIVE_WINDOW_VISIBLE__,
      tab: document.querySelector('.tab-button.active')?.textContent,
      text: text?.textContent, scan: text?.dataset.gsmReaderScan,
      page: document.body.innerText.slice(0, 650), blocked,
    }));
  }
  text.scrollIntoView({block: 'center'});
  const move = (element, shiftKey) => {
    // ReadingLineText wraps the dialogue in spans. Hover the first glyph,
    // dispatching to the element the browser would actually hit.
    const glyph = document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode();
    if (!glyph?.length) throw Error(`Missing hover text in ${element.outerHTML.slice(0, 120)}`);
    const range = document.createRange();
    range.setStart(glyph, 0); range.setEnd(glyph, 1);
    const rect = range.getBoundingClientRect();
    const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
    const target = document.elementFromPoint(x, y);
    if (!element.contains(target)) throw Error(`Cannot hover ${element.outerHTML.slice(0, 120)}`);
    const data = {bubbles: true, clientX: x, clientY: y, buttons: 0, shiftKey};
    target.dispatchEvent(new PointerEvent('pointermove', {...data, pointerType: 'mouse', isPrimary: true}));
    target.dispatchEvent(new MouseEvent('mousemove', data));
  };
  const assertBlocked = async (parent, reader) => {
    if (!parent) throw Error(`${reader}: missing non-scannable area for Home lookup check`);
    const word = document.createElement('span');
    word.textContent = text.textContent;
    parent.prepend(word);
    try {
      for (const shift of [false, true]) {
        move(word, shift);
        await wait(500);
        if (visible(reader)) throw Error(`${reader}: unexpected lookup outside feed text`);
      }
    } finally { word.remove(); }
  };
  window.__gsmSmokeHome = {
    async lookup(reader) {
      await assertBlocked(text.closest('.reading-line')?.querySelector('.reading-line-controls'), reader);
      for (let i = 0; i < 10; i++) { move(text, false); await wait(100); }
      if (visible(reader)) throw Error(`${reader}: Home opened a popup without Shift`);
      // Shift must work even if the pointer is already over the word.
      for (let i = 0; i < 100; i++) {
        document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Shift', code: 'ShiftLeft', shiftKey: true, bubbles: true}));
        await wait(100);
        if (visible(reader)) {
          document.dispatchEvent(new KeyboardEvent('keyup', {key: 'Shift', code: 'ShiftLeft', bubbles: true}));
          const home = document.querySelector('.tab-button.active');
          document.querySelector('.tab-button:not(.active)').click();
          // The new tab is lazy-loaded and can mount after the transcript disappears.
          const nextPanel = () => document.querySelector('.tab-panel.active:not(.home-panel)');
          for (let j = 0; j < 30 && (visible(reader) || text.isConnected || !nextPanel()); j++) await wait(100);
          if (visible(reader) || text.isConnected) throw Error(`${reader}: Home lookup persisted after leaving the tab`);
          await assertBlocked(nextPanel(), reader);
          home.click();
          return true;
        }
      }
      move(text, true);
      await wait(1500);
      throw Error(`${reader}: No Home dictionary popup on stationary Shift (moving=${visible(reader)}, blocked=${JSON.stringify(blocked)}, active=${document.activeElement?.outerHTML.slice(0, 200)}, tail=${Array.from(document.body.children).slice(-4).map(node => node.outerHTML.slice(0, 160)).join(';')})`);
    },
  };
  return true;
})()
