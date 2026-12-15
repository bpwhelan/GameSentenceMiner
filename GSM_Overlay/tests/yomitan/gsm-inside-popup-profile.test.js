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

import fs from 'node:fs';
import path from 'node:path';
import {JSDOM} from 'jsdom';
import {afterEach, describe, expect, test, vi} from 'vitest';
import {
    applyShiftModifierToScanningInputs,
    buildInsidePopupProfileModifications,
    createInsidePopupConditionGroups,
    resolveInsidePopupProfilePlan,
} from '../../yomitan/js/data/gsm-overlay-inside-popup-profile.js';
import {createSchema as createYomitanSchema, normalizeContext as normalizeYomitanContext} from '../../yomitan/js/background/profile-conditions-util.js';
import {createSchema as createOwotanSchema, normalizeContext as normalizeOwotanContext} from '../../owotan/js/background/profile-conditions-util.js';

const overlayRoot = path.resolve(import.meta.dirname, '../..');

/**
 * @param {object} [overrides]
 */
function makeProfile(name, {conditionGroups = [], delay = 20, include = '', exclude = 'mouse0', extraInputs = []} = {}) {
    return {
        name,
        id: `id-${name.toLowerCase().replace(/\s+/g, '-')}`,
        conditionGroups,
        options: {
            general: {popupWidth: 600, popupHeight: 320, popupTheme: 'dark'},
            scanning: {
                delay,
                inputs: [
                    {
                        include,
                        exclude,
                        types: {mouse: true, touch: false, pen: false},
                        options: {searchTerms: true, searchKanji: true},
                    },
                    {
                        include: '',
                        exclude: '',
                        types: {mouse: false, touch: true, pen: true},
                        options: {searchTerms: true, searchKanji: true},
                    },
                    ...extraInputs,
                ],
            },
            dictionaries: [{name: 'JMdict', enabled: true}],
        },
    };
}

