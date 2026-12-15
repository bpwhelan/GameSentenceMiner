use std::sync::LazyLock;

// Ordered romanization rules from jaconv, licensed under the accompanying MIT notice.
static ROMAJI: LazyLock<Vec<(&'static str, &'static str)>> = LazyLock::new(|| {
    include_str!("romaji.tsv")
        .lines()
        .map(|line| line.split_once('\t').expect("two columns"))
        .collect()
});

pub fn hiragana(text: &str) -> String {
    text.chars()
        .map(|c| match c {
            'ァ'..='ヶ' | 'ヽ'..='ヾ' => char::from_u32(c as u32 - 0x60).unwrap(),
            _ => c,
        })
        .collect()
}
pub fn katakana(text: &str) -> String {
    text.chars()
        .map(|c| match c {
            'ぁ'..='ゖ' => char::from_u32(c as u32 + 0x60).unwrap(),
            _ => c,
        })
        .collect()
}
pub fn contains_kanji(text: &str) -> bool {
    text.chars()
        .any(|c| matches!(c, '\u{3400}'..='\u{4dbf}' | '\u{4e00}'..='\u{9fff}'))
}

pub fn is_japanese_surface(text: &str) -> bool {
    let mut has_jp = false;
    for c in text.chars() {
        match c {
            '\u{3041}'..='\u{3096}'
            | '\u{30A1}'..='\u{30FA}'
            | '\u{30FC}'
            | '\u{30FD}'..='\u{30FE}'
            | '\u{3005}'
            | '\u{3400}'..='\u{4DBF}'
            | '\u{4E00}'..='\u{9FFF}'
            | '\u{F900}'..='\u{FAFF}' => has_jp = true,
            '・' | '＝' => {}
            _ => return false,
        }
    }
    has_jp
}

fn is_vowel(b: u8) -> bool {
    matches!(b, b'a' | b'i' | b'u' | b'e' | b'o')
}

