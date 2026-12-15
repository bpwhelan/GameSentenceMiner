//! Eligibility and per-note media budgets for repeat encounters.
use crate::config::{AnkiCard, AnkiConfig, AnkiFieldConfig};
use crate::text::{html_unescape_basic, remove_html_and_cloze_tags};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::sync::LazyLock;

pub const WATCH_TAG: &str = "gsm_watch";

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Options {
    pub enabled: bool,
    #[serde(default)]
    pub tags: Vec<String>,
    pub unvoiced: bool,
    pub leeches: bool,
    pub young: bool,
    pub screenshots: usize,
    pub audio: usize,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            enabled: false,
            tags: Vec::new(),
            unvoiced: false,
            leeches: false,
            young: false,
            screenshots: 3,
            audio: 3,
        }
    }
}

pub fn normalized(html: &str) -> String {
    static BREAK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)<br\b[^>]*>").unwrap());
    html_unescape_basic(&remove_html_and_cloze_tags(&BREAK.replace_all(html, " ")))
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

fn quote(term: &str) -> String {
    format!("\"{}\"", term.replace('\\', "\\\\").replace('"', "\\\""))
}

/// The young-card search uses card scheduling state, including learning siblings.
pub fn query(anki: &AnkiConfig) -> String {
    let mut terms = vec![format!("tag:{WATCH_TAG}")];
    for tag in &anki.encounters.tags {
        // Anki's tag regex matches a single literal tag, including names like "none" or "a*b".
        let literal = regex::escape(tag).replace('"', r"\x22");
        terms.push(format!(r#""tag:re:^{literal}$""#));
    }
    if anki.encounters.leeches {
        terms.push("tag:leech".into());
    }
    if anki.encounters.young {
        terms.extend(["is:new".into(), "is:learn".into()]);
    }
    if anki.encounters.unvoiced && anki.sentence_audio.is_active() {
        terms.push("tag:unvoiced".into());
        terms.push(quote(&format!("{}:", anki.sentence_audio.name)));
    }
    let mut query = format!("({})", terms.join(" OR "));
    if !anki.note_type.trim().is_empty() {
        query.push(' ');
        query.push_str(&quote(&format!("note:{}", anki.note_type)));
    }
    query
}

#[derive(Clone, Copy, Default, Debug, PartialEq, Eq)]
pub struct Budget {
    pub audio: bool,
    pub screenshot: bool,
    pub paired_screenshot: bool,
}

pub fn tagged(note: &AnkiCard, tag: &str) -> bool {
    let tag = tag.to_lowercase();
    note.tags.iter().any(|t| t.to_lowercase() == tag)
}

impl Budget {
    pub fn for_note(anki: &AnkiConfig, note: &AnkiCard, young: bool) -> Option<Self> {
        static IMAGE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)<img\b").unwrap());
        static SOUND: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"(?i)\[sound:[^\]]+\]|<audio\b").unwrap());
        let options = &anki.encounters;
        let ordinary = tagged(note, WATCH_TAG)
            || options.tags.iter().any(|tag| tagged(note, tag))
            || options.leeches && tagged(note, "leech")
            || options.young && young;
        let mapped = |f: &AnkiFieldConfig| {
            (f.is_active() && f.name != anki.word.name && f.name != anki.sentence.name)
                .then(|| note.get_field(&f.name))
                .flatten()
        };
        let sound = mapped(&anki.sentence_audio);
        let picture = mapped(&anki.picture);
        let audio_count = sound.map_or(0, |s| SOUND.find_iter(s).count());
        let unvoiced = options.unvoiced && (audio_count == 0 || tagged(note, "unvoiced"));
        let audio = sound.is_some() && (ordinary || unvoiced) && audio_count < options.audio;
        let paired_screenshot = picture.is_some() && options.screenshots > 0;
        let screenshot = ordinary
            && paired_screenshot
            && IMAGE.find_iter(picture.unwrap_or("")).count() < options.screenshots;
        (audio || screenshot).then_some(Self {
            audio,
            screenshot,
            paired_screenshot,
        })
    }
}

pub fn previous_sentences(html: &str) -> impl Iterator<Item = String> + '_ {
    static GROUP: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)<[^>]*\sdata-group-id\s*=[^>]*>").unwrap());
    GROUP.split(html).map(normalized).filter(|s| !s.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn note(tags: &[&str]) -> AnkiCard {
        AnkiCard::from_anki_connect(
            &json!({"noteId":12,"tags":tags,"modelName":"Kiku","cards":[13],
            "fields":{"SentenceAudio":{"value":""},"Picture":{"value":"<IMG src='one.png'>"}}}),
        )
        .unwrap()
    }

    #[test]
    fn paired_screenshot_can_exceed_cap_but_zero_disables_it() {
        let mut a = AnkiConfig::default();
        a.encounters.screenshots = 1;
        let card = note(&[WATCH_TAG]);
        let budget = Budget::for_note(&a, &card, false).unwrap();
        assert_eq!(
            budget,
            Budget {
                audio: true,
                screenshot: false,
                paired_screenshot: true
            }
        );
        a.encounters.screenshots = 0;
        assert!(
            !Budget::for_note(&a, &card, false)
                .unwrap()
                .paired_screenshot
        );
        a.encounters.audio = 0;
        assert!(Budget::for_note(&a, &card, false).is_none());
    }

    #[test]
    fn unvoiced_only_requires_voice_and_young_uses_scheduling() {
        let mut a = AnkiConfig::default();
        a.encounters.unvoiced = true;
        let mut card = note(&[]);
        assert!(!Budget::for_note(&a, &card, false).unwrap().screenshot);
        card.set_field_value("SentenceAudio", "[sound:old.mp3]".into());
        assert!(Budget::for_note(&a, &card, false).is_none());
        a.encounters.young = true;
        assert!(Budget::for_note(&a, &card, true).unwrap().screenshot);
        a.encounters.leeches = true;
        card.tags.push("Leech".into());
        assert!(Budget::for_note(&a, &card, false).unwrap().screenshot);
        assert!(query(&a).contains("is:new OR is:learn"));
    }

    #[test]
    fn configured_tags_are_literal_alternatives_for_audio_and_screenshots() {
        let mut a = AnkiConfig::default();
        a.encounters.tags = vec!["tts".into(), r#"Étude::A*(2)""#.into()];
        let search = query(&a);
        assert!(search.contains(r#""tag:re:^tts$""#));
        assert!(search.contains(r#""tag:re:^Étude::A\*\(2\)\x22$""#));
        for tag in ["TTS", r#"ÉTUDE::a*(2)""#, WATCH_TAG] {
            let budget = Budget::for_note(&a, &note(&[tag]), false).unwrap();
            assert!(budget.audio && budget.screenshot);
        }
        for tag in ["tts::child", "pretts", "Étude::Ab2"] {
            assert!(Budget::for_note(&a, &note(&[tag]), false).is_none());
        }
        a.encounters.tags.clear();
        assert!(Budget::for_note(&a, &note(&["tts"]), false).is_none());
        assert!(Budget::for_note(&a, &note(&[WATCH_TAG]), false).is_some());
    }

    #[test]
    fn repeated_sentence_matches_an_individual_formatted_group() {
        let html =
            "<span data-group-id='7'>One &amp; two</span><span data-group-id=8><b>Three</b></span>";
        assert_eq!(
            previous_sentences(html).collect::<Vec<_>>(),
            ["one & two", "three"]
        );
        assert_eq!(normalized("a\nb"), normalized("<b>a</b><br>b"));
    }
}
