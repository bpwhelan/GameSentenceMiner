(async () => {
  const {Dexie} = await import('./lib/dexie.js');
  const {importYomitanCollection} = await import('./js/pages/settings/yomitan-collection.js');
  const {DictionaryWorker} = await import('./js/dictionary/dictionary-worker.js');
  const {API} = await import('./js/comm/api.js');
  const {WebExtension} = await import('./js/extension/web-extension.js');
  const title = 'Yomitan collection fixture';
  const source = new Dexie('gsm-smoke-yomitan-export');
  source.version(1).stores({dictionaries: '++id,title', terms: '++id,dictionary'});
  try {
    await source.dictionaries.add({title, revision: '1', sequenced: true, importSuccess: true});
    await source.terms.add({dictionary: title, expression: '移行', reading: 'いこう', rules: '',
      definitionTags: '', score: 0, glossary: ['migration fixture'], sequence: 1, termTags: ''});
    const backup = await source.export();
    const result = await importYomitanCollection(backup, new Set(), async archive => {
      const worker = new DictionaryWorker();
      const {result, errors} = await worker.importDictionary(archive, {yomitanVersion: chrome.runtime.getManifest().version}, null);
      if (result?.title !== title || errors.length) throw Error('Failed to load migrated dictionary: ' + JSON.stringify(errors));
    }, () => {});
    const api = new API(new WebExtension());
    await api.triggerDatabaseUpdated('dictionary', 'import');
    const dictionaries = await api.getDictionaryInfo();
    if (result.imported !== 1 || !dictionaries.some(dictionary => dictionary.title === title)) {
      throw Error('The migrated Yomitan collection did not reach the OwOtan backend');
    }
    return true;
  } finally {
    await source.delete();
  }
})()
