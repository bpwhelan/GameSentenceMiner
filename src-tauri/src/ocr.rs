//! One long-lived blocking worker, owned by Tauri state. Commands never run OCR
//! on the event loop or Tokio pool. The mailbox has one slot, with generation
//! fencing for pause, stop, reconfiguration, and superseded manual requests.
use crate::overlay::Capture;
use gsm_overlay::{
    engines::Engines,
    ocr::{self, flag, number, FinishOutcome, Stability},
    pipeline::{ocr_coordinates, CoordinateSpace, Recognition},
    scheduling::ThreadPolicy,
};
use image::{DynamicImage, GenericImageView};
use serde::Serialize;
use tauri::Manager;
use serde_json::{json, Value};
use std::{
    fs::{self, File, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    sync::{Arc, Condvar, Mutex, Weak},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
#[cfg(all(test, windows))]
mod benchmark;
#[path = "ocr/inputs.rs"]
pub(crate) mod inputs;
#[path = "ocr/keyboard.rs"]
pub(crate) mod keyboard;
#[path = "ocr/telemetry.rs"]
pub(crate) mod telemetry;

#[derive(Clone, Copy, Default, Serialize)]
#[serde(rename_all = "snake_case")]
enum AutoActivity {
    #[default]
    Scanning,
    WaitingForContext,
    WaitingForTarget,
    NoCaptureArea,
    NoText,
    Stabilizing,
    Watching,
}

#[derive(Default)]
struct Inner {
    worker: Option<std::thread::JoinHandle<()>>,
    generation: u64,
    cleaned: u64,
    session: String,
    config: Arc<Value>,
    // A manual request invalidates in-flight work but may be looking at a
    // completely different window. Keep automatic history across those scans.
    previous_dialogue: Arc<str>,
    running: bool,
    paused: bool,
    closed: bool,
    pending: Option<String>,
    clipboard: Option<image::RgbaImage>,
    pending_ready: Option<Instant>,
    lease: Option<Instant>,
    auto_activity: AutoActivity,
    preview: Value,
    metrics: Value,
    telemetry: telemetry::TelemetryTracker,
}
type Shared = Arc<(Mutex<Inner>, Condvar)>;
const CONTEXT_LEASE: Duration = Duration::from_secs(4);

impl Inner {
    fn remember_dialogue(&mut self, action: &str, screen: String) {
        if matches!(action, "auto" | "manual_ocr") {
            self.previous_dialogue = screen.into();
        }
    }

    fn has_current_context(&self) -> bool {
        self.lease.is_some_and(|t| t.elapsed() < CONTEXT_LEASE)
    }

    fn auto_activity(&self) -> Option<AutoActivity> {
        if !self.running || self.paused || self.config["mode"] != "auto" {
            return None;
        }
        Some(if !self.has_current_context() {
            AutoActivity::WaitingForContext
        } else if self.config["available"] != true {
            AutoActivity::WaitingForTarget
        } else {
            self.auto_activity
        })
    }
}

#[derive(Clone)]
pub struct Ocr(Shared, Arc<telemetry::ResourceSampler>);
impl Ocr {
    pub fn new(app: tauri::AppHandle) -> Self {
        let shared = Arc::new((Mutex::new(Inner::default()), Condvar::new()));
        let resources = Arc::new(telemetry::ResourceSampler::default());
        let worker = shared.clone();
        let worker_resources = resources.clone();
        let thread = std::thread::Builder::new()
            .name("gsm-ocr".into())
            .spawn({
                let app = app.clone();
                move || run(app, worker, worker_resources)
            })
            .expect("Start OCR worker");
        shared.0.lock().unwrap().worker = Some(thread);
        let this = Self(shared, resources);
        inputs::start(app, this.clone());
        this
    }
    pub fn telemetry(&self) -> Value {
        let resources = self.1.sample();
        let s = self.0.0.lock().unwrap();
        let settings = &s.config["settings"];
        let mode = s.config["mode"].as_str().unwrap_or("auto");
        let two_pass = mode == "auto" && flag(settings, "twoPassOCR", true);
        let first = settings["ocr1"].as_str().unwrap_or("");
        let second = settings["ocr2"].as_str().unwrap_or(first);
        let interval_ms = number(settings, "scanRate", 0.5).clamp(0.1, 60.0) * 1000.0;
        let auto_activity = serde_json::to_value(s.auto_activity()).unwrap_or(Value::Null);
        s.telemetry.snapshot(
            Instant::now(),
            s.running,
            s.paused,
            mode,
            interval_ms,
            first,
            second,
            two_pass,
            auto_activity,
            resources,
        )
    }
    pub fn command(&self, message: Value) -> Result<Value, String> {
        let (lock, wake) = &*self.0;
        let mut s = lock.lock().map_err(|_| "OCR worker failed")?;
        let action = message["action"].as_str().ok_or("Missing OCR action")?;
        if action == "status" {
            return Ok(status(&s));
        }
        if action == "preview" {
            return Ok(s.preview.clone());
        }
        if s.closed {
            return Err("OCR worker has shut down".into());
        }
        if action != "start" && message["session"].as_str() != Some(&s.session) {
            return Err("Obsolete OCR session".into());
        }
        match action {
            "start" | "configure" => {
                let config = &message["config"];
                validate(config)?;
                if action == "start" {
                    s.session = message["session"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .ok_or("Missing OCR session")?
                        .into();
                    s.running = true;
                    s.paused = false;
                    s.metrics = Value::Null;
                    s.telemetry.reset_session();
                }
                // An unchanged heartbeat can renew a lease, but must never
                // make an in-flight scan from an expired lease current again.
                if s.config.as_ref() != config
                    || action == "start"
                    || (s.running && !s.has_current_context())
                {
                    s.generation += 1;
                    s.config = Arc::new(config.clone());
                    s.previous_dialogue = Arc::default();
                    s.pending = None;
                    s.clipboard = None;
                    s.pending_ready = None;
                    s.auto_activity = AutoActivity::Scanning;
                    s.preview = Value::Null;
                }
                s.lease = Some(Instant::now());
            }
            "renew_lease" => {
                let was_expired = s.running && !s.has_current_context();
                if was_expired {
                    s.generation += 1;
                    s.previous_dialogue = Arc::default();
                    s.pending = None;
                    s.clipboard = None;
                    s.pending_ready = None;
                    s.auto_activity = AutoActivity::Scanning;
                    s.preview = Value::Null;
                }
                s.lease = Some(Instant::now());
                if was_expired {
                    wake.notify_all();
                }
                return Ok(status(&s));
            }
            "stop" => {
                s.generation += 1;
                s.running = false;
                s.previous_dialogue = Arc::default();
                s.pending = None;
                s.clipboard = None;
                s.pending_ready = None;
                s.preview = Value::Null;
            }
            "pause" | "unpause" | "toggle_pause" => {
                s.paused = match action {
                    "pause" => true,
                    "unpause" => false,
                    _ => !s.paused,
                };
                s.generation += 1;
                // Pause cancels pending recognition, but resuming the same
                // scene should not send the last visible page again.
                s.pending = None;
                s.clipboard = None;
                s.pending_ready = None;
                s.preview = Value::Null;
            }
            "manual_ocr" | "menu_ocr" | "whole_window_ocr" | "area_select_ocr"
            | "clipboard_ocr" => {
                if !s.running {
                    return Err("OCR is stopped".into());
                }
                s.generation += 1;
                s.pending = Some(action.into());
                s.pending_ready = Some(
                    Instant::now()
                        + Duration::from_millis(
                            message["delayMs"].as_u64().unwrap_or(0).min(10000),
                        ),
                );
            }
            "toggle_force_stable" | "set_force_stable" => {
                let enabled = if action == "set_force_stable" {
                    message["enabled"].as_bool().unwrap_or(false)
                } else {
                    !flag(&s.config["settings"], "force_stable", false)
                };
                Arc::make_mut(&mut s.config)["settings"]["force_stable"] = json!(enabled);
                s.generation += 1;
            }
            _ => return Err(format!("Unknown native OCR command: {action}")),
        }
        wake.notify_all();
        Ok(status(&s))
    }
    pub fn wait_stopped(&self) -> Result<(), String> {
        let (lock, wake) = &*self.0;
        let s = lock.lock().map_err(|_| "OCR worker failed")?;
        let generation = s.generation;
        let (s, timeout) = wake
            .wait_timeout_while(s, Duration::from_secs(30), |s| {
                s.cleaned < generation && !s.running
            })
            .map_err(|_| "OCR worker failed")?;
        if timeout.timed_out() && s.cleaned < generation {
            Err("OCR is still finishing an inference; shutdown was not acknowledged".into())
        } else {
            Ok(())
        }
    }
    pub fn join_worker(&self) {
        let worker = self.0.0.lock().unwrap().worker.take();
        if let Some(worker) = worker {
            let _ = worker.join();
        }
    }
    pub fn shutdown(&self) {
        let (lock, wake) = &*self.0;
        let mut s = lock.lock().unwrap();
        s.closed = true;
        s.running = false;
        s.generation += 1;
        s.pending = None;
        s.clipboard = None;
        s.pending_ready = None;
        wake.notify_all();
    }
}
fn status(s: &Inner) -> Value {
    json!({"isRunning":s.running,"paused":s.paused,"manual":s.config["mode"]=="manual",
        "current_engine":s.config["settings"]["ocr2"],"scan_rate":number(&s.config["settings"],"scanRate",0.5),
        "force_stable":flag(&s.config["settings"],"force_stable",false),"runtime":"rust",
        "auto_activity":s.auto_activity(),"metrics":s.metrics})
}
fn validate(config: &Value) -> Result<(), String> {
    if !config["profile"].is_string() || !config["settings"].is_object() {
        return Err("Invalid OCR configuration".into());
    }
    for key in ["ocr1", "ocr2"] {
        if !config["settings"][key]
            .as_str()
            .is_some_and(|name| crate::ocr_coordinator::NATIVE_ENGINES.contains(&name))
        {
            return Err(format!("Engine {key} has no native implementation"));
        }
    }
    if !matches!(config["mode"].as_str(), Some("auto" | "manual")) {
        return Err("Invalid OCR mode".into());
    }
    Ok(())
}
fn emit(app: &tauri::AppHandle, s: &Inner, event: &str, data: Value) {
    crate::ocr_coordinator::on_native_ocr_event(app, &s.session, event, data);
}
fn milliseconds() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}
struct ReaderImage {
    owner: uuid::Uuid,
    pixels: image::RgbaImage,
    captured_at: u128,
}

struct PendingFrame {
    prepared: ocr::Prepared,
    frame_hash: u64,
    recognized: Recognition,
    captured_at: u128,
    dimensions: (u32, u32),
    reader_image: Option<ReaderImage>,
}

struct DeliveredScan {
    recognition: Recognition,
    dialogue_start: usize,
    geometry: Value,
    metrics: Value,
}

// Manual actions always return the full selection. Automatic scans use a
// suffix for mining while retaining all of the original boxes for lookup.
fn dialogue_start(action: &str, previous: &str, screen: &str, settings: &Value) -> Option<usize> {
    if action != "auto" {
        return Some(0);
    }
    ocr::new_dialogue(previous, screen, settings).map(|text| screen.len() - text.len())
}

fn format_dialogue(dialogue: &str, category: &str, settings: &Value) -> String {
    let keep = flag(
        settings,
        &format!("keep_newline_{category}"),
        !flag(settings, "advancedMode", false) || flag(settings, "keep_newline", false),
    );
    if keep {
        dialogue.to_owned()
    } else {
        dialogue.replace('\n', "")
    }
}

// WGC can lend the same immutable frame to several consecutive scans. A
// weak reference keeps its identity unambiguous without retaining the pixels
// or preventing the capture session from recycling their buffer.
#[derive(Default)]
struct AutoSourceHash {
    generation: u64,
    pixels: Weak<DynamicImage>,
    hash: u64,
}

impl AutoSourceHash {
    fn get(
        &mut self,
        generation: u64,
        pixels: &Arc<DynamicImage>,
        compute: impl FnOnce() -> u64,
    ) -> u64 {
        // A new configuration can select different regions of the same frame.
        if self.generation != generation || self.pixels.as_ptr() != Arc::as_ptr(pixels) {
            self.hash = compute();
            self.generation = generation;
            self.pixels = Arc::downgrade(pixels);
        }
        self.hash
    }
}

impl ReaderImage {
    fn publish(self, app: &tauri::AppHandle, lines: &[gsm_overlay::pipeline::TextBox], language: &str) {
        app.state::<crate::obs::Obs>().prepare_remote_ocr_frame(
            self.owner, self.pixels, lines, language, self.captured_at,
        );
    }
}

struct ScanTrace {
    started: Instant,
    action: String,
    two_pass: bool,
    outcome: telemetry::ScanOutcome,
    capture_ms: f64,
    first_pass_ms: Option<f64>,
    second_pass_ms: Option<f64>,
    ocr_ms: Option<f64>,
    first_engine: Option<String>,
    second_engine: Option<String>,
    frame_size: Option<[u32; 2]>,
    crop_size: Option<[u32; 2]>,
    ran_inference: bool,
    inference_passes: u64,
    first_pass_boxes: usize,
    first_pass_text: String,
    final_boxes: usize,
    repeated_prefix_chars: usize,
    final_text: String,
    error: Option<String>,
}

impl ScanTrace {
    fn new(started: Instant, action: &str) -> Self {
        Self {
            started,
            action: action.to_owned(),
            two_pass: false,
            outcome: telemetry::ScanOutcome::NoText,
            capture_ms: 0.0,
            first_pass_ms: None,
            second_pass_ms: None,
            ocr_ms: None,
            first_engine: None,
            second_engine: None,
            frame_size: None,
            crop_size: None,
            ran_inference: false,
            inference_passes: 0,
            first_pass_boxes: 0,
            first_pass_text: String::new(),
            final_boxes: 0,
            repeated_prefix_chars: 0,
            final_text: String::new(),
            error: None,
        }
    }
}

#[derive(Default)]
struct LogState {
    last_run1_preview: Option<String>,
    last_run1_boxes: Option<usize>,
    logged_no_text: bool,
    logged_no_area: bool,
}

impl LogState {
    fn reset(&mut self) {
        *self = Self::default();
    }
}

struct DebugJsonlWriter {
    session: String,
    path: PathBuf,
    file: File,
}

impl DebugJsonlWriter {
    fn open(profile: &Path, session: &str) -> Result<Self, String> {
        let dir = profile.join("logs");
        fs::create_dir_all(&dir).map_err(|e| format!("Failed creating {}: {e}", dir.display()))?;
        let stamp = chrono::Local::now().format("%Y%m%d_%H%M%S");
        let path = dir.join(format!("ocr_debug_{stamp}.jsonl"));
        let file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .map_err(|e| format!("Failed opening {}: {e}", path.display()))?;
        Ok(Self {
            session: session.to_owned(),
            path,
            file,
        })
    }

    fn write(&mut self, trace: &ScanTrace, total_ms: f64) {
        let entry = json!({
            "ts": milliseconds(),
            "session": self.session,
            "action": trace.action,
            "outcome": trace.outcome,
            "two_pass": trace.two_pass,
            "first_engine": trace.first_engine,
            "second_engine": trace.second_engine,
            "capture_ms": (trace.capture_ms * 10.0).round() / 10.0,
            "first_pass_ms": trace.first_pass_ms.map(|v| (v * 10.0).round() / 10.0),
            "second_pass_ms": trace.second_pass_ms.map(|v| (v * 10.0).round() / 10.0),
            "ocr_ms": trace.ocr_ms.map(|v| (v * 10.0).round() / 10.0),
            "total_ms": (total_ms * 10.0).round() / 10.0,
            "frame_size": trace.frame_size,
            "crop_size": trace.crop_size,
            "ran_inference": trace.ran_inference,
            "first_pass_boxes": trace.first_pass_boxes,
            "final_boxes": trace.final_boxes,
            "repeated_prefix_chars": trace.repeated_prefix_chars,
            "text_preview": telemetry::preview_text(
                if !trace.final_text.is_empty() {
                    &trace.final_text
                } else {
                    &trace.first_pass_text
                },
                160,
            ),
            "error": trace.error,
        });
        let _ = writeln!(self.file, "{entry}");
    }
}

fn action_display_label(action: &str) -> Option<&'static str> {
    match action {
        "manual_ocr" => Some("manual"),
        "menu_ocr" => Some("menu"),
        "area_select_ocr" => Some("area"),
        "whole_window_ocr" => Some("window"),
        "clipboard_ocr" => Some("clipboard"),
        _ => None,
    }
}

fn build_scan_logs(
    trace: &ScanTrace,
    total_ms: f64,
    log_state: &mut LogState,
    debug_logging: bool,
) -> Vec<String> {
    use telemetry::{engine_display_label, preview_text, ScanOutcome};

    let mut lines = Vec::new();
    let automatic = trace.action == "auto";
    let first_label = engine_display_label(trace.first_engine.as_deref().unwrap_or(""));
    let second_label = engine_display_label(
        trace
            .second_engine
            .as_deref()
            .or(trace.first_engine.as_deref())
            .unwrap_or(""),
    );

    match trace.outcome {
        ScanOutcome::Cancelled | ScanOutcome::Error => {}
        ScanOutcome::Unchanged => {
            if debug_logging {
                lines.push(format!(
                    "Frame unchanged, skipped inference (capture {:.1}ms)",
                    trace.capture_ms
                ));
            }
        }
        ScanOutcome::NoArea => {
            if debug_logging || !log_state.logged_no_area {
                log_state.logged_no_area = true;
                lines.push("No usable OCR capture area configured for current frame.".into());
            }
        }
        ScanOutcome::Settled => {
            if debug_logging {
                let first_s = trace.first_pass_ms.unwrap_or(0.0) / 1000.0;
                lines.push(format!(
                    "OCR Run 1: Unchanged text in {first_s:.3}s using {first_label} (capture {:.0}ms)",
                    trace.capture_ms
                ));
            }
        }
        ScanOutcome::Stabilizing => {
            log_state.logged_no_text = false;
            log_state.logged_no_area = false;
            let first_s = trace.first_pass_ms.unwrap_or(0.0) / 1000.0;
            let preview = preview_text(&trace.first_pass_text, 200);
            if !preview.is_empty() {
                let changed = log_state.last_run1_preview.as_deref() != Some(preview.as_str());
                if debug_logging || changed {
                    log_state.last_run1_preview = Some(preview.clone());
                    lines.push(format!(
                        "OCR Run 1: Text recognized in {first_s:.3}s using {first_label} (capture {:.0}ms): {preview}",
                        trace.capture_ms
                    ));
                }
            } else if trace.first_pass_boxes > 0 {
                let changed = log_state.last_run1_boxes != Some(trace.first_pass_boxes);
                if debug_logging || changed {
                    log_state.last_run1_boxes = Some(trace.first_pass_boxes);
                    lines.push(format!(
                        "{} text boxes recognized in {first_s:.3}s using {first_label} (capture {:.0}ms)",
                        trace.first_pass_boxes, trace.capture_ms
                    ));
                }
            }
        }
        ScanOutcome::NoText => {
            log_state.logged_no_area = false;
            log_state.last_run1_preview = None;
            log_state.last_run1_boxes = None;
            let ocr_s = trace.ocr_ms.or(trace.first_pass_ms).unwrap_or(0.0) / 1000.0;
            if let Some(action_label) = action_display_label(&trace.action) {
                lines.push(format!(
                    "Manual OCR ({action_label}) finished in {ocr_s:.3}s using {second_label} (total {total_ms:.0}ms, capture {:.0}ms): no text detected",
                    trace.capture_ms
                ));
            } else if debug_logging || !log_state.logged_no_text {
                log_state.logged_no_text = true;
                lines.push(format!(
                    "No text detected in {ocr_s:.3}s using {first_label} (capture {:.0}ms)",
                    trace.capture_ms
                ));
            }
        }
        ScanOutcome::BlackHole => {
            log_state.logged_no_text = false;
            log_state.logged_no_area = false;
            lines.push("Text is inside a black hole OCR box, skipping further processing.".into());
        }
        ScanOutcome::Duplicate => {
            log_state.logged_no_text = false;
            log_state.logged_no_area = false;
            let ocr_s = trace.ocr_ms.or(trace.first_pass_ms).unwrap_or(0.0) / 1000.0;
            let preview = preview_text(&trace.final_text, 200);
            lines.push(format!(
                "Skipped duplicate OCR result in {ocr_s:.3}s using {second_label} (total {total_ms:.0}ms): {preview}"
            ));
        }
        ScanOutcome::Delivered => {
            log_state.logged_no_text = false;
            log_state.logged_no_area = false;
            log_state.last_run1_preview = None;
            log_state.last_run1_boxes = None;
            let preview = preview_text(&trace.final_text, 240);
            if let Some(second_ms) = trace.second_pass_ms {
                let second_s = second_ms / 1000.0;
                let first_ms = trace.first_pass_ms.unwrap_or(0.0);
                lines.push(format!(
                    "OCR Run 2: Text recognized in {second_s:.3}s using {second_label} (total {total_ms:.0}ms, capture {:.0}ms, pass1 {first_ms:.0}ms): {preview}",
                    trace.capture_ms
                ));
            } else {
                let ocr_s = trace.ocr_ms.or(trace.first_pass_ms).unwrap_or(0.0) / 1000.0;
                if let Some(action_label) = action_display_label(&trace.action) {
                    lines.push(format!(
                        "OCR Run 2 (bypassed): Text recognized in {ocr_s:.3}s using {second_label} ({action_label}, total {total_ms:.0}ms, capture {:.0}ms): {preview}",
                        trace.capture_ms
                    ));
                } else if automatic {
                    lines.push(format!(
                        "OCR Run 2 (bypassed): Text recognized in {ocr_s:.3}s using {second_label} (total {total_ms:.0}ms, capture {:.0}ms): {preview}",
                        trace.capture_ms
                    ));
                }
            }
        }
    }

    lines
}

fn run(app: tauri::AppHandle, shared: Shared, resources: Arc<telemetry::ResourceSampler>) {
    resources.register_current_worker_thread();
    let (lock, wake) = &*shared;
    let mut engines: Option<(PathBuf, Engines)> = None;
    let mut last_inference = Instant::now();
    let mut capture = Capture::default();
    let mut obs_capture = gsm_capture::obs::Capture::default();
    let mut gate = Stability::default();
    let mut generation = 0;
    let mut deadline = Instant::now();
    let mut last_error = String::new();
    let mut settled_frame = None;
    let mut settled_source: Option<(u64, [u32; 2])> = None;
    let mut last_source = AutoSourceHash::default();
    let mut pending_frame: Option<PendingFrame> = None;
    let mut reader_owner = None;
    let mut applied_policy: Option<ThreadPolicy> = None;
    let mut log_state = LogState::default();
    let mut debug_writer: Option<DebugJsonlWriter> = None;
    loop {
        let mut s = lock.lock().unwrap();
        if s.closed {
            capture.clear();
            obs_capture.clear();
            drop(debug_writer);
            return;
        }
        if !s.running {
            capture.clear();
            obs_capture.clear();
            gsm_capture::release_ocr_resize_buffers();
            engines = None;
            gate = Stability::default();
            settled_frame = None;
            settled_source = None;
            pending_frame = None;
            log_state.reset();
            debug_writer = None;
            s.cleaned = s.generation;
            wake.notify_all();
            drop(wake.wait(s).unwrap());
            continue;
        }
        let leased = s.has_current_context();
        let available = leased && s.config["available"] == true;
        // Manual requests may run while automatic OCR is paused. The picker
        // captures the desktop itself and does not require an active game.
        let pick = matches!(
            s.pending.as_deref(),
            Some("area_select_ocr" | "clipboard_ocr")
        );
        let automatic = s.config["mode"] == "auto" && !s.paused && available;
        if !leased || (!pick && (!available || (!automatic && s.pending.is_none()))) {
            capture.clear();
            obs_capture.clear();
            // A paused/manual session must not retain full-resolution frame
            // history, or keep its private ONNX models alive indefinitely.
            gate = Stability::default();
            settled_frame = None;
            settled_source = None;
            pending_frame = None;
            let remaining = Duration::from_secs(60).saturating_sub(last_inference.elapsed());
            if engines.is_some() && !remaining.is_zero() {
                drop(wake.wait_timeout(s, remaining).unwrap());
            } else {
                engines = None;
                gsm_capture::release_ocr_resize_buffers();
                // Commands and renewal of an expired lease signal this condvar.
                drop(wake.wait(s).unwrap());
            }
            continue;
        }
        if generation != s.generation {
            generation = s.generation;
            gate = Stability::default();
            capture.clear();
            obs_capture.clear();
            deadline = Instant::now();
            last_error.clear();
            settled_frame = None;
            settled_source = None;
            pending_frame = None;
            log_state.reset();
            let policy = ThreadPolicy::from_ocr_settings(&s.config["settings"]);
            if applied_policy.as_ref() != Some(&policy) {
                policy.apply_to_current_thread();
                if let Some((_, ref mut eng)) = engines {
                    eng.set_thread_policy(policy.clone());
                }
                applied_policy = Some(policy);
            }
        }
        if s.pending.is_none() && Instant::now() < deadline {
            // Release capture when the context lease expires, even at a slow
            // scan rate and after the service disappears without sending stop.
            let wait = deadline
                .saturating_duration_since(Instant::now())
                .min(CONTEXT_LEASE.saturating_sub(s.lease.unwrap().elapsed()));
            drop(wake.wait_timeout(s, wait).unwrap());
            continue;
        }
        if let Some(ready) = s.pending_ready {
            if Instant::now() < ready {
                let wait = ready
                    .saturating_duration_since(Instant::now())
                    .min(Duration::from_millis(250));
                drop(wake.wait_timeout(s, wait).unwrap());
                continue;
            }
        }
        let clipboard = s.clipboard.take();
        let action = s.pending.take().unwrap_or_else(|| "auto".into());
        let automatic = action == "auto";
        let previous = s.previous_dialogue.clone();
        let config = s.config.clone();
        let session = s.session.clone();
        drop(s);
        let settings = &config["settings"];
        let debug_logging = flag(settings, "advanced_debug_logging", false);
        let period = Duration::from_secs_f64(number(settings, "scanRate", 0.5).clamp(0.1, 60.));
        let start = Instant::now();
        let mut captured_at = milliseconds();
        let profile = Path::new(config["profile"].as_str().unwrap_or_default());
        if debug_logging {
            if debug_writer.as_ref().is_none_or(|w| w.session != session) {
                match DebugJsonlWriter::open(profile, &session) {
                    Ok(writer) => {
                        let path_display = writer.path.display().to_string();
                        debug_writer = Some(writer);
                        crate::ocr_coordinator::on_native_ocr_event(
                            &app,
                            &session,
                            "log",
                            json!({"message": format!("Advanced OCR debug log: {path_display}")}),
                        );
                    }
                    Err(err) => {
                        crate::ocr_coordinator::on_native_ocr_event(
                            &app,
                            &session,
                            "log",
                            json!({"message": err}),
                        );
                    }
                }
            }
        } else {
            debug_writer = None;
        }
        if engines.as_ref().is_some_and(|(p, _)| p != profile) {
            engines = None;
        }
        let mut trace = ScanTrace::new(start, &action);
        let mut activity = None;
        let result = (|| -> Result<Option<DeliveredScan>, String> {
            let capture_service = app.state::<crate::obs::Obs>();
            let scene = config["scene"].as_str().unwrap_or("");
            let kind = config["capture_kind"].as_str().unwrap_or("");
            let remote = if automatic { capture_service.remote_ocr_target(scene, kind) } else { None };
            if automatic && reader_owner != remote.as_ref().map(|(id, _)| *id) {
                reader_owner = remote.as_ref().map(|(id, _)| *id);
                settled_frame = None;
                settled_source = None;
                pending_frame = None;
                gate = Stability::default();
            }
            let two = automatic && flag(settings, "twoPassOCR", true);
            trace.two_pass = two;
            let first = settings["ocr1"].as_str().unwrap_or("screenai");
            let main = settings["ocr2"].as_str().unwrap_or("glens");
            let selected = if matches!(action.as_str(), "menu_ocr" | "area_select_ocr")
                && settings["menuAreaOcrEngine"].as_str().is_some_and(|engine|
                    crate::ocr_coordinator::NATIVE_ENGINES.contains(&engine)) {
                settings["menuAreaOcrEngine"].as_str().unwrap()
            } else {
                main
            };
            let scale = if two {
                number(settings, "base_scale", 0.75).clamp(0.25, 1.)
            } else {
                1.
            };
            let first_engine = if two { first } else { selected };
            trace.first_engine = Some(first_engine.to_owned());
            let preprocessing = ocr::PreprocessingPlan::new(settings, first_engine, selected);
            // The remote reader also displays the unmodified game frame.
            let transfer_gray = if remote.is_none() { preprocessing.shared.gray_mode() } else { None };
            let (image, coordinate_space) = if action == "clipboard_ocr" {
                let image = clipboard.ok_or("Clipboard image is no longer available")?;
                (Arc::new(DynamicImage::from(image)), None)
            } else if action == "area_select_ocr" {
                let Some(image) = crate::ocr_selector::select(&shared_cancel(&shared, generation))?
                else {
                    trace.outcome = telemetry::ScanOutcome::Cancelled;
                    return Ok(None);
                };
                let space = image.origin.map(|capture_origin| CoordinateSpace::AbsoluteScreen { capture_origin });
                (Arc::new(DynamicImage::from(image.image)), space)
            } else {
                if !capture_service.native_enabled() && config["target_id"].is_null() && config["capture_kind"] != "obs" {
                    return Err("Waiting for a game capture target".into());
                }
                let image = if capture_service.native_enabled() {
                    capture_service.native_scan_pixels(scene, remote.is_some(), transfer_gray, automatic, &mut capture)?
                } else if config["capture_kind"] == "obs" {
                    obs_capture.grab(
                        &config["obs"],
                        remote.as_ref().and_then(|(_, input)| input.as_deref())
                            .or_else(|| config["capture_source"].as_str().filter(|s| !s.is_empty()))
                            .unwrap_or(scene),
                    )?
                } else {
                    capture_frame(&config, &mut capture, transfer_gray)?
                };
                #[cfg(windows)]
                capture.set_interval(period.min(Duration::from_millis(100)));
                (image, Some(CoordinateSpace::SourceContent))
            };
            let mut dimensions = image.dimensions();
            let capture_ms = start.elapsed().as_secs_f64() * 1000.;
            trace.capture_ms = capture_ms;
            trace.frame_size = Some([dimensions.0, dimensions.1]);
            let is_whole = matches!(
                action.as_str(),
                "whole_window_ocr" | "area_select_ocr" | "clipboard_ocr"
            );
            // WGC can keep its cached pixels through both OCR passes.
            let Some(scan) =
                ocr::ScanFrame::new(&image, &config["areas"], action == "menu_ocr", is_whole)
            else {
                activity = Some(AutoActivity::NoCaptureArea);
                trace.outcome = telemetry::ScanOutcome::NoArea;
                return Ok(None);
            };
            let source_hash =
                automatic.then(|| last_source.get(generation, &image, || scan.source_hash()));
            if automatic && pending_frame.is_none() {
                if let (Some(sh), Some((settled_sh, settled_crop))) = (source_hash, settled_source) {
                    if sh == settled_sh {
                        trace.crop_size = Some(settled_crop);
                        trace.outcome = telemetry::ScanOutcome::Unchanged;
                        return Ok(None);
                    }
                }
            }
            let reuse_hash = scan.preserves_pixels(preprocessing.shared);
            let Some(mut prepared) = scan.prepare(settings, preprocessing.shared) else {
                activity = Some(AutoActivity::NoCaptureArea);
                trace.outcome = telemetry::ScanOutcome::NoArea;
                return Ok(None);
            };
            let crop_dims = [prepared.image.width(), prepared.image.height()];
            trace.crop_size = Some(crop_dims);
            let mut frame_hash = source_hash.map(|hash| {
                if reuse_hash {
                    hash
                } else {
                    ocr::fast_image_hash(prepared.image.dimensions(), prepared.image.as_bytes())
                }
            });
            if automatic && pending_frame.is_none() && settled_frame == frame_hash {
                if let Some(sh) = source_hash {
                    settled_source = Some((sh, crop_dims));
                }
                trace.outcome = telemetry::ScanOutcome::Unchanged;
                return Ok(None);
            }
            let language = settings["language"].as_str().unwrap_or("ja");
            let mut reader_image = remote.map(|(owner, _)| ReaderImage {
                owner,
                pixels: Arc::unwrap_or_clone(image).into_rgba8(),
                captured_at,
            });
            // A temporary menu/clipboard action must not evict the configured
            // automatic passes and force a reload on the next frame.
            let configured_first = if config["mode"] == "auto" && flag(settings, "twoPassOCR", true) {
                first
            } else {
                main
            };
            // Static frames can stay settled past the model idle timeout.
            // Recreate engines only when a frame actually needs inference.
            let engine = engines.get_or_insert_with(|| {
                let policy = applied_policy
                    .clone()
                    .unwrap_or_else(|| ThreadPolicy::from_ocr_settings(settings));
                (
                    profile.to_path_buf(),
                    Engines::with_thread_policy(profile, policy),
                )
            });
            engine.1.retain_for(&[configured_first, main, selected]);
            let ocr_start = Instant::now();
            let first_image =
                gsm_capture::scale_ocr_input(preprocessing.first.apply(&prepared.image), scale);
            trace.ran_inference = true;
            trace.inference_passes += 1;
            let mut recognized = engine
                .1
                .recognize_frame(first_image.as_ref(), first_engine, language)
                .map_err(|e| e.to_string())?;
            if scale < 1. {
                let (sx, sy) = (
                    prepared.image.width() as f64 / first_image.width() as f64,
                    prepared.image.height() as f64 / first_image.height() as f64,
                );
                recognized.remap((0., 0.), (sx, sy));
            }
            drop(first_image);
            let first_ms = ocr_start.elapsed().as_secs_f64() * 1000.;
            trace.first_pass_ms = Some(first_ms);
            trace.ocr_ms = Some(first_ms);
            trace.first_pass_boxes = recognized.lines.len().max(recognized.detections.len());
            trace.first_pass_text = recognized.text.clone();
            if !current(&shared, generation) {
                trace.outcome = telemetry::ScanOutcome::Cancelled;
                return Ok(None);
            }
            if two {
                // A detector's boxes can stay identical while dialogue changes.
                // Its stability identity must include pixels, not just geometry.
                let detector = matches!(
                    first,
                    "vocr_detector" | "meiki_text_detector" | "mida_detector"
                ) && !recognized.detections.is_empty();
                let fingerprint = detector.then(|| {
                    ocr::fast_fingerprint(&prepared.image, &recognized.detections).to_string()
                });
                let empty = recognized.text.trim().is_empty() && recognized.detections.is_empty();
                let ready = gate.observe_with_text(
                    &recognized,
                    fingerprint.as_deref().unwrap_or(&recognized.text),
                    start,
                    captured_at,
                    settings,
                );
                // Keep the candidate's onset even when a later image supplies the OCR text.
                captured_at = gate.first_seen_at().unwrap_or(captured_at);
                if empty && pending_frame.is_some() {
                    // Retain only one candidate frame so a fast-disappearing
                    // subtitle can still finish its second pass.
                    let old = pending_frame.take().unwrap();
                    prepared = old.prepared;
                    frame_hash = Some(old.frame_hash);
                    reader_image = old.reader_image;
                    recognized = old.recognized;
                    captured_at = old.captured_at;
                    dimensions = old.dimensions;
                } else if !ready {
                    if empty {
                        activity = Some(AutoActivity::NoText);
                        settled_frame = frame_hash;
                        settled_source = source_hash.map(|sh| (sh, crop_dims));
                        if let Some(frame) = reader_image.take() { frame.publish(&app, &[], language); }
                        trace.outcome = telemetry::ScanOutcome::NoText;
                    }
                    pending_frame = if gate.pending() {
                        activity = Some(AutoActivity::Stabilizing);
                        trace.outcome = telemetry::ScanOutcome::Stabilizing;
                        Some(PendingFrame {
                            prepared,
                            frame_hash: frame_hash.expect("automatic scan"),
                            recognized,
                            captured_at,
                            dimensions,
                            reader_image,
                        })
                    } else {
                        if !empty {
                            trace.outcome = telemetry::ScanOutcome::Settled;
                        }
                        None
                    };
                    return Ok(None);
                } else {
                    pending_frame = None;
                }
            }
            if two && (first != selected || scale < 1.) {
                let second_start = Instant::now();
                trace.second_engine = Some(selected.to_owned());
                let crop = if flag(settings, "optimize_second_scan", true) {
                    ocr::second_pass_bounds(prepared.image.dimensions(), &recognized)
                        .filter(|&[_, _, w, h]| (w, h) != prepared.image.dimensions())
                        .map(|[x, y, w, h]| (prepared.image.crop_imm(x, y, w, h), x, y))
                } else {
                    None
                };
                let source = crop.as_ref().map(|c| &c.0).unwrap_or(&prepared.image);
                let second_input = preprocessing.second.apply(source);
                trace.inference_passes += 1;
                recognized = engine
                    .1
                    .recognize_frame(&second_input, selected, language)
                    .map_err(|e| {
                        gate.retry();
                        e.to_string()
                    })?;
                if let Some((_, x, y)) = crop {
                    recognized.remap((x as f64, y as f64), (1., 1.));
                }
                trace.second_pass_ms = Some(second_start.elapsed().as_secs_f64() * 1000.);
            }
            trace.ocr_ms = Some(ocr_start.elapsed().as_secs_f64() * 1000.);
            let finish_outcome = ocr::finish_with_outcome(
                &mut recognized,
                &prepared,
                settings,
                &config["replacements"],
            )?;
            let empty = finish_outcome != FinishOutcome::Accepted;
            // finish() has mapped both lines and words back into source pixels.
            // Publish before dialogue deduplication, which is for mining only.
            if let Some(frame) = reader_image.filter(|_| current(&shared, generation)) {
                frame.publish(&app, &recognized.lines, language);
            }
            if automatic {
                settled_frame = frame_hash;
                settled_source = source_hash.map(|sh| (sh, [prepared.image.width(), prepared.image.height()]));
                activity = Some(if empty {
                    AutoActivity::NoText
                } else {
                    AutoActivity::Watching
                });
            }
            if finish_outcome == FinishOutcome::BlackHoleSkipped {
                trace.outcome = telemetry::ScanOutcome::BlackHole;
                return Ok(None);
            }
            if empty {
                trace.outcome = telemetry::ScanOutcome::NoText;
                return Ok(None);
            }
            let Some(dialogue_start) =
                dialogue_start(&action, &previous, &recognized.text, settings)
            else {
                trace.outcome = telemetry::ScanOutcome::Duplicate;
                trace.final_text = recognized.text;
                return Ok(None);
            };
            trace.repeated_prefix_chars = recognized.text[..dialogue_start].chars().count();
            trace.outcome = telemetry::ScanOutcome::Delivered;
            trace.final_boxes = recognized.lines.len();
            trace.final_text = recognized.text[dialogue_start..].to_owned();
            let ocr_ms = trace.ocr_ms.unwrap_or(first_ms);
            let total_ms = start.elapsed().as_secs_f64() * 1000.;
            let geometry = coordinate_space.map(|space| ocr_coordinates(&recognized.lines, dimensions, space));
            Ok(Some(DeliveredScan {
                recognition: recognized,
                dialogue_start,
                geometry: geometry.unwrap_or(Value::Null),
                metrics: json!({
                    "engine": selected,
                    "first_engine": first_engine,
                    "size": dimensions,
                    "crop_size": trace.crop_size,
                    "capturedAt": captured_at,
                    "capture_ms": capture_ms,
                    "first_pass_ms": first_ms,
                    "second_pass_ms": trace.second_pass_ms,
                    "ocr_ms": ocr_ms,
                    "total_ms": total_ms,
                }),
            }))
        })();
        let finished = Instant::now();
        let total_ms = finished.duration_since(start).as_secs_f64() * 1000.;
        if let Err(ref error) = result {
            trace.outcome = telemetry::ScanOutcome::Error;
            trace.error = Some(error.clone());
        }
        if trace.ran_inference {
            last_inference = finished;
        } else if engines.is_some() && last_inference.elapsed() >= Duration::from_secs(180) {
            engines = None;
            gsm_capture::release_ocr_resize_buffers();
        }
        if let Some(writer) = debug_writer.as_mut() {
            writer.write(&trace, total_ms);
        }
        // No catch-up bursts when inference takes longer than the scan interval.
        deadline = Instant::now() + period;
        let mut s = lock.lock().unwrap();
        if s.generation != generation || !s.running || s.closed || !s.has_current_context() {
            continue;
        }
        if let Some(activity) = activity.filter(|_| automatic) {
            s.auto_activity = activity;
        }
        s.telemetry.record_scan(telemetry::ScanRecord {
            started: trace.started,
            finished,
            outcome: trace.outcome,
            capture_ms: trace.capture_ms,
            first_pass_ms: trace.first_pass_ms,
            second_pass_ms: trace.second_pass_ms,
            ocr_ms: trace.ocr_ms,
            total_ms,
            first_engine: trace.first_engine.clone(),
            second_engine: trace.second_engine.clone(),
            frame_size: trace.frame_size,
            crop_size: trace.crop_size,
            ran_inference: trace.ran_inference,
            inference_passes: trace.inference_passes,
        });
        let scan_logs = build_scan_logs(&trace, total_ms, &mut log_state, debug_logging);
        match result {
            Ok(Some(DeliveredScan {
                recognition: result,
                dialogue_start,
                geometry,
                metrics,
            })) => {
                last_error.clear();
                s.metrics = metrics.clone();
                let size = &metrics["size"];
                let (w, h) = (
                    size[0].as_f64().unwrap_or(1.),
                    size[1].as_f64().unwrap_or(1.),
                );
                if !matches!(action.as_str(), "area_select_ocr" | "clipboard_ocr") {
                    s.preview = json!({"sceneName":config["scene"],"sourceName":config["source_name"],"sourceWidth":w,"sourceHeight":h,
                        "boxes":result.lines.iter().take(200).map(|l|{let [x,y,r,b]=l.bounds;json!({"text":l.text,"points":[[x/w,y/h],[r/w,y/h],[r/w,b/h],[x/w,b/h]]})}).collect::<Vec<_>>()});
                }
                let category = match action.as_str() {
                    "menu_ocr" => "menu",
                    "area_select_ocr" => "area_select",
                    _ => "auto",
                };
                let copy = flag(
                    settings,
                    &format!("send_to_clipboard_{category}"),
                    flag(settings, "sendToClipboard", false),
                );
                let text = format_dialogue(&result.text[dialogue_start..], category, settings);
                // Cancelled scans must never advance the dialogue history.
                s.remember_dialogue(&action, result.text);
                let source = match action.as_str() {
                    "auto" => "ocr",
                    "menu_ocr" => "secondary",
                    "whole_window_ocr" => "manual",
                    "area_select_ocr" => "screen_cropper",
                    _ => "ocr_manual",
                };
                emit(
                    &app,
                    &s,
                    "ocr_result",
                    json!({"text":text,"sentence":text,"source":source,"sourceInstance":"gsm-native-ocr","sourceDisplayName":"GSM OCR",
                    "observationId":uuid::Uuid::new_v4().to_string(),"capturedAt":metrics["capturedAt"],"emittedAt":milliseconds(),
                    "ocr_engine":metrics["engine"],"ocr_scene":config["scene"],"exclusion_game":config["scene"],"process_path":config["process_path"],
                    "copyToClipboard":copy,"ocr_model":result.model,"dict_from_ocr":geometry,"metrics":metrics}),
                );
            }
            Ok(None) => {}
            Err(error) => {
                if error != last_error {
                    emit(&app, &s, "error", json!({"error":error}));
                    last_error = error;
                }
                deadline = Instant::now() + period.max(Duration::from_secs(1));
            }
        }
        s.metrics["captured_frames"] = json!(s.telemetry.captured_frames);
        s.metrics["inference_calls"] = json!(s.telemetry.inference_calls);
        s.metrics["unchanged_frames"] = json!(s.telemetry.unchanged_frames);
        let force_stable_cleared = if flag(&s.config["settings"], "force_stable", false) {
            Arc::make_mut(&mut s.config)["settings"]["force_stable"] = json!(false);
            true
        } else {
            false
        };
        drop(s);
        for line in scan_logs {
            crate::ocr_coordinator::on_native_ocr_event(
                &app,
                &session,
                "log",
                json!({ "message": line }),
            );
        }
        if force_stable_cleared {
            crate::ocr_coordinator::on_native_ocr_event(
                &app,
                &session,
                "force_stable_changed",
                json!({"force_stable":false}),
            );
        }
    }
}
fn current(shared: &Shared, generation: u64) -> bool {
    let s = shared.0.lock().unwrap();
    s.generation == generation && s.running && !s.closed && s.has_current_context()
}
fn shared_cancel(shared: &Shared, generation: u64) -> impl Fn() -> bool + use<> {
    let shared = shared.clone();
    move || !current(&shared, generation)
}
fn capture_frame(
    config: &Value,
    capture: &mut Capture,
    _gray: Option<ocr::GrayMode>,
) -> Result<Arc<DynamicImage>, String> {
    #[cfg(windows)]
    {
        let id = config["target_id"].as_u64().filter(|id| *id != 0).ok_or("No game capture target")?;
        match _gray {
            Some(mode) => capture.window_gray_shared(id, mode),
            None => capture.window(id),
        }
        .map(|(image, _)| image)
    }
    #[cfg(not(windows))]
    gsm_capture::capture_window(config, capture).map(|image| Arc::new(image.into()))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cached_source_hash_is_scoped_to_frame_and_configuration_without_pinning_pixels() {
        let mut cache = AutoSourceHash::default();
        let image = Arc::new(DynamicImage::new_luma8(32, 16));
        assert_eq!(cache.get(1, &image, || 17), 17);
        let cached = image.clone();
        assert_eq!(cache.get(1, &cached, || panic!("redundant hash")), 17);
        assert_eq!(cache.get(2, &cached, || 23), 23);
        drop(cached);
        let recycled = Arc::into_inner(image).expect("weak cache must allow buffer reuse");
        assert!(cache.pixels.upgrade().is_none());
        let next = Arc::new(recycled);
        assert_eq!(cache.get(2, &next, || 29), 29);
    }

    fn config() -> Value {
        json!({"profile":"test","mode":"auto","settings":{"ocr1":"screenai","ocr2":"screenai"}})
    }
    fn test_ocr() -> Ocr {
        Ocr(
            Arc::new((Mutex::new(Inner::default()), Condvar::new())),
            Arc::new(telemetry::ResourceSampler::default()),
        )
    }
    #[test]
    fn growing_dialogue_reaches_history_once_with_every_line_formatting_combination() {
        use gsm_intake::{Clock, Policy, Stream};

        let a = "美也「ん？これは『にいにへ』って宛名で、";
        let b = "玄関に\n置いてあったの」";
        let c = "橘「え、玄関に？」";
        let ab = format!("{a}\n{b}");
        let abc = format!("{ab}\n{c}");
        for flags in 0..8 {
            let keep = flags & 1 != 0;
            let remove_newlines = flags & 2 != 0;
            let settings = json!({"keep_newline_auto":keep});
            let policy = Policy {
                language: "ja".into(),
                processing: json!({
                    "processor_order":["remove_repeated_lines","remove_newlines"],
                    "remove_repeated_lines_v2": flags & 4 != 0,
                    "remove_repeated_lines_config":{"repeat_count":1},
                    "remove_newlines":remove_newlines,
                })
                .into(),
                ..Default::default()
            };
            let mut stream = Stream::default();
            let mut previous = "";
            for (i, page) in [a, &ab, &abc, &abc].into_iter().enumerate() {
                if let Some(start) = dialogue_start("auto", previous, page, &settings) {
                    let text = format_dialogue(&page[start..], "auto", &settings);
                    let receipt = stream.ingest(
                        &json!({"source":"ocr","text":text,"observationId":i.to_string()}),
                        &policy,
                        Clock::at(i as i64 * 500_000_000),
                        &mut Vec::new(),
                    );
                    assert_eq!(receipt["status"], "accepted", "{receipt}");
                    previous = page;
                }
            }
            let rows: Vec<&str> = stream.records().map(|row| row.text.as_ref()).collect();
            let middle = if keep && !remove_newlines {
                b
            } else {
                "玄関に置いてあったの」"
            };
            assert_eq!(rows, [a, middle, c], "formatting combination {flags}");
        }
    }

    #[test]
    fn manual_selections_bypass_and_do_not_replace_the_automatic_screen() {
        let ocr = test_ocr();
        let cfg = config();
        let settings = &cfg["settings"];
        ocr.command(json!({"action":"start","session":"one","config":cfg}))
            .unwrap();
        let page = "美也「多分お隣さんからのお見舞いじゃないかな？」";
        ocr.0
             .0
            .lock()
            .unwrap()
            .remember_dialogue("auto", page.into());
        for action in [
            "menu_ocr",
            "area_select_ocr",
            "whole_window_ocr",
            "clipboard_ocr",
        ] {
            ocr.command(json!({"action":action,"session":"one"}))
                .unwrap();
            let mut state = ocr.0 .0.lock().unwrap();
            assert_eq!(
                dialogue_start(action, &state.previous_dialogue, page, settings),
                Some(0)
            );
            state.remember_dialogue(action, "別画面の選択範囲".into());
            let next = format!("{page}\n「え？」");
            let offset = dialogue_start("auto", &state.previous_dialogue, &next, settings).unwrap();
            assert_eq!(&next[offset..], "「え？」");
        }
        assert_eq!(dialogue_start("manual_ocr", page, page, settings), Some(0));
        assert_eq!(dialogue_start("auto", page, page, settings), None);
        for action in ["pause", "unpause"] {
            ocr.command(json!({"action":action,"session":"one"}))
                .unwrap();
        }
        assert_eq!(ocr.0 .0.lock().unwrap().previous_dialogue.as_ref(), page);
        let mut other = cfg;
        other["scene"] = json!("other game");
        ocr.command(json!({"action":"configure","session":"one","config":other}))
            .unwrap();
        assert!(ocr.0 .0.lock().unwrap().previous_dialogue.is_empty());
    }
    #[test]
    fn renewed_capture_context_invalidates_work_from_an_expired_lease() {
        let ocr = test_ocr();
        let mut config = config();
        let start = ocr
            .command(json!({"action":"start","session":"one","config":config}))
            .unwrap();
        assert_eq!(start["auto_activity"], "waiting_for_target");

        config["available"] = json!(true);
        let refresh = json!({"action":"configure","session":"one","config":config});
        ocr.command(refresh.clone()).unwrap();
        let before = {
            let mut state = ocr.0 .0.lock().unwrap();
            state.lease = Some(Instant::now() - CONTEXT_LEASE);
            state.generation
        };
        let waiting = ocr.command(json!({"action":"status"})).unwrap();
        assert_eq!(waiting["auto_activity"], "waiting_for_context");
        let resumed = ocr.command(refresh).unwrap();
        assert_eq!(resumed["auto_activity"], "scanning");
        assert!(!current(&ocr.0, before));
    }
    #[test]
    fn mailbox_is_bounded_and_obsolete_sessions_cannot_control_new_runs() {
        let ocr = test_ocr();
        ocr.command(json!({"action":"start","session":"one","config":config()}))
            .unwrap();
        let before = ocr.0 .0.lock().unwrap().generation;
        for _ in 0..100 {
            ocr.command(json!({"action":"manual_ocr","session":"one"}))
                .unwrap();
        }
        assert_eq!(
            ocr.0 .0.lock().unwrap().pending.as_deref(),
            Some("manual_ocr")
        );
        assert!(!current(&ocr.0, before));
        ocr.command(json!({"action":"start","session":"two","config":config()}))
            .unwrap();
        assert!(ocr
            .command(json!({"action":"stop","session":"one"}))
            .is_err());
        assert!(ocr.0 .0.lock().unwrap().running);
        let before = ocr.0 .0.lock().unwrap().generation;
        ocr.command(json!({"action":"configure","session":"two","config":config()}))
            .unwrap();
        assert_eq!(
            before,
            ocr.0 .0.lock().unwrap().generation,
            "lease heartbeats must not cancel scans"
        );
        assert!(current(&ocr.0, before));
        ocr.0 .0.lock().unwrap().lease = Some(Instant::now() - Duration::from_secs(5));
        assert!(
            !current(&ocr.0, before),
            "lost service cancels in-flight OCR and the picker"
        );
    }

    #[test]
    fn build_scan_logs_emits_timings_and_suppresses_idle_spam() {
        let mut log_state = LogState::default();
        let mut trace = ScanTrace::new(Instant::now(), "auto");
        trace.two_pass = true;
        trace.first_engine = Some("screenai".into());
        trace.capture_ms = 2.4;
        trace.first_pass_ms = Some(35.0);
        trace.ocr_ms = Some(35.0);
        trace.outcome = telemetry::ScanOutcome::NoText;

        let first_empty = build_scan_logs(&trace, 37.4, &mut log_state, false);
        assert_eq!(first_empty.len(), 1);
        assert!(first_empty[0].contains("No text detected in 0.035s using ScreenAI OCR"));

        let second_empty = build_scan_logs(&trace, 37.4, &mut log_state, false);
        assert!(second_empty.is_empty(), "consecutive empty scans must not spam");

        let debug_empty = build_scan_logs(&trace, 37.4, &mut log_state, true);
        assert_eq!(debug_empty.len(), 1);

        trace.outcome = telemetry::ScanOutcome::Stabilizing;
        trace.first_pass_text = "こんにちは".into();
        let run1 = build_scan_logs(&trace, 38.0, &mut log_state, false);
        assert_eq!(run1.len(), 1);
        assert!(run1[0].starts_with("OCR Run 1: Text recognized in 0.035s using ScreenAI OCR"));
        assert!(run1[0].contains("こんにちは"));

        trace.outcome = telemetry::ScanOutcome::Delivered;
        trace.second_engine = Some("glens".into());
        trace.second_pass_ms = Some(140.0);
        trace.ocr_ms = Some(175.0);
        trace.final_text = "こんにちは世界".into();
        let run2 = build_scan_logs(&trace, 180.0, &mut log_state, false);
        assert_eq!(run2.len(), 1);
        assert!(run2[0].starts_with("OCR Run 2: Text recognized in 0.140s using Google Lens"));
        assert!(run2[0].contains("total 180ms"));
        assert!(run2[0].contains("pass1 35ms"));
        assert!(run2[0].contains("こんにちは世界"));

        trace.outcome = telemetry::ScanOutcome::Duplicate;
        let dup = build_scan_logs(&trace, 42.0, &mut log_state, false);
        assert_eq!(dup.len(), 1);
        assert!(dup[0].starts_with("Skipped duplicate OCR result"));

        trace.outcome = telemetry::ScanOutcome::BlackHole;
        let bh = build_scan_logs(&trace, 42.0, &mut log_state, false);
        assert_eq!(
            bh,
            vec!["Text is inside a black hole OCR box, skipping further processing."]
        );
    }

    #[test]
    fn telemetry_snapshot_resets_counters_between_sessions() {
        let ocr = test_ocr();
        ocr.command(json!({"action":"start","session":"one","config":config()}))
            .unwrap();
        {
            let mut s = ocr.0 .0.lock().unwrap();
            let now = Instant::now();
            s.telemetry.record_scan(telemetry::ScanRecord {
                started: now,
                finished: now + Duration::from_millis(45),
                outcome: telemetry::ScanOutcome::Delivered,
                capture_ms: 3.0,
                first_pass_ms: Some(42.0),
                second_pass_ms: None,
                ocr_ms: Some(42.0),
                total_ms: 45.0,
                first_engine: Some("screenai".into()),
                second_engine: None,
                frame_size: Some([1280, 720]),
                crop_size: Some([800, 180]),
                ran_inference: true,
                inference_passes: 1,
            });
        }
        let snap1 = ocr.telemetry();
        assert_eq!(snap1["running"], true);
        assert_eq!(snap1["timings"]["avgScanMs"], 45.0);
        assert_eq!(snap1["activity"]["capturedFrames"], 1);
        assert_eq!(snap1["activity"]["deliveredResults"], 1);

        ocr.command(json!({"action":"start","session":"two","config":config()}))
            .unwrap();
        let snap2 = ocr.telemetry();
        assert_eq!(snap2["activity"]["capturedFrames"], 0);
        assert_eq!(snap2["timings"]["avgScanMs"], Value::Null);
    }
}
