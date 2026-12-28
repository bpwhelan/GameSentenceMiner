//! Native OCR coordinator owning OCR config/backups, replacements, model status,
//! preview captures/areas, and OCR runtime sessions.

pub(crate) mod meiki;
pub(crate) mod area_selector;
mod capture_preview;
mod quick_capture;
pub(crate) mod desktop_selector;
pub(crate) mod vocr;
use crate::desktop_services::paths_for;
use crate::desktop_state::emit_to_desktop_windows;
use crate::native::shell_open_path;
use crate::obs::Obs;
use crate::ocr::Ocr;
use gsm_settings::paths::owocr_config_path;
use serde_json::{json, Map, Value};
use std::collections::VecDeque;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::Manager;


pub(crate) const NATIVE_ENGINES: &[&str] = &[
    "oneocr",
    "screenai",
    "lens",
    "glens",
    "meikiocr",
    "meiki_text_detector",
    "vitaocr",
    "vocr_detector",
    "mida_detector",
    "mida_vocr",
    "vocr_lens",
    "alivetext",
    "bing",
    "gvision",
];

const MAX_AREA_BACKUPS: usize = 10;
const CONTEXT_HEARTBEAT_INTERVAL: Duration = Duration::from_millis(1500);
const MAX_DELIVERY_QUEUE: usize = 16;
const MAX_RECENT_OCR_LOGS: usize = 60;

static OCR_FILE_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum OcrRunMode {
    Auto,
    Manual,
    SsOnly,
}

impl OcrRunMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Manual => "manual",
            Self::SsOnly => "ss-only",
        }
    }

    fn runtime_mode(&self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Manual | Self::SsOnly => "manual",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum OcrStartSource {
    User,
    Auto,
    #[allow(dead_code)]
    System,
}

impl OcrStartSource {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Auto => "auto",
            Self::System => "system",
        }
    }
}

#[derive(Clone, Debug)]
struct ActiveSession {
    id: String,
    generation: u64,
    source: OcrStartSource,
    mode: OcrRunMode,
    paused: bool,
    force_stable: bool,
    last_activity: Option<Value>,
    config: Value,
    stop_flag: Arc<AtomicBool>,
}

#[derive(Default)]
struct OcrState {
    generation: u64,
    active: Option<ActiveSession>,
    delivery_queue: VecDeque<(String, String, Value)>,
    delivery_worker_active: bool,
    recent_logs: VecDeque<String>,
}

#[derive(Default)]
pub struct OcrCoordinator(Arc<Mutex<OcrState>>);

impl OcrCoordinator {
    pub fn recent_logs(&self) -> Vec<String> {
        self.0.lock().unwrap().recent_logs.iter().cloned().collect()
    }

    fn record_log(&self, line: String) {
        let mut state = self.0.lock().unwrap();
        if state.recent_logs.len() >= MAX_RECENT_OCR_LOGS {
            state.recent_logs.pop_front();
        }
        state.recent_logs.push_back(line);
    }

    fn clear_logs(&self) {
        self.0.lock().unwrap().recent_logs.clear();
    }
    pub fn is_running(&self) -> bool {
        let state = self.0.lock().unwrap();
        state.active.is_some()
    }

    pub fn active_source(&self) -> Option<OcrStartSource> {
        self.0
            .lock()
            .unwrap()
            .active
            .as_ref()
            .map(|s| s.source.clone())
    }

    pub fn running_snapshot(&self) -> Value {
        let state = self.0.lock().unwrap();
        let active = state.active.as_ref();
        json!({
            "isRunning": active.is_some(),
            "source": active.map(|s| s.source.as_str()),
            "mode": active.map(|s| s.mode.as_str()),
        })
    }

    pub fn shutdown(&self, app: &tauri::AppHandle) {
        stop_ocr_sync(app, "app-shutdown", None);
    }
}

/// Sanitize a scene name identically to Python's `sanitize_filename` / Electron `ocr.ts`.
pub fn sanitize_ocr_filename(filename: &str) -> String {
    let cleaned: String = filename
        .chars()
        .filter(|&c| {
            !matches!(
                c,
                ' ' | '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' | '\x00'..='\x1F'
            )
        })
        .collect();
    if cleaned.trim().is_empty() {
        "Default".to_owned()
    } else {
        cleaned
    }
}

/// Compute the deterministic area-config revision matching `electron-src/shared/ocr_areas.ts`.
pub fn get_ocr_area_revision(config: &Value) -> String {
    let coord = config
        .get("coordinate_system")
        .and_then(Value::as_str)
        .unwrap_or("");
    let rects = config
        .get("rectangles")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    serde_json::to_string(&(coord, rects)).unwrap_or_else(|_| "[\"\",[]]".to_owned())
}

pub fn is_native_ocr_supported(ocr_config: &Value, manual: bool) -> bool {
    let settings = runtime_ocr_settings(ocr_config.clone());
    let is_engine_supported = |name: &str| NATIVE_ENGINES.contains(&name);
    let ocr1 = settings["ocr1"].as_str().unwrap_or("");
    let ocr2 = settings["ocr2"].as_str().filter(|s| !s.is_empty()).unwrap_or(ocr1);
    if (!manual && !is_engine_supported(ocr1)) || !is_engine_supported(ocr2) {
        return false;
    }
    let menu_engine = ocr_config
        .get("menuAreaOcrEngine")
        .and_then(Value::as_str)
        .unwrap_or("main");
    matches!(menu_engine, "" | "main" | "glens" | "bing") || is_engine_supported(menu_engine)
}

fn default_ocr_config() -> Value {
    let mut config = json!({
        "twoPassOCR": true,
        "optimize_second_scan": true,
        "text_appears_instantly": false,
        "advanced_debug_logging": false,
        "useOnlineOcr": false,
        "ocr1": "screenai",
        "ocr2": "glens",
        "menuAreaOcrEngine": "main",
        "scanRate": 0.5,
        "language": "ja",
        "ocr_screenshots": false,
        "gamepadHotkeysEnabled": true,
        "manualOcrHotkey": "Ctrl+Shift+G",
        "manualOcrGamepad": "",
        "manualOcrDelayMs": 0,
        "manualOcrDelayGamepadOnly": true,
        "menuOcrHotkey": "",
        "menuOcrGamepad": "",
        "areaSelectOcrHotkey": "Ctrl+Shift+O",
        "areaSelectOcrGamepad": "",
        "addAreaOcrHotkey": "Alt+Shift+N",
        "addAreaOcrGamepad": "",
        "wholeWindowOcrHotkey": "Ctrl+Shift+W",
        "wholeWindowOcrGamepad": "",
        "globalPauseHotkey": "Ctrl+Shift+P",
        "globalPauseGamepad": "",
        "sendToClipboard": false,
        "send_to_clipboard_auto": null,
        "send_to_clipboard_menu": null,
        "send_to_clipboard_area_select": null,
        "advancedMode": false,
        "base_scale": 1.0,
        "duplicate_similarity_threshold": 80,
        "change_detection_threshold": 5,
        "pile_up_prevention_wait_time": 0,
        "keep_newline": false,
        "preprocessImages": true,
    });
    if let Some(obj) = config.as_object_mut() {
        obj.insert("processPriority".into(), json!("normal"));
        obj.insert("cpuParkingMode".into(), json!("auto"));
        obj.insert("cpuParkingCores".into(), json!(""));
        obj.insert("onnxMaxThreads".into(), json!(0));
    }
    config
}

fn read_json_object(path: &Path) -> Map<String, Value> {
    fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default()
}

fn write_json_atomic(path: &Path, value: &Value) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed creating {}: {e}", parent.display()))?;
    }
    let body = serde_json::to_string_pretty(value)
        .map_err(|e| format!("Failed serializing {}: {e}", path.display()))?;
    let tmp = path.with_extension(format!("tmp.{}", std::process::id()));
    fs::write(&tmp, body).map_err(|e| format!("Failed writing {}: {e}", tmp.display()))?;
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("Failed renaming {}: {e}", path.display())
    })
}

fn normalize_ocr_config(config: &mut Value) {
    // The old dropdown was written as "none" even for untouched profiles.
    // Only the new checkbox can explicitly opt out of engine defaults.
    let enabled = gsm_overlay::ocr::preprocess_images(config);
    if let Some(obj) = config.as_object_mut() {
        obj.remove("obs_capture_preprocess");
        obj.insert("preprocessImages".into(), json!(enabled));
    }
    if config["basicOcrEngine"]
        .as_str()
        .is_some_and(|engine| engine.trim().eq_ignore_ascii_case("vitaocr"))
    {
        config["basicOcrEngine"] = json!("mida_vocr");
    }
    for (key, fallback, vocr_detector_replacement) in [
        ("ocr1", "screenai", "mida_detector"),
        ("ocr2", "screenai", "mida_vocr"),
        ("ocr1_advanced", "screenai", "mida_detector"),
        ("ocr2_advanced", "screenai", "mida_vocr"),
        ("menuAreaOcrEngine", "main", "main"),
    ] {
        if let Some(engine) = config[key].as_str() {
            let normalized = engine.trim().to_ascii_lowercase();
            let replacement = match normalized.as_str() {
                "vitaocr" => Some(if key == "menuAreaOcrEngine" { "main" } else { "mida_vocr" }),
                "vocr_detector" => Some(vocr_detector_replacement),
                "mlkitocr"
                | "local_llm_ocr"
                | "gemini"
                | "ocrspace"
                | "azure"
                | "easyocr"
                | "rapidocr"
                | "groq"
                | "paddleocr"
                | "paddle_text_detector"
                | "opencv_east_text_detector"
                | "mangaocr"
                | "mangaocrs"
                | "vocr_lens" => Some(fallback),
                _ => None,
            };
            if let Some(next) = replacement {
                config[key] = json!(next);
            }
        }
    }
}

