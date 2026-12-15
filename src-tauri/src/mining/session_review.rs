//! Durable Session Review persistence & audio/future-replay helpers.
//! Reads and writes the same durable format as legacy session reviews.

use chrono::{DateTime, Local, NaiveDateTime, TimeZone, Utc};
use gsm_mining::config::{AnkiCard, ProfileConfig};
use gsm_mining::ffmpeg::{file_mtime_epoch, MediaTools};
use gsm_mining::pause_gaps::PauseHistory;
use gsm_mining::policy::{extract_replay_audio, AudioEditContext, MediaAssets};
use gsm_mining::text::{parse_iso_to_epoch, GameLine};
use gsm_mining::vad::{VadResult, VadSystem};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use tokio::sync::watch;
use uuid::Uuid;

static INITIAL_UPDATES: LazyLock<Mutex<HashMap<PathBuf, watch::Sender<()>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

#[derive(Debug)]
pub struct PendingReviewHandle {
    pub folder: PathBuf,
    pub data: Value,
}

impl Drop for PendingReviewHandle {
    fn drop(&mut self) {
        INITIAL_UPDATES.lock().unwrap().remove(&self.folder);
    }
}

impl PendingReviewHandle {
    fn new(folder: PathBuf, data: Value) -> Self {
        INITIAL_UPDATES
            .lock()
            .unwrap()
            .insert(folder.clone(), watch::channel(()).0);
        Self { folder, data }
    }
}

/// The editor reads the durable previews immediately. Only actions that can
/// change the note or retire the entry need to join the original mining job.
pub(crate) async fn wait_for_initial_update(folder: &Path) {
    let receiver = INITIAL_UPDATES
        .lock()
        .unwrap()
        .get(folder)
        .map(watch::Sender::subscribe);
    if let Some(mut receiver) = receiver {
        // Dropping the handle closes the channel, including on pipeline errors.
        let _ = receiver.changed().await;
    }
}

fn review_root(data_dir: &Path) -> PathBuf {
    data_dir.join("session_review")
}

pub(crate) fn saved_pause_history(value: &Value, work: &Path) -> Option<PauseHistory> {
    let spans = serde_json::from_value::<Vec<(f64, f64)>>(value.clone()).ok()?;
    let history = PauseHistory::new(work);
    history.remember_pauses(&spans);
    Some(history)
}

pub fn epoch_to_local_iso(epoch: f64) -> String {
    let secs = epoch.trunc() as i64;
    let nanos = ((epoch.fract().abs()) * 1e9).round() as u32;
    DateTime::<Utc>::from_timestamp(secs, nanos.min(999_999_999))
        .map(|dt| {
            dt.with_timezone(&Local)
                .naive_local()
                .format("%Y-%m-%dT%H:%M:%S%.6f")
                .to_string()
        })
        .unwrap_or_else(|| {
            Local::now()
                .naive_local()
                .format("%Y-%m-%dT%H:%M:%S%.6f")
                .to_string()
        })
}

fn media_copy_name(source: &Path) -> String {
    let ext = source
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| format!(".{e}"))
        .unwrap_or_default();
    let name = source.file_name().and_then(|n| n.to_str()).unwrap_or("");
    let raw =
        if ext.eq_ignore_ascii_case(".png") && (name.contains("_raw") || name.contains("frame_")) {
            "_raw"
        } else {
            ""
        };
    format!("{}{raw}{ext}", Uuid::new_v4().simple())
}

fn line_entry_json(line: &GameLine, role: &str) -> Value {
    let mut obj = json!({
        "id": line.id,
        "text": line.text,
        "time": epoch_to_local_iso(line.time_epoch),
        "scene": line.scene,
        "source": line.source,
        "role": role,
    });
    // Phone hooks can emit several lines in one millisecond. Keep their receipt order on reopen.
    if line.source.as_deref() == Some("mobile") {
        obj["time_epoch"] = json!(line.time_epoch);
    }
    if let Some(first) = line.first_seen_time_epoch {
        obj["first_seen_time"] = json!(epoch_to_local_iso(first));
    }
    if !line.session_id.is_empty() {
        obj["session_id"] = json!(line.session_id);
    }
    obj
}

fn atomic_write_json(path: &Path, value: &Value) -> Result<(), String> {
    let staged = path.with_extension("json.tmp");
    let text = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    fs::write(&staged, text).map_err(|e| format!("write {}: {e}", staged.display()))?;
    fs::rename(&staged, path).map_err(|e| format!("rename {}: {e}", path.display()))?;
    Ok(())
}

