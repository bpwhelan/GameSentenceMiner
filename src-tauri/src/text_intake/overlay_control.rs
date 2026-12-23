use crate::{
    mining::{MiningService, ProfileSnapshot},
    obs::Obs,
    overlay_settings::GSM_OWNED_OVERLAY_FIELD_MAP,
    settings::Settings,
};
use serde_json::{json, Map, Value};
use std::{path::Path, sync::Arc, time::SystemTime};
use tauri::{AppHandle, Manager};

fn active(doc: &Value) -> &Value {
    let name = doc["current_profile"].as_str().unwrap_or("Default");
    doc["configs"]
        .get(name)
        .or_else(|| doc["configs"].get("Default"))
        .unwrap_or(doc)
}

fn settings(doc: &Value) -> &Value {
    active(doc)
        .get("overlay")
        .filter(|v| v.is_object())
        .unwrap_or(&doc["overlay"])
}

fn profiles(doc: &Value) -> Value {
    let rows: Vec<_> = doc["configs"].as_object().into_iter().flatten().map(|(name, profile)| {
        json!({"name":name,"scenes":profile["scenes"].as_array().cloned().unwrap_or_default()})
    }).collect();
    json!({"type":"gsm-profile-state-updated","currentProfileName":doc["current_profile"].as_str().unwrap_or("Default"),"profiles":rows})
}

fn monitor_bounds(monitor: &tauri::Monitor) -> Value {
    let p = monitor.position();
    let s = monitor.size();
    json!({"left":p.x, "top":p.y, "width":s.width, "height":s.height})
}

fn monitors(app: &AppHandle) -> Vec<Value> {
    app.available_monitors().unwrap_or_default().iter().map(monitor_bounds).collect()
}

fn public_settings(overlay: &Value, screens: &[Value]) -> Value {
    let fields: Map<_, _> = GSM_OWNED_OVERLAY_FIELD_MAP
        .iter()
        .filter_map(|(field, key)| Some((key.to_string(), overlay.get(*field)?.clone())))
        .collect();
    let displays: Vec<_> = screens
        .iter()
        .enumerate()
        .map(|(i, m)| {
            format!(
                "Monitor {}: left: {}, top: {}, width: {}, height: {}",
                i + 1,
                m["left"],
                m["top"],
                m["width"],
                m["height"]
            )
        })
        .collect();
    json!({"type":"gsm-overlay-config-updated","settings":fields,"monitors":displays})
}

fn coerce(field: &str, raw: &Value) -> Option<Value> {
    let string = raw.as_str().unwrap_or("").trim();
    Some(match field {
        "monitor_to_capture" => {
            json!(raw.as_i64().or_else(|| string.parse().ok())?)
        }
        "base_scale" => {
            let scale = raw.as_f64().or_else(|| string.parse().ok())?;
            if !(0.25..=1.).contains(&scale) {
                return None;
            }
            json!(scale)
        }
        "periodic_interval" | "periodic_ratio" => {
            let value = raw
                .as_f64()
                .or_else(|| string.parse().ok())
                .filter(|v| v.is_finite())?;
            json!(value)
        }
        "engine_v2" => match string.to_ascii_lowercase().as_str() {
            "oneocr" => json!("oneocr"),
            "meikiocr" => json!("meikiocr"),
            "screenai" => json!("screenai"),
            "mida_vocr" | "vitaocr" => json!("mida_vocr"),
            _ => return None,
        },
        "monitor_to_capture_id" | "manual_mode_desktop_background" => {
            json!(raw.as_str().or_else(|| raw.is_null().then_some(""))?)
        }
        _ => json!(match raw {
            Value::String(_) => matches!(
                string.to_ascii_lowercase().as_str(),
                "yes" | "true" | "1" | "on"
            ),
            Value::Bool(b) => *b,
            Value::Number(n) => n.as_f64()? != 0.,
            Value::Null => false,
            _ => return None,
        }),
    })
}

fn monitor_id(m: &Value) -> String {
    format!(
        "bounds:{}:{}:{}:{}",
        m["left"], m["top"], m["width"], m["height"]
    )
}

