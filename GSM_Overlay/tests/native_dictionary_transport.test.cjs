const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('the desktop preload scopes the feed and suppresses the external Shift-click bridge in embedded pages', () => {
  const preload = fs.readFileSync(path.resolve(__dirname, '../../src-tauri/preloads/desktop_preload.js'), 'utf8');
  function load(url, { desktop = true, frame = false } = {}) {
    const listeners = new Map();
    const root = { dataset: {} };
    const document = { documentElement: null, addEventListener: (type, listener) => listeners.set(type, listener) };
    const window = { ipcRenderer: {}, __TAURI_INTERNALS__: { invoke() {} }, addEventListener: document.addEventListener };
    window.top = frame ? {} : window;
    vm.runInNewContext(preload, {
      window, document, location: new URL(url), __GSM_WINDOW_TOKEN__: 'fixture', __GSM_DEV_ORIGIN__: null,
      __GSM_RESTRICT_TO_FEED__: desktop,
    });
    document.documentElement = root;
    listeners.get('DOMContentLoaded')?.();
    return { scope: root.dataset.gsmReaderScope, shiftClick: listeners.has('click') };
  }
  assert.deepEqual(load('http://gsm.localhost/renderer/index.html'), { scope: 'feed', shiftClick: false });
  assert.deepEqual(load('http://localhost:7275/overview', { frame: true }), { scope: 'disabled', shiftClick: false });
  assert.deepEqual(load('http://gsm-yomitan.localhost/popup.html', { frame: true }), { scope: undefined, shiftClick: false });
  assert.deepEqual(load('https://example.org/', { desktop: false }), { scope: undefined, shiftClick: true });
});

function setup(invoke = async () => null) {
  const timers = new Map(); let next = 0;
  const config = {id: 'fixture', base: 'http://gsm-hachidori.localhost', manifest: {name: 'Hachidori'}};
  const context = vm.createContext({__GSM_INVOKE__: invoke, crypto: require('node:crypto'),
    __GSM_DICTIONARY_CONFIG__: {...config, extensions: [config]},
    location: new URL(`${config.base}/offscreen.html`), navigator: {language: 'en'},
    document: {readyState: 'complete'}, frames: [], fetch: async () => {}, console,
    setTimeout: callback => { const id = ++next; timers.set(id, callback); return id; },
    clearTimeout: id => timers.delete(id),
  });
  vm.runInContext('globalThis.window = globalThis; window.top = window;', context);
  vm.runInContext(fs.readFileSync(path.resolve(__dirname, '../../src-tauri/preloads/dictionary_preload.js'), 'utf8'), context);
  return {timers, tabs: context.chrome.tabs, onMessage: context.chrome.runtime.onMessage,
    dispatch: (message = {type: 'lookup'}) => context.__GSM_DICTIONARY_DISPATCH__('fixture', 'message', [message, {}], null)};
}

test('a cross-frame port reply reaches the caller after both onConnect events', async () => {
  const deliveries = [];
  const f = setup((_command, {params}) => {
    assert.equal(params.operation, 'tabs.connect');
    return new Promise(resolve => deliveries.push(resolve));
  });
  f.onMessage.addListener((_message, _sender, respond) => {
    f.tabs.connect(1, {frameId: 0});
    f.tabs.connect(1, {frameId: 2});
    respond('connected');
  });
  let replied = false;
  const pending = f.dispatch({action: 'openCrossFramePort'}).then(result => {
    replied = true;
    return result.value;
  });
  assert.equal(deliveries.length, 2);
  deliveries[0]();
  await new Promise(setImmediate);
  assert.equal(replied, false);
  deliveries[1]();
  assert.equal(await pending, 'connected');
  assert.equal(f.timers.size, 0);
});

test('successful dictionary replies release their timeout immediately, including busy sessions', async () => {
  const f = setup();
  f.onMessage.addListener((_message, _sender, respond) => {respond({results: ['食べる']}); return true;});
  for (let i = 0; i < 1000; ++i) {
    const reply = await f.dispatch();
    assert.equal(reply.handled, true); assert.equal(reply.value.results[0], '食べる');
  }
  assert.equal(f.timers.size, 0, 'completed lookups must not retain 55-second timers/closures');
});

test('promise listeners clean up after success, rejection and unanswered messages', async () => {
  for (const listener of [async () => 'ok', async () => {throw Error('unavailable');}, async () => undefined]) {
    const f = setup(); f.onMessage.addListener(listener); await f.dispatch();
    assert.equal(f.timers.size, 0);
  }
  const f = setup(); assert.equal((await f.dispatch()).handled, false); assert.equal(f.timers.size, 0);
});

