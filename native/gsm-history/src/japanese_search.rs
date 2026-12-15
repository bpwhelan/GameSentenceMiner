//! Zero-dependency Japanese search query conversion (romaji <-> hiragana <-> katakana)
//! and line/reading matching shared by textfeed and stats searches.

#[inline]
pub fn contains_kanji(text: &str) -> bool {
    text.chars().any(|ch| {
        matches!(
            ch as u32,
            0x3005 | 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF | 0x20000..=0x2A6DF
        )
    })
}

#[inline]
pub fn contains_kana(text: &str) -> bool {
    text.chars().any(|ch| {
        matches!(
            ch as u32,
            0x3041..=0x3096
                | 0x309D..=0x309E
                | 0x30A1..=0x30F6
                | 0x30FD..=0x30FE
                | 0xFF66..=0xFF9F
        )
    })
}

/// Convert halfwidth katakana (including voiced/semi-voiced marks) to fullwidth katakana.
fn halfwidth_katakana_to_fullwidth(text: &str) -> String {
    if !text
        .chars()
        .any(|c| matches!(c as u32, 0xFF66..=0xFF9F))
    {
        return text.to_owned();
    }
    const BASE: &[char; 56] = &[
        'ヲ', 'ァ', 'ィ', 'ゥ', 'ェ', 'ォ', 'ャ', 'ュ', 'ョ', 'ッ', 'ー', 'ア', 'イ', 'ウ', 'エ',
        'オ', 'カ', 'キ', 'ク', 'ケ', 'コ', 'サ', 'シ', 'ス', 'セ', 'ソ', 'タ', 'チ', 'ツ', 'テ',
        'ト', 'ナ', 'ニ', 'ヌ', 'ネ', 'ノ', 'ハ', 'ヒ', 'フ', 'ヘ', 'ホ', 'マ', 'ミ', 'ム', 'メ',
        'モ', 'ヤ', 'ユ', 'ヨ', 'ラ', 'リ', 'ル', 'レ', 'ロ', 'ワ', 'ン',
    ];
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        let code = ch as u32;
        if (0xFF66..=0xFF9D).contains(&code) {
            let full = BASE[(code - 0xFF66) as usize];
            let next = chars.get(i + 1).copied();
            let combined = match next {
                Some('\u{FF9E}') => match full {
                    'カ' => Some('ガ'),
                    'キ' => Some('ギ'),
                    'ク' => Some('グ'),
                    'ケ' => Some('ゲ'),
                    'コ' => Some('ゴ'),
                    'サ' => Some('ザ'),
                    'シ' => Some('ジ'),
                    'ス' => Some('ズ'),
                    'セ' => Some('ゼ'),
                    'ソ' => Some('ゾ'),
                    'タ' => Some('ダ'),
                    'チ' => Some('ヂ'),
                    'ツ' => Some('ヅ'),
                    'テ' => Some('デ'),
                    'ト' => Some('ド'),
                    'ハ' => Some('バ'),
                    'ヒ' => Some('ビ'),
                    'フ' => Some('ブ'),
                    'ヘ' => Some('ベ'),
                    'ホ' => Some('ボ'),
                    'ウ' => Some('ヴ'),
                    _ => None,
                },
                Some('\u{FF9F}') => match full {
                    'ハ' => Some('パ'),
                    'ヒ' => Some('ピ'),
                    'フ' => Some('プ'),
                    'ヘ' => Some('ペ'),
                    'ホ' => Some('ポ'),
                    _ => None,
                },
                _ => None,
            };
            if let Some(voiced) = combined {
                out.push(voiced);
                i += 2;
            } else {
                out.push(full);
                i += 1;
            }
        } else {
            out.push(ch);
            i += 1;
        }
    }
    out
}

pub fn katakana_to_hiragana(text: &str) -> String {
    let normalized = halfwidth_katakana_to_fullwidth(text);
    normalized
        .chars()
        .map(|ch| match ch as u32 {
            0x30A1..=0x30F6 | 0x30FD..=0x30FE => char::from_u32((ch as u32) - 0x60).unwrap_or(ch),
            _ => ch,
        })
        .collect()
}