describe('GSM Inside Popup Shift profile helper', () => {
    test('duplicates the current profile with Popup Level > 0 and Shift scan modifier', () => {
        const optionsFull = {
            profileCurrent: 0,
            profiles: [makeProfile('Default', {delay: 0, include: ''})],
        };

        const {plan, modifications} = buildInsidePopupProfileModifications(optionsFull, 0, {
            generateProfileId: () => 'fixed-id-1234',
        });

        expect(plan).toEqual({
            mode: 'create',
            sourceIndex: 0,
            sourceName: 'Default',
            sourceScanDelay: 0,
            targetIndex: 1,
            targetName: 'Inside Popup',
        });
        expect(modifications).toHaveLength(1);
        expect(modifications[0].action).toBe('splice');
        expect(modifications[0].path).toBe('profiles');
        expect(modifications[0].start).toBe(1);
        expect(modifications[0].deleteCount).toBe(0);

        const created = modifications[0].items[0];
        expect(created.name).toBe('Inside Popup');
        expect(created.id).toBe('fixed-id-1234');
        expect(created.conditionGroups).toEqual([{
            conditions: [{type: 'popupLevel', operator: 'greaterThan', value: '0'}],
        }]);
        expect(created.options.general).toEqual(optionsFull.profiles[0].options.general);
        expect(created.options.dictionaries).toEqual(optionsFull.profiles[0].options.dictionaries);
        expect(created.options.scanning.inputs[0].include).toBe('shift');
        expect(created.options.scanning.inputs[1].include).toBe('');
        // Original profile must not be mutated.
        expect(optionsFull.profiles[0].options.scanning.inputs[0].include).toBe('');
    });

    test('generated condition matches popup depth > 0 and rejects depth 0 in both Yomitan and OwOtan', () => {
        const conditionGroups = createInsidePopupConditionGroups();
        for (const [createSchema, normalizeContext] of [
            [createYomitanSchema, normalizeYomitanContext],
            [createOwotanSchema, normalizeOwotanContext],
        ]) {
            const schema = createSchema(conditionGroups);
            expect(schema.isValid(normalizeContext({depth: 0, url: 'http://gsm.localhost/'}))).toBe(false);
            expect(schema.isValid(normalizeContext({depth: 1, url: 'http://gsm.localhost/'}))).toBe(true);
            expect(schema.isValid(normalizeContext({depth: 2, url: 'http://gsm.localhost/'}))).toBe(true);
        }
    });

    test('updates an existing Popup Level > 0 profile from the main profile without creating duplicates', () => {
        const mainProfile = makeProfile('Default', {delay: 20, include: ''});
        mainProfile.options.general.popupWidth = 720;
        const existingInsidePopup = makeProfile('Inside Popup', {
            conditionGroups: createInsidePopupConditionGroups(),
            delay: 50,
            include: 'shift',
        });
        const optionsFull = {
            profileCurrent: 0,
            profiles: [mainProfile, existingInsidePopup],
        };

        // Even if the user currently has Inside Popup selected in the settings dropdown,
        // source resolves back to Default instead of overwriting from Inside Popup.
        const {plan, modifications} = buildInsidePopupProfileModifications(optionsFull, 1, {
            setSourceScanDelayToZero: true,
        });

        expect(plan.mode).toBe('update');
        expect(plan.sourceIndex).toBe(0);
        expect(plan.targetIndex).toBe(1);
        expect(modifications).toHaveLength(3);
        expect(modifications[0]).toMatchObject({action: 'set', path: 'profiles[1].options'});
        expect(modifications[0].value.general.popupWidth).toBe(720);
        expect(modifications[0].value.scanning.inputs[0].include).toBe('shift');
        expect(modifications[1]).toEqual({
            action: 'set',
            path: 'profiles[1].conditionGroups',
            value: createInsidePopupConditionGroups(),
        });
        expect(modifications[2]).toEqual({
            action: 'set',
            path: 'profiles[0].options.scanning.delay',
            value: 0,
        });
    });

    test('does not overwrite an unrelated profile named Inside Popup with different conditions', () => {
        const optionsFull = {
            profileCurrent: 0,
            profiles: [
                makeProfile('Default'),
                makeProfile('Inside Popup', {
                    conditionGroups: [{conditions: [{type: 'url', operator: 'matchDomain', value: 'example.com'}]}],
                }),
            ],
        };

        const plan = resolveInsidePopupProfilePlan(optionsFull, 0);
        expect(plan.mode).toBe('create');
        expect(plan.targetName).toBe('Inside Popup (2)');
        expect(plan.targetIndex).toBe(2);
    });

    test('hardens bare-hover extra mouse inputs and handles profiles with no mouse inputs', () => {
        const withExtraHover = applyShiftModifierToScanningInputs([
            {include: 'alt', exclude: 'mouse0', types: {mouse: true, touch: false, pen: false}, options: {}},
            {include: '', exclude: '', types: {mouse: true, touch: false, pen: false}, options: {}},
            {include: 'mouse2', exclude: '', types: {mouse: true, touch: false, pen: false}, options: {}},
        ]);
        expect(withExtraHover[0].include).toBe('shift');
        expect(withExtraHover[1].include).toBe('shift');
        expect(withExtraHover[2].include).toBe('mouse2');

        const touchOnly = applyShiftModifierToScanningInputs([
            {include: '', exclude: '', types: {mouse: false, touch: true, pen: false}, options: {}},
        ]);
        expect(touchOnly).toHaveLength(2);
        expect(touchOnly[1].types.mouse).toBe(true);
        expect(touchOnly[1].include).toBe('shift');
        expect(touchOnly[1].exclude).toBe('mouse0');
    });
});

