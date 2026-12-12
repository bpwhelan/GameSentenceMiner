const {app, BrowserWindow, session} = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {ensureOwotanBackground} = require('../shared_dictionary_engine.cjs');
const {characterDictionaryFixture} = require('./yomitan-character-dictionary-fixture.cjs');

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'gsm-owotan-collection-'));
app.setPath('userData', profile);
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
const timeout = setTimeout(() => { console.error('OwOtan migration timed out'); app.exit(1); }, 60000);

app.whenReady().then(async () => {
  const ses = session.defaultSession;
  const load = name => ses.extensions.loadExtension(path.resolve(__dirname, '..', name), {allowFileAccess: true});
  const page = new BrowserWindow({show: false, webPreferences: {session: ses, backgroundThrottling: false}});
  const run = script => page.webContents.executeJavaScript(`(async () => { ${script} })()`);
  const fixture = await characterDictionaryFixture();
  const yomitan = await load('yomitan');
  await page.loadURL(`chrome-extension://${yomitan.id}/templates-display.html`);
  const backup = await run(`
    const {DictionaryDatabase} = await import('./js/dictionary/dictionary-database.js');
    const {DictionaryImporter} = await import('./js/dictionary/dictionary-importer.js');
    const {DictionaryImporterMediaLoader} = await import('./js/dictionary/dictionary-importer-media-loader.js');
    const {Dexie} = await import('./lib/dexie.js');
    const archive = await (await fetch(${JSON.stringify(fixture.urls.downloadUrl)})).arrayBuffer();
    const database = new DictionaryDatabase();
    await database.prepare();
    const importer = new DictionaryImporter(new DictionaryImporterMediaLoader());
    const {errors} = await importer.importDictionary(database, archive, {prefixWildcardsSupported:false});
    database.close();
    if (errors.length) throw errors[0];
    const db = new Dexie('dict');
    await db.open();
    try { return await (await db.export()).text(); } finally { db.close(); }
  `);
  const settings = await run(`
    const {OptionsUtil} = await import('./js/data/options-util.js');
    const {DictionaryController} = await import('./js/pages/settings/dictionary-controller.js');
    const {BackupController} = await import('./js/pages/settings/backup-controller.js');
    const util = new OptionsUtil();
    await util.prepare();
    const options = util.getDefault();
    const profile = options.profiles[0];
    profile.name = 'Imported profile';
    profile.options.anki.cardFormats[0].deck = 'Custom mining deck';
    profile.options.anki.cardFormats[0].fields = {Word: {value:'{expression}', overwriteMode:'overwrite'}};
    profile.options.dictionaries = [DictionaryController.createDefaultDictionarySettings('GSM Character Dictionary', true, '')];
    const exporter = new BackupController({getOptionsFull: async () => options, application: {api: {
      getEnvironmentInfo: async () => ({}), getDefaultAnkiFieldTemplates: async () => '',
    }}}, null);
    return await exporter._getSettingsExportData(new Date());
  `);
  await page.loadURL('about:blank');
  ses.extensions.removeExtension(yomitan.id);
  const owotan = await load('owotan');
  assert.notEqual(owotan.id, yomitan.id);
  await ensureOwotanBackground(BrowserWindow, ses, owotan.id);
  await page.loadURL(`chrome-extension://${owotan.id}/settings.html`);
  const importCollection = () => run(`
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const findButton = () => [...document.querySelectorAll('button')].find(b => b.textContent === 'Import Yomitan dictionary collection');
    for (let i=0; !findButton() && i<100; ++i) await wait(50);
    const button = findButton();
    const input = button.parentElement.querySelector('input');
    const transfer = new DataTransfer();
    transfer.items.add(new File([${JSON.stringify(backup)}], 'yomitan-dictionaries.json', {type:'application/json'}));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change'));
    while (button.disabled) await wait(50);
    return button.parentElement.querySelector('[role=status]').textContent;
  `);
  assert.match(await importCollection(), /Dictionaries imported: 1\. Already installed: 0/);
  assert.match(await importCollection(), /Dictionaries imported: 0\. Already installed: 1/);
  await run(`
    const input = document.getElementById('settings-import-file');
    const transfer = new DataTransfer();
    transfer.items.add(new File([JSON.stringify(${JSON.stringify(settings)})], 'yomitan-settings.json'));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change'));
    const {API} = await import('./js/comm/api.js');
    const {WebExtension} = await import('./js/extension/web-extension.js');
    const api = new API(new WebExtension());
    for (let attempt = 0; attempt < 100; ++attempt) {
      const {profiles, profileCurrent} = await api.optionsGetFull();
      const profile = profiles[profileCurrent];
      if (profile.name === 'Imported profile') {
        const format = profile.options.anki.cardFormats[0];
        if (format.deck !== 'Custom mining deck' || format.fields.Word.value !== '{expression}' ||
            !profile.options.dictionaries[0]?.enabled || profile.options.dictionaries[0].name !== 'GSM Character Dictionary') {
          throw Error('Missing Anki or dictionary settings after profile import');
        }
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw Error('Settings import failed: ' + document.getElementById('settings-import-error-message').textContent);
  `);
  fixture.index.revision = '2';
  const result = await run(`
    const {API} = await import('./js/comm/api.js');
    const {WebExtension} = await import('./js/extension/web-extension.js');
    const api = new API(new WebExtension());
    const lookup = await api.termsFind('試験名', {}, {current:true});
    const media = await api.getMedia([{dictionary:'GSM Character Dictionary',path:'portrait.png'}]);
    const update = await api.gsmYomitanApiInvoke('ensureGsmCharacterDictionary', ${JSON.stringify(fixture.urls)});
    return [lookup.dictionaryEntries.length, media[0]?.width, update.data.action, update.data.revision];
  `);
  assert.deepEqual(result, [1, 1, 'updated', '2']);
  const afterRemoval = await run(`
    const {API} = await import('./js/comm/api.js');
    const {WebExtension} = await import('./js/extension/web-extension.js');
    const api = new API(new WebExtension());
    await api.deleteDictionary('GSM Character Dictionary');
    return (await api.gsmYomitanApiInvoke('ensureGsmCharacterDictionary', ${JSON.stringify(fixture.urls)})).data;
  `);
  assert.equal(afterRemoval.reason, 'removed');
  fixture.server.close();
  clearTimeout(timeout);
  console.log('PASS Yomitan collection and settings import, Anki fields, duplicate handling, OwOtan lookup, media and GSM character update');
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
