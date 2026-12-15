//! Match frozen dialogue against a profile-local snapshot. Only matches enter
//! media extraction and Anki writes, independently of the text intake lock.
mod index;
mod media;
#[cfg(test)]
mod tests;

use super::{furigana, pipeline, MiningService};
use crate::{anki_connect::Collection, anki_group::MergeLane, desktop_state::DesktopState};
use gsm_intake::Record;
use gsm_mining::{
    config::{AnkiCard, ProfileConfig},
    encounters::{normalized, tagged, Budget},
    policy::image_tags,
    text::{html_escape_attr, now_epoch},
};
use index::{Index, Target};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};
use tokio::sync::{mpsc, Semaphore};
use unicode_segmentation::UnicodeSegmentation;

pub(crate) type Sender = mpsc::Sender<Arc<Record>>;
type Lifetime = mpsc::WeakSender<Arc<Record>>;
const REFRESH: Duration = Duration::from_secs(300);

struct Watch {
    app: AppHandle,
    config: ProfileConfig,
    dictionary: &'static str,
    url: reqwest::Url,
    active: Lifetime,
    reload: AtomicBool,
}

pub(crate) fn start(
    app: &AppHandle,
    mut config: ProfileConfig,
    dictionary: &'static str,
) -> Sender {
    if !config.audio.enabled {
        config.anki.encounters.audio = 0;
    }
    if !config.screenshot.enabled {
        config.anki.encounters.screenshots = 0;
    }
    let (sender, receiver) = mpsc::channel(128);
    match reqwest::Url::parse(&config.anki.url) {
        Ok(url) if matches!(url.scheme(), "http" | "https") => {
            let watch = Arc::new(Watch {
                app: app.clone(),
                config,
                dictionary,
                url,
                active: sender.downgrade(),
                reload: true.into(),
            });
            tauri::async_runtime::spawn(watch.run(receiver));
        }
        _ => crate::desktop_log::warn(app, "repeat encounters", "Invalid AnkiConnect URL"),
    }
    sender
}

impl Watch {
    async fn run(self: Arc<Self>, mut lines: mpsc::Receiver<Arc<Record>>) {
        let http = self.app.state::<DesktopState>().http.clone();
        let anki = Collection {
            client: &http,
            url: &self.url,
            api_key: self.config.anki.api_key(),
        };
        let service = self.app.state::<Arc<MiningService>>().inner().clone();
        let slots = Arc::new(Semaphore::new(3));
        let mut index = Index::default();
        let mut profile = String::new();
        let mut refresh = Instant::now();
        let mut retry = Instant::now();
        while let Some(line) = lines.recv().await {
            if self.active.upgrade().is_none() {
                break;
            }
            let at = line.captured_at_utc.timestamp_micros() as f64 / 1e6;
            if line.relay_only
                || line.text.is_empty()
                || now_epoch() - at >= self.config.obs.replay_buffer_duration_seconds as f64
                || Instant::now() < retry
            {
                continue;
            }
            let full = self.reload.swap(false, Ordering::AcqRel) || Instant::now() >= refresh;
            let dirty: Vec<_> = service.encounter_updates.lock().unwrap().drain().collect();
            if full || !dirty.is_empty() {
                let loaded = async {
                    let current = pipeline::anki_active_profile(&anki).await?;
                    if current.is_empty() {
                        return Err("Anki has no active profile".into());
                    }
                    let changed = (!full && profile == current).then_some(dirty.as_slice());
                    let app = self.app.clone();
                    let url = self.config.anki.url.clone();
                    let collection_name = current.clone();
                    let pending = tauri::async_runtime::spawn_blocking(move || {
                        crate::card_dialog::pending_note_ids(&app, &url, &collection_name)
                    })
                    .await
                    .map_err(|e| e.to_string())?;
                    index
                        .refresh(&anki, &self.config.anki, changed, &pending)
                        .await?;
                    if changed.is_none() {
                        refresh = Instant::now() + REFRESH;
                    }
                    profile = current;
                    Ok::<_, String>(())
                }
                .await;
                if let Err(error) = loaded {
                    crate::desktop_log::warn(&self.app, "repeat encounters", error);
                    self.reload.store(true, Ordering::Release);
                    retry = Instant::now() + Duration::from_secs(30);
                    continue;
                }
            }
            if index.is_empty() {
                continue;
            }
            let sentence = normalized(&html_escape_attr(&line.text));
            let words = match self.words(&line.text, &index).await {
                Ok(words) => words,
                Err(error) => {
                    crate::desktop_log::warn(&self.app, "repeat encounters", error);
                    retry = Instant::now() + Duration::from_secs(30);
                    continue;
                }
            };
            let mut targets = index.matches(words, &sentence);
            targets.retain(|t| t.id < line.captured_at_utc.timestamp_millis() as u64);
            if targets.is_empty() {
                continue;
            }
            let Ok(permit) = slots.clone().acquire_owned().await else {
                break;
            };
            let (watch, profile, service) = (self.clone(), profile.clone(), service.clone());
            tauri::async_runtime::spawn(async move {
                let _permit = permit;
                if let Err(error) = watch
                    .collect(&service, &profile, &line, &sentence, targets)
                    .await
                {
                    crate::desktop_log::warn(&watch.app, "repeat encounters", error);
                }
            });
        }
    }

