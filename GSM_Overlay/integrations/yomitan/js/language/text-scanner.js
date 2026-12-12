/*
 * Copyright (C) 2023-2026  Yomitan Authors
 * Copyright (C) 2019-2022  Yomichan Authors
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

import {TextScanner as UpstreamTextScanner} from './text-scanner.upstream.js';
import {ThemeController} from '../app/theme-controller.js';
import {log} from '../core/log.js';
import {safePerformance} from '../core/safe-performance.js';
import {getActiveModifiers, getActiveModifiersAndButtons} from '../dom/document-util.js';
import {TextSourceElement} from '../dom/text-source-element.js';

const SCAN_RESOLUTION_EXCLUDED_LANGUAGES = new Set(['ja', 'zh', 'yue', 'ko']);
const KEYBOARD_MODIFIER_SET = new Set(['alt', 'ctrl', 'meta', 'shift']);
const GSM_GAMEPAD_NAVIGATION_EVENT_TYPE = 'gsm-gamepad-navigation-active';
const GSM_FEED_TEXT_SELECTOR = '[data-gsm-reader-scan]';

export class TextScanner extends UpstreamTextScanner {
    constructor(details) {
        super(details);
        this._pendingMouseMove = null;
        this._searchRevision = 0;
        this._gsmGamepadNavigationActive = false;
        this._gsmMagpiePopupMouseCaptured = null;
        this._gsmNoMatchingInputLogTime = 0;
    }

    setEnabled(enabled) {
        if (!enabled) this.clearMousePosition();
        super.setEnabled(enabled);
    }

    setOptions(options) {
        super.setOptions({...options, selectText: false, layoutAwareScan: false,
            sentenceParsingOptions: options.sentenceParsingOptions && {...options.sentenceParsingOptions, terminationCharacterMode: 'newlines'}});
    }

    clearSelection() {
        if (this.canClearSelection) this._cancelPendingScan();
        super.clearSelection();
    }

    clearMousePosition() {
        this._cancelPendingScan();
        super.clearMousePosition();
    }

    _cancelPendingScan() {
        this._scanTimerClear();
        this._pendingMouseMove = null;
        ++this._searchRevision;
    }

    search(...args) {
        this._pendingMouseMove = null;
        return super.search(...args);
    }

    async searchAtPoint(x, y, inputDetail) {
        const inputInfo = this._createInputInfo(null, 'mouse', 'click', false, [], [], inputDetail);
        await this._searchAt(x, y, inputInfo);
    }

    async searchAtTextSource(textSource, inputDetail) {
        this._scanTimerClear();
        this._pendingMouseMove = null;
        const inputInfo = this._createInputInfo(null, 'mouse', 'click', false, [], [], inputDetail);
        await this._search(textSource, this._searchTerms, this._searchKanji, inputInfo);
    }

    _isGsmGamepadDebugEnabled() {
        if (typeof document !== 'undefined') {
            const {documentElement} = document;
            if (documentElement !== null && documentElement.dataset.gsmGamepadDebug === 'true') {
                return true;
            }
        }
        return typeof window !== 'undefined' && window.gsmGamepadDebug === true;
    }

    _setGsmGamepadNavigationActive(active, source) {
        const nextActive = active === true;
        if (this._gsmGamepadNavigationActive === nextActive) { return; }
        this._gsmGamepadNavigationActive = nextActive;
        if (nextActive) { this.clearMousePosition(); }
        console.info(`[GSM][TextScanner] controller navigation ${nextActive ? 'ON' : 'OFF'} (${source})`);
    }

    _syncGsmGamepadNavigationActiveFromDom() {
        let nextActive = false;
        if (typeof document !== 'undefined') {
            const {documentElement} = document;
            if (documentElement !== null && documentElement.dataset.gsmGamepadNavigationActive === 'true') {
                nextActive = true;
            }
        }
        if (!nextActive && typeof window !== 'undefined' && window.gsmGamepadNavigationActive === true) {
            nextActive = true;
        }
        this._setGsmGamepadNavigationActive(nextActive, 'dom');
        return this._gsmGamepadNavigationActive;
    }

    _onGsmGamepadNavigationMessage(event) {
        const data = event?.data;
        if (typeof data !== 'object' || data === null) { return; }
        if (data.type !== GSM_GAMEPAD_NAVIGATION_EVENT_TYPE) { return; }
        this._setGsmGamepadNavigationActive(data.active === true, 'postMessage');
    }

    _onGsmGamepadNavigationEvent(event) {
        const detail = /** @type {{active?: boolean}|undefined} */ (event instanceof CustomEvent ? event.detail : void 0);
        this._setGsmGamepadNavigationActive(detail?.active === true, 'custom-event');
    }

    _isKeyboardModifier(modifier) {
        return KEYBOARD_MODIFIER_SET.has(modifier);
    }

    _areGsmScanModifiersDisabled() {
        return this._syncGsmGamepadNavigationActiveFromDom();
    }

    _isGsmGamepadNavigationActive() {
        if (this._gsmGamepadNavigationActive === true) { return true; }
        return typeof document !== 'undefined' && document.documentElement?.dataset?.gsmGamepadNavigationActive === 'true';
    }

    _getEffectiveInputModifiers(event) {
        const modifiers = getActiveModifiersAndButtons(event);
        const modifierKeys = getActiveModifiers(event);
        if (!this._areGsmScanModifiersDisabled()) {
            return {modifiers, modifierKeys};
        }

        return {
            modifiers: modifiers.filter((modifier) => !this._isKeyboardModifier(modifier)),
            modifierKeys: [],
        };
    }

    _isGsmMagpiePopupMouseSuppressed() {
        if (typeof window === 'undefined' || window === window.top) { return false; }
        // New Electron popup frames wait for the root's state reply. Their
        // extension origin prevents reading the overlay DOM directly.
        return this._gsmMagpiePopupMouseCaptured ?? /Electron\//.test(navigator.userAgent);
    }

    _onGsmMagpiePointerState(event) {
        if (event.source !== window.top) { return; }
        const data = /** @type {{type?: unknown, captured?: unknown}|null} */ (event.data);
        if (data?.type !== 'gsm-magpie-pointer-state' || typeof data.captured !== 'boolean') { return; }
        this._gsmMagpiePopupMouseCaptured = data.captured;
        if (data.captured) {
            this.clearMousePosition();
        }
    }

    _requestGsmMagpiePointerState() {
        if (typeof window === 'undefined' || window === window.top) { return; }
        this._eventListeners.addEventListener(window, 'message', this._onGsmMagpiePointerState.bind(this));
        window.top?.postMessage({type: 'gsm-magpie-pointer-state-request'}, '*');
        // Non-overlay Electron pages may also embed Yomitan. A missing bridge
        // should not permanently disable their ordinary popup scanning.
        setTimeout(() => {
            if (this._gsmMagpiePopupMouseCaptured === null) { this._gsmMagpiePopupMouseCaptured = false; }
        }, 1000);
    }

    _getGsmGamepadStateEventListeners() {
        if (typeof window === 'undefined') { return []; }
        return [
            [window, 'message', this._onGsmGamepadNavigationMessage.bind(this), false],
            [window, GSM_GAMEPAD_NAVIGATION_EVENT_TYPE, this._onGsmGamepadNavigationEvent.bind(this), false],
        ];
    }

    _getGsmHomeReadingModifier(x, y) {
        if (typeof document === 'undefined') { return null; }
        const target = document.elementFromPoint(x, y)?.closest(GSM_FEED_TEXT_SELECTOR);
        return target ? (target.getAttribute('data-gsm-reader-scan') || 'shift') : null;
    }

    _isGsmHomeReadingPoint(x, y) {
        return this._getGsmHomeReadingModifier(x, y) !== null;
    }

    async _search(textSource, searchTerms, searchKanji, inputInfo, showEmpty = false, disallowExpandStartOffset = false) {
        const revision = ++this._searchRevision;
        try {
            safePerformance.mark('scanner:_search:start');
            const isAltText = textSource instanceof TextSourceElement;
            // Selection hotkeys, clicks, pen and touch can bypass mouse input matching.
            const scope = globalThis.document?.documentElement?.dataset?.gsmReaderScope;
            if (typeof scope !== 'undefined') {
                const node = isAltText ? textSource.element : textSource.range.commonAncestorContainer;
                const element = node instanceof Element ? node : node.parentElement;
                if (scope !== 'feed' || !element?.isConnected || !element.closest(GSM_FEED_TEXT_SELECTOR)) { return; }
            }
            if (inputInfo.pointerType === 'touch') {
                if (isAltText) {
                    return;
                }
                const {imposterSourceElement, rangeStartOffset} = textSource;
                if (imposterSourceElement instanceof HTMLTextAreaElement || imposterSourceElement instanceof HTMLInputElement) {
                    const isFocused = imposterSourceElement === document.activeElement;
                    if (!isFocused || imposterSourceElement.selectionStart !== rangeStartOffset) {
                        return;
                    }
                }
            }

            const inputInfoDetail = inputInfo.detail;
            const selectionRestoreInfo = (
                (typeof inputInfoDetail === 'object' && inputInfoDetail !== null && inputInfoDetail.restoreSelection) ?
                (this._inputInfoCurrent === null ? this._createSelectionRestoreInfo() : null) :
                null
            );

            if (this._scanResolution === 'word' && !disallowExpandStartOffset &&
            (this._language === null || !SCAN_RESOLUTION_EXCLUDED_LANGUAGES.has(this._language))) {
                // Move the start offset to the beginning of the word
                textSource.setStartOffset(this._scanLength, this._layoutAwareScan, true);
            }

            if (this._textSourceCurrent !== null && this._textSourceCurrent.hasSameStart(textSource)) {
                return;
            }

            const getSearchContextPromise = this._getSearchContext();
            const getSearchContextResult = getSearchContextPromise instanceof Promise ? await getSearchContextPromise : getSearchContextPromise;
            if (revision !== this._searchRevision || (inputInfo.eventType === 'mouseMove' && this._pendingMouseMove !== null)) { return; }
            const {detail} = getSearchContextResult;
            const optionsContext = this._createOptionsContextForInput(getSearchContextResult.optionsContext, inputInfo);

            /** @type {?import('dictionary').DictionaryEntry[]} */
            let dictionaryEntries = null;
            /** @type {?import('display').HistoryStateSentence} */
            let sentence = null;
            /** @type {'terms'|'kanji'} */
            let type = 'terms';
            const result = await this._findDictionaryEntries(textSource, searchTerms, searchKanji, optionsContext);
            // Do not paint a word the mouse has left while its lookup was running.
            // The latest ready pointer scan runs as soon as this one releases the slot.
            if (revision !== this._searchRevision || (inputInfo.eventType === 'mouseMove' && this._pendingMouseMove !== null)) { return; }
            if (result !== null) {
                ({dictionaryEntries, sentence, type} = result);
            } else if (showEmpty || (textSource !== null && isAltText && await this._isTextLookupWorthy(textSource.content))) {
                // Shows a "No results found" message
                dictionaryEntries = [];
                sentence = {text: '', offset: 0};
            }
            if (revision !== this._searchRevision || (inputInfo.eventType === 'mouseMove' && this._pendingMouseMove !== null)) { return; }

            if (dictionaryEntries !== null && sentence !== null) {
                this._inputInfoCurrent = inputInfo;
                this.setCurrentTextSource(textSource);
                this._selectionRestoreInfo = selectionRestoreInfo;

                /** @type {ThemeController} */
                this._themeController = new ThemeController(document.documentElement);
                const pageTheme = this._themeController.computeSiteTheme();

                this.trigger('searchSuccess', {
                    type,
                    dictionaryEntries,
                    sentence,
                    inputInfo,
                    textSource,
                    optionsContext,
                    detail,
                    pageTheme,
                });
            } else {
                this._triggerSearchEmpty(inputInfo);
            }
            safePerformance.mark('scanner:_search:end');
            safePerformance.measure('scanner:_search', 'scanner:_search:start', 'scanner:_search:end');
        } catch (error) {
            this.trigger('searchError', {
                error: error instanceof Error ? error : new Error(`A search error occurred: ${error}`),
                textSource,
                inputInfo,
            });
        }
    }

    _modifierKeySet(activeModifiers) {
        const point = this._lastMouseMove;
        const modifier = point && this._getGsmHomeReadingModifier(point.clientX, point.clientY);
        return modifier ? activeModifiers.includes(modifier) : super._modifierKeySet(activeModifiers);
    }

    _onKeyDown(e) {
        const point = this._lastMouseMove;
        if (!this._scanWithoutMousemove && (point === null || !this._isGsmHomeReadingPoint(point.clientX, point.clientY))) { return; }
        const {modifierKeys: modifiers} = this._getEffectiveInputModifiers(e);
        if (this._lastMouseMove !== null && modifiers.length > 0 && this._modifierKeySet(modifiers)) {
            if (this._inputtingText()) { return; }
            const syntheticMousePointerEvent = new PointerEvent(this._lastMouseMove.type, {
                screenX: this._lastMouseMove.screenX,
                screenY: this._lastMouseMove.screenY,
                clientX: this._lastMouseMove.clientX,
                clientY: this._lastMouseMove.clientY,
                ctrlKey: modifiers.includes('ctrl'),
                shiftKey: modifiers.includes('shift'),
                altKey: modifiers.includes('alt'),
                metaKey: modifiers.includes('meta'),
                button: this._lastMouseMove.button,
                buttons: this._lastMouseMove.buttons,
                relatedTarget: this._lastMouseMove.relatedTarget,
            });
            this._onMousePointerMove(syntheticMousePointerEvent);
        }
    }

    _onMouseOut() {
        // Popup placement and native mouse forwarding can emit exits while a
        // direct controller lookup is pending. They do not cancel that lookup.
        if (this._isGsmGamepadNavigationActive()) { return; }
        this._scanTimerClear();
        this.clearMousePosition();
    }

    _onSearchClick(e) {
        const preventNextClickScan = this._preventNextClickScan;
        this._preventNextClickScan = false;
        if (this._preventNextClickScanTimer !== null) {
            clearTimeout(this._preventNextClickScanTimer);
            this._preventNextClickScanTimer = null;
        }

        if (preventNextClickScan) { return; }

        const {modifiers, modifierKeys} = this._getEffectiveInputModifiers(e);
        const inputInfo = this._createInputInfo(null, 'mouse', 'click', false, modifiers, modifierKeys);
        void this._searchAt(e.clientX, e.clientY, inputInfo);
    }

    _onMousePointerMove(e) {
        // The controller owns the source selection until navigation ends.
        // An empty hover scan here would dismiss its newly opened popup.
        if (this._isGsmGamepadNavigationActive()) { return; }
        this._pendingMouseMove = null;
        this._scanTimerClear();
        if (this._isGsmMagpiePopupMouseSuppressed()) {
            this.clearMousePosition();
            return;
        }
        this._lastMouseMove = e;

        const inputInfo = this._getMatchingInputGroupFromEvent('mouse', 'mouseMove', e);
        if (inputInfo === null) { ++this._searchRevision; return; }

        void this._searchAtFromMouseMove(e.clientX, e.clientY, inputInfo);
    }

    _hookEvents() {
        this._syncGsmGamepadNavigationActiveFromDom();
        const capture = true;
        /** @type {import('event-listener-collection').AddEventListenerArgs[]} */
        const eventListenerInfos = [];
        eventListenerInfos.push(...this._getClickEventListeners(capture));
        if (!this._searchOnClickOnly) {
            eventListenerInfos.push(...this._getPointerEventListeners(capture));
            // Home can opt in after this scanner is attached (React mounts later).
            // _onKeyDown still honors scanWithoutMousemove everywhere else.
            eventListenerInfos.push(...this._getKeyboardEventListeners(capture));
        }
        if (this._searchOnClick) {
            eventListenerInfos.push(...this._getSearchOnClickEventListeners(capture));
        }

        eventListenerInfos.push(this._getSelectionChangeCheckUserSelectionListener());
        eventListenerInfos.push(...this._getGsmGamepadStateEventListeners());

        for (const args of eventListenerInfos) {
            this._eventListeners.addEventListener(...args);
        }
        this._requestGsmMagpiePointerState();
    }

    async _searchAt(x, y, inputInfo) {
        if (this._pendingLookup) { return; }
        const revision = this._searchRevision;

        try {
            safePerformance.mark('scanner:_searchAt:start');
            const sourceInput = inputInfo.input;
            let searchTerms = this._searchTerms;
            let searchKanji = this._searchKanji;
            if (sourceInput !== null) {
                if (searchTerms && !sourceInput.searchTerms) { searchTerms = false; }
                if (searchKanji && !sourceInput.searchKanji) { searchKanji = false; }
            }

            this._pendingLookup = true;
            this._scanTimerClear();

            if (typeof this._ignorePoint === 'function' && await this._ignorePoint(x, y)) {
                return;
            }
            if (revision !== this._searchRevision || this._pendingMouseMove !== null) { return; }

            const textSource = this._textSourceGenerator.getRangeFromPoint(x, y, {
                deepContentScan: this._deepContentScan,
                normalizeCssZoom: this._normalizeCssZoom,
                language: this._language,
                browser: this._browser,
            });
            if (textSource !== null) {
                try {
                    this._isMouseOverText = true;
                    await this._search(textSource, searchTerms, searchKanji, inputInfo);
                } finally {
                    textSource.cleanup();
                }
            } else {
                this._isMouseOverText = false;
                this._triggerSearchEmpty(inputInfo);
            }
            safePerformance.mark('scanner:_searchAt:end');
            safePerformance.measure('scanner:_searchAt', 'scanner:_searchAt:start', 'scanner:_searchAt:end');
        } catch (e) {
            log.error(e);
        } finally {
            this._pendingLookup = false;
            const pending = this._pendingMouseMove;
            this._pendingMouseMove = null;
            if (pending !== null) { void this._searchAt(pending.x, pending.y, pending.inputInfo); }
        }
    }

    async _searchAtFromMouseMove(x, y, inputInfo) {
        if (this._isGsmGamepadNavigationActive() || this._isGsmMagpiePopupMouseSuppressed()) { return; }

        if (inputInfo.passive && this._delay > 0 && !await this._scanTimerWait()) {
            // Aborted
            return;
        }

        if (!this._isGsmGamepadNavigationActive() && !this._isGsmMagpiePopupMouseSuppressed()) {
            if (this._pendingLookup) {
                this._pendingMouseMove = {x, y, inputInfo};
                return;
            }
            await this._searchAt(x, y, inputInfo);
        }
    }

    _getMatchingInputGroupFromEvent(pointerType, eventType, event) {
        const {modifiers, modifierKeys} = this._getEffectiveInputModifiers(event);
        if (pointerType === 'mouse') {
            const pointer = /** @type {PointerEvent} */ (event);
            const scope = globalThis.document?.documentElement?.dataset?.gsmReaderScope;
            if (scope === 'disabled') { return null; }
            const scanModifier = this._getGsmHomeReadingModifier(pointer.clientX, pointer.clientY);
            if (scanModifier !== null) {
                // Home owns its gesture; never rewrite the shared overlay profile.
                let matched = false;
                switch (scanModifier) {
                    case 'none':
                        matched = true;
                        break;
                    case 'ctrl':
                        matched = pointer.ctrlKey;
                        break;
                    case 'alt':
                        matched = pointer.altKey;
                        break;
                    case 'meta':
                        matched = pointer.metaKey;
                        break;
                    case 'shift':
                    default:
                        matched = pointer.shiftKey;
                        break;
                }
                return (
                    matched && pointer.buttons === 0 ?
                    this._createInputInfo(null, pointerType, eventType, scanModifier === 'none', modifiers, modifierKeys) :
                    null
                );
            }
            if (scope === 'feed') { return null; }
        }
        return this._getMatchingInputGroup(pointerType, eventType, modifiers, modifierKeys);
    }

    _getMatchingInputGroup(pointerType, eventType, modifiers, modifierKeys) {
        let fallbackIndex = -1;
        const modifiersSet = new Set(modifiers);
        const keyboardModifiersDisabled = this._areGsmScanModifiersDisabled();
        for (let i = 0, ii = this._inputs.length; i < ii; ++i) {
            const input = this._inputs[i];
            const {include, exclude, types} = input;
            const include2 = (
                keyboardModifiersDisabled ?
                include.filter((modifier) => !this._isKeyboardModifier(modifier)) :
                include
            );
            const exclude2 = (
                keyboardModifiersDisabled ?
                exclude.filter((modifier) => !this._isKeyboardModifier(modifier)) :
                exclude
            );
            if (!types.has(pointerType)) { continue; }
            if (this._setHasAll(modifiersSet, include2) && (exclude2.length === 0 || !this._setHasAll(modifiersSet, exclude2))) {
                if (include2.length > 0) {
                    return this._createInputInfo(input, pointerType, eventType, false, modifiers, modifierKeys);
                } else if (fallbackIndex < 0) {
                    fallbackIndex = i;
                }
            }
        }

        if (fallbackIndex < 0 && keyboardModifiersDisabled && this._isGsmGamepadDebugEnabled()) {
            const now = Date.now();
            if ((now - this._gsmNoMatchingInputLogTime) > 750) {
                this._gsmNoMatchingInputLogTime = now;
                console.debug('[GSM][TextScanner] no matching input while controller mode active', {pointerType, eventType, modifiers, modifierKeys});
            }
        }

        return (
            fallbackIndex >= 0 ?
            this._createInputInfo(this._inputs[fallbackIndex], pointerType, eventType, true, modifiers, modifierKeys) :
            null
        );
    }
}
