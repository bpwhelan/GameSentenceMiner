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

export const INSIDE_POPUP_PROFILE_DEFAULT_NAME = 'Inside Popup';

/**
 * @typedef {object} InsidePopupProfilePlan
 * @property {'create'|'update'} mode
 * @property {number} sourceIndex
 * @property {string} sourceName
 * @property {number} sourceScanDelay
 * @property {number} targetIndex
 * @property {string} targetName
 */

/**
 * @returns {import('settings').ProfileConditionGroup[]}
 */
export function createInsidePopupConditionGroups() {
    return [{
        conditions: [{
            type: 'popupLevel',
            operator: 'greaterThan',
            value: '0',
        }],
    }];
}

/**
 * @param {import('settings').ProfileConditionGroup[]|undefined} conditionGroups
 * @returns {boolean}
 */
export function isInsidePopupConditionGroups(conditionGroups) {
    if (!Array.isArray(conditionGroups) || conditionGroups.length !== 1) {
        return false;
    }
    const {conditions} = conditionGroups[0];
    if (!Array.isArray(conditions) || conditions.length !== 1) {
        return false;
    }
    const {type, operator, value} = conditions[0];
    if (type !== 'popupLevel') {
        return false;
    }
    const numericValue = Number.parseFloat(String(value));
    if (!Number.isFinite(numericValue)) {
        return false;
    }
    return (
        (operator === 'greaterThan' && numericValue === 0) ||
        (operator === 'greaterThanOrEqual' && numericValue === 1)
    );
}

/**
 * @param {import('settings').Profile[]} profiles
 * @returns {number}
 */
export function findInsidePopupProfileIndex(profiles) {
    for (let i = 0, ii = profiles.length; i < ii; ++i) {
        if (isInsidePopupConditionGroups(profiles[i].conditionGroups)) {
            return i;
        }
    }
    return -1;
}

/**
 * @param {string} baseName
 * @param {import('settings').Profile[]} profiles
 * @returns {string}
 */
export function createUniqueProfileName(baseName, profiles) {
    const existingNames = new Set(profiles.map(({name}) => name));
    if (!existingNames.has(baseName)) {
        return baseName;
    }
    for (let i = 2; i <= 100; ++i) {
        const candidate = `${baseName} (${i})`;
        if (!existingNames.has(candidate)) {
            return candidate;
        }
    }
    return `${baseName} (${profiles.length + 1})`;
}

/**
 * @param {import('settings').Options} optionsFull
 * @param {number} selectedProfileIndex
 * @returns {InsidePopupProfilePlan}
 */
export function resolveInsidePopupProfilePlan(optionsFull, selectedProfileIndex) {
    const {profiles, profileCurrent} = optionsFull;
    if (!Array.isArray(profiles) || profiles.length === 0) {
        throw new Error('No profiles are available to duplicate.');
    }

    const existingIndex = findInsidePopupProfileIndex(profiles);
    let sourceIndex = (
        selectedProfileIndex >= 0 && selectedProfileIndex < profiles.length ?
        selectedProfileIndex :
        (profileCurrent >= 0 && profileCurrent < profiles.length ? profileCurrent : 0)
    );

    if (sourceIndex === existingIndex) {
        if (profileCurrent >= 0 && profileCurrent < profiles.length && profileCurrent !== existingIndex) {
            sourceIndex = profileCurrent;
        } else {
            const fallbackIndex = profiles.findIndex((profile, index) => (
                index !== existingIndex && !isInsidePopupConditionGroups(profile.conditionGroups)
            ));
            if (fallbackIndex >= 0) {
                sourceIndex = fallbackIndex;
            }
        }
    }

    const sourceProfile = profiles[sourceIndex];
    const sourceScanDelay = typeof sourceProfile.options?.scanning?.delay === 'number' ?
        sourceProfile.options.scanning.delay :
        0;

    if (existingIndex >= 0 && existingIndex !== sourceIndex) {
        return {
            mode: 'update',
            sourceIndex,
            sourceName: sourceProfile.name,
            sourceScanDelay,
            targetIndex: existingIndex,
            targetName: profiles[existingIndex].name,
        };
    }

    return {
        mode: 'create',
        sourceIndex,
        sourceName: sourceProfile.name,
        sourceScanDelay,
        targetIndex: profiles.length,
        targetName: createUniqueProfileName(INSIDE_POPUP_PROFILE_DEFAULT_NAME, profiles),
    };
}

/**
 * @param {string} include
 * @param {string} exclude
 * @returns {import('settings').ScanningInput}
 */
function createFallbackMouseInput(include, exclude) {
    return {
        include,
        exclude,
        types: {mouse: true, touch: false, pen: false},
        options: {
            showAdvanced: false,
            searchTerms: true,
            searchKanji: true,
            scanOnTouchTap: true,
            scanOnTouchMove: false,
            scanOnTouchPress: false,
            scanOnTouchRelease: false,
            scanOnPenMove: true,
            scanOnPenHover: false,
            scanOnPenReleaseHover: false,
            scanOnPenPress: true,
            scanOnPenRelease: false,
            preventTouchScrolling: true,
            preventPenScrolling: true,
            minimumTouchTime: 0,
        },
    };
}

