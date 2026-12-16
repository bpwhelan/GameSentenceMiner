function readSearchBootstrapState(search) {
    const urlParams = new URLSearchParams(search);
    return {
        query: urlParams.get('q') || '',
        useTokenized: urlParams.get('use_tokenized') === 'true',
        fromDate: urlParams.get('from_date') || '',
        toDate: urlParams.get('to_date') || '',
    };
}

function applySearchBootstrapState(app, bootstrapState, tokenizationEnabled) {
    if (bootstrapState.query) {
        app.searchInput.value = bootstrapState.query;
    }
    if (bootstrapState.fromDate && app.fromDateFilter) {
        app.fromDateFilter.value = bootstrapState.fromDate;
    }
    if (bootstrapState.toDate && app.toDateFilter) {
        app.toDateFilter.value = bootstrapState.toDate;
    }

    if (!bootstrapState.useTokenized || !tokenizationEnabled) {
        return;
    }

    app.useTokenized = true;
    if (app.wordSearchToggle) {
        app.wordSearchToggle.checked = true;
    }
    app.updateLastSeenSortOptions(true);
}

const MAX_SEARCH_RESULT_TEXT_LENGTH = 4000;

function truncateSearchResultText(value, wasTruncated = false) {
    const text = typeof value === 'string' ? value : String(value ?? '');
    const truncated = wasTruncated || text.length > MAX_SEARCH_RESULT_TEXT_LENGTH;
    return {
        text: text.slice(0, MAX_SEARCH_RESULT_TEXT_LENGTH),
        truncated,
    };
}

const KANJI_RE = /[\u3005\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u{20000}-\u{2a6df}]/u;
const KANA_RE = /[\u3041-\u3096\u309d-\u309e\u30a1-\u30f6\u30fd-\u30fe\uff66-\uff9f]/;
const KATAKANA_RE = /[\u30a1-\u30f6\u30fd-\u30fe\uff66-\uff9f]/;
const SOKUON_CONSONANTS = new Set('bcdfghjkpqrstvwxz'.split(''));
const VOWELS_OR_Y = new Set(['a', 'i', 'u', 'e', 'o', 'y']);
const MAX_ALIGNMENT_DP_CELLS = 250000;
const ALIGN_INF = 0x3fffffff;
const ALIGN_MISMATCH_COST = 1000;

const ROMAJI_MAP = new Map([
    // 4-char
    ['ltsu', 'っ'], ['xtsu', 'っ'],
    // 3-char
    ['kya', 'きゃ'], ['kyi', 'きぃ'], ['kyu', 'きゅ'], ['kye', 'きぇ'], ['kyo', 'きょ'],
    ['gya', 'ぎゃ'], ['gyi', 'ぎぃ'], ['gyu', 'ぎゅ'], ['gye', 'ぎぇ'], ['gyo', 'ぎょ'],
    ['sha', 'しゃ'], ['shi', 'し'], ['shu', 'しゅ'], ['she', 'しぇ'], ['sho', 'しょ'],
    ['sya', 'しゃ'], ['syi', 'しぃ'], ['syu', 'しゅ'], ['sye', 'しぇ'], ['syo', 'しょ'],
    ['zya', 'じゃ'], ['zyi', 'じぃ'], ['zyu', 'じゅ'], ['zye', 'じぇ'], ['zyo', 'じょ'],
    ['jya', 'じゃ'], ['jyi', 'じぃ'], ['jyu', 'じゅ'], ['jye', 'じぇ'], ['jyo', 'じょ'],
    ['cha', 'ちゃ'], ['chi', 'ち'], ['chu', 'ちゅ'], ['che', 'ちぇ'], ['cho', 'ちょ'],
    ['cya', 'ちゃ'], ['cyi', 'ちぃ'], ['cyu', 'ちゅ'], ['cye', 'ちぇ'], ['cyo', 'ちょ'],
    ['tya', 'ちゃ'], ['tyi', 'ちぃ'], ['tyu', 'ちゅ'], ['tye', 'ちぇ'], ['tyo', 'ちょ'],
    ['dya', 'ぢゃ'], ['dyi', 'ぢぃ'], ['dyu', 'ぢゅ'], ['dye', 'ぢぇ'], ['dyo', 'ぢょ'],
    ['tsu', 'つ'], ['tsa', 'つぁ'], ['tsi', 'つぃ'], ['tse', 'つぇ'], ['tso', 'つぉ'],
    ['tha', 'てゃ'], ['thi', 'てぃ'], ['thu', 'てゅ'], ['the', 'てぇ'], ['tho', 'てょ'],
    ['dha', 'でゃ'], ['dhi', 'でぃ'], ['dhu', 'でゅ'], ['dhe', 'でぇ'], ['dho', 'でょ'],
    ['twa', 'とぁ'], ['twi', 'とぃ'], ['twu', 'とぅ'], ['twe', 'とぇ'], ['two', 'とぉ'],
    ['dwa', 'どぁ'], ['dwi', 'どぃ'], ['dwu', 'どぅ'], ['dwe', 'どぇ'], ['dwo', 'どぉ'],
    ['nya', 'にゃ'], ['nyi', 'にぃ'], ['nyu', 'にゅ'], ['nye', 'にぇ'], ['nyo', 'にょ'],
    ['hya', 'ひゃ'], ['hyi', 'ひぃ'], ['hyu', 'ひゅ'], ['hye', 'ひぇ'], ['hyo', 'ひょ'],
    ['bya', 'びゃ'], ['byi', 'びぃ'], ['byu', 'びゅ'], ['bye', 'びぇ'], ['byo', 'びょ'],
    ['pya', 'ぴゃ'], ['pyi', 'ぴぃ'], ['pyu', 'ぴゅ'], ['pye', 'ぴぇ'], ['pyo', 'ぴょ'],
    ['mya', 'みゃ'], ['myi', 'みぃ'], ['myu', 'みゅ'], ['mye', 'みぇ'], ['myo', 'みょ'],
    ['rya', 'りゃ'], ['ryi', 'りぃ'], ['ryu', 'りゅ'], ['rye', 'りぇ'], ['ryo', 'りょ'],
    ['fya', 'ふゃ'], ['fyi', 'ふぃ'], ['fyu', 'ふゅ'], ['fye', 'ふぇ'], ['fyo', 'ふょ'],
    ['vya', 'ゔゃ'], ['vyi', 'ゔぃ'], ['vyu', 'ゔゅ'], ['vye', 'ゔぇ'], ['vyo', 'ゔょ'],
    ['kwa', 'くぁ'], ['kwi', 'くぃ'], ['kwu', 'くぅ'], ['kwe', 'くぇ'], ['kwo', 'くぉ'],
    ['gwa', 'ぐぁ'], ['gwi', 'ぐぃ'], ['gwu', 'ぐぅ'], ['gwe', 'ぐぇ'], ['gwo', 'ぐぉ'],
    ['wha', 'うぁ'], ['whi', 'うぃ'], ['whu', 'う'], ['whe', 'うぇ'], ['who', 'うぉ'],
    ['lya', 'ゃ'], ['lyi', 'ぃ'], ['lyu', 'ゅ'], ['lye', 'ぇ'], ['lyo', 'ょ'],
    ['xya', 'ゃ'], ['xyi', 'ぃ'], ['xyu', 'ゅ'], ['xye', 'ぇ'], ['xyo', 'ょ'],
    ['ltu', 'っ'], ['xtu', 'っ'], ['lwa', 'ゎ'], ['xwa', 'ゎ'], ['lka', 'ヵ'], ['xka', 'ヵ'], ['lke', 'ヶ'], ['xke', 'ヶ'],
    // 2-char
    ['ka', 'か'], ['ki', 'き'], ['ku', 'く'], ['ke', 'け'], ['ko', 'こ'],
    ['ga', 'が'], ['gi', 'ぎ'], ['gu', 'ぐ'], ['ge', 'げ'], ['go', 'ご'],
    ['sa', 'さ'], ['si', 'し'], ['su', 'す'], ['se', 'せ'], ['so', 'そ'],
    ['za', 'ざ'], ['zi', 'じ'], ['zu', 'ず'], ['ze', 'ぜ'], ['zo', 'ぞ'],
    ['ta', 'た'], ['ti', 'ち'], ['tu', 'つ'], ['te', 'て'], ['to', 'と'],
    ['da', 'だ'], ['di', 'ぢ'], ['du', 'づ'], ['de', 'で'], ['do', 'ど'],
    ['na', 'な'], ['ni', 'に'], ['nu', 'ぬ'], ['ne', 'ね'], ['no', 'の'],
    ['ha', 'は'], ['hi', 'ひ'], ['fu', 'ふ'], ['hu', 'ふ'], ['he', 'へ'], ['ho', 'ほ'],
    ['fa', 'ふぁ'], ['fi', 'ふぃ'], ['fe', 'ふぇ'], ['fo', 'ふぉ'],
    ['ba', 'ば'], ['bi', 'び'], ['bu', 'ぶ'], ['be', 'べ'], ['bo', 'ぼ'],
    ['pa', 'ぱ'], ['pi', 'ぴ'], ['pu', 'ぷ'], ['pe', 'ぺ'], ['po', 'ぽ'],
    ['ma', 'ま'], ['mi', 'み'], ['mu', 'む'], ['me', 'め'], ['mo', 'も'],
    ['ya', 'や'], ['yu', 'ゆ'], ['yo', 'よ'], ['ye', 'いぇ'],
    ['ra', 'ら'], ['ri', 'り'], ['ru', 'る'], ['re', 'れ'], ['ro', 'ろ'],
    ['wa', 'わ'], ['wi', 'うぃ'], ['wu', 'う'], ['we', 'うぇ'], ['wo', 'を'],
    ['ja', 'じゃ'], ['ji', 'じ'], ['ju', 'じゅ'], ['je', 'じぇ'], ['jo', 'じょ'],
    ['va', 'ゔぁ'], ['vi', 'ゔぃ'], ['vu', 'ゔ'], ['ve', 'ゔぇ'], ['vo', 'ゔぉ'],
    ['la', 'ぁ'], ['li', 'ぃ'], ['lu', 'ぅ'], ['le', 'ぇ'], ['lo', 'ぉ'],
    ['xa', 'ぁ'], ['xi', 'ぃ'], ['xu', 'ぅ'], ['xe', 'ぇ'], ['xo', 'ぉ'],
    ['ca', 'か'], ['cu', 'く'], ['co', 'こ'], ['ci', 'し'], ['ce', 'せ'],
    ['qa', 'くぁ'], ['qi', 'くぃ'], ['qu', 'く'], ['qe', 'くぇ'], ['qo', 'くぉ'],
    ['xn', 'ん'],
    // 1-char vowels
    ['a', 'あ'], ['i', 'い'], ['u', 'う'], ['e', 'え'], ['o', 'お'],
]);

