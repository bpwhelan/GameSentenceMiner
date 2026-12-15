/** Zero-dependency Japanese search helpers (romaji -> hiragana/katakana & reading matching). */

const KANJI_RE = /[\u3005\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u{20000}-\u{2a6df}]/u;
const KANA_RE = /[\u3041-\u3096\u309d-\u309e\u30a1-\u30f6\u30fd-\u30fe\uff66-\uff9f]/;
const KATAKANA_RE = /[\u30a1-\u30f6\u30fd-\u30fe\uff66-\uff9f]/;
const SOKUON_CONSONANTS = new Set('bcdfghjkpqrstvwxz'.split(''));
const VOWELS_OR_Y = new Set(['a', 'i', 'u', 'e', 'o', 'y']);

const ROMAJI_MAP = new Map<string, string>([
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

export function containsKanji(text: string): boolean {
  return KANJI_RE.test(text);
}

export function katakanaToHiragana(text: string): string {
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

function normalizeForRomaji(input: string): string {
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

/**
 * Strictly convert romaji runs inside `input` to hiragana.
 * Returns null if any ASCII letter cannot be cleanly converted (e.g. "test", "cat").
 */
export function convertToHiraganaStrict(input: string, stripWhitespace = true): string | null {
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

export interface ParsedJapaneseQuery {
  raw: string;
  rawLower: string;
  readingHiragana: string | null;
  preservedHiragana: string | null;
}

export function parseJapaneseQuery(query: string): ParsedJapaneseQuery {
  const raw = query.trim();
  const rawLower = raw.toLocaleLowerCase();
  if (!raw) {
    return { raw, rawLower, readingHiragana: null, preservedHiragana: null };
  }
  const hasKanji = containsKanji(raw);
  const preserved = convertToHiraganaStrict(raw, false);
  const compact = convertToHiraganaStrict(raw, true);
  const readingHiragana = !hasKanji && compact && KANA_RE.test(compact) ? compact : null;
  const preservedHiragana = preserved && preserved !== raw ? preserved : null;
  return { raw, rawLower, readingHiragana, preservedHiragana };
}

export interface HighlightRange {
  start: number;
  end: number;
}

interface NormalizedUnit {
  ch: string;
  start: number;
  end: number;
  isKanji: boolean;
  isSpace: boolean;
}

interface AlignmentAtom {
  kind: 'kanji' | 'char';
  ch: string;
  chLower: string;
  count: number;
  start: number;
  end: number;
}

const MAX_ALIGNMENT_DP_CELLS = 250_000;
const ALIGN_INF = 0x3fffffff;
const ALIGN_MISMATCH_COST = 1000;

function mergeHighlightRanges(ranges: HighlightRange[]): HighlightRange[] {
  if (ranges.length === 0) return [];
  const valid = ranges.filter(r => r.end > r.start);
  if (valid.length <= 1) return valid;
  valid.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: HighlightRange[] = [{ start: valid[0].start, end: valid[0].end }];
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

function collectRawLowerMatches(lineText: string, rawLower: string, out: HighlightRange[]): void {
  if (!rawLower) return;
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
  const starts: number[] = [];
  const ends: number[] = [];
  let i = 0;
  while (i < lineText.length) {
    const cp = lineText.codePointAt(i)!;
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

function normalizeUnitsWithMap(text: string): NormalizedUnit[] {
  const units: NormalizedUnit[] = [];
  let i = 0;
  while (i < text.length) {
    const cp = text.codePointAt(i)!;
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
        const ncp = normalized.codePointAt(p)!;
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

function collectNormalizedMatches(
  units: readonly NormalizedUnit[],
  needle: string,
  stripSpaces: boolean,
  out: HighlightRange[],
): void {
  if (!needle) return;
  let str = '';
  const starts: number[] = [];
  const ends: number[] = [];
  for (const unit of units) {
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

function collectReadingAlignedMatches(
  units: readonly NormalizedUnit[],
  lineReading: string,
  readingNeedle: string,
  out: HighlightRange[],
): void {
  if (!lineReading || !readingNeedle || !lineReading.includes(readingNeedle)) return;

  const readingChars: string[] = [];
  const utf16ToCp = new Int32Array(lineReading.length + 1);
  let rPos = 0;
  while (rPos < lineReading.length) {
    const cp = lineReading.codePointAt(rPos)!;
    const len = cp > 0xffff ? 2 : 1;
    const cpIdx = readingChars.length;
    utf16ToCp[rPos] = cpIdx;
    if (len === 2) utf16ToCp[rPos + 1] = cpIdx;
    readingChars.push(lineReading.slice(rPos, rPos + len));
    rPos += len;
  }
  utf16ToCp[lineReading.length] = readingChars.length;

  const readingMatches: Array<{ startCp: number; endCp: number }> = [];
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

  const atoms: AlignmentAtom[] = [];
  for (const unit of units) {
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

  const relax = (ni: number, nj: number, nextCost: number, fromI: number, fromJ: number) => {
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

  for (const match of readingMatches) {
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

export function findJapaneseSearchHighlights(
  lineText: string,
  query: string | ParsedJapaneseQuery,
  lineReading?: string,
): HighlightRange[] {
  const parsed = typeof query === 'string' ? parseJapaneseQuery(query) : query;
  if (!parsed.raw || !lineText) return [];

  const ranges: HighlightRange[] = [];
  collectRawLowerMatches(lineText, parsed.rawLower, ranges);

  const needsNormalized = Boolean(parsed.preservedHiragana || parsed.readingHiragana);
  if (needsNormalized) {
    const units = normalizeUnitsWithMap(lineText);
    if (parsed.preservedHiragana) {
      collectNormalizedMatches(units, parsed.preservedHiragana, false, ranges);
    }
    if (parsed.readingHiragana) {
      collectNormalizedMatches(units, parsed.readingHiragana, true, ranges);
      if (lineReading && units.some(u => u.isKanji)) {
        collectReadingAlignedMatches(units, lineReading, parsed.readingHiragana, ranges);
      }
    }
  }

  return mergeHighlightRanges(ranges);
}

export function matchesJapaneseSearch(
  lineText: string,
  query: string | ParsedJapaneseQuery,
  lineReading?: string,
): boolean {
  const parsed = typeof query === 'string' ? parseJapaneseQuery(query) : query;
  if (!parsed.raw) return true;
  if (lineText.toLocaleLowerCase().includes(parsed.rawLower)) return true;
  if (parsed.preservedHiragana && lineText.includes(parsed.preservedHiragana)) return true;
  if (parsed.readingHiragana) {
    if (lineReading && lineReading.includes(parsed.readingHiragana)) return true;
    if (katakanaToHiragana(lineText).replace(/\s+/g, '').includes(parsed.readingHiragana)) {
      return true;
    }
  }
  return false;
}
