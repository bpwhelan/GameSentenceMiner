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

import {Backend as UpstreamBackend} from './backend.upstream.js';
import {importCharacterDictionary} from './gsm-character-dictionary.js';
import {isObjectNotArray} from '../core/object-utilities.js';
import {LookupCache} from '../general/lookup-cache.js';

export class Backend extends UpstreamBackend {
    constructor(extension) {
        super(extension);
        this._lookupCache = new LookupCache();
        this._gsmCharacterUpdate = Promise.resolve();
        this._apiMap.set('gsmYomitanApiInvoke', this._onApiGsmYomitanApiInvoke.bind(this));
    }

    async _onApiGsmYomitanApiInvoke({action, body}, sender) {
        if (typeof action !== 'string' || action.length === 0) {
            throw new Error('Invalid Yomitan API bridge action');
        }
        if (action === 'closePopups') {
            await this._sendBridgeClosePopups(sender);
            return {data: {closed: true}, responseStatusCode: 200};
        }
        if (action === 'ensureGsmCharacterDictionary') {
            const update = this._gsmCharacterUpdate.then(() => this._ensureGsmCharacterDictionary(body));
            this._gsmCharacterUpdate = update.then(() => {}, () => {});
            return {data: await update, responseStatusCode: 200};
        }
        return await this._yomitanApi.invokeBridgeAction(action, body);
    }

    async _ensureGsmCharacterDictionary(body) {
        const input = isObjectNotArray(body) ? body : {};
        const downloadUrl = typeof input.downloadUrl === 'string' ? input.downloadUrl : '';
        const indexUrl = typeof input.indexUrl === 'string' ? input.indexUrl : '';
        if (!this._isHttpUrl(downloadUrl) || !this._isHttpUrl(indexUrl)) {
            throw new Error('Invalid GSM character dictionary URLs');
        }

        const title = 'GSM Character Dictionary';
        const dictionaries = await this._dictionaryDatabase.getDictionaryInfo();
        const existing = dictionaries.find((dictionary) => dictionary.title === title);
        const {gsmCharacterDictionaryState} = await chrome.storage.local.get('gsmCharacterDictionaryState');
        if (!existing && ['installed', 'removed'].includes(gsmCharacterDictionaryState)) {
            return {action: 'skipped', reason: 'removed', title};
        }
        if (existing && existing.importSuccess !== false && gsmCharacterDictionaryState !== 'installed') {
            await chrome.storage.local.set({gsmCharacterDictionaryState: 'installed'});
        }
        // Keep the user's game count and spoiler settings across automatic upgrades.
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
        const latestIndexResponse = await fetch(indexRequest, {cache: 'no-store'});
        if (!latestIndexResponse.ok) {
            return {
                action: 'skipped',
                reason: 'index-unavailable',
                status: latestIndexResponse.status,
            };
        }

        const latestIndex = await latestIndexResponse.json();
        if (!isObjectNotArray(latestIndex)) {
            throw new Error('Invalid GSM character dictionary index response');
        }

        if (latestIndex.title !== title) throw new Error('Unexpected GSM character dictionary title');
        const latestRevision = typeof latestIndex.revision === 'string' ? latestIndex.revision : '';
        if (latestRevision.length === 0) {
            throw new Error('Invalid GSM character dictionary revision');
        }

        if (existing && existing.importSuccess !== false && existing.revision === latestRevision) {
            await this._ensureDictionaryEnabled(title, existing.styles);
            return {
                action: 'unchanged',
                title,
                revision: latestRevision,
            };
        }

        const params = {downloadUrl: archiveRequest.href, title, latestRevision, replace: Boolean(existing), previousRevision: existing?.revision, yomitanVersion: chrome.runtime.getManifest().version};
        // Only the background has storage access. If replacement fails after deletion, retry it.
        if (existing) await chrome.storage.local.set({gsmCharacterDictionaryState: 'replacing'});
        const result = this._offscreen
            ? await this._offscreen.sendMessagePromise({action: 'gsmImportCharacterDictionaryOffscreen', params})
            : await importCharacterDictionary(params, this._dictionaryDatabase);
        if (result.action === 'skipped') {
            if (existing) await chrome.storage.local.set({gsmCharacterDictionaryState: 'installed'});
            return result;
        }
        await chrome.storage.local.set({gsmCharacterDictionaryState: 'installed'});
        await this._ensureDictionaryEnabled(title, result.styles);
        await this._triggerDatabaseUpdated('dictionary', existing ? 'update' : 'import');

        return {
            action: existing ? 'updated' : 'imported',
            title,
            revision: result.revision,
        };
    }