pub fn hiragana_to_katakana(text: &str) -> String {
    let normalized = halfwidth_katakana_to_fullwidth(text);
    normalized
        .chars()
        .map(|ch| match ch as u32 {
            0x3041..=0x3096 | 0x309D..=0x309E => char::from_u32((ch as u32) + 0x60).unwrap_or(ch),
            _ => ch,
        })
        .collect()
}

const ROMAJI_TABLE: &[(&str, &str)] = &[
    // 4-char
    ("ltsu", "っ"),
    ("xtsu", "っ"),
    // 3-char
    ("kya", "きゃ"),
    ("kyi", "きぃ"),
    ("kyu", "きゅ"),
    ("kye", "きぇ"),
    ("kyo", "きょ"),
    ("gya", "ぎゃ"),
    ("gyi", "ぎぃ"),
    ("gyu", "ぎゅ"),
    ("gye", "ぎぇ"),
    ("gyo", "ぎょ"),
    ("sha", "しゃ"),
    ("shi", "し"),
    ("shu", "しゅ"),
    ("she", "しぇ"),
    ("sho", "しょ"),
    ("sya", "しゃ"),
    ("syi", "しぃ"),
    ("syu", "しゅ"),
    ("sye", "しぇ"),
    ("syo", "しょ"),
    ("zya", "じゃ"),
    ("zyi", "じぃ"),
    ("zyu", "じゅ"),
    ("zye", "じぇ"),
    ("zyo", "じょ"),
    ("jya", "じゃ"),
    ("jyi", "じぃ"),
    ("jyu", "じゅ"),
    ("jye", "じぇ"),
    ("jyo", "じょ"),
    ("cha", "ちゃ"),
    ("chi", "ち"),
    ("chu", "ちゅ"),
    ("che", "ちぇ"),
    ("cho", "ちょ"),
    ("cya", "ちゃ"),
    ("cyi", "ちぃ"),
    ("cyu", "ちゅ"),
    ("cye", "ちぇ"),
    ("cyo", "ちょ"),
    ("tya", "ちゃ"),
    ("tyi", "ちぃ"),
    ("tyu", "ちゅ"),
    ("tye", "ちぇ"),
    ("tyo", "ちょ"),
    ("dya", "ぢゃ"),
    ("dyi", "ぢぃ"),
    ("dyu", "ぢゅ"),
    ("dye", "ぢぇ"),
    ("dyo", "ぢょ"),
    ("tsu", "つ"),
    ("tsa", "つぁ"),
    ("tsi", "つぃ"),
    ("tse", "つぇ"),
    ("tso", "つぉ"),
    ("tha", "てゃ"),
    ("thi", "てぃ"),
    ("thu", "てゅ"),
    ("the", "てぇ"),
    ("tho", "てょ"),
    ("dha", "でゃ"),
    ("dhi", "でぃ"),
    ("dhu", "でゅ"),
    ("dhe", "でぇ"),
    ("dho", "でょ"),
    ("twa", "とぁ"),
    ("twi", "とぃ"),
    ("twu", "とぅ"),
    ("twe", "とぇ"),
    ("two", "とぉ"),
    ("dwa", "どぁ"),
    ("dwi", "どぃ"),
    ("dwu", "どぅ"),
    ("dwe", "どぇ"),
    ("dwo", "どぉ"),
    ("nya", "にゃ"),
    ("nyi", "にぃ"),
    ("nyu", "にゅ"),
    ("nye", "にぇ"),
    ("nyo", "にょ"),
    ("hya", "ひゃ"),
    ("hyi", "ひぃ"),
    ("hyu", "ひゅ"),
    ("hye", "ひぇ"),
    ("hyo", "ひょ"),
    ("bya", "びゃ"),
    ("byi", "びぃ"),
    ("byu", "びゅ"),
    ("bye", "びぇ"),
    ("byo", "びょ"),
    ("pya", "ぴゃ"),
    ("pyi", "ぴぃ"),
    ("pyu", "ぴゅ"),
    ("pye", "ぴぇ"),
    ("pyo", "ぴょ"),
    ("mya", "みゃ"),
    ("myi", "みぃ"),
    ("myu", "みゅ"),
    ("mye", "みぇ"),
    ("myo", "みょ"),
    ("rya", "りゃ"),
    ("ryi", "りぃ"),
    ("ryu", "りゅ"),
    ("rye", "りぇ"),
    ("ryo", "りょ"),
    ("fya", "ふゃ"),
    ("fyi", "ふぃ"),
    ("fyu", "ふゅ"),
    ("fye", "ふぇ"),
    ("fyo", "ふょ"),
    ("vya", "ゔゃ"),
    ("vyi", "ゔぃ"),
    ("vyu", "ゔゅ"),
    ("vye", "ゔぇ"),
    ("vyo", "ゔょ"),
    ("kwa", "くぁ"),
    ("kwi", "くぃ"),
    ("kwu", "くぅ"),
    ("kwe", "くぇ"),
    ("kwo", "くぉ"),
    ("gwa", "ぐぁ"),
    ("gwi", "ぐぃ"),
    ("gwu", "ぐぅ"),
    ("gwe", "ぐぇ"),
    ("gwo", "ぐぉ"),
    ("wha", "うぁ"),
    ("whi", "うぃ"),
    ("whu", "う"),
    ("whe", "うぇ"),
    ("who", "うぉ"),
    ("lya", "ゃ"),
    ("lyi", "ぃ"),
    ("lyu", "ゅ"),
    ("lye", "ぇ"),
    ("lyo", "ょ"),
    ("xya", "ゃ"),
    ("xyi", "ぃ"),
    ("xyu", "ゅ"),
    ("xye", "ぇ"),
    ("xyo", "ょ"),
    ("ltu", "っ"),
    ("xtu", "っ"),
    ("lwa", "ゎ"),
    ("xwa", "ゎ"),
    ("lka", "ヵ"),
    ("xka", "ヵ"),
    ("lke", "ヶ"),
    ("xke", "ヶ"),
    // 2-char
    ("ka", "か"),
    ("ki", "き"),
    ("ku", "く"),
    ("ke", "け"),
    ("ko", "こ"),
    ("ga", "が"),
    ("gi", "ぎ"),
    ("gu", "ぐ"),
    ("ge", "げ"),
    ("go", "ご"),
    ("sa", "さ"),
    ("si", "し"),
    ("su", "す"),
    ("se", "せ"),
    ("so", "そ"),
    ("za", "ざ"),
    ("zi", "じ"),
    ("zu", "ず"),
    ("ze", "ぜ"),
    ("zo", "ぞ"),
    ("ta", "た"),
    ("ti", "ち"),
    ("tu", "つ"),
    ("te", "て"),
    ("to", "と"),
    ("da", "だ"),
    ("di", "ぢ"),
    ("du", "づ"),
    ("de", "で"),
    ("do", "ど"),
    ("na", "な"),
    ("ni", "に"),
    ("nu", "ぬ"),
    ("ne", "ね"),
    ("no", "の"),
    ("ha", "は"),
    ("hi", "ひ"),
    ("fu", "ふ"),
    ("hu", "ふ"),
    ("he", "へ"),
    ("ho", "ほ"),
    ("fa", "ふぁ"),
    ("fi", "ふぃ"),
    ("fe", "ふぇ"),
    ("fo", "ふぉ"),
    ("ba", "ば"),
    ("bi", "び"),
    ("bu", "ぶ"),
    ("be", "べ"),
    ("bo", "ぼ"),
    ("pa", "ぱ"),
    ("pi", "ぴ"),
    ("pu", "ぷ"),
    ("pe", "ぺ"),
    ("po", "ぽ"),
    ("ma", "ま"),
    ("mi", "み"),
    ("mu", "む"),
    ("me", "め"),
    ("mo", "も"),
    ("ya", "や"),
    ("yu", "ゆ"),
    ("yo", "よ"),
    ("ye", "いぇ"),
    ("ra", "ら"),
    ("ri", "り"),
    ("ru", "る"),
    ("re", "れ"),
    ("ro", "ろ"),
    ("wa", "わ"),
    ("wi", "うぃ"),
    ("wu", "う"),
    ("we", "うぇ"),
    ("wo", "を"),
    ("ja", "じゃ"),
    ("ji", "じ"),
    ("ju", "じゅ"),
    ("je", "じぇ"),
    ("jo", "じょ"),
    ("va", "ゔぁ"),
    ("vi", "ゔぃ"),
    ("vu", "ゔ"),
    ("ve", "ゔぇ"),
    ("vo", "ゔぉ"),
    ("la", "ぁ"),
    ("li", "ぃ"),
    ("lu", "ぅ"),
    ("le", "ぇ"),
    ("lo", "ぉ"),
    ("xa", "ぁ"),
    ("xi", "ぃ"),
    ("xu", "ぅ"),
    ("xe", "ぇ"),
    ("xo", "ぉ"),
    ("ca", "か"),
    ("cu", "く"),
    ("co", "こ"),
    ("ci", "し"),
    ("ce", "せ"),
    ("qa", "くぁ"),
    ("qi", "くぃ"),
    ("qu", "く"),
    ("qe", "くぇ"),
    ("qo", "くぉ"),
    ("xn", "ん"),
    // 1-char vowels
    ("a", "あ"),
    ("i", "い"),
    ("u", "う"),
    ("e", "え"),
    ("o", "お"),
];