fn set_monitor(overlay: &mut Value, index: usize, bounds: &Value) {
    overlay["monitor_to_capture"] = json!(index);
    overlay["monitor_to_capture_id"] = json!(monitor_id(bounds));
    overlay["monitor_to_capture_bounds"] = bounds.clone();
}

fn store_overlay(doc: &mut Value, overlay: &Value) {
    let name = doc["current_profile"].as_str().unwrap_or("Default").to_owned();
    if doc["configs"][&name].is_object() {
        doc["configs"][&name]["overlay"] = overlay.clone();
    }
    doc["overlay"] = overlay.clone();
}

#[cfg(windows)]
fn sync_game_monitor(
    path: &Path,
    overlay: &Value,
    index: Option<usize>,
    bounds: &Value,
) -> Result<bool, String> {
    let Some(index) = index else { return Ok(false) };
    if overlay["monitor_to_capture"].as_u64() == Some(index as u64)
        && overlay["monitor_to_capture_bounds"] == *bounds
        && overlay["monitor_to_capture_id"] == monitor_id(bounds)
    {
        return Ok(false);
    }
    gsm_settings::mining_scopes::update(path, |doc| {
        let mut current = settings(doc).clone();
        set_monitor(&mut current, index, bounds);
        store_overlay(doc, &current);
        Ok(true)
    })
}

#[cfg(windows)]
fn should_sync_session_monitor(session: &Value) -> bool {
    session["window_state"]["window_moving"] != true
}

#[cfg(windows)]
pub(crate) fn persist_settled_game_monitor(
    app: &AppHandle,
    index: usize,
    bounds: &Value,
) -> Result<bool, String> {
    let base = &app.state::<Settings>().paths.active;
    let mining = app.state::<Arc<MiningService>>();
    let snapshot = mining.load_snapshot()?;
    sync_game_monitor(
        &base.join("config.json"),
        settings(&snapshot.document),
        Some(index),
        bounds,
    )
}

fn update_settings(app: &AppHandle, request: &Value, screens: &[Value]) -> Result<Value, String> {
    let path = app.state::<Settings>().paths.active.join("config.json");
    let mut fields = request["settings"].as_object().cloned().unwrap_or_default();
    if let Some(key) = request["key"].as_str() {
        fields.insert(key.to_owned(), request["value"].clone());
    }
    let mut rejected = Vec::new();
    let result = gsm_settings::mining_scopes::update(&path, |doc| {
        let mut overlay = settings(doc).clone();
        let mut applied = false;
        let mut resolve_monitor = false;
        let mut prefer_index = false;
        for (key, raw) in fields {
            let field = GSM_OWNED_OVERLAY_FIELD_MAP
                .iter()
                .find(|(f, k)| *f == key || *k == key)
                .map(|(f, _)| *f);
            match field.and_then(|f| coerce(f, &raw).map(|v| (f, v))) {
                Some((f, v)) => {
                    resolve_monitor |= matches!(f, "monitor_to_capture" | "monitor_to_capture_id");
                    prefer_index |= f == "monitor_to_capture";
                    overlay[f] = v;
                    applied = true;
                }
                None => rejected.push(key),
            }
        }
        if !applied && rejected.is_empty() {
            rejected.push("No supported settings were supplied".into());
        }
        if resolve_monitor && !screens.is_empty() {
            let index = (!prefer_index)
                .then(|| {
                    screens
                        .iter()
                        .position(|m| overlay["monitor_to_capture_id"] == monitor_id(m))
                })
                .flatten()
                .or_else(|| {
                    overlay["monitor_to_capture"]
                        .as_u64()
                        .and_then(|v| usize::try_from(v).ok())
                })
                .filter(|i| *i < screens.len())
                .unwrap_or(0);
            set_monitor(&mut overlay, index, &screens[index]);
        }
        if applied && overlay != *settings(doc) {
            store_overlay(doc, &overlay);
        }
        Ok(public_settings(&overlay, screens))
    })?;
    app.state::<Obs>().refresh_session();
    let mut response = result;
    if let Some(id) = request.get("request_id") {
        response["request_id"] = id.clone();
        response["success"] = json!(rejected.is_empty());
        if !rejected.is_empty() {
            response["error"] = json!(format!("Rejected settings: {}", rejected.join(", ")));
        }
    }
    Ok(response)
}

