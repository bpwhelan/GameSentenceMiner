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

import {Application as UpstreamApplication} from './application.upstream.js';
import {API} from './comm/api.js';
import {CrossFrameAPI} from './comm/cross-frame-api.js';
import {WebExtension} from './extension/web-extension.js';
import {deferPromise} from './core/utilities.js';
import {log} from './core/log.js';

export class Application extends UpstreamApplication {
    static async main(waitForDom, start) {
        const initialize = application => {
            application._apiMap.set('applicationClosePopups', () => { application.triggerClosePopups(); return true; });
            return start(application);
        };
        const moduleUrl = new URL(import.meta.url);
        if (location.protocol !== moduleUrl.protocol || location.host === moduleUrl.host) {
            return super.main(waitForDom, initialize);
        }
        // The portable host serves Home and the dictionary on separate hosts with
        // the same scheme. Content scripts have no extension-owned media worker.
        const extension = new WebExtension();
        log.configure(extension.extensionName);
        const api = new API(extension, null, null);
        const ready = deferPromise();
        const onReady = message => { if (message.action === 'applicationBackendReady') ready.resolve(); };
        if (/owotan/i.test(chrome.runtime.getManifest().name)) {
            // OwOtan answers this request after startup. It no longer sends
            // the separate applicationBackendReady notification.
            await extension.sendMessagePromise({action: 'requestBackendReadySignal'});
        } else {
            chrome.runtime.onMessage.addListener(onReady);
            try {
                await extension.sendMessagePromise({action: 'requestBackendReadySignal'});
                await ready.promise;
            } finally { chrome.runtime.onMessage.removeListener(onReady); }
        }
        setInterval(() => { void api.heartbeat(); }, 20000);
        const {tabId, frameId} = await api.frameInformationGet();
        const crossFrame = new CrossFrameAPI(api, tabId, frameId);
        crossFrame.prepare();
        const application = new Application(api, crossFrame);
        application.prepare();
        if (waitForDom && document.readyState === 'loading') {
            await new Promise(resolve => document.addEventListener('DOMContentLoaded', resolve, {once: true}));
        }
        try { await initialize(application); } catch (error) { log.error(error); } finally { application.ready(); }
    }
}
