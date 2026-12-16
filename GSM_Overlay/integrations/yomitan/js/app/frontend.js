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

import {Frontend as UpstreamFrontend} from './frontend.upstream.js';
import {getActiveModifiers, isInputElementFocused} from '../dom/document-util.js';
import {TextSourceRange} from '../dom/text-source-range.js';
import {GsmYomitanApiBridge} from './gsm-yomitan-api-bridge.js';

const GSM_GAMEPAD_NAVIGATION_EVENT_TYPE = 'gsm-gamepad-navigation-active';
const GSM_YOMITAN_CONTROL_EVENT_TYPE = 'gsm-yomitan-control';
const GSM_YOMITAN_CONTROL_ACTION_HIDE_POPUP = 'hide-popup';
const GSM_YOMITAN_CONTROL_ACTION_LOOKUP_POINT = 'lookup-point';
const GSM_YOMITAN_LOOKUP_TARGET_ATTRIBUTE = 'data-gsm-yomitan-lookup-target';
const GSM_YOMITAN_SCAN_DISABLE_SELECTOR = '[data-gsm-yomitan-scan-disable],[data-gsm-yomitan-scan-disable] *';
const GSM_MODIFIER_KEYCODES = new Set([
    'ControlLeft',
    'ControlRight',
    'ShiftLeft',
    'ShiftRight',
    'AltLeft',
    'AltRight',
    'MetaLeft',
    'MetaRight',
]);

export class Frontend extends UpstreamFrontend {
    constructor(options) {
        super(options);
        this._clearSelectionDelayToken = 0;
        this._gsmOverlayHoverState = null;
        this._gsmGamepadNavigationActive = false;
        this._gsmLookupSequence = 0;
    }

    async prepare() {
        await super.prepare();
        if (document.documentElement.dataset.gsmReaderScope === 'feed') {
            window.addEventListener('gsm-reader-feed-closed', this._onClosePopups.bind(this));
        }
        new GsmYomitanApiBridge(this._application.api).prepare();
        this._hotkeyHandler.on('keydownNonHotkey', this._onGsmKeyDownNonHotkey.bind(this));
        window.addEventListener('message', this._onGsmPostMessage.bind(this));
        window.addEventListener(GSM_GAMEPAD_NAVIGATION_EVENT_TYPE, this._onGsmGamepadNavigationEvent.bind(this));
        window.addEventListener('gsm-overlay-hover', this._onGsmOverlayHover.bind(this));
        window.dispatchEvent(new Event('gsm-overlay-hover-request'));
    }

    _onGsmKeyDownNonHotkey(event) {
        if (event.defaultPrevented) { return; }
        const popup = this._popup;
        if (popup === null || typeof popup.isVisibleSync !== 'function' || !popup.isVisibleSync()) { return; }
        if (typeof popup.forwardGsmHotkey !== 'function') { return; }

        const key = GSM_MODIFIER_KEYCODES.has(event.code) ? null : event.code;
        const modifiers = getActiveModifiers(event);
        if (!this._hasMatchingPopupHotkey(key, modifiers, event.key)) { return; }

        event.preventDefault();
        popup.forwardGsmHotkey(key, modifiers);
    }

    _hasMatchingPopupHotkey(key, modifiers, eventKey) {
        const hotkeys = this._options?.inputs?.hotkeys;
        if (!Array.isArray(hotkeys)) { return false; }

        const isCharInput = typeof eventKey === 'string' && (eventKey.length === 1 || eventKey === 'Process');
        if (
            (modifiers.length === 0 || (modifiers.length === 1 && modifiers[0] === 'shift')) &&
            isInputElementFocused() &&
            isCharInput
        ) {
            return false;
        }

        for (const entry of hotkeys) {
            if (!entry?.enabled || !entry.action || !Array.isArray(entry.scopes) || !entry.scopes.includes('popup')) { continue; }
            if (entry.key !== key) { continue; }
            const expected = Array.isArray(entry.modifiers) ? entry.modifiers : [];
            if (expected.length !== modifiers.length) { continue; }
            if (expected.every((modifier) => modifiers.includes(modifier))) {
                return true;
            }
        }
        return false;
    }

