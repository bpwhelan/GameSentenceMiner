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

import {DisplayAnki as UpstreamDisplayAnki} from './display-anki.upstream.js';
import {GsmJitenGrading} from './gsm-jiten-grading.js';
import {prepareGsmPopupTooltips} from './gsm-popup-tooltips.js';

export class DisplayAnki extends UpstreamDisplayAnki {
    constructor(...args) {
        super(...args);
        this._gsmSelectedActionButton = null;
        this._gsmActionSelectionScope = 'entry';
        this._gsmControllerSelectionClass = 'gsm-controller-selected-action';
        this._gsmActionSelectionRetryTimer = null;
        this._gsmActionSelectionRetryCount = 0;
        this._gsmActionSelectionRetryMaxCount = 12;
    }

    prepare() {
        super.prepare();
        window.gsmTriggerAnkiAdd = (index = 0) => this._triggerGsmMining(index);
        window.addEventListener('message', this._onGsmPostMessage.bind(this));
        if (window !== window.top) {
            prepareGsmPopupTooltips();
            new GsmJitenGrading(this._display).prepare();
        }
    }

    _triggerGsmMining(cardFormatIndex) {
        try {
            this._hotkeySaveAnkiNoteForSelectedEntry(String(cardFormatIndex ?? 0));
        } catch (e) {
            console.log('[Yomitan] gsm-trigger-anki-add handler error:', e);
        }
    }

    _onGsmPostMessage(event) {
        try {
            const data = event?.data;
            if (typeof data !== 'object' || data === null) { return; }

            if (data.type === 'gsm-trigger-anki-add') {
                const idx = data.cardFormatIndex ?? 0;
                console.log('[Yomitan] postMessage gsm-trigger-anki-add received', idx);
                this._triggerGsmMining(idx);
                return;
            }

            if (data.type === 'gsm-yomitan-hotkey') {
                const hotkeyHandler = this._display?.hotkeyHandler;
                const key = (typeof data.key === 'string' || data.key === null) ? data.key : void 0;
                const modifiers = Array.isArray(data.modifiers) ? data.modifiers : null;
                if (hotkeyHandler && key !== void 0 && modifiers !== null) {
                    if (key === null) {
                        // eslint-disable-next-line no-underscore-dangle
                        const info = hotkeyHandler._hotkeys?.get(null);
                        if (typeof info !== 'undefined') {
                            // eslint-disable-next-line no-underscore-dangle
                            hotkeyHandler._invokeHandlers(modifiers, info, '');
                        }
                    } else {
                        hotkeyHandler.simulate(key, modifiers);
                    }
                }
                return;
            }

            if (data.type !== 'gsm-yomitan-control') { return; }
            this._handleGsmYomitanControl(data);
        } catch (e) {
            console.log('[Yomitan] postMessage handler error:', e);
        }
    }

    _handleGsmYomitanControl(data) {
        const action = data.action;
        switch (action) {
            case 'scroll':
                this._scrollGsmPopupContent(data.direction, data.step);
                break;
            case 'select-action':
                this._shiftGsmActionSelection(Number(data.direction) >= 0 ? 1 : -1);
                break;
            case 'reset-action-selection':
                this._resetGsmActionSelection();
                break;
            case 'confirm-action':
                this._activateGsmSelectedAction();
                break;
            case 'clear-action-selection':
                this._cancelGsmActionSelectionRetry();
                this._clearGsmActionSelection();
                this._gsmActionSelectionScope = 'entry';
                break;
            case 'next-entry':
                this._navigateGsmNextEntry();
                break;
            case 'previous-entry':
                this._navigateGsmPreviousEntry();
                break;
            default:
                break;
        }
    }

    _navigateGsmNextEntry() {
        if (this._display) {
            const index = this._gsmActionSelectionScope === 'jiten' ? 0 : this._display.selectedIndex + 1;
            // eslint-disable-next-line no-underscore-dangle
            this._display._focusEntry(index, 0, true);
            this._resetGsmActionSelection();
        }
    }

    _navigateGsmPreviousEntry() {
        if (this._display) {
            if (this._gsmActionSelectionScope === 'jiten') {
                const button = this._getGsmJitenButtons().find((node) => node.dataset.deck === 'neverForget');
                if (button !== undefined) { this._setGsmSelectedActionButton(button); }
                return;
            }
            if (this._display.selectedIndex === 0 && this._selectGsmJitenAction()) { return; }
            // eslint-disable-next-line no-underscore-dangle
            this._display._focusEntry(Math.max(0, this._display.selectedIndex - 1), 0, true);
            this._resetGsmActionSelection();
        }
    }

