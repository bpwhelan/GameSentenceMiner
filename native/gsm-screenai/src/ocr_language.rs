use std::collections::HashSet;

pub fn screenai_recognizers(language: &str) -> Option<HashSet<String>> {
    // Kanji-only lines may be taken for Chinese, and hanzi ones for Japanese: both recognizers read them.
    if matches!(language, "ja" | "zh" | "yue") {
        return Some(["Jpan", "Hani"].into_iter().map(String::from).collect());
    }
    let scripts: &[&str] = match language {
        "aii" => &["Syriac"],
        "ar" | "arz" | "fa" => &["Arabic"],
        "be" | "bg" | "mn" | "ru" | "uk" => &["Cyrillic"],
        "sh" => &["Latin", "Cyrillic"],
        "el" | "grc" => &["Greek"],
        "he" | "yi" => &["Hebrew"],
        "hi" => &["Devanagari"],
        "hy" => &["Armenian"],
        "ka" => &["Georgian"],
        "kn" => &["Kannada"],
        "km" => &["Khmer"],
        "ko" => &["Hangul"],
        "lo" => &["Lao"],
        "th" => &["Thai"],
        "br" | "cs" | "cy" | "da" | "de" | "en" | "eo" | "es" | "et" | "eu" | "fi" | "fr"
        | "ga" | "gd" | "gv" | "haw" | "hu" | "id" | "it" | "kw" | "la" | "lv" | "mt" | "nl"
        | "no" | "pl" | "pt" | "ro" | "sga" | "sq" | "sv" | "tl" | "tok" | "tr" | "vi" => {
            &["Latin"]
        }
        _ => return None,
    };
    // Latin is the general recognizer's; Screen AI has none of its own for Armenian or Syriac.
    let mut set = HashSet::new();
    for &script in scripts {
        let code = match script {
            "Arabic" => Some("Arab"),
            "Cyrillic" => Some("Cyrl"),
            "Greek" => Some("Grek"),
            "Hebrew" => Some("Hebr"),
            "Devanagari" => Some("Deva"),
            "Georgian" => Some("Geor"),
            "Kannada" => Some("Knda"),
            "Khmer" => Some("Khmr"),
            "Hangul" => Some("Kore"),
            "Lao" => Some("Laoo"),
            "Thai" => Some("Thai"),
            _ => None,
        };
        if let Some(code) = code {
            set.insert(code.to_owned());
        }
    }
    Some(set)
}