type FileStamp = Option<(u64, SystemTime)>;
fn stamp(path: &Path) -> FileStamp {
    let m = std::fs::metadata(path).ok()?;
    Some((m.len(), m.modified().ok()?))
}

#[derive(Default)]
pub(crate) struct CaptureConfig {
    #[cfg(target_os = "linux")]
    window_focus: gsm_capture::linux::WindowFocus,
    profile: Option<Arc<ProfileSnapshot>>,
    target: Value,
    files: [FileStamp; 1],
}

#[cfg(target_os = "linux")]
fn linux_overlay_target(
    app: &AppHandle,
    session: &Value,
    profile: &Value,
    mut target: Value,
) -> Value {
    if session["remote_capture"] == true
        || !target["target_id"].is_null()
        || profile["advanced"]["screenshot_capture_backend_v2"] == "obs"
        || !matches!(
            session["input_kind"].as_str(),
            Some("pipewire-screen-capture-source" | "pipewire-window-capture-source")
        )
    {
        return target;
    }
    // The portal doesn't expose its selected XID. Use the attached game only
    // for its own scene, and only if it has one unambiguous client window.
    let (_, pid, hook_scene) = app
        .state::<crate::texthook_coordinator::TexthookCoordinator>()
        .active_identity();
    let Some(pid) = pid.filter(|_| {
        hook_scene
            .as_deref()
            .is_some_and(|id| !id.is_empty() && session["scene_id"] == id)
    }) else {
        return target;
    };
    if let Some(id) = gsm_capture::linux::game_window(pid) {
        target["target_id"] = json!(id);
        target["target_pid"] = json!(pid);
        target["hook_window"] = json!(true);
        target["capture_kind"] = json!("window");
        target["available"] = json!(true);
    }
    target
}

