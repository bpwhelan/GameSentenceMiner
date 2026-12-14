const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

test('native engine ownership waits for persisted dictionaries to finish loading', async () => {
  const engineHost = fs.readFileSync(path.join(__dirname, '../integrations/hachidori/engine-host.js'), 'utf8')
    .replace(/^import .*;\r?\n/gm, '');
  let requests = 0;
  const context = vm.createContext({
    chromeOffscreenSupported: () => true,
    ensureChromeOffscreen: async () => assert.fail('the background relay owns offscreen creation'),
    chrome: { runtime: { sendMessage: async message => {
      assert.equal(message.type, 'hd_status');
      ++requests;
      if (requests === 1) throw new Error('Could not establish connection. Receiving end does not exist.');
      if (requests === 2) return new Promise(() => {});
      return { ok: true, ready: requests > 3, loading: requests === 3 };
    } } },
    setTimeout: (callback, delay) => setTimeout(callback, delay === 5000 ? 15 : 1), clearTimeout,
    Date,
  });
  vm.runInContext(engineHost, context);
  assert.equal(await context.GsmHachidoriEngineHost, true);
  assert.equal(requests, 4);
});