fn lookup_romaji(slice: &str) -> Option<(&'static str, usize)> {
    // Only inspect up to 4 ASCII bytes for table lookup.
    let mut max_len = 0usize;
    for b in slice.bytes().take(4) {
        if b.is_ascii_lowercase() {
            max_len += 1;
        } else {
            break;
        }
    }
    if max_len == 0 {
        return None;
    }
    for len in (1..=max_len).rev() {
        let candidate = &slice[..len];
        if let Some(&(_, kana)) = ROMAJI_TABLE.iter().find(|&&(r, _)| r == candidate) {
            return Some((kana, len));
        }
    }
    None
}

fn is_vowel_or_y(b: u8) -> bool {
    matches!(b, b'a' | b'i' | b'u' | b'e' | b'o' | b'y')
}

fn is_sokuon_consonant(b: u8) -> bool {
    matches!(
        b,
        b'b' | b'c' | b'd' | b'f' | b'g' | b'h' | b'j' | b'k' | b'p' | b'q' | b'r' | b's' | b't'
            | b'v' | b'w' | b'x' | b'z'
    )
}

fn normalize_input_for_romaji(input: &str) -> String {
    let hira = katakana_to_hiragana(input);
    let mut out = String::with_capacity(hira.len());
    for ch in hira.chars() {
        match ch {
            'A'..='Z' => out.push(ch.to_ascii_lowercase()),
            'ā' | 'Ā' => out.push_str("aa"),
            'ī' | 'Ī' => out.push_str("ii"),
            'ū' | 'Ū' => out.push_str("uu"),
            'ē' | 'Ē' => out.push_str("ee"),
            'ō' | 'Ō' => out.push_str("ou"),
            // Fullwidth ASCII letters/hyphen
            'Ａ'..='Ｚ' => out.push(char::from_u32((ch as u32) - 0xFF21 + b'a' as u32).unwrap()),
            'ａ'..='ｚ' => out.push(char::from_u32((ch as u32) - 0xFF41 + b'a' as u32).unwrap()),
            _ => out.push(ch),
        }
    }
    out
}

