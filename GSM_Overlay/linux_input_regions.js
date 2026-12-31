// Send the native GTK host only areas that should receive pointer input.
// The compositor can then deliver clicks elsewhere directly to the game.
(() => {
  if (window.gsmEnv?.shell !== 'tauri' || window.gsmEnv.platform !== 'linux') return;

  const targets = '.text-box, .interactive:not(.big-interactive-area), #font-size-popover.visible, ' +
    '#action-panel, iframe.yomitan-popup, yomitan-popup-tag-name';
  const gameText = '.text-box, #text';
  let enabled = false;
  let passText = false;
  let frame = 0;
  let previous = '';
  let tracked = new Set();
  let popupRects = [];

  window.addEventListener('gsm-hachidori-input-regions', event => {
    if (!enabled || !Array.isArray(event.detail)) return;
    popupRects = event.detail;
    schedule();
  });

  function publish() {
    frame = 0;
    const { innerWidth: width, innerHeight: height } = window;
    if (!width || !height) return;
    const rects = [];
    function addRect(r) {
      const left = Math.max(0, r.left), top = Math.max(0, r.top);
      const right = Math.min(width, r.right), bottom = Math.min(height, r.bottom);
      if (right > left && bottom > top) rects.push([left / width, top / height, right / width, bottom / height]);
    }
    for (const rect of popupRects) addRect(rect);
    const next = new Set(document.querySelectorAll(targets));
    for (const el of tracked) if (!next.has(el)) sizes.unobserve(el);
    for (const el of next) {
      if (!tracked.has(el)) sizes.observe(el);
      if (passText && el.matches(gameText)) continue;
      const style = getComputedStyle(el);
      if (style.visibility !== 'visible' || style.pointerEvents === 'none') continue;
      addRect(el.getBoundingClientRect());
    }
    tracked = next;
    // A proportional OCR box can retain identical fractions after a monitor
    // resize, while GTK must rebuild its input region in the new logical pixels.
    const signature = JSON.stringify([width, height, rects]);
    if (signature !== previous) {
      previous = signature;
      window.ipcRenderer.send('linux-overlay-input-regions', rects);
    }
  }

  function schedule() {
    if (enabled && !frame) frame = requestAnimationFrame(publish);
  }

  function containsTarget(node) {
    return node.nodeType === 1 && (tracked.has(node) || node.matches(targets) || node.querySelector(targets));
  }

  const sizes = new ResizeObserver(schedule);
  const changes = new MutationObserver(records => {
    if (records.some(record => record.type === 'attributes'
      ? containsTarget(record.target)
      : Array.from(record.addedNodes).some(containsTarget) || Array.from(record.removedNodes).some(containsTarget))) schedule();
  });

  window.GSMLinuxInputRegions = {
    setEnabled(active, reload = false) {
      if (enabled === active) {
        // GSM can retain the WebView when stopping and restarting the overlay.
        // A full settings load must republish even an unchanged layout.
        if (active && reload) {
          previous = '';
          schedule();
        }
        return;
      }
      enabled = active;
      if (active) {
        document.documentElement.dataset.gsmLinuxInputRegions = 'true';
        changes.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'style', 'hidden'] });
        window.addEventListener('resize', schedule);
        window.addEventListener('scroll', schedule, true);
        document.addEventListener('transitionend', schedule);
        schedule();
      } else {
        delete document.documentElement.dataset.gsmLinuxInputRegions;
        popupRects = [];
        changes.disconnect();
        sizes.disconnect();
        window.removeEventListener('resize', schedule);
        window.removeEventListener('scroll', schedule, true);
        document.removeEventListener('transitionend', schedule);
        cancelAnimationFrame(frame);
        frame = 0;
        previous = '';
        tracked.clear();
      }
    },
    setTextPassthrough(pass) {
      if (passText === pass) return;
      passText = pass;
      schedule();
    },
  };
})();
