use crate::anki_connect::Collection;
use gsm_mining::{
    config::{AnkiCard, AnkiConfig},
    encounters::{normalized, previous_sentences, query, Budget},
};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

#[derive(Clone)]
pub(super) struct Target {
    pub id: u64,
    pub word: String,
    pub model: String,
    pub budget: Budget,
    pub young: bool,
    sentences: Vec<String>,
}

impl Target {
    pub fn from_note(note: &AnkiCard, config: &AnkiConfig, young: bool) -> Option<Self> {
        if !config.sentence.is_active()
            || config.sentence.name == config.word.name
            || (!config.note_type.is_empty() && note.model_name != config.note_type)
        {
            return None;
        }
        let word = normalized(note.get_field(&config.word.name)?);
        if word.is_empty() {
            return None;
        }
        Some(Self {
            id: note.note_id,
            word,
            model: note.model_name.clone(),
            young,
            budget: Budget::for_note(config, note, young)?,
            sentences: previous_sentences(note.get_field(&config.sentence.name)?).collect(),
        })
    }

    pub fn accepts(&self, sentence: &str) -> bool {
        !self.sentences.iter().any(|s| s == sentence)
    }
}

#[derive(Default)]
pub(super) struct Index {
    words: HashMap<String, Vec<Target>>,
    longest: usize,
}

pub(super) async fn ids(anki: &Collection<'_>, query: String) -> Result<Vec<u64>, String> {
    anki.call("findNotes", json!({"query":query}), |r| {
        serde_json::from_str(r.get()).map_err(|e| e.to_string())
    })
    .await
}

fn restrict(query: String, ids: &[u64]) -> String {
    format!(
        "{query} nid:{}",
        ids.iter().map(u64::to_string).collect::<Vec<_>>().join(",")
    )
}

pub(super) async fn young_notes(
    anki: &Collection<'_>,
    config: &AnkiConfig,
    page: &[u64],
) -> Result<HashSet<u64>, String> {
    if !config.encounters.young {
        return Ok(HashSet::new());
    }
    Ok(ids(anki, restrict("(is:new OR is:learn)".into(), page))
        .await?
        .into_iter()
        .collect())
}

impl Index {
    pub fn is_empty(&self) -> bool {
        self.words.is_empty()
    }

    // Check dictionary spellings and phrases only at real token boundaries.
    pub fn match_surfaces(
        &self,
        text: &str,
        spans: &[std::ops::Range<usize>],
        words: &mut HashSet<String>,
    ) {
        for (i, start) in spans.iter().enumerate() {
            for end in &spans[i..] {
                if end.end - start.start > self.longest {
                    break;
                }
                if let Some(key) = text
                    .get(start.start..end.end)
                    .filter(|s| self.words.contains_key(*s))
                {
                    words.insert(key.to_owned());
                }
            }
        }
    }

    pub fn matches(&self, words: HashSet<String>, sentence: &str) -> Vec<Target> {
        words
            .iter()
            .filter_map(|w| self.words.get(w))
            .flatten()
            .filter(|t| t.accepts(sentence))
            .cloned()
            .collect()
    }

    /// Replace a complete snapshot, or just the notes GSM has changed since the last line.
    /// Build replacement entries before mutating the live index on a partial Anki failure.
    pub async fn refresh(
        &mut self,
        anki: &Collection<'_>,
        config: &AnkiConfig,
        changed: Option<&[u64]>,
        pending: &HashSet<u64>,
    ) -> Result<(), String> {
        let query = query(config);
        let mut candidates = Vec::new();
        if let Some(changed) = changed {
            for page in changed.chunks(250) {
                candidates.extend(ids(anki, restrict(query.clone(), page)).await?);
            }
        } else {
            candidates = ids(anki, query).await?;
        }
        candidates.retain(|id| !pending.contains(id));
        let mut updated = Self::default();
        for page in candidates.chunks(250) {
            let young = young_notes(anki, config, page).await?;
            let rows = anki
                .call("notesInfo", json!({"notes":page}), |raw| {
                    let rows: Vec<Value> =
                        serde_json::from_str(raw.get()).map_err(|e| e.to_string())?;
                    rows.iter()
                        .filter(|row| row.get("noteId").is_some())
                        .map(AnkiCard::from_anki_connect)
                        .collect::<Result<Vec<_>, _>>()
                })
                .await?;
            for note in rows {
                if let Some(target) =
                    Target::from_note(&note, config, young.contains(&note.note_id))
                {
                    updated
                        .words
                        .entry(target.word.clone())
                        .or_default()
                        .push(target);
                }
            }
        }
        if let Some(changed) = changed {
            let changed: HashSet<_> = changed.iter().copied().collect();
            self.words.retain(|_, values| {
                values.retain(|t| !changed.contains(&t.id));
                !values.is_empty()
            });
            for (word, targets) in updated.words {
                self.words.entry(word).or_default().extend(targets);
            }
        } else {
            *self = updated;
        }
        self.longest = self.words.keys().map(String::len).max().unwrap_or(0);
        Ok(())
    }
}