/// Strictly convert romaji runs inside `input` to hiragana.
/// Returns `None` if any ASCII letter cannot be cleanly converted (e.g. `"test"`, `"cat"`).
pub fn convert_to_hiragana_strict(input: &str, strip_whitespace: bool) -> Option<String> {
    let normalized = normalize_input_for_romaji(input);
    let bytes = normalized.as_bytes();
    let mut out = String::with_capacity(normalized.len());
    let mut i = 0usize;
    let mut last_was_kana = false;

    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii() {
            let ch = b as char;
            if ch.is_ascii_whitespace() {
                if !strip_whitespace {
                    out.push(ch);
                }
                i += 1;
                continue;
            }
            if ch == '-' && last_was_kana {
                out.push('ー');
                i += 1;
                continue;
            }
            if !b.is_ascii_lowercase() {
                out.push(ch);
                last_was_kana = false;
                i += 1;
                continue;
            }

            let rest = &normalized[i..];

            // Explicit n' -> ん
            if rest.starts_with("n'") {
                out.push('ん');
                last_was_kana = true;
                i += 2;
                continue;
            }

            // Double 'n': nn before vowel/y emits ん and leaves second n for na/ni/nu/ne/no/ny*;
            // otherwise consumes both n's as a single ん.
            if rest.starts_with("nn") {
                out.push('ん');
                last_was_kana = true;
                if bytes.get(i + 2).copied().is_some_and(is_vowel_or_y) {
                    i += 1;
                } else {
                    i += 2;
                }
                continue;
            }

            // Hepburn 'tch' -> っ + ch...
            if rest.starts_with("tch") {
                out.push('っ');
                last_was_kana = true;
                i += 1;
                continue;
            }

            // Standard table match (longest 1..=4 char sequence)
            if let Some((kana, consumed)) = lookup_romaji(rest) {
                out.push_str(kana);
                last_was_kana = true;
                i += consumed;
                continue;
            }

            // Sokuon double consonant (kk, tt, ss, pp, cc, ...)
            if is_sokuon_consonant(b) && bytes.get(i + 1) == Some(&b) {
                out.push('っ');
                last_was_kana = true;
                i += 1;
                continue;
            }

            // Traditional Hepburn m before b/p/m (shimbun, sempai, amma)
            if b == b'm' && matches!(bytes.get(i + 1), Some(b'b' | b'p' | b'm')) {
                out.push('ん');
                last_was_kana = true;
                i += 1;
                continue;
            }

            // Syllabic n before non-vowel/non-y or at end of string
            if b == b'n' && !bytes.get(i + 1).copied().is_some_and(is_vowel_or_y) {
                out.push('ん');
                last_was_kana = true;
                i += 1;
                continue;
            }

            // Unconvertible ASCII letter (likely English or incomplete consonant)
            return None;
        } else {
            let ch = normalized[i..].chars().next()?;
            let len = ch.len_utf8();
            if ch.is_whitespace() {
                if !strip_whitespace {
                    out.push(ch);
                }
            } else {
                out.push(ch);
                last_was_kana = matches!(ch as u32, 0x3041..=0x3096 | 0x309D..=0x309E | 0x30FC);
            }
            i += len;
        }
    }

    Some(out)
}