    _onGsmPostMessage(event) {
        const data = event?.data;
        if (typeof data !== 'object' || data === null) { return; }

        if (data.type === GSM_GAMEPAD_NAVIGATION_EVENT_TYPE) {
            if (typeof data.active === 'boolean') {
                this._gsmGamepadNavigationActive = data.active;
            }
            if (data.active === false) {
                this._clearSelection(false);
            }
            return;
        }

        if (data.type !== GSM_YOMITAN_CONTROL_EVENT_TYPE) { return; }
        if (data.action === GSM_YOMITAN_CONTROL_ACTION_HIDE_POPUP) {
            this._clearSelection(false);
            return;
        }
        if (data.action === GSM_YOMITAN_CONTROL_ACTION_LOOKUP_POINT) {
            void this._triggerGsmLookup(data.targetId, data.x, data.y);
        }
    }

    _onGsmGamepadNavigationEvent(event) {
        const detail = /** @type {{active?: boolean}|undefined} */ (event instanceof CustomEvent ? event.detail : void 0);
        if (typeof detail?.active === 'boolean') {
            this._gsmGamepadNavigationActive = detail.active;
        }
        if (detail?.active === false) {
            this._clearSelection(false);
        }
    }

    async _triggerGsmLookup(targetId, fallbackX, fallbackY) {
        const gsmLookupId = ++this._gsmLookupSequence;
        const inputDetail = {gsmLookupId};
        this._stopClearSelectionDelayed();
        const textSource = this._createGsmLookupTextSource(targetId);
        if (textSource !== null) {
            await this._textScanner.searchAtTextSource(textSource, inputDetail);
            return;
        }

        if (
            typeof fallbackX !== 'number' || !Number.isFinite(fallbackX) ||
            typeof fallbackY !== 'number' || !Number.isFinite(fallbackY)
        ) {
            return;
        }
        await this._textScanner.searchAtPoint(fallbackX, fallbackY, inputDetail);
    }

    _isCurrentGsmLookup(inputInfoDetail) {
        if (typeof inputInfoDetail !== 'object' || inputInfoDetail === null) { return true; }
        if (!Object.prototype.hasOwnProperty.call(inputInfoDetail, 'gsmLookupId')) { return true; }
        return inputInfoDetail.gsmLookupId === this._gsmLookupSequence;
    }

    _isGsmGamepadNavigationActive() {
        if (this._gsmGamepadNavigationActive === true) { return true; }
        if (typeof window !== 'undefined' && window.gsmGamepadNavigationActive === true) { return true; }
        if (typeof document !== 'undefined') {
            return document.documentElement?.dataset?.gsmGamepadNavigationActive === 'true';
        }
        return false;
    }

    _createGsmLookupTextSource(targetId) {
        if (typeof targetId !== 'string' || targetId.length === 0) { return null; }

        let targetElement = null;
        for (const element of document.querySelectorAll(`[${GSM_YOMITAN_LOOKUP_TARGET_ATTRIBUTE}]`)) {
            if (element.getAttribute(GSM_YOMITAN_LOOKUP_TARGET_ATTRIBUTE) === targetId) {
                targetElement = element;
                break;
            }
        }
        if (targetElement === null) { return null; }

        targetElement.removeAttribute(GSM_YOMITAN_LOOKUP_TARGET_ATTRIBUTE);
        const textNode = this._findFirstGsmLookupTextNode(targetElement);
        if (textNode === null) { return null; }

        const range = document.createRange();
        range.setStart(textNode, 0);
        range.collapse(true);
        return TextSourceRange.create(range);
    }

    _findFirstGsmLookupTextNode(node) {
        if (node.nodeType === Node.TEXT_NODE && typeof node.nodeValue === 'string' && node.nodeValue.length > 0) {
            return /** @type {Text} */ (node);
        }
        for (const child of node.childNodes) {
            const textNode = this._findFirstGsmLookupTextNode(child);
            if (textNode !== null) { return textNode; }
        }
        return null;
    }