impl CaptureConfig {
    pub(crate) fn refresh(&mut self, app: &AppHandle) -> Result<Vec<Value>, String> {
        let base = &app.state::<Settings>().paths.active;
        let mining = app.state::<Arc<MiningService>>();
        let snapshot = mining.load_snapshot()?;
        let session = app.state::<Obs>().game_session();
        #[cfg(windows)]
        let snapshot = if should_sync_session_monitor(&session) {
            // The sampler omits the monitor for a minimized or closed game.
            // A hotplug can reach it before the host refreshes its display list.
            let bounds = &session["window_state"]["overlay_monitor_bounds"];
            let index = app.state::<crate::overlay_host::OverlayHost>().monitor_index_for_bounds(bounds);
            if sync_game_monitor(&base.join("config.json"), settings(&snapshot.document), index, bounds)? {
                mining.load_snapshot()?
            } else {
                snapshot
            }
        } else {
            snapshot
        };
        let scene = session["scene"].as_str().unwrap_or("");
        let source = session["source_name"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or(scene);
        let fallback = session["obs_fallback_available"] == true;
        let target = json!({"scene":scene,"target_id":session["target_id"],"target_pid":session["target_pid"],"source_name":source,
            "obs_source":crate::obs::window_frame_source(&session),
            "browser_source":session["browser_source"] == true,
            "capture_kind":if fallback { json!("obs") } else { session["capture_kind"].clone() },
            "available":crate::obs::desktop_overlay_available(&session)});
        #[cfg(target_os = "linux")]
        let target = {
            let mut target = linux_overlay_target(app, &session, active(&snapshot.document), target);
            let host = app.state::<crate::overlay_host::OverlayHost>();
            if host.linux_automatic_enabled() {
                let focused = target["target_id"].as_u64()
                    .and_then(|id| u32::try_from(id).ok())
                    .and_then(|id| self.window_focus.sample(id));
                host.update_linux_game_focus(app, focused);
            }
            let displays: Vec<_> = app.available_monitors().unwrap_or_default().iter()
                .map(|m| (monitor_bounds(m), m.scale_factor())).collect();
            let overlay = settings(&snapshot.document);
            let selected = displays.iter().find(|(bounds, _)| overlay["monitor_to_capture_id"] == monitor_id(bounds))
                .or_else(|| displays.get(overlay["monitor_to_capture"].as_u64().unwrap_or(0) as usize))
                .or_else(|| displays.first());
            target["display_bounds"] = json!(selected.map(|(bounds, _)| bounds));
            // Changes elsewhere in the layout can shift XWayland's root origin.
            target["display_layout"] = json!(displays);
            target
        };
        let name = crate::ocr_coordinator::sanitize_ocr_filename(scene);
        let dir = base.join("ocr_config");
        let area_file = dir.join(format!("{name}_overlay.json"));
        let files = [stamp(&area_file)];
        let profile_changed = self
            .profile
            .as_ref()
            .is_none_or(|old| !Arc::ptr_eq(old, &snapshot));
        if !profile_changed && self.target == target && self.files == files {
            return Ok(Vec::new());
        }
        let doc = &snapshot.document;
        let profile = active(doc);
        let overlay = settings(doc);
        let mut config = target.clone();
        let areas = gsm_settings::read_object(&area_file).unwrap_or_else(|error| {
            crate::desktop_log::warn(app, "overlay", error);
            Value::Null
        });
        config["settings"] = overlay.clone();
        #[cfg(target_os = "linux")]
        if config["target_id"].is_u64() {
            // X11 windows use root pixels, which can differ from Tauri monitor
            // coordinates on scaled Wayland displays. Resolve XRandR once per
            // layout/configuration change, away from the OCR frame path.
            config["display_bounds"] = Value::Null;
            if let Ok([left, top, width, height]) = gsm_capture::monitor_projection(&config) {
                config["display_bounds"] = json!({"left":left, "top":top, "width":width, "height":height});
            }
        }
        if overlay["use_overlay_area_config"] == true {
            config["areas"] = areas;
        }
        if profile["advanced"]["screenshot_capture_backend_v2"] == "obs" {
            config["capture_kind"] = json!("obs");
        }
        config["language"] = profile["general"]["target_language"].clone();
        config["profile"] = json!(base);
        let mut updates = Vec::new();
        if profile_changed {
            updates.push(profiles(doc));
            updates.push(public_settings(overlay, &monitors(app)));
        }
        updates.push(json!({"type":"native-overlay-command","action":"configure","config":config}));
        self.profile = Some(snapshot);
        self.target = target;
        self.files = files;
        Ok(updates)
    }
}

pub(super) async fn request(app: &AppHandle, kind: &str, frame: &str) -> bool {
    use crate::gui_dialog::{open, Dialog};
    let intake = app.state::<super::Intake>();
    match kind {
        "process-pause-request" => {
            let Ok(req) = serde_json::from_str::<Value>(frame) else { return false };
            if !matches!(req["action"].as_str(), Some("pause" | "resume")) {
                return false;
            }
            let source = req["source"].as_str().unwrap_or("");
            if !matches!(
                source,
                "manual_hotkey"
                    | "texthooker_hotkey"
                    | "gamepad_navigation"
                    | "gamepad_manual_pause"
            ) {
                return false;
            }
            if let Err(e) = app.state::<crate::obs::game_pause::GamePause>().request(
                app,
                source,
                req["action"].as_str().unwrap_or(""),
            ) {
                crate::desktop_log::warn(app, "game pause", e);
                return false;
            }
        }
        "get-live-stats-today" => {
            let Ok(_query) = intake.today_stats.try_lock() else { return true };
            let request: Value = serde_json::from_str(frame).unwrap_or(Value::Null);
            let reason = request["reason"].as_str().unwrap_or("refresh");
            let scene = app.state::<Obs>().current_scene_name();
            let (live, mut frame, now_monotonic) = {
                let mut session = intake.state.lock().unwrap();
                let paused = session.policy.paused;
                let now_monotonic = session.monotonic_seconds();
                (
                    session.projection.live.today(),
                    session.projection.payload(reason, paused, now_monotonic),
                    now_monotonic,
                )
            };
            let at = chrono::Local::now();
            let game = scene.clone();
            let handle = app.clone();
            let result = tauri::async_runtime::spawn_blocking(move || {
                let config = handle.state::<Arc<MiningService>>().load_snapshot()?;
                let db = handle.state::<Settings>().paths.active.join("gsm.db");
                live.restore(
                    &handle.state::<Arc<gsm_history::History>>(),
                    &db,
                    &game,
                    at,
                    Some(now_monotonic),
                    &config.document["stats"],
                )
                .map_err(|e| e.to_string())
            }).await;
            match result {
                Ok(Ok(Value::Object(daily))) => {
                    if app.state::<Obs>().current_scene_name() == scene {
                        let obj = frame.as_object_mut().unwrap();
                        obj.remove("session_elapsed_seconds");
                        obj.extend(daily);
                        intake.overlay_event(frame);
                    }
                }
                failure => {
                    crate::desktop_log::warn(app, "overlay", format!("Could not read today's stats: {failure:?}"));
                    return false;
                }
            }
        }
        "get-gsm-profile-state" | "get-gsm-overlay-config" | "set-gsm-overlay-config" => {
            let Ok(req) = serde_json::from_str::<Value>(frame) else { return false };
            let handle = app.clone();
            let result = tauri::async_runtime::spawn_blocking(move || {
                let doc = handle.state::<Arc<MiningService>>().load_snapshot()?;
                match req["type"].as_str() {
                    Some("get-gsm-profile-state") => Ok(profiles(&doc.document)),
                    Some("get-gsm-overlay-config") => {
                        Ok(public_settings(settings(&doc.document), &monitors(&handle)))
                    }
                    _ => update_settings(&handle, &req, &monitors(&handle)),
                }
            })
            .await;
            match result {
                Ok(Ok(event)) => intake.overlay_event(event),
                Ok(Err(e)) => {
                    crate::desktop_log::warn(app, "overlay", e);
                    return false;
                }
                Err(_) => return false,
            }
        }
        "manual-overlay-scan-request" | "manual-mode-background-request" => {
            let action = if kind == "manual-overlay-scan-request" {
                "scan"
            } else {
                "background"
            };
            intake.overlay_event(json!({"type":"native-overlay-command","action":action,"manual":true,"source":"hotkey","retries":0}));
        }
        "select-ocr-area" => crate::ocr_coordinator::desktop_selector::open_overlay(app),
        "open-gsm-settings" => {
            let Ok(req) = serde_json::from_str::<Value>(frame) else { return false };
            let handle = app.clone();
            let dialog = Dialog::Settings {
                root_tab_key: req["root_tab_key"].as_str().unwrap_or("profiles").into(),
                subtab_key: req["subtab_key"].as_str().unwrap_or("").into(),
            };
            tauri::async_runtime::spawn(async move {
                if let Err(e) = open(&handle, dialog).await {
                    crate::desktop_log::warn(&handle, "overlay", e);
                }
            });
        }
        _ => return false,
    }
    true
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn game_monitor_repairs_stale_bounds_and_reordered_indices_only_on_change() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let bounds = json!({"left":-1920,"top":164,"width":1920,"height":1080});
        let initial = json!({"monitor_to_capture":1,"engine_v2":"oneocr"});
        let mut doc = json!({"current_profile":"Default","configs":{"Default":{}}});
        store_overlay(&mut doc, &initial);
        gsm_settings::write_atomic(&path, &doc).unwrap();
        for index in [1, 0] {
            let overlay = settings(&doc);
            assert!(sync_game_monitor(&path, overlay, Some(index), &bounds).unwrap());
            doc = gsm_settings::read_object(&path).unwrap();
            let overlay = settings(&doc);
            assert_eq!(*overlay, doc["overlay"]);
            assert_eq!(overlay["monitor_to_capture"], index);
            assert_eq!(overlay["monitor_to_capture_bounds"], bounds);
            assert_eq!(overlay["monitor_to_capture_id"], "bounds:-1920:164:1920:1080");
            assert_eq!(overlay["engine_v2"], "oneocr");
            // Neither an unchanged game nor an unmatched display needs a disk access.
            let missing = dir.path().join("missing.json");
            assert!(!sync_game_monitor(&missing, overlay, Some(index), &bounds).unwrap());
            assert!(!sync_game_monitor(&missing, overlay, None, &Value::Null).unwrap());
        }
    }

    #[test]
    fn monitor_sync_waits_for_window_move_to_settle() {
        assert!(!should_sync_session_monitor(&json!({
            "window_state": { "window_moving": true }
        })));
        assert!(should_sync_session_monitor(&json!({
            "window_state": { "window_moving": false }
        })));
        assert!(should_sync_session_monitor(&json!({
            "window_state": {}
        })));
    }
}
