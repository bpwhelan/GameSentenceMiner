// Home and the overlay may request the same background window concurrently.
const key = Symbol.for('gsm.hachidori.engine.hosts');
const hosts = globalThis[key] ??= new Map();
const identity = (session, extensionId) => `${session.getStoragePath()}/${extensionId}`;

function ensureDictionaryHost(BrowserWindow, session, extensionId, probePage, probe, hostPage) {
  const id = identity(session, extensionId);
  if (hosts.has(id)) return hosts.get(id);
  const ready = (async () => {
    const window = new BrowserWindow({ show: false, width: 1, height: 1, skipTaskbar: true,
      webPreferences: { session, nodeIntegration: false, contextIsolation: true, backgroundThrottling: false } });
    try {
      await window.loadURL(`chrome-extension://${extensionId}/${probePage}`);
      if (await window.webContents.executeJavaScript(probe)) {
        window.destroy();
        return null; // The extension's own offscreen document owns the engine.
      }
      await window.loadURL(`chrome-extension://${extensionId}/${hostPage}`);
      window.once('closed', () => { if (hosts.get(id) === ready) hosts.delete(id); });
      return window;
    } catch (error) {
      if (!window.isDestroyed()) window.destroy();
      throw error;
    }
  })();
  hosts.set(id, ready);
  ready.catch(() => { if (hosts.get(id) === ready) hosts.delete(id); });
  return ready;
}

function ensureHachidoriEngine(BrowserWindow, session, extensionId) {
  return ensureDictionaryHost(BrowserWindow, session, extensionId, 'gsm/engine-host.html',
    `(async () => { await import('./engine-host.js'); return globalThis.GsmHachidoriEngineHost; })()`, 'offscreen.html');
}

function ensureOwotanBackground(BrowserWindow, session, extensionId) {
  return ensureDictionaryHost(BrowserWindow, session, extensionId, 'templates-display.html',
    "typeof chrome.offscreen?.createDocument === 'function'", 'background.html');
}

function forgetHachidoriEngine(session, extensionId) {
  const id = identity(session, extensionId);
  const ready = hosts.get(id);
  hosts.delete(id);
  ready?.then(window => { if (window && !window.isDestroyed()) window.destroy(); }, () => {});
}

module.exports = { ensureHachidoriEngine, forgetHachidoriEngine, ensureOwotanBackground };