fn keep_file(
    folder: &Path,
    copied: &mut HashMap<String, String>,
    source_path: &str,
    link: bool,
) -> String {
    if source_path.is_empty() {
        return String::new();
    }
    let source = Path::new(source_path);
    if !source.is_file() {
        return String::new();
    }
    let key = source.to_string_lossy().to_string();
    if let Some(existing) = copied.get(&key) {
        return existing.clone();
    }
    let name = media_copy_name(source);
    let target = folder.join(&name);
    let ok = if link {
        fs::hard_link(source, &target).is_ok() || fs::copy(source, &target).is_ok()
    } else {
        fs::copy(source, &target).is_ok()
    };
    if ok {
        copied.insert(key, name.clone());
        name
    } else {
        String::new()
    }
}

#[allow(clippy::too_many_arguments)]
pub fn save_pending_review(
    data_dir: &Path,
    anki_profile: &str,
    config: &ProfileConfig,
    card: &AnkiCard,
    assets: &MediaAssets,
    phone_capture: bool,
    phone_audio: Option<[f64; 2]>,
    video_path: Option<&Path>,
    all_lines: &[GameLine],
    game_line: Option<&GameLine>,
    selected_lines: &[GameLine],
    sentence: &str,
    translation: &str,
    ss_time: f64,
    start_time: f64,
    end_time: f64,
    vad_result: Option<&VadResult>,
    audio_edit_context: Option<&AudioEditContext>,
    tools: &MediaTools,
    pauses: &PauseHistory,
) -> Result<PendingReviewHandle, String> {
    if video_path.is_some_and(|p| !p.is_file()) {
        return Err("The replay could not be saved for later review.".into());
    }
    if anki_profile.trim().is_empty() {
        return Err("AnkiConnect could not identify the active Anki profile.".into());
    }
    let id = Uuid::new_v4().simple().to_string();
    let folder = review_root(data_dir).join(&id);
    fs::create_dir_all(&folder).map_err(|e| format!("create review folder: {e}"))?;

    let result: Result<PendingReviewHandle, String> = (|| {
        let mut copied = HashMap::new();
        let (replay_name, capture_end_epoch, duration) = if let Some(video) = video_path {
            let name = keep_file(&folder, &mut copied, &video.to_string_lossy(), true);
            if name.is_empty() {
                return Err("Could not retain the replay for session review.".into());
            }
            (
                Some(name),
                file_mtime_epoch(video).ok_or_else(|| format!("stat {}", video.display()))?,
                tools.get_video_duration(video).max(0.),
            )
        } else {
            (
                None,
                game_line.ok_or("Missing review dialogue")?.time_epoch,
                0.,
            )
        };
        let capture_start_epoch = capture_end_epoch - duration;

        let selected: Vec<&GameLine> = if !selected_lines.is_empty() {
            selected_lines.iter().collect()
        } else if let Some(gl) = game_line {
            vec![gl]
        } else {
            Vec::new()
        };
        let selected_ids: HashSet<&str> = selected.iter().map(|l| l.id.as_str()).collect();

        let mut included: HashMap<String, GameLine> = HashMap::new();
        for l in &selected {
            included.insert(l.id.clone(), (*l).clone());
        }
        if let Some(gl) = game_line {
            included.insert(gl.id.clone(), gl.clone());
        }
        for l in all_lines {
            if phone_capture || (duration > 0.0
                && l.time_epoch >= capture_start_epoch
                && l.time_epoch <= capture_end_epoch)
            {
                included.entry(l.id.clone()).or_insert_with(|| l.clone());
            }
        }
        let mut sorted_lines: Vec<GameLine> = included.into_values().collect();
        sorted_lines.sort_by(|a, b| a.time_epoch.total_cmp(&b.time_epoch));

        let pause_spans: Vec<[f64; 2]> = pauses
            .get_pauses_between(capture_start_epoch, capture_end_epoch)
            .into_iter()
            .map(|(a, b)| [a, b])
            .collect();

        let manifest = json!({
            "clip": {
                "file": replay_name,
                "end_time": epoch_to_local_iso(capture_end_epoch),
            },
            "lines": sorted_lines.iter().map(|l| {
                let role = if selected_ids.contains(l.id.as_str()) { "selected" } else { "context" };
                line_entry_json(l, role)
            }).collect::<Vec<_>>(),
            "pauses": pause_spans,
        });
        fs::write(
            folder.join("manifest.json"),
            serde_json::to_string(&manifest).map_err(|e| e.to_string())?,
        )
        .map_err(|e| format!("write manifest.json: {e}"))?;

        let edit_data = audio_edit_context.map(|ctx| {
            let mut val = serde_json::to_value(ctx).unwrap_or(Value::Null);
            val["source_audio_path"] = json!(keep_file(
                &folder,
                &mut copied,
                &ctx.source_audio_path,
                false
            ));
            val
        });
        let vad_data = vad_result.map(|v| {
            let mut val = serde_json::to_value(v).unwrap_or(Value::Null);
            val["output_audio"] = json!(keep_file(&folder, &mut copied, &v.output_audio, false));
            val["trimmed_audio_path"] = json!(keep_file(
                &folder,
                &mut copied,
                &v.trimmed_audio_path,
                false
            ));
            val
        });

        let scene = game_line
            .map(|l| l.scene.clone())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| assets.game_name.clone());

        let video_params = if assets.pending_video {
            json!({
                "video_path": assets.source_video_path,
                "start_time": assets.video_start_time,
                "vad_start": assets.video_vad_start,
                "vad_end": assets.video_vad_end,
            })
        } else {
            json!({})
        };

        let capture = json!({
            "scene": scene,
            "line_id": game_line.map(|l| l.id.clone()),
            "has_image": !assets.screenshot_path.is_empty() || !card.tags.iter().any(|t| t.starts_with("gsm_mobile_")),
            "phone_capture": phone_capture,
            "phone_audio_window": phone_audio,
            "selected_ids": selected.iter().map(|l| l.id.clone()).collect::<Vec<_>>(),
            "screenshot": keep_file(&folder, &mut copied, &assets.screenshot_path, false),
            "previous_screenshot": keep_file(&folder, &mut copied, &assets.prev_screenshot_path, false),
            "audio": keep_file(&folder, &mut copied, &assets.audio_path, false),
            "vad": vad_data,
            "audio_edit_context": edit_data,
            "screenshot_time": ss_time,
            "previous_screenshot_time": assets.prev_screenshot_timestamp,
            "start_time": start_time,
            "end_time": end_time,
            "pending_animated": assets.pending_animated,
            "pending_video": assets.pending_video,
            "video_params": video_params,
        });
        publish_review(
            folder.clone(),
            capture,
            anki_profile,
            config,
            card,
            sentence,
            translation,
        )
    })();

    if result.is_err() {
        let _ = fs::remove_dir_all(&folder);
    }
    result
}

