(() => {
  const initial = __GSM_DICTIONARY_CONFIG__;
  if (globalThis.__GSM_DICTIONARY_SELECT__) return;
  const popup = window !== window.top && location.href.split(/[?#]/, 1)[0] === initial.base + '/popup.html';
  if (!popup && !globalThis.__GSM_INVOKE__) return;
  const contexts = new Map(), ports = new Map();
  const frame = window === window.top ? 0 : crypto.getRandomValues(new Uint32Array(1))[0] || 1;
  const popupFrames = new Map();
  const channelName = 'gsm.dictionary.popup';
  const allowedHostOrigins = new Set(
    [initial.hostOrigin, ...(Array.isArray(initial.hostOrigins) ? initial.hostOrigins : [])].filter(Boolean)
  );
  function request(port, message) {
    return new Promise((resolve, reject) => {
      const reply = new MessageChannel();
      const timer = setTimeout(() => {
        reply.port1.close();
        reject(Error('Dictionary popup did not respond'));
      }, 55000);
      reply.port1.onmessage = ({data}) => {
        clearTimeout(timer);
        reply.port1.close();
        if (data.error !== undefined) reject(Error(data.error));
        else resolve(data.value);
      };
      port.postMessage(message, [reply.port2]);
    });
  }
  function respond(port, handle) {
    port.onmessage = async event => {
      const reply = event.ports[0];
      if (!reply) return;
      try { reply.postMessage({value: await handle(event.data)}); }
      catch (error) { reply.postMessage({error: String(error)}); }
      finally { reply.close(); }
    };
  }
  let invoke;
  if (popup) {
    const link = new MessageChannel();
    respond(link.port1, ({type, args}) => globalThis.__GSM_DICTIONARY_DISPATCH__(initial.id, type, args, frame));
    let detectedOrigin = '';
    try {
      const ancestor = location.ancestorOrigins?.[0];
      if (ancestor && allowedHostOrigins.has(ancestor)) detectedOrigin = ancestor;
    } catch {}
    if (!detectedOrigin && document.referrer) {
      try {
        const refOrigin = new URL(document.referrer).origin;
        if (allowedHostOrigins.has(refOrigin)) detectedOrigin = refOrigin;
      } catch {}
    }
    if (!detectedOrigin && allowedHostOrigins.size === 1) {
      detectedOrigin = initial.hostOrigin;
    }
    if (detectedOrigin) {
      window.parent.postMessage({channel: channelName, id: initial.id, frame}, detectedOrigin, [link.port2]);
      invoke = ({operation, args}) => request(link.port1, {operation, args});
    } else {
      const ready = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          window.removeEventListener('message', onAck);
          reject(Error('Dictionary popup host did not respond'));
        }, 15000);
        const onAck = event => {
          const data = event.data || {};
          if (
            event.source !== window.parent ||
            !allowedHostOrigins.has(event.origin) ||
            data.channel !== `${channelName}.ack` ||
            data.id !== initial.id ||
            data.frame !== frame
          ) return;
          clearTimeout(timer);
          window.removeEventListener('message', onAck);
          window.parent.postMessage({channel: channelName, id: initial.id, frame}, event.origin, [link.port2]);
          resolve(link.port1);
        };
        window.addEventListener('message', onAck);
        for (const origin of allowedHostOrigins) {
          try {
            window.parent.postMessage({channel: `${channelName}.probe`, id: initial.id, frame}, origin);
          } catch {}
        }
      });
      invoke = ({operation, args}) => ready.then(port => request(port, {operation, args}));
    }
    window.addEventListener('pagehide', () => link.port1.close(), {once: true});
  } else {
    invoke = params => window.__GSM_INVOKE__('dictionary_call', {params});
  }
  if (window === window.top && allowedHostOrigins.has(location.origin)) {
    window.addEventListener('message', event => {
      const {channel, id, frame: childFrame} = event.data || {};
      if (!Number.isSafeInteger(childFrame) || childFrame <= 0) return;
      const context = contexts.get(id);
      if (!context || event.origin !== context.config.base || !/yomitan|owotan/i.test(context.config.manifest.name)) return;
      const children = Array.from(window.frames);
      if (!children.includes(event.source)) return;
      if (channel === `${channelName}.probe`) {
        event.source.postMessage({channel: `${channelName}.ack`, id, frame: childFrame}, event.origin);
        return;
      }
      const port = event.ports[0];
      if (channel !== channelName || !port) return;
      for (const [key, entry] of popupFrames) {
        if (entry.source === event.source || !children.includes(entry.source)) {
          entry.port.close();
          popupFrames.delete(key);
        }
      }
      if (popupFrames.has(childFrame)) return;
      popupFrames.set(childFrame, {id, port, source: event.source});
      // The child can use its reader's messaging API. The desktop nonce and
      // native command selection stay in the parent.
      const allowed = new Set(['runtime.sendMessage', 'runtime.connect', 'tabs.connect',
        'port.message', 'port.disconnect', 'tabs.getCurrent', 'tabs.getZoom', 'commands.getAll']);
      respond(port, ({operation, args}) => {
        if (!allowed.has(operation) || !Array.isArray(args)) throw Error('Unsupported dictionary popup operation: ' + operation);
        return invoke({extension: id, operation, args, frame: childFrame});
      });
    });
  }
  function event() {
    const listeners = new Set(); return { addListener: listener => listeners.add(listener), removeListener: listener => listeners.delete(listener), hasListener: listener => listeners.has(listener), hasListeners: () => listeners.size, listeners, emit: (...args) => { for (const listener of [...listeners]) listener(...args); } };
  }
  function create(config) {
    const openingTabPorts = new Set();
    const call = (operation,args) => invoke({extension:config.id,operation,args,frame});
    const method = operation => (...args) => {
      const callback = typeof args.at(-1)==='function' ? args.pop() : null;
      if(operation==='scripting.executeScript'&&typeof args[0]?.func==='function')args[0]={...args[0],func:args[0].func.toString()};
      const pending=call(operation,args);
      if(!callback)return pending;
      void pending.then(value=>callback(value),error=>{api.runtime.lastError={message:String(error)};try{callback();}finally{delete api.runtime.lastError;}});
    };
    const connect = (operation,info,tabId) => {
      const id=crypto.randomUUID();const port=makePort(id,info?.name||'',null,call);
      port.ready = call(operation, [id, info || {}, tabId]);
      if (operation === 'tabs.connect') {
        openingTabPorts.add(port.ready);
        const delivered = () => openingTabPorts.delete(port.ready);
        port.ready.then(delivered, delivered);
      }
      return port;
    };
    const api={
      runtime:{id:config.id,getURL:file=>config.base+'/'+String(file||'').replace(/^\//,''),getManifest:()=>config.manifest,
        getPlatformInfo:callback=>{const plat=window.gsmEnv?.platform||initial.platform;const result={os:plat==='win32'?'win':plat==='darwin'?'mac':'linux',arch:'x86-64'};if(callback)callback(result);else return Promise.resolve(result);},
        sendMessage:method('runtime.sendMessage'),getContexts:method('runtime.getContexts'),openOptionsPage:method('runtime.openOptionsPage'),
        connect:info=>connect('runtime.connect',info),onMessage:event(),onConnect:event(),onInstalled:event(),onStartup:event(),
        ContextType:{OFFSCREEN_DOCUMENT:'OFFSCREEN_DOCUMENT',BACKGROUND:'BACKGROUND',TAB:'TAB'}},
      storage:{onChanged:event()},tabs:{onZoomChange:event(),onRemoved:event(),onUpdated:event(),onActivated:event(),connect:(id,info)=>connect('tabs.connect',info,id)},
      windows:{onRemoved:event(),onFocusChanged:event()},offscreen:{Reason:{DOM_PARSER:'DOM_PARSER',BLOBS:'BLOBS',CLIPBOARD:'CLIPBOARD',AUDIO_PLAYBACK:'AUDIO_PLAYBACK',WORKERS:'WORKERS'}},
      permissions:{onAdded:event(),onRemoved:event()},scripting:{},userScripts:{},
      action:{},contextMenus:{onClicked:event()},commands:{onCommand:event()},omnibox:{onInputEntered:event()},
      alarms:{onAlarm:event()},downloads:{onChanged:event()},management:{},declarativeNetRequest:{},
      extension:{isAllowedFileSchemeAccess:callback=>callback?callback(true):Promise.resolve(true),isAllowedIncognitoAccess:callback=>callback?callback(false):Promise.resolve(false)},
      i18n:{getMessage:key=>key,getUILanguage:()=>navigator.language},
    };
    for(const area of ['local','sync','session']) {api.storage[area]={onChanged:event()};for(const action of ['get','set','remove','clear','getBytesInUse','setAccessLevel'])api.storage[area][action]=method(`storage.${area}.${action}`);}
    const methods={runtime:['sendMessage','getContexts','openOptionsPage'],tabs:['create','query','get','getCurrent','getZoom','update','remove','sendMessage','captureVisibleTab'],windows:['create','get','getCurrent','update','remove'],offscreen:['createDocument','closeDocument'],permissions:['contains','getAll','request','remove'],scripting:['executeScript','insertCSS','getRegisteredContentScripts','registerContentScripts','unregisterContentScripts','updateContentScripts'],userScripts:['getScripts','register','unregister'],action:['setBadgeText','setBadgeBackgroundColor','setTitle','setIcon'],contextMenus:['create','remove','removeAll'],commands:['getAll','openShortcutSettings'],alarms:['create','getAll','clear'],downloads:['download','search'],management:['getSelf'],declarativeNetRequest:['getDynamicRules','getSessionRules','updateDynamicRules','updateSessionRules']};
    for(const [namespace,names]of Object.entries(methods))for(const name of names)api[namespace][name]=method(`${namespace}.${name}`);
    // Yomitan already supports a persistent background page on WebKit/Firefox.
    // Its Chrome offscreen path transfers MessagePorts through a service worker;
    // select the existing direct IndexedDB/translator implementation instead.
    if (/yomitan|owotan/i.test(config.manifest.name)) {
      delete api.offscreen;
      // Use upstream's SharedWorker MessagePort handshake between the
      // persistent background and lookup pages on every desktop webview.
      delete Object.getPrototypeOf(navigator).serviceWorker;
    }
    contexts.set(config.id,{api,config,call,openingTabPorts});return api;
  }
  function makePort(id,name,sender,call) {
    let pending = Promise.resolve();
    let disconnected = false;
    const enqueue = (operation, args) => {
      // Chrome delivers each port's messages in order. Separate native IPC
      // calls can arrive out of order (e.g. Yomitan's result before its ack).
      pending = pending.then(() => port.ready).then(() => call(operation, args)).catch(error => {
        if (disconnected) return;
        disconnected = true;
        ports.delete(id);
        port.error = String(error);
        port.onDisconnect.emit(port);
      });
    };
    const port={name,sender,onMessage:event(),onDisconnect:event(),ready:Promise.resolve(),
      postMessage:message=>{if (!disconnected) enqueue('port.message', [id, message]);},
      disconnect:()=>{
        if (disconnected) return;
        disconnected = true;
        enqueue('port.disconnect', [id]);
        ports.delete(id);
        port.onDisconnect.emit(port);
      }};
    ports.set(id,port);return port;
  }
  globalThis.__GSM_DICTIONARY_CONTEXT__=id=>{let context=contexts.get(id);if(!context){const config=initial.extensions.find(ext=>ext.id===id);if(!config)throw Error('Unknown dictionary');create({...initial,...config});context=contexts.get(id);}return context;};
  globalThis.__GSM_DICTIONARY_SELECT__=id=>{const context=globalThis.__GSM_DICTIONARY_CONTEXT__(id);globalThis.chrome=context.api;globalThis.browser=context.api;return context;};
  const own=initial.extensions.find(ext=>location.href.startsWith(ext.base+'/'));
  globalThis.__GSM_DICTIONARY_SELECT__(own?.id||initial.id);
  globalThis.__GSM_DICTIONARY_FRAME__=frame;
  globalThis.__GSM_DICTIONARY_DISPATCH__=async(id,type,args,targetFrame)=>{
    const popupTarget = popupFrames.get(targetFrame);
    if (popupTarget?.id === id) return request(popupTarget.port, {type, args});
    if (targetFrame === null && type === 'message' && popupFrames.size) {
      const replies = [];
      const children = Array.from(window.frames);
      for (const [key, child] of popupFrames) {
        if (!children.includes(child.source)) {
          child.port.close();
          popupFrames.delete(key);
        } else if (child.id === id) {
          replies.push(request(child.port, {type, args}));
        }
      }
      if (replies.length) {
        replies.push(globalThis.__GSM_DICTIONARY_DISPATCH__(id, type, args, frame));
        return Promise.any(replies.map(async reply => {
          const result = await reply;
          if (result?.handled) return result;
          throw Error('No listener responded');
        })).catch(() => ({handled: false}));
      }
    }
    if(targetFrame!==null&&targetFrame!==frame){for(const child of window.frames){try{const result=await child.__GSM_DICTIONARY_DISPATCH__?.(id,type,args,targetFrame);if(result?.handled)return result;}catch{}}return {handled:false};}
    const context=contexts.get(id);if(!context)return {handled:false};const {api,call}=context;
    if(type==='storage'){api.storage.onChanged.emit(...args);api.storage[args[1]]?.onChanged.emit(args[0]);return;}
    if(type==='alarm'){api.alarms.onAlarm.emit(...args);return;}
    if(type==='download'){api.downloads.onChanged.emit(...args);return;}
    if(type==='connect'){const port=makePort(args[0],args[1],args[2],call);api.runtime.onConnect.emit(port);return;}
    if(type==='port-message'){ports.get(args[0])?.onMessage.emit(args[1]);return;}
    if(type==='port-disconnect'){const port=ports.get(args[0]);port?.onDisconnect.emit(port);ports.delete(args[0]);return;}
    if(type!=='message')return;
    let finish;const response=new Promise(resolve=>{finish=resolve;});let asynchronous=false,answered=false;
    const respond = value => {
      if (answered) return;
      answered = true;
      const reply = {handled: true, value: value ?? null};
      // A listener can open ports to both frames before replying. Native IPC
      // must finish delivering their onConnect events before the caller uses them.
      finish(context.openingTabPorts.size ? Promise.all(context.openingTabPorts).then(() => reply) : reply);
    };
    for(const listener of [...api.runtime.onMessage.listeners]){
      try {const result=listener(args[0],args[1],respond);if(result===true)asynchronous=true;else if(result&&typeof result.then==='function'){asynchronous=true;result.then(value=>{if(value!==undefined)respond(value);else if(!answered)finish({handled:false});},error=>respond({error:String(error)}));}}
      catch(error){console.error('Dictionary message failed',error);}
    }
    if(!asynchronous&&!answered)return {handled:false};
    let timer;
    try {
      return await Promise.race([response,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Dictionary response timed out')),55000);})]);
    } finally { clearTimeout(timer); }
  };
  const shouldProxyHttpUrl = rawUrl => {
    let target;
    try { target = new URL(rawUrl, location.href); } catch { return false; }
    // Tauri's Windows IPC itself uses fetch to ipc.localhost. Routing that
    // request through dictionary_call would recursively invoke this wrapper.
    return (target.protocol === 'http:' || target.protocol === 'https:')
      && target.origin !== location.origin
      && target.hostname !== 'ipc.localhost'
      && !/^gsm(?:-yomitan|-owotan|-hachidori|-jiten)?\.localhost$/.test(target.hostname);
  };
  const encodeBase64 = bytes => {
    if (!bytes || !bytes.length) return null;
    let encoded = '';
    for (let i = 0; i < bytes.length; i += 32768) {
      encoded += String.fromCharCode(...bytes.subarray(i, i + 32768));
    }
    return btoa(encoded);
  };
  const decodeBase64 = body => {
    if (!body) return new Uint8Array(0);
    if (Uint8Array.fromBase64) return Uint8Array.fromBase64(body);
    const decoded = atob(body);
    const bytes = new Uint8Array(decoded.length);
    for (let i = 0; i < bytes.length; i++) bytes[i] = decoded.charCodeAt(i);
    return bytes;
  };
  const proxyFetchRaw = (url, method, headers, bodyBytes) => {
    const context = contexts.get(own?.id || initial.id) || contexts.values().next().value;
    return context.call('fetch', [{url, method, headers, body: encodeBase64(bodyBytes)}]);
  };
  const originalFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = async (input, options) => {
    const request = new Request(input, options);
    if (!shouldProxyHttpUrl(request.url)) return originalFetch(input, options);
    if (request.signal?.aborted) {
      throw request.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
    }
    const body = ['GET', 'HEAD'].includes(request.method) ? null : new Uint8Array(await request.arrayBuffer());
    const response = await proxyFetchRaw(request.url, request.method, [...request.headers], body);
    if (request.signal?.aborted) {
      throw request.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
    }
    const bytes = decodeBase64(response.body);
    const result = new Response([101, 204, 205, 304].includes(response.status) ? null : bytes, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
    // Constructed responses have no URL. Hachidori checks the final URL
    // before trusting an archive served through a redirect.
    Object.defineProperties(result, {
      url: {value: response.url},
      redirected: {value: response.url !== request.url},
    });
    return result;
  };
  if (own && !popup && typeof globalThis.XMLHttpRequest === 'function') {
    const OriginalXHR = globalThis.XMLHttpRequest;
    const BaseTarget = typeof globalThis.EventTarget === 'function' ? globalThis.EventTarget : class {
      constructor() { this._listeners = new Map(); }
      addEventListener(type, listener) {
        if (typeof listener !== 'function') return;
        let set = this._listeners.get(type);
        if (!set) { set = new Set(); this._listeners.set(type, set); }
        set.add(listener);
      }
      removeEventListener(type, listener) { this._listeners.get(type)?.delete(listener); }
      dispatchEvent(event) {
        for (const listener of [...(this._listeners.get(event.type) || [])]) listener.call(this, event);
        return true;
      }
    };
    const xhrEvents = ['readystatechange', 'loadstart', 'progress', 'abort', 'error', 'load', 'timeout', 'loadend'];
    const makeEvent = (type, progress) => {
      if (progress && typeof globalThis.ProgressEvent === 'function') return new ProgressEvent(type, progress);
      if (typeof globalThis.Event === 'function') {
        const ev = new Event(type);
        if (progress) Object.assign(ev, progress);
        return ev;
      }
      return {type, ...(progress || {})};
    };
    const serializeXhrBody = async (method, body, headers) => {
      if (body === null || body === undefined || method === 'GET' || method === 'HEAD') return null;
      const hasContentType = () => headers.some(([k]) => k.toLowerCase() === 'content-type');
      if (typeof body === 'string') {
        if (!hasContentType()) headers.push(['Content-Type', 'text/plain;charset=UTF-8']);
        return new TextEncoder().encode(body);
      }
      if (typeof URLSearchParams === 'function' && body instanceof URLSearchParams) {
        if (!hasContentType()) headers.push(['Content-Type', 'application/x-www-form-urlencoded;charset=UTF-8']);
        return new TextEncoder().encode(body.toString());
      }
      if (body instanceof ArrayBuffer) return new Uint8Array(body);
      if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
      if (typeof Blob === 'function' && body instanceof Blob) {
        if (body.type && !hasContentType()) headers.push(['Content-Type', body.type]);
        return new Uint8Array(await body.arrayBuffer());
      }
      if (typeof Response === 'function') {
        const res = new Response(body);
        const type = res.headers.get('content-type');
        if (type && !hasContentType()) headers.push(['Content-Type', type]);
        return new Uint8Array(await res.arrayBuffer());
      }
      return new TextEncoder().encode(String(body));
    };
    // Yomitan and OwOtan download recommended, URL, and updated dictionaries
    // via XMLHttpRequest. Route cross-origin async requests through Rust fetch
    // so WebKit's custom-scheme CORS checks do not block dictionary installs.
    class GsmXMLHttpRequest extends BaseTarget {
      constructor() {
        super();
        this._handlers = Object.create(null);
        this._native = null;
        this._proxied = false;
        this._method = 'GET';
        this._url = '';
        this._requestHeaders = [];
        this._responseHeaders = [];
        this._readyState = 0;
        this._status = 0;
        this._statusText = '';
        this._responseURL = '';
        this._response = '';
        this._responseText = '';
        this._responseType = '';
        this._timeout = 0;
        this._withCredentials = false;
        this._overrideMimeType = null;
        this._aborted = false;
        this._inFlight = false;
        this._seq = 0;
        this._timer = null;
        this._upload = new BaseTarget();
      }
      _emit(type, progress) {
        this.dispatchEvent(makeEvent(type, progress));
      }
      _clearTimer() {
        if (this._timer !== null) { clearTimeout(this._timer); this._timer = null; }
      }
      get readyState() { return this._native ? this._native.readyState : this._readyState; }
      get status() { return this._native ? this._native.status : this._status; }
      get statusText() { return this._native ? this._native.statusText : this._statusText; }
      get responseURL() { return this._native ? this._native.responseURL : this._responseURL; }
      get response() { return this._native ? this._native.response : this._response; }
      get responseText() { return this._native ? this._native.responseText : this._responseText; }
      get responseXML() {
        if (this._native) return this._native.responseXML;
        if (this._responseType === 'document') return this._response;
        if (this._responseType === '' && typeof DOMParser === 'function' && this._responseText) {
          const mime = (this._overrideMimeType || this.getResponseHeader('content-type') || '').split(';')[0].trim().toLowerCase();
          if (mime === 'text/xml' || mime === 'application/xml' || mime.endsWith('+xml')) {
            return new DOMParser().parseFromString(this._responseText, mime);
          }
        }
        return null;
      }
      get upload() { return this._native ? this._native.upload : this._upload; }
      get responseType() { return this._native ? this._native.responseType : this._responseType; }
      set responseType(value) {
        this._responseType = value;
        if (this._native) this._native.responseType = value;
      }
      get timeout() { return this._native ? this._native.timeout : this._timeout; }
      set timeout(value) {
        this._timeout = Number(value) || 0;
        if (this._native) this._native.timeout = this._timeout;
      }
      get withCredentials() { return this._native ? this._native.withCredentials : this._withCredentials; }
      set withCredentials(value) {
        this._withCredentials = Boolean(value);
        if (this._native) this._native.withCredentials = this._withCredentials;
      }
      open(method, url, async = true, user = null, password = null) {
        this._clearTimer();
        this._seq++;
        this._inFlight = false;
        this._aborted = false;
        if (this._native) {
          try { this._native.abort(); } catch {}
          this._native = null;
        }
        this._requestHeaders = [];
        this._responseHeaders = [];
        this._status = 0;
        this._statusText = '';
        this._responseURL = '';
        this._response = this._responseType === '' || this._responseType === 'text' ? '' : null;
        this._responseText = '';
        const rawUrl = String(url);
        let resolvedUrl = rawUrl;
        try { resolvedUrl = new URL(rawUrl, location.href).href; } catch {}
        this._proxied = async !== false && shouldProxyHttpUrl(resolvedUrl);
        if (!this._proxied) {
          const native = new OriginalXHR();
          this._native = native;
          if (this._overrideMimeType !== null && typeof native.overrideMimeType === 'function') {
            native.overrideMimeType(this._overrideMimeType);
          }
          for (const type of xhrEvents) {
            native.addEventListener?.(type, ev => {
              const progress = type === 'readystatechange' ? null : {
                lengthComputable: Boolean(ev?.lengthComputable),
                loaded: Number(ev?.loaded) || 0,
                total: Number(ev?.total) || 0,
              };
              this._emit(type, progress);
            });
          }
          if (user !== null && user !== undefined) native.open(method, rawUrl, async, user, password);
          else native.open(method, rawUrl, async);
          if (this._responseType) native.responseType = this._responseType;
          if (this._timeout) native.timeout = this._timeout;
          if (this._withCredentials) native.withCredentials = this._withCredentials;
          return;
        }
        this._method = String(method || 'GET').toUpperCase();
        this._url = resolvedUrl;
        if (user !== null && user !== undefined) {
          const creds = new TextEncoder().encode(`${user}:${password ?? ''}`);
          this._requestHeaders.push(['Authorization', `Basic ${encodeBase64(creds) || ''}`]);
        }
        this._readyState = 1;
        this._emit('readystatechange');
      }
      setRequestHeader(name, value) {
        if (this._native) { this._native.setRequestHeader(name, value); return; }
        const key = String(name), val = String(value);
        const existing = this._requestHeaders.find(([k]) => k.toLowerCase() === key.toLowerCase());
        if (existing) existing[1] = `${existing[1]}, ${val}`;
        else this._requestHeaders.push([key, val]);
      }
      overrideMimeType(mime) {
        this._overrideMimeType = String(mime);
        if (this._native && typeof this._native.overrideMimeType === 'function') {
          this._native.overrideMimeType(this._overrideMimeType);
        }
      }
      getResponseHeader(name) {
        if (this._native) return this._native.getResponseHeader(name);
        const target = String(name).toLowerCase();
        const values = this._responseHeaders.filter(([k]) => k.toLowerCase() === target).map(([, v]) => v);
        return values.length ? values.join(', ') : null;
      }
      getAllResponseHeaders() {
        if (this._native) return this._native.getAllResponseHeaders();
        if (!this._responseHeaders.length) return '';
        return this._responseHeaders.map(([k, v]) => `${k.toLowerCase()}: ${v}`).join('\r\n') + '\r\n';
      }
      abort() {
        if (this._native) { this._native.abort(); return; }
        this._clearTimer();
        const wasInFlight = this._inFlight;
        this._aborted = true;
        this._inFlight = false;
        this._seq++;
        if (wasInFlight) {
          this._readyState = 4;
          this._status = 0;
          this._statusText = '';
          this._response = this._responseType === '' || this._responseType === 'text' ? '' : null;
          this._responseText = '';
          this._emit('readystatechange');
          this._emit('abort', {lengthComputable: false, loaded: 0, total: 0});
          this._emit('loadend', {lengthComputable: false, loaded: 0, total: 0});
        }
        this._readyState = 0;
      }
      send(body = null) {
        if (this._native) {
          if (this._responseType) this._native.responseType = this._responseType;
          if (this._timeout) this._native.timeout = this._timeout;
          if (this._withCredentials) this._native.withCredentials = this._withCredentials;
          this._native.send(body);
          return;
        }
        if (!this._proxied || this._readyState !== 1 || this._inFlight) {
          const message = "Failed to execute 'send' on 'XMLHttpRequest': The object's state must be OPENED.";
          throw typeof DOMException === 'function' ? new DOMException(message, 'InvalidStateError') : Error(message);
        }
        const seq = ++this._seq;
        this._inFlight = true;
        this._aborted = false;
        this._emit('loadstart', {lengthComputable: false, loaded: 0, total: 0});
        if (this._timeout > 0) {
          this._timer = setTimeout(() => {
            if (this._seq !== seq || !this._inFlight) return;
            this._timer = null;
            this._inFlight = false;
            this._seq++;
            this._readyState = 4;
            this._status = 0;
            this._statusText = '';
            this._response = this._responseType === '' || this._responseType === 'text' ? '' : null;
            this._responseText = '';
            this._emit('readystatechange');
            this._emit('timeout', {lengthComputable: false, loaded: 0, total: 0});
            this._emit('loadend', {lengthComputable: false, loaded: 0, total: 0});
          }, this._timeout);
        }
        void (async () => {
          try {
            const headers = this._requestHeaders.map(pair => [...pair]);
            const bodyBytes = await serializeXhrBody(this._method, body, headers);
            if (this._seq !== seq || this._aborted) return;
            const response = await proxyFetchRaw(this._url, this._method, headers, bodyBytes);
            this._clearTimer();
            if (this._seq !== seq || this._aborted) return;
            this._inFlight = false;
            const bytes = decodeBase64(response.body);
            this._status = response.status;
            this._statusText = response.statusText || '';
            this._responseURL = response.url || this._url;
            this._responseHeaders = Array.isArray(response.headers) ? response.headers : [];
            this._readyState = 2;
            this._emit('readystatechange');
            if (this._seq !== seq || this._aborted) return;
            this._readyState = 3;
            this._emit('readystatechange');
            if (this._seq !== seq || this._aborted) return;
            const progress = {lengthComputable: true, loaded: bytes.byteLength, total: bytes.byteLength};
            this._emit('progress', progress);
            if (this._seq !== seq || this._aborted) return;
            const mime = this._overrideMimeType || this.getResponseHeader('content-type') || '';
            if (this._responseType === 'blob') {
              this._response = new Blob([bytes], mime ? {type: mime} : undefined);
              this._responseText = '';
            } else if (this._responseType === 'arraybuffer') {
              this._response = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
              this._responseText = '';
            } else if (this._responseType === 'json') {
              try { this._response = JSON.parse(new TextDecoder().decode(bytes)); } catch { this._response = null; }
              this._responseText = '';
            } else if (this._responseType === 'document') {
              const text = new TextDecoder().decode(bytes);
              const docType = (mime.split(';')[0] || 'text/xml').trim() || 'text/xml';
              this._response = typeof DOMParser === 'function' ? new DOMParser().parseFromString(text, docType) : null;
              this._responseText = '';
            } else {
              const text = new TextDecoder().decode(bytes);
              this._response = text;
              this._responseText = text;
            }
            this._readyState = 4;
            this._emit('readystatechange');
            this._emit('load', progress);
            this._emit('loadend', progress);
          } catch {
            this._clearTimer();
            if (this._seq !== seq || this._aborted) return;
            this._inFlight = false;
            this._readyState = 4;
            this._status = 0;
            this._statusText = '';
            this._response = this._responseType === '' || this._responseType === 'text' ? '' : null;
            this._responseText = '';
            this._emit('readystatechange');
            this._emit('error', {lengthComputable: false, loaded: 0, total: 0});
            this._emit('loadend', {lengthComputable: false, loaded: 0, total: 0});
          }
        })();
      }
    }
    for (const [key, value] of [['UNSENT', 0], ['OPENED', 1], ['HEADERS_RECEIVED', 2], ['LOADING', 3], ['DONE', 4]]) {
      Object.defineProperty(GsmXMLHttpRequest, key, {value});
      Object.defineProperty(GsmXMLHttpRequest.prototype, key, {value});
    }
    for (const type of xhrEvents) {
      Object.defineProperty(GsmXMLHttpRequest.prototype, 'on' + type, {
        configurable: true,
        enumerable: true,
        get() { return this._handlers[type] ?? null; },
        set(listener) {
          const prev = this._handlers[type];
          if (prev) this.removeEventListener(type, prev);
          if (typeof listener === 'function') {
            this._handlers[type] = listener;
            this.addEventListener(type, listener);
          } else {
            this._handlers[type] = null;
          }
        },
      });
    }
    globalThis.XMLHttpRequest = GsmXMLHttpRequest;
  }
  globalThis.__GSM_DICTIONARY_BOOTED__=new Promise(resolve=>{if(document.readyState==='complete')resolve();else window.addEventListener('load',resolve,{once:true});});
})();
