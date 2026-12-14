/*
 * Copyright (C) 2023-2026  Yomitan Authors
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

import {log} from '../../core/log.js';
import {generateId} from '../../core/utilities.js';
import {querySelectorNotNull} from '../../dom/query-selector.js';
import {
    buildInsidePopupProfileModifications,
    resolveInsidePopupProfilePlan,
} from '../../data/gsm-overlay-inside-popup-profile.js';
import {ScanInputsController} from './scan-inputs-controller.js';

export class GsmOverlayInsidePopupProfileController {
    /**
     * @param {import('./settings-controller.js').SettingsController} settingsController
     * @param {import('./modal-controller.js').ModalController} modalController
     */
    constructor(settingsController, modalController) {
        /** @type {import('./settings-controller.js').SettingsController} */
        this._settingsController = settingsController;
        /** @type {import('./modal-controller.js').ModalController} */
        this._modalController = modalController;
        /** @type {HTMLButtonElement} */
        this._openButton = querySelectorNotNull(document, '#gsm-overlay-inside-popup-profile-open-button');
        /** @type {HTMLElement} */
        this._statusElement = querySelectorNotNull(document, '#gsm-overlay-inside-popup-profile-status');
        /** @type {HTMLElement} */
        this._summaryElement = querySelectorNotNull(document, '#gsm-overlay-inside-popup-profile-summary');
        /** @type {HTMLElement} */
        this._changesList = querySelectorNotNull(document, '#gsm-overlay-inside-popup-profile-changes');
        /** @type {HTMLElement} */
        this._delayOption = querySelectorNotNull(document, '#gsm-overlay-inside-popup-delay-option');
        /** @type {HTMLElement} */
        this._delayLabel = querySelectorNotNull(document, '#gsm-overlay-inside-popup-delay-label');
        /** @type {HTMLInputElement} */
        this._delayCheckbox = querySelectorNotNull(document, '#gsm-overlay-inside-popup-delay-checkbox');
        /** @type {HTMLElement} */
        this._errorElement = querySelectorNotNull(document, '#gsm-overlay-inside-popup-profile-error');
        /** @type {HTMLButtonElement} */
        this._cancelButton = querySelectorNotNull(document, '#gsm-overlay-inside-popup-profile-cancel-button');
        /** @type {HTMLButtonElement} */
        this._applyButton = querySelectorNotNull(document, '#gsm-overlay-inside-popup-profile-apply-button');
        /** @type {boolean} */
        this._applying = false;
    }

    /** */
    prepare() {
        this._openButton.addEventListener('click', this._onOpenButtonClick.bind(this), false);
        this._cancelButton.addEventListener('click', this._onCancelButtonClick.bind(this), false);
        this._applyButton.addEventListener('click', this._onApplyButtonClick.bind(this), false);
    }

    // Private

    /**
     * @param {MouseEvent} e
     */
    _onOpenButtonClick(e) {
        e.preventDefault();
        void this._openModal();
    }

    /**
     * @param {MouseEvent} e
     */
    _onCancelButtonClick(e) {
        e.preventDefault();
        this._closeModal();
    }

    /**
     * @param {MouseEvent} e
     */
    _onApplyButtonClick(e) {
        e.preventDefault();
        void this._apply();
    }

    /** */
    async _openModal() {
        const optionsFull = await this._settingsController.getOptionsFull();
        const plan = resolveInsidePopupProfilePlan(optionsFull, this._settingsController.profileIndex);

        this._errorElement.hidden = true;
        this._errorElement.textContent = '';

        if (plan.mode === 'update') {
            this._summaryElement.textContent = `Update the existing "${plan.targetName}" profile from "${plan.sourceName}" so nested lookups inside popups require Shift.`;
            this._applyButton.textContent = 'Update Profile';
        } else {
            this._summaryElement.textContent = `Duplicate "${plan.sourceName}" into a new "${plan.targetName}" profile so nested lookups inside popups require Shift.`;
            this._applyButton.textContent = 'Create Profile';
        }

        const changes = [
            plan.mode === 'update' ?
                `Copy current settings from "${plan.sourceName}" into "${plan.targetName}".` :
                `Create profile "${plan.targetName}" as a copy of "${plan.sourceName}".`,
            'Set profile condition to Popup Level > 0.',
            'Require Shift for mouse scanning inside popups.',
            `Keep "${plan.sourceName}" as the main profile outside popups.`,
        ];
        this._changesList.textContent = '';
        for (const itemText of changes) {
            const li = document.createElement('li');
            li.textContent = itemText;
            this._changesList.appendChild(li);
        }

        this._delayCheckbox.checked = false;
        if (plan.sourceScanDelay !== 0) {
            this._delayLabel.textContent = `Also set Scan delay to 0 ms on "${plan.sourceName}"`;
            this._delayOption.hidden = false;
        } else {
            this._delayOption.hidden = true;
        }

        const modal = this._modalController.getModal('gsm-overlay-inside-popup-profile');
        if (modal !== null) {
            modal.setVisible(true);
        }
    }

    /** */
    async _apply() {
        if (this._applying) { return; }
        this._applying = true;
        this._applyButton.disabled = true;
        this._errorElement.hidden = true;
        this._errorElement.textContent = '';

        try {
            const optionsFull = await this._settingsController.getOptionsFull();
            const setSourceScanDelayToZero = !this._delayOption.hidden && this._delayCheckbox.checked;
            const {plan, modifications} = buildInsidePopupProfileModifications(
                optionsFull,
                this._settingsController.profileIndex,
                {
                    setSourceScanDelayToZero,
                    generateProfileId: () => generateId(16),
                    createDefaultMouseInput: ScanInputsController.createDefaultMouseInput,
                },
            );

            const results = await this._settingsController.modifyGlobalSettings(modifications);
            if (results.some((result) => Object.hasOwn(result, 'error'))) {
                for (const result of results) {
                    if (Object.hasOwn(result, 'error')) {
                        log.error(new Error(`Failed to create Inside Popup profile: ${JSON.stringify(result)}`));
                    }
                }
                this._errorElement.textContent = 'Could not save the Inside Popup profile. Check the console for details.';
                this._errorElement.hidden = false;
                return;
            }

            await this._settingsController.refresh();

            const actionVerb = plan.mode === 'update' ? 'Updated' : 'Created';
            const delayNote = setSourceScanDelayToZero && plan.sourceScanDelay !== 0 ?
                ` and set Scan delay to 0 ms on "${plan.sourceName}"` :
                '';
            this._statusElement.textContent = `${actionVerb} "${plan.targetName}" from "${plan.sourceName}" (Popup Level > 0 requires Shift)${delayNote}.`;
            this._statusElement.hidden = false;
            this._closeModal();
        } catch (e) {
            log.error(e);
            this._errorElement.textContent = 'Could not save the Inside Popup profile. Check the console for details.';
            this._errorElement.hidden = false;
        } finally {
            this._applying = false;
            this._applyButton.disabled = false;
        }
    }

    /** */
    _closeModal() {
        const modal = this._modalController.getModal('gsm-overlay-inside-popup-profile');
        if (modal !== null) {
            modal.setVisible(false);
        }
    }
}
