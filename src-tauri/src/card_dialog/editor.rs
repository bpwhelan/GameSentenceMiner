use super::{media_tools, string};
use crate::{assets, desktop_state::DesktopState, mining::MiningService};
use gsm_mining::{
    config::{audio_format_spec, AnkiCard, ProfileConfig},
    ffmpeg::{file_mtime_epoch, MediaTools},
    policy::{build_selected_lines_sentence, AudioEditContext},
    text::{parse_iso_to_epoch, remove_html_and_cloze_tags, GameLine},
};
use rodio::Source;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Arc,
};
use tauri::{AppHandle, Manager};

struct Picture {
    url: String,
    result: Value,
    export: Option<gsm_mining::frame_selector::Export>,
}

struct Audio {
    // Wider previews of one recording share its original card audio.
    source_id: usize,
    source: PathBuf,
    recording: Option<usize>,
    url: Option<String>,
    wav: Option<PathBuf>,
    duration: f64,
    initial_range: [f64; 2],
    initial_cuts: Vec<[f64; 2]>,
    filters: HashMap<AudioFilter, PathBuf>,
    context: Option<AudioEditContext>,
    vad: Value,
}

#[derive(Clone, Copy, Default, Deserialize, Eq, Hash, PartialEq)]
#[serde(rename_all = "camelCase")]
enum AudioFilter {
    #[default]
    None,
    BoostQuiet,
    ReduceRumble,
    ReduceNoise,
}

