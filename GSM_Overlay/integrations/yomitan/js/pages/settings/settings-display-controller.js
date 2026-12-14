/*
 * Copyright (C) 2023-2026  Yomitan Authors
 * Copyright (C) 2020-2022  Yomichan Authors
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

import {SettingsDisplayController as UpstreamSettingsDisplayController} from './settings-display-controller.upstream.js';
import {GsmOverlayInsidePopupProfileController} from './gsm-overlay-inside-popup-profile-controller.js';
import {GsmOverlayRecommendedSettingsController} from './gsm-overlay-recommended-settings-controller.js';

export class SettingsDisplayController extends UpstreamSettingsDisplayController {
    async prepare() {
        await super.prepare();
        if (document.getElementById('gsm-overlay-inside-popup-profile-open-button')) {
            new GsmOverlayInsidePopupProfileController(this._settingsController, this._modalController).prepare();
        }
        if (document.getElementById('gsm-overlay-recommended-settings-open-button')) {
            await new GsmOverlayRecommendedSettingsController(this._settingsController, this._modalController).prepare();
        }
    }
}
