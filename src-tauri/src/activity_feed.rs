//! Live subsystem status tracking and bounded activity event history for the desktop Home tab.

use serde::Serialize;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, VecDeque};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

const MAX_EVENTS: usize = 200;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityText {
    pub key: String,
    #[serde(skip_serializing_if = "Map::is_empty")]
    pub params: Map<String, Value>,
    pub fallback: String,
}

impl ActivityText {
    pub fn plain(key: impl Into<String>, fallback: impl Into<String>) -> Self {
        Self {
            key: key.into(),
            params: Map::new(),
            fallback: fallback.into(),
        }
    }

    pub fn with_params(
        key: impl Into<String>,
        params: &[(&str, Value)],
        fallback: impl Into<String>,
    ) -> Self {
        let mut map = Map::new();
        for (k, v) in params {
            map.insert((*k).to_owned(), v.clone());
        }
        Self {
            key: key.into(),
            params: map,
            fallback: fallback.into(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityTrackStatus {
    pub id: String,
    pub category: String,
    pub tone: String,
    pub status: ActivityText,
    pub detail: Option<String>,
    pub active: bool,
    pub updated_at: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityEvent {
    pub id: u64,
    pub ts: u64,
    pub category: String,
    pub tone: String,
    pub title: ActivityText,
    pub detail: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityTracks {
    pub ocr: ActivityTrackStatus,
    pub texthook: ActivityTrackStatus,
    pub intake: ActivityTrackStatus,
    pub mining: ActivityTrackStatus,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivitySnapshot {
    pub tracks: ActivityTracks,
    pub events: Vec<ActivityEvent>,
    pub total_recorded: u64,
}

#[derive(Clone, Debug)]
struct ActiveMiningJob {
    note_id: u64,
    word: String,
    stage: String,
}

#[derive(Clone, Debug, Default)]
struct IntakeState {
    paused: bool,
    clipboard_state: String,
    websockets: BTreeMap<String, String>,
    received_text: bool,
    last_source: Option<String>,
}

#[derive(Clone, Debug, Default)]
struct TexthookState {
    running: bool,
    session_id: String,
    engine: String,
    game: String,
    received_text: bool,
    warned_luna_injected_session: Option<String>,
    warned_preloaded_session: Option<String>,
    last_error: Option<String>,
}

#[derive(Clone, Debug, Default)]
struct OcrTracking {
    running: bool,
    mode: String,
    paused: bool,
    engine: String,
    scene: String,
    received_text: bool,
    last_activity: Option<String>,
    last_error: Option<String>,
}

struct Inner {
    tracks: ActivityTracks,
    events: VecDeque<ActivityEvent>,
    next_id: u64,
    total_recorded: u64,
    ocr: OcrTracking,
    texthook: TexthookState,
    intake: IntakeState,
    mining_jobs: Vec<ActiveMiningJob>,
    anki_connected: Option<bool>,
    anki_beacon_connected: Option<bool>,
    obs_connected: Option<bool>,
    last_scene: Option<String>,
    overlay_running: Option<bool>,
    last_privilege_warning_id: Option<String>,
}

impl Default for Inner {
    fn default() -> Self {
        let ts = now_ms();
        Self {
            tracks: ActivityTracks {
                ocr: ActivityTrackStatus {
                    id: "ocr".into(),
                    category: "ocr".into(),
                    tone: "neutral".into(),
                    status: ActivityText::plain("home.activity.status.ocrOff", "Off"),
                    detail: None,
                    active: false,
                    updated_at: ts,
                },
                texthook: ActivityTrackStatus {
                    id: "texthook".into(),
                    category: "texthook".into(),
                    tone: "neutral".into(),
                    status: ActivityText::plain("home.activity.status.texthookOff", "Off"),
                    detail: None,
                    active: false,
                    updated_at: ts,
                },
                intake: ActivityTrackStatus {
                    id: "intake".into(),
                    category: "intake".into(),
                    tone: "neutral".into(),
                    status: ActivityText::plain(
                        "home.activity.status.intakeWaiting",
                        "Waiting for text",
                    ),
                    detail: None,
                    active: false,
                    updated_at: ts,
                },
                mining: ActivityTrackStatus {
                    id: "mining".into(),
                    category: "mining".into(),
                    tone: "neutral".into(),
                    status: ActivityText::plain(
                        "home.activity.status.miningWaitingAnki",
                        "Waiting for Anki",
                    ),
                    detail: None,
                    active: false,
                    updated_at: ts,
                },
            },
            events: VecDeque::with_capacity(MAX_EVENTS),
            next_id: 1,
            total_recorded: 0,
            ocr: OcrTracking::default(),
            texthook: TexthookState::default(),
            intake: IntakeState::default(),
            mining_jobs: Vec::new(),
            anki_connected: None,
            anki_beacon_connected: None,
            obs_connected: None,
            last_scene: None,
            overlay_running: None,
            last_privilege_warning_id: None,
        }
    }
}

impl Inner {
    fn snapshot(&self) -> ActivitySnapshot {
        ActivitySnapshot {
            tracks: self.tracks.clone(),
            events: self.events.iter().cloned().collect(),
            total_recorded: self.total_recorded,
        }
    }

    fn push_event(
        &mut self,
        category: &str,
        tone: &str,
        title: ActivityText,
        detail: Option<String>,
    ) {
        let id = self.next_id;
        self.next_id = self.next_id.saturating_add(1);
        self.total_recorded = self.total_recorded.saturating_add(1);
        let cleaned_detail = detail
            .map(|d| d.trim().to_owned())
            .filter(|d| !d.is_empty());
        self.events.push_front(ActivityEvent {
            id,
            ts: now_ms(),
            category: category.to_owned(),
            tone: tone.to_owned(),
            title,
            detail: cleaned_detail,
        });
        while self.events.len() > MAX_EVENTS {
            self.events.pop_back();
        }
    }

    fn update_track(
        track: &mut ActivityTrackStatus,
        tone: &str,
        status: ActivityText,
        detail: Option<String>,
        active: bool,
    ) -> bool {
        let cleaned_detail = detail
            .map(|d| d.trim().to_owned())
            .filter(|d| !d.is_empty());
        if track.tone == tone
            && track.status == status
            && track.detail == cleaned_detail
            && track.active == active
        {
            return false;
        }
        track.tone = tone.to_owned();
        track.status = status;
        track.detail = cleaned_detail;
        track.active = active;
        track.updated_at = now_ms();
        true
    }

    fn recompute_intake_track(&mut self) -> bool {
        let (tone, status, detail, active) = if self.intake.paused {
            (
                "warning",
                ActivityText::plain("home.activity.status.intakePaused", "Paused"),
                None,
                true,
            )
        } else if !self.intake.websockets.is_empty() {
            let names: Vec<String> = self
                .intake
                .websockets
                .values()
                .cloned()
                .collect();
            let joined = names.join(", ");
            if self.intake.received_text {
                let source = self
                    .intake
                    .last_source
                    .clone()
                    .unwrap_or_else(|| joined.clone());
                (
                    "ok",
                    ActivityText::with_params(
                        "home.activity.status.intakeReceivingSource",
                        &[("source", json!(source))],
                        format!("Receiving text ({source})"),
                    ),
                    None,
                    true,
                )
            } else {
                (
                    "active",
                    ActivityText::with_params(
                        "home.activity.status.intakeWaitingSource",
                        &[("source", json!(joined))],
                        format!("Waiting for text ({joined})"),
                    ),
                    None,
                    true,
                )
            }
        } else if self.intake.clipboard_state == "listening" {
            if self.intake.received_text {
                let source = self
                    .intake
                    .last_source
                    .clone()
                    .unwrap_or_else(|| "Clipboard".into());
                (
                    "ok",
                    ActivityText::with_params(
                        "home.activity.status.intakeReceivingSource",
                        &[("source", json!(source))],
                        format!("Receiving text ({source})"),
                    ),
                    None,
                    true,
                )
            } else {
                (
                    "active",
                    ActivityText::plain(
                        "home.activity.status.intakeListeningClipboard",
                        "Listening (Clipboard)",
                    ),
                    None,
                    true,
                )
            }
        } else if self.intake.received_text {
            match &self.intake.last_source {
                Some(source) if !source.is_empty() => (
                    "ok",
                    ActivityText::with_params(
                        "home.activity.status.intakeReceivingSource",
                        &[("source", json!(source))],
                        format!("Receiving text ({source})"),
                    ),
                    None,
                    true,
                ),
                _ => (
                    "ok",
                    ActivityText::plain("home.activity.status.intakeReceiving", "Receiving text"),
                    None,
                    true,
                ),
            }
        } else {
            (
                "neutral",
                ActivityText::plain("home.activity.status.intakeWaiting", "Waiting for text"),
                None,
                false,
            )
        };
        Self::update_track(&mut self.tracks.intake, tone, status, detail, active)
    }

    fn recompute_mining_track(&mut self) -> bool {
        if let Some(current) = self.mining_jobs.last() {
            let more = self.mining_jobs.len().saturating_sub(1);
            let word = current.word.trim();
            let has_word = !word.is_empty();
            let (tone, mut status) = match current.stage.as_str() {
                "replay" if has_word => (
                    "active",
                    ActivityText::with_params(
                        "home.activity.status.miningReplay",
                        &[("word", json!(word))],
                        format!("Saving replay ({word})…"),
                    ),
                ),
                "media" if has_word => (
                    "active",
                    ActivityText::with_params(
                        "home.activity.status.miningMedia",
                        &[("word", json!(word))],
                        format!("Extracting media ({word})…"),
                    ),
                ),
                "ai" if has_word => (
                    "active",
                    ActivityText::with_params(
                        "home.activity.status.miningAi",
                        &[("word", json!(word))],
                        format!("AI translation ({word})…"),
                    ),
                ),
                "confirm" if has_word => (
                    "warning",
                    ActivityText::with_params(
                        "home.activity.status.miningConfirm",
                        &[("word", json!(word))],
                        format!("Confirming ({word})"),
                    ),
                ),
                "anki" if has_word => (
                    "active",
                    ActivityText::with_params(
                        "home.activity.status.miningAnki",
                        &[("word", json!(word))],
                        format!("Updating Anki ({word})…"),
                    ),
                ),
                _ if has_word => (
                    "active",
                    ActivityText::with_params(
                        "home.activity.status.miningStarting",
                        &[("word", json!(word))],
                        format!("Mining {word}…"),
                    ),
                ),
                _ => (
                    "active",
                    ActivityText::plain("home.activity.status.miningStartingUnnamed", "Mining card…"),
                ),
            };
            if more > 0 {
                status.params.insert("more".into(), json!(more));
                status.fallback = format!("{} (+{more})", status.fallback);
            }
            let detail = (more > 0).then(|| format!("+{more}"));
            return Self::update_track(&mut self.tracks.mining, tone, status, detail, true);
        }

        let anki_ok = self.anki_connected == Some(true) || self.anki_beacon_connected == Some(true);
        let (tone, status) = if anki_ok {
            (
                "ok",
                ActivityText::plain("home.activity.status.miningReady", "Ready"),
            )
        } else {
            (
                "neutral",
                ActivityText::plain("home.activity.status.miningWaitingAnki", "Waiting for Anki"),
            )
        };
        Self::update_track(&mut self.tracks.mining, tone, status, None, false)
    }

    fn recompute_ocr_track(&mut self, auto_activity: Option<&str>) -> bool {
        if !self.ocr.running {
            return Self::update_track(
                &mut self.tracks.ocr,
                "neutral",
                ActivityText::plain("home.activity.status.ocrOff", "Off"),
                None,
                false,
            );
        }
        if self.ocr.paused {
            return Self::update_track(
                &mut self.tracks.ocr,
                "warning",
                ActivityText::plain("home.activity.status.ocrPaused", "Paused"),
                non_empty(&self.ocr.scene),
                true,
            );
        }
        if self.ocr.mode == "manual" {
            return Self::update_track(
                &mut self.tracks.ocr,
                "ok",
                ActivityText::plain("home.activity.status.ocrManualReady", "Manual ready"),
                non_empty(&self.ocr.scene),
                true,
            );
        }
        if self.ocr.mode == "ss-only" {
            return Self::update_track(
                &mut self.tracks.ocr,
                "ok",
                ActivityText::plain("home.activity.status.ocrScreenshotReady", "Screenshot mode"),
                non_empty(&self.ocr.scene),
                true,
            );
        }
        let engine = ocr_engine_label(&self.ocr.engine);
        let detail = non_empty(&self.ocr.scene);
        let (tone, status) = match auto_activity {
            Some("watching") => (
                "ok",
                ActivityText::plain("home.activity.status.ocrWatching", "Watching for text"),
            ),
            Some("stabilizing") => (
                "active",
                ActivityText::plain("home.activity.status.ocrStabilizing", "Stabilizing text…"),
            ),
            Some("no_text") => (
                "active",
                ActivityText::plain("home.activity.status.ocrNoText", "Waiting for text"),
            ),
            Some("waiting_for_target") => (
                "warning",
                ActivityText::plain(
                    "home.activity.status.ocrWaitingForTarget",
                    "Waiting for game window",
                ),
            ),
            Some("waiting_for_context") => (
                "warning",
                ActivityText::plain(
                    "home.activity.status.ocrWaitingForContext",
                    "Waiting for capture",
                ),
            ),
            Some("no_capture_area") => (
                "warning",
                ActivityText::plain(
                    "home.activity.status.ocrNoCaptureArea",
                    "No capture area set",
                ),
            ),
            _ if !engine.is_empty() => (
                "active",
                ActivityText::with_params(
                    "home.activity.status.ocrScanningEngine",
                    &[("engine", json!(engine))],
                    format!("Scanning ({engine})"),
                ),
            ),
            _ => (
                "active",
                ActivityText::plain("home.activity.status.ocrScanning", "Scanning"),
            ),
        };
        Self::update_track(&mut self.tracks.ocr, tone, status, detail, true)
    }
}

#[derive(Default)]
pub struct ActivityFeed(Mutex<Inner>);

impl ActivityFeed {
    pub fn snapshot(&self) -> ActivitySnapshot {
        self.0.lock().unwrap().snapshot()
    }

    pub fn clear(&self) -> ActivitySnapshot {
        let mut inner = self.0.lock().unwrap();
        inner.events.clear();
        inner.snapshot()
    }
}

pub struct MiningActivityGuard {
    app: AppHandle,
    note_id: u64,
    finished: bool,
}

impl MiningActivityGuard {
    pub fn set_stage(&self, word: &str, stage: &str) {
        mining_stage(&self.app, self.note_id, word, stage);
    }

    pub fn finish_success(mut self, word: &str, elapsed_ms: u64) {
        self.finished = true;
        mining_completed(&self.app, self.note_id, word, elapsed_ms);
    }

    pub fn finish_cancelled(mut self, word: &str) {
        self.finished = true;
        mining_cancelled(&self.app, self.note_id, word);
    }

    pub fn finish_deleted(mut self, word: &str) {
        self.finished = true;
        mining_deleted(&self.app, self.note_id, word);
    }
}

impl Drop for MiningActivityGuard {
    fn drop(&mut self) {
        if !self.finished {
            mining_drop(&self.app, self.note_id);
        }
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn non_empty(value: &str) -> Option<String> {
    let trimmed = value.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

fn format_duration_short(elapsed_ms: u64) -> String {
    if elapsed_ms < 1000 {
        format!("{elapsed_ms} ms")
    } else {
        format!("{:.1} s", elapsed_ms as f64 / 1000.0)
    }
}

pub fn hook_engine_label(engine: &str) -> String {
    match engine.trim().to_ascii_lowercase().as_str() {
        "luna" => "LunaHook".into(),
        "textractor" => "Textractor".into(),
        "agent" => "Agent".into(),
        other if !other.is_empty() => engine.trim().to_owned(),
        _ => "Text Hook".into(),
    }
}

pub fn ocr_engine_label(engine: &str) -> String {
    match engine.trim().to_ascii_lowercase().as_str() {
        "oneocr" => "OneOCR".into(),
        "screenai" => "ScreenAI".into(),
        "lens" | "glens" => "Google Lens".into(),
        "meikiocr" | "meiki_text_detector" => "MeikiOCR".into(),
        "vitaocr" | "vocr_detector" | "mida_detector" | "mida_vocr" => "VitaOCR".into(),
        "vocr_lens" => "VitaOCR + Lens".into(),
        "alivetext" => "Live Text".into(),
        "bing" => "Bing".into(),
        "gvision" => "Google Vision".into(),
        other if !other.is_empty() => engine.trim().to_owned(),
        _ => String::new(),
    }
}

fn mutate_and_emit(app: &AppHandle, f: impl FnOnce(&mut Inner) -> bool) {
    let Some(feed) = app.try_state::<ActivityFeed>() else {
        return;
    };
    let snapshot = {
        let mut inner = feed.0.lock().unwrap();
        if !f(&mut inner) {
            return;
        }
        inner.snapshot()
    };
    if let Ok(value) = serde_json::to_value(snapshot) {
        crate::desktop_state::emit_to_desktop_windows(app, "activity.changed", &[value]);
    }
}

pub async fn try_invoke(
    app: &AppHandle,
    channel: &str,
    _args: &[Value],
) -> Option<Result<Value, String>> {
    match channel {
        "activity.getSnapshot" => {
            let feed = app.state::<ActivityFeed>();
            Some(serde_json::to_value(feed.snapshot()).map_err(|e| e.to_string()))
        }
        "activity.clear" => {
            let feed = app.state::<ActivityFeed>();
            let snapshot = feed.clear();
            if let Ok(value) = serde_json::to_value(&snapshot) {
                crate::desktop_state::emit_to_desktop_windows(app, "activity.changed", &[value]);
            }
            Some(Ok(json!({ "success": true })))
        }
        _ => None,
    }
}

/* ------------------------------------------------------------------ */
/*  OCR observers                                                      */
/* ------------------------------------------------------------------ */

pub fn ocr_started(app: &AppHandle, mode: &str, engine: &str, scene: &str) {
    mutate_and_emit(app, |inner| {
        inner.ocr.running = true;
        inner.ocr.mode = mode.to_owned();
        inner.ocr.paused = false;
        inner.ocr.engine = engine.to_owned();
        inner.ocr.scene = scene.to_owned();
        inner.ocr.received_text = false;
        inner.ocr.last_activity = None;
        inner.ocr.last_error = None;
        inner.recompute_ocr_track(Some("scanning"));

        let (key, fallback) = match mode {
            "manual" => ("home.activity.events.ocrStartedManual", "OCR started (Manual)"),
            "ss-only" => (
                "home.activity.events.ocrStartedSsOnly",
                "OCR started (Screenshot-only)",
            ),
            _ => ("home.activity.events.ocrStartedAuto", "OCR started (Auto)"),
        };
        let detail = {
            let engine_name = ocr_engine_label(engine);
            match (non_empty(scene), non_empty(&engine_name)) {
                (Some(s), Some(e)) => Some(format!("{s} · {e}")),
                (Some(s), None) => Some(s),
                (None, Some(e)) => Some(e),
                (None, None) => None,
            }
        };
        inner.push_event("ocr", "active", ActivityText::plain(key, fallback), detail);
        true
    });
}

pub fn ocr_stopped(app: &AppHandle, reason: &str) {
    if matches!(reason, "app-shutdown" | "restart") {
        mutate_and_emit(app, |inner| {
            let was_running = inner.ocr.running;
            inner.ocr.running = false;
            inner.ocr.paused = false;
            inner.ocr.last_activity = None;
            let track_changed = inner.recompute_ocr_track(None);
            was_running || track_changed
        });
        return;
    }
    mutate_and_emit(app, |inner| {
        let was_running = inner.ocr.running;
        let prev_scene = inner.ocr.scene.clone();
        inner.ocr.running = false;
        inner.ocr.paused = false;
        inner.ocr.last_activity = None;
        let track_changed = inner.recompute_ocr_track(None);
        if was_running {
            inner.push_event(
                "ocr",
                "neutral",
                ActivityText::plain("home.activity.events.ocrStopped", "OCR stopped"),
                non_empty(&prev_scene),
            );
            true
        } else {
            track_changed
        }
    });
}

pub fn ocr_status(app: &AppHandle, status: &Value) {
    mutate_and_emit(app, |inner| {
        if !inner.ocr.running {
            return false;
        }
        if let Some(engine) = status["current_engine"].as_str() {
            if !engine.is_empty() {
                inner.ocr.engine = engine.to_owned();
            }
        }
        if let Some(paused) = status["paused"].as_bool() {
            inner.ocr.paused = paused;
        }
        let activity = status["auto_activity"].as_str().map(str::to_owned);
        let prev_activity = inner.ocr.last_activity.clone();
        inner.ocr.last_activity = activity.clone();
        let mut changed = inner.recompute_ocr_track(activity.as_deref());
        if activity != prev_activity {
            match activity.as_deref() {
                Some("waiting_for_target") => {
                    inner.push_event(
                        "ocr",
                        "warning",
                        ActivityText::plain(
                            "home.activity.events.ocrWaitingForTarget",
                            "OCR waiting for game window",
                        ),
                        non_empty(&inner.ocr.scene),
                    );
                    changed = true;
                }
                Some("no_capture_area") => {
                    inner.push_event(
                        "ocr",
                        "warning",
                        ActivityText::plain(
                            "home.activity.events.ocrNoCaptureArea",
                            "OCR has no capture area configured",
                        ),
                        non_empty(&inner.ocr.scene),
                    );
                    changed = true;
                }
                _ => {}
            }
        }
        changed
    });
}

pub fn ocr_pause_changed(app: &AppHandle, paused: bool) {
    mutate_and_emit(app, |inner| {
        if !inner.ocr.running {
            return false;
        }
        let changed = inner.ocr.paused != paused;
        inner.ocr.paused = paused;
        let last_activity = inner.ocr.last_activity.clone();
        let track_changed = inner.recompute_ocr_track(last_activity.as_deref());
        if changed {
            let (tone, key, fallback) = if paused {
                ("warning", "home.activity.events.ocrPaused", "OCR paused")
            } else {
                ("active", "home.activity.events.ocrResumed", "OCR resumed")
            };
            inner.push_event(
                "ocr",
                tone,
                ActivityText::plain(key, fallback),
                non_empty(&inner.ocr.scene),
            );
            true
        } else {
            track_changed
        }
    });
}

pub fn ocr_result(app: &AppHandle, source: &str, engine: &str, text: &str) {
    mutate_and_emit(app, |inner| {
        if !inner.ocr.running {
            return false;
        }
        inner.ocr.last_error = None;
        if source != "ocr" {
            let snippet = truncate_preview(text, 60);
            let detail = match (non_empty(&ocr_engine_label(engine)), non_empty(&snippet)) {
                (Some(e), Some(s)) => Some(format!("{e} · {s}")),
                (None, Some(s)) => Some(s),
                (Some(e), None) => Some(e),
                (None, None) => None,
            };
            inner.push_event(
                "ocr",
                "ok",
                ActivityText::plain(
                    "home.activity.events.ocrManualCapture",
                    "Manual OCR captured text",
                ),
                detail,
            );
            return true;
        }
        if !inner.ocr.received_text {
            inner.ocr.received_text = true;
            let engine_name = ocr_engine_label(engine);
            inner.push_event(
                "ocr",
                "ok",
                ActivityText::plain("home.activity.events.ocrReceivingText", "OCR receiving text"),
                non_empty(&engine_name).or_else(|| non_empty(&inner.ocr.scene)),
            );
            return true;
        }
        false
    });
}

pub fn ocr_error(app: &AppHandle, error: &str) {
    let trimmed = error.trim();
    if trimmed.is_empty() {
        return;
    }
    mutate_and_emit(app, |inner| {
        if inner.ocr.last_error.as_deref() == Some(trimmed) {
            return false;
        }
        inner.ocr.last_error = Some(trimmed.to_owned());
        if inner.ocr.running {
            Inner::update_track(
                &mut inner.tracks.ocr,
                "error",
                ActivityText::plain("home.activity.status.ocrError", "Error"),
                Some(trimmed.to_owned()),
                true,
            );
        }
        inner.push_event(
            "ocr",
            "error",
            ActivityText::plain("home.activity.events.ocrError", "OCR error"),
            Some(trimmed.to_owned()),
        );
        true
    });
}

/* ------------------------------------------------------------------ */
/*  TextHook / Agent observers                                         */
/* ------------------------------------------------------------------ */

pub fn texthook_status(app: &AppHandle, status: &Value) {
    mutate_and_emit(app, |inner| {
        let running = status["running"] == true;
        if !running {
            let was_running = inner.texthook.running;
            let prev_engine = hook_engine_label(&inner.texthook.engine);
            let prev_game = inner.texthook.game.clone();
            inner.texthook.running = false;
            inner.texthook.session_id.clear();
            inner.texthook.received_text = false;
            let track_changed = Inner::update_track(
                &mut inner.tracks.texthook,
                "neutral",
                ActivityText::plain("home.activity.status.texthookOff", "Off"),
                None,
                false,
            );
            if was_running {
                inner.push_event(
                    "texthook",
                    "neutral",
                    ActivityText::with_params(
                        "home.activity.events.texthookStopped",
                        &[("engine", json!(prev_engine))],
                        format!("{prev_engine} detached"),
                    ),
                    non_empty(&prev_game),
                );
                return true;
            }
            return track_changed;
        }

        let engine_raw = status["engine"].as_str().unwrap_or("");
        let engine = hook_engine_label(engine_raw);
        let game = status["exeName"].as_str().unwrap_or("").trim().to_owned();
        let session_id = status["sessionId"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| {
                format!(
                    "{}:{}:{}",
                    engine_raw,
                    status["pid"].as_u64().unwrap_or(0),
                    game
                )
            });

        let mut changed = false;
        let is_new_session = !inner.texthook.running || inner.texthook.session_id != session_id;
        if is_new_session {
            inner.texthook.running = true;
            inner.texthook.session_id = session_id.clone();
            inner.texthook.engine = engine_raw.to_owned();
            inner.texthook.game = game.clone();
            inner.texthook.received_text = false;
            inner.texthook.last_error = None;
            let game_display = if game.is_empty() { "game".into() } else { game.clone() };
            inner.push_event(
                "texthook",
                "active",
                ActivityText::with_params(
                    "home.activity.events.texthookAttached",
                    &[("engine", json!(engine)), ("game", json!(game_display))],
                    format!("{engine} attached to {game_display}"),
                ),
                None,
            );
            changed = true;
        } else {
            if !engine_raw.is_empty() {
                inner.texthook.engine = engine_raw.to_owned();
            }
            if !game.is_empty() {
                inner.texthook.game = game.clone();
            }
        }

        let luna_injected = engine_raw == "luna" && status["lunaAlreadyInjected"] == true;
        let preloaded: Vec<String> = status["preloadedHookModules"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        let has_preloaded = engine_raw == "luna" && !preloaded.is_empty();

        if luna_injected
            && inner.texthook.warned_luna_injected_session.as_deref() != Some(&session_id)
        {
            inner.texthook.warned_luna_injected_session = Some(session_id.clone());
            let game_display = if game.is_empty() { "game".into() } else { game.clone() };
            inner.push_event(
                "texthook",
                "warning",
                ActivityText::with_params(
                    "home.activity.events.texthookLunaAlreadyInjected",
                    &[("game", json!(game_display))],
                    format!("LunaHook already attached to {game_display}"),
                ),
                None,
            );
            changed = true;
        } else if has_preloaded
            && !luna_injected
            && inner.texthook.warned_preloaded_session.as_deref() != Some(&session_id)
        {
            inner.texthook.warned_preloaded_session = Some(session_id.clone());
            let game_display = if game.is_empty() { "game".into() } else { game.clone() };
            inner.push_event(
                "texthook",
                "warning",
                ActivityText::with_params(
                    "home.activity.events.texthookPreloadedHooks",
                    &[("game", json!(game_display))],
                    format!("{game_display} already had a text hook loaded"),
                ),
                Some(preloaded.join(", ")),
            );
            changed = true;
        }

        let selected_hook = status["selectedHookId"]
            .as_str()
            .filter(|s| !s.trim().is_empty());
        let hook_count = status["hookCount"].as_u64().unwrap_or(0);
        let agent_phase = status["agentPhase"].as_str().unwrap_or("");
        let detail = non_empty(&inner.texthook.game);

        let (tone, track_text) = if luna_injected {
            (
                "warning",
                ActivityText::plain(
                    "home.activity.status.texthookLunaAlreadyAttached",
                    "LunaHook already attached",
                ),
            )
        } else if has_preloaded && preloaded.iter().any(|m| m.to_ascii_lowercase().starts_with("lunahook")) {
            (
                "warning",
                ActivityText::plain(
                    "home.activity.status.texthookLunaAlreadyAttached",
                    "LunaHook already attached",
                ),
            )
        } else if engine_raw == "agent" {
            match agent_phase {
                "attaching" | "starting" => (
                    "active",
                    ActivityText::with_params(
                        "home.activity.status.texthookAttaching",
                        &[("engine", json!(engine))],
                        format!("{engine} attaching…"),
                    ),
                ),
                _ if inner.texthook.received_text => (
                    "ok",
                    ActivityText::with_params(
                        "home.activity.status.texthookActive",
                        &[("engine", json!(engine))],
                        format!("{engine} active"),
                    ),
                ),
                _ => (
                    "active",
                    ActivityText::with_params(
                        "home.activity.status.texthookWaiting",
                        &[("engine", json!(engine))],
                        format!("{engine} waiting for text"),
                    ),
                ),
            }
        } else if selected_hook.is_none() {
            if hook_count > 0 {
                (
                    "warning",
                    ActivityText::with_params(
                        "home.activity.status.texthookSelectHook",
                        &[("engine", json!(engine)), ("count", json!(hook_count))],
                        format!("{engine}: select a hook ({hook_count})"),
                    ),
                )
            } else {
                (
                    "active",
                    ActivityText::with_params(
                        "home.activity.status.texthookWaiting",
                        &[("engine", json!(engine))],
                        format!("{engine} waiting for text"),
                    ),
                )
            }
        } else if inner.texthook.received_text {
            (
                "ok",
                ActivityText::with_params(
                    "home.activity.status.texthookActive",
                    &[("engine", json!(engine))],
                    format!("{engine} active"),
                ),
            )
        } else {
            (
                "active",
                ActivityText::with_params(
                    "home.activity.status.texthookWaiting",
                    &[("engine", json!(engine))],
                    format!("{engine} waiting for text"),
                ),
            )
        };

        if Inner::update_track(&mut inner.tracks.texthook, tone, track_text, detail, true) {
            changed = true;
        }
        changed
    });
}

pub fn texthook_hook_selected(app: &AppHandle, hook_name: &str) {
    let trimmed = hook_name.trim();
    if trimmed.is_empty() {
        return;
    }
    mutate_and_emit(app, |inner| {
        inner.push_event(
            "texthook",
            "info",
            ActivityText::with_params(
                "home.activity.events.texthookHookSelected",
                &[("hook", json!(trimmed))],
                format!("Selected hook: {trimmed}"),
            ),
            non_empty(&inner.texthook.game),
        );
        true
    });
}

pub fn texthook_text_received(app: &AppHandle) {
    mutate_and_emit(app, |inner| {
        if !inner.texthook.running || inner.texthook.received_text {
            return false;
        }
        inner.texthook.received_text = true;
        let engine = hook_engine_label(&inner.texthook.engine);
        let detail = non_empty(&inner.texthook.game);
        if inner.tracks.texthook.tone != "warning" {
            Inner::update_track(
                &mut inner.tracks.texthook,
                "ok",
                ActivityText::with_params(
                    "home.activity.status.texthookActive",
                    &[("engine", json!(engine))],
                    format!("{engine} active"),
                ),
                detail.clone(),
                true,
            );
        }
        inner.push_event(
            "texthook",
            "ok",
            ActivityText::with_params(
                "home.activity.events.texthookReceivingText",
                &[("engine", json!(engine))],
                format!("{engine} receiving text"),
            ),
            detail,
        );
        true
    });
}

pub fn texthook_error(app: &AppHandle, error: &str) {
    let trimmed = error.trim();
    if trimmed.is_empty() {
        return;
    }
    mutate_and_emit(app, |inner| {
        if inner.texthook.last_error.as_deref() == Some(trimmed) {
            return false;
        }
        inner.texthook.last_error = Some(trimmed.to_owned());
        inner.push_event(
            "texthook",
            "error",
            ActivityText::plain("home.activity.events.texthookError", "Text hook error"),
            Some(trimmed.to_owned()),
        );
        true
    });
}

/* ------------------------------------------------------------------ */
/*  Text Intake / Texthooker observers                                 */
/* ------------------------------------------------------------------ */

pub fn intake_pause_changed(app: &AppHandle, paused: bool) {
    mutate_and_emit(app, |inner| {
        let changed = inner.intake.paused != paused;
        inner.intake.paused = paused;
        let track_changed = inner.recompute_intake_track();
        if changed {
            let (tone, key, fallback) = if paused {
                (
                    "warning",
                    "home.activity.events.intakePaused",
                    "Text intake paused",
                )
            } else {
                (
                    "ok",
                    "home.activity.events.intakeResumed",
                    "Text intake resumed",
                )
            };
            inner.push_event("intake", tone, ActivityText::plain(key, fallback), None);
            true
        } else {
            track_changed
        }
    });
}

pub fn intake_sources_changed(
    app: &AppHandle,
    clipboard_state: &str,
    websockets: &BTreeMap<String, String>,
) {
    mutate_and_emit(app, |inner| {
        let mut changed = false;
        let prev_ws = inner.intake.websockets.clone();
        for (url, label) in websockets {
            if !prev_ws.contains_key(url) {
                inner.intake.received_text = false;
                inner.push_event(
                    "intake",
                    "ok",
                    ActivityText::with_params(
                        "home.activity.events.wsConnected",
                        &[("source", json!(label))],
                        format!("{label} connected"),
                    ),
                    None,
                );
                changed = true;
            }
        }
        for (url, label) in &prev_ws {
            if !websockets.contains_key(url) {
                inner.push_event(
                    "intake",
                    "warning",
                    ActivityText::with_params(
                        "home.activity.events.wsDisconnected",
                        &[("source", json!(label))],
                        format!("{label} disconnected"),
                    ),
                    None,
                );
                changed = true;
            }
        }
        if inner.intake.clipboard_state != clipboard_state {
            inner.intake.clipboard_state = clipboard_state.to_owned();
            changed = true;
        }
        if inner.intake.websockets != *websockets {
            inner.intake.websockets = websockets.clone();
            changed = true;
        }
        if inner.recompute_intake_track() {
            changed = true;
        }
        changed
    });
}

pub fn intake_line_received(app: &AppHandle, source_display_name: &str, source_kind: &str) {
    let source = non_empty(source_display_name)
        .or_else(|| non_empty(source_kind))
        .unwrap_or_else(|| "Texthooker".into());
    mutate_and_emit(app, |inner| {
        let first_or_switched =
            !inner.intake.received_text || inner.intake.last_source.as_deref() != Some(&source);
        inner.intake.received_text = true;
        inner.intake.last_source = Some(source.clone());
        let mut changed = inner.recompute_intake_track();
        if first_or_switched && source_kind != "ocr" && source_kind != "texthook" {
            inner.push_event(
                "intake",
                "ok",
                ActivityText::with_params(
                    "home.activity.events.intakeReceiving",
                    &[("source", json!(source))],
                    format!("Texthooker receiving text from {source}"),
                ),
                None,
            );
            changed = true;
        }
        changed
    });
}

/* ------------------------------------------------------------------ */
/*  Mining & Anki observers                                            */
/* ------------------------------------------------------------------ */

pub fn mining_started(
    app: &AppHandle,
    note_id: u64,
    word: &str,
    source: &str,
) -> MiningActivityGuard {
    let word_trimmed = word.trim().to_owned();
    mutate_and_emit(app, |inner| {
        if let Some(existing) = inner
            .mining_jobs
            .iter_mut()
            .find(|job| job.note_id == note_id)
        {
            if !word_trimmed.is_empty() {
                existing.word = word_trimmed.clone();
            }
            existing.stage = "starting".into();
        } else {
            inner.mining_jobs.push(ActiveMiningJob {
                note_id,
                word: word_trimmed.clone(),
                stage: "starting".into(),
            });
        }
        inner.recompute_mining_track();
        let title = if word_trimmed.is_empty() {
            ActivityText::plain("home.activity.events.miningStartedUnnamed", "Mining started")
        } else {
            ActivityText::with_params(
                "home.activity.events.miningStarted",
                &[("word", json!(word_trimmed))],
                format!("Mining started for {word_trimmed}"),
            )
        };
        inner.push_event("mining", "active", title, non_empty(source));
        true
    });
    MiningActivityGuard {
        app: app.clone(),
        note_id,
        finished: false,
    }
}

pub fn mining_stage(app: &AppHandle, note_id: u64, word: &str, stage: &str) {
    let word_trimmed = word.trim().to_owned();
    mutate_and_emit(app, |inner| {
        if let Some(job) = inner
            .mining_jobs
            .iter_mut()
            .find(|job| job.note_id == note_id)
        {
            if !word_trimmed.is_empty() {
                job.word = word_trimmed;
            }
            job.stage = stage.to_owned();
            inner.recompute_mining_track()
        } else {
            false
        }
    });
}

fn mining_drop(app: &AppHandle, note_id: u64) {
    mutate_and_emit(app, |inner| {
        let before = inner.mining_jobs.len();
        inner.mining_jobs.retain(|job| job.note_id != note_id);
        let removed = inner.mining_jobs.len() != before;
        let track_changed = inner.recompute_mining_track();
        removed || track_changed
    });
}

fn mining_completed(app: &AppHandle, note_id: u64, word: &str, elapsed_ms: u64) {
    mutate_and_emit(app, |inner| {
        let fallback_word = inner
            .mining_jobs
            .iter()
            .find(|job| job.note_id == note_id)
            .map(|job| job.word.clone())
            .unwrap_or_default();
        inner.mining_jobs.retain(|job| job.note_id != note_id);
        inner.recompute_mining_track();
        let resolved_word = non_empty(word).or_else(|| non_empty(&fallback_word));
        let title = match resolved_word {
            Some(w) => ActivityText::with_params(
                "home.activity.events.miningCompleted",
                &[("word", json!(w))],
                format!("Mined {w}"),
            ),
            None => ActivityText::plain(
                "home.activity.events.miningCompletedUnnamed",
                "Card updated",
            ),
        };
        inner.push_event(
            "mining",
            "ok",
            title,
            Some(format_duration_short(elapsed_ms)),
        );
        true
    });
}

fn mining_cancelled(app: &AppHandle, note_id: u64, word: &str) {
    mutate_and_emit(app, |inner| {
        let fallback_word = inner
            .mining_jobs
            .iter()
            .find(|job| job.note_id == note_id)
            .map(|job| job.word.clone())
            .unwrap_or_default();
        inner.mining_jobs.retain(|job| job.note_id != note_id);
        inner.recompute_mining_track();
        let w = non_empty(word)
            .or_else(|| non_empty(&fallback_word))
            .unwrap_or_else(|| format!("#{note_id}"));
        inner.push_event(
            "mining",
            "neutral",
            ActivityText::with_params(
                "home.activity.events.miningCancelled",
                &[("word", json!(w))],
                format!("Cancelled card confirmation for {w}"),
            ),
            None,
        );
        true
    });
}

fn mining_deleted(app: &AppHandle, note_id: u64, word: &str) {
    mutate_and_emit(app, |inner| {
        let fallback_word = inner
            .mining_jobs
            .iter()
            .find(|job| job.note_id == note_id)
            .map(|job| job.word.clone())
            .unwrap_or_default();
        inner.mining_jobs.retain(|job| job.note_id != note_id);
        inner.recompute_mining_track();
        let w = non_empty(word)
            .or_else(|| non_empty(&fallback_word))
            .unwrap_or_else(|| format!("#{note_id}"));
        inner.push_event(
            "mining",
            "info",
            ActivityText::with_params(
                "home.activity.events.miningDeleted",
                &[("word", json!(w))],
                format!("Deleted Anki note for {w}"),
            ),
            None,
        );
        true
    });
}

pub fn mining_failed(app: &AppHandle, note_id: u64, error: &str) {
    mutate_and_emit(app, |inner| {
        inner.mining_jobs.retain(|job| job.note_id != note_id);
        inner.recompute_mining_track();
        inner.push_event(
            "mining",
            "error",
            ActivityText::plain("home.activity.events.miningFailed", "Mining failed"),
            non_empty(error),
        );
        true
    });
}

pub fn mining_field_mismatch(app: &AppHandle, model_name: &str, missing: &str) {
    mutate_and_emit(app, |inner| {
        inner.push_event(
            "mining",
            "warning",
            ActivityText::with_params(
                "home.activity.events.miningFieldMismatch",
                &[("model", json!(model_name))],
                format!("Anki field mismatch on {model_name}"),
            ),
            non_empty(missing),
        );
        true
    });
}

pub fn anki_connection_changed(app: &AppHandle, connected: bool, beacon_connected: bool) {
    mutate_and_emit(app, |inner| {
        let mut changed = false;
        let prev_connected = inner.anki_connected;
        let prev_beacon = inner.anki_beacon_connected;
        inner.anki_connected = Some(connected);
        inner.anki_beacon_connected = Some(beacon_connected);

        if prev_connected != Some(connected) {
            if connected {
                inner.push_event(
                    "anki",
                    "ok",
                    ActivityText::plain("home.activity.events.ankiConnected", "Anki connected"),
                    None,
                );
                changed = true;
            } else if prev_connected == Some(true) {
                inner.push_event(
                    "anki",
                    "warning",
                    ActivityText::plain(
                        "home.activity.events.ankiDisconnected",
                        "Anki disconnected",
                    ),
                    None,
                );
                changed = true;
            }
        }
        if prev_beacon != Some(beacon_connected) && beacon_connected {
            inner.push_event(
                "anki",
                "ok",
                ActivityText::plain(
                    "home.activity.events.ankiBeaconConnected",
                    "AnkiBeacon connected",
                ),
                None,
            );
            changed = true;
        }
        if inner.recompute_mining_track() {
            changed = true;
        }
        changed
    });
}

/* ------------------------------------------------------------------ */
/*  OBS, Overlay, and System observers                                 */
/* ------------------------------------------------------------------ */

pub fn obs_connection_changed(app: &AppHandle, connected: bool) {
    mutate_and_emit(app, |inner| {
        let prev = inner.obs_connected;
        if prev == Some(connected) {
            return false;
        }
        inner.obs_connected = Some(connected);
        if connected {
            inner.push_event(
                "obs",
                "ok",
                ActivityText::plain("home.activity.events.obsConnected", "OBS connected"),
                None,
            );
            true
        } else if prev == Some(true) {
            inner.push_event(
                "obs",
                "warning",
                ActivityText::plain("home.activity.events.obsDisconnected", "OBS disconnected"),
                None,
            );
            true
        } else {
            false
        }
    });
}

pub fn scene_changed(app: &AppHandle, scene_name: &str) {
    let trimmed = scene_name.trim();
    if trimmed.is_empty()
        || matches!(
            trimmed,
            "GSM HELPER" | "GSM HELPER - DONT TOUCH" | "GSM Helper" | "GSM Helper - DONT TOUCH"
        )
    {
        return;
    }
    mutate_and_emit(app, |inner| {
        if inner.last_scene.as_deref() == Some(trimmed) {
            return false;
        }
        inner.last_scene = Some(trimmed.to_owned());
        inner.push_event(
            "obs",
            "info",
            ActivityText::with_params(
                "home.activity.events.sceneChanged",
                &[("game", json!(trimmed))],
                format!("Switched game to {trimmed}"),
            ),
            None,
        );
        true
    });
}

pub fn overlay_state_changed(app: &AppHandle, running: bool) {
    mutate_and_emit(app, |inner| {
        let prev = inner.overlay_running;
        if prev == Some(running) {
            return false;
        }
        inner.overlay_running = Some(running);
        if running {
            inner.push_event(
                "overlay",
                "ok",
                ActivityText::plain("home.activity.events.overlayStarted", "Overlay started"),
                None,
            );
            true
        } else if prev == Some(true) {
            inner.push_event(
                "overlay",
                "neutral",
                ActivityText::plain("home.activity.events.overlayStopped", "Overlay stopped"),
                None,
            );
            true
        } else {
            false
        }
    });
}

pub fn game_privilege_warning(app: &AppHandle, warning_id: &str, exe_name: &str) {
    let trimmed = exe_name.trim();
    if trimmed.is_empty() {
        return;
    }
    mutate_and_emit(app, |inner| {
        if inner.last_privilege_warning_id.as_deref() == Some(warning_id) {
            return false;
        }
        inner.last_privilege_warning_id = Some(warning_id.to_owned());
        inner.push_event(
            "system",
            "warning",
            ActivityText::with_params(
                "home.activity.events.gameElevated",
                &[("game", json!(trimmed))],
                format!("{trimmed} is running as administrator"),
            ),
            None,
        );
        true
    });
}

fn truncate_preview(text: &str, max_chars: usize) -> String {
    let single_line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = single_line.chars();
    let preview: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{preview}…")
    } else {
        preview
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inner_bounds_event_history_newest_first() {
        let mut inner = Inner::default();
        for i in 0..(MAX_EVENTS + 15) {
            inner.push_event(
                "system",
                "info",
                ActivityText::plain("home.activity.events.obsConnected", format!("Event {i}")),
                None,
            );
        }
        assert_eq!(inner.events.len(), MAX_EVENTS);
        assert_eq!(inner.total_recorded, (MAX_EVENTS + 15) as u64);
        assert_eq!(
            inner.events.front().unwrap().title.fallback,
            format!("Event {}", MAX_EVENTS + 14)
        );
        assert_eq!(
            inner.events.back().unwrap().title.fallback,
            "Event 15"
        );
    }

    #[test]
    fn mining_track_reflects_active_stages_and_queue_depth() {
        let mut inner = Inner::default();
        inner.anki_connected = Some(true);
        inner.recompute_mining_track();
        assert_eq!(inner.tracks.mining.status.key, "home.activity.status.miningReady");
        assert!(!inner.tracks.mining.active);

        inner.mining_jobs.push(ActiveMiningJob {
            note_id: 1,
            word: "食べる".into(),
            stage: "starting".into(),
        });
        inner.recompute_mining_track();
        assert_eq!(inner.tracks.mining.status.key, "home.activity.status.miningStarting");
        assert!(inner.tracks.mining.active);

        inner.mining_jobs.push(ActiveMiningJob {
            note_id: 2,
            word: "走る".into(),
            stage: "media".into(),
        });
        inner.recompute_mining_track();
        assert_eq!(inner.tracks.mining.status.key, "home.activity.status.miningMedia");
        assert_eq!(inner.tracks.mining.detail.as_deref(), Some("+1"));
        assert_eq!(inner.tracks.mining.status.params["more"], json!(1));

        inner.mining_jobs.clear();
        inner.recompute_mining_track();
        assert_eq!(inner.tracks.mining.status.key, "home.activity.status.miningReady");
        assert!(!inner.tracks.mining.active);
    }

    #[test]
    fn ocr_and_intake_tracks_update_without_redundant_changes() {
        let mut inner = Inner::default();
        inner.ocr.running = true;
        inner.ocr.mode = "auto".into();
        inner.ocr.engine = "screenai".into();
        assert!(inner.recompute_ocr_track(Some("scanning")));
        assert_eq!(inner.tracks.ocr.status.key, "home.activity.status.ocrScanningEngine");
        assert_eq!(inner.tracks.ocr.status.params["engine"], json!("ScreenAI"));
        assert!(!inner.recompute_ocr_track(Some("scanning")));

        assert!(inner.recompute_ocr_track(Some("no_capture_area")));
        assert_eq!(inner.tracks.ocr.tone, "warning");
        assert_eq!(inner.tracks.ocr.status.key, "home.activity.status.ocrNoCaptureArea");

        inner.intake.websockets.insert("ws://localhost:2333".into(), "LunaTranslator".into());
        assert!(inner.recompute_intake_track());
        assert_eq!(inner.tracks.intake.status.key, "home.activity.status.intakeWaitingSource");
        assert_eq!(inner.tracks.intake.tone, "active");

        inner.intake.paused = true;
        assert!(inner.recompute_intake_track());
        assert_eq!(inner.tracks.intake.status.key, "home.activity.status.intakePaused");
        assert_eq!(inner.tracks.intake.tone, "warning");
    }
}