    _selectGsmJitenAction() {
        if (this._gsmActionSelectionScope === 'jiten') { return true; }
        const buttons = this._getGsmJitenButtons();
        if (buttons.length === 0) { return false; }
        if (this._display.selectedIndex !== 0) {
            // eslint-disable-next-line no-underscore-dangle
            this._display._focusEntry(0, 0, false);
        }
        this._cancelGsmActionSelectionRetry();
        this._gsmActionSelectionScope = 'jiten';
        this._setGsmSelectedActionButton(buttons[this._getGsmPreferredActionButtonIndex(buttons)]);
        return true;
    }

    _ensureGsmControllerStyle() {
        if (document.querySelector('#gsm-controller-style') !== null) { return; }
        const style = document.createElement('style');
        style.id = 'gsm-controller-style';
        style.textContent = `
            .${this._gsmControllerSelectionClass} {
                outline: 2px solid rgba(0, 255, 168, 0.95) !important;
                outline-offset: 2px !important;
                box-shadow: 0 0 0 2px rgba(0, 255, 168, 0.35) !important;
            }
        `;
        document.head.append(style);
    }

    _isGsmNodeVisible(node) {
        if (!(node instanceof HTMLElement)) { return false; }
        if (node.closest('[hidden]') !== null || node.matches(':disabled')) { return false; }
        if (node.getClientRects().length === 0) { return false; }
        const style = window.getComputedStyle(node);
        return style.display !== 'none' && style.visibility !== 'hidden';
    }

    _getGsmActionButtons() {
        if (this._gsmActionSelectionScope === 'jiten') { return this._getGsmJitenButtons(); }
        /** @type {HTMLElement[]} */
        const buttons = [];
        const currentEntry = document.querySelector('.entry-current');
        if (currentEntry !== null) {
            buttons.push(...currentEntry.querySelectorAll('.action-button'));
        } else {
            buttons.push(...document.querySelectorAll('.entry .action-button'));
        }
        buttons.push(...document.querySelectorAll('#popup-menus .popup-menu-item'));

        const uniqueButtons = [...new Set(buttons)]
            .filter((node) => this._isGsmNodeVisible(node));

        uniqueButtons.sort((a, b) => {
            const ar = a.getBoundingClientRect();
            const br = b.getBoundingClientRect();
            if (Math.abs(ar.top - br.top) > 4) {
                return ar.top - br.top;
            }
            return ar.left - br.left;
        });

        return uniqueButtons;
    }

    _getGsmJitenButtons() {
        const buttons = /** @type {NodeListOf<HTMLButtonElement>} */ (document.querySelectorAll('.gsm-jiten-bar .gsm-jiten-btn'));
        return [...buttons].filter((node) => this._isGsmNodeVisible(node));
    }

    _clearGsmActionSelection() {
        const nodes = document.querySelectorAll(`.${this._gsmControllerSelectionClass}`);
        for (const node of nodes) {
            node.classList.remove(this._gsmControllerSelectionClass);
        }
        this._gsmSelectedActionButton = null;
    }

    _setGsmSelectedActionButton(button) {
        this._ensureGsmControllerStyle();
        this._clearGsmActionSelection();
        button.classList.add(this._gsmControllerSelectionClass);
        this._gsmSelectedActionButton = button;
        button.scrollIntoView({block: 'nearest', inline: 'nearest'});
    }

    _cancelGsmActionSelectionRetry() {
        if (this._gsmActionSelectionRetryTimer !== null) {
            clearTimeout(this._gsmActionSelectionRetryTimer);
            this._gsmActionSelectionRetryTimer = null;
        }
        this._gsmActionSelectionRetryCount = 0;
    }

    _scheduleGsmActionSelectionRetry() {
        if (this._gsmActionSelectionRetryTimer !== null) { return; }
        if (this._gsmActionSelectionRetryCount >= this._gsmActionSelectionRetryMaxCount) { return; }

        this._gsmActionSelectionRetryTimer = window.setTimeout(() => {
            this._gsmActionSelectionRetryTimer = null;
            this._gsmActionSelectionRetryCount += 1;
            const success = this._resetGsmActionSelection(false);
            if (!success) {
                this._scheduleGsmActionSelectionRetry();
            }
        }, 40);
    }