fn publish_review(
    folder: PathBuf,
    mut capture: Value,
    anki_profile: &str,
    config: &ProfileConfig,
    card: &AnkiCard,
    sentence: &str,
    translation: &str,
) -> Result<PendingReviewHandle, String> {
    let fields_map: serde_json::Map<String, Value> = card
        .fields
        .iter()
        .map(|(k, v)| (k.clone(), Value::String(v.value.clone())))
        .collect();
    let profile = config.saved_mining_options()?;
    let mut anki_config = serde_json::to_value(&config.anki).unwrap_or_default();
    if let Some(obj) = anki_config.as_object_mut() {
        obj.remove("api_key");
    }
    let note = json!({
        "profile": profile,
        "version": 1,
        "status": "pending",
        "created_at": Local::now().to_rfc3339(),
        "profile_name": config.name,
        "anki_url": config.anki.url,
        "anki_profile": anki_profile,
        "anki_config": anki_config,
        "note_id": card.note_id,
        "model_name": card.model_name,
        "audio_config": serde_json::to_value(&config.audio).unwrap_or_default(),
        "screenshot_config": serde_json::to_value(&config.screenshot).unwrap_or_default(),
        "translation_field": if config.ai.enabled { &config.ai.anki_field } else { "" },
        "expression": card.get_field(&config.anki.word.name).unwrap_or(""),
        "sentence": sentence,
        "translation": translation,
        "fields": fields_map,
        "tags": card.tags,
        "owned_media": [],
        "cleanup_pending": [],
    });
    capture
        .as_object_mut()
        .unwrap()
        .extend(note.as_object().unwrap().clone());
    let handle = PendingReviewHandle::new(folder, capture);
    atomic_write_json(&handle.folder.join("review.json"), &handle.data)?;
    Ok(handle)
}