test('an unresponsive dictionary still times out and releases its timer', async () => {
  const f = setup(); f.onMessage.addListener(() => true);
  const pending = f.dispatch();
  assert.equal(f.timers.size, 1);
  f.timers.values().next().value();
  await assert.rejects(pending, /timed out/); assert.equal(f.timers.size, 0);
});

function setupXhrContext({
  pageUrl = 'gsm-yomitan://localhost/settings.html',
  base = 'gsm-yomitan://localhost',
  manifest = {name: 'Yomitan for GSM Overlay'},
  invoke = async () => { throw Error('unexpected invoke'); },
} = {}) {
  const nativeCalls = [];
  class MockNativeXHR extends EventTarget {
    constructor() {
      super();
      this.readyState = 0;
      this.status = 0;
      this.statusText = '';
      this.responseURL = '';
      this.response = '';
      this.responseText = '';
      this.responseType = '';
      this.timeout = 0;
      this.withCredentials = false;
      this.upload = new EventTarget();
    }
    open(method, url, async = true) {
      this._req = {method, url, async};
      this.readyState = 1;
      this.dispatchEvent(new Event('readystatechange'));
    }
    setRequestHeader(k, v) { (this._headers ??= []).push([k, v]); }
    overrideMimeType(m) { this._mime = m; }
    getResponseHeader() { return null; }
    getAllResponseHeaders() { return ''; }
    abort() { this._aborted = true; }
    send(body) {
      nativeCalls.push({...this._req, body, responseType: this.responseType});
      this.status = 200;
      this.statusText = 'OK';
      this.responseURL = this._req.url;
      this.response = '{"local":true}';
      this.responseText = '{"local":true}';
      this.readyState = 4;
      this.dispatchEvent(new Event('readystatechange'));
      this.dispatchEvent(new Event('load'));
      this.dispatchEvent(new Event('loadend'));
    }
  }
  const config = {id: 'yomitan-fixture', base, manifest};
  const context = vm.createContext({
    __GSM_INVOKE__: invoke,
    crypto: require('node:crypto'),
    __GSM_DICTIONARY_CONFIG__: {...config, hostOrigin: 'gsm://localhost', extensions: [config]},
    location: new URL(pageUrl),
    navigator: {language: 'en'},
    document: {readyState: 'complete'},
    frames: [],
    fetch: async () => new Response('local'),
    Request, Response, Headers, Blob, EventTarget, Event, TextEncoder, TextDecoder, URL, URLSearchParams, DOMException,
    btoa, atob, console, setTimeout, clearTimeout,
    XMLHttpRequest: MockNativeXHR,
  });
  vm.runInContext('globalThis.window = globalThis; window.top = window;', context);
  vm.runInContext(fs.readFileSync(path.resolve(__dirname, '../../src-tauri/preloads/dictionary_preload.js'), 'utf8'), context);
  return {context, MockNativeXHR, nativeCalls};
}

test('cross-origin XMLHttpRequest on Yomitan/OwOtan extension pages proxies through Rust fetch as a Blob', async () => {
  const calls = [];
  const payload = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
  const {context, nativeCalls} = setupXhrContext({
    invoke: async (command, {params}) => {
      calls.push({command, params});
      return {
        url: 'https://objects.githubusercontent.com/release/jitendex-yomitan.zip',
        status: 200,
        statusText: 'OK',
        headers: [['Content-Type', 'application/zip'], ['X-Test', '1'], ['X-Test', '2']],
        body: payload.toString('base64'),
      };
    },
  });

  const result = await vm.runInContext(`new Promise((resolve, reject) => {
    const events = [];
    const states = [];
    const xhr = new XMLHttpRequest();
    xhr.onreadystatechange = () => states.push(xhr.readyState);
    xhr.onloadstart = () => events.push('loadstart');
    xhr.onprogress = ev => events.push(['progress', ev.lengthComputable, ev.loaded, ev.total]);
    xhr.onerror = () => reject(Error('unexpected error'));
    xhr.onload = async () => {
      events.push('load');
      const bytes = Array.from(new Uint8Array(await xhr.response.arrayBuffer()));
      resolve({
        isBlob: xhr.response instanceof Blob,
        type: xhr.response.type,
        status: xhr.status,
        statusText: xhr.statusText,
        responseURL: xhr.responseURL,
        xTest: xhr.getResponseHeader('x-test'),
        allHeaders: xhr.getAllResponseHeaders(),
        bytes,
        states,
        events,
      });
    };
    xhr.onloadend = () => events.push('loadend');
    xhr.open('GET', 'https://github.com/stephenmk/stephenmk.github.io/releases/latest/download/jitendex-yomitan.zip', true);
    xhr.responseType = 'blob';
    xhr.send();
  })`, context);

  assert.equal(nativeCalls.length, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, 'dictionary_call');
  assert.equal(calls[0].params.operation, 'fetch');
  assert.equal(calls[0].params.args[0].method, 'GET');
  assert.equal(result.isBlob, true);
  assert.equal(result.type, 'application/zip');
  assert.equal(result.status, 200);
  assert.equal(result.responseURL, 'https://objects.githubusercontent.com/release/jitendex-yomitan.zip');
  assert.equal(result.xTest, '1, 2');
  assert.deepEqual(structuredClone(result.bytes), Array.from(payload));
  assert.deepEqual(structuredClone(result.states), [1, 2, 3, 4]);
  assert.deepEqual(structuredClone(result.events).slice(0, 3), ['loadstart', ['progress', true, payload.length, payload.length], 'load']);
});