#[derive(Debug, Clone)]
pub struct JapaneseSearchQuery {
    pub raw: String,
    raw_lower_ascii: Option<Vec<u8>>,
    /// Compact hiragana reading for matching `game_lines.line_reading` and reading-based
    /// token tables. Only set when the query has NO kanji and converts cleanly to kana.
    pub reading_hiragana: Option<String>,
    /// Katakana counterpart of `reading_hiragana` (for matching `words.reading` and katakana text).
    pub reading_katakana: Option<String>,
    /// Additional non-raw `line_text` needles (hiragana / katakana variants, including
    /// mixed kanji + romaji like `適当ni` -> `適当に`).
    pub text_variants: Vec<String>,
}

impl JapaneseSearchQuery {
    pub fn new(raw_query: &str) -> Self {
        let raw = raw_query.trim().to_owned();
        let raw_lower_ascii = if raw.bytes().any(|b| b.is_ascii_alphabetic()) {
            Some(raw.bytes().map(|b| b.to_ascii_lowercase()).collect())
        } else {
            None
        };

        if raw.is_empty() {
            return Self {
                raw,
                raw_lower_ascii,
                reading_hiragana: None,
                reading_katakana: None,
                text_variants: Vec::new(),
            };
        }

        let has_kanji = contains_kanji(&raw);
        let mut text_variants: Vec<String> = Vec::new();
        let mut push_variant = |candidate: String| {
            if !candidate.is_empty()
                && candidate != raw
                && !text_variants.iter().any(|existing| existing == &candidate)
            {
                text_variants.push(candidate);
            }
        };

        let converted_preserved = convert_to_hiragana_strict(&raw, false);
        let converted_compact = convert_to_hiragana_strict(&raw, true);

        let (reading_hiragana, reading_katakana) = if !has_kanji {
            if let Some(compact) = converted_compact.filter(|s| contains_kana(s)) {
                let kata = hiragana_to_katakana(&compact);
                if let Some(ref preserved) = converted_preserved {
                    push_variant(preserved.clone());
                    push_variant(hiragana_to_katakana(preserved));
                }
                push_variant(compact.clone());
                push_variant(kata.clone());
                (Some(compact), Some(kata))
            } else {
                (None, None)
            }
        } else {
            // Query contains explicit kanji: never expand into unrelated homophones via
            // line_reading, but still allow mixed kanji+romaji (e.g. `適当ni` -> `適当に`).
            if let Some(preserved) = converted_preserved {
                push_variant(preserved);
            }
            (None, None)
        };

        Self {
            raw,
            raw_lower_ascii,
            reading_hiragana,
            reading_katakana,
            text_variants,
        }
    }