    _resetGsmActionSelection(scheduleRetry = true) {
        if (scheduleRetry) {
            this._cancelGsmActionSelectionRetry();
        }

        this._gsmActionSelectionScope = 'entry';
        const buttons = this._getGsmActionButtons();
        if (buttons.length === 0) {
            this._clearGsmActionSelection();
            if (scheduleRetry) {
                this._scheduleGsmActionSelectionRetry();
            }
            return false;
        }
        const preferredIndex = this._getGsmPreferredActionButtonIndex(buttons);
        this._setGsmSelectedActionButton(buttons[preferredIndex]);
        this._cancelGsmActionSelectionRetry();
        return true;
    }

    _getGsmPreferredActionButtonIndex(buttons) {
        if (this._gsmActionSelectionScope === 'jiten') {
            return Math.max(0, buttons.findIndex((button) => button.dataset.kind === 'review' && button.dataset.rating === '3'));
        }
        for (let i = 0; i < buttons.length; ++i) {
            const button = buttons[i];
            if (button.dataset.action === 'save-note' && button.dataset.cardFormatIndex === '0') {
                return i;
            }
        }

        for (let i = 0; i < buttons.length; ++i) {
            const button = buttons[i];
            const title = typeof button.title === 'string' ? button.title : '';
            if (button.dataset.action === 'save-note' && /\bmine\b/i.test(title)) {
                return i;
            }
        }

        for (let i = 0; i < buttons.length; ++i) {
            const button = buttons[i];
            if (button.dataset.action === 'save-note') {
                return i;
            }
        }
        return 0;
    }

    _shiftGsmActionSelection(direction) {
        const buttons = this._getGsmActionButtons();
        // All grading buttons are temporarily disabled while a request is in
        // flight. Keep the selection until they become available again.
        if (buttons.length === 0) { return false; }

        let index = this._gsmSelectedActionButton === null ? -1 : buttons.indexOf(this._gsmSelectedActionButton);
        index = index < 0 || index >= buttons.length ?
            this._getGsmPreferredActionButtonIndex(buttons) :
            (index + direction + buttons.length) % buttons.length;

        this._setGsmSelectedActionButton(buttons[index]);
        return true;
    }

    _activateGsmSelectedAction() {
        const buttons = this._getGsmActionButtons();
        if (buttons.length === 0) { return false; }

        const selectedButton = this._gsmSelectedActionButton;
        if (selectedButton !== null && !buttons.includes(selectedButton)) {
            // Re-rendered or disabled controls must not redirect this confirm
            // to a different grade, state change, or mining action.
            if (!selectedButton.matches(':disabled')) {
                this._setGsmSelectedActionButton(buttons[this._getGsmPreferredActionButtonIndex(buttons)]);
            }
            return false;
        }
        const button = selectedButton ?? buttons[this._getGsmPreferredActionButtonIndex(buttons)];
        this._setGsmSelectedActionButton(button);

        const clickEvent = new MouseEvent('click', {
            bubbles: true,
            cancelable: true,
            view: window,
        });
        button.dispatchEvent(clickEvent);
        return true;
    }

    _scrollGsmPopupContent(direction, step) {
        const contentScroll = document.querySelector('#content-scroll');
        if (!(contentScroll instanceof HTMLElement)) { return; }
        const safeDirection = Number(direction) >= 0 ? 1 : -1;
        const safeStep = Math.max(30, Math.min(500, Number(step) || 110));
        if (safeDirection < 0 && contentScroll.scrollTop <= 0 && this._selectGsmJitenAction()) { return; }
        if (safeDirection > 0 && this._gsmActionSelectionScope === 'jiten') {
            this._resetGsmActionSelection();
        }
        contentScroll.scrollBy({top: safeDirection * safeStep, behavior: 'auto'});
    }

    _onOptionsUpdated(options) {
        super._onOptionsUpdated(options);
        if (!this._noteTags.includes('overlay')) this._noteTags.push('overlay');
    }

    _onContentClear() {
        super._onContentClear();
        this._cancelGsmActionSelectionRetry();
        this._clearGsmActionSelection();
        this._gsmActionSelectionScope = 'entry';
    }

    _getAddNoteRequirementsError(requirements, outputRequirements) {
        return super._getAddNoteRequirementsError(requirements, outputRequirements.filter(item => item.type !== 'screenshot'));
    }

    async _addNewAnkiNote(note, errors, ...args) {
        await super._addNewAnkiNote(note, errors, ...args);
        if (!errors.length) this._notifyMined();
    }

    async _updateAnkiNote(note, errors) {
        await super._updateAnkiNote(note, errors);
        if (note !== null && !errors.length) this._notifyMined();
    }

    _notifyMined() {
        window.dispatchEvent(new CustomEvent('gsm-anki-note-added'));
        if (window.top !== window) window.top.postMessage({type: 'gsm-anki-note-added'}, '*');
    }
}