function escapeSearchHtml(unsafe) {
    if (typeof escapeHtml === 'function') {
        return escapeHtml(unsafe);
    }
    return String(unsafe == null ? '' : unsafe)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

function katakanaToHiragana(text) {
    const nfkc = KATAKANA_RE.test(text) ? text.normalize('NFKC') : text;
    let out = '';
    for (let i = 0; i < nfkc.length; i++) {
        const code = nfkc.charCodeAt(i);
        if ((code >= 0x30a1 && code <= 0x30f6) || code === 0x30fd || code === 0x30fe) {
            out += String.fromCharCode(code - 0x60);
        } else {
            out += nfkc[i];
        }
    }
    return out;
}

function normalizeForRomaji(input) {
    const hira = katakanaToHiragana(input.normalize('NFKC'));
    let out = '';
    for (let i = 0; i < hira.length; i++) {
        const ch = hira[i];
        switch (ch) {
            case 'ā': case 'Ā': out += 'aa'; break;
            case 'ī': case 'Ī': out += 'ii'; break;
            case 'ū': case 'Ū': out += 'uu'; break;
            case 'ē': case 'Ē': out += 'ee'; break;
            case 'ō': case 'Ō': out += 'ou'; break;
            default:
                out += ch >= 'A' && ch <= 'Z' ? ch.toLowerCase() : ch;
        }
    }
    return out;
}

function convertToHiraganaStrict(input, stripWhitespace = true) {
    const s = normalizeForRomaji(input);
    let out = '';
    let i = 0;
    let lastWasKana = false;

    while (i < s.length) {
        const ch = s[i];
        if (/\s/.test(ch)) {
            if (!stripWhitespace) out += ch;
            i++;
            continue;
        }
        if (ch === '-' && lastWasKana) {
            out += 'ー';
            i++;
            continue;
        }
        if (ch >= 'a' && ch <= 'z') {
            if (s.startsWith("n'", i)) {
                out += 'ん';
                lastWasKana = true;
                i += 2;
                continue;
            }
            if (s.startsWith('nn', i)) {
                out += 'ん';
                lastWasKana = true;
                const after = s[i + 2];
                i += after && VOWELS_OR_Y.has(after) ? 1 : 2;
                continue;
            }
            if (s.startsWith('tch', i)) {
                out += 'っ';
                lastWasKana = true;
                i += 1;
                continue;
            }

            let matched = false;
            for (let len = Math.min(4, s.length - i); len >= 1; len--) {
                const kana = ROMAJI_MAP.get(s.slice(i, i + len));
                if (kana !== undefined) {
                    out += kana;
                    lastWasKana = true;
                    i += len;
                    matched = true;
                    break;
                }
            }
            if (matched) continue;

            const next = s[i + 1];
            if (SOKUON_CONSONANTS.has(ch) && next === ch) {
                out += 'っ';
                lastWasKana = true;
                i += 1;
                continue;
            }
            if (ch === 'm' && (next === 'b' || next === 'p' || next === 'm')) {
                out += 'ん';
                lastWasKana = true;
                i += 1;
                continue;
            }
            if (ch === 'n' && (!next || !VOWELS_OR_Y.has(next))) {
                out += 'ん';
                lastWasKana = true;
                i += 1;
                continue;
            }
            return null;
        }

        out += ch;
        const code = ch.charCodeAt(0);
        lastWasKana = (code >= 0x3041 && code <= 0x3096) || code === 0x309d || code === 0x309e || code === 0x30fc;
        i++;
    }

    return out;
}

function parseJapaneseQuery(query) {
    const raw = typeof query === 'string' ? query.trim() : '';
    const rawLower = raw.toLocaleLowerCase();
    if (!raw) {
        return { raw, rawLower, readingHiragana: null, preservedHiragana: null };
    }
    const hasKanji = KANJI_RE.test(raw);
    const preserved = convertToHiraganaStrict(raw, false);
    const compact = convertToHiraganaStrict(raw, true);
    const readingHiragana = !hasKanji && compact && KANA_RE.test(compact) ? compact : null;
    const preservedHiragana = preserved && preserved !== raw ? preserved : null;
    return { raw, rawLower, readingHiragana, preservedHiragana };
}

function mergeHighlightRanges(ranges) {
    if (ranges.length === 0) return [];
    const valid = ranges.filter(r => r.end > r.start);
    if (valid.length <= 1) return valid;
    valid.sort((a, b) => a.start - b.start || a.end - b.end);
    const merged = [{ start: valid[0].start, end: valid[0].end }];
    for (let i = 1; i < valid.length; i++) {
        const cur = merged[merged.length - 1];
        const next = valid[i];
        if (next.start <= cur.end) {
            if (next.end > cur.end) cur.end = next.end;
        } else {
            merged.push({ start: next.start, end: next.end });
        }
    }
    return merged;
}

function collectRawMatches(lineText, needle, caseSensitive, out) {
    if (!needle) return;
    if (caseSensitive) {
        let from = 0;
        while (from <= lineText.length - needle.length) {
            const idx = lineText.indexOf(needle, from);
            if (idx < 0) break;
            out.push({ start: idx, end: idx + needle.length });
            from = idx + needle.length;
        }
        return;
    }

    const rawLower = needle.toLocaleLowerCase();
    const lowered = lineText.toLocaleLowerCase();
    if (lowered.length === lineText.length) {
        let from = 0;
        while (from <= lowered.length - rawLower.length) {
            const idx = lowered.indexOf(rawLower, from);
            if (idx < 0) break;
            out.push({ start: idx, end: idx + rawLower.length });
            from = idx + rawLower.length;
        }
        return;
    }

    let mapped = '';
    const starts = [];
    const ends = [];
    let i = 0;
    while (i < lineText.length) {
        const cp = lineText.codePointAt(i);
        const len = cp > 0xffff ? 2 : 1;
        const lowerPiece = lineText.slice(i, i + len).toLocaleLowerCase();
        mapped += lowerPiece;
        for (let k = 0; k < lowerPiece.length; k++) {
            starts.push(i);
            ends.push(i + len);
        }
        i += len;
    }
    let from = 0;
    while (from <= mapped.length - rawLower.length) {
        const idx = mapped.indexOf(rawLower, from);
        if (idx < 0) break;
        out.push({ start: starts[idx], end: ends[idx + rawLower.length - 1] });
        from = idx + rawLower.length;
    }
}

function normalizeUnitsWithMap(text) {
    const units = [];
    let i = 0;
    while (i < text.length) {
        const cp = text.codePointAt(i);
        let unitLen = cp > 0xffff ? 2 : 1;
        if (i + unitLen < text.length) {
            const next = text.charCodeAt(i + unitLen);
            if (
                (cp >= 0xff66 && cp <= 0xff9d && (next === 0xff9e || next === 0xff9f)) ||
                next === 0x3099 ||
                next === 0x309a
            ) {
                unitLen += 1;
            }
        }
        const rawUnit = text.slice(i, i + unitLen);
        if (KANJI_RE.test(rawUnit)) {
            units.push({ ch: rawUnit, start: i, end: i + unitLen, isKanji: true, isSpace: false });
        } else if (/^\s+$/.test(rawUnit)) {
            units.push({ ch: rawUnit, start: i, end: i + unitLen, isKanji: false, isSpace: true });
        } else {
            const normalized = katakanaToHiragana(rawUnit.normalize('NFKC'));
            let p = 0;
            while (p < normalized.length) {
                const ncp = normalized.codePointAt(p);
                const nlen = ncp > 0xffff ? 2 : 1;
                const piece = normalized.slice(p, p + nlen);
                units.push({
                    ch: piece,
                    start: i,
                    end: i + unitLen,
                    isKanji: false,
                    isSpace: /\s/.test(piece),
                });
                p += nlen;
            }
        }
        i += unitLen;
    }
    return units;
}

function collectNormalizedMatches(units, needle, stripSpaces, out) {
    if (!needle) return;
    let str = '';
    const starts = [];
    const ends = [];
    for (let i = 0; i < units.length; i++) {
        const unit = units[i];
        if (stripSpaces && unit.isSpace) continue;
        str += unit.ch;
        for (let k = 0; k < unit.ch.length; k++) {
            starts.push(unit.start);
            ends.push(unit.end);
        }
    }
    let from = 0;
    while (from <= str.length - needle.length) {
        const idx = str.indexOf(needle, from);
        if (idx < 0) break;
        out.push({ start: starts[idx], end: ends[idx + needle.length - 1] });
        from = idx + needle.length;
    }
}

function collectReadingAlignedMatches(units, lineReading, readingNeedle, out) {
    if (!lineReading || !readingNeedle || !lineReading.includes(readingNeedle)) return;

    const readingChars = [];
    const utf16ToCp = new Int32Array(lineReading.length + 1);
    let rPos = 0;
    while (rPos < lineReading.length) {
        const cp = lineReading.codePointAt(rPos);
        const len = cp > 0xffff ? 2 : 1;
        const cpIdx = readingChars.length;
        utf16ToCp[rPos] = cpIdx;
        if (len === 2) utf16ToCp[rPos + 1] = cpIdx;
        readingChars.push(lineReading.slice(rPos, rPos + len));
        rPos += len;
    }
    utf16ToCp[lineReading.length] = readingChars.length;

    const readingMatches = [];
    let from = 0;
    while (from <= lineReading.length - readingNeedle.length) {
        const idx = lineReading.indexOf(readingNeedle, from);
        if (idx < 0) break;
        readingMatches.push({
            startCp: utf16ToCp[idx],
            endCp: utf16ToCp[idx + readingNeedle.length],
        });
        from = idx + readingNeedle.length;
    }
    if (readingMatches.length === 0) return;

    const atoms = [];
    for (let i = 0; i < units.length; i++) {
        const unit = units[i];
        if (unit.isSpace) continue;
        if (unit.isKanji) {
            const prev = atoms[atoms.length - 1];
            if (prev && prev.kind === 'kanji') {
                prev.count += 1;
                prev.end = unit.end;
            } else {
                atoms.push({
                    kind: 'kanji',
                    ch: '',
                    chLower: '',
                    count: 1,
                    start: unit.start,
                    end: unit.end,
                });
            }
        } else {
            atoms.push({
                kind: 'char',
                ch: unit.ch,
                chLower: unit.ch.toLocaleLowerCase(),
                count: 1,
                start: unit.start,
                end: unit.end,
            });
        }
    }

    const M = atoms.length;
    const N = readingChars.length;
    if (M === 0 || N === 0 || (M + 1) * (N + 1) > MAX_ALIGNMENT_DP_CELLS) return;

    const stride = N + 1;
    const totalCells = (M + 1) * stride;
    const dp = new Int32Array(totalCells);
    const prevI = new Int32Array(totalCells);
    const prevJ = new Int32Array(totalCells);
    dp.fill(ALIGN_INF);
    prevI.fill(-1);
    prevJ.fill(-1);
    dp[0] = 0;

    const relax = (ni, nj, nextCost, fromI, fromJ) => {
        const target = ni * stride + nj;
        if (nextCost < dp[target]) {
            dp[target] = nextCost;
            prevI[target] = fromI;
            prevJ[target] = fromJ;
        }
    };

    for (let i = 0; i <= M; i++) {
        const rowOffset = i * stride;
        if (i === M) {
            for (let j = 0; j < N; j++) {
                const cost = dp[rowOffset + j];
                if (cost >= ALIGN_INF) continue;
                relax(M, j + 1, cost + ALIGN_MISMATCH_COST, M, j);
            }
            break;
        }

        const atom = atoms[i];
        if (atom.kind === 'char') {
            for (let j = 0; j <= N; j++) {
                const cost = dp[rowOffset + j];
                if (cost >= ALIGN_INF) continue;
                if (j < N) {
                    const rc = readingChars[j];
                    const step =
                        rc === atom.ch ? 0 : rc.toLocaleLowerCase() === atom.chLower ? 2 : ALIGN_MISMATCH_COST;
                    relax(i + 1, j + 1, cost + step, i, j);
                    relax(i, j + 1, cost + ALIGN_MISMATCH_COST, i, j);
                }
                relax(i + 1, j, cost + ALIGN_MISMATCH_COST, i, j);
            }
        } else {
            const k = atom.count;
            const maxSpan = Math.max(k * 8 + 8, 12);
            for (let j = 0; j <= N; j++) {
                const cost = dp[rowOffset + j];
                if (cost >= ALIGN_INF) continue;
                const limit = Math.min(N - j, maxSpan);
                for (let len = 1; len <= limit; len++) {
                    const step = len < k ? 500 * (k - len) : Math.abs(len - 2 * k);
                    relax(i + 1, j + len, cost + step, i, j);
                }
                if (limit === 0) {
                    relax(i + 1, j, cost + ALIGN_MISMATCH_COST * k, i, j);
                }
            }
        }
    }

    const atomReadingStart = new Int32Array(M).fill(-1);
    const atomReadingEnd = new Int32Array(M).fill(-1);
    let ci = M;
    let cj = N;
    while (ci > 0 || cj > 0) {
        const cell = ci * stride + cj;
        const pi = prevI[cell];
        const pj = prevJ[cell];
        if (pi < 0 || pj < 0) return;
        if (pi < ci) {
            atomReadingStart[pi] = pj;
            atomReadingEnd[pi] = cj;
        }
        ci = pi;
        cj = pj;
    }

    for (let m = 0; m < readingMatches.length; m++) {
        const match = readingMatches[m];
        let firstStart = -1;
        let lastEnd = -1;
        for (let a = 0; a < M; a++) {
            const rStart = atomReadingStart[a];
            const rEnd = atomReadingEnd[a];
            if (rStart < 0 || rEnd <= rStart) continue;
            if (rEnd > match.startCp && rStart < match.endCp) {
                if (firstStart < 0) firstStart = atoms[a].start;
                lastEnd = atoms[a].end;
            }
        }
        if (firstStart >= 0 && lastEnd > firstStart) {
            out.push({ start: firstStart, end: lastEnd });
        }
    }
}

function collectRegexMatches(text, pattern, caseSensitive, out) {
    if (!pattern || pattern === '.*' || pattern === '^.*$') return;
    let regex;
    try {
        regex = new RegExp(pattern, caseSensitive ? 'g' : 'gi');
    } catch (e) {
        return;
    }
    let match;
    while ((match = regex.exec(text)) !== null) {
        if (match[0].length > 0) {
            out.push({ start: match.index, end: match.index + match[0].length });
        } else {
            if (regex.lastIndex >= text.length) break;
            const cp = text.codePointAt(regex.lastIndex);
            regex.lastIndex += cp > 0xffff ? 2 : 1;
        }
    }
}

function findSearchHighlightRanges(text, query, options = {}) {
    if (!text) return [];
    const {
        reading = null,
        matchedWords = null,
        useRegex = false,
        customRegex = '',
        caseSensitive = false,
    } = options;

    const ranges = [];
    if (useRegex) {
        collectRegexMatches(text, customRegex || query, caseSensitive, ranges);
        return mergeHighlightRanges(ranges);
    }

    const parsed = typeof query === 'string' ? parseJapaneseQuery(query) : query;
    if (!parsed || !parsed.raw) return [];

    collectRawMatches(text, parsed.raw, caseSensitive, ranges);

    const needsNormalized = Boolean(parsed.preservedHiragana || parsed.readingHiragana);
    if (needsNormalized) {
        const units = normalizeUnitsWithMap(text);
        if (parsed.preservedHiragana) {
            collectNormalizedMatches(units, parsed.preservedHiragana, false, ranges);
        }
        if (parsed.readingHiragana) {
            collectNormalizedMatches(units, parsed.readingHiragana, true, ranges);
            if (reading && units.some(u => u.isKanji)) {
                collectReadingAlignedMatches(units, reading, parsed.readingHiragana, ranges);
            }
        }
    }

    if (Array.isArray(matchedWords) && matchedWords.length > 0 && (!reading || ranges.length === 0)) {
        for (let i = 0; i < matchedWords.length; i++) {
            const word = matchedWords[i];
            if (typeof word === 'string' && word.length > 0) {
                collectRawMatches(text, word, caseSensitive, ranges);
            }
        }
    }

    return mergeHighlightRanges(ranges);
}

function highlightSearchText(text, query, options = {}) {
    const rawText = typeof text === 'string' ? text : String(text ?? '');
    if (!rawText) return '';
    const ranges = findSearchHighlightRanges(rawText, query, options);
    if (ranges.length === 0) {
        return escapeSearchHtml(rawText);
    }
    let html = '';
    let cursor = 0;
    for (let i = 0; i < ranges.length; i++) {
        const { start, end } = ranges[i];
        if (start > cursor) {
            html += escapeSearchHtml(rawText.slice(cursor, start));
        }
        html += `<span class="search-highlight">${escapeSearchHtml(rawText.slice(start, end))}</span>`;
        cursor = end;
    }
    if (cursor < rawText.length) {
        html += escapeSearchHtml(rawText.slice(cursor));
    }
    return html;
}

if (typeof globalThis !== 'undefined' && globalThis.__GSM_SEARCH_TEST_HOOKS__) {
    globalThis.__GSM_SEARCH_TEST_HOOKS__.readSearchBootstrapState = readSearchBootstrapState;
    globalThis.__GSM_SEARCH_TEST_HOOKS__.applySearchBootstrapState = applySearchBootstrapState;
    globalThis.__GSM_SEARCH_TEST_HOOKS__.parseJapaneseQuery = parseJapaneseQuery;
    globalThis.__GSM_SEARCH_TEST_HOOKS__.findSearchHighlightRanges = findSearchHighlightRanges;
    globalThis.__GSM_SEARCH_TEST_HOOKS__.highlightSearchText = highlightSearchText;
}

class SentenceSearchApp {
    constructor() {
        this.searchInput = document.getElementById('searchInput');
        this.gameFilter = document.getElementById('gameFilter');
        this.sortFilter = document.getElementById('sortFilter');
        this.fromDateFilter = document.getElementById('searchFromDate');
        this.toDateFilter = document.getElementById('searchToDate');
        this.searchResults = document.getElementById('searchResults');
        this.loadingIndicator = document.getElementById('loadingIndicator');
        this.noResults = document.getElementById('noResults');
        this.emptyState = document.getElementById('emptyState');
        this.errorMessage = document.getElementById('errorMessage');
        this.searchStats = document.getElementById('searchStats');
        this.searchTime = document.getElementById('searchTime');
        
        // Regex component elements
        this.regexPresetSelect = document.querySelector('.regex-preset-select');
        this.regexCustomInput = document.querySelector('.regex-custom-input');
        this.regexCaseCheckbox = document.querySelector('.regex-case-checkbox');
        this.regexModeCheckbox = document.querySelector('.regex-mode-checkbox');
        
        // Duplicate detection elements
        this.toggleDuplicateBtn = document.getElementById('toggleDuplicateDetection');
        this.duplicateSection = document.getElementById('duplicateDetectionSection');
        this.duplicateTimeWindow = document.getElementById('duplicateTimeWindow');
        this.duplicateIgnoreTimeWindow = document.getElementById('duplicateIgnoreTimeWindow');
        this.duplicateCaseSensitive = document.getElementById('duplicateCaseSensitive');
        this.searchDuplicatesBtn = document.getElementById('searchDuplicatesBtn');
        this.duplicateTimeWindowGroup = document.getElementById('duplicateTimeWindowGroup');
        
        this.deleteLinesBtn = document.getElementById('deleteLinesBtn');
        this.changeGameBtn = document.getElementById('changeGameBtn');
        this.selectAllBtn = document.getElementById('selectAllBtn');
        this.pageSizeFilter = document.getElementById('pageSizeFilter');
        this.toggleAdvancedBtn = document.getElementById('toggleAdvancedSearch');
        this.advancedSearchSection = document.getElementById('advancedSearchSection');
        
        this.currentPage = 1;
        this.pageSize = 20;
        this.searchTimeout = null;
        this.currentQuery = '';
        this.totalResults = 0;
        this.currentUseRegex = false;
        this.isDuplicateSearch = false;

        // Word Search (tokenized) toggle
        this.wordSearchToggleGroup = document.getElementById('wordSearchToggleGroup');
        this.wordSearchToggle = document.getElementById('wordSearchToggle');
        this.useTokenized = false;

        this.initialize();
    }

    async initialize() {
        const bootstrapState = readSearchBootstrapState(window.location.search);

        if (this.pageSizeFilter) {
            this.pageSizeFilter.value = this.pageSize.toString();
        } else {
            console.error('Page size filter element not found!');
        }

        this.initializeEventListeners();
        await this.loadGamesList();
        const tokenizationEnabled = await this.checkTokenizationStatus();
        applySearchBootstrapState(this, bootstrapState, tokenizationEnabled);

        if (bootstrapState.query || bootstrapState.fromDate || bootstrapState.toDate) {
            this.performSearch();
        }
    }
    
    initializeEventListeners() {
        this.searchInput.addEventListener('input', (e) => {
            clearTimeout(this.searchTimeout);
            this.searchTimeout = setTimeout(() => {
                this.performSearch();
            }, 300);
        });
        
        this.gameFilter.addEventListener('change', () => this.performSearch());
        this.sortFilter.addEventListener('change', () => this.performSearch());
        
        // Date range filters do NOT auto-trigger search - user must click Search button
        
        if (this.pageSizeFilter) {
            this.pageSizeFilter.addEventListener('change', () => {
                this.pageSize = parseInt(this.pageSizeFilter.value);
                this.currentPage = 1;
                this.performSearch();
            });
        }
        
        document.getElementById('prevPage').addEventListener('click', () => {
            if (this.currentPage > 1) {
                this.currentPage--;
                this.performSearch();
            }
        });
        
        document.getElementById('nextPage').addEventListener('click', () => {
            this.currentPage++;
            this.performSearch();
        });

        // Regex component event listeners
        if (this.regexCustomInput) {
            this.regexCustomInput.addEventListener('input', () => {
                clearTimeout(this.searchTimeout);
                this.searchTimeout = setTimeout(() => {
                    this.performSearch();
                }, 300);
            });
        }
        
        if (this.regexModeCheckbox) {
            this.regexModeCheckbox.addEventListener('change', () => {
                this.performSearch();
            });
        }
        
        if (this.regexCaseCheckbox) {
            this.regexCaseCheckbox.addEventListener('change', () => {
                this.performSearch();
            });
        }

        if (this.deleteLinesBtn) {
            this.deleteLinesBtn.addEventListener('click', () => {
                this.showDeleteConfirmation();
            });
        }

        if (this.changeGameBtn) {
            this.changeGameBtn.addEventListener('click', () => {
                this.showChangeGameModal();
            });
        }

        if (this.selectAllBtn) {
            this.selectAllBtn.addEventListener('click', () => {
                this.toggleSelectAll();
            });
        }

        if (this.toggleAdvancedBtn) {
            this.toggleAdvancedBtn.addEventListener('click', () => {
                this.toggleAdvancedSearch();
            });
        }
        
        // Duplicate detection event listeners
        if (this.toggleDuplicateBtn) {
            this.toggleDuplicateBtn.addEventListener('click', () => {
                this.toggleDuplicateDetection();
            });
        }
        
        if (this.duplicateIgnoreTimeWindow) {
            this.duplicateIgnoreTimeWindow.addEventListener('change', () => {
                this.toggleDuplicateTimeWindow();
            });
        }
        
        if (this.searchDuplicatesBtn) {
            this.searchDuplicatesBtn.addEventListener('click', () => {
                this.searchForDuplicates();
            });
        }
        
        // Manual search button for date filtering
        const manualSearchBtn = document.getElementById('manualSearchBtn');
        if (manualSearchBtn) {
            manualSearchBtn.addEventListener('click', () => {
                this.performSearch();
            });
        }

        // Word Search toggle
        if (this.wordSearchToggle) {
            this.wordSearchToggle.addEventListener('change', () => {
                this.useTokenized = this.wordSearchToggle.checked;
                this.updateLastSeenSortOptions(this.useTokenized);
                this.currentPage = 1;
                this.performSearch();
            });
        }
    }

    async checkTokenizationStatus() {
        try {
            const response = await fetch('/api/tokenization/status');
            const data = await response.json();
            if (data.enabled && this.wordSearchToggleGroup) {
                this.wordSearchToggleGroup.style.display = '';
            }
            return Boolean(data.enabled);
        } catch (e) {
            // If fetch fails, leave toggle hidden (safe default)
            return false;
        }
    }

    updateLastSeenSortOptions(active) {
        if (!this.sortFilter) return;
        if (active) {
            // Add last seen options if they don't already exist
            if (!this.sortFilter.querySelector('option[value="last_seen_desc"]')) {
                const newestOpt = document.createElement('option');
                newestOpt.value = 'last_seen_desc';
                newestOpt.textContent = 'Last Seen (Newest)';
                this.sortFilter.appendChild(newestOpt);
            }
            if (!this.sortFilter.querySelector('option[value="last_seen_asc"]')) {
                const oldestOpt = document.createElement('option');
                oldestOpt.value = 'last_seen_asc';
                oldestOpt.textContent = 'Last Seen (Oldest)';
                this.sortFilter.appendChild(oldestOpt);
            }
        } else {
            // Remove last seen options and reset sort if one was selected
            const currentValue = this.sortFilter.value;
            const descOpt = this.sortFilter.querySelector('option[value="last_seen_desc"]');
            const ascOpt = this.sortFilter.querySelector('option[value="last_seen_asc"]');
            if (descOpt) descOpt.remove();
            if (ascOpt) ascOpt.remove();
            if (currentValue === 'last_seen_desc' || currentValue === 'last_seen_asc') {
                this.sortFilter.value = this.sortFilter.options[0].value;
            }
        }
    }

    toggleAdvancedSearch() {
        if (!this.advancedSearchSection || !this.toggleAdvancedBtn) return;
        
        const isHidden = this.advancedSearchSection.style.display === 'none';
        
        if (isHidden) {
            this.advancedSearchSection.style.display = 'block';
            this.toggleAdvancedBtn.innerHTML = '<span id="toggleIcon">▲</span> Hide Advanced Search';
        } else {
            this.advancedSearchSection.style.display = 'none';
            this.toggleAdvancedBtn.innerHTML = '<span id="toggleIcon">▼</span> Show Advanced Search';
        }
    }

    getSearchableGames(games) {
        const gamesByName = new Map();

        games.forEach(game => {
            // game_names is the exact name stored on game lines.  It may be
            // different from title_original after a metadata refresh.
            const gameNames = Array.isArray(game.game_names) && game.game_names.length > 0
                ? game.game_names
                : game.line_count > 0 && game.title_original
                    ? [game.title_original]
                    : [];

            gameNames.forEach(name => {
                const existing = gamesByName.get(name);
                if (!existing || (game.last_played || 0) > (existing.last_played || 0)) {
                    gamesByName.set(name, {
                        name,
                        lineCount: game.line_count || 0,
                        lastPlayed: game.last_played || 0
                    });
                }
            });
        });

        return [...gamesByName.values()].sort((a, b) => b.lastPlayed - a.lastPlayed);
    }
    
    async loadGamesList() {
        try {
            const response = await fetch('/api/games-management?sort=last_played');
            const data = await response.json();
            
            if (response.ok && data.games) {
                const gameSelect = this.gameFilter;
                gameSelect.innerHTML = '<option value="">All Games</option>';

                const games = this.getSearchableGames(data.games);

                games.forEach(game => {
                    const option = document.createElement('option');
                    option.value = game.name;
                    option.textContent = game.name;
                    gameSelect.appendChild(option);
                });
            }
        } catch (error) {
            console.error('Failed to load games list:', error);
        }
    }
    
    async performSearch() {
        const query = this.searchInput.value.trim();
        const gameFilter = this.gameFilter.value;
        const sortBy = this.sortFilter.value;
        const fromDate = this.fromDateFilter ? this.fromDateFilter.value : '';
        const toDate = this.toDateFilter ? this.toDateFilter.value : '';
        
        // Get regex settings from component
        const customRegex = this.regexCustomInput ? this.regexCustomInput.value.trim() : '';
        const useRegex = this.regexModeCheckbox ? this.regexModeCheckbox.checked : false;
        const caseSensitive = this.regexCaseCheckbox ? this.regexCaseCheckbox.checked : false;
        
        // Use custom regex if provided and regex mode is enabled, otherwise use search query
        // If search is empty, default to .* regex pattern
        let searchPattern = (useRegex && customRegex) ? customRegex : query;
        let effectiveUseRegex = useRegex;
        
        if (!searchPattern && !query) {
            searchPattern = '.*';
            effectiveUseRegex = true;  // Force regex mode for .* pattern
        }

        if (searchPattern !== this.currentQuery || effectiveUseRegex !== this.currentUseRegex) {
            this.currentPage = 1;
        }
        this.currentQuery = searchPattern;
        this.currentUseRegex = effectiveUseRegex;
        this.isDuplicateSearch = false;

        this.showLoadingState();
        const startTime = Date.now();

        try {
            const params = new URLSearchParams({
                q: searchPattern,
                page: this.currentPage,
                page_size: this.pageSize,
                sort: sortBy
            });

            if (gameFilter) {
                params.append('game', gameFilter);
            }
            if (fromDate) {
                params.append('from_date', fromDate);
            }
            if (toDate) {
                params.append('to_date', toDate);
            }
            if (effectiveUseRegex) {
                params.append('use_regex', 'true');
            }
            if (caseSensitive) {
                params.append('case_sensitive', 'true');
            }
            if (this.useTokenized) {
                params.append('use_tokenized', 'true');
            }

            const response = await fetch(`/api/search-sentences?${params}`);
            const data = await response.json();

            const searchTime = Date.now() - startTime;

            if (!response.ok) {
                throw new Error(data.error || 'Search failed');
            }

            this.displayResults(data, searchTime);

        } catch (error) {
            this.showErrorState(error.message);
        }
    }
    
    displayResults(data, searchTime) {
        this.hideAllStates();
        this.totalResults = data.total;
        
        const resultText = data.total === 1 ? 'result' : 'results';
        this.searchStats.textContent = `${data.total.toLocaleString()} ${resultText} found`;
        this.searchTime.textContent = `Search completed in ${searchTime}ms`;
        
        if (data.results.length === 0) {
            this.showNoResultsState();
            return;
        }

        this.searchResults.innerHTML = '';
        data.results.forEach(result => {
            const resultElement = this.createResultElement(result);
            this.searchResults.appendChild(resultElement);
        });
        
        this.updatePagination(data);
        this.searchResults.style.display = 'block';
        this.updateDeleteButtonState();
    }
    
    createResultElement(result) {
        const div = document.createElement('div');
        div.className = 'search-result';
        div.style.display = 'flex';
        div.style.alignItems = 'flex-start';
        div.style.gap = '12px';
        
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.className = 'line-checkbox';
        checkbox.dataset.lineId = result.id;
        checkbox.checked = false;
        
        checkbox.addEventListener('change', () => {
            this.updateDeleteButtonState();
        });

        if (typeof result.sentence !== 'string') {
            console.warn('Unexpected sentence format:', result.sentence);
        }

        const sentencePreview = truncateSearchResultText(result.sentence, result.sentence_truncated);
        
        const highlightedText = this.isDuplicateSearch
            ? escapeSearchHtml(sentencePreview.text)
            : this.highlightSearchTerms(
                sentencePreview.text,
                this.currentQuery,
                result.reading,
                result.matched_words
            );
        
        const date = new Date(result.timestamp * 1000);
        const formattedDate = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${date.toTimeString().split(' ')[0]}`;
        
        const contentDiv = document.createElement('div');
        contentDiv.style.flex = '1';
        const sentenceDiv = document.createElement('div');
        sentenceDiv.className = 'result-sentence';
        sentenceDiv.innerHTML = highlightedText;
        if (sentencePreview.truncated) {
            const totalLength = Number.isFinite(result.sentence_length)
                ? result.sentence_length.toLocaleString()
                : 'more';
            sentenceDiv.title = `Line truncated for display (${totalLength} characters total)`;
        }
        contentDiv.innerHTML = `
            <div class="result-metadata">
                <div class="metadata-item">
                    <span class="game-tag">${escapeHtml(result.game_name)}</span>
                </div>
                <div class="metadata-item">
                    <span class="metadata-label">📅</span>
                    <span class="metadata-value">${formattedDate}</span>
                </div>
                ${result.translation ? `
                    <div class="metadata-item">
                        <span class="metadata-label">💬</span>
                        <span class="metadata-value">Translation available</span>
                    </div>
                ` : ''}
            </div>
        `;
        contentDiv.prepend(sentenceDiv);
        
        div.appendChild(checkbox);
        div.appendChild(contentDiv);
        
        return div;
    }
    
    highlightSearchTerms(text, query, reading = null, matchedWords = null) {
        if (!query) return escapeSearchHtml(text);

        const checkboxRegex = Boolean(this.regexModeCheckbox && this.regexModeCheckbox.checked);
        const useRegex = Boolean(this.currentUseRegex || checkboxRegex);
        const customRegex = checkboxRegex && this.regexCustomInput ? this.regexCustomInput.value.trim() : '';
        const caseSensitive = Boolean(this.regexCaseCheckbox && this.regexCaseCheckbox.checked);

        return highlightSearchText(text, query, {
            reading,
            matchedWords,
            useRegex,
            customRegex,
            caseSensitive,
        });
    }
    
    updatePagination(data) {
        const pagination = document.getElementById('pagination');
        const prevBtn = document.getElementById('prevPage');
        const nextBtn = document.getElementById('nextPage');
        const pageInfo = document.getElementById('pageInfo');
        
        const totalPages = Math.ceil(data.total / this.pageSize);
        
        // Hide pagination if ALL is selected or only one page
        if (this.pageSize >= 100000000 || totalPages <= 1) {
            pagination.style.display = 'none';
            return;
        }
        
        pagination.style.display = 'flex';
        prevBtn.disabled = this.currentPage <= 1;
        nextBtn.disabled = this.currentPage >= totalPages;
        
        const startResult = (this.currentPage - 1) * this.pageSize + 1;
        const endResult = Math.min(this.currentPage * this.pageSize, data.total);
        
        pageInfo.textContent = `Page ${this.currentPage} of ${totalPages} (${startResult}-${endResult} of ${data.total})`;
    }
    
    showLoadingState() {
        this.hideAllStates();
        this.loadingIndicator.style.display = 'flex';
    }
    
    showEmptyState() {
        this.hideAllStates();
        this.emptyState.style.display = 'block';
        this.searchStats.textContent = 'Ready to search';
        this.searchTime.textContent = '';
    }
    
    showNoResultsState() {
        this.hideAllStates();
        this.noResults.style.display = 'block';
    }
    
    showErrorState(message) {
        this.hideAllStates();
        this.errorMessage.style.display = 'block';
        document.getElementById('errorText').textContent = message;
    }
    
    hideAllStates() {
        this.loadingIndicator.style.display = 'none';
        this.emptyState.style.display = 'none';
        this.noResults.style.display = 'none';
        this.errorMessage.style.display = 'none';
        this.searchResults.style.display = 'none';
        document.getElementById('pagination').style.display = 'none';
        
        if (this.selectAllBtn) {
            this.selectAllBtn.disabled = true;
            this.selectAllBtn.textContent = 'Select All';
        }
    }

    updateDeleteButtonState() {
        const selectedCount = this.getSelectedCount();
        
        if (this.deleteLinesBtn) {
            this.deleteLinesBtn.disabled = selectedCount === 0;
            this.deleteLinesBtn.textContent = selectedCount > 0
                ? `Delete Selected (${selectedCount})`
                : 'Delete Selected';
        }

        if (this.changeGameBtn) {
            this.changeGameBtn.disabled = selectedCount === 0;
            this.changeGameBtn.textContent = selectedCount > 0
                ? `Change Game (${selectedCount})`
                : 'Change Game';
        }

        if (this.selectAllBtn) {
            const totalVisible = document.querySelectorAll('.line-checkbox').length;
            
            if (totalVisible === 0) {
                this.selectAllBtn.disabled = true;
                this.selectAllBtn.textContent = 'Select All';
            } else {
                this.selectAllBtn.disabled = false;
                if (this.areAllVisibleSelected()) {
                    this.selectAllBtn.textContent = 'Deselect All';
                } else {
                    this.selectAllBtn.textContent = 'Select All';
                }
            }
        }
    }

    getSelectedLineIds() {
        const selectedIds = [];
        const checkboxes = document.querySelectorAll('.line-checkbox:checked');
        
        checkboxes.forEach(checkbox => {
            const lineId = checkbox.dataset.lineId;
            selectedIds.push(lineId);
        });
        
        return selectedIds;
    }

    getSelectedCount() {
        return document.querySelectorAll('.line-checkbox:checked').length;
    }

    areAllVisibleSelected() {
        const allCheckboxes = document.querySelectorAll('.line-checkbox');
        const selectedCheckboxes = document.querySelectorAll('.line-checkbox:checked');
        return allCheckboxes.length > 0 && allCheckboxes.length === selectedCheckboxes.length;
    }

    toggleSelectAll() {
        const visibleCheckboxes = document.querySelectorAll('.line-checkbox');
        const shouldSelect = !this.areAllVisibleSelected();
        
        visibleCheckboxes.forEach(checkbox => {
            checkbox.checked = shouldSelect;
        });
        
        this.updateDeleteButtonState();
    }

    showDeleteConfirmation() {
        const count = this.getSelectedCount();
        if (count === 0) return;

        const message = `Are you sure you want to delete ${count} selected sentence${count > 1 ? 's' : ''}? This action cannot be undone.`;
        
        document.getElementById('deleteConfirmationMessage').textContent = message;
        openModal('deleteConfirmationModal');
    }

    async deleteSelectedLines() {
        const lineIds = this.getSelectedLineIds();
        
        if (lineIds.length === 0) {
            return;
        }
        
        try {
            this.showLoadingState();
            
            const response = await fetch('/api/delete-sentence-lines', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({ line_ids: lineIds })
            });

            const data = await response.json();

            if (!response.ok) {
                throw new Error(data.error || 'Failed to delete sentences');
            }

            document.querySelectorAll('.line-checkbox:checked').forEach(cb => cb.checked = false);
            this.updateDeleteButtonState();

            await this.performSearch();

            this.showMessage('Success', `Successfully deleted ${data.deleted_count} sentence${data.deleted_count > 1 ? 's' : ''}`);

        } catch (error) {
            this.showErrorState(`Failed to delete sentences: ${error.message}`);
            console.error('Delete error:', error);
        }
    }

    toggleDuplicateDetection() {
        if (!this.duplicateSection || !this.toggleDuplicateBtn) return;
        
        const isHidden = this.duplicateSection.style.display === 'none';
        const icon = document.getElementById('duplicateToggleIcon');
        
        if (isHidden) {
            this.duplicateSection.style.display = 'block';
            if (icon) icon.textContent = '▲';
        } else {
            this.duplicateSection.style.display = 'none';
            if (icon) icon.textContent = '▼';
        }
    }
    
    toggleDuplicateTimeWindow() {
        if (!this.duplicateIgnoreTimeWindow || !this.duplicateTimeWindowGroup) return;
        
        const isIgnored = this.duplicateIgnoreTimeWindow.checked;
        
        if (isIgnored) {
            this.duplicateTimeWindowGroup.style.opacity = '0.5';
            this.duplicateTimeWindowGroup.style.pointerEvents = 'none';
            if (this.duplicateTimeWindow) {
                this.duplicateTimeWindow.disabled = true;
            }
        } else {
            this.duplicateTimeWindowGroup.style.opacity = '1';
            this.duplicateTimeWindowGroup.style.pointerEvents = 'auto';
            if (this.duplicateTimeWindow) {
                this.duplicateTimeWindow.disabled = false;
            }
        }
    }
    
    async searchForDuplicates() {
        const gameFilter = this.gameFilter.value;
        const timeWindow = parseInt(this.duplicateTimeWindow.value);
        const ignoreTimeWindow = this.duplicateIgnoreTimeWindow.checked;
        const caseSensitive = this.duplicateCaseSensitive.checked;
        
        // Validate input
        if (!ignoreTimeWindow && (isNaN(timeWindow) || timeWindow < 1)) {
            this.showErrorState('Time window must be at least 1 minute');
            return;
        }
        
        this.showLoadingState();
        this.isDuplicateSearch = true;
        const startTime = Date.now();
        
        try {
            const requestData = {
                game: gameFilter,
                time_window_minutes: timeWindow,
                ignore_time_window: ignoreTimeWindow,
                case_sensitive: caseSensitive
            };
            
            const response = await fetch('/api/search-duplicates', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(requestData)
            });
            
            const data = await response.json();
            const searchTime = Date.now() - startTime;
            
            if (!response.ok) {
                throw new Error(data.error || 'Duplicate search failed');
            }
            
            // Display results using existing display method
            this.displayResults(data, searchTime);
            
            // Update stats text to indicate duplicate search
            if (data.total > 0) {
                const modeText = ignoreTimeWindow ? 'across entire game' : `within ${timeWindow} minute window`;
                const gameText = gameFilter ? ` in ${gameFilter}` : '';
                this.searchStats.textContent = `Found ${data.total.toLocaleString()} duplicate sentences ${modeText}${gameText}`;
            }
            
        } catch (error) {
            this.showErrorState(error.message);
            this.isDuplicateSearch = false;
        }
    }

    showMessage(title, message) {
        document.getElementById('messageModalTitle').textContent = title;
        document.getElementById('messageModalText').textContent = message;
        openModal('messageModal');
    }

    async showChangeGameModal() {
        const count = this.getSelectedCount();
        if (count === 0) return;
        
        // Update line count in modal
        document.getElementById('changeGameLineCount').textContent = count;
        
        // Populate target game select
        const targetGameSelect = document.getElementById('targetGameSelect');
        targetGameSelect.innerHTML = '<option value="">-- Select a game --</option>';
        
        try {
            const response = await fetch('/api/games-management?sort=last_played');
            const data = await response.json();
            
            if (response.ok && data.games) {
                this.getSearchableGames(data.games).forEach(game => {
                    const option = document.createElement('option');
                    option.value = game.name;
                    option.textContent = `${game.name} (${game.lineCount.toLocaleString()} sentences)`;
                    targetGameSelect.appendChild(option);
                });
            }
        } catch (error) {
            console.error('Failed to load games list:', error);
        }
        
        // Reset state
        document.getElementById('changeGameError').style.display = 'none';
        document.getElementById('changeGameLoading').style.display = 'none';
        
        openModal('changeGameModal');
    }

    async migrateSelectedLines() {
        const lineIds = this.getSelectedLineIds();
        const targetGame = document.getElementById('targetGameSelect').value;
        
        if (lineIds.length === 0) {
            return;
        }
        
        if (!targetGame) {
            const errorDiv = document.getElementById('changeGameError');
            errorDiv.textContent = 'Please select a target game';
            errorDiv.style.display = 'block';
            return;
        }
        
        try {
            // Show loading
            document.getElementById('changeGameLoading').style.display = 'flex';
            document.getElementById('changeGameError').style.display = 'none';
            
            const response = await fetch('/api/migrate-lines', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    line_ids: lineIds,
                    target_game: targetGame
                })
            });

            const data = await response.json();

            if (!response.ok) {
                throw new Error(data.error || 'Failed to migrate lines');
            }

            // Hide loading
            document.getElementById('changeGameLoading').style.display = 'none';
            
            // Close modal
            closeModal('changeGameModal');
            
            // Clear selections
            document.querySelectorAll('.line-checkbox:checked').forEach(cb => cb.checked = false);
            this.updateDeleteButtonState();

            // Refresh search results
            await this.performSearch();

            // Show success message
            this.showMessage('Success',
                `Successfully migrated ${data.migrated_count} line${data.migrated_count > 1 ? 's' : ''} to "${targetGame}"`);

        } catch (error) {
            document.getElementById('changeGameLoading').style.display = 'none';
            const errorDiv = document.getElementById('changeGameError');
            errorDiv.textContent = `Failed to migrate lines: ${error.message}`;
            errorDiv.style.display = 'block';
            console.error('Migration error:', error);
        }
    }
}

document.addEventListener('DOMContentLoaded', () => {
    const app = new SentenceSearchApp();
    
    const closeButtons = document.querySelectorAll('[data-action="closeModal"]');
    closeButtons.forEach(btn => {
        const modalId = btn.getAttribute('data-modal');
        if (modalId) {
            btn.addEventListener('click', () => closeModal(modalId));
        }
    });
    
    const confirmDeleteBtn = document.getElementById('confirmDeleteBtn');
    if (confirmDeleteBtn) {
        confirmDeleteBtn.addEventListener('click', () => {
            closeModal('deleteConfirmationModal');
            app.deleteSelectedLines();
        });
    }
    
    const confirmChangeGameBtn = document.getElementById('confirmChangeGameBtn');
    if (confirmChangeGameBtn) {
        confirmChangeGameBtn.addEventListener('click', () => {
            app.migrateSelectedLines();
        });
    }
});