fn match_romaji_syllable(s: &str) -> Option<(usize, &'static str, bool)> {
    // Returns (bytes_consumed, hiragana, ends_with_o_sound)
    let three: Option<(&'static str, bool)> = if s.len() >= 3 {
        match &s[..3] {
            "sha" | "sya" => Some(("しゃ", false)),
            "shi" => Some(("し", false)),
            "shu" | "syu" => Some(("しゅ", false)),
            "she" => Some(("しぇ", false)),
            "sho" | "syo" => Some(("しょ", true)),
            "cha" | "tya" => Some(("ちゃ", false)),
            "chi" => Some(("ち", false)),
            "chu" | "tyu" => Some(("ちゅ", false)),
            "che" => Some(("ちぇ", false)),
            "cho" | "tyo" => Some(("ちょ", true)),
            "tsu" => Some(("つ", false)),
            "dzu" => Some(("づ", false)),
            "kya" => Some(("きゃ", false)),
            "kyu" => Some(("きゅ", false)),
            "kyo" => Some(("きょ", true)),
            "gya" => Some(("ぎゃ", false)),
            "gyu" => Some(("ぎゅ", false)),
            "gyo" => Some(("ぎょ", true)),
            "zya" | "jya" => Some(("じゃ", false)),
            "zyu" | "jyu" => Some(("じゅ", false)),
            "zyo" | "jyo" => Some(("じょ", true)),
            "dya" => Some(("ぢゃ", false)),
            "dyu" => Some(("ぢゅ", false)),
            "dyo" => Some(("ぢょ", true)),
            "nya" => Some(("にゃ", false)),
            "nyu" => Some(("にゅ", false)),
            "nyo" => Some(("にょ", true)),
            "hya" => Some(("ひゃ", false)),
            "hyu" => Some(("ひゅ", false)),
            "hyo" => Some(("ひょ", true)),
            "bya" => Some(("びゃ", false)),
            "byu" => Some(("びゅ", false)),
            "byo" => Some(("びょ", true)),
            "pya" => Some(("ぴゃ", false)),
            "pyu" => Some(("ぴゅ", false)),
            "pyo" => Some(("ぴょ", true)),
            "mya" => Some(("みゃ", false)),
            "myu" => Some(("みゅ", false)),
            "myo" => Some(("みょ", true)),
            "rya" => Some(("りゃ", false)),
            "ryu" => Some(("りゅ", false)),
            "ryo" => Some(("りょ", true)),
            _ => None,
        }
    } else {
        None
    };
    if let Some((kana, ends_o)) = three {
        return Some((3, kana, ends_o));
    }

    let two: Option<(&'static str, bool)> = if s.len() >= 2 {
        match &s[..2] {
            "ka" => Some(("か", false)),
            "ki" => Some(("き", false)),
            "ku" => Some(("く", false)),
            "ke" => Some(("け", false)),
            "ko" => Some(("こ", true)),
            "ga" => Some(("が", false)),
            "gi" => Some(("ぎ", false)),
            "gu" => Some(("ぐ", false)),
            "ge" => Some(("げ", false)),
            "go" => Some(("ご", true)),
            "sa" => Some(("さ", false)),
            "si" => Some(("し", false)),
            "su" => Some(("す", false)),
            "se" => Some(("せ", false)),
            "so" => Some(("そ", true)),
            "za" => Some(("ざ", false)),
            "zi" => Some(("じ", false)),
            "zu" => Some(("ず", false)),
            "ze" => Some(("ぜ", false)),
            "zo" => Some(("ぞ", true)),
            "ta" => Some(("た", false)),
            "ti" => Some(("ち", false)),
            "tu" => Some(("つ", false)),
            "te" => Some(("て", false)),
            "to" => Some(("と", true)),
            "da" => Some(("だ", false)),
            "di" => Some(("ぢ", false)),
            "du" => Some(("づ", false)),
            "de" => Some(("で", false)),
            "do" => Some(("ど", true)),
            "na" => Some(("な", false)),
            "ni" => Some(("に", false)),
            "nu" => Some(("ぬ", false)),
            "ne" => Some(("ね", false)),
            "no" => Some(("の", true)),
            "ha" => Some(("は", false)),
            "hi" => Some(("ひ", false)),
            "hu" | "fu" => Some(("ふ", false)),
            "he" => Some(("へ", false)),
            "ho" => Some(("ほ", true)),
            "ba" => Some(("ば", false)),
            "bi" => Some(("び", false)),
            "bu" => Some(("ぶ", false)),
            "be" => Some(("べ", false)),
            "bo" => Some(("ぼ", true)),
            "pa" => Some(("ぱ", false)),
            "pi" => Some(("ぴ", false)),
            "pu" => Some(("ぷ", false)),
            "pe" => Some(("ぺ", false)),
            "po" => Some(("ぽ", true)),
            "ma" => Some(("ま", false)),
            "mi" => Some(("み", false)),
            "mu" => Some(("む", false)),
            "me" => Some(("め", false)),
            "mo" => Some(("も", true)),
            "ya" => Some(("や", false)),
            "yu" => Some(("ゆ", false)),
            "yo" => Some(("よ", true)),
            "ra" => Some(("ら", false)),
            "ri" => Some(("り", false)),
            "ru" => Some(("る", false)),
            "re" => Some(("れ", false)),
            "ro" => Some(("ろ", true)),
            "wa" => Some(("わ", false)),
            "wi" => Some(("うぃ", false)),
            "we" => Some(("うぇ", false)),
            "wo" => Some(("を", true)),
            "ja" => Some(("じゃ", false)),
            "ji" => Some(("じ", false)),
            "ju" => Some(("じゅ", false)),
            "je" => Some(("じぇ", false)),
            "jo" => Some(("じょ", true)),
            _ => None,
        }
    } else {
        None
    };
    if let Some((kana, ends_o)) = two {
        return Some((2, kana, ends_o));
    }

    match s.as_bytes().first().copied()? {
        b'a' => Some((1, "あ", false)),
        b'i' => Some((1, "い", false)),
        b'u' => Some((1, "う", false)),
        b'e' => Some((1, "え", false)),
        b'o' => Some((1, "お", true)),
        _ => None,
    }
}