pub fn read_ocr_config(app: &tauri::AppHandle) -> Value {
    let paths = paths_for(app);
    let _lock = OCR_FILE_LOCK.lock().unwrap();
    let store = read_json_object(&paths.active.join("electron/config.json"));
    let mut merged = default_ocr_config();
    if let (Some(base), Some(stored)) = (
        merged.as_object_mut(),
        store.get("OCR").and_then(Value::as_object),
    ) {
        for (k, v) in stored {
            base.insert(k.clone(), v.clone());
        }
        // Apply hotkeys defaults when key missing or null
        if base.get("addAreaOcrHotkey").is_none_or(Value::is_null) {
            base.insert("addAreaOcrHotkey".into(), json!("Alt+Shift+N"));
        }
    }
    normalize_ocr_config(&mut merged);
    merged
}

/// The overlay is constructed before the desktop profile may be available.
pub fn ocr_worker_settings(app: &tauri::AppHandle) -> (gsm_overlay::scheduling::ThreadPolicy, bool) {
    if app.try_state::<crate::desktop_state::DesktopState>().is_none() {
        return (gsm_overlay::scheduling::ThreadPolicy::default(), true);
    }
    let config = read_ocr_config(app);
    (
        gsm_overlay::scheduling::ThreadPolicy::from_ocr_settings(&config),
        gsm_overlay::ocr::preprocess_images(&config),
    )
}

pub fn sync_overlay_ocr_settings(app: &tauri::AppHandle, config: &Value) {
    if let Some(overlay) = app.try_state::<crate::overlay::Overlay>() {
        overlay.set_ocr_settings(
            gsm_overlay::scheduling::ThreadPolicy::from_ocr_settings(config),
            gsm_overlay::ocr::preprocess_images(config),
        );
    }
}

pub fn save_ocr_config(app: &tauri::AppHandle, next: &Value) -> Result<Value, String> {
    let paths = paths_for(app);
    let config_path = paths.active.join("electron/config.json");
    let _lock = OCR_FILE_LOCK.lock().unwrap();
    let mut store = read_json_object(&config_path);
    let mut merged = default_ocr_config();
    if let Some(base) = merged.as_object_mut() {
        if let Some(existing) = store.get("OCR").and_then(Value::as_object) {
            for (k, v) in existing {
                base.insert(k.clone(), v.clone());
            }
        }
        if let Some(incoming) = next.as_object() {
            for (k, v) in incoming {
                base.insert(k.clone(), v.clone());
            }
        }
    }
    normalize_ocr_config(&mut merged);
    store.insert("OCR".into(), merged.clone());
    write_json_atomic(&config_path, &Value::Object(store))?;
    drop(_lock);
    quick_capture::notify(app);
    Ok(merged)
}

pub fn ocr_config_paths(base_dir: &Path, scene_name: &str) -> (PathBuf, PathBuf) {
    let sanitized = sanitize_ocr_filename(scene_name);
    let dir = base_dir.join("ocr_config");
    (
        dir.join(format!("{sanitized}.json")),
        dir.join(format!("{sanitized}_config.json")),
    )
}

pub fn read_scene_areas(base_dir: &Path, scene_name: &str) -> Value {
    let (area_path, _) = ocr_config_paths(base_dir, scene_name);
    let _lock = OCR_FILE_LOCK.lock().unwrap();
    if let Ok(raw) = fs::read_to_string(&area_path) {
        if let Ok(val) = serde_json::from_str::<Value>(&raw) {
            if val.is_object() {
                return val;
            }
        }
    }
    json!({
        "scene": scene_name,
        "coordinate_system": "",
        "window_geometry": { "left": 0, "top": 0, "width": 0, "height": 0 },
        "rectangles": [],
    })
}

pub fn backup_ocr_config(area_path: &Path) -> Result<Option<PathBuf>, String> {
    if !area_path.is_file() {
        return Ok(None);
    }
    let scene_name = area_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Default");
    let backup_dir = area_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join("backup")
        .join(scene_name);
    fs::create_dir_all(&backup_dir)
        .map_err(|e| format!("Failed creating backup dir {}: {e}", backup_dir.display()))?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let backup_path = backup_dir.join(format!("{scene_name}_{stamp}.json"));
    fs::copy(area_path, &backup_path)
        .map_err(|e| format!("Failed backing up {}: {e}", area_path.display()))?;

    if let Ok(entries) = fs::read_dir(&backup_dir) {
        let mut files: Vec<PathBuf> = entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().is_some_and(|e| e == "json"))
            .collect();
        if files.len() > MAX_AREA_BACKUPS {
            files.sort();
            let remove_count = files.len() - MAX_AREA_BACKUPS;
            for old in files.into_iter().take(remove_count) {
                let _ = fs::remove_file(old);
            }
        }
    }
    Ok(Some(backup_path))
}

pub fn read_scene_settings(base_dir: &Path, scene_name: &str) -> Value {
    let (_, settings_path) = ocr_config_paths(base_dir, scene_name);
    let _lock = OCR_FILE_LOCK.lock().unwrap();
    if let Ok(raw) = fs::read_to_string(&settings_path) {
        if let Ok(val) = serde_json::from_str::<Value>(&raw) {
            if val.is_object() {
                return val;
            }
        }
    }
    json!({})
}

fn replacements_path(base_dir: &Path) -> PathBuf {
    base_dir.join("config").join("ocr_replacements.json")
}

pub fn load_ocr_replacements(base_dir: &Path) -> Value {
    let path = replacements_path(base_dir);
    let _lock = OCR_FILE_LOCK.lock().unwrap();
    if let Ok(raw) = fs::read_to_string(&path) {
        if let Ok(val) = serde_json::from_str::<Value>(&raw) {
            if let Some(map) = val
                .get("args")
                .and_then(|a| a.get("replacements"))
                .and_then(Value::as_object)
            {
                return Value::Object(map.clone());
            }
        }
    }
    json!({})
}

pub fn read_enabled_ocr_replacements_entries(base_dir: &Path) -> Vec<(String, String)> {
    let path = replacements_path(base_dir);
    let _lock = OCR_FILE_LOCK.lock().unwrap();
    let Ok(raw) = fs::read_to_string(&path) else {
        return Vec::new();
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    if val.get("enabled").and_then(Value::as_bool) != Some(true) {
        return Vec::new();
    }
    val.get("args")
        .and_then(|a| a.get("replacements"))
        .and_then(Value::as_object)
        .map(|obj| {
            obj.iter()
                .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_owned())))
                .collect()
        })
        .unwrap_or_default()
}

pub fn save_ocr_replacements(base_dir: &Path, replacements: &Value) -> Result<Value, String> {
    let path = replacements_path(base_dir);
    let _lock = OCR_FILE_LOCK.lock().unwrap();
    let mut current = fs::read_to_string(&path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    current
        .entry("enabled".to_owned())
        .or_insert(Value::Bool(true));
    let mut args = current
        .get("args")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    args.insert(
        "replacements".into(),
        if replacements.is_object() {
            replacements.clone()
        } else {
            json!({})
        },
    );
    current.insert("args".into(), Value::Object(args));
    write_json_atomic(&path, &Value::Object(current))?;
    Ok(json!({ "success": true }))
}

pub async fn resolve_active_scene_name(
    app: &tauri::AppHandle,
    requested_scene: Option<&str>,
) -> String {
    if let Some(s) = requested_scene.map(str::trim).filter(|s| !s.is_empty()) {
        return s.to_owned();
    }
    if let Some(obs) = app.try_state::<Obs>() {
        if let Some(scene) = obs.game_session()["scene"]
            .as_str()
            .filter(|s| !s.is_empty())
        {
            return scene.to_owned();
        }
    }
    "Default".to_owned()
}

async fn build_native_ocr_config(
    app: &tauri::AppHandle,
    mode: &OcrRunMode,
    ocr_config: &Value,
    context: &Value,
    input_url: &Option<String>,
) -> Value {
    let paths = paths_for(app);
    let scene = context
        .get("scene")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| "Default".to_owned());

    let areas = read_scene_areas(&paths.active, &scene);
    let mut settings = native_ocr_settings(ocr_config);
    if settings["ocr2"].as_str().is_none_or(str::is_empty) {
        settings["ocr2"] = settings["ocr1"].clone();
    }
    if *mode != OcrRunMode::Auto {
        settings["ocr1"] = settings["ocr2"].clone();
    }

    let obs_startup = app
        .try_state::<Obs>()
        .and_then(|obs| obs.startup_config().ok())
        .unwrap_or_else(|| json!({}));

    let replacements: Value = read_enabled_ocr_replacements_entries(&paths.active)
        .into_iter()
        .map(|(k, v)| json!([k, v]))
        .collect::<Vec<_>>()
        .into();

    let source_name = context.get("source_name").cloned().unwrap_or(Value::Null);
    let target_id = context.get("target_id").cloned().unwrap_or(Value::Null);
    let capture_kind = context.get("capture_kind").cloned().unwrap_or(Value::Null);
    let capture_source = context
        .get("capture_source")
        .cloned()
        .unwrap_or(Value::Null);
    let process_path = context.get("process_path").cloned().unwrap_or(Value::Null);
    let available = context
        .get("available")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    json!({
        "profile": paths.active.to_string_lossy(),
        "mode": mode.runtime_mode(),
        "screenshot_only": *mode == OcrRunMode::SsOnly,
        "settings": settings,
        "input_url": input_url,
        "obs": obs_startup,
        "areas": areas,
        "replacements": replacements,
        "scene": scene,
        "source_name": source_name,
        "target_id": target_id,
        "target_pid": context["target_pid"],
        "capture_kind": capture_kind,
        "capture_source": capture_source,
        "process_path": process_path,
        "available": available,
    })
}

