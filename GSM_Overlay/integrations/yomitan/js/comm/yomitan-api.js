/*
 * Copyright (C) 2025-2026  Yomitan Authors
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

import {YomitanApi as UpstreamYomitanApi} from './yomitan-api.upstream.js';


export class YomitanApi extends UpstreamYomitanApi {
    async invokeBridgeAction(action, body = {}) {
        if (typeof action !== 'string' || !action) throw new Error('Invalid Yomitan API action');
        if (typeof body === 'string') body = JSON.parse(body || '{}');
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid request body');
        if (action === 'dictionaryMedia' && !Array.isArray(body.targets)) throw new Error('Expected an array of dictionary media targets');
        // Run upstream's native-message dispatcher with a reply port local to this
        // request. Concurrent bridge calls never replace the real native port.
        const request = Object.create(this);
        let reply;
        request._port = {postMessage: response => { reply = response; }};
        await request._onMessage({action, params: {}, body: JSON.stringify(body)});
        if (!reply) throw new Error('Yomitan did not answer ' + action);
        if (reply.responseStatusCode >= 500) throw new Error('Yomitan failed to process ' + action);
        return {data: reply.data, responseStatusCode: reply.responseStatusCode};
    }
}
