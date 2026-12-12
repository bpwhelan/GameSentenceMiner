import Foundation

enum OCRLanguage {
    public static func screenAIRecognizers(for language: String) -> Set<String>? {
        // Kanji-only lines may be taken for Chinese, and hanzi ones for Japanese: both recognizers read them.
        if ["ja", "zh", "yue"].contains(language) { return ["Jpan", "Hani"] }
        guard let scripts = scripts[language] else { return nil }
        // Latin is the general recognizer's; Screen AI has none of its own for Armenian or Syriac.
        return Set(scripts.compactMap { screenAIScripts[$0] })
    }

    /// Screen AI's recognizers by the Unicode scripts in `scripts`.
    private static let screenAIScripts = [
        "Arabic": "Arab", "Cyrillic": "Cyrl", "Greek": "Grek", "Hebrew": "Hebr", "Devanagari": "Deva", "Georgian": "Geor",
        "Kannada": "Knda", "Khmer": "Khmr", "Hangul": "Kore", "Lao": "Laoo", "Thai": "Thai",
    ]

    /// The Unicode scripts each of Yomitan's other languages is written in.
    private static let scripts: [String: [String]] = {
        var scripts: [String: [String]] = [
            "aii": ["Syriac"], "ar": ["Arabic"], "arz": ["Arabic"], "fa": ["Arabic"],
            "be": ["Cyrillic"], "bg": ["Cyrillic"], "mn": ["Cyrillic"], "ru": ["Cyrillic"], "uk": ["Cyrillic"],
            "sh": ["Latin", "Cyrillic"], "el": ["Greek"], "grc": ["Greek"], "he": ["Hebrew"], "yi": ["Hebrew"],
            "hi": ["Devanagari"], "hy": ["Armenian"], "ka": ["Georgian"], "kn": ["Kannada"], "km": ["Khmer"],
            "ko": ["Hangul"], "lo": ["Lao"], "th": ["Thai"],
        ]
        for language in [
            "br", "cs", "cy", "da", "de", "en", "eo", "es", "et", "eu", "fi", "fr", "ga", "gd", "gv", "haw", "hu", "id",
            "it", "kw", "la", "lv", "mt", "nl", "no", "pl", "pt", "ro", "sga", "sq", "sv", "tl", "tok", "tr", "vi",
        ] {
            scripts[language] = ["Latin"]
        }
        return scripts
    }()

}
