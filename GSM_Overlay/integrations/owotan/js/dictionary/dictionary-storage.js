import {BlobDictionaryStorage, MemoryDictionaryStorage, createDictionaryStorage as createUpstreamStorage} from './dictionary-storage.upstream.js';
export * from './dictionary-storage.upstream.js';

class DesktopBlobStorage extends BlobDictionaryStorage {
    async addDictionary(id, engine, path, write) {
        // WebKit custom schemes and Electron partitions can expose OPFS while
        // denying access to it. Use the engine's in-memory import filesystem
        // in that case and persist its completed files in one IDB transaction.
        try {
            await navigator.storage.getDirectory();
        } catch {
            const staging = new MemoryDictionaryStorage();
            const record = await staging.addDictionary(id, engine, path, write);
            const files = staging._dictionaries.get(id).files.map(({name, content}) => ({name, blob: new Blob([content])}));
            await this._store.put({id, files, record});
            return record;
        }
        return super.addDictionary(id, engine, path, write);
    }
}

export function createDictionaryStorage() {
    // The portable WebKit host uses a custom origin. Use OwOtan's native
    // IndexedDB blob store there, including in import and lookup workers.
    return location.protocol === 'gsm-owotan:' || location.hostname === 'gsm-owotan.localhost' || /Electron\//.test(navigator.userAgent)
        ? new DesktopBlobStorage()
        : createUpstreamStorage();
}
