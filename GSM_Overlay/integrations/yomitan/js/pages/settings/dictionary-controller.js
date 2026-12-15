import {DictionaryController as UpstreamDictionaryController} from './dictionary-controller.upstream.js';

export class DictionaryController extends UpstreamDictionaryController {
    async _deleteDictionaryInternal(title, ...args) {
        // Settings may remove a pre-existing copy before the first idle check observes it.
        if (title === 'GSM Character Dictionary') {
            await chrome.storage.local.set({gsmCharacterDictionaryState: 'removed'});
        }
        return super._deleteDictionaryInternal(title, ...args);
    }
}