const BASIC_OCR_ENGINES: &[&str] = &["screenai", "glens", "oneocr", "meikiocr", "mida_vocr"];

fn resolve_basic_main_ocr(settings: &Value) -> &'static str {
    if let Some(engine) = settings.get("basicOcrEngine").and_then(Value::as_str) {
        let normalized = engine.trim().to_ascii_lowercase();
        if normalized == "vitaocr" {
            return "mida_vocr";
        }
        for &candidate in BASIC_OCR_ENGINES {
            if candidate == normalized {
                return candidate;
            }
        }
    }
    if settings["useOnlineOcr"] == true {
        "glens"
    } else {
        "screenai"
    }
}

fn resolve_basic_stability_ocr(main_ocr: &'static str) -> &'static str {
    if main_ocr == "glens" {
        "screenai"
    } else {
        main_ocr
    }
}

fn runtime_ocr_settings(mut settings: Value) -> Value {
    if settings["advancedMode"] == false {
        let main_ocr = resolve_basic_main_ocr(&settings);
        let stability_ocr = resolve_basic_stability_ocr(main_ocr);
        settings["ocr1"] = json!(stability_ocr);
        settings["ocr2"] = json!(main_ocr);
        settings["twoPassOCR"] = json!(true);
        settings["optimize_second_scan"] = json!(true);
    }
    settings
}

fn native_ocr_settings(ocr_config: &Value) -> Value {
    let mut settings = runtime_ocr_settings(ocr_config.clone());
    if let Some(obj) = settings.as_object_mut() {
        // The first heartbeat includes this value. Normalize it from the first
        // start too, or an otherwise unchanged heartbeat cancels a manual scan.
        obj.insert(
            "force_stable".into(),
            json!(ocr_config["force_stable"].as_bool().unwrap_or(false)),
        );
    }
    settings
}

async fn fetch_native_context(app: &tauri::AppHandle) -> Value {
    app.state::<Obs>().game_session()
}

async fn request_ocr_backend(
    rt: &gsm_runtime::Runtime,
    topic: &str,
    data: Value,
    timeout_ms: u64,
) -> Result<Value, String> {
    rt.call(
        "bus.request",
        json!({"dst":"backend", "topic":topic, "data":data, "timeoutMs":timeout_ms}),
    )
    .await
}

pub fn stop_ocr_sync(
    app: &tauri::AppHandle,
    reason: &str,
    only_if_source: Option<&OcrStartSource>,
) -> bool {
    let Some(coord) = app.try_state::<OcrCoordinator>() else {
        return false;
    };
    let session_id = {
        let mut state = coord.0.lock().unwrap();
        let Some(active) = &state.active else { return false };
        if only_if_source.is_some_and(|source| source != &active.source) { return false; }
        active.stop_flag.store(true, Ordering::SeqCst);
        let id = active.id.clone();
        state.active = None;
        state.generation += 1;
        state.delivery_queue.clear();
        id
    };
    if let Some(ocr) = app.try_state::<Ocr>() {
        let _ = ocr.command(json!({"action": "stop", "session": session_id, "reason": reason}));
        if matches!(reason, "app-shutdown" | "data-relocate") { let _ = ocr.wait_stopped(); }
    }
    emit_to_desktop_windows(app, "ocr-ipc-stopped", &[]);
    emit_to_desktop_windows(app, "ocr-stopped", &[]);
    crate::activity_feed::ocr_stopped(app, reason);
    quick_capture::notify(app);
    crate::text_intake::producer_activity(app, crate::text_intake::Producer::Ocr, false);
    true
}

pub async fn start_ocr(
    app: &tauri::AppHandle,
    source: OcrStartSource,
    mode: OcrRunMode,
) -> Result<(), String> {
    stop_ocr_sync(app, "restart", None);

    let ocr_config = read_ocr_config(app);
    if is_native_ocr_supported(&ocr_config, mode != OcrRunMode::Auto) {
        start_native_ocr(app, source, mode, ocr_config).await
    } else {
        Err("The saved OCR engine is unavailable. Choose an installed engine in OCR settings.".into())
    }
}

async fn start_native_ocr(
    app: &tauri::AppHandle,
    source: OcrStartSource,
    mode: OcrRunMode,
    ocr_config: Value,
) -> Result<(), String> {
    let Some(coord) = app.try_state::<OcrCoordinator>() else {
        return Err("OcrCoordinator state is unavailable".into());
    };
    let Some(ocr) = app.try_state::<Ocr>() else {
        return Err("Native OCR engine is unavailable".into());
    };

    let context = fetch_native_context(app).await;
    let app_for_wait = app.clone();
    let input_url = tauri::async_runtime::spawn_blocking(move || {
        crate::input_server::wait_ready(&app_for_wait, Duration::from_secs(3))
            .map(|(_port, url)| url)
            .or_else(|| crate::input_server::url(&app_for_wait))
            .or_else(|| std::env::var("GSM_INPUT_SERVER_URL").ok())
    })
    .await
    .ok()
    .flatten();

    let config = build_native_ocr_config(app, &mode, &ocr_config, &context, &input_url).await;
    let session_id = uuid::Uuid::new_v4().to_string();
    let stop_flag = Arc::new(AtomicBool::new(false));

    let generation = {
        let mut s = coord.0.lock().unwrap();
        s.generation += 1;
        let gen = s.generation;
        s.active = Some(ActiveSession {
            id: session_id.clone(),
            generation: gen,
            source,
            mode: mode.clone(),
            paused: false,
            force_stable: config["settings"]["force_stable"]
                .as_bool()
                .unwrap_or(false),
            last_activity: None,
            config: config.clone(),
            stop_flag: stop_flag.clone(),
        });
        gen
    };

    match ocr.command(json!({
        "action": "start",
        "session": session_id,
        "config": config,
    })) {
        Ok(status) => {
            emit_to_desktop_windows(app, "ocr-started", &[]);
            quick_capture::notify(app);
            emit_to_desktop_windows(app, "ocr-ipc-started", &[]);
            let scene = config["scene"].as_str().unwrap_or("");
            let first_engine = config["settings"]["ocr1"].as_str().unwrap_or("");
            let engine = config["settings"]["ocr2"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or(first_engine);
            let two_pass = mode == OcrRunMode::Auto
                && config["settings"]["twoPassOCR"].as_bool().unwrap_or(true);
            let scan_rate = config["settings"]["scanRate"].as_f64().unwrap_or(0.5);
            let engine_summary = if two_pass && !first_engine.is_empty() && first_engine != engine {
                format!(
                    "{} -> {}",
                    crate::ocr::telemetry::engine_display_label(first_engine),
                    crate::ocr::telemetry::engine_display_label(engine)
                )
            } else {
                crate::ocr::telemetry::engine_display_label(engine).to_owned()
            };
            crate::activity_feed::ocr_started(app, mode.as_str(), engine, scene);
            coord.clear_logs();
            let msg = if scene.is_empty() {
                format!(
                    "Started native Rust OCR session ({}, {}, {:.1}s).",
                    mode.runtime_mode(),
                    engine_summary,
                    scan_rate
                )
            } else {
                format!(
                    "Started native Rust OCR session (scene: {scene}, {}, {}, {:.1}s).",
                    mode.runtime_mode(),
                    engine_summary,
                    scan_rate
                )
            };
            emit_ocr_log(app, "rust:ocr", &msg);
            crate::desktop_log::background(app, "ocr", &msg);
            publish_native_status(app, &status, true);
            crate::text_intake::producer_activity(app, crate::text_intake::Producer::Ocr, true);
            spawn_context_heartbeat(app.clone(), generation, session_id, stop_flag, input_url);
            Ok(())
        }
        Err(err) => {
            let mut s = coord.0.lock().unwrap();
            if s.generation == generation {
                s.active = None;
            }
            drop(s);
            emit_to_desktop_windows(app, "ocr-ipc-error", &[json!(err)]);
            emit_to_desktop_windows(app, "ocr-stopped", &[]);
            crate::activity_feed::ocr_error(app, &err);
            crate::activity_feed::ocr_stopped(app, "start-error");
            quick_capture::notify(app);
            crate::text_intake::producer_activity(app, crate::text_intake::Producer::Ocr, false);
            Err(err)
        }
    }
}

fn file_stamp(path: &Path) -> Option<(u64, u128)> {
    let meta = fs::metadata(path).ok()?;
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Some((meta.len(), modified))
}

#[derive(Clone, PartialEq)]
struct HeartbeatStamp {
    mode: OcrRunMode,
    force_stable: bool,
    context: Value,
    input_url: Option<String>,
    files: [Option<(u64, u128)>; 4],
}

fn ocr_config_file_stamps(base_dir: &Path, scene: &str) -> [Option<(u64, u128)>; 4] {
    let (area_path, _) = ocr_config_paths(base_dir, scene);
    [
        file_stamp(&base_dir.join("electron/config.json")),
        file_stamp(&area_path),
        file_stamp(&replacements_path(base_dir)),
        file_stamp(&base_dir.join("config.json")),
    ]
}

fn spawn_context_heartbeat(
    app: tauri::AppHandle,
    generation: u64,
    session_id: String,
    stop_flag: Arc<AtomicBool>,
    input_url: Option<String>,
) {
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(CONTEXT_HEARTBEAT_INTERVAL);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut last_stamp: Option<HeartbeatStamp> = None;
        loop {
            interval.tick().await;
            if stop_flag.load(Ordering::SeqCst) {
                break;
            }
            let Some(coord) = app.try_state::<OcrCoordinator>() else {
                break;
            };
            let current = {
                let s = coord.0.lock().unwrap();
                s.active
                    .as_ref()
                    .filter(|a| a.generation == generation)
                    .map(|a| (a.mode.clone(), a.force_stable))
            };
            let Some((mode, force_stable)) = current else {
                break;
            };

            let context = fetch_native_context(&app).await;
            if stop_flag.load(Ordering::SeqCst) {
                break;
            }
            let current_input_url = crate::input_server::url(&app).or_else(|| input_url.clone());
            let scene = context
                .get("scene")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("Default")
                .to_owned();
            let base_dir = paths_for(&app).active;
            let scene_for_stat = scene.clone();
            let files = tokio::task::spawn_blocking(move || {
                ocr_config_file_stamps(&base_dir, &scene_for_stat)
            })
            .await
            .unwrap_or([None; 4]);
            if stop_flag.load(Ordering::SeqCst) {
                break;
            }
            let stamp = HeartbeatStamp {
                mode: mode.clone(),
                force_stable,
                context: context.clone(),
                input_url: current_input_url.clone(),
                files,
            };

            if last_stamp.as_ref() == Some(&stamp) {
                if let Some(ocr) = app.try_state::<Ocr>() {
                    match ocr.command(json!({
                        "action": "renew_lease",
                        "session": session_id,
                    })) {
                        Ok(status) => publish_native_status(&app, &status, false),
                        Err(_) => break,
                    }
                }
                continue;
            }

            let app_for_build = app.clone();
            let mode_for_build = mode.clone();
            let context_for_build = context.clone();
            let input_for_build = current_input_url.clone();
            let Ok(next_config) = tokio::task::spawn_blocking(move || {
                let mut ocr_config = read_ocr_config(&app_for_build);
                if let Some(obj) = ocr_config.as_object_mut() {
                    obj.insert("force_stable".into(), json!(force_stable));
                }
                let paths = paths_for(&app_for_build);
                let scene = context_for_build
                    .get("scene")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| "Default".to_owned());
                let areas = read_scene_areas(&paths.active, &scene);
                let mut settings = native_ocr_settings(&ocr_config);
                if settings["ocr2"].as_str().is_none_or(str::is_empty) {
                    settings["ocr2"] = settings["ocr1"].clone();
                }
                if mode_for_build != OcrRunMode::Auto {
                    settings["ocr1"] = settings["ocr2"].clone();
                }
                let obs_startup = app_for_build
                    .try_state::<Obs>()
                    .and_then(|obs| obs.startup_config().ok())
                    .unwrap_or_else(|| json!({}));
                let replacements: Value = read_enabled_ocr_replacements_entries(&paths.active)
                    .into_iter()
                    .map(|(k, v)| json!([k, v]))
                    .collect::<Vec<_>>()
                    .into();
                json!({
                    "profile": paths.active.to_string_lossy(),
                    "mode": mode_for_build.runtime_mode(),
                    "screenshot_only": mode_for_build == OcrRunMode::SsOnly,
                    "settings": settings,
                    "input_url": input_for_build,
                    "obs": obs_startup,
                    "areas": areas,
                    "replacements": replacements,
                    "scene": scene,
                    "source_name": context_for_build.get("source_name").cloned().unwrap_or(Value::Null),
                    "target_id": context_for_build.get("target_id").cloned().unwrap_or(Value::Null),
                    "target_pid": context_for_build["target_pid"],
                    "capture_kind": context_for_build.get("capture_kind").cloned().unwrap_or(Value::Null),
                    "capture_source": context_for_build.get("capture_source").cloned().unwrap_or(Value::Null),
                    "process_path": context_for_build.get("process_path").cloned().unwrap_or(Value::Null),
                    "available": context_for_build.get("available").and_then(Value::as_bool).unwrap_or(false),
                })
            })
            .await
            else {
                break;
            };

            if let Some(ocr) = app.try_state::<Ocr>() {
                match ocr.command(json!({
                    "action": "configure",
                    "session": session_id,
                    "config": next_config,
                })) {
                    Ok(status) => {
                        last_stamp = Some(stamp);
                        if let Ok(mut s) = coord.0.try_lock() {
                            if let Some(active) = s.active.as_mut() {
                                active.config = next_config;
                            }
                        }
                        publish_native_status(&app, &status, false);
                    }
                    Err(_) => break,
                }
            }
        }
    });
}