test('XMLHttpRequest handles arraybuffer, json, errors, aborts, and timeouts on proxied requests', async () => {
  const {context: jsonCtx} = setupXhrContext({
    pageUrl: 'gsm-owotan://localhost/settings.html',
    base: 'gsm-owotan://localhost',
    manifest: {name: 'OwOtan for GSM Overlay'},
    invoke: async (_cmd, {params}) => {
      const spec = params.args[0];
      assert.equal(spec.method, 'POST');
      assert.equal(Buffer.from(spec.body, 'base64').toString('utf8'), '{"hello":"world"}');
      return {
        url: spec.url,
        status: 200,
        statusText: 'OK',
        headers: [['content-type', 'application/json']],
        body: Buffer.from('{"ok":true}').toString('base64'),
      };
    },
  });
  const parsed = await vm.runInContext(`new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', 'http://127.0.0.1:8765/', true);
    xhr.setRequestHeader('X-Custom', 'a');
    xhr.setRequestHeader('x-custom', 'b');
    xhr.responseType = 'json';
    xhr.onerror = () => reject(Error('failed'));
    xhr.onload = () => resolve(xhr.response);
    xhr.send('{"hello":"world"}');
  })`, jsonCtx);
  assert.deepEqual(structuredClone(parsed), {ok: true});

  const {context: errCtx} = setupXhrContext({
    invoke: async () => { throw Error('network down'); },
  });
  const errEvents = await vm.runInContext(`new Promise(resolve => {
    const seen = [];
    const xhr = new XMLHttpRequest();
    xhr.open('GET', 'https://example.test/dict.zip', true);
    xhr.onerror = () => seen.push(['error', xhr.readyState, xhr.status]);
    xhr.onloadend = () => { seen.push(['loadend', xhr.readyState, xhr.status]); resolve(seen); };
    xhr.send();
  })`, errCtx);
  assert.deepEqual(structuredClone(errEvents), [['error', 4, 0], ['loadend', 4, 0]]);

  let releasePending;
  const {context: abortCtx} = setupXhrContext({
    invoke: () => new Promise(resolve => { releasePending = resolve; }),
  });
  const abortEvents = await vm.runInContext(`new Promise(resolve => {
    const seen = [];
    const xhr = new XMLHttpRequest();
    xhr.open('GET', 'https://example.test/slow.zip', true);
    xhr.onabort = () => seen.push(['abort', xhr.readyState, xhr.status]);
    xhr.onload = () => seen.push(['load']);
    xhr.onloadend = () => seen.push(['loadend', xhr.readyState]);
    xhr.send();
    Promise.resolve().then(() => Promise.resolve()).then(() => {
      xhr.abort();
      resolve({seen, finalState: xhr.readyState});
    });
  })`, abortCtx);
  assert.equal(typeof releasePending, 'function');
  releasePending({url: 'https://example.test/slow.zip', status: 200, statusText: 'OK', headers: [], body: ''});
  await new Promise(setImmediate);
  assert.deepEqual(structuredClone(abortEvents), {seen: [['abort', 4, 0], ['loadend', 4]], finalState: 0});

  const {context: abCtx} = setupXhrContext({
    invoke: async () => ({
      url: 'https://example.test/bin.zip',
      status: 200,
      statusText: 'OK',
      headers: [['content-type', 'application/octet-stream']],
      body: Buffer.from([1, 2, 3, 4]).toString('base64'),
    }),
  });
  const abBytes = await vm.runInContext(`new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', 'https://example.test/bin.zip', true);
    xhr.responseType = 'arraybuffer';
    xhr.onerror = () => reject(Error('failed'));
    xhr.onload = () => resolve(Array.from(new Uint8Array(xhr.response)));
    xhr.send();
  })`, abCtx);
  assert.deepEqual(structuredClone(abBytes), [1, 2, 3, 4]);

  let releaseTimeout;
  const {context: timeoutCtx} = setupXhrContext({
    invoke: () => new Promise(resolve => { releaseTimeout = resolve; }),
  });
  const timeoutEvents = await vm.runInContext(`new Promise(resolve => {
    const seen = [];
    const xhr = new XMLHttpRequest();
    xhr.open('GET', 'https://example.test/hang.zip', true);
    xhr.timeout = 20;
    xhr.ontimeout = () => seen.push(['timeout', xhr.readyState, xhr.status]);
    xhr.onloadend = () => { seen.push(['loadend', xhr.readyState]); resolve(seen); };
    xhr.send();
  })`, timeoutCtx);
  releaseTimeout({url: 'https://example.test/hang.zip', status: 200, statusText: 'OK', headers: [], body: ''});
  assert.deepEqual(structuredClone(timeoutEvents), [['timeout', 4, 0], ['loadend', 4]]);
});

