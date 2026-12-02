// Runs inside the destination dictionary origin before its background starts.
// Every batch and its checkpoint commit in the same IndexedDB transaction.
function committed(transaction) {
  return new Promise((resolve, reject) => {
    let requestError;
    transaction.oncomplete = resolve;
    transaction.onerror = event => { requestError = event.target?.error || requestError; };
    transaction.onabort = () => reject(transaction.error || requestError || Error('Dictionary IndexedDB transaction aborted'));
  });
}

export async function importLegacyDictionary(base, browserFilesystem = false) {
  const manifest = await (await fetch(`${base}/manifest.json`)).json();
  if (manifest.format !== 1) throw Error('Unsupported dictionary transfer format');
  const request = value => new Promise((resolve, reject) => {
    value.onsuccess = () => resolve(value.result);
    value.onerror = () => reject(value.error);
  });
  function hasBinary(value) {
    if (value === null || typeof value !== 'object') return false;
    switch (value.$gsm) {
      case 'binary': return true;
      case 'array': return value.value.some(hasBinary);
      case 'object': return value.value.some(([, item]) => hasBinary(item));
      default: return false;
    }
  }
  function decodeSync(value) {
    if (value === null || typeof value !== 'object') return value;
    switch (value.$gsm) {
      case 'undefined': return undefined;
      case 'date': return new Date(value.value);
      case 'number': return Number(value.value);
      case 'bigint': return BigInt(value.value);
      case 'array': return value.value.map(decodeSync);
      case 'object': return Object.fromEntries(value.value.map(([key, item]) => [key, decodeSync(item)]));
      default: throw Error('Invalid dictionary transfer record');
    }
  }
  async function decodeAsync(value) {
    if (value === null || typeof value !== 'object') return value;
    switch (value.$gsm) {
      case 'undefined': return undefined;
      case 'date': return new Date(value.value);
      case 'number': return Number(value.value);
      case 'bigint': return BigInt(value.value);
      case 'array': return Promise.all(value.value.map(decode));
      case 'object': return Object.fromEntries(await Promise.all(value.value.map(async ([key, item]) => [key, await decode(item)])));
      case 'binary': {
        if (!/^blobs\/[a-f0-9]{64}\.bin$/.test(value.file)) throw Error('Invalid dictionary media file');
        const response = await fetch(`${base}/${value.file}`);
        if (!response.ok) throw Error('Dictionary media could not be read');
        const buffer = await response.arrayBuffer();
        if (value.kind === 'ArrayBuffer') return buffer;
        if (value.kind === 'Blob') return new Blob([buffer], {type: value.mime || ''});
        const types = {Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array, Float32Array, Float64Array, BigInt64Array, BigUint64Array, DataView};
        if (!Object.hasOwn(types, value.kind)) throw Error('Unsupported dictionary binary value');
        return new types[value.kind](buffer);
      }
      default: throw Error('Invalid dictionary transfer record');
    }
  }
  function decode(value) {
    return hasBinary(value) ? decodeAsync(value) : decodeSync(value);
  }
  const storageManager = globalThis.navigator?.storage;
  const storage = storageManager
    ? { supported: true }
    : { supported: false, isSecureContext: Boolean(globalThis.isSecureContext) };
  if (storageManager) {
    if (typeof storageManager.persisted === 'function') {
      try {
        storage.persisted = await storageManager.persisted();
        if (!storage.persisted && typeof storageManager.persist === 'function') {
          storage.persisted = await storageManager.persist();
        }
      } catch (error) {
        storage.persistError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      }
    }
    if (typeof storageManager.estimate === 'function') {
      try {
        const estimate = await storageManager.estimate();
        storage.usage = estimate.usage;
        storage.quota = estimate.quota;
      } catch (error) {
        storage.estimateError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      }
    }
  }
  if (globalThis.__GSM_TRANSFER__?.status === 'running') globalThis.__GSM_TRANSFER__.storage = storage;
  const existing = await indexedDB.databases();
  const checkpointStore = '__gsm_transfer_checkpoint__';
  const skipped = new Set();
  let transferred = 0;
  const advance = count => {transferred+=count;if(globalThis.__GSM_TRANSFER__?.status==='running')globalThis.__GSM_TRANSFER__.records=transferred;};
  let filesystemRoot;
  if (browserFilesystem && manifest.databases.some(schema => schema.name === '/dicts') && await supportsDirectOpfs()) {
    filesystemRoot = await navigator.storage.getDirectory();
  }
  async function supportsDirectOpfs() {
    if (!globalThis.crossOriginIsolated || typeof Worker !== 'function' || !navigator.storage?.getDirectory) return false;
    let worker;
    try {
      const memory = new WebAssembly.Memory({initial:1, maximum:1, shared:true});
      if (!(memory.buffer instanceof SharedArrayBuffer)) return false;
      worker = new Worker('./opfs-capability-worker.js', {type:'module'});
      return await new Promise(resolve => {
        const timer = setTimeout(() => resolve(false), 4000);
        const finish = ok => { clearTimeout(timer); resolve(ok); };
        worker.onmessage = ({data}) => finish(data?.channel === 'opfs-capability-result' && data.ok === true);
        worker.onerror = () => finish(false);
        worker.postMessage({channel:'opfs-capability-probe'});
      });
    } catch {
      return false;
    } finally {
      worker?.terminate();
    }
  }
  async function restoreFile(entry) {
    if (typeof entry.key !== 'string' || !entry.key.startsWith('/dicts/')) throw Error('Invalid dictionary file path');
    const parts = entry.key.slice('/dicts/'.length).split('/');
    if (parts.some(part => !part || part === '.' || part === '..' || part.includes('\\') || part.includes('\0'))) {
      throw Error('Invalid dictionary file path');
    }
    const fields = Object.fromEntries(entry.value.value);
    const filename = parts.pop();
    let folder = filesystemRoot;
    for (const part of parts) folder = await folder.getDirectoryHandle(part, {create:true});
    if ((fields.mode & 0o170000) === 0o040000) {
      await folder.getDirectoryHandle(filename, {create:true});
      return;
    }
    const file = await folder.getFileHandle(filename, {create:true});
    if (fields.contents?.$gsm === 'binary' && /^blobs\/[a-f0-9]{64}\.bin$/.test(fields.contents.file)) {
      const response = await fetch(`${base}/${fields.contents.file}`);
      if (!response.ok || !response.body) throw Error('Dictionary file could not be read');
      await response.body.pipeTo(await file.createWritable());
    } else {
      const contents = await decode(fields.contents);
      const writer = await file.createWritable();
      try {
        await writer.write(contents);
        await writer.close();
      } catch (error) {
        await writer.abort();
        throw error;
      }
    }
  }
  for (const schema of manifest.databases) {
    if (filesystemRoot && schema.name === '/dicts') {
      for (const batch of manifest.batches.filter(batch => batch.database === schema.name)) {
        const entries = await (await fetch(`${base}/${batch.file}`)).json();
        for (const entry of entries) await restoreFile(entry);
        advance(batch.count);
      }
      continue;
    }
    // Never replace a database created by the new application. A transfer can
    // resume only when this importer owns the destination checkpoint store.
    if (existing.some(item => item.name === schema.name)) {
      const current = await request(indexedDB.open(schema.name));
      const owned = current.objectStoreNames.contains(checkpointStore);
      const stores = [...current.objectStoreNames];
      const transaction = stores.length ? current.transaction(stores) : null;
      const empty = !stores.length || (await Promise.all(stores.map(name => request(transaction.objectStore(name).count())))).every(count => count === 0);
      current.close();
      // Diagnostic logs are unrelated to dictionary contents. Retain logs from
      // the native app instead of blocking the entire first-use transfer.
      if (!owned && !empty && schema.name === 'hachidori-debug-log') { skipped.add(schema.name); continue; }
      if (!owned && !empty) throw Error(`The new ${schema.name} database already contains data. Export/import the legacy dictionaries in settings to combine them; the original profile has been preserved.`);
      // Recreate only a verified empty database at its original version. Adding
      // an upgrade version would break upstream's explicit version-1 opens.
      if (!owned && empty) await request(indexedDB.deleteDatabase(schema.name));
    }
    const opening = indexedDB.open(schema.name, schema.version);
    opening.onupgradeneeded = () => {
      const database = opening.result;
      for (const store of schema.stores) {
        const created = database.createObjectStore(store.name, {keyPath: store.keyPath, autoIncrement: store.autoIncrement});
        for (const index of store.indexes) created.createIndex(index.name, index.keyPath, {unique:index.unique, multiEntry:index.multiEntry});
      }
      database.createObjectStore(checkpointStore);
    };
    const database = await request(opening);
    try {
      for (const batch of manifest.batches.filter(batch => batch.database === schema.name)) {
        const checkpoint = `${manifest.snapshotId || 'legacy'}/${batch.file}`;
        const prior = await request(database.transaction(checkpointStore).objectStore(checkpointStore).get(checkpoint));
        if (prior) {advance(batch.count);continue;}
        const entries = await (await fetch(`${base}/${batch.file}`)).json();
        const containsBinary = entries.some(entry => hasBinary(entry.key) || hasBinary(entry.value));
        const chunkSize = containsBinary ? 32 : Math.max(entries.length, 1);
        const chunkCount = Math.ceil(entries.length / chunkSize);
        for (let offset = 0; offset < entries.length; offset += chunkSize) {
          const chunkIndex = offset / chunkSize;
          const partialCheckpoint = `${checkpoint}/chunk/${chunkIndex}`;
          const alreadyImported = await request(
            database.transaction(checkpointStore).objectStore(checkpointStore).get(partialCheckpoint),
          );
          const chunk = entries.slice(offset, offset + chunkSize);
          if (!alreadyImported) {
            let decoded;
            if (containsBinary) {
              const results = await Promise.allSettled(
                chunk.map(async entry => ({key:await decode(entry.key), value:await decode(entry.value)})),
              );
              const failed = results.find(result => result.status === 'rejected');
              if (failed) throw failed.reason;
              decoded = results.map(result => result.value);
            } else {
              decoded = chunk.map(entry => ({key:decodeSync(entry.key), value:decodeSync(entry.value)}));
            }
            await commitDecodedChunk(database, batch.store, checkpointStore, partialCheckpoint, decoded);
          }
          advance(chunk.length);
          const descendants = splitCheckpointKeys(partialCheckpoint, chunk.length);
          for (let index = 0; index < descendants.length; index += 8) {
            const cleanup = database.transaction(checkpointStore, 'readwrite');
            const cleanupDone = committed(cleanup);
            const checkpoints = cleanup.objectStore(checkpointStore);
            for (const key of descendants.slice(index, index + 8)) checkpoints.delete(key);
            await cleanupDone;
          }
        }
        for (let index = 0; index < chunkCount; index += 8) {
          const cleanup = database.transaction(checkpointStore, 'readwrite');
          const cleanupDone = committed(cleanup);
          const checkpoints = cleanup.objectStore(checkpointStore);
          for (let chunkIndex = index; chunkIndex < Math.min(index + 8, chunkCount); chunkIndex++) {
            checkpoints.delete(`${checkpoint}/chunk/${chunkIndex}`);
          }
          await cleanupDone;
        }
        const finish = database.transaction(checkpointStore, 'readwrite');
        const finishDone = committed(finish);
        finish.objectStore(checkpointStore).put(true, checkpoint);
        await finishDone;
      }
      for (const schemaStore of schema.stores.filter(store => store.autoIncrement && store.nextKey > 1)) {
        const transaction = database.transaction(schemaStore.name, 'readwrite');
        const done = committed(transaction), store = transaction.objectStore(schemaStore.name);
        const key = schemaStore.nextKey - 1;
        const value = {};
        if (typeof store.keyPath === 'string') {
          const parts = store.keyPath.split('.');let target = value;
          for (const name of parts.slice(0,-1)) target = target[name] = {};
          target[parts.at(-1)] = key;
        }
        // A deleted high key still advances Chromium's key generator.
        const check = store.getKey(key);
        check.onsuccess = () => { if (check.result === undefined) {store.keyPath === null ? store.put(value,key) : store.put(value);store.delete(key);} };
        await done;
      }
    } finally { database.close(); }
  }
  return {
    databases: manifest.databases.length - skipped.size,
    records: transferred,
    preservedNativeDatabases: [...skipped],
    ...(browserFilesystem && {filesystemBackend: filesystemRoot ? 'opfs' : 'idbfs'}),
  };
}