describe.each(['yomitan', 'owotan'])('%s settings bundle integration', (reader) => {
    /** @type {JSDOM|null} */
    let dom = null;

    afterEach(() => {
        dom?.window.close();
        dom = null;
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    test('includes the button next to Review Recommendations and wires the modal workflow', async () => {
        const settingsHtml = fs.readFileSync(path.join(overlayRoot, reader, 'settings.html'), 'utf8');
        const modalsHtml = fs.readFileSync(path.join(overlayRoot, reader, 'templates-modals.html'), 'utf8');
        expect(settingsHtml).toContain('id="gsm-overlay-recommended-settings-open-button"');
        expect(settingsHtml).toContain('id="gsm-overlay-inside-popup-profile-open-button"');
        expect(modalsHtml).toContain('id="gsm-overlay-inside-popup-profile-modal"');

        const modalDom = new JSDOM(modalsHtml);
        const sharedTemplate = modalDom.window.document.getElementById('shared-modals-template');
        const modalMarkup = sharedTemplate?.innerHTML ?? '';
        modalDom.window.close();

        dom = new JSDOM(`<!DOCTYPE html><body>${settingsHtml}${modalMarkup}</body>`);
        vi.stubGlobal('window', dom.window);
        vi.stubGlobal('document', dom.window.document);

        const openButton = dom.window.document.getElementById('gsm-overlay-inside-popup-profile-open-button');
        const reviewButton = dom.window.document.getElementById('gsm-overlay-recommended-settings-open-button');
        expect(openButton?.closest('.settings-item-button-group')).toBe(reviewButton?.closest('.settings-item-button-group'));

        const {GsmOverlayInsidePopupProfileController} = await import(
            `../../${reader}/js/pages/settings/gsm-overlay-inside-popup-profile-controller.js`
        );

        const optionsFull = {
            profileCurrent: 0,
            profiles: [makeProfile('Default', {delay: 20, include: ''})],
        };
        const modal = {visible: false, setVisible(v) { this.visible = v; }};
        const settingsController = {
            profileIndex: 0,
            getOptionsFull: vi.fn(async () => optionsFull),
            modifyGlobalSettings: vi.fn(async () => [{result: undefined}]),
            refresh: vi.fn(async () => {}),
        };
        const modalController = {
            getModal: vi.fn((name) => (name === 'gsm-overlay-inside-popup-profile' ? modal : null)),
        };

        const controller = new GsmOverlayInsidePopupProfileController(settingsController, modalController);
        controller.prepare();

        openButton.click();
        await vi.waitFor(() => expect(modal.visible).toBe(true));

        const delayOption = dom.window.document.getElementById('gsm-overlay-inside-popup-delay-option');
        const delayCheckbox = /** @type {HTMLInputElement} */ (dom.window.document.getElementById('gsm-overlay-inside-popup-delay-checkbox'));
        const applyButton = dom.window.document.getElementById('gsm-overlay-inside-popup-profile-apply-button');
        const statusElement = dom.window.document.getElementById('gsm-overlay-inside-popup-profile-status');

        expect(delayOption?.hidden).toBe(false);
        expect(delayCheckbox.checked).toBe(false);
        expect(applyButton?.textContent).toBe('Create Profile');

        applyButton.click();
        await vi.waitFor(() => expect(modal.visible).toBe(false));

        expect(settingsController.modifyGlobalSettings).toHaveBeenCalledTimes(1);
        const [modifications] = settingsController.modifyGlobalSettings.mock.calls[0];
        expect(modifications).toHaveLength(1);
        expect(modifications[0].action).toBe('splice');
        expect(modifications[0].items[0].name).toBe('Inside Popup');
        expect(modifications[0].items[0].conditionGroups).toEqual(createInsidePopupConditionGroups());
        expect(modifications[0].items[0].options.scanning.inputs[0].include).toBe('shift');
        expect(settingsController.refresh).toHaveBeenCalledTimes(1);
        expect(statusElement?.hidden).toBe(false);
        expect(statusElement?.textContent).toContain('Created "Inside Popup" from "Default"');
    });
});