fn publish_native_status(app: &tauri::AppHandle, status: &Value, force: bool) {
    let Some(coord) = app.try_state::<OcrCoordinator>() else {
        return;
    };
    let next_activity = status.get("auto_activity").cloned();
    let changed = {
        let mut s = coord.0.lock().unwrap();
        if let Some(active) = s.active.as_mut() {
            let diff = active.last_activity != next_activity;
            active.last_activity = next_activity;
            diff
        } else {
            false
        }
    };
    if changed || force {
        emit_to_desktop_windows(app, "ocr-ipc-status", std::slice::from_ref(status));
        crate::activity_feed::ocr_status(app, status);
    }
}

fn emit_ocr_log(app: &tauri::AppHandle, origin: &str, message: &str) {
    let payload = if message.trim() == "COMMAND_FINISHED" {
        message.to_owned()
    } else {
        crate::desktop_log::ensure_origin(origin, message)
    };
    if message.trim() != "COMMAND_FINISHED" {
        if let Some(coord) = app.try_state::<OcrCoordinator>() {
            coord.record_log(payload.clone());
        }
    }
    emit_to_desktop_windows(app, "ocr-log", &[json!(payload)]);
}

/// Forward events raised by `crate::ocr::Ocr` (`emit(...)`) to backend ingestion and desktop windows.
pub fn on_native_ocr_event(app: &tauri::AppHandle, session: &str, event: &str, data: Value) {
    if std::env::var("GSM_SMOKE_TEST").is_ok() && matches!(event, "error" | "ocr_result") {
        eprintln!("[ocr smoke] {event}: {data}");
    }
    let Some(coord) = app.try_state::<OcrCoordinator>() else {
        return;
    };
    {
        let mut s = coord.0.lock().unwrap();
        let Some(active) = s.active.as_mut() else {
            return;
        };
        if active.id != session {
            return;
        }
        if event == "force_stable_changed" {
            active.force_stable = data["force_stable"].as_bool().unwrap_or(false);
        }
        if event == "ocr_result" {
            if s.delivery_queue.len() >= MAX_DELIVERY_QUEUE {
                drop(s);
                emit_to_desktop_windows(
                    app,
                    "ocr-ipc-error",
                    &[json!("OCR text delivery queue is full")],
                );
                return;
            }
            s.delivery_queue
                .push_back((session.to_owned(), event.to_owned(), data));
            if !s.delivery_worker_active {
                s.delivery_worker_active = true;
                drop(s);
                spawn_ocr_result_worker(app.clone(), coord.0.clone());
            }
            return;
        }
    }

    if event == "add_ocr_area" {
        open_add_area(app.clone());
        return;
    }

    emit_to_desktop_windows(
        app,
        "ocr-ipc-message",
        &[json!({ "event": event, "data": data })],
    );
    match event {
        "started" => emit_to_desktop_windows(app, "ocr-ipc-started", &[]),
        "stopped" => emit_to_desktop_windows(app, "ocr-ipc-stopped", &[]),
        "paused" => {
            emit_to_desktop_windows(app, "ocr-ipc-paused", &[data]);
            crate::activity_feed::ocr_pause_changed(app, true);
        }
        "unpaused" => {
            emit_to_desktop_windows(app, "ocr-ipc-unpaused", &[data]);
            crate::activity_feed::ocr_pause_changed(app, false);
        }
        "status" => {
            emit_to_desktop_windows(app, "ocr-ipc-status", std::slice::from_ref(&data));
            crate::activity_feed::ocr_status(app, &data);
        }
        "log" => {
            if let Some(msg) = data["message"].as_str() {
                emit_ocr_log(app, "rust:ocr", msg);
            }
        }
        "error" => {
            let err = data["error"].as_str().unwrap_or("Unknown error");
            emit_to_desktop_windows(app, "ocr-ipc-error", &[json!(err)]);
            crate::activity_feed::ocr_error(app, err);
        }
        "config_reloaded" => emit_to_desktop_windows(app, "ocr-ipc-config-reloaded", &[]),
        "force_stable_changed" => {
            emit_to_desktop_windows(app, "ocr-ipc-force-stable-changed", &[data])
        }
        _ => {}
    }
}