    async _ensureDictionaryEnabled(title, styles) {
        const options = this._getOptionsFull(false);
        /** @type {import('settings-modifications').ScopedModification[]} */
        const targets = [];
        for (let i = 0, ii = options.profiles.length; i < ii; ++i) {
            const dictionaries = options.profiles[i].options.dictionaries;
            if (dictionaries.some((dictionary) => dictionary.name === title)) {
                continue;
            }
            targets.push({
                action: 'set',
                path: `profiles[${i}].options.dictionaries`,
                value: [...dictionaries, this._createDefaultDictionarySettings(title, true, styles)],
                scope: 'global',
            });
        }
        if (targets.length > 0) {
            await this._modifySettings(targets, 'gsm-character-dictionary');
        }
    }

    _createDefaultDictionarySettings(name, enabled, styles) {
        return {
            name,
            alias: name,
            enabled,
            allowSecondarySearches: false,
            definitionsCollapsible: 'not-collapsible',
            partsOfSpeechFilter: true,
            useDeinflections: true,
            styles: styles ?? '',
        };
    }

    _isHttpUrl(url) {
        try {
            const parsed = new URL(url);
            return parsed.protocol === 'http:' || parsed.protocol === 'https:';
        } catch (_) {
            return false;
        }
    }

    async _sendBridgeClosePopups(sender) {
        /** @type {import('application').ApiMessage<'applicationClosePopups'>} */
        const message = {action: 'applicationClosePopups'};
        if (sender?.tab && typeof sender.tab.id === 'number') {
            return await this._sendMessageTabPromise(
                sender.tab.id,
                message,
                {frameId: typeof sender.frameId === 'number' ? sender.frameId : 0},
            );
        }
        return await this._webExtension.sendMessagePromise(message);
    }

    _onApiKanjiFind(request) {
        const profile = this._getProfileOptions(request.optionsContext, false);
        return this._lookupCache.get(profile, JSON.stringify(['kanji', request.text]), () => super._onApiKanjiFind(request));
    }

    _onApiTermsFind(request) {
        const profile = this._getProfileOptions(request.optionsContext, false);
        return this._lookupCache.get(profile, JSON.stringify(['terms', request.text, request.details]), () => super._onApiTermsFind(request));
    }

    _applyOptions(...args) {
        this._lookupCache.clear();
        return super._applyOptions(...args);
    }

    _triggerDatabaseUpdated(type, cause) {
        this._lookupCache.clear();
        this._textParseCache.clear();
        return super._triggerDatabaseUpdated(type, cause);
    }

    async _openWelcomeGuidePageOnce() {
        if (typeof chrome.tabs?.create === 'function') await super._openWelcomeGuidePageOnce();
    }

    async _openWelcomeGuidePageOnFirstStart() {
        if (typeof chrome.tabs?.create === 'function') await super._openWelcomeGuidePageOnFirstStart();
    }

    async _getScreenshot(...args) {
        // The game capture is supplied by GSM. A browser without tab capture must
        // not hide the user's popup while trying to capture it.
        if (typeof chrome.tabs?.captureVisibleTab !== 'function' &&
            typeof globalThis.browser?.tabs?.captureVisibleTab !== 'function') throw new Error('Tab capture is unavailable');
        return super._getScreenshot(...args);
    }

    async _injectAnkiNoteScreenshot(...args) {
        try { return await super._injectAnkiNoteScreenshot(...args); } catch { return null; }
    }
}