    async fn words(&self, text: &str, index: &Index) -> Result<HashSet<String>, String> {
        let text = gsm_sudachi::mining::analysis_text(text).to_lowercase();
        let mut words = HashSet::new();
        let mut spans = Vec::new();
        if self.config.general.target_language == "ja" {
            let language = self.app.state::<Arc<gsm_sudachi::LanguageService>>();
            let dictionary = language.mining_dictionary(self.dictionary).await?;
            dictionary.visit_tokens(&text, |lemma, _, _, span| {
                words.insert(lemma.to_lowercase());
                spans.push(span);
            })?;
        } else {
            spans.extend(
                text.unicode_word_indices()
                    .map(|(i, word)| i..i + word.len()),
            );
        }
        index.match_surfaces(&text, &spans, &mut words);
        Ok(words)
    }

    async fn same_collection(&self, anki: &Collection<'_>, profile: &str) -> Result<bool, String> {
        if self.active.upgrade().is_none() {
            return Ok(false);
        }
        if pipeline::anki_active_profile(anki).await? != profile {
            self.reload.store(true, Ordering::Release);
            return Ok(false);
        }
        Ok(self.active.upgrade().is_some())
    }

    async fn collect(
        &self,
        service: &MiningService,
        profile: &str,
        line: &Record,
        sentence: &str,
        targets: Vec<Target>,
    ) -> Result<(), String> {
        if self.active.upgrade().is_none() {
            return Ok(());
        }
        let desktop = self.app.state::<DesktopState>();
        let anki = Collection {
            client: &desktop.http,
            url: &self.url,
            api_key: self.config.anki.api_key(),
        };
        let files = media::capture(
            &self.app,
            service,
            &self.config,
            &line.line_id,
            targets.iter().any(|t| t.budget.audio),
            targets.iter().any(|t| t.budget.screenshot),
            targets
                .iter()
                .any(|t| t.budget.audio && t.budget.paired_screenshot),
        )
        .await?;
        if files.audio.is_none() && files.picture.is_none() {
            return Ok(());
        }
        let sentence_html = html_escape_attr(&line.text);
        let settings = &self.config.anki;
        let furigana = if settings.sentence_furigana.is_active()
            && self.config.general.target_language == "ja"
        {
            furigana::generate_sentence_furigana(
                self.app
                    .state::<Arc<gsm_sudachi::LanguageService>>()
                    .inner(),
                &sentence_html,
                &line.text,
            )
            .await
        } else {
            String::new()
        };
        let group_lane = self.app.state::<MergeLane>();
        let mut audio = None;
        let mut picture = None;
        for target in targets {
            let _note = service.lock_encounter_note(target.id).await;
            let _write = group_lane.lock().await;
            if !self.same_collection(&anki, profile).await? {
                return Ok(());
            }
            // A refresh can run while a different encounter is saving. Invalidate
            // only after this attempt finishes, including on an ambiguous reply.
            let _invalidate = RefreshNote {
                service,
                id: target.id,
            };
            let Some(note) = pipeline::fetch_card_by_id(&anki, target.id).await?
            else {
                continue;
            };
            let eligible = |note: &AnkiCard, young| {
                let fresh = Target::from_note(note, settings, young)?;
                (fresh.id == target.id
                    && fresh.model == target.model
                    && fresh.word == target.word
                    && fresh.accepts(sentence))
                .then_some(fresh.budget)
            };
            let Some(budget) = eligible(&note, target.young) else {
                continue;
            };
            let (sound, image) =
                choose_media(budget, files.audio.is_some(), files.picture.is_some());
            if sound && audio.is_none() {
                audio = Some(upload(&anki, files.audio.as_deref().unwrap(), "voice").await?);
            }
            if image && picture.is_none() {
                picture = Some(upload(&anki, files.picture.as_deref().unwrap(), "picture").await?);
            }
            if !sound && !image {
                continue;
            }
            if !self.same_collection(&anki, profile).await? {
                return Ok(());
            }
            let Some(note) = pipeline::fetch_card_by_id(&anki, target.id).await?
            else {
                continue;
            };
            let young = index::young_notes(&anki, settings, &[target.id]).await?;
            let Some(budget) = eligible(&note, young.contains(&target.id)) else {
                continue;
            };
            let (sound, image) = choose_media(budget, sound, image);
            if !sound && !image {
                continue;
            }
            let patch = context_patch(
                &self.config,
                &note,
                &sentence_html,
                &furigana,
                &line.scene,
                audio.as_ref().filter(|_| sound),
                picture.as_ref().filter(|_| image),
            )?;
            anki.call("updateNoteFields", json!({"note":patch}), |_| Ok(()))
                .await?;
            let saved = pipeline::fetch_card_by_id(&anki, target.id)
                .await?
                .ok_or("Encounter target disappeared during save")?;
            if !patch["fields"]
                .as_object()
                .unwrap()
                .iter()
                .all(|(k, v)| saved.get_field(k) == v.as_str())
            {
                return Err("Anki did not retain the repeat encounter. Close the note editor before the next encounter.".into());
            }
            crate::desktop_log::info(
                &self.app,
                "repeat encounters",
                format!(
                    "Added context to note {} from {} (voice={sound}, screenshot={image})",
                    target.id, line.scene
                ),
            );
            if sound && tagged(&saved, "unvoiced") {
                anki.call(
                    "removeTags",
                    json!({"notes":[target.id],"tags":"unvoiced"}),
                    |_| Ok(()),
                )
                .await?;
            }
        }
        Ok(())
    }
}