fn spawn_ocr_result_worker(app: tauri::AppHandle, shared: Arc<Mutex<OcrState>>) {
    tauri::async_runtime::spawn(async move {
        loop {
            let item = {
                let mut s = shared.lock().unwrap();
                match s.delivery_queue.pop_front() {
                    Some(next) => Some(next),
                    None => {
                        s.delivery_worker_active = false;
                        None
                    }
                }
            };
            let Some((session_id, event_name, payload)) = item else {
                break;
            };
            let valid = {
                let s = shared.lock().unwrap();
                s.active.as_ref().is_some_and(|a| a.id == session_id)
            };
            if !valid {
                continue;
            }
            // The OCR integration fixture supplies an isolated Rust bus consumer.
            let fixture = std::env::var_os("GSM_SMOKE_TEST").is_some()
                && !app.state::<crate::text_intake::Intake>().active();
            let ack = if fixture {
                match crate::runtime::get(&app) {
                    Ok(rt) => request_ocr_backend(&rt, "ocr.native.result", payload.clone(), 5000).await,
                    Err(e) => Err(e),
                }
            } else {
                loop {
                    let receipt = crate::text_intake::submit(&app, payload.clone(), None).await;
                    if !matches!(&receipt, Ok(ack) if ack["status"] == "backpressured") { break receipt; }
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    if !shared.lock().unwrap().active.as_ref().is_some_and(|a| a.id == session_id) {
                        break Err("OCR session ended during text delivery".into());
                    }
                }
            }
            .unwrap_or_else(|e| json!({"status":"error","reason":e}));
            let excluded = ack["reason"]
                .as_str()
                .is_some_and(|r| r.contains("excluded"));
            if !matches!(ack["status"].as_str(), Some("accepted" | "duplicate")) && !excluded {
                let msg = ack["reason"].as_str().unwrap_or("OCR text delivery failed");
                emit_to_desktop_windows(&app, "ocr-ipc-error", &[json!(msg)]);
                crate::activity_feed::ocr_error(&app, msg);
                continue;
            }
            if !excluded {
                crate::activity_feed::ocr_result(
                    &app,
                    payload["source"].as_str().unwrap_or("ocr"),
                    payload["ocr_engine"].as_str().unwrap_or(""),
                    payload["text"].as_str().unwrap_or(""),
                );
                let engine = crate::ocr::telemetry::engine_display_label(
                    payload["ocr_engine"].as_str().unwrap_or(""),
                );
                if let Some(total_ms) = payload["metrics"]["total_ms"].as_f64() {
                    let ocr_ms = payload["metrics"]["ocr_ms"].as_f64().unwrap_or(total_ms);
                    let capture_ms = payload["metrics"]["capture_ms"].as_f64().unwrap_or(0.0);
                    crate::desktop_log::background(
                        &app,
                        "ocr",
                        format!(
                            "OCR delivered via {engine} (total {total_ms:.0}ms, OCR {ocr_ms:.0}ms, capture {capture_ms:.0}ms)"
                        ),
                    );
                }
            }
            let mut forwarded = payload;
            if excluded {
                if let Some(obj) = forwarded.as_object_mut() {
                    obj.insert("excluded".into(), json!(true));
                }
            }
            emit_to_desktop_windows(
                &app,
                "ocr-ipc-message",
                &[json!({ "event": event_name, "data": forwarded })],
            );
        }
    });
}

pub async fn reload_active_ocr(app: &tauri::AppHandle) {
    let shared_ocr_config = read_ocr_config(app);
    sync_overlay_ocr_settings(app, &shared_ocr_config);
    let Some(coord) = app.try_state::<OcrCoordinator>() else {
        return;
    };
    let active_info = {
        let s = coord.0.lock().unwrap();
        s.active
            .as_ref()
            .map(|a| (a.id.clone(), a.mode.clone(), a.force_stable))
    };
    let Some((session_id, mode, force_stable)) = active_info else {
        return;
    };
    let context = fetch_native_context(app).await;
    let mut ocr_config = read_ocr_config(app);
    if let Some(obj) = ocr_config.as_object_mut() {
        obj.insert("force_stable".into(), json!(force_stable));
    }
    let input_url =
        crate::input_server::url(app).or_else(|| std::env::var("GSM_INPUT_SERVER_URL").ok());
    let next_config =
        build_native_ocr_config(app, &mode, &ocr_config, &context, &input_url).await;
    if let Some(ocr) = app.try_state::<Ocr>() {
        if ocr
            .command(json!({
                "action": "configure",
                "session": session_id,
                "config": next_config,
            }))
            .is_ok()
        {
            if let Ok(mut s) = coord.0.try_lock() {
                if let Some(active) = s.active.as_mut() {
                    active.config = next_config;
                }
            }
            emit_to_desktop_windows(app, "ocr-ipc-config-reloaded", &[]);
        }
    }
}

fn send_runtime_ocr_command(app: &tauri::AppHandle, action: &str, data: Value) {
    let Some(coord) = app.try_state::<OcrCoordinator>() else {
        emit_to_desktop_windows(app, "ocr-ipc-error", &[json!("No active OCR process")]);
        return;
    };
    let info = {
        let s = coord.0.lock().unwrap();
        s.active.as_ref().map(|a| a.id.clone())
    };
    let Some(session_id) = info else {
        emit_to_desktop_windows(app, "ocr-ipc-error", &[json!("No active OCR process")]);
        return;
    };
    if let Some(ocr) = app.try_state::<Ocr>() {
        let mut msg = json!({ "action": action, "session": session_id });
        if let Some(obj) = msg.as_object_mut() {
            if let Some(extra) = data.as_object() {
                for (k, v) in extra {
                    obj.insert(k.clone(), v.clone());
                }
            }
        }
        match ocr.command(msg) {
            Ok(res) => {
                publish_native_status(app, &res, action == "status");
                if action == "force_stable_changed"
                    || action == "toggle_force_stable"
                    || action == "set_force_stable"
                {
                    let fs = res["force_stable"].as_bool().unwrap_or(false);
                    if let Some(active) = coord.0.lock().unwrap().active.as_mut() {
                        active.force_stable = fs;
                    }
                    emit_to_desktop_windows(
                        app,
                        "ocr-ipc-force-stable-changed",
                        &[json!({ "force_stable": fs })],
                    );
                }
                if matches!(action, "pause" | "unpause" | "toggle_pause") {
                    let paused = res["paused"].as_bool().unwrap_or(false);
                    if let Some(active) = coord.0.lock().unwrap().active.as_mut() {
                        active.paused = paused;
                    }
                    emit_to_desktop_windows(
                        app,
                        if paused {
                            "ocr-ipc-paused"
                        } else {
                            "ocr-ipc-unpaused"
                        },
                        &[res],
                    );
                    emit_ocr_log(
                        app,
                        "rust:ocr",
                        if paused { "OCR paused." } else { "OCR resumed." },
                    );
                    crate::activity_feed::ocr_pause_changed(app, paused);
                }
            }
            Err(e) => emit_to_desktop_windows(app, "ocr-ipc-error", &[json!(e)]),
        }
    }
}

async fn run_screen_selector(
    app: &tauri::AppHandle,
    live: bool,
    add_area: bool,
) -> Result<bool, String> {
    let result = desktop_selector::open(
        app,
        desktop_selector::Options {
            obs: true,
            live,
            single: add_area,
            ..Default::default()
        },
    )
    .await;
    emit_to_desktop_windows(app, "ocr-log", &[json!("COMMAND_FINISHED")]);
    result.map(|value| !value.is_null())
}

fn open_add_area(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        if let Err(error) = run_screen_selector(&app, false, true).await {
            emit_ocr_log(&app, "rust:ocr-coordinator", &error);
        }
    });
}

fn scan_scene_engine_candidates(config: &Value, oneocr_available: bool) -> Vec<&'static str> {
    let mut candidates = Vec::with_capacity(4);
    for key in ["ocr2", "ocr1"] {
        if let Some(engine) = config.get(key).and_then(Value::as_str) {
            let releasable = match engine {
                "oneocr" => Some("oneocr"),
                "meikiocr" => Some("meikiocr"),
                "vitaocr" | "mida_vocr" => Some("mida_vocr"),
                _ => None,
            };
            if let Some(name) = releasable {
                if !candidates.contains(&name) {
                    candidates.push(name);
                }
            }
        }
    }
    if oneocr_available && !candidates.contains(&"oneocr") {
        candidates.push("oneocr");
    }
    candidates.push("screenai");
    candidates
}

fn oneocr_runtime_installed() -> bool {
    #[cfg(windows)]
    {
        dirs::home_dir()
            .map(|home| home.join(".config/oneocr/oneocr.dll").is_file())
            .unwrap_or(false)
    }
    #[cfg(not(windows))]
    false
}

