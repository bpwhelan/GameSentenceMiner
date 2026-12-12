// Runs on the reader's own extension origin so the import uses its normal local-file workflow.
import { dictionaryArchiveIdentity, dictionaryImportTarget } from '../dictionary-import.js';

export async function ensureCharacterDictionary({indexUrl, downloadUrl}) {
    const title = 'GSM Character Dictionary';
    const inventory = await chrome.runtime.sendMessage({target: 'hoshidicts-worker', type: 'hd_state_read'});
    if (!inventory?.ok) throw new Error(inventory?.error || 'Could not read Hachidori dictionaries');
    const dictionaries = inventory.state?.dictionaries ?? inventory.legacyDictionaries ?? [];
    const existing = dictionaries.find(dictionary => dictionary.title === title);
    const {gsmCharacterDictionaryInstalled} = await chrome.storage.local.get('gsmCharacterDictionaryInstalled');
    if (!existing && gsmCharacterDictionaryInstalled) return {action: 'skipped', reason: 'removed'};
    if (existing && !gsmCharacterDictionaryInstalled) await chrome.storage.local.set({gsmCharacterDictionaryInstalled: true});

    const indexRequest = new URL(indexUrl);
    const archiveRequest = new URL(downloadUrl);
    if (existing?.indexUrl && URL.canParse(existing.indexUrl)) {
        const options = new URL(existing.indexUrl).searchParams;
        for (const key of ['game_count', 'spoiler_level']) {
            if (options.has(key)) {
                indexRequest.searchParams.set(key, options.get(key));
                archiveRequest.searchParams.set(key, options.get(key));
            }
        }
    }
    const index = await fetch(indexRequest, {cache: 'no-store'});
    if (!index.ok) throw new Error(`Character dictionary index returned ${index.status}`);
    const identity = dictionaryArchiveIdentity(await index.json());
    if (identity.title !== title || !identity.revision) throw new Error('Invalid character dictionary index');
    if (existing?.revision === identity.revision) return {action: 'unchanged'};

    const archive = await fetch(archiveRequest, {cache: 'no-store'});
    if (!archive.ok) throw new Error(`Character dictionary download returned ${archive.status}`);
    const blobUrl = URL.createObjectURL(await archive.blob());
    try {
        const result = await chrome.runtime.sendMessage({
            target: 'hoshidicts-offscreen', type: 'hd_import', requestId: crypto.randomUUID(),
            fileName: 'gsm-characters.zip', blobUrl,
            // New packages join the Japanese profile. Replacements retain every profile's placement.
            ...(!existing && (inventory.state?.schemaVersion !== 2 || inventory.state.profiles?.ja)
                ? {profileId: 'ja'} : {}),
            importDecision: {identity, action: existing ? 'replace' : 'install',
                target: existing ? dictionaryImportTarget(existing) : null, matchKind: existing ? 'title' : null},
        });
        if (!result?.ok || !result.report?.success) throw new Error(result?.error || 'Hachidori import failed');
        await chrome.storage.local.set({gsmCharacterDictionaryInstalled: true});
        return {action: existing ? 'updated' : 'imported'};
    } finally {
        URL.revokeObjectURL(blobUrl);
    }
}
