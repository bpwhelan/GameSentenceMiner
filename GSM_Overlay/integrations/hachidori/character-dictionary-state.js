import { extensionApi as chrome } from '../browser-api.js';

// A user may delete a manually installed copy before GSM's first automatic check.
chrome.storage.onChanged.addListener((changes, area) => {
    const state = changes.dictionaryState;
    if (area !== 'local' || !state) return;
    const containsCast = snapshot => snapshot?.dictionaries?.some(row => row.title === 'GSM Character Dictionary');
    if (containsCast(state.oldValue) && !containsCast(state.newValue)) {
        void chrome.storage.local.set({gsmCharacterDictionaryInstalled: true});
    }
});