pub async fn scan_scene_text(
    app: &tauri::AppHandle,
    scene: &str,
    capture: Arc<Mutex<gsm_capture::obs::Capture>>,
    cancelled: impl Fn() -> bool + Send + 'static,
) -> Result<Vec<String>, String> {
    let app = app.clone();
    let scene = scene.to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        if cancelled() {
            return Ok(Vec::new());
        }
        let config = read_ocr_config(&app);
        let profile = paths_for(&app).active;
        let obs = app.state::<Obs>();
        let language = config["language"].as_str().unwrap_or("ja");
        let frame = if obs.native_enabled() {
            Arc::new(image::DynamicImage::from(obs.native_frame(&scene)?))
        } else {
            capture.lock().unwrap().grab(&obs.startup_config()?, &scene)?
        };
        if cancelled() {
            return Ok(Vec::new());
        }
        let candidates = scan_scene_engine_candidates(&config, oneocr_runtime_installed());
        let policy = gsm_overlay::scheduling::ThreadPolicy::from_ocr_settings(&config);
        policy.apply_to_current_thread();
        let mut engines = gsm_overlay::engines::Engines::with_thread_policy(&profile, policy);
        let mut last_error = None;
        let preprocess = gsm_overlay::ocr::preprocess_images(&config);
        for candidate in candidates {
            match engines.recognize_configured(
                frame.as_rgba8().expect("scene capture is RGBA8"),
                candidate,
                language,
                preprocess,
            ) {
                Ok(recognition) => {
                    return Ok(gsm_overlay::pipeline::text_blocks(recognition, language));
                }
                Err(err) => {
                    last_error = Some(err.to_string());
                }
            }
        }
        Err(last_error.unwrap_or_else(|| "Scene OCR failed".to_string()))
    })
    .await
    .map_err(|err| err.to_string())?
}

