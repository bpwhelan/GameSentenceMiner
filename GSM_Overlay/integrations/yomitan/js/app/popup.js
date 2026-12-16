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

import {Popup as UpstreamPopup} from './popup.upstream.js';
import {log} from '../core/log.js';
import {safePerformance} from '../core/safe-performance.js';

export class Popup extends UpstreamPopup {
    constructor(...args) {
        super(...args);
        this._showContentToken = 0;
        this._frame.style.setProperty('visibility', 'hidden', 'important');
    }

    hide(changeFocus) {
        ++this._showContentToken;
        super.hide(changeFocus);
    }

    async showContent(details, displayDetails) {
        if (this._optionsContext === null) { throw new Error('Options not assigned'); }

        const token = ++this._showContentToken;
        const {optionsContext, sourceRects, writingMode} = details;
        if (optionsContext !== null) {
            await this._setOptionsContextIfDifferent(optionsContext);
        }
        if (token !== this._showContentToken) { return; }

        // If there's already a timer running on the same popup from a previous lookup, reset it
        this.stopHideDelayed();

        await this._show(sourceRects, writingMode, token);
        if (token !== this._showContentToken) { return; }

        if (displayDetails !== null) {
            safePerformance.mark('invokeDisplaySetContent:start');
            void this._invokeSafe('displaySetContent', {details: displayDetails});
            if (displayDetails.focus === true && document.hasFocus()) {
                try {
                    this._frame.focus({preventScroll: true});
                } catch {
                    try { this._frame.focus(); } catch {}
                }
            }
        }
    }

    forwardGsmHotkey(key, modifiers) {
        let target = this;
        while (target._child !== null && typeof target._child.isVisibleSync === 'function' && target._child.isVisibleSync()) {
            target = target._child;
        }
        const contentWindow = target._frame?.contentWindow;
        if (!contentWindow) { return false; }
        contentWindow.postMessage({type: 'gsm-yomitan-hotkey', key, modifiers}, target._targetOrigin);
        return true;
    }

    async _show(sourceRects, writingMode, token) {
        const injected = await this._inject();
        if (!injected || token !== this._showContentToken) { return; }

        const viewport = this._getViewport(this._scaleRelativeToVisualViewport);
        let {left, top, width, height, after, below} = this._getPosition(sourceRects, writingMode, viewport);

        if (this._displayModeIsFullWidth) {
            left = viewport.left;
            width = viewport.right - viewport.left;

            const sourceRect = this._getBoundingSourceRect(this._convertSourceRectsCoordinateSpace(sourceRects));
            const overflowAbove = (sourceRect.top - height) < viewport.top;
            const overflowBelow = (sourceRect.bottom + height) > viewport.bottom;

            switch (this._fullWidthPosition) {
                case 'top':
                    // Default to top, unless there is overflow, then set to bottom.
                    top = overflowAbove ? viewport.bottom - height : viewport.top;
                    below = overflowAbove;
                    break;
                case 'bottom':
                    // Default to bottom, unless there is overflow below, then move to top.
                    top = overflowBelow ? viewport.top : viewport.bottom - height;
                    // If overflowBelow, remove top border, otherwise remove bottom.
                    below = !overflowBelow;
                    break;
                case 'above-cursor':
                    break;
            }
        }

        const frame = this._frame;
        frame.dataset.popupDisplayMode = this._displayMode;
        frame.dataset.after = `${after}`;
        frame.dataset.below = `${below}`;
        frame.style.left = `${left}px`;
        frame.style.top = `${top}px`;
        this._setFrameSize(width, height);

        this._setVisible(true);
        if (this._child !== null) {
            this._child.hide(true);
        }
    }

    _onVisibleChange({value}) {
        if (this._visibleValue === value) return;
        super._onVisibleChange({value});
        window.dispatchEvent(new CustomEvent(value ? 'yomitan-popup-shown' : 'yomitan-popup-hidden'));
    }

    async _setOptionsContext(optionsContext) {
        await super._setOptionsContext(optionsContext);
        this._useSecureFrameUrl = false;
        this._useShadowDom = false;
        if (document.documentElement.hasAttribute('data-gsm-preload-dictionary-popup') && this._depth === 0 &&
            window === window.top && this._injectPromise === null && (await this._application.api.optionsGet(optionsContext)).general.enable) {
            void this._inject().catch(error => log.error(error));
        }
    }
}
