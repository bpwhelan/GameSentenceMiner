import assert from 'node:assert/strict';
import {test} from 'node:test';
import {importLegacyDictionary} from './legacy_import.mjs';

class MockDatabase {
  constructor(name) {
    this.name = name;
    this.stores = new Map();
    this.maxTransactionWrites = 8;
    this.maximumTransactionWrites = 0;
    this.objectStoreNames = {
      contains: name => this.stores.has(name),
      [Symbol.iterator]: () => this.stores.keys(),
    };
  }

  createObjectStore(name, options = {}) {
    const store = {keyPath: options.keyPath ?? null, records: new Map()};
    this.stores.set(name, store);
    return store;
  }

  transaction() {
    const transaction = {oncomplete: null, onerror: null, onabort: null, completionScheduled: false, error: null};
    const writes = [];
    const scheduleCompletion = () => {
      if (!transaction.completionScheduled) {
        transaction.completionScheduled = true;
        queueMicrotask(() => {
          this.maximumTransactionWrites = Math.max(this.maximumTransactionWrites, writes.length);
          if (writes.length > this.maxTransactionWrites) {
            transaction.error = Object.assign(new Error('Mock database rejected an oversized write transaction'), {name: 'QuotaExceededError'});
            transaction.onerror?.({target: {error: transaction.error}});
            transaction.onabort?.({target: transaction});
            return;
          }
          for (const write of writes) write();
          transaction.oncomplete?.();
        });
      }
    };
    const objectStore = name => {
      const store = this.stores.get(name);
      return {
        keyPath: store.keyPath,
        count: () => mockRequest(() => store.records.size),
        get: key => mockRequest(() => store.records.get(key)),
        put: (value, key) => {
          writes.push(() => store.records.set(store.keyPath === null ? key : value[store.keyPath], value));
          scheduleCompletion();
        },
        delete: key => {
          writes.push(() => store.records.delete(key));
          scheduleCompletion();
        },
      };
    };
    transaction.objectStore = objectStore;
    return transaction;
  }

  close() {}
}

function mockRequest(resolve) {
  const request = {};
  queueMicrotask(() => {
    try {
      request.result = resolve();
      request.onsuccess?.();
    } catch (error) {
      request.error = error;
      request.onerror?.();
    }
  });
  return request;
}

function createIndexedDb() {
  const databases = new Map();
  return {
    databases: async () => [...databases.keys()].map(name => ({name})),
    open(name) {
      const request = {};
      queueMicrotask(() => {
        let database = databases.get(name);
        if (!database) {
          database = new MockDatabase(name);
          request.result = database;
          request.onupgradeneeded?.();
          databases.set(name, database);
        } else {
          request.result = database;
        }
        request.onsuccess?.();
      });
      return request;
    },
    get(name) {
      return databases.get(name);
    },
  };
}

test('binary media batches commit in bounded, resumable chunks', async () => {
  const previousIndexedDb = globalThis.indexedDB;
  const previousTransferState = globalThis.__GSM_TRANSFER__;
  const previousFetch = globalThis.fetch;
  const indexedDB = createIndexedDb();
  const entries = Array.from({length: 100}, (_, index) => ({
    key: {$gsm: 'number', value: String(index)},
    value: {$gsm: 'object', value: [
      ['id', {$gsm: 'number', value: String(index)}],
      ['content', {
        $gsm: 'binary',
        file: `blobs/${index.toString(16).padStart(64, '0')}.bin`,
        kind: 'Blob',
        mime: 'image/webp',
      }],
    ]},
  }));
  const manifest = {
    format: 1,
    snapshotId: 'fixture',
    databases: [{name: 'fixture', version: 1, stores: [{name: 'media', keyPath: 'id', autoIncrement: false, indexes: []}]}],
    batches: [{database: 'fixture', store: 'media', file: 'batch.json', count: entries.length}],
  };
  const requests = new Map();
  let activeBinaryRequests = 0;
  let maximumConcurrentBinaryRequests = 0;
  let shouldInterrupt = true;

  globalThis.indexedDB = indexedDB;
  globalThis.__GSM_TRANSFER__ = {status: 'running', records: 0};
  globalThis.fetch = async url => {
    if (url.endsWith('/manifest.json')) return {json: async () => manifest};
    if (url.endsWith('/batch.json')) return {json: async () => entries};
    const match = url.match(/\/blobs\/([a-f0-9]{64})\.bin$/);
    assert.ok(match, `unexpected transfer URL: ${url}`);
    const id = Number.parseInt(match[1], 16);
    requests.set(id, (requests.get(id) || 0) + 1);
    if (shouldInterrupt && id === 70) return {ok: false};
    activeBinaryRequests++;
    maximumConcurrentBinaryRequests = Math.max(maximumConcurrentBinaryRequests, activeBinaryRequests);
    return {
      ok: true,
      arrayBuffer: async () => {
        await new Promise(resolve => setTimeout(resolve, 1));
        activeBinaryRequests--;
        return Uint8Array.of(id % 256).buffer;
      },
    };
  };

  try {
    await assert.rejects(importLegacyDictionary('http://snapshot'), /Dictionary media could not be read/);
    const database = indexedDB.get('fixture');
    const checkpoints = database.stores.get('__gsm_transfer_checkpoint__').records;
    assert.equal(database.stores.get('media').records.size, 64);
    assert.equal(checkpoints.has('fixture/batch.json'), false);
    assert.equal(checkpoints.has('fixture/batch.json/chunk/0'), true);
    assert.equal(checkpoints.has('fixture/batch.json/chunk/1'), true);

    shouldInterrupt = false;
    const result = await importLegacyDictionary('http://snapshot');

    assert.equal(result.records, 100);
    assert.equal(database.stores.get('media').records.size, 100);
    assert.equal(checkpoints.has('fixture/batch.json'), true);
    assert.equal([...checkpoints.keys()].some(key => key.includes('/chunk/')), false);
    assert.equal(requests.get(0), 1);
    assert.equal(requests.get(63), 1);
    assert.equal(requests.get(70), 2);
    assert.ok(maximumConcurrentBinaryRequests <= 32);
    assert.ok(database.maximumTransactionWrites > database.maxTransactionWrites);
    assert.ok(database.maximumTransactionWrites > 1);
    assert.equal(typeof globalThis.__GSM_TRANSFER__.storage?.supported, 'boolean');
  } finally {
    if (previousIndexedDb === undefined) delete globalThis.indexedDB;
    else globalThis.indexedDB = previousIndexedDb;
    if (previousTransferState === undefined) delete globalThis.__GSM_TRANSFER__;
    else globalThis.__GSM_TRANSFER__ = previousTransferState;
    if (previousFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = previousFetch;
  }
});
