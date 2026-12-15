import {DictionaryImportController as UpstreamController} from './dictionary-import-controller.upstream.js';
import {DictionaryWorker} from '../../dictionary/dictionary-worker.js';

export class DictionaryImportController extends UpstreamController {
    prepare() {
        super.prepare();
        const group = document.getElementById('settings-import-button')?.closest('.settings-item-button-group');
        if (!group) return;
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'low-emphasis';
        button.textContent = 'Import Yomitan dictionary collection';
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.json,application/json';
        input.hidden = true;
        const status = document.createElement('div');
        status.setAttribute('role', 'status');
        const item = document.createElement('div');
        item.className = 'settings-item-button-group-item';
        item.append(button, input, status);
        group.append(item);
        button.addEventListener('click', () => input.click());
        input.addEventListener('change', async () => {
            const file = input.files[0];
            input.value = '';
            if (!file || this._modifying) return;
            const prevention = this._preventPageExit();
            this._setModifying(true);
            button.disabled = true;
            try {
                status.textContent = 'Reading Yomitan dictionary collection…';
                const {importYomitanCollection} = await import('./yomitan-collection.js');
                const dictionaries = await this._settingsController.application.api.getDictionaryInfo();
                const titles = new Set(dictionaries.map(d => d.title));
                const result = await importYomitanCollection(file, titles, async (archive, title) => {
                    const {result, errors} = await new DictionaryWorker().importDictionary(archive,
                        {yomitanVersion: chrome.runtime.getManifest().version}, null);
                    if (result) {
                        errors.push(...await this._addDictionarySettings(result, null));
                        await this._settingsController.application.api.triggerDatabaseUpdated('dictionary', 'import');
                    }
                    if (!result || errors.length) throw Error(`${title}: ${errors.map(e => e.message).join(', ') || 'Dictionary import failed'}`);
                }, title => { status.textContent = `Importing ${title}…`; });
                status.textContent = `Dictionaries imported: ${result.imported}. Already installed: ${result.skipped}.`;
            } catch (error) {
                status.textContent = `Import stopped: ${error.message}`;
            } finally {
                this._setModifying(false);
                this._triggerStorageChanged();
                button.disabled = false;
                prevention.end();
            }
        });
    }
}
