/*
 * Copyright (C) 2023-2026  Yomitan Authors
 * Copyright (C) 2016-2022  Yomichan Authors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

import {DictionaryWorker} from '../dictionary/dictionary-worker.js';

export async function importCharacterDictionary({downloadUrl, title, latestRevision, replace, previousRevision, yomitanVersion}, database) {
    const dictionaryResponse = await fetch(downloadUrl, {cache: 'no-store'});
    if (!dictionaryResponse.ok) {
        return {
            action: 'skipped',
            reason: 'download-unavailable',
            status: dictionaryResponse.status,
            title,
            revision: latestRevision,
        };
    }

    const archiveContent = await dictionaryResponse.arrayBuffer();
    // Confirm the downloaded archive before retiring the previous release.
    const {DictionaryImporter} = await import('../dictionary/dictionary-importer.js');
    // Electron can run a service worker without the offscreen API or nested
    // workers. Its existing database and bitmap decoder handle portrait imports.
    const importer = new DictionaryImporter({
        async getImageDetails(content, mediaType) {
            const bitmap = await createImageBitmap(new Blob([content], {type: mediaType}));
            try { return {content, width: bitmap.width, height: bitmap.height}; }
            finally { bitmap.close(); }
        },
    });
    const index = await importer._readAndValidateIndex(await importer._getFilesFromArchive(archiveContent));
    if (index.title !== 'GSM Character Dictionary' || index.title !== title || index.revision !== latestRevision) {
        throw new Error('GSM character dictionary download differs from its index');
    }
    // A manual deletion or import can finish while GSM downloads the replacement.
    const current = (await database.getDictionaryInfo()).find(dictionary => dictionary.title === title);
    if (replace && !current) return {action: 'skipped', reason: 'removed', title};
    if (Boolean(current) !== replace || current?.revision !== previousRevision) {
        throw new Error('GSM character dictionary changed during download');
    }
    const details = {prefixWildcardsSupported: false, yomitanVersion};
    let imported;
    if (typeof Worker === 'function') {
        const worker = new DictionaryWorker();
        if (replace) {
            if (typeof worker.deleteDictionary === 'function') await worker.deleteDictionary(title, null);
            else await database.deleteDictionary(title);
        }
        imported = await worker.importDictionary(archiveContent, details, null);
    } else {
        if (replace) await database.deleteDictionary(title, 1000, () => {});
        imported = await importer.importDictionary(database, archiveContent, details);
    }
    const {result, errors} = imported;
    if (result === null || errors.length > 0) {
        const message = errors.map((error) => error.message).join('; ') || 'Dictionary import failed';
        throw new Error(message);
    }
    return result;
}
