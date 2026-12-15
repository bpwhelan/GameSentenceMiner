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

import {ElementOverflowController as UpstreamElementOverflowController} from './element-overflow-controller.upstream.js';


export class ElementOverflowController extends UpstreamElementOverflowController {
    addElements(entry) {
        if (this._dictionaries.size === 0) { return; }


        /** @type {Element[]} */
        const elements = [
            ...entry.querySelectorAll('.definition-item-inner'),
            ...entry.querySelectorAll('.kanji-glyph-data'),
        ];
        const measure = [];
        const collapse = [];
        for (const element of elements) {
            const {parentNode} = element;
            if (parentNode === null) { continue; }
            const {dictionary} = /** @type {HTMLElement} */ (parentNode).dataset;
            if (typeof dictionary === 'undefined') { continue; }
            const dictionaryInfo = this._dictionaries.get(dictionary);
            if (typeof dictionaryInfo === 'undefined') { continue; }

            if (dictionaryInfo.force) {
                element.classList.add('collapsible', 'collapsible-forced');
            } else {
                measure.push(element);
            }

            if (dictionaryInfo.collapsed) {
                collapse.push(element);
            }

            const button = element.querySelector('.expansion-button');
            if (button !== null) {
                this._eventListeners.addEventListener(button, 'click', this._onToggleButtonClickBind, false);
            }
        }
        this._updateElements(measure);
        for (const element of measure) { this._elements.push(element); }
        for (const element of collapse) { element.classList.add('collapsed'); }

        if (this._elements.length > 0 && this._windowEventListeners.size === 0) {
            this._windowEventListeners.addEventListener(window, 'resize', this._onWindowResizeBind, false);
        }
    }

    _update() {
        this._updateElements(this._elements);
    }

    _updateElements(elements) {
        // Measure every definition against the same layout before changing it.
        for (const element of elements) { element.classList.add('collapse-test'); }
        const overflows = elements.map((element) => element.scrollHeight > element.clientHeight || element.scrollWidth > element.clientWidth);
        for (let i = 0; i < elements.length; ++i) {
            const {classList} = elements[i];
            classList.toggle('collapsible', overflows[i]);
            classList.remove('collapse-test');
        }
    }
}
