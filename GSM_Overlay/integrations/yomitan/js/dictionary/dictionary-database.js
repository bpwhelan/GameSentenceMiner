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

import {DictionaryDatabase as UpstreamDictionaryDatabase} from './dictionary-database.upstream.js';
import {initWasm} from '../../lib/resvg-wasm.js';

export class DictionaryDatabase extends UpstreamDictionaryDatabase {
    async prepare() {
        if (self.constructor.name === 'Window') return super.prepare();
        // The parent opens/upgrades the database before creating its drawing or
        // import worker. Open that exact database version without upgrading it.
        await this._db.open(this._dbName, undefined, null);
        await initWasm(fetch('/lib/resvg.wasm'));
    }

    _loadResvgFont() {
        this._resvgFont ??= (async () => {
            try {
                const response = await fetch('/fonts/NotoSansJP-Regular.ttf');
                if (!response.ok) { throw new Error(`Font request failed (${response.status})`); }
                return new Uint8Array(await response.arrayBuffer());
            } catch {
                this._resvgFont = null;
                return null;
            }
        })();
        return this._resvgFont;
    }

    async _findMultiBulk(store, indices, items, query, predicate, createResult) {
        const rows = await super._findMultiBulk(store, indices, items, query, predicate, createResult);
        if (createResult === this._createDrawMediaBind && rows.some(row => row.mediaType === 'image/svg+xml')) {
            this._resvgFontBuffer = await this._loadResvgFont();
        }
        return rows;
    }
}
