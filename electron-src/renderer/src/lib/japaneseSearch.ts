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