fn context_patch(
    config: &ProfileConfig,
    note: &AnkiCard,
    sentence: &str,
    furigana: &str,
    scene: &str,
    audio: Option<&String>,
    picture: Option<&String>,
) -> Result<serde_json::Value, String> {
    let settings = &config.anki;
    let mut fields = Vec::new();
    let mut seen = HashSet::from([settings.word.name.to_lowercase()]);
    let mut put = |name: &str, value: String, image, line_breaks| {
        if note.has_field(name) && seen.insert(name.to_lowercase()) {
            fields.push((name.to_owned(), value, image, line_breaks));
        }
    };
    put(&settings.sentence.name, sentence.into(), false, true);
    if settings.sentence_audio.is_active() {
        put(
            &settings.sentence_audio.name,
            audio
                .map(|name| format!("[sound:{name}]"))
                .unwrap_or_default(),
            false,
            false,
        );
    }
    if settings.picture.is_active() {
        put(
            &settings.picture.name,
            picture
                .map(|name| image_tags(std::slice::from_ref(name)))
                .unwrap_or_default(),
            true,
            false,
        );
    }
    if settings.sentence_furigana.is_active() {
        put(
            &settings.sentence_furigana.name,
            furigana.into(),
            false,
            true,
        );
    }
    if settings.game_name.is_active() {
        put(
            &settings.game_name.name,
            html_escape_attr(scene),
            false,
            false,
        );
    }
    if config.ai.enabled {
        put(&config.ai.anki_field, String::new(), false, false);
    }
    for name in &settings.field_grouping_additional_fields {
        put(name, String::new(), false, false);
    }
    crate::anki_group::encounter_patch(note, fields, settings.field_grouping_order == "back")
}

struct RefreshNote<'a> {
    service: &'a MiningService,
    id: u64,
}

impl Drop for RefreshNote<'_> {
    fn drop(&mut self) {
        self.service
            .encounter_updates
            .lock()
            .unwrap()
            .insert(self.id);
    }
}

fn choose_media(budget: Budget, audio: bool, image: bool) -> (bool, bool) {
    let sound = budget.audio && audio;
    (
        sound,
        image && (budget.screenshot || sound && budget.paired_screenshot),
    )
}

async fn upload(anki: &Collection<'_>, path: &Path, kind: &str) -> Result<String, String> {
    let source = path.to_owned();
    let hash = tauri::async_runtime::spawn_blocking(move || {
        let mut digest = Sha256::new();
        std::io::copy(&mut std::fs::File::open(source)?, &mut digest)?;
        Ok::<_, std::io::Error>(digest.finalize())
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())?;
    let extension = path
        .extension()
        .and_then(|s| s.to_str())
        .ok_or("Encounter media has no extension")?;
    let name = format!("gsm_encounter_{hash:x}_{kind}.{extension}");
    crate::anki_media::store_file(anki.client, anki.url, anki.api_key, path, &name).await
}