async fn handle_save_preview_areas(app: &tauri::AppHandle, req: Value) -> Value {
    let paths = paths_for(app);
    let scene_name =
        resolve_active_scene_name(app, req.get("sceneName").and_then(Value::as_str)).await;
    let (area_path, _) = ocr_config_paths(&paths.active, &scene_name);
    let expected_revision = req.get("expectedRevision").and_then(Value::as_str);

    let saved = {
        let _lock = OCR_FILE_LOCK.lock().unwrap();
        let existing: Value = fs::read_to_string(&area_path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .filter(|v: &Value| v.is_object())
            .unwrap_or_else(|| {
                json!({
                    "scene": scene_name,
                    "coordinate_system": "",
                    "window_geometry": { "left": 0, "top": 0, "width": 0, "height": 0 },
                    "rectangles": [],
                })
            });
        let current_rev = get_ocr_area_revision(&existing);
        if let Some(expected) = expected_revision {
            if expected != current_rev {
                return json!({
                    "ok": false,
                    "error": "conflict",
                    "revision": current_rev,
                    "config": existing,
                });
            }
        }
        let _ = backup_ocr_config(&area_path);

        let mut next = existing;
        if let Some(obj) = next.as_object_mut() {
            obj.insert("scene".into(), json!(scene_name));
            if let Some(cs) = req.get("coordinate_system") {
                obj.insert("coordinate_system".into(), cs.clone());
            } else if let Some(cs) = req.get("coordinateSystem") {
                obj.insert("coordinate_system".into(), cs.clone());
            }
            if let Some(rects) = req.get("rectangles") {
                obj.insert("rectangles".into(), rects.clone());
            }
            if let Some(geom) = req.get("window_geometry") {
                obj.insert("window_geometry".into(), geom.clone());
            }
        }
        if let Err(e) = write_json_atomic(&area_path, &next) {
            return json!({ "ok": false, "error": e });
        }
        next
    };

    reload_active_ocr(app).await;
    json!({
        "ok": true,
        "revision": get_ocr_area_revision(&saved),
        "config": saved,
    })
}

pub async fn try_invoke(
    app: &tauri::AppHandle,
    channel: &str,
    args: &[Value],
) -> Option<Result<Value, String>> {
    match channel {
        "ocr.open-temp-folder" => {
            let path = crate::desktop_services::paths_for(app).active.join("temp");
            Some(std::fs::create_dir_all(&path).map_err(|e| e.to_string())
                .and_then(|_| crate::native::shell_open_path(&path).map(|_| json!({"success":true}))))
        }
        "ocr.meiki-model" => Some(meiki::invoke(app, args.first().cloned().unwrap_or_else(|| json!({}))).await),
        "ocr.vita-model" => Some(vocr::invoke(app, args.first().cloned().unwrap_or_else(|| json!({}))).await),
        "ocr.get-preview" => Some(Ok(capture_preview::get(app, args.first().unwrap_or(&Value::Null))
            .await.unwrap_or(Value::Null))),
        "ocr.preview-layout" | "ocr.apply-preview-layout" => Some(desktop_selector::preview_layout(
            app, args.first().unwrap_or(&Value::Null), channel == "ocr.apply-preview-layout",
        ).await),
        "ocr.save-preview-areas" => Some(Ok(handle_save_preview_areas(
            app,
            args.first().cloned().unwrap_or_else(|| json!({})),
        )
        .await)),
        "ocr-replacements.load" => {
            let paths = paths_for(app);
            Some(Ok(load_ocr_replacements(&paths.active)))
        }
        "ocr-replacements.save" => {
            let paths = paths_for(app);
            let repl = args.first().cloned().unwrap_or_else(|| json!({}));
            let res = match save_ocr_replacements(&paths.active, &repl) {
                Ok(v) => v,
                Err(e) => return Some(Ok(json!({ "success": false, "error": e }))),
            };
            reload_active_ocr(app).await;
            Some(Ok(res))
        }
        "ocr.open-config-json" => {
            let paths = paths_for(app);
            let scene = resolve_active_scene_name(app, None).await;
            let (area_path, _) = ocr_config_paths(&paths.active, &scene);
            Some(match shell_open_path(&area_path) {
                Ok(()) => Ok(json!({ "success": true, "path": area_path })),
                Err(e) => Ok(json!({ "success": false, "error": e })),
            })
        }
        "ocr.open-config-folder" => {
            let paths = paths_for(app);
            let dir = paths.active.join("ocr_config");
            let _ = fs::create_dir_all(&dir);
            Some(match shell_open_path(&dir) {
                Ok(()) => Ok(json!({ "success": true, "path": dir })),
                Err(e) => Ok(json!({ "success": false, "error": e })),
            })
        }
        "ocr.open-global-owocr-config" => {
            let paths = paths_for(app);
            let config_path = owocr_config_path(&paths.active, paths.has_profile)
                .unwrap_or_else(|_| paths.active.join("owocr_config.ini"));
            if !config_path.exists() {
                if let Some(p) = config_path.parent() {
                    let _ = fs::create_dir_all(p);
                }
                let _ = fs::write(&config_path, "# OWOCR Global Configuration\n");
            }
            Some(match shell_open_path(&config_path) {
                Ok(()) => Ok(json!({ "success": true, "path": config_path })),
                Err(e) => Ok(json!({ "success": false, "error": e })),
            })
        }
        "ocr.getActiveOCRConfig" => {
            let paths = paths_for(app);
            let scene = resolve_active_scene_name(app, None).await;
            Some(Ok(read_scene_areas(&paths.active, &scene)))
        }
        "ocr.getActiveSceneSettings" => {
            let paths = paths_for(app);
            let scene = resolve_active_scene_name(app, None).await;
            Some(Ok(read_scene_settings(&paths.active, &scene)))
        }
        "ocr.getActiveOCRConfigWindowName" => {
            let scene = resolve_active_scene_name(app, None).await;
            Some(Ok(json!(sanitize_ocr_filename(&scene))))
        }
        "ocr.get-ocr-config" => Some(Ok(read_ocr_config(app))),
        "ocr.open-quick-capture" => Some(
            quick_capture::open(app, args.first().and_then(Value::as_str).unwrap_or("OCR")).await
        ),
        "ocr.get-cpu-info" => Some(Ok(json!(gsm_overlay::scheduling::cpu_topology_info()))),
        "ocr.get-telemetry" => {
            let snap = app
                .try_state::<Ocr>()
                .map(|ocr| ocr.telemetry())
                .unwrap_or(Value::Null);
            Some(Ok(snap))
        }
        "ocr.get-recent-logs" => {
            let logs = app
                .try_state::<OcrCoordinator>()
                .map(|c| c.recent_logs())
                .unwrap_or_default();
            Some(Ok(json!(logs)))
        }
        "ocr.get-running-state" => {
            let snap = app
                .try_state::<OcrCoordinator>()
                .map(|c| c.running_snapshot())
                .unwrap_or_else(|| json!({ "isRunning": false, "source": null, "mode": null }));
            Some(Ok(snap))
        }
        "ocr.export-ocr-config" => {
            let paths = paths_for(app);
            let scene = resolve_active_scene_name(app, None).await;
            let areas = read_scene_areas(&paths.active, &scene);
            let export_payload = json!({
                "coordinate_system": areas["coordinate_system"],
                "window_geometry": areas["window_geometry"],
                "rectangles": areas["rectangles"],
            });
            let pretty = serde_json::to_string_pretty(&export_payload).unwrap_or_default();
            Some(match crate::clipboard::write_text(pretty) {
                Ok(()) => Ok(json!({
                    "success": true,
                    "message": "OCR config (rectangles & coordinate system) exported to clipboard"
                })),
                Err(e) => Ok(json!({ "success": false, "message": format!("{e}") })),
            })
        }
        "ocr.import-ocr-config" => {
            let Ok(text) = crate::clipboard::read_text() else {
                return Some(Ok(
                    json!({ "success": false, "message": "Clipboard read failed" }),
                ));
            };
            if text.trim().is_empty() {
                return Some(Ok(
                    json!({ "success": false, "message": "Clipboard is empty" }),
                ));
            }
            let Ok(imported) = serde_json::from_str::<Value>(&text) else {
                return Some(Ok(
                    json!({ "success": false, "message": "Invalid JSON in clipboard" }),
                ));
            };
            if !imported.get("rectangles").is_some_and(Value::is_array) {
                return Some(Ok(
                    json!({ "success": false, "message": "Clipboard JSON does not contain valid rectangles array" }),
                ));
            }
            let paths = paths_for(app);
            let scene = resolve_active_scene_name(app, None).await;
            let (area_path, _) = ocr_config_paths(&paths.active, &scene);
            let save_res = {
                let _lock = OCR_FILE_LOCK.lock().unwrap();
                let _ = backup_ocr_config(&area_path);
                let mut current = fs::read_to_string(&area_path)
                    .ok()
                    .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                    .filter(|v: &Value| v.is_object())
                    .unwrap_or_else(|| json!({ "scene": scene }));
                if let Some(obj) = current.as_object_mut() {
                    obj.insert("scene".into(), json!(scene));
                    obj.insert("rectangles".into(), imported["rectangles"].clone());
                    if let Some(cs) = imported.get("coordinate_system") {
                        obj.insert("coordinate_system".into(), cs.clone());
                    }
                    if let Some(wg) = imported.get("window_geometry") {
                        obj.insert("window_geometry".into(), wg.clone());
                    }
                }
                write_json_atomic(&area_path, &current)
            };
            reload_active_ocr(app).await;
            Some(match save_res {
                Ok(()) => {
                    Ok(json!({ "success": true, "message": "OCR config imported successfully" }))
                }
                Err(e) => Ok(json!({ "success": false, "message": e })),
            })
        }
        _ => None,
    }
}

pub fn try_send(app: &tauri::AppHandle, channel: &str, args: &[Value]) -> bool {
    let app = app.clone();
    let args = args.to_vec();
    match channel {
        "ocr.start-ocr" => {
            tauri::async_runtime::spawn(async move {
                if let Err(e) = start_ocr(&app, OcrStartSource::User, OcrRunMode::Auto).await {
                    emit_to_desktop_windows(&app, "ocr-ipc-error", &[json!(e)]);
                }
            });
            true
        }
        "ocr.start-ocr-ss-only" => {
            tauri::async_runtime::spawn(async move {
                if let Err(e) = start_ocr(&app, OcrStartSource::User, OcrRunMode::SsOnly).await {
                    emit_to_desktop_windows(&app, "ocr-ipc-error", &[json!(e)]);
                }
            });
            true
        }
        "ocr.kill-ocr" => {
            crate::auto_launcher::suppress_current_scene_ocr(&app);
            if app
                .try_state::<OcrCoordinator>()
                .is_some_and(|c| c.is_running())
            {
                emit_ocr_log(&app, "rust:ocr-coordinator", "Stopping OCR process...");
                stop_ocr_sync(&app, "user-stop-request", None);
            }
            true
        }
        "ocr.restart-ocr" => {
            emit_ocr_log(&app, "rust:ocr-coordinator", "Restarting OCR Process...");
            tauri::async_runtime::spawn(async move {
                let (src, mode) = app
                    .try_state::<OcrCoordinator>()
                    .and_then(|c| {
                        c.0.lock()
                            .unwrap()
                            .active
                            .as_ref()
                            .map(|a| (a.source.clone(), a.mode.clone()))
                    })
                    .unwrap_or((OcrStartSource::User, OcrRunMode::Auto));
                if let Err(e) = start_ocr(&app, src, mode).await {
                    emit_to_desktop_windows(&app, "ocr-ipc-error", &[json!(e)]);
                }
            });
            true
        }
        "ocr.stdin" => true,
        "ocr.save-ocr-config" => {
            let next = args.first().cloned().unwrap_or_else(|| json!({}));
            tauri::async_runtime::spawn(async move {
                if let Ok(saved) = save_ocr_config(&app, &next) {
                    sync_overlay_ocr_settings(&app, &saved);
                    reload_active_ocr(&app).await;
                }
            });
            true
        }
        "ocr.pause" => {
            send_runtime_ocr_command(&app, "pause", json!({}));
            true
        }
        "ocr.unpause" => {
            send_runtime_ocr_command(&app, "unpause", json!({}));
            true
        }
        "ocr.toggle-pause" => {
            send_runtime_ocr_command(&app, "toggle_pause", json!({}));
            true
        }
        "ocr.manual-ocr" => {
            send_runtime_ocr_command(&app, "manual_ocr", json!({}));
            true
        }
        "ocr.menu-ocr" => {
            send_runtime_ocr_command(&app, "menu_ocr", json!({}));
            true
        }
        "ocr.whole-window-ocr" => {
            send_runtime_ocr_command(&app, "whole_window_ocr", json!({}));
            true
        }
        "ocr.area-select-ocr" => {
            send_runtime_ocr_command(&app, "area_select_ocr", json!({}));
            true
        }
        "ocr.add-area" => {
            open_add_area(app);
            true
        }
        "ocr.get-status" => {
            send_runtime_ocr_command(&app, "status", json!({}));
            true
        }
        "ocr.reload-config" => {
            tauri::async_runtime::spawn(async move {
                reload_active_ocr(&app).await;
            });
            true
        }
        "ocr.toggle-force-stable" => {
            send_runtime_ocr_command(&app, "toggle_force_stable", json!({}));
            true
        }
        "ocr.set-force-stable" => {
            let enabled = args.first().and_then(Value::as_bool).unwrap_or(false);
            send_runtime_ocr_command(&app, "set_force_stable", json!({ "enabled": enabled }));
            true
        }
        "ocr.run-screen-selector" => {
            tauri::async_runtime::spawn(async move {
                match run_screen_selector(&app, true, false).await {
                    Ok(success) => emit_to_desktop_windows(
                        &app,
                        "ocr-screen-selector-finished",
                        &[json!({ "success": success })],
                    ),
                    Err(error) => emit_to_desktop_windows(
                        &app,
                        "ocr-screen-selector-finished",
                        &[json!({ "success": false, "error": error })],
                    ),
                }
            });
            true
        }
        "ocr.install-recommended-deps" | "ocr.install-selected-dep" | "ocr.uninstall-selected-dep" => true,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    #[test]
    fn advanced_defaults_to_two_pass_lens_and_basic_follows_engine_selection() {
        let mut cfg = default_ocr_config();
        cfg["advancedMode"] = json!(true);
        let advanced = runtime_ocr_settings(cfg.clone());
        assert_eq!(advanced["ocr1"], "screenai");
        assert_eq!(advanced["ocr2"], "glens");
        assert_eq!(advanced["twoPassOCR"], true);
        assert_eq!(advanced["optimize_second_scan"], true);
        cfg["ocr2"] = json!("bing");
        cfg["twoPassOCR"] = json!(false);
        assert_eq!(runtime_ocr_settings(cfg.clone()), cfg);
        cfg["advancedMode"] = json!(false);
        let basic_default = runtime_ocr_settings(cfg.clone());
        assert_eq!(basic_default["ocr1"], "screenai");
        assert_eq!(basic_default["ocr2"], "screenai");
        cfg["useOnlineOcr"] = json!(true);
        let online = runtime_ocr_settings(cfg.clone());
        assert_eq!(online["ocr1"], "screenai");
        assert_eq!(online["ocr2"], "glens");
        assert_eq!(online["twoPassOCR"], true);

        for (engine, expected_stability) in [
            ("screenai", "screenai"),
            ("glens", "screenai"),
            ("oneocr", "oneocr"),
            ("meikiocr", "meikiocr"),
            ("mida_vocr", "mida_vocr"),
        ] {
            let mut basic = cfg.clone();
            basic["basicOcrEngine"] = json!(engine);
            let resolved = runtime_ocr_settings(basic);
            assert_eq!(resolved["ocr1"], expected_stability);
            assert_eq!(resolved["ocr2"], engine);
            assert_eq!(resolved["twoPassOCR"], true);
            assert_eq!(resolved["optimize_second_scan"], true);
        }
    }

    #[test]
    fn preprocessing_defaults_on_for_old_profiles_and_preserves_an_explicit_opt_out() {
        assert_eq!(default_ocr_config()["preprocessImages"], true);
        for old in ["none", "grayscale", "grayscale_unsharp", "screenai_gray"] {
            let mut cfg = json!({"obs_capture_preprocess":old});
            normalize_ocr_config(&mut cfg);
            assert_eq!(cfg["preprocessImages"], true);
            assert!(cfg.get("obs_capture_preprocess").is_none());
            cfg["preprocessImages"] = json!(false);
            normalize_ocr_config(&mut cfg);
            assert_eq!(runtime_ocr_settings(cfg)["preprocessImages"], false);
        }
    }

    #[test]
    fn retired_selections_fall_back_without_changing_supported_engines() {
        let mut config = json!({
            "ocr1": "  MLKitOCR ",
            "ocr2": "gvision",
            "ocr1_advanced": "oneocr",
            "ocr2_advanced": "mangaocrs",
            "menuAreaOcrEngine": "gemini",
        });
        normalize_ocr_config(&mut config);
        assert_eq!(config["ocr1"], "screenai");
        assert_eq!(config["ocr2"], "gvision");
        assert_eq!(config["ocr1_advanced"], "oneocr");
        assert_eq!(config["ocr2_advanced"], "screenai");
        assert_eq!(config["menuAreaOcrEngine"], "main");

        let mut vocr = json!({
            "basicOcrEngine": "vitaocr",
            "ocr1": "vocr_detector",
            "ocr2": "vitaocr",
            "ocr1_advanced": "vitaocr",
            "ocr2_advanced": "vocr_detector",
            "menuAreaOcrEngine": "vitaocr",
        });
        normalize_ocr_config(&mut vocr);
        assert_eq!(vocr["basicOcrEngine"], "mida_vocr");
        assert_eq!(vocr["ocr1"], "mida_detector");
        assert_eq!(vocr["ocr2"], "mida_vocr");
        assert_eq!(vocr["ocr1_advanced"], "mida_vocr");
        assert_eq!(vocr["ocr2_advanced"], "mida_vocr");
        assert_eq!(vocr["menuAreaOcrEngine"], "main");
    }

    #[test]
    fn initial_native_settings_equal_first_heartbeat_settings() {
        let initial = default_ocr_config();
        let mut heartbeat = initial.clone();
        heartbeat["force_stable"] = json!(false);
        assert_eq!(
            native_ocr_settings(&initial),
            native_ocr_settings(&heartbeat)
        );
    }

    #[test]
    fn existing_scene_areas_are_loaded_with_legacy_filenames() {
        let directory =
            std::env::temp_dir().join(format!("gsm-ocr-areas-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(directory.join("ocr_config")).unwrap();
        let saved = json!({"scene":"Muv-Luv EXTRA", "coordinate_system":"percentage", "rectangles":[{"coordinates":[0.1,0.2,0.7,0.3]}]});
        fs::write(
            directory.join("ocr_config/Muv-LuvEXTRA.json"),
            saved.to_string(),
        )
        .unwrap();
        assert_eq!(read_scene_areas(&directory, "Muv-Luv EXTRA"), saved);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn sanitize_and_area_revision_match_ts_contracts() {
        assert_eq!(
            sanitize_ocr_filename("Steins;Gate: Zero?"),
            "Steins;GateZero"
        );
        assert_eq!(sanitize_ocr_filename("Muv-Luv EXTRA"), "Muv-LuvEXTRA");
        assert_eq!(sanitize_ocr_filename("<>:\"/\\|?*"), "Default");

        let empty = json!({});
        assert_eq!(get_ocr_area_revision(&empty), "[\"\",[]]");
        let populated = json!({
            "coordinate_system": "percentage",
            "rectangles": [{"id": 1, "coordinates": [0.1, 0.2, 0.3, 0.4]}],
        });
        assert_eq!(
            get_ocr_area_revision(&populated),
            serde_json::to_string(&("percentage", populated["rectangles"].as_array().unwrap()))
                .unwrap()
        );
    }

    #[tokio::test]
    async fn ocr_results_reach_backend_over_native_bus() {
        use futures_util::{SinkExt, StreamExt};
        use tokio_tungstenite::{connect_async, tungstenite::Message};
        let rt = gsm_runtime::Runtime::start(json!({}), |_, _| {}).unwrap();
        let info = rt.info();
        let (mut socket, _) = connect_async(format!("ws://127.0.0.1:{}", info["port"]))
            .await
            .unwrap();
        socket.send(Message::Text(json!({"v":1,"id":"hello","src":"backend","dst":"main","topic":"bus.hello","kind":"hello","data":{"token":info["token"]}}).to_string().into())).await.unwrap();
        let welcome = socket.next().await.unwrap().unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(welcome.to_text().unwrap()).unwrap()["topic"],
            "bus.welcome"
        );
        let server = tokio::spawn(async move {
            let topic = "ocr.native.result";
            let raw = tokio::time::timeout(Duration::from_secs(3), socket.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            let request: Value = serde_json::from_str(raw.to_text().unwrap()).unwrap();
            assert_eq!(request["topic"], topic);
            assert_eq!(request["data"]["text"], "認識した文章");
            socket.send(Message::Text(json!({"v":1,"id":uuid::Uuid::new_v4().to_string(),"src":"backend","dst":"main","topic":topic,"kind":"response","corr":request["id"],"ok":true,"data":{"status":"accepted"}}).to_string().into())).await.unwrap();
        });
        let ack = request_ocr_backend(
            &rt,
            "ocr.native.result",
            json!({"text":"認識した文章", "ocr_scene":"Muv-Luv EXTRA"}),
            2000,
        )
        .await
        .unwrap();
        assert_eq!(ack["status"], "accepted");
        server.await.unwrap();
        rt.shutdown();
    }

    #[test]
    fn native_ocr_engine_support_check() {
        let cfg = json!({ "ocr1": "oneocr", "ocr2": "glens", "menuAreaOcrEngine": "main" });
        assert!(is_native_ocr_supported(&cfg, false));
        assert!(is_native_ocr_supported(&cfg, true));
        let unsupported = json!({ "ocr1": "tesseract", "ocr2": "glens" });
        assert!(!is_native_ocr_supported(&unsupported, false));
        assert!(is_native_ocr_supported(&unsupported, true));
    }

    #[test]
    fn benchmark_ocr_config_revision_and_backup() {
        let dir = std::env::temp_dir().join(format!("gsm-ocr-bench-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let area_path = dir.join("ocr_config").join("GameA.json");
        let cfg = json!({
            "scene": "GameA",
            "coordinate_system": "percentage",
            "rectangles": (0..12).map(|i| json!({"id": i, "coordinates": [0.1, 0.1, 0.8, 0.2]})).collect::<Vec<_>>(),
        });
        write_json_atomic(&area_path, &cfg).unwrap();

        let rev_start = Instant::now();
        for _ in 0..5_000 {
            let _ = std::hint::black_box(get_ocr_area_revision(&cfg));
        }
        let rev_ms = rev_start.elapsed().as_secs_f64() * 1000.0;

        let backup_start = Instant::now();
        for _ in 0..15 {
            backup_ocr_config(&area_path).unwrap();
        }
        let backup_ms = backup_start.elapsed().as_secs_f64() * 1000.0;
        let backups: Vec<_> = fs::read_dir(dir.join("ocr_config/backup/GameA"))
            .unwrap()
            .flatten()
            .collect();
        assert!(backups.len() <= MAX_AREA_BACKUPS);
        println!(
            "[bench] ocr_coordinator revision_5k_ms={rev_ms:.3} backup_15_rotated_ms={backup_ms:.3}"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn scan_scene_text_prefers_releasable_local_engines_before_screenai() {
        let meiki = json!({ "ocr1": "screenai", "ocr2": "meikiocr" });
        assert_eq!(
            scan_scene_engine_candidates(&meiki, true),
            vec!["meikiocr", "oneocr", "screenai"]
        );

        let mida = json!({ "ocr1": "mida_detector", "ocr2": "mida_vocr" });
        assert_eq!(
            scan_scene_engine_candidates(&mida, true),
            vec!["mida_vocr", "oneocr", "screenai"]
        );

        let cloud_with_oneocr = json!({ "ocr1": "oneocr", "ocr2": "glens" });
        assert_eq!(
            scan_scene_engine_candidates(&cloud_with_oneocr, true),
            vec!["oneocr", "screenai"]
        );

        let cloud_without_oneocr = json!({ "ocr1": "screenai", "ocr2": "glens" });
        assert_eq!(
            scan_scene_engine_candidates(&cloud_without_oneocr, false),
            vec!["screenai"]
        );
        assert_eq!(
            scan_scene_engine_candidates(&cloud_without_oneocr, true),
            vec!["oneocr", "screenai"]
        );
    }

    #[test]
    fn recent_logs_ring_buffer_is_bounded_and_clearable() {
        let coord = OcrCoordinator::default();
        for index in 0..(MAX_RECENT_OCR_LOGS + 10) {
            coord.record_log(format!("[rust:ocr] line {index}"));
        }
        let logs = coord.recent_logs();
        assert_eq!(logs.len(), MAX_RECENT_OCR_LOGS);
        assert_eq!(logs.first().map(String::as_str), Some("[rust:ocr] line 10"));
        assert_eq!(
            logs.last().map(String::as_str),
            Some(format!("[rust:ocr] line {}", MAX_RECENT_OCR_LOGS + 9).as_str())
        );
        coord.clear_logs();
        assert!(coord.recent_logs().is_empty());
    }
}