test('same-origin extension XHR and host-page XHR stay on the native XMLHttpRequest', async () => {
  const {context, nativeCalls} = setupXhrContext();
  const localText = await vm.runInContext(`new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.onload = () => resolve(xhr.responseText);
    xhr.onerror = () => reject(Error('unexpected error'));
    xhr.open('GET', '../../data/recommended-dictionaries.json', true);
    xhr.send();
  })`, context);
  assert.equal(localText, '{"local":true}');
  assert.equal(nativeCalls.length, 1);

  const {context: hostCtx, MockNativeXHR} = setupXhrContext({
    pageUrl: 'gsm://localhost/renderer/index.html',
  });
  assert.equal(hostCtx.XMLHttpRequest, MockNativeXHR);
});

test('AVIF dimension fallback parses primary item dimensions and rotation for WebKitGTK imports', async () => {
  const {readAvifDimensions} = await import('../yomitan/js/dictionary/dictionary-importer-media-loader.js');
  const {readAvifDimensions: readOwotanAvifDimensions} = await import('../owotan/js/dictionary/dictionary-importer-media-loader.js');
  const box = (type, payload) => {
    const buf = Buffer.alloc(8 + payload.length);
    buf.writeUInt32BE(buf.length, 0);
    buf.write(type, 4, 4, 'ascii');
    payload.copy(buf, 8);
    return buf;
  };
  const fullBox = (type, version, flags, payload) => {
    const body = Buffer.alloc(4 + payload.length);
    body.writeUInt8(version, 0);
    body.writeUInt8((flags >> 16) & 0xff, 1);
    body.writeUInt8((flags >> 8) & 0xff, 2);
    body.writeUInt8(flags & 0xff, 3);
    payload.copy(body, 4);
    return box(type, body);
  };
  const makeIspe = (w, h) => {
    const p = Buffer.alloc(8);
    p.writeUInt32BE(w, 0);
    p.writeUInt32BE(h, 4);
    return fullBox('ispe', 0, 0, p);
  };
  const ftyp = box('ftyp', Buffer.concat([Buffer.from('avif', 'ascii'), Buffer.alloc(4), Buffer.from('mif1', 'ascii')]));
  // Primary item 2 uses ispe #2 (320x180) + irot #3 (90 deg -> 180x320); thumbnail item 1 uses ispe #1 (64x64).
  const pitmPayload = Buffer.alloc(2);
  pitmPayload.writeUInt16BE(2, 0);
  const pitm = fullBox('pitm', 0, 0, pitmPayload);
  const ipco = box('ipco', Buffer.concat([
    makeIspe(64, 64),
    makeIspe(320, 180),
    box('irot', Buffer.from([1])),
  ]));
  const ipma = fullBox('ipma', 0, 0, Buffer.from([
    0, 0, 0, 2, // 2 entries
    0, 1, 1, 1, // item 1 -> prop 1
    0, 2, 2, 2, 3, // item 2 -> props 2, 3
  ]));
  const meta = fullBox('meta', 0, 0, Buffer.concat([pitm, box('iprp', Buffer.concat([ipco, ipma]))]));
  const avif = Buffer.concat([ftyp, meta]);
  assert.deepEqual(readAvifDimensions(avif), {width: 180, height: 320});
  assert.deepEqual(readOwotanAvifDimensions(avif), {width: 180, height: 320});

  // Unrotated simple AVIF
  const simpleMeta = fullBox('meta', 0, 0, box('iprp', box('ipco', makeIspe(512, 256))));
  assert.deepEqual(readAvifDimensions(Buffer.concat([ftyp, simpleMeta])), {width: 512, height: 256});

  // Non-AVIF and truncated inputs must be rejected
  assert.equal(readAvifDimensions(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])), null);
  assert.equal(readAvifDimensions(Buffer.alloc(4)), null);
});
