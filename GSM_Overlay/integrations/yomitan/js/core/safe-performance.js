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

import {safePerformance as upstream} from './safe-performance.upstream.js';

// The overlay can scan for hours. Retain a small diagnostic window per phase;
// dictionary media paths are unbounded and never belong in timeline keys.
const markCounts = new Map();
const measureCounts = new Map();
function record(counts, name, clear, callback) {
    if (name.startsWith('findMultiBulk:onGetAll:')) return;
    const count = counts.get(name) ?? 0;
    if (count === 64) clear.call(performance, name);
    counts.set(name, count === 64 ? 1 : count + 1);
    return callback();
}
export const safePerformance = {
    now: () => upstream.now(),
    mark: (name, options) => record(markCounts, name, performance.clearMarks, () => upstream.mark(name, options)),
    measure: (name, options, end) => record(measureCounts, name, performance.clearMeasures, () => upstream.measure(name, options, end)),
};