/// Each word gets a separate review and private metadata. The replay and extracted previews are
/// immutable inputs to the editor, so links survive the source review being retired.
pub(super) struct ReusedReview {
    staging: tempfile::TempDir,
    capture: Value,
}

impl ReusedReview {
    pub(super) fn copy(source: &Path) -> Result<Self, String> {
        let data = gsm_settings::read_object(&source.join("review.json"))?;
        if data["status"] != "pending" || data["phone_capture"] == true {
            return Err("Source review is no longer available".into());
        }
        let manifest = gsm_settings::read_object(&source.join("manifest.json"))?;
        let staging = tempfile::Builder::new()
            .prefix("reuse-")
            .tempdir_in(source.parent().ok_or("Missing review root")?)
            .map_err(|e| e.to_string())?;
        let mut capture = json!({});
        for key in [
            "scene",
            "line_id",
            "has_image",
            "phone_capture",
            "phone_audio_window",
            "selected_ids",
            "screenshot",
            "previous_screenshot",
            "audio",
            "vad",
            "audio_edit_context",
            "screenshot_time",
            "previous_screenshot_time",
            "start_time",
            "end_time",
            "pending_animated",
            "pending_video",
            "video_params",
        ] {
            capture[key] = data[key].clone();
        }
        let replay = manifest["clip"]["file"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("Missing review replay")?;
        let files = [
            Some(replay),
            data["screenshot"].as_str(),
            data["previous_screenshot"].as_str(),
            data["audio"].as_str(),
            data["vad"]["output_audio"].as_str(),
            data["vad"]["trimmed_audio_path"].as_str(),
            data["audio_edit_context"]["source_audio_path"].as_str(),
        ];
        for name in files
            .into_iter()
            .flatten()
            .filter(|s| !s.is_empty())
            .collect::<HashSet<_>>()
        {
            if Path::new(name).file_name().and_then(|n| n.to_str()) != Some(name) {
                return Err("Invalid saved review filename".into());
            }
            let input = source.join(name);
            let output = staging.path().join(name);
            fs::hard_link(&input, &output)
                .or_else(|_| fs::copy(&input, &output).map(|_| ()))
                .map_err(|e| format!("Retaining review media {name}: {e}"))?;
        }
        atomic_write_json(&staging.path().join("manifest.json"), &manifest)?;
        Ok(Self { staging, capture })
    }

    pub(super) fn publish(
        mut self,
        anki_profile: &str,
        config: &ProfileConfig,
        card: &AnkiCard,
        sentence: &str,
        translation: &str,
    ) -> Result<PendingReviewHandle, String> {
        let folder = self
            .staging
            .path()
            .with_file_name(Uuid::new_v4().simple().to_string());
        if self.capture["pending_video"] == true {
            let manifest = gsm_settings::read_object(&self.staging.path().join("manifest.json"))?;
            self.capture["video_params"]["video_path"] =
                json!(folder.join(manifest["clip"]["file"].as_str().ok_or("Missing replay")?));
        }
        fs::rename(self.staging.path(), &folder).map_err(|e| e.to_string())?;
        let result = publish_review(
            folder.clone(),
            self.capture,
            anki_profile,
            config,
            card,
            sentence,
            translation,
        );
        if result.is_err() {
            let _ = fs::remove_dir_all(folder);
        }
        result
    }
}

pub fn record_initial_update(
    handle: &mut PendingReviewHandle,
    updated_fields: &HashMap<String, String>,
    assets: &MediaAssets,
) -> Result<(), String> {
    if let Some(fields_obj) = handle
        .data
        .get_mut("fields")
        .and_then(|v| v.as_object_mut())
    {
        for (k, v) in updated_fields {
            fields_obj.insert(k.clone(), Value::String(v.clone()));
        }
    }
    let mut owned: Vec<String> = [
        assets.audio_in_anki.as_str(),
        assets.screenshot_in_anki.as_str(),
        assets.prev_screenshot_in_anki.as_str(),
        assets.video_in_anki.as_str(),
    ]
    .into_iter()
    .filter(|s| !s.is_empty())
    .map(str::to_owned)
    .collect();
    owned.extend(assets.screenshot_media_in_anki.iter().cloned());
    owned.extend(assets.prev_screenshot_media_in_anki.iter().cloned());
    owned.sort();
    owned.dedup();
    handle.data["owned_media"] = json!(owned);
    handle.data["screenshot_in_anki"] = json!(assets.screenshot_in_anki);
    atomic_write_json(&handle.folder.join("review.json"), &handle.data)
}

fn parse_epoch_value(v: &Value) -> Option<f64> {
    if let Some(n) = v.as_f64() {
        return Some(n);
    }
    let s = v.as_str()?;
    parse_iso_to_epoch(s)
}

pub fn parse_game_line_value(v: &Value) -> Option<GameLine> {
    if let Ok(line) = serde_json::from_value::<GameLine>(v.clone()) {
        return Some(line);
    }
    let id = v["id"].as_str()?.to_string();
    let text = v["text"].as_str().unwrap_or("").to_string();
    let time_epoch = parse_epoch_value(&v["time_epoch"])
        .or_else(|| parse_epoch_value(&v["time"]))
        .unwrap_or_else(|| Local::now().timestamp() as f64);
    Some(GameLine {
        id,
        text,
        time_epoch,
        index: v["index"].as_i64().unwrap_or(0),
        scene: v["scene"].as_str().unwrap_or("").to_string(),
        source: v["source"].as_str().map(str::to_owned),
        source_padding: v["source_padding"].as_f64(),
        mined_time_epoch: parse_epoch_value(&v["mined_time_epoch"])
            .or_else(|| parse_epoch_value(&v["mined_time"])),
        excluded_from_stats: v["excluded_from_stats"].as_bool().unwrap_or(false),
        session_id: v["session_id"].as_str().unwrap_or("").to_string(),
        first_seen_time_epoch: parse_epoch_value(&v["first_seen_time_epoch"])
            .or_else(|| parse_epoch_value(&v["first_seen_time"])),
        translation: v["translation"].as_str().unwrap_or("").to_string(),
        prev_id: v["prev_id"].as_str().map(str::to_owned),
        next_id: v["next_id"].as_str().map(str::to_owned),
        clip_folder: v["clip_folder"].as_str().map(str::to_owned),
        clip_path: v["clip_path"].as_str().map(str::to_owned),
        clip_end_time_epoch: parse_epoch_value(&v["clip_end_time_epoch"])
            .or_else(|| parse_epoch_value(&v["clip_end_time"])),
    })
}

/// Extract audio for a SessionReviewWindow dialogue selection change using Rust
/// FFmpeg + PauseHistory + FireRed/Silero VAD.
pub fn extract_audio_for_review(
    payload: &Value,
    config: &ProfileConfig,
    tools: &MediaTools,
    pauses: &PauseHistory,
    vad: &VadSystem,
    http_client: &reqwest::Client,
) -> Result<Value, String> {
    let video_path = PathBuf::from(payload["video_path"].as_str().ok_or("missing video_path")?);
    let game_line = parse_game_line_value(&payload["game_line"]).ok_or("invalid game_line")?;
    let next_line_epoch = parse_epoch_value(&payload["next_line_time"]);
    let anki_card_creation_epoch = parse_epoch_value(&payload["anki_card_creation_time"]);
    let mined_line = payload.get("mined_line").and_then(parse_game_line_value);
    let full_text = payload["full_text"].as_str().unwrap_or(&game_line.text);
    let game_name = payload["game_name"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or(&game_line.scene);
    let result = extract_replay_audio(
        tools,
        vad,
        pauses,
        &video_path,
        &game_line,
        next_line_epoch,
        anki_card_creation_epoch,
        mined_line.as_ref(),
        full_text,
        game_name,
        config,
        Some(http_client),
    )?;
    serde_json::to_value(result).map_err(|e| e.to_string())
}

/// Capture a saved replay into one or more pending session review entries'
/// `future/` folders (matching `session_review_context.py::capture_replay`).
pub fn attach_future_replay(
    data_dir: &Path,
    video_path: &Path,
    targets: &[Value],
    tools: &MediaTools,
    pauses: &PauseHistory,
) -> Result<usize, String> {
    if !video_path.is_file() || targets.is_empty() {
        return Ok(0);
    }
    let capture_end_epoch =
        file_mtime_epoch(video_path).ok_or_else(|| format!("stat {}", video_path.display()))?;
    let duration = tools.get_video_duration(video_path).max(0.0);
    let capture_start_epoch = capture_end_epoch - duration;
    let pause_spans: Vec<[f64; 2]> = pauses
        .get_pauses_between(capture_start_epoch, capture_end_epoch)
        .into_iter()
        .map(|(a, b)| [a, b])
        .collect();
    let root = review_root(data_dir);
    let mut attached = 0usize;

    let parse_line_epoch = |line: &Value| -> Option<f64> {
        let s = line["time"].as_str()?;
        NaiveDateTime::parse_from_str(s, "%Y-%m-%dT%H:%M:%S%.f")
            .or_else(|_| NaiveDateTime::parse_from_str(s, "%Y-%m-%dT%H:%M:%S"))
            .ok()
            .and_then(|ndt| Local.from_local_datetime(&ndt).single())
            .map(|dt| dt.timestamp() as f64 + f64::from(dt.timestamp_subsec_nanos()) * 1e-9)
            .or_else(|| parse_iso_to_epoch(s))
    };

    for target in targets {
        let Some(entry_id) = target["entry_id"].as_str() else {
            continue;
        };
        let entry_folder = root.join(entry_id);
        let review_json_path = entry_folder.join("review.json");
        let Ok(raw_review) = fs::read_to_string(&review_json_path) else {
            continue;
        };
        let Ok(review_val) = serde_json::from_str::<Value>(&raw_review) else {
            continue;
        };
        if review_val["status"].as_str() != Some("pending") || entry_folder.join("future").exists()
        {
            continue;
        }
        let original_lines = target["original_lines"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let future_lines = target["future_lines"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let selected_ids: HashSet<String> = review_val["selected_ids"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|v| v.as_str().map(str::to_owned))
            .collect();

        let required_ok = original_lines
            .iter()
            .filter(|l| l["id"].as_str().is_some_and(|id| selected_ids.contains(id)))
            .chain(future_lines.iter())
            .all(|l| {
                parse_line_epoch(l)
                    .is_some_and(|t| t >= capture_start_epoch && t <= capture_end_epoch)
            });
        if !required_ok {
            continue;
        }

        let staging = root.join(format!("future-{}", Uuid::new_v4().simple()));
        let staged = staging.join("future");
        if fs::create_dir_all(&staged).is_err() {
            continue;
        }
        let ext = video_path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| format!(".{e}"))
            .unwrap_or_else(|| ".mp4".into());
        let dest_name = format!("replay{ext}");
        let dest = staged.join(&dest_name);
        let copied =
            fs::hard_link(video_path, &dest).is_ok() || fs::copy(video_path, &dest).is_ok();
        if copied {
            let mut merged: HashMap<String, Value> = HashMap::new();
            for l in original_lines.into_iter().chain(future_lines) {
                if let Some(id) = l["id"].as_str() {
                    merged.insert(id.to_string(), l);
                }
            }
            let mut filtered: Vec<Value> = merged
                .into_values()
                .filter(|l| {
                    parse_line_epoch(l)
                        .is_some_and(|t| t >= capture_start_epoch && t <= capture_end_epoch)
                })
                .collect();
            filtered.sort_by(|a, b| {
                parse_line_epoch(a)
                    .unwrap_or(0.0)
                    .total_cmp(&parse_line_epoch(b).unwrap_or(0.0))
            });
            let manifest = json!({
                "clip": {
                    "file": dest_name,
                    "end_time": epoch_to_local_iso(capture_end_epoch),
                },
                "lines": filtered,
                "pauses": pause_spans,
            });
            if let Ok(text) = serde_json::to_string(&manifest) {
                if fs::write(staged.join("manifest.json"), text).is_ok()
                    && !entry_folder.join("future").exists()
                    && fs::rename(&staged, entry_folder.join("future")).is_ok()
                {
                    attached += 1;
                }
            }
        }
        let _ = fs::remove_dir_all(&staging);
    }
    Ok(attached)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::task::Poll;

    #[tokio::test]
    async fn published_preview_can_be_read_while_its_mutations_wait() {
        let dir = tempfile::tempdir().unwrap();
        let handle = PendingReviewHandle::new(dir.path().into(), json!({"status":"pending"}));
        let path = dir.path().join("review.json");
        atomic_write_json(&path, &handle.data).unwrap();
        assert_eq!(
            gsm_settings::read_object(&path).unwrap()["status"],
            "pending"
        );
        let mut waiting = std::pin::pin!(wait_for_initial_update(dir.path()));
        assert_eq!(futures_util::poll!(&mut waiting), Poll::Pending);
        wait_for_initial_update(&dir.path().join("other")).await;
        drop(handle);
        assert_eq!(futures_util::poll!(waiting), Poll::Ready(()));
    }
}