async function commitDecodedChunk(database, storeName, checkpointStore, checkpoint, entries) {
  const saved = await new Promise((resolve, reject) => {
    const request = database.transaction(checkpointStore).objectStore(checkpointStore).get(checkpoint);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  if (saved) return;

  const transaction = database.transaction([storeName, checkpointStore], 'readwrite');
  const done = committed(transaction);
  const store = transaction.objectStore(storeName);
  for (const entry of entries) store.keyPath === null ? store.put(entry.value, entry.key) : store.put(entry.value);
  transaction.objectStore(checkpointStore).put(true, checkpoint);

  try {
    await done;
  } catch (error) {
    if (entries.length <= 1) {
      const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      throw Error(`Could not import a dictionary record: ${detail}`);
    }
    const middle = Math.floor(entries.length / 2);
    await commitDecodedChunk(database, storeName, checkpointStore, `${checkpoint}/left`, entries.slice(0, middle));
    await commitDecodedChunk(database, storeName, checkpointStore, `${checkpoint}/right`, entries.slice(middle));
    const mark = database.transaction(checkpointStore, 'readwrite');
    const marked = committed(mark);
    mark.objectStore(checkpointStore).put(true, checkpoint);
    await marked;
  }
}

function splitCheckpointKeys(checkpoint, length) {
  if (length <= 1) return [];
  const middle = Math.floor(length / 2);
  const left = `${checkpoint}/left`;
  const right = `${checkpoint}/right`;
  return [
    left,
    right,
    ...splitCheckpointKeys(left, middle),
    ...splitCheckpointKeys(right, length - middle),
  ];
}