    _onGsmOverlayHover(event) {
        const detail = /** @type {{active?: boolean, x?: number, y?: number, overText?: boolean, overPopup?: boolean}|undefined} */ (
            event instanceof CustomEvent ? /** @type {CustomEvent<unknown>} */ (event).detail : void 0
        );
        if (detail?.active === false) {
            this._gsmOverlayHoverState = null;
            this._stopClearSelectionDelayed();
            return;
        }
        if (detail?.active !== true || typeof detail.x !== 'number' || typeof detail.y !== 'number') { return; }
        if (!Number.isFinite(detail.x) || !Number.isFinite(detail.y)) { return; }
        const previous = this._gsmOverlayHoverState;
        const hover = {x: detail.x, y: detail.y, overText: detail.overText === true, overPopup: detail.overPopup === true};
        this._gsmOverlayHoverState = hover;
        if (this._isGsmGamepadNavigationActive()) { return; }
        if (hover.overText || hover.overPopup) {
            // Re-entering the same word may not cause another successful scan.
            if (hover.overPopup || !previous?.overText) { this._stopClearSelectionDelayed(); }
            return;
        }
        if (this._options?.scanning.autoHideResults) {
            void this._clearSelectionDelayed(this._options.scanning.hideDelay, false, false);
        }
    }

    _onSearchSuccess(event) {
        if (!this._isCurrentGsmLookup(event.inputInfo.detail)) return;
        const hover = this._gsmOverlayHoverState;
        if (event.inputInfo.eventType === 'mouseMove' && hover && !hover.overText && !hover.overPopup &&
            this._options?.scanning.autoHideResults && !this._isGsmGamepadNavigationActive()) {
            void this._clearSelectionDelayed(this._options.scanning.hideDelay, false, false);
            return;
        }
        super._onSearchSuccess(event);
    }

    _onSearchEmpty(event) {
        if (this._isCurrentGsmLookup(event.inputInfo.detail)) super._onSearchEmpty(event);
    }

    _onSearchError(event) {
        if (this._isCurrentGsmLookup(event.inputInfo.detail)) super._onSearchError(event);
    }

    _onPopupFramePointerOut() {
        this._isPointerOverPopup = false;
        if (!this._isGsmGamepadNavigationActive()) super._onPopupFramePointerOut();
    }

    _clearSelection(passive) {
        ++this._gsmLookupSequence;
        super._clearSelection(passive);
    }

    async _isPointerOverAnyPopup() {
        const hover = this._gsmOverlayHoverState;
        if (!hover) return super._isPointerOverAnyPopup();
        return hover.overPopup || (this._popup !== null && await this._popup.containsPoint(hover.x, hover.y));
    }

    async _clearSelectionDelayed(delay, restart, passive) {
        if (!this._textScanner.hasSelection()) { return; }
        const delayToken = this._clearSelectionDelayToken;

        // Add a small delay to allow mouseover events to be processed
        await new Promise((resolve) => {
            setTimeout(resolve, 50);
        });

        if (delayToken !== this._clearSelectionDelayToken) { return; }

        // Always check if pointer is over any popup before clearing
        if (await this._isPointerOverAnyPopup()) { return; }
        if (delayToken !== this._clearSelectionDelayToken) { return; }

        if (delay > 0) {
            if (this._clearSelectionTimer !== null && !restart) { return; } // Already running
            this._stopClearSelectionDelayed();
            const timerToken = this._clearSelectionDelayToken;
            this._clearSelectionTimer = setTimeout(async () => {
                this._clearSelectionTimer = null;
                if (timerToken !== this._clearSelectionDelayToken) { return; }
                if (await this._isPointerOverAnyPopup()) { return; }
                if (timerToken !== this._clearSelectionDelayToken) { return; }
                this._clearSelection(passive);
            }, delay);
        } else {
            this._clearSelection(passive);
        }
    }

    _stopClearSelectionDelayed() {
        ++this._clearSelectionDelayToken;
        super._stopClearSelectionDelayed();
    }

    async _updateOptionsInternal() {
        await super._updateOptionsInternal();
        const selector = this._pageType === 'web' ? null : this._textScanner.excludeSelector;
        this._textScanner.excludeSelector = [GSM_YOMITAN_SCAN_DISABLE_SELECTOR, selector].filter(Boolean).join(',');
    }
}
