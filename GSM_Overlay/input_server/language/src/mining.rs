//! Sudachi Mode B words as stored in GSM's historical vocabulary tables.
use regex::Regex;
use std::{
    borrow::Cow,
    sync::{Arc, LazyLock},
};
use sudachi::analysis::{stateless_tokenizer::StatelessTokenizer, Mode, Tokenize};
use sudachi::dic::dictionary::JapaneseDictionary;
use unicode_normalization::UnicodeNormalization;

#[derive(Clone)]
pub struct MiningDictionary(pub(crate) Arc<JapaneseDictionary>);

pub fn analysis_text(input: &str) -> Cow<'_, str> {
    // Match the Python client's ordered replacements. A removed tag can join
    // two pieces of sound/type markup, so a single regex pass isn't equivalent.
    static MARKUP: LazyLock<[Regex; 3]> = LazyLock::new(|| {
        [
            Regex::new(r"<[^<>]+>").unwrap(),
            Regex::new(r"\[sound:[^\]]+\]").unwrap(),
            Regex::new(r"\[\[type:[^\]]+\]\]").unwrap(),
        ]
    });
    let input = input.trim_matches(|c: char| c.is_whitespace() || matches!(c, '\x1c'..='\x1f'));
    let mut text = Cow::Borrowed(input);
    if text.contains('\n') {
        text = Cow::Owned(text.replace('\n', " "));
    }
    if text.contains('～') {
        text = Cow::Owned(text.replace('～', "~"));
    }
    if text.contains(['<', '[']) {
        for re in MARKUP.iter() {
            if let Cow::Owned(replaced) = re.replace_all(&text, "") {
                text = Cow::Owned(replaced);
            }
        }
        let trimmed =
            text.trim_matches(|c: char| c.is_whitespace() || matches!(c, '\x1c'..='\x1f'));
        if trimmed.len() != text.len() {
            return Cow::Owned(trimmed.to_owned());
        }
    }
    text
}

fn stored_pos<'a>(primary: &'a str, secondary: Option<&str>) -> Option<&'a str> {
    match primary {
        "記号" | "補助記号" | "空白" | "その他" => None,
        "感動詞" if secondary == Some("フィラー") => Some("フィラー"),
        "フィラー" => Some("感動詞"),
        "接頭詞" => Some("接頭辞"),
        "名詞" | "動詞" | "形容詞" | "形状詞" | "副詞" | "助動詞" | "助詞" | "感動詞"
        | "接続詞" | "接頭辞" | "接尾辞" | "連体詞" | "代名詞" => Some(primary),
        _ => Some(""),
    }
}

pub fn contains_kanji(text: &str) -> bool {
    text.chars().any(|ch| {
        matches!(
            ch as u32,
            0x3005 | 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF | 0x20000..=0x2A6DF
        )
    })
}

pub fn contains_katakana(text: &str) -> bool {
    text.chars().any(|ch| {
        matches!(
            ch as u32,
            0x30A1..=0x30F6 | 0x30FD..=0x30FE | 0xFF66..=0xFF9F
        )
    })
}

/// Normalize kana/NFKC into compact hiragana (stripping whitespace) for search indexing.
pub fn katakana_to_hiragana_compact(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.nfkc() {
        if ch.is_whitespace() {
            continue;
        }
        let mapped = match ch as u32 {
            0x30A1..=0x30F6 | 0x30FD..=0x30FE => char::from_u32((ch as u32) - 0x60).unwrap_or(ch),
            _ => ch,
        };
        out.push(mapped);
    }
    out
}

/// Compute a search reading for text that does not contain kanji.
/// Returns `Some("")` when neither kanji nor katakana is present, `Some(hira)`
/// when katakana is present, or `None` when Sudachi is needed for kanji.
pub fn non_kanji_reading(text: &str) -> Option<String> {
    if contains_kanji(text) {
        return None;
    }
    if contains_katakana(text) {
        Some(katakana_to_hiragana_compact(text))
    } else {
        Some(String::new())
    }
}