    pub fn has_reading_expansion(&self) -> bool {
        self.reading_hiragana.is_some() || !self.text_variants.is_empty()
    }

    #[inline]
    fn contains_raw(&self, haystack: &str) -> bool {
        let Some(ref needle) = self.raw_lower_ascii else {
            return haystack.contains(&self.raw);
        };
        let hay = haystack.as_bytes();
        let nlen = needle.len();
        if nlen == 0 {
            return true;
        }
        if hay.len() < nlen {
            return false;
        }
        let first = needle[0];
        let first_upper = first.to_ascii_uppercase();
        let limit = hay.len() - nlen;
        let mut i = 0;
        while i <= limit {
            let b = hay[i];
            if (b == first || b == first_upper)
                && hay[i..i + nlen]
                    .iter()
                    .zip(needle.iter())
                    .all(|(h, n)| h.to_ascii_lowercase() == *n)
            {
                return true;
            }
            i += 1;
        }
        false
    }

    /// Match a dialogue line given its `line_text` and optional stored `line_reading`.
    pub fn matches_line(&self, line_text: &str, line_reading: Option<&str>) -> bool {
        if self.raw.is_empty() {
            return true;
        }
        if self.contains_raw(line_text) {
            return true;
        }
        for variant in &self.text_variants {
            if line_text.contains(variant.as_str()) {
                return true;
            }
        }
        if let Some(ref reading_needle) = self.reading_hiragana {
            if let Some(stored) = line_reading.filter(|r| !r.is_empty()) {
                if stored.contains(reading_needle.as_str()) {
                    return true;
                }
            }
            // Also normalize katakana/halfwidth katakana in line_text on the fly
            // when line_reading isn't stored yet.
            if line_reading.is_none_or(str::is_empty)
                && line_text
                    .chars()
                    .any(|c| matches!(c as u32, 0x30A1..=0x30F6 | 0x30FD..=0x30FE | 0xFF66..=0xFF9F))
            {
                let hira = katakana_to_hiragana(line_text);
                if hira.contains(reading_needle.as_str()) {
                    return true;
                }
            }
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_romaji_to_hiragana_across_hepburn_and_ime_rules() {
        let cases = [
            ("tekitou", Some("てきとう")),
            ("TEKITOU", Some("てきとう")),
            ("tekitouni", Some("てきとうに")),
            ("tekitou ni", Some("てきとうに")),
            ("gakkou", Some("がっこう")),
            ("kitte", Some("きって")),
            ("matcha", Some("まっちゃ")),
            ("maccha", Some("まっちゃ")),
            ("konnichiwa", Some("こんにちわ")),
            ("konnichiha", Some("こんにちは")),
            ("konna", Some("こんな")),
            ("annai", Some("あんない")),
            ("hon", Some("ほん")),
            ("honn", Some("ほん")),
            ("hon'ya", Some("ほんや")),
            ("kin'en", Some("きんえん")),
            ("shimbun", Some("しんぶん")),
            ("sempai", Some("せんぱい")),
            ("kanji", Some("かんじ")),
            ("ge-mu", Some("げーむ")),
            ("ra-men", Some("らーめん")),
            ("chotto", Some("ちょっと")),
            ("futsuu", Some("ふつう")),
            ("tekitō", Some("てきとう")),
            ("テキトウ", Some("てきとう")),
            ("ﾃｷﾄｳ", Some("てきとう")),
            ("ﾃﾞﾊﾞｯｸﾞ", Some("でばっぐ")),
            // Non-romaji English / incomplete trailing consonants must not produce kana
            ("test", None),
            ("cat", None),
            ("start", None),
            ("tekit", None),
        ];
        for (input, expected) in cases {
            assert_eq!(
                convert_to_hiragana_strict(input, true).as_deref(),
                expected,
                "input={input:?}"
            );
        }
    }

    #[test]
    fn search_query_matches_romaji_hiragana_katakana_and_kanji_readings() {
        let q = JapaneseSearchQuery::new("tekitou");
        assert_eq!(q.reading_hiragana.as_deref(), Some("てきとう"));
        assert_eq!(q.reading_katakana.as_deref(), Some("テキトウ"));
        assert!(q.matches_line("それは適当に選んだ", Some("それはてきとうにえらんだ")));
        assert!(q.matches_line("てきとうにやる", Some("")));
        assert!(q.matches_line("テキトウだ", None));
        assert!(q.matches_line("TEKITOU mode", None));
        assert!(!q.matches_line("全然違う文", Some("ぜんぜんちがうぶん")));

        // Hiragana -> Kanji
        let hira_q = JapaneseSearchQuery::new("てきとう");
        assert!(hira_q.matches_line("それは適当に選んだ", Some("それはてきとうにえらんだ")));
        assert!(hira_q.matches_line("テキトウ", None));

        // Multi-word phrase across token boundaries
        let phrase_q = JapaneseSearchQuery::new("tekitou ni eranda");
        assert!(phrase_q.matches_line("それは適当に選んだ", Some("それはてきとうにえらんだ")));

        // Explicit kanji must NOT match unrelated homophones via reading
        let kanji_q = JapaneseSearchQuery::new("適当");
        assert_eq!(kanji_q.reading_hiragana, None);
        assert!(kanji_q.matches_line("適当な選択", Some("てきとうなせんたく")));
        assert!(!kanji_q.matches_line("敵党の勝利", Some("てきとうのしょうり")));

        // Mixed kanji + romaji
        let mixed_q = JapaneseSearchQuery::new("適当ni");
        assert!(mixed_q.matches_line("適当に選んだ", Some("てきとうにえらんだ")));

        // English search must not falsely match Japanese
        let eng_q = JapaneseSearchQuery::new("test");
        assert_eq!(eng_q.reading_hiragana, None);
        assert!(eng_q.matches_line("This is a TEST line", None));
        assert!(!eng_q.matches_line("適当なテスト", Some("てきとうなてすと")));
    }
}