/**
 * @param {string} value
 * @returns {string[]}
 */
function splitInputValue(value) {
    if (typeof value !== 'string') { return []; }
    return value.split(/[,;\s]+/).map((part) => part.trim().toLowerCase()).filter((part) => part.length > 0);
}

/**
 * @param {string} input
 * @returns {boolean}
 */
function isMouseInput(input) {
    return /^mouse\d+$/.test(input);
}

/**
 * @param {import('settings').ScanningInput[]} inputs
 * @returns {number}
 */
function getIndexOfMainScanInput(inputs) {
    for (let i = 0, ii = inputs.length; i < ii; ++i) {
        const {include, exclude, types} = inputs[i];
        if (!types?.mouse) { continue; }
        const includeValues = splitInputValue(include);
        const excludeValues = splitInputValue(exclude);
        if (
            (
                includeValues.length === 0 ||
                (includeValues.length === 1 && !isMouseInput(includeValues[0]))
            ) &&
            excludeValues.length === 1 &&
            excludeValues[0] === 'mouse0'
        ) {
            return i;
        }
    }
    return -1;
}

/**
 * Updates mouse scanning inputs on a duplicated profile so popup-level lookups require Shift.
 * @param {import('settings').ScanningInput[]} inputs
 * @param {(include: string, exclude: string) => import('settings').ScanningInput} [createDefaultMouseInput]
 * @returns {import('settings').ScanningInput[]}
 */
export function applyShiftModifierToScanningInputs(inputs, createDefaultMouseInput = createFallbackMouseInput) {
    const nextInputs = Array.isArray(inputs) ? structuredClone(inputs) : [];
    const mainIndex = getIndexOfMainScanInput(nextInputs);
    let updatedMouseInput = false;

    if (mainIndex >= 0) {
        nextInputs[mainIndex].include = 'shift';
        updatedMouseInput = true;
    }

    for (let i = 0, ii = nextInputs.length; i < ii; ++i) {
        if (i === mainIndex) { continue; }
        const input = nextInputs[i];
        if (!input?.types?.mouse) { continue; }
        if (splitInputValue(input.include).length === 0) {
            input.include = 'shift';
            updatedMouseInput = true;
        }
    }

    if (!updatedMouseInput) {
        const hasShiftMouseInput = nextInputs.some((input) => (
            input?.types?.mouse === true && splitInputValue(input.include).includes('shift')
        ));
        if (!hasShiftMouseInput) {
            nextInputs.push(createDefaultMouseInput('shift', 'mouse0'));
        }
    }

    return nextInputs;
}

/**
 * @param {import('settings').Options} optionsFull
 * @param {number} selectedProfileIndex
 * @param {object} [params]
 * @param {boolean} [params.setSourceScanDelayToZero]
 * @param {() => string} [params.generateProfileId]
 * @param {(include: string, exclude: string) => import('settings').ScanningInput} [params.createDefaultMouseInput]
 * @returns {{plan: InsidePopupProfilePlan, modifications: import('settings-modifications').Modification[]}}
 */
export function buildInsidePopupProfileModifications(
    optionsFull,
    selectedProfileIndex,
    {
        setSourceScanDelayToZero = false,
        generateProfileId = () => `inside-popup-${Date.now().toString(16)}`,
        createDefaultMouseInput = createFallbackMouseInput,
    } = {},
) {
    const plan = resolveInsidePopupProfilePlan(optionsFull, selectedProfileIndex);
    const sourceProfile = optionsFull.profiles[plan.sourceIndex];
    const clonedOptions = structuredClone(sourceProfile.options);
    clonedOptions.scanning.inputs = applyShiftModifierToScanningInputs(
        clonedOptions.scanning.inputs,
        createDefaultMouseInput,
    );

    const conditionGroups = createInsidePopupConditionGroups();

    /** @type {import('settings-modifications').Modification[]} */
    const modifications = [];
    if (plan.mode === 'update') {
        modifications.push(
            {
                action: 'set',
                path: `profiles[${plan.targetIndex}].options`,
                value: clonedOptions,
            },
            {
                action: 'set',
                path: `profiles[${plan.targetIndex}].conditionGroups`,
                value: conditionGroups,
            },
        );
    } else {
        const newProfile = {
            name: plan.targetName,
            id: generateProfileId(),
            conditionGroups,
            options: clonedOptions,
        };
        modifications.push({
            action: 'splice',
            path: 'profiles',
            start: plan.targetIndex,
            deleteCount: 0,
            items: [newProfile],
        });
    }

    if (setSourceScanDelayToZero && plan.sourceScanDelay !== 0) {
        modifications.push({
            action: 'set',
            path: `profiles[${plan.sourceIndex}].options.scanning.delay`,
            value: 0,
        });
    }

    return {plan, modifications};
}
