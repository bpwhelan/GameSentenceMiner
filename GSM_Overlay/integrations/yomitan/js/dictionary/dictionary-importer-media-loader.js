/*
 * Copyright (C) 2023-2026  Yomitan Authors
 * Copyright (C) 2021-2022  Yomichan Authors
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

import {DictionaryImporterMediaLoader as UpstreamMediaLoader} from './dictionary-importer-media-loader.upstream.js';

const AVIF_BRANDS = new Set(['avif', 'avis', 'mif1', 'msf1']);
const MAX_DIMENSION = 65536;

/**
 * @param {DataView} view
 * @param {number} offset
 * @returns {string}
 */
function readFourCC(view, offset) {
    return String.fromCharCode(
        view.getUint8(offset),
        view.getUint8(offset + 1),
        view.getUint8(offset + 2),
        view.getUint8(offset + 3),
    );
}

/**
 * @param {DataView} view
 * @param {number} start
 * @param {number} end
 * @returns {Generator<{type: string, bodyStart: number, boxEnd: number}>}
 */
function* iterateBoxes(view, start, end) {
    let offset = start;
    while (offset + 8 <= end) {
        let size = view.getUint32(offset, false);
        const type = readFourCC(view, offset + 4);
        let headerSize = 8;
        if (size === 1) {
            if (offset + 16 > end) { break; }
            const high = view.getUint32(offset + 8, false);
            const low = view.getUint32(offset + 12, false);
            size = (high * 4294967296) + low;
            headerSize = 16;
        } else if (size === 0) {
            size = end - offset;
        }
        if (size < headerSize || offset + size > end) { break; }
        yield {type, bodyStart: offset + headerSize, boxEnd: offset + size};
        offset += size;
    }
}

/**
 * Reads image dimensions from an AVIF/HEIF ISOBMFF container (`ftyp` + `meta`/`iprp`/`ipco`/`ispe`).
 * Used as a fallback on WebKitGTK builds compiled without libavif so AVIF-bearing dictionaries
 * such as Jitendex still import cleanly.
 * @param {ArrayBuffer|ArrayBufferView} content
 * @returns {{width: number, height: number}|null}
 */