impl AudioFilter {
    fn graph(self) -> Option<&'static str> {
        match self {
            Self::None => None,
            Self::BoostQuiet => Some("volume=6dB,alimiter=limit=0.95:level=0:latency=1"),
            Self::ReduceRumble => Some("highpass=f=100"),
            // Pad and compensate for afftdn's 25 ms latency so the waveform stays aligned.
            Self::ReduceNoise => Some(
                "apad=pad_dur=0.025,afftdn=nr=10:nf=-45,atrim=start=0.025,asetpts=PTS-STARTPTS",
            ),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Edit {
    sentence: String,
    translation: String,
    nsfw: bool,
    #[serde(default)]
    watch_encounters: bool,
    voice: bool,
    audio: usize,
    start: f64,
    end: f64,
    cuts: Vec<[f64; 2]>,
    #[serde(default)]
    filter: AudioFilter,
    picture: usize,
    previous_picture: usize,
    dialogue: usize,
}

pub(super) struct Dialogue {
    pub lines: Vec<GameLine>,
    pub video: Option<PathBuf>,
    pub end: Option<f64>,
    pub audio_result: Value,
    pub translation_regenerated: bool,
}

pub(super) struct Editor {
    pub request: Value,
    pub config: ProfileConfig,
    pub context: Vec<GameLine>,
    replay_start: Option<f64>,
    phone_audio: Option<[f64; 2]>,
    pub future: Option<(PathBuf, f64, Vec<GameLine>)>,
    pub dialogues: Vec<Dialogue>,
    pub review: bool,
    label: String,
    dir: tempfile::TempDir,
    pictures: Vec<Picture>,
    previous: Vec<Picture>,
    audio: Vec<Audio>,
}

impl Editor {
    pub fn new(
        app: &AppHandle,
        request: Value,
        config: ProfileConfig,
        context: Vec<GameLine>,
        review: bool,
    ) -> Result<Self, String> {
        let dir = tempfile::Builder::new()
            .prefix("gsm-card-")
            .tempdir_in(app.state::<Arc<MiningService>>().temp_dir())
            .map_err(|e| e.to_string())?;
        let label = format!("card-media-{}", uuid::Uuid::new_v4().simple());
        let selected = request["selected_lines"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(crate::mining::session_review::parse_game_line_value)
            .collect::<Vec<_>>();
        let selected = if selected.is_empty() {
            crate::mining::session_review::parse_game_line_value(&request["mined_line"])
                .into_iter()
                .collect()
        } else {
            selected
        };
        let video = file(&request["video_path"]);
        let end = parse_iso_to_epoch(string(&request["anki_card_creation_time"]))
            .or_else(|| video.as_deref().and_then(file_mtime_epoch));
        let replay_start = if review {
            None
        } else {
            video
                .as_ref()
                .zip(end)
                .map(|(path, end)| end - media_tools(app).get_video_duration(path))
        };
        let phone_audio = match request.get("phone_audio_window") {
            Some(window) => serde_json::from_value(window.clone()).ok(),
            None if request["phone_capture"] == true && (request["audio_path"].is_string() || request["audio_edit_context"].is_object()) =>
                video.as_ref().zip(end).map(|(p,end)| [end - media_tools(app).get_video_duration(p),end]),
            None => None,
        };
        let mut editor = Self {
            replay_start,
            phone_audio,
            request,
            config,
            context,
            future: None,
            dialogues: vec![Dialogue {
                lines: selected,
                video,
                end,
                audio_result: Value::Null,
                translation_regenerated: false,
            }],
            review,
            label,
            dir,
            pictures: Vec::new(),
            previous: Vec::new(),
            audio: Vec::new(),
        };
        let tools = editor.scratch_tools(app);
        let picture = editor.initial_picture(&tools, false);
        let previous = editor.initial_picture(&tools, true);
        editor.pictures.push(picture);
        editor.previous.push(previous);
        let mut vad = editor.request["vad_result"].clone();
        let context = serde_json::from_value(editor.request["audio_edit_context"].clone()).ok();
        let source = if editor.request["reusing_audio"] == true {
            None
        } else {
            file(&editor.request["audio_path"])
                .or_else(|| {
                    let recording = file(&vad["trimmed_audio_path"])?;
                    // A missing synthesized clip can leave only its rejected game recording.
                    if vad["tts_used"] == true {
                        vad["tts_used"] = false.into();
                        vad["success"] = false.into();
                    }
                    Some(recording)
                })
                .or_else(|| {
                    // Older pending reviews kept the source soundtrack and line bounds only.
                    if vad["success"] != false {
                        return None;
                    }
                    let context = context.as_ref()?;
                    recover_recorded_line(&tools, &editor.config, context)
                })
        };
        let line_end = editor.request["end_time"].as_f64();
        editor.add_replay_audio(&tools, source, context, vad, line_end);
        app.state::<DesktopState>()
            .assets
            .mount(&editor.label, editor.dir.path())?;
        Ok(editor)
    }

    pub fn unmount(&self, app: &AppHandle) {
        app.state::<DesktopState>().assets.unmount(&self.label);
    }

    fn asset(&self, source: &Path, name: &str) -> Option<String> {
        let target = self.dir.path().join(name);
        std::fs::hard_link(source, &target)
            .or_else(|_| std::fs::copy(source, &target).map(|_| ()))
            .ok()?;
        Some(self.asset_url(name))
    }

    fn asset_url(&self, name: &str) -> String {
        format!("{}/{}/{name}", assets::origin(), self.label)
    }

    fn initial_picture(&self, tools: &MediaTools, previous: bool) -> Picture {
        let (path, time) = if previous {
            ("previous_screenshot_path", "previous_screenshot_timestamp")
        } else {
            ("screenshot_path", "screenshot_timestamp")
        };
        let result = self.request[path].clone();
        if let (Some(image), Some(video), Some(time)) = (
            file(&result), self.dialogues[0].video.as_deref(), self.request[time].as_f64(),
        ) {
            let name = format!("preview-{previous}.png");
            let output = self.dir.path().join(&name);
            if tools.crop_review_screenshot(&image, video, time, &self.config, &output) == Ok(true) {
                return Picture { url: self.asset_url(&name), result, export: None };
            }
        }
        self.picture(result, previous)
    }

    fn picture(&self, result: Value, previous: bool) -> Picture {
        let path = if result.is_object() {
            file(&result["items"][0]["path"])
        } else {
            file(&result)
        };
        let url = path
            .and_then(|path| {
                let extension = path.extension()?.to_str()?;
                if !extension.chars().all(|c| c.is_ascii_alphanumeric()) {
                    return None;
                }
                let key = if previous {
                    self.previous.len()
                } else {
                    self.pictures.len()
                };
                self.asset(&path, &format!("picture-{previous}-{key}.{extension}"))
            })
            .unwrap_or_default();
        Picture {
            url,
            result,
            export: None,
        }
    }

    fn scratch_tools(&self, app: &AppHandle) -> MediaTools {
        let mut tools = media_tools(app);
        tools.temp_dir = self.dir.path().to_owned();
        tools
    }

    fn add_replay_audio(
        &mut self,
        tools: &MediaTools,
        source: Option<PathBuf>,
        mut context: Option<AudioEditContext>,
        vad: Value,
        line_end: Option<f64>,
    ) -> usize {
        if let (Some(clip), Some(ctx), Some(end)) = (&source, &mut context, line_end) {
            let path = self.dir.path().join(format!("audio-{}.wav", self.audio.len()));
            if let Some((duration, range, cuts)) = replay_preview(tools, &path, ctx, end) {
                return self.push_audio(clip.clone(), context, vad, duration, range, cuts);
            }
            // A failed decode may have left an empty WAV at the fallback path.
            let _ = std::fs::remove_file(path);
        }
        // An automatic TTS fallback can coexist with the line that VAD rejected.
        let recording = (vad["tts_used"] == true && source.is_some())
            .then(|| file(&vad["trimmed_audio_path"]))
            .flatten()
            .filter(|path| Some(path) != source.as_ref());
        let key = self.add_audio(tools, source, context, vad);
        if let Some(recording) = recording {
            let id = self.add_audio(tools, Some(recording), None, json!({"success":false,"voice_detected":false}));
            self.audio[key].recording = Some(id);
        }
        key
    }

    fn add_audio(
        &mut self,
        tools: &MediaTools,
        source: Option<PathBuf>,
        mut context: Option<AudioEditContext>,
        vad: Value,
    ) -> usize {
        let key = self.audio.len();
        let name = format!("audio-{key}.wav");
        let path = self.dir.path().join(&name);
        let prepare = |source: &Path| {
            if source
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("wav"))
            {
                self.asset(source, &name)?;
            } else {
                tools.playback_wav(source, &path).ok()?;
            }
            wav_duration(&path)
        };
        // Pending reviews can still have the pre-VAD clip without the full recording.
        let condensed = source.as_ref().and_then(|_| {
            let metadata = context.as_ref()?.condensed.as_ref()?;
            let duration = prepare(&file(&vad["trimmed_audio_path"])?)?;
            let (range, cuts) = selection_from_kept(duration, &metadata.keep_ranges)?;
            Some((duration, range, cuts, metadata.source_start))
        });
        let (duration, initial_range, initial_cuts) =
            if let Some((duration, range, cuts, start)) = condensed {
                if let Some(context) = &mut context {
                    context.range_start = start;
                    context.range_end = start + duration;
                    context.rebase_on_selection_trim = false;
                    context.condensed = None;
                }
                (duration, range, cuts)
            } else {
                // Remove an unusable preview before preparing the original card audio.
                let _ = std::fs::remove_file(&path);
                let duration = source.as_deref().and_then(prepare).unwrap_or_default();
                (duration, [0.0, duration], Vec::new())
            };
        self.push_audio(
            source.unwrap_or_default(),
            context,
            vad,
            duration,
            initial_range,
            initial_cuts,
        )
    }

    fn push_audio(
        &mut self,
        source: PathBuf,
        context: Option<AudioEditContext>,
        vad: Value,
        duration: f64,
        initial_range: [f64; 2],
        initial_cuts: Vec<[f64; 2]>,
    ) -> usize {
        let key = self.audio.len();
        let name = format!("audio-{key}.wav");
        self.audio.push(Audio {
            source_id: key,
            source,
            recording: None,
            url: (duration > 0.0).then(|| self.asset_url(&name)),
            wav: (duration > 0.0).then(|| self.dir.path().join(&name)),
            duration,
            initial_range,
            initial_cuts,
            filters: HashMap::new(),
            context,
            vad,
        });
        key
    }

    pub fn preferences(&self, _app: &AppHandle) -> Value {
        let anki = &self.config.anki.confirmation_preferences;
        json!({
            "timer": if self.review { 0 } else { self.config.anki.auto_accept_timer },
            "autoplay": anki["autoplay_audio"] == true,
            "step": anki["confirmation_audio_step"].as_f64().filter(|s| *s > 0.0 && *s <= 5.0).unwrap_or(0.25),
            "gamepad": if anki["confirmation_gamepad_enabled"] == true { anki.clone() } else { Value::Null },
        })
    }

    pub fn form(&self, app: &AppHandle) -> Value {
        json!({
            "expression": remove_html_and_cloze_tags(string(&self.request["expression"])),
            "expressionLabel": self.config.anki.word.name,
            "sentence": self.request["sentence"], "translation": self.request["translation"],
            "picture": self.pictures[0].url, "previousPicture": self.previous[0].url,
            "animated": self.request["pending_animated"],
            "reusedPicture": self.request["reusing_screenshot"], "overlayOnly": self.request["overlay_only"],
            "canScreenshot": self.request["has_image"] != false && self.dialogues[0].video.is_some(),
            "canWatchEncounters": self.config.anki.encounters.enabled,
            "canDisableSession": self.request["phone_capture"] != true,
            "canTranslate": self.config.ai.enabled && !self.config.ai.anki_field.trim().is_empty(),
            "canTts": !matches!(self.config.vad.tts_url.as_str(), "" | "http://127.0.0.1:5050/?term=$s"),
            "audio": self.audio_form(0), "dialogue": self.dialogue_form(app, 0),
            "preferences": self.preferences(app)
        })
    }

    fn audio_form(&self, key: usize) -> Value {
        let audio = &self.audio[key];
        let context = audio.context.as_ref();
        let expandable = context.filter(|c| {
            !c.rebase_on_selection_trim && Path::new(&c.source_audio_path).is_file()
        });
        json!({
            "id":key, "sourceId":audio.source_id, "url":audio.url, "duration":audio.duration,
            "recording":audio.recording.map(|id| self.audio_form(id)),
            "initialRange":audio.initial_range, "initialCuts":audio.initial_cuts,
            "available":!audio.source.as_os_str().is_empty(), "reused":key == 0 && self.request["reusing_audio"] == true,
            "voice":audio.vad["voice_detected"].as_bool().unwrap_or(audio.vad["success"] == true),
            "vadRan":audio.vad["success"].is_boolean(), "tts":audio.vad["tts_used"] == true,
            "fallback":context.is_some_and(|c| c.timing_fallback),
            "offset":context.map_or(0., |c| c.range_start),
            "canExpandStart":expandable.is_some_and(|c| c.range_start > 0.01),
            "canExpandEnd":expandable.is_some_and(|c| c.range_end + 0.01 < c.source_duration)
        })
    }

    fn neighbors(&self, _app: &AppHandle, key: usize) -> (Option<GameLine>, Option<GameLine>) {
        let lines = &self.dialogues[key].lines;
        let (Some(first), Some(last)) = (lines.first(), lines.last()) else {
            return (None, None);
        };
        let context = self
            .future
            .as_ref()
            .map(|(_, _, lines)| lines.as_slice())
            .unwrap_or(&self.context);
        let covered = |line: &&GameLine| {
            self.request["phone_capture"] == true || self.replay_start
                .is_none_or(|start| line.time_epoch >= start)
                && (self.review
                    || self.dialogues[key]
                        .end
                        .is_none_or(|end| line.time_epoch <= end))
        };
        let before = context
            .iter()
            .rev()
            .filter(covered)
            .find(|line| line.time_epoch < first.time_epoch);
        let after = context
            .iter()
            .filter(covered)
            .find(|line| line.time_epoch > last.time_epoch);
        (before.cloned(), after.cloned())
    }

    fn dialogue_form(&self, app: &AppHandle, key: usize) -> Value {
        let dialogue = &self.dialogues[key];
        let (prev, next) = self.neighbors(app, key);
        json!({
            "id":key, "previous":prev.map(|l| l.text), "next":next.map(|l| l.text),
            "lines": dialogue.lines.iter().map(|l| &l.text).collect::<Vec<_>>(),
            "visible":!dialogue.lines.is_empty() && (dialogue.video.is_some() || self.request["phone_capture"] == true)
        })
    }

    pub async fn change(&mut self, app: &AppHandle, payload: &Value) -> Result<Value, String> {
        let key = index(&payload["dialogue"], self.dialogues.len())?;
        let direction = payload["next"]
            .as_bool()
            .ok_or("Missing dialogue direction")?;
        let (previous, next) = self.neighbors(app, key);
        let added =
            if direction { next } else { previous }.ok_or("No adjacent dialogue is available")?;
        let original = &self.dialogues[key];
        let mut lines = original.lines.clone();
        if direction {
            lines.push(added);
        } else {
            lines.insert(0, added);
        }
        let mut video = original.video.clone();
        let mut end = original.end;
        let tools = self.scratch_tools(app);
        let service = app.state::<Arc<MiningService>>();
        if let Some((path, timestamp, future_lines)) = &self.future {
            if lines
                .iter()
                .all(|line| future_lines.iter().any(|future| line.id == future.id))
                && lines
                    .iter()
                    .any(|line| !self.context.iter().any(|original| original.id == line.id))
            {
                video = Some(path.clone());
                end = Some(*timestamp);
            }
        }
        let card = AnkiCard {
            note_id: 0,
            tags: Vec::new(),
            cards: Vec::new(),
            model_name: String::new(),
            fields: vec![(
                self.config.anki.sentence.name.clone(),
                gsm_mining::config::AnkiCardField {
                    value: string(&self.request["sentence"]).into(),
                    order: 0,
                },
            )],
        };
        let sentence = build_selected_lines_sentence(&card, &lines, &self.config);
        let selected_end = lines.last().unwrap();
        let cutoff = self
            .future
            .as_ref()
            .map(|(_, _, lines)| lines.as_slice())
            .unwrap_or(&self.context)
            .iter()
            .find(|line| line.time_epoch > selected_end.time_epoch)
            .map(|line| line.time_epoch);
        let mined =
            crate::mining::session_review::parse_game_line_value(&self.request["mined_line"]);
        let mut audio_result = Value::Null;
        let mut audio = index(&payload["audio"], self.audio.len())?;
        let phone = self.request["phone_capture"] == true;
        let start = if phone {
            crate::mining::pipeline::phone_audio_start(&lines[0], cutoff, self.phone_audio)
        } else {
            Some(lines[0].clone())
        };
        if let Some((source, start)) = video.clone().zip(start).filter(|_| self.config.audio.enabled && self.config.anki.sentence_audio.is_active()) {
            let config = self.config.clone();
            let full = remove_html_and_cloze_tags(&sentence);
            let cutoff = cutoff.filter(|t| !phone || self.phone_audio.is_some_and(|w| *t < w[1]));
            let mut saved_pauses = self.request["pauses"].clone();
            if let Some(array) = self.request["future_pauses"]
                .as_array()
                .filter(|_| video != self.dialogues[0].video)
            {
                saved_pauses = json!(array);
            }
            let vad = Arc::clone(&service.vad);
            let http = app.state::<DesktopState>().http.clone();
            let media = tools.clone();
            let replay = tauri::async_runtime::spawn_blocking(move || {
                let local_pauses = crate::mining::session_review::saved_pause_history(
                    &saved_pauses,
                    &media.temp_dir,
                );
                gsm_mining::policy::extract_replay_audio(
                    &media,
                    &vad,
                    &local_pauses.unwrap_or_else(|| {
                        gsm_mining::pause_gaps::PauseHistory::new(&media.temp_dir)
                    }),
                    &source,
                    &start,
                    cutoff,
                    end,
                    mined.as_ref(),
                    &full,
                    &start.scene,
                    &config,
                    Some(&http),
                )
            })
            .await
            .map_err(|e| e.to_string())
            .and_then(|result| result);
            match replay {
                Ok(replay) => {
                    let path = file(&json!(&replay.final_audio_output))
                        .or_else(|| file(&json!(&replay.vad_trimmed_audio)));
                    audio_result = serde_json::to_value(&replay).map_err(|e| e.to_string())?;
                    audio = self.add_replay_audio(
                        &tools,
                        path,
                        replay.audio_edit_context,
                        audio_result["vad_result"].clone(),
                        Some(replay.end_time),
                    );
                }
                Err(error) if phone => {
                    crate::desktop_log::warn(app, "mining", format!("Phone dialogue audio unavailable: {error}"));
                    audio = self.add_audio(&tools, None, None, Value::Null);
                }
                Err(error) => return Err(error),
            }
        } else if phone && self.audio[audio].duration > 0. {
            audio = self.add_audio(&tools, None, None, Value::Null);
        }
        let mut translation = string(&payload["translation"]).to_owned();
        let mut regenerated = false;
        if payload["refreshTranslation"] == true && self.config.ai.enabled {
            if let Ok(result) = super::translate(
                app,
                &self.config,
                &sentence,
                &lines[0],
                self.future
                    .as_ref()
                    .map(|(_, _, lines)| lines.as_slice())
                    .unwrap_or(&self.context),
            )
            .await
            {
                if !result.trim().is_empty() {
                    translation = result;
                    regenerated = true;
                }
            }
        }
        let key = self.dialogues.len();
        self.dialogues.push(Dialogue {
            lines,
            video,
            end,
            audio_result,
            translation_regenerated: regenerated,
        });
        Ok(
            json!({"dialogue":self.dialogue_form(app,key), "audio":self.audio_form(audio), "sentence":sentence, "translation":translation}),
        )
    }

    pub fn refresh(&self, app: &AppHandle, payload: &Value) -> Result<Value, String> {
        Ok(self.dialogue_form(app, index(&payload["dialogue"], self.dialogues.len())?))
    }

    pub async fn select_picture(
        &mut self,
        app: &AppHandle,
        payload: &Value,
    ) -> Result<Value, String> {
        let dialogue = &self.dialogues[index(&payload["dialogue"], self.dialogues.len())?];
        let previous = payload["previous"] == true;
        let video = dialogue.video.clone().ok_or("The replay is unavailable")?;
        let field = if previous {
            "previous_screenshot_timestamp"
        } else {
            "screenshot_timestamp"
        };
        let mut time = self.request[field].as_f64().unwrap_or(0.0);
        if dialogue.video != self.dialogues[0].video {
            let tools = media_tools(app);
            if let (Some(original), Some(old_end), Some(new_end)) = (
                self.dialogues[0].video.as_deref(),
                self.dialogues[0].end,
                dialogue.end,
            ) {
                time = (time + old_end - tools.get_video_duration(original) - new_end
                    + tools.get_video_duration(&video))
                .max(0.0);
            }
        }
        let Some(export) = crate::screenshot_selector::open_with_config(
            app,
            video.clone(),
            time,
            None,
            self.config.clone(),
        )
        .await?
        else {
            return Ok(Value::Null);
        };
        let items = export
            .items
            .iter()
            .map(|(path, start)| json!({"path":path,"start":start}))
            .collect::<Vec<_>>();
        let mut picture = self.picture(json!({"source_path":video,"items":items}), previous);
        picture.export = Some(export);
        let list = if previous {
            &mut self.previous
        } else {
            &mut self.pictures
        };
        let key = list.len();
        let reply = json!({"id":key,"url":picture.url});
        list.push(picture);
        Ok(reply)
    }

    pub async fn generate_tts(
        &mut self,
        app: &AppHandle,
        payload: &Value,
    ) -> Result<Value, String> {
        let sentence = remove_html_and_cloze_tags(string(&payload["sentence"]));
        if sentence.trim().is_empty() || self.config.vad.tts_url.is_empty() {
            return Err("No text or TTS service is available".into());
        }
        let encoded: String = url::form_urlencoded::byte_serialize(sentence.as_bytes()).collect();
        let url = self.config.vad.tts_url.replace("$s", &encoded);
        let response = app
            .state::<DesktopState>()
            .http
            .get(url)
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
            .map_err(|e| e.without_url().to_string())?;
        let bytes = response.bytes().await.map_err(|e| e.to_string())?;
        let tools = self.scratch_tools(app);
        let raw = self.dir.path().join("tts-download");
        std::fs::write(&raw, bytes).map_err(|e| e.to_string())?;
        let path = render_ranges(&tools, &self.config, &raw, &[])?;
        let key = self.add_audio(
            &tools,
            Some(path),
            None,
            json!({"success":true,"tts_used":true}),
        );
        Ok(self.audio_form(key))
    }

    pub fn expand(&mut self, app: &AppHandle, payload: &Value) -> Result<Value, String> {
        let key = index(&payload["audio"], self.audio.len())?;
        let step = self.preferences(app)["step"].as_f64().unwrap();
        self.expand_preview(&self.scratch_tools(app), key, payload["left"] == true, step)
    }

    fn expand_preview(
        &mut self,
        tools: &MediaTools,
        key: usize,
        left: bool,
        step: f64,
    ) -> Result<Value, String> {
        let audio = &self.audio[key];
        let source_id = audio.source_id;
        let mut context = audio
            .context
            .clone()
            .filter(|ctx| !ctx.rebase_on_selection_trim)
            .ok_or("The source audio is unavailable")?;
        let old_start = context.range_start;
        if left {
            context.range_start = (context.range_start - step).max(0.0);
        } else {
            context.range_end = (context.range_end + step).min(context.source_duration);
        }
        let path = self.dir.path().join(format!("audio-{}.wav", self.audio.len()));
        let duration = preview_wav(tools, &path, &context, context.range_start, context.range_end)?;
        context.range_end = context.range_start + duration;
        // Revealing earlier audio changes only the origin of the preview clock.
        let shift = old_start - context.range_start;
        let rebase = |time: f64| (time + shift).min(duration);
        let initial_cuts = audio.initial_cuts.iter().map(|cut| cut.map(rebase)).collect();
        let key = self.push_audio(
            audio.source.clone(),
            Some(context),
            audio.vad.clone(),
            duration,
            audio.initial_range.map(rebase),
            initial_cuts,
        );
        self.audio[key].source_id = source_id;
        Ok(self.audio_form(key))
    }

    fn filtered_audio(
        &mut self,
        app: &AppHandle,
        key: usize,
        filter: AudioFilter,
    ) -> Result<PathBuf, String> {
        let tools = self.scratch_tools(app);
        let audio = &mut self.audio[key];
        if let Some(path) = audio.filters.get(&filter) {
            return Ok(path.clone());
        }
        let input = audio.wav.as_ref().ok_or("Audio preview is unavailable")?;
        let graph = filter.graph().ok_or("Missing audio filter")?;
        let output = tools.unique_temp_path(".wav");
        let args = vec![
            "-nostdin".into(),
            "-hide_banner".into(),
            "-loglevel".into(),
            "error".into(),
            "-i".into(),
            input.to_string_lossy().into_owned(),
            "-af".into(),
            graph.into(),
            output.to_string_lossy().into_owned(),
        ];
        tools.run_ffmpeg_checked(&args, 0)?;
        audio.filters.insert(filter, output.clone());
        Ok(output)
    }

    pub fn audio_filter(&mut self, app: &AppHandle, payload: &Value) -> Result<Value, String> {
        let key = index(&payload["audio"], self.audio.len())?;
        let filter: AudioFilter =
            serde_json::from_value(payload["filter"].clone()).map_err(|e| e.to_string())?;
        let output = self.filtered_audio(app, key, filter)?;
        Ok(json!(
            self.asset_url(&output.file_name().unwrap().to_string_lossy())
        ))
    }

    pub fn result(&mut self, app: &AppHandle, edit: Edit) -> Result<Value, String> {
        if edit.audio >= self.audio.len() {
            return Err("Invalid audio selection".into());
        }
        let reused = edit.audio == 0 && self.request["reusing_audio"] == true;
        let filtered = (edit.voice && !reused && edit.filter != AudioFilter::None)
            .then(|| self.filtered_audio(app, edit.audio, edit.filter))
            .transpose()?;
        let audio = &self.audio[edit.audio];
        let dialogue = self
            .dialogues
            .get(edit.dialogue)
            .ok_or("Invalid dialogue selection")?;
        let picture = self
            .pictures
            .get(edit.picture)
            .ok_or("Invalid screenshot selection")?;
        let previous = self
            .previous
            .get(edit.previous_picture)
            .ok_or("Invalid screenshot selection")?;
        let mut modified = audio.source_id != 0;
        let mut output = PathBuf::new();
        let mut bounds = [edit.start, edit.end];
        if edit.voice && !reused {
            if !audio.source.is_file() {
                return Err("The selected audio is unavailable".into());
            }
            output = audio.source.clone();
            if audio.duration > 0.0 {
                let keep = keep_ranges(audio.duration, edit.start, edit.end, &edit.cuts)?;
                bounds = [keep[0][0], keep.last().unwrap()[1]];
                // The original card file already contains exactly the initial selection.
                let original = keep_ranges(
                    audio.duration,
                    audio.initial_range[0],
                    audio.initial_range[1],
                    &audio.initial_cuts,
                )?;
                if filtered.is_some() || keep != original {
                    let input = filtered
                        .as_deref()
                        .or(audio.wav.as_deref())
                        .unwrap_or(&audio.source);
                    output = render_ranges(&self.scratch_tools(app), &self.config, input, &keep)?;
                    modified = true;
                }
            }
        }
        let range = if let Some(c) = &audio.context {
            let length = c.range_end - c.range_start;
            let scale = if c.rebase_on_selection_trim && audio.duration > 0.0 {
                length / audio.duration
            } else {
                1.0
            };
            let start = c.range_start + bounds[0] * scale;
            let end = if audio.duration > 0.0 {
                c.range_start + bounds[1] * scale
            } else {
                c.range_end
            };
            if let Some(timeline) = &c.timeline {
                json!([
                    timeline.to_source(start, false),
                    timeline.to_source(end, true)
                ])
            } else {
                json!([start, end])
            }
        } else {
            Value::Null
        };
        let replay = dialogue.video.clone();
        let current_picture = picture.result.clone();
        let previous_picture = previous.result.clone();
        if !self.review {
            let tools = media_tools(app);
            if output.starts_with(self.dir.path()) {
                output = handoff(&tools, &output)?;
            }
            for (list, key) in [
                (&mut self.pictures, edit.picture),
                (&mut self.previous, edit.previous_picture),
            ] {
                if let Some(export) = list[key].export.take() {
                    export.release();
                }
            }
        }
        Ok(
            json!([edit.voice || reused,edit.sentence.trim(),edit.translation.trim(),
                current_picture,previous_picture,edit.nsfw,output,
                {"watch_encounters":edit.watch_encounters,"selected_lines":dialogue.lines,"line_selection_changed":edit.dialogue != 0,
                 "audio_result":dialogue.audio_result,"translation_regenerated":dialogue.translation_regenerated,
                 "audio_edit_range":range,"reusing_audio":reused,"audio_changed":modified,
                 "tts_used":edit.voice && audio.vad["tts_used"] == true,
                 "audio_range_changed":audio.source_id != 0 || bounds != audio.initial_range,
                 "picture_changed":edit.picture != 0,"previous_changed":edit.previous_picture != 0,
                 "replay_path":replay}
            ]),
        )
    }
}

pub(super) fn index(value: &Value, size: usize) -> Result<usize, String> {
    value
        .as_u64()
        .and_then(|i| usize::try_from(i).ok())
        .filter(|i| *i < size)
        .ok_or_else(|| "Invalid card editor selection".into())
}

fn file(value: &Value) -> Option<PathBuf> {
    let path = PathBuf::from(value.as_str()?);
    path.is_file().then_some(path)
}

fn wav_duration(path: &Path) -> Option<f64> {
    let decoder = rodio::Decoder::try_from(std::fs::File::open(path).ok()?).ok()?;
    Some(decoder.total_duration()?.as_secs_f64()).filter(|duration| *duration > 0.0)
}

fn replay_preview(
    tools: &MediaTools,
    path: &Path,
    context: &mut AudioEditContext,
    line_end: f64,
) -> Option<(f64, [f64; 2], Vec<[f64; 2]>)> {
    let window = context.review_window(line_end)?;
    let duration = preview_wav(tools, path, context, window.start, window.end).ok()?;
    let (range, cuts) = selection_from_kept(duration, &window.keep_ranges)?;
    context.range_start = window.start;
    context.range_end = window.start + duration;
    context.rebase_on_selection_trim = false;
    context.condensed = None;
    Some((duration, range, cuts))
}

fn preview_wav(
    tools: &MediaTools,
    path: &Path,
    context: &AudioEditContext,
    start: f64,
    end: f64,
) -> Result<f64, String> {
    let source = Path::new(&context.source_audio_path);
    if !source.is_file() {
        return Err("The source audio is unavailable".into());
    }
    tools.playback_wav_range(source, path, Some([start, end]))?;
    wav_duration(path).ok_or_else(|| "Audio preview is unavailable".into())
}

fn recover_recorded_line(
    tools: &MediaTools,
    config: &ProfileConfig,
    context: &AudioEditContext,
) -> Option<PathBuf> {
    let source = Path::new(&context.source_audio_path);
    if !source.is_file() || context.range_end <= context.range_start {
        return None;
    }
    render_ranges(tools, config, source, &[[context.range_start, context.range_end]]).ok()
}

fn handoff(tools: &MediaTools, source: &Path) -> Result<PathBuf, String> {
    let suffix = source
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| format!(".{ext}"))
        .unwrap_or_default();
    let path = tools.unique_temp_path(&suffix);
    std::fs::hard_link(source, &path)
        .or_else(|_| std::fs::copy(source, &path).map(|_| ()))
        .map_err(|e| e.to_string())?;
    Ok(path)
}

fn selection_from_kept(duration: f64, kept: &[[f64; 2]]) -> Option<([f64; 2], Vec<[f64; 2]>)> {
    let mut range: Option<[f64; 2]> = None;
    let mut cuts = Vec::new();
    for &[start, end] in kept {
        let start = start.clamp(0.0, duration);
        let end = end.clamp(start, duration);
        if start >= end {
            continue;
        }
        match &mut range {
            Some([_, last]) => {
                if start > *last {
                    cuts.push([*last, start]);
                }
                *last = end.max(*last);
            }
            None => range = Some([start, end]),
        }
    }
    Some((range?, cuts))
}

fn keep_ranges(
    duration: f64,
    start: f64,
    end: f64,
    cuts: &[[f64; 2]],
) -> Result<Vec<[f64; 2]>, String> {
    if !start.is_finite() || !end.is_finite() || cuts.len() > 100 {
        return Err("Invalid audio range".into());
    }
    let start = start.clamp(0., duration);
    let end = end.clamp(start, duration);
    let mut cuts = cuts.to_vec();
    cuts.sort_by(|a, b| a[0].total_cmp(&b[0]));
    let mut cursor = start;
    let mut ranges = Vec::new();
    for [from, to] in cuts {
        if !from.is_finite() || !to.is_finite() || from >= to {
            return Err("Invalid audio cut".into());
        }
        let from = from.clamp(start, end);
        let to = to.clamp(start, end);
        if from > cursor {
            ranges.push([cursor, from]);
        }
        cursor = cursor.max(to);
    }
    if end > cursor {
        ranges.push([cursor, end]);
    }
    if ranges.is_empty() {
        return Err("The cuts remove all selected audio".into());
    }
    Ok(ranges)
}

fn render_ranges(
    tools: &MediaTools,
    config: &ProfileConfig,
    input: &Path,
    ranges: &[[f64; 2]],
) -> Result<PathBuf, String> {
    let extension = if audio_format_spec(&config.audio.extension).is_some() {
        &config.audio.extension
    } else {
        "mp3"
    };
    let spec = audio_format_spec(extension).unwrap();
    let output = tools.unique_temp_path(&format!(".{extension}"));
    let mut args = vec![
        "-nostdin".into(),
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-y".into(),
        "-i".into(),
        input.to_string_lossy().into_owned(),
        "-vn".into(),
    ];
    if !ranges.is_empty() {
        let segments = ranges
            .iter()
            .enumerate()
            .map(|(i, [start, end])| {
                format!("[0:a]atrim=start={start:.6}:end={end:.6},asetpts=PTS-STARTPTS[a{i}];")
            })
            .collect::<String>();
        let names = (0..ranges.len())
            .map(|i| format!("[a{i}]"))
            .collect::<String>();
        args.extend([
            "-filter_complex".into(),
            format!("{segments}{names}concat=n={}:v=0:a=1[out]", ranges.len()),
            "-map".into(),
            "[out]".into(),
        ]);
    }
    args.extend([
        "-c:a".into(),
        spec.codec.into(),
        output.to_string_lossy().into_owned(),
    ]);
    tools.run_ffmpeg_checked(&args, 0)?;
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "requires FFmpeg"]
    fn recording_preview_and_export_use_the_same_trim_points() {
        let dir = tempfile::tempdir().unwrap();
        let tools = MediaTools::discover(None, dir.path().into());
        let recording = dir.path().join("recording.wav");
        let preview = dir.path().join("audio-0.wav");
        // Only the surrounding audio has a tone. The kept interval is silent.
        let args = [
            "-v", "error", "-f", "lavfi", "-i",
            "aevalsrc=if(between(t\\,3\\,5)\\,0\\,0.5*sin(880*PI*t)):s=16000:d=9",
            "-c:a", "pcm_s16le", recording.to_str().unwrap(),
        ];
        tools.run_ffmpeg_checked(&args.map(str::to_owned), 0).unwrap();
        let mut ctx = AudioEditContext {
            source_audio_path: recording.to_string_lossy().into_owned(),
            source_duration: 9.0,
            range_start: 3.0,
            range_end: 5.0,
            rebase_on_selection_trim: false,
            timeline: None,
            timing_fallback: false,
            condensed: None,
        };
        let (duration, [start, end], cuts) = replay_preview(&tools, &preview, &mut ctx, 8.0).unwrap();
        assert_eq!([ctx.range_start, ctx.range_end], [1.5, 8.0]);
        assert_eq!([duration, start, end], [6.5, 1.5, 3.5]);
        let samples = gsm_mining::vad::load_pcm16_mono_wav(&preview).unwrap();
        assert!(samples[..24000].iter().any(|&s| s != 0));
        assert!(samples[56000..].iter().any(|&s| s != 0));

        let mut editor = Editor {
            request: Value::Null,
            config: ProfileConfig::default(),
            context: vec![],
            replay_start: None,
            phone_audio: None,
            future: None,
            dialogues: vec![],
            review: true,
            label: "test".into(),
            dir,
            pictures: vec![],
            previous: vec![],
            audio: vec![],
        };
        editor.push_audio(recording, Some(ctx), Value::Null, duration, [start, end], vec![[2.0, 2.5]]);
        let left = editor.expand_preview(&tools, 0, true, 0.25).unwrap();
        let right = editor.expand_preview(&tools, 1, false, 0.25).unwrap();
        assert_eq!(left["duration"], 6.75);
        assert_eq!(right["duration"], 7.0);
        for view in [left, right] {
            assert_eq!(view["sourceId"], 0);
            assert_eq!(view["offset"], 1.25);
            assert_eq!(view["initialRange"], json!([1.75, 3.75]));
            assert_eq!(view["initialCuts"], json!([[2.25, 2.75]]));
        }
        let preview = editor.audio[2].wav.as_deref().unwrap();
        let [start, end] = editor.audio[2].initial_range;
        for (from, expect_tone) in [(start, false), (start - 0.25, true)] {
            let keep = keep_ranges(editor.audio[2].duration, from, end, &cuts).unwrap();
            let output = render_ranges(&tools, &editor.config, preview, &keep).unwrap();
            let decoded = editor.dir.path().join("decoded.wav");
            tools.playback_wav(&output, &decoded).unwrap();
            let pcm = gsm_mining::vad::load_pcm16_mono_wav(&decoded).unwrap();
            assert_eq!(pcm.len(), ((end - from) * 16000.0) as usize);
            assert_eq!(pcm.iter().any(|&s| s.abs() > 1000), expect_tone);
        }
    }

    #[test]
    fn audio_cuts_are_clamped_and_overlapping_cuts_remove_audio_only_once() {
        assert_eq!(
            keep_ranges(10., 2., 9., &[[5., 8.], [4., 6.], [0., 3.]]).unwrap(),
            [[3., 4.], [8., 9.]]
        );
        assert!(keep_ranges(10., 2., 9., &[[0., 10.]]).is_err());
    }

    #[test]
    fn condensed_segments_become_outer_trim_and_editable_gaps() {
        let (range, mut cuts) =
            selection_from_kept(8.0, &[[1.0, 2.0], [3.0, 4.0], [3.5, 5.0], [7.0, 9.0]]).unwrap();
        assert_eq!(range, [1.0, 8.0]);
        assert_eq!(cuts, [[2.0, 3.0], [5.0, 7.0]]);
        assert_eq!(
            keep_ranges(8.0, range[0], range[1], &cuts).unwrap(),
            [[1.0, 2.0], [3.0, 5.0], [7.0, 8.0]]
        );
        cuts[0][0] = 2.5;
        cuts.remove(1);
        assert_eq!(
            keep_ranges(8.0, 0.5, range[1], &cuts).unwrap(),
            [[0.5, 2.5], [3.0, 8.0]]
        );
    }
}