/// Strictly parse Japanese Hepburn/Kunrei romaji into hiragana.
/// Returns `None` for English words/titles or non-Japanese strings so Sudachi
/// never receives bogus readings like `King -> キング` or `First Princess -> フィルスト...`.
pub fn strict_romaji_to_hiragana(roman: &str) -> Option<String> {
    let mut normalized = String::with_capacity(roman.len());
    for ch in roman.trim().chars() {
        match ch {
            'a'..='z' => normalized.push(ch),
            'A'..='Z' => normalized.push(ch.to_ascii_lowercase()),
            'ā' | 'Ā' | 'â' | 'Â' => normalized.push_str("aa"),
            'ī' | 'Ī' | 'î' | 'Î' => normalized.push_str("ii"),
            'ū' | 'Ū' | 'û' | 'Û' => normalized.push_str("uu"),
            'ē' | 'Ē' | 'ê' | 'Ê' => normalized.push_str("ee"),
            'ō' | 'Ō' | 'ô' | 'Ô' => normalized.push_str("ou"),
            '\'' | '’' | '-' | ' ' | '\u{3000}' | '・' | '＝' => normalized.push(ch),
            _ => return None,
        }
    }
    let mut out = String::new();
    let bytes = normalized.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if matches!(b, b' ' | b'-' | b'\'')
            || normalized[i..].starts_with(['’', '\u{3000}', '・', '＝'])
        {
            let step = normalized[i..].chars().next()?.len_utf8();
            i += step;
            continue;
        }
        if !b.is_ascii_lowercase() {
            return None;
        }
        let rest = &normalized[i..];

        // Geminate consonants before a valid syllable (never at word end).
        if rest.len() >= 4
            && (rest.starts_with("tch") || rest.starts_with("cch"))
            && is_vowel(bytes[i + 3])
        {
            out.push('っ');
            i += 1;
            continue;
        }
        if rest.len() >= 3
            && bytes[i] == bytes[i + 1]
            && matches!(b, b'b' | b'd' | b'g' | b'j' | b'k' | b'p' | b's' | b't' | b'z')
            && match_romaji_syllable(&rest[1..]).is_some()
        {
            out.push('っ');
            i += 1;
            continue;
        }

        // Syllabic n / m
        if b == b'n' {
            let next = bytes.get(i + 1).copied();
            if matches!(next, Some(b'\'' | b'-')) || rest[1..].starts_with('’') {
                out.push('ん');
                i += 1 + rest[1..].chars().next()?.len_utf8();
                continue;
            }
            if next == Some(b'n') {
                let after_nn = bytes.get(i + 2).copied();
                if matches!(after_nn, Some(c) if is_vowel(c) || c == b'y') {
                    // e.g. Kanna -> か + ん + な
                    out.push('ん');
                    i += 1;
                } else {
                    // e.g. Rinn -> り + ん
                    out.push('ん');
                    i += 2;
                }
                continue;
            }
            let next_starts_na = matches!(next, Some(c) if is_vowel(c) || c == b'y');
            if !next_starts_na {
                out.push('ん');
                i += 1;
                continue;
            }
        }
        if b == b'm' {
            if let Some(b'b' | b'p' | b'm') = bytes.get(i + 1).copied() {
                out.push('ん');
                i += 1;
                continue;
            }
        }

        let (consumed, kana, ends_o) = match_romaji_syllable(rest)?;
        out.push_str(kana);
        i += consumed;

        // Long 'o' written as 'oh' (e.g. Kojiroh, Satoh, Tohno, Ohno, Tohya),
        // but NOT 'oha'/'ohi'/'oho' (e.g. Ohara -> おはら).
        if ends_o && bytes.get(i) == Some(&b'h') {
            let after_h = bytes.get(i + 1).copied();
            if !matches!(after_h, Some(c) if is_vowel(c)) {
                out.push('う');
                i += 1;
            }
        }
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

/// Derive a validated hiragana reading for Sudachi user dictionary entries.
pub fn strict_reading(original: &str, romanized: &str) -> Option<String> {
    let compact: String = original.chars().filter(|c| !c.is_whitespace()).collect();
    if compact.is_empty() || !is_japanese_surface(&compact) {
        return None;
    }
    if !contains_kanji(&compact) {
        let kana = hiragana(&compact.replace(['・', '＝'], ""));
        return (!kana.is_empty()).then_some(kana);
    }
    let hira = strict_romaji_to_hiragana(romanized)?;
    let surface_len = compact.chars().count();
    let reading_len = hira.chars().count();
    if reading_len == 0 || reading_len > surface_len * 6 + 4 {
        return None;
    }
    Some(hira)
}

pub fn reading(original: &str, romanized: &str) -> String {
    if !contains_kanji(original) {
        return hiragana(original);
    }
    let mut text = romanized.to_lowercase();
    if text.len() > 1 && text.ends_with('h') {
        text.pop();
        text.push('う');
    }
    for &(from, to) in ROMAJI.iter() {
        if text.contains(from) {
            text = text.replace(from, to);
        }
    }
    text.chars()
        .map(|c| match c {
            'a' => 'あ',
            'i' => 'い',
            'u' => 'う',
            'e' => 'え',
            'o' => 'お',
            'n' => 'ん',
            'l' => 'る',
            '~' => '〜',
            '-' => 'ー',
            c if "sdfghjklqwrtypzxcvbnm".contains(c) => 'っ',
            _ => c,
        })
        .collect()
}