export function readAvifDimensions(content) {
    if (!content) { return null; }
    const view = ArrayBuffer.isView(content) ?
        new DataView(content.buffer, content.byteOffset, content.byteLength) :
        new DataView(content);
    if (view.byteLength < 12) { return null; }

    let hasAvifBrand = false;
    /** @type {number|null} */
    let primaryItemId = null;
    /** @type {Map<number, {width: number, height: number}>} */
    const ispeByIndex = new Map();
    /** @type {Map<number, number>} */
    const irotByIndex = new Map();
    /** @type {Map<number, number[]>} */
    const associations = new Map();

    for (const box of iterateBoxes(view, 0, view.byteLength)) {
        if (box.type === 'ftyp') {
            if (box.bodyStart + 8 <= box.boxEnd) {
                if (AVIF_BRANDS.has(readFourCC(view, box.bodyStart))) {
                    hasAvifBrand = true;
                }
                for (let pos = box.bodyStart + 8; pos + 4 <= box.boxEnd; pos += 4) {
                    if (AVIF_BRANDS.has(readFourCC(view, pos))) {
                        hasAvifBrand = true;
                        break;
                    }
                }
            }
        } else if (box.type === 'meta' && box.bodyStart + 4 <= box.boxEnd) {
            for (const metaBox of iterateBoxes(view, box.bodyStart + 4, box.boxEnd)) {
                if (metaBox.type === 'pitm' && metaBox.bodyStart + 4 <= metaBox.boxEnd) {
                    const version = view.getUint8(metaBox.bodyStart);
                    if (version === 0 && metaBox.bodyStart + 6 <= metaBox.boxEnd) {
                        primaryItemId = view.getUint16(metaBox.bodyStart + 4, false);
                    } else if (version >= 1 && metaBox.bodyStart + 8 <= metaBox.boxEnd) {
                        primaryItemId = view.getUint32(metaBox.bodyStart + 4, false);
                    }
                } else if (metaBox.type === 'iprp') {
                    for (const iprpBox of iterateBoxes(view, metaBox.bodyStart, metaBox.boxEnd)) {
                        if (iprpBox.type === 'ipco') {
                            let propIndex = 0;
                            for (const propBox of iterateBoxes(view, iprpBox.bodyStart, iprpBox.boxEnd)) {
                                propIndex += 1;
                                if (propBox.type === 'ispe' && propBox.bodyStart + 12 <= propBox.boxEnd) {
                                    const width = view.getUint32(propBox.bodyStart + 4, false);
                                    const height = view.getUint32(propBox.bodyStart + 8, false);
                                    ispeByIndex.set(propIndex, {width, height});
                                } else if (propBox.type === 'irot' && propBox.bodyStart + 1 <= propBox.boxEnd) {
                                    irotByIndex.set(propIndex, view.getUint8(propBox.bodyStart) & 0x03);
                                }
                            }
                        } else if (iprpBox.type === 'ipma' && iprpBox.bodyStart + 8 <= iprpBox.boxEnd) {
                            const version = view.getUint8(iprpBox.bodyStart);
                            const flags = (
                                (view.getUint8(iprpBox.bodyStart + 1) << 16) |
                                (view.getUint8(iprpBox.bodyStart + 2) << 8) |
                                view.getUint8(iprpBox.bodyStart + 3)
                            );
                            const entryCount = view.getUint32(iprpBox.bodyStart + 4, false);
                            let pos = iprpBox.bodyStart + 8;
                            for (let i = 0; i < entryCount; ++i) {
                                let itemId;
                                if (version < 1) {
                                    if (pos + 3 > iprpBox.boxEnd) { break; }
                                    itemId = view.getUint16(pos, false);
                                    pos += 2;
                                } else {
                                    if (pos + 5 > iprpBox.boxEnd) { break; }
                                    itemId = view.getUint32(pos, false);
                                    pos += 4;
                                }
                                const assocCount = view.getUint8(pos);
                                pos += 1;
                                const list = associations.get(itemId) ?? [];
                                for (let j = 0; j < assocCount; ++j) {
                                    let propIdx;
                                    if ((flags & 1) !== 0) {
                                        if (pos + 2 > iprpBox.boxEnd) { break; }
                                        propIdx = view.getUint16(pos, false) & 0x7fff;
                                        pos += 2;
                                    } else {
                                        if (pos + 1 > iprpBox.boxEnd) { break; }
                                        propIdx = view.getUint8(pos) & 0x7f;
                                        pos += 1;
                                    }
                                    list.push(propIdx);
                                }
                                associations.set(itemId, list);
                            }
                        }
                    }
                }
            }
        }
    }

    if (!hasAvifBrand) { return null; }

    /** @type {{width: number, height: number}|null} */
    let dimensions = null;
    let rotation = 0;
    if (primaryItemId !== null && associations.has(primaryItemId)) {
        for (const propIdx of associations.get(primaryItemId) ?? []) {
            const ispe = ispeByIndex.get(propIdx);
            if (ispe) { dimensions = ispe; }
            const irot = irotByIndex.get(propIdx);
            if (typeof irot === 'number') { rotation = irot; }
        }
    }
    if (dimensions === null) {
        let bestArea = 0;
        for (const ispe of ispeByIndex.values()) {
            const area = ispe.width * ispe.height;
            if (ispe.width > 0 && ispe.height > 0 && area > bestArea) {
                bestArea = area;
                dimensions = ispe;
            }
        }
        if (ispeByIndex.size === 1 && irotByIndex.size === 1) {
            rotation = irotByIndex.values().next().value ?? 0;
        }
    }

    if (
        dimensions === null ||
        dimensions.width <= 0 ||
        dimensions.height <= 0 ||
        dimensions.width > MAX_DIMENSION ||
        dimensions.height > MAX_DIMENSION
    ) {
        return null;
    }

    const swap = (rotation & 1) === 1;
    return {
        width: swap ? dimensions.height : dimensions.width,
        height: swap ? dimensions.width : dimensions.height,
    };
}

export class DictionaryImporterMediaLoader extends UpstreamMediaLoader {
    /** @type {import('dictionary-importer-media-loader').GetImageDetailsFunction} */
    async getImageDetails(content, mediaType, transfer) {
        try {
            return await super.getImageDetails(content, mediaType, transfer);
        } catch (error) {
            if (mediaType === 'image/avif') {
                const dimensions = readAvifDimensions(content);
                if (dimensions !== null) {
                    if (Array.isArray(transfer)) { transfer.push(content); }
                    return {content, width: dimensions.width, height: dimensions.height};
                }
            }
            throw error;
        }
    }
}