impl MiningDictionary {
    /// Compute the compact hiragana search reading for a sentence.
    /// Non-kanji segments keep their surface (converted to hiragana) so particles,
    /// numbers, and symbols aren't altered; kanji segments use Sudachi's contextual
    /// `reading_form()`.
    pub fn hiragana_reading(&self, text: &str) -> Result<String, String> {
        if let Some(simple) = non_kanji_reading(text) {
            return Ok(simple);
        }
        let tokenizer = StatelessTokenizer::new(self.0.clone());
        let morphemes = tokenizer
            .tokenize(text, Mode::B, false)
            .map_err(|e| e.to_string())?;
        let mut out = String::with_capacity(text.len());
        for morph in morphemes.iter() {
            let surface_ref = morph.surface();
            let surface: &str = &surface_ref;
            if surface.trim().is_empty() {
                continue;
            }
            let piece = if contains_kanji(surface) {
                let reading = morph.reading_form();
                if reading.is_empty() {
                    surface
                } else {
                    reading
                }
            } else {
                surface
            };
            out.push_str(&katakana_to_hiragana_compact(piece));
        }
        Ok(out)
    }

    pub fn visit_words(
        &self,
        text: &str,
        mut visit: impl FnMut(&str, &str, &str),
    ) -> Result<(), String> {
        self.visit_tokens(text, |word, reading, pos, _| visit(word, reading, pos))
    }

    pub fn visit_tokens(
        &self,
        text: &str,
        mut visit: impl FnMut(&str, &str, &str, std::ops::Range<usize>),
    ) -> Result<(), String> {
        let tokenizer = StatelessTokenizer::new(self.0.clone());
        let morphemes = tokenizer
            .tokenize(text, Mode::B, false)
            .map_err(|e| e.to_string())?;
        for morph in morphemes.iter() {
            let tags = morph.part_of_speech();
            let Some(pos) = stored_pos(
                tags.first().map(String::as_str).unwrap_or(""),
                tags.get(1).map(String::as_str),
            ) else {
                continue;
            };
            let surface = morph.surface();
            if surface.trim().is_empty() {
                continue;
            }
            let lemma = morph.dictionary_form();
            let word = if lemma.is_empty() { &surface } else { lemma };
            if !word.trim().is_empty() {
                visit(word, morph.reading_form(), pos, morph.begin()..morph.end());
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn strips_markup_in_client_order_and_retains_plain_text_by_reference() {
        assert!(matches!(analysis_text(" 日本 "), Cow::Borrowed("日本")));
        assert_eq!(
            analysis_text(" [so<b>und:声]～\n[[type:語]] 日本<b>  "),
            "~  日本"
        );
        assert_eq!(analysis_text(" [sound:] <> \x1e"), "[sound:] <>");
    }
    #[test]
    fn preserves_historical_parts_of_speech() {
        assert_eq!(stored_pos("記号", None), None);
        assert_eq!(stored_pos("感動詞", Some("フィラー")), Some("フィラー"));
        assert_eq!(stored_pos("フィラー", None), Some("感動詞"));
        assert_eq!(stored_pos("接頭詞", None), Some("接頭辞"));
        assert_eq!(stored_pos("unrecognized", None), Some(""));
    }

    #[test]
    fn non_kanji_reading_handles_kana_halfwidth_and_plain_text() {
        assert_eq!(non_kanji_reading("Hello world").as_deref(), Some(""));
        assert_eq!(non_kanji_reading("それはてきとうだよ").as_deref(), Some(""));
        assert_eq!(
            non_kanji_reading("ゲーム する").as_deref(),
            Some("げーむする")
        );
        assert_eq!(non_kanji_reading("ﾃｷﾄｳ").as_deref(), Some("てきとう"));
        assert_eq!(non_kanji_reading("それは適当だ"), None);
        assert_eq!(non_kanji_reading("人々"), None);
    }

    #[test]
    #[ignore = "requires GSM_TEST_SUDACHI_DICTIONARY pointing to an installed system dictionary"]
    fn real_sudachi_generates_contextual_hiragana_readings() {
        let path = std::path::PathBuf::from(std::env::var("GSM_TEST_SUDACHI_DICTIONARY").unwrap());
        let dict = MiningDictionary(crate::sudachi::load_sudachi_dictionary(&path, &[]).unwrap());
        assert_eq!(
            dict.hiragana_reading("それは適当に選んだ").unwrap(),
            "それはてきとうにえらんだ"
        );
        assert_eq!(
            dict.hiragana_reading("ゲームを100%楽しむ").unwrap(),
            "げーむを100%たのしむ"
        );
        assert_eq!(dict.hiragana_reading("学校へ行く").unwrap(), "がっこうへいく");
    }
}
