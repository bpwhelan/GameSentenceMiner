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

import {OptionsUtil as UpstreamOptionsUtil} from './options-util.upstream.js';
import {getGsmOverlayRecommendationPackIdsSuppressedOnFreshInstall} from './gsm-overlay-recommended-settings.js';

export class OptionsUtil extends UpstreamOptionsUtil {
    getDefault() {
        const options = super.getDefault();
        const recommendations = options.global.gsmOverlayRecommendations;
        recommendations.freshInstallSuppressedPackIds = getGsmOverlayRecommendationPackIdsSuppressedOnFreshInstall();
        return options;
    }

    async _updateVersion76(options) {
        for (const {options: profile} of options.profiles) {
            Object.assign(profile.general, {useSecurePopupFrameUrl: false, usePopupShadowDom: false,
                popupTheme: 'dark', popupOuterTheme: 'dark'});
        }
        return super._updateVersion76(options);
    }
}
