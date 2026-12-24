//! Event-driven + adaptive-timer automation coordinator for TextHook/Agent injection,
//! auto/manual OCR lifecycle, Switch emulator game detection, and overlay state sync.

use crate::agent_scripts::{
    extract_title_id, is_switch_emulator_target, resolve_agent_script, ResolveAgentScriptInput,
};
use crate::desktop_services::paths_for;
use crate::obs::Obs;
use crate::ocr_coordinator::{self, OcrCoordinator, OcrRunMode, OcrStartSource};
use crate::process_probe::{
    find_any_primary_pid_by_exes, is_pid_alive, normalize_exe_name, pe_bitness,
    process_executable_path, window_title_for_pid,
};
use crate::settings_tools::{
    find_scene_launch_profile, get_game_exe_path_for_scene, prepare_agent_scripts_dir,
    read_game_settings, read_scene_profiles, resolve_agent_scripts_dir,
    SceneLaunchProfile,
};
use crate::texthook_coordinator::{self, TexthookCoordinator};
use gsm_settings::preferences::Preferences;
use gsm_settings::profiles::Profiles;
use serde_json::{json, Map, Value};
use std::fs;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::Manager;
use tokio::sync::Notify;

const IDLE_POLL_INTERVAL: Duration = Duration::from_millis(5000);
const SWITCH_POLL_INTERVAL: Duration = Duration::from_millis(500);
const CAPTURE_INACTIVITY_THRESHOLD: Duration = Duration::from_secs(180);

const SWITCH_EMULATOR_EXES: &[&str] = &[
    "yuzu.exe",
    "ryujinx.exe",
    "citron.exe",
    "eden.exe",
    "suyu.exe",
    "sudachi.exe",
];

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DesiredOcr {
    None,
    Auto,
    Manual,
    KeepCurrent,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AutomationDecision {
    pub desired_ocr: DesiredOcr,
    pub desired_overlay: Option<bool>,
    pub should_run_texthook: bool,
}

#[derive(Clone, Debug)]
pub struct AutomationEvalInput<'a> {
    pub game_session: &'a Value,
    pub profile: Option<&'a SceneLaunchProfile>,
    pub obs_ocr_scenes: &'a [String],
    pub force_manual_ocr_all_profiles: bool,
    pub ignore_active_scene_for_ocr: bool,
    pub run_manual_ocr_on_startup: bool,
    pub run_overlay_on_startup: bool,
    pub run_overlay_with_active_game: bool,
    pub inactive_for_limit: bool,
    pub ocr_suppressed_for_scene: bool,
    pub ocr_running: bool,
    pub ocr_started_by_auto: bool,
    pub user_ocr_active: bool,
}

/// Evaluate pure OCR, overlay, and TextHook automation decisions for the current tick.
pub fn evaluate_automation_decision(input: &AutomationEvalInput<'_>) -> AutomationDecision {
    let scene_name = input.game_session["scene"].as_str().unwrap_or("");
    let scene_id = input.game_session["scene_id"].as_str().unwrap_or("");
    let has_scene = !scene_name.trim().is_empty() || !scene_id.trim().is_empty();
    let connected = input.game_session["connected"] == true;
    let active = input.game_session["active"].as_bool();

    let desired_overlay = if input.run_overlay_on_startup {
        Some(true)
    } else if connected
        && (input.run_overlay_with_active_game || input.profile.is_some_and(|p| p.launch_overlay))
    {
        // An unavailable sample cannot establish that the game ended.
        active
    } else {
        Some(false)
    };

    let should_run_texthook = connected && has_scene;

    let desired_ocr = if input.user_ocr_active {
        DesiredOcr::KeepCurrent
    } else if connected && has_scene && input.game_session["remote_capture"] == true {
        if input.ocr_suppressed_for_scene { DesiredOcr::None } else { DesiredOcr::Auto }
    } else if input.ignore_active_scene_for_ocr && input.run_manual_ocr_on_startup {
        if input.ocr_suppressed_for_scene {
            DesiredOcr::None
        } else {
            DesiredOcr::Manual
        }
    } else if !connected || !has_scene {
        if input.ocr_running && input.ocr_started_by_auto {
            DesiredOcr::None
        } else {
            DesiredOcr::KeepCurrent
        }
    } else if input.ocr_suppressed_for_scene || (input.inactive_for_limit && active != Some(true)) {
        DesiredOcr::None
    } else {
        let profile_ocr_mode = input.profile.map(|p| p.ocr_mode.as_str()).unwrap_or("none");
        let in_legacy_ocr_scenes = input
            .obs_ocr_scenes
            .iter()
            .any(|s| s.eq_ignore_ascii_case(scene_name));

        if profile_ocr_mode == "none"
            && !in_legacy_ocr_scenes
            && !input.force_manual_ocr_all_profiles
        {
            DesiredOcr::None
        } else if profile_ocr_mode == "manual"
            || (input.force_manual_ocr_all_profiles && profile_ocr_mode != "none")
        {
            DesiredOcr::Manual
        } else if profile_ocr_mode == "auto" || in_legacy_ocr_scenes {
            if input.force_manual_ocr_all_profiles {
                DesiredOcr::Manual
            } else {
                DesiredOcr::Auto
            }
        } else {
            DesiredOcr::None
        }
    };

    AutomationDecision {
        desired_ocr,
        desired_overlay,
        should_run_texthook,
    }
}

#[derive(Default)]
struct AutoLauncherInner {
    started: bool,
    stop_flag: Arc<AtomicBool>,
    last_scene_id: String,
    last_scene_name: String,
    last_foreground_exe: String,
    last_foreground_title: String,
    last_hooked_pid: Option<u32>,
    last_hooked_game_id: String,
    last_hook_error: Option<String>,
    failed_agent_start: Option<Value>,
    texthook_suppressed_scene: Option<String>,
    ocr_suppressed_scene: Option<String>,
    switch_emu_active: bool,
    last_switch_emu: Option<(u32, String)>,
    no_active_game_since: Option<Instant>,
    last_overlay_desired: Option<bool>,
}

impl AutoLauncherInner {
    fn should_attempt_hook(&mut self, agent_start: Option<&Value>) -> bool {
        if self.failed_agent_start.is_some() && self.failed_agent_start.as_ref() == agent_start {
            return false;
        }
        self.failed_agent_start = None;
        true
    }
}

pub struct AutoLauncher {
    inner: Arc<Mutex<AutoLauncherInner>>,
    notify: Arc<Notify>,
}

impl Default for AutoLauncher {
    fn default() -> Self {
        Self {
            inner: Arc::new(Mutex::new(AutoLauncherInner::default())),
            notify: Arc::new(Notify::new()),
        }
    }
}

impl AutoLauncher {
    pub fn start(app: &tauri::AppHandle) {
        let Some(state) = app.try_state::<AutoLauncher>() else {
            return;
        };
        let stop_flag = {
            let mut s = state.inner.lock().unwrap();
            if s.started {
                return;
            }
            s.started = true;
            s.stop_flag = Arc::new(AtomicBool::new(false));
            s.stop_flag.clone()
        };
        let notify = state.notify.clone();
        let app_handle = app.clone();
        tauri::async_runtime::spawn(async move {
            automation_loop(app_handle, stop_flag, notify).await;
        });
    }

    pub fn stop(app: &tauri::AppHandle) {
        let Some(state) = app.try_state::<AutoLauncher>() else {
            return;
        };
        {
            let mut s = state.inner.lock().unwrap();
            s.started = false;
            s.stop_flag.store(true, Ordering::SeqCst);
        }
        state.notify.notify_waiters();
    }

    pub fn wake(&self) {
        self.notify.notify_one();
    }
}

pub fn notify_scene_changed(app: &tauri::AppHandle, scene_id: &str, scene_name: &str) {
    let Some(state) = app.try_state::<AutoLauncher>() else {
        return;
    };
    {
        let mut s = state.inner.lock().unwrap();
        if s.last_scene_name != scene_name {
            if s.ocr_suppressed_scene.as_deref() != Some(scene_name) {
                s.ocr_suppressed_scene = None;
            }
            if s.texthook_suppressed_scene.as_deref() != Some(scene_name) {
                s.texthook_suppressed_scene = None;
            }
            s.last_hooked_pid = None;
            s.last_hooked_game_id.clear();
            s.failed_agent_start = None;
            s.no_active_game_since = None;
        }
        s.last_scene_id = scene_id.to_owned();
        s.last_scene_name = scene_name.to_owned();
    }
    state.wake();
}

pub fn notify_foreground_changed(app: &tauri::AppHandle, exe_name: &str, title: &str) {
    let Some(state) = app.try_state::<AutoLauncher>() else {
        return;
    };
    let changed = {
        let mut s = state.inner.lock().unwrap();
        let diff = !s.last_foreground_exe.eq_ignore_ascii_case(exe_name)
            || s.last_foreground_title != title;
        if diff {
            s.last_foreground_exe = exe_name.to_owned();
            s.last_foreground_title = title.to_owned();
        }
        diff
    };
    if changed {
        state.wake();
    }
}

pub fn notify_signal(app: &tauri::AppHandle) {
    if let Some(state) = app.try_state::<AutoLauncher>() {
        state.wake();
    }
}

pub fn handle_foreground_changed(
    app: &tauri::AppHandle,
    snap: crate::active_game::ForegroundSnapshot,
    _emulator: bool,
) {
    notify_foreground_changed(app, &snap.executable_name, &snap.title);
}

pub fn notify_texthook_user_start(app: &tauri::AppHandle) {
    if let Some(state) = app.try_state::<AutoLauncher>() {
        {
            let mut s = state.inner.lock().unwrap();
            s.texthook_suppressed_scene = None;
            s.failed_agent_start = None;
        }
        state.wake();
    }
}

pub fn notify_texthook_user_stop(app: &tauri::AppHandle) {
    suppress_current_scene_texthook(app);
}

pub async fn sync_process_pausing_for_current_scene(app: &tauri::AppHandle) {
    crate::game_background::refresh_async(app);
    notify_signal(app);
}

pub fn suppress_current_scene_ocr(app: &tauri::AppHandle) {
    let Some(state) = app.try_state::<AutoLauncher>() else {
        return;
    };
    let mut s = state.inner.lock().unwrap();
    if !s.last_scene_name.is_empty() {
        s.ocr_suppressed_scene = Some(s.last_scene_name.clone());
    }
}

pub fn suppress_current_scene_texthook(app: &tauri::AppHandle) {
    let Some(state) = app.try_state::<AutoLauncher>() else {
        return;
    };
    let mut s = state.inner.lock().unwrap();
    if !s.last_scene_name.is_empty() {
        s.texthook_suppressed_scene = Some(s.last_scene_name.clone());
    }
}

fn read_electron_config(app: &tauri::AppHandle) -> Map<String, Value> {
    let paths = paths_for(app);
    fs::read_to_string(paths.active.join("electron/config.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default()
}

fn detect_switch_emu(cached: Option<(u32, String)>) -> Option<(u32, String, Option<String>)> {
    if let Some((pid, exe)) = cached {
        if is_pid_alive(pid) {
            let expected = normalize_exe_name(&exe);
            let same_exe = process_executable_path(pid)
                .and_then(|p| p.file_name().map(|n| normalize_exe_name(&n.to_string_lossy())))
                .is_some_and(|actual| actual.eq_ignore_ascii_case(&expected));
            if same_exe {
                let title = window_title_for_pid(pid);
                return Some((pid, exe, title));
            }
        }
    }
    let (pid, exe) = find_any_primary_pid_by_exes(SWITCH_EMULATOR_EXES)?;
    let title = window_title_for_pid(pid);
    Some((pid, exe, title))
}

async fn sync_overlay_native(app: &tauri::AppHandle, desired: bool) {
    let Some(oh) = app.try_state::<crate::overlay_host::OverlayHost>() else {
        return;
    };
    let _ = oh.auto_overlay_sync(app, desired).await;
}

async fn automation_loop(app: tauri::AppHandle, stop_flag: Arc<AtomicBool>, notify: Arc<Notify>) {
    let mut sessions = app.state::<Obs>().subscribe_game_session();
    loop {
        if stop_flag.load(Ordering::SeqCst) {
            break;
        }
        let session = sessions.borrow_and_update().clone();
        run_automation_tick(&app, &session).await;

        let delay = app
            .try_state::<AutoLauncher>()
            .map(|al| {
                if al.inner.lock().unwrap().switch_emu_active {
                    SWITCH_POLL_INTERVAL
                } else {
                    IDLE_POLL_INTERVAL
                }
            })
            .unwrap_or(IDLE_POLL_INTERVAL);

        tokio::select! {
            _ = sessions.wait_for(|next| {
                ["connected", "scene", "scene_id", "active", "target_pid", "profile", "remote_capture"]
                    .iter().any(|key| next[*key] != session[*key])
            }) => {},
            _ = notify.notified() => {},
            _ = tokio::time::sleep(delay) => {},
        }
    }
}

async fn run_automation_tick(app: &tauri::AppHandle, session: &Value) {
    let Some(al) = app.try_state::<AutoLauncher>() else {
        return;
    };
    let paths = paths_for(app);
    let prefs = Preferences::new(&paths.active);
    let cfg = read_electron_config(app);
    let profiles = read_scene_profiles(&prefs);

    let obs_state = app.try_state::<Obs>();
    let scene_id = session["scene_id"].as_str().unwrap_or("").to_owned();
    let scene_name = session["scene"].as_str().unwrap_or("").to_owned();

    let profile = if !scene_name.is_empty() || !scene_id.is_empty() {
        find_scene_launch_profile(
            &profiles,
            (!scene_id.is_empty()).then_some(scene_id.as_str()),
            Some(scene_name.as_str()),
        )
    } else {
        None
    };

    let cached_switch_emu = al.inner.lock().unwrap().last_switch_emu.clone();
    let switch_running =
        tauri::async_runtime::spawn_blocking(move || detect_switch_emu(cached_switch_emu))
            .await
            .ok()
            .flatten();

    let (inactive_for_limit, ocr_suppressed, texthook_suppressed, prev_overlay) = {
        let mut s = al.inner.lock().unwrap();
        s.last_scene_id = scene_id.clone();
        s.last_scene_name = scene_name.clone();
        s.switch_emu_active = switch_running.is_some();
        s.last_switch_emu = switch_running
            .as_ref()
            .map(|(pid, exe, _)| (*pid, exe.clone()));

        let has_active_capture = session["active"] == true || switch_running.is_some();
        if session["connected"] == true && !has_active_capture {
            if s.no_active_game_since.is_none() {
                s.no_active_game_since = Some(Instant::now());
            }
        } else {
            s.no_active_game_since = None;
        }
        let inactive_for_limit = s
            .no_active_game_since
            .is_some_and(|t| t.elapsed() >= CAPTURE_INACTIVITY_THRESHOLD);
        (
            inactive_for_limit,
            s.ocr_suppressed_scene.as_deref() == Some(scene_name.as_str()),
            s.texthook_suppressed_scene.as_deref() == Some(scene_name.as_str()),
            s.last_overlay_desired,
        )
    };

    let obs_ocr_scenes: Vec<String> = cfg
        .get("obsOcrScenes")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();

    let ocr_coord = app.try_state::<OcrCoordinator>();
    let ocr_running = ocr_coord.as_ref().is_some_and(|c| c.is_running());
    let ocr_source = ocr_coord.as_ref().and_then(|c| c.active_source());
    let ocr_started_by_auto = ocr_source.as_ref() == Some(&OcrStartSource::Auto);
    let user_ocr_active = ocr_running && ocr_source.as_ref() == Some(&OcrStartSource::User);

    let decision = evaluate_automation_decision(&AutomationEvalInput {
        game_session: session,
        profile: profile.as_ref(),
        obs_ocr_scenes: &obs_ocr_scenes,
        force_manual_ocr_all_profiles: cfg
            .get("forceManualOcrAllProfiles")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        ignore_active_scene_for_ocr: cfg
            .get("ignoreActiveSceneForOcr")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        run_manual_ocr_on_startup: cfg
            .get("runManualOCROnStartup")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        run_overlay_on_startup: cfg
            .get("runOverlayOnStartup")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        run_overlay_with_active_game: cfg
            .get("runOverlayWithActiveGame")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        inactive_for_limit,
        ocr_suppressed_for_scene: ocr_suppressed,
        ocr_running,
        ocr_started_by_auto,
        user_ocr_active,
    });

    // 1. Apply Overlay Decision natively in Rust
    if let Some(desired_overlay) = decision.desired_overlay {
        if prev_overlay != Some(desired_overlay) {
            al.inner.lock().unwrap().last_overlay_desired = Some(desired_overlay);
            sync_overlay_native(app, desired_overlay).await;
        }
    }

    // 2. Apply OCR Decision
    match decision.desired_ocr {
        DesiredOcr::None => {
            if ocr_running && ocr_started_by_auto {
                ocr_coordinator::stop_ocr_sync(app, "auto-launcher", Some(&OcrStartSource::Auto));
            }
        }
        DesiredOcr::Auto => {
            let need_start = ocr_coord
                .as_ref()
                .map(|c| {
                    let snap = c.running_snapshot();
                    !snap["isRunning"].as_bool().unwrap_or(false)
                        || snap["mode"].as_str() != Some("auto")
                })
                .unwrap_or(false);
            if need_start {
                let _ =
                    ocr_coordinator::start_ocr(app, OcrStartSource::Auto, OcrRunMode::Auto).await;
            }
        }
        DesiredOcr::Manual => {
            let need_start = ocr_coord
                .as_ref()
                .map(|c| {
                    let snap = c.running_snapshot();
                    !snap["isRunning"].as_bool().unwrap_or(false)
                        || snap["mode"].as_str() != Some("manual")
                })
                .unwrap_or(false);
            if need_start {
                let _ =
                    ocr_coordinator::start_ocr(app, OcrStartSource::Auto, OcrRunMode::Manual).await;
            }
        }
        DesiredOcr::KeepCurrent => {}
    }

    // 3. Apply TextHook / Agent Decision
    if decision.should_run_texthook && !texthook_suppressed {
        run_texthook_automation_step(
            app,
            &prefs,
            &al,
            &obs_state,
            &scene_id,
            &scene_name,
            profile.as_ref(),
        )
        .await;
    } else {
        al.inner.lock().unwrap().failed_agent_start = None;
    }
}

fn saved_hook_engine(saved: &Value) -> Option<&str> {
    if saved["autoHook"] != true {
        return None;
    }
    let has = |key: &str| saved[key].as_str().is_some_and(|s| !s.trim().is_empty());
    match saved["engine"].as_str() {
        Some("agent") if has("agentScriptPath") => Some("agent"),
        Some(engine @ ("luna" | "textractor"))
            if has("hookId") || has("hookFunction") || has("manualHookCode") =>
        {
            Some(engine)
        }
        _ => None,
    }
}

fn configured_hook_engine<'a>(
    profile: Option<&'a SceneLaunchProfile>,
    saved: &'a Value,
) -> Option<&'a str> {
    saved_hook_engine(saved).or_else(|| {
        profile
            .map(|p| p.text_hook_mode.as_str())
            .filter(|mode| matches!(*mode, "agent" | "luna" | "textractor"))
    })
}

fn resolve_hook_target<'a>(
    profiles: &'a Value,
    scene_id: &str,
    capture_exe: &str,
    configured_path: &str,
    find_pid: impl Fn(&str) -> Option<u32>,
) -> Option<(String, u32, &'a Value)> {
    let configured_exe = configured_path.trim().trim_matches('"').rsplit(['/', '\\']).next()?;
    let profile_for = |exe: &str| Profiles::lookup(profiles, exe, Some(scene_id));
    let running = |exe: &str, profile: &'a Value| {
        if exe.is_empty() {
            return None;
        }
        find_pid(exe).map(|pid| (exe.to_owned(), pid, profile))
    };
    // A scene can capture a scaling window while its saved hook belongs to the game.
    let saved = profile_for(configured_exe);
    if saved_hook_engine(saved).is_some() {
        return running(saved["exeName"].as_str()?, saved);
    }
    running(capture_exe, profile_for(capture_exe)).or_else(|| running(configured_exe, saved))
}

fn keep_hook_session(status: &Value, options: &Value, same_game: bool) -> bool {
    status["running"] == true
        && (!matches!(status["source"].as_str(), Some("auto" | "auto-launcher"))
            || (same_game
                && status["pid"] == options["pid"]
                && status["engine"] == options["engine"]
                && (options["engine"] != "agent"
                    || status["agentScriptPath"] == options["agentScriptPath"])))
}

fn script_matches_game(script: &str, game_id: Option<&str>) -> bool {
    let script_id = extract_title_id(None, Some(script), None).0;
    match (script_id.as_deref(), game_id) {
        (Some(expected), Some(actual)) => expected.eq_ignore_ascii_case(actual),
        _ => true,
    }
}

fn auto_agent_start_key(
    options: &Value,
    saved: &Value,
    game_id: Option<&str>,
    scripts_dir: &str,
) -> Option<Value> {
    (options["engine"] == "agent").then(|| {
        json!({
            "launch": options,
            "gameId": game_id,
            "scriptsDirectory": scripts_dir,
            "savedScript": saved["agentScriptPath"],
            "detached": saved["agentDetached"],
        })
    })
}

async fn run_texthook_automation_step(
    app: &tauri::AppHandle,
    prefs: &Preferences,
    al: &AutoLauncher,
    obs_state: &Option<tauri::State<'_, Obs>>,
    scene_id: &str,
    scene_name: &str,
    profile: Option<&SceneLaunchProfile>,
) {
    let paths = paths_for(app);
    let game_settings = read_game_settings(prefs);
    let th_coord = app.try_state::<TexthookCoordinator>();

    let profiles = Profiles::new(&paths.active).list().unwrap_or(Value::Null);
    let capture = match obs_state {
        Some(obs) => obs.capture_identity_for_scene(app, Some(scene_id)).await,
        None => None,
    };
    let capture_exe = capture.as_ref().map_or("", |(_, _, exe)| exe.as_str());
    let configured_path = profile
        .and_then(|p| p.game_executable_path.as_deref())
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| get_game_exe_path_for_scene(prefs, scene_name));
    let Some((exe_name, pid, saved)) =
        resolve_hook_target(&profiles, scene_id, capture_exe, &configured_path, |exe| {
            crate::obs::game_process_id(app, Some(scene_id), exe)
        })
    else {
        al.inner.lock().unwrap().failed_agent_start = None;
        return;
    };
    let Some(engine) = configured_hook_engine(profile, saved) else {
        al.inner.lock().unwrap().failed_agent_start = None;
        return;
    };
    let window_title = window_title_for_pid(pid).unwrap_or_default();

    // Linux resolves the live guest instead of persisting a Wine loader or stale path.
    #[cfg(not(target_os = "linux"))]
    if let Some(exe_path) = process_executable_path(pid) {
        let is_wine_launcher = exe_path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| crate::linux_wine::is_launcher_comm(&n.to_ascii_lowercase()));
        if !is_wine_launcher && get_game_exe_path_for_scene(prefs, scene_name).is_empty() {
            let _ = crate::settings_tools::set_game_exe_path_for_scene(prefs, scene_name, &exe_path.to_string_lossy());
        }
    }

    let (current_switch_id, _is_switch) = extract_title_id(
        None,
        (!window_title.is_empty()).then_some(window_title.as_str()),
        (!exe_name.is_empty()).then_some(exe_name.as_str()),
    );

    let switch_target = is_switch_emulator_target(Some(&exe_name), Some(&window_title));
    let previous_game = al.inner.lock().unwrap().last_hooked_game_id.clone();
    if switch_target && previous_game != current_switch_id.as_deref().unwrap_or("") {
        let owns_old_session = th_coord.as_ref().is_some_and(|c| {
            let status = c.automation_status();
            status["running"] == true
                && status["pid"] == pid
                && matches!(status["source"].as_str(), Some("auto" | "auto-launcher"))
        });
        if owns_old_session {
            let _ = texthook_coordinator::stop_session(app, true).await;
        }
    }
    if switch_target && current_switch_id.is_none() {
        al.inner.lock().unwrap().failed_agent_start = None;
        return;
    }

    #[cfg(target_os = "linux")]
    {
        let body = json!({"scene":scene_name,"target":exe_name});
        let _ = crate::obs::game_pause::linux_request(app,"/linux/set_scene_target_process",&body);
    }

    let mut launch_opts = json!({
        "engine": engine,
        "pid": pid,
        "exeName": exe_name,
        "sceneId": scene_id,
        "source": "auto",
    });

    if engine == "agent" {
        let saved_script = (saved["engine"] == "agent" && saved["autoHook"] == true)
            .then(|| saved["agentScriptPath"].as_str())
            .flatten();
        let script_path = if let Some(path) = saved_script
            .or_else(|| profile.map(|p| p.agent_script_path.as_str()))
            .filter(|p| !p.trim().is_empty())
        {
            path.to_owned()
        } else {
            let active_dir = paths.active.clone();
            let scripts_dir = tauri::async_runtime::spawn_blocking(move || {
                let prefs = Preferences::new(&active_dir);
                prepare_agent_scripts_dir(&prefs, &active_dir, None).dir
            })
            .await
            .unwrap_or_else(|_| resolve_agent_scripts_dir(prefs, &paths.active, None));
            let resolved = resolve_agent_script(&ResolveAgentScriptInput {
                scripts_path: scripts_dir.to_string_lossy().into_owned(),
                scene_name: Some(scene_name.to_owned()),
                window_title: (!window_title.is_empty()).then_some(window_title.clone()),
                process_name: (!exe_name.is_empty()).then_some(exe_name.clone()),
                explicit_game_id: current_switch_id.clone(),
            });
            resolved.path.unwrap_or_default()
        };
        if switch_target
            && (script_path.is_empty()
                || !script_matches_game(&script_path, current_switch_id.as_deref()))
        {
            al.inner.lock().unwrap().failed_agent_start = None;
            return;
        }
        if !script_path.is_empty() {
            launch_opts["agentScriptPath"] = json!(script_path);
        }
        launch_opts["agentPath"] = json!(game_settings.agent_path);
    } else if matches!(engine, "textractor" | "luna") {
        let arch = process_executable_path(pid)
            .map(|p| pe_bitness(&p))
            .unwrap_or("x64");
        launch_opts["arch"] = json!(arch);
    }

    // A failed Agent startup emits a stopped event that wakes this loop immediately.
    // Wait for a different target or configuration, or let the user retry with Start.
    let agent_start = auto_agent_start_key(
        &launch_opts,
        saved,
        current_switch_id.as_deref(),
        &game_settings.agent_scripts_path,
    );
    let same_game = {
        let mut state = al.inner.lock().unwrap();
        if !state.should_attempt_hook(agent_start.as_ref()) {
            return;
        }
        state.last_hooked_game_id == current_switch_id.as_deref().unwrap_or("")
    };
    if th_coord
        .as_ref()
        .is_some_and(|c| keep_hook_session(&c.automation_status(), &launch_opts, same_game))
    {
        return;
    }

    let delay = profile.map_or(0.0, |p| p.launch_delay_seconds);
    if delay > 0.0 {
        tokio::time::sleep(Duration::from_secs_f64(delay.clamp(0.0, 60.0))).await;
    }
    // A delayed launch must not attach after a scene/game switch or manual stop.
    if let Some(obs) = obs_state {
        let current = obs.game_session();
        if current["connected"] != true || current["scene_id"].as_str() != Some(scene_id) {
            return;
        }
    }
    if crate::obs::game_process_id(app, Some(scene_id), &exe_name) != Some(pid) {
        return;
    }
    if current_switch_id.is_some()
        && extract_title_id(None, window_title_for_pid(pid).as_deref(), Some(&exe_name)).0
            != current_switch_id
    {
        return;
    }
    {
        let s = al.inner.lock().unwrap();
        if s.stop_flag.load(Ordering::SeqCst)
            || s.texthook_suppressed_scene.as_deref() == Some(scene_name)
        {
            return;
        }
    }

    match texthook_coordinator::start_session(app, launch_opts, true).await {
        Ok(_) => {
            crate::desktop_log::info(
                app,
                "texthook-coordinator",
                format!("Auto-started {engine} for {scene_name} ({exe_name}, PID {pid})."),
            );
            let mut s = al.inner.lock().unwrap();
            s.last_hooked_pid = Some(pid);
            s.last_hooked_game_id = current_switch_id.unwrap_or_default();
            s.last_hook_error = None;
        }
        Err(error) => {
            let message = format!("Auto hook for {scene_name} ({engine}): {error}");
            let mut s = al.inner.lock().unwrap();
            s.failed_agent_start = agent_start;
            if s.last_hook_error.as_ref() != Some(&message) {
                s.last_hook_error = Some(message.clone());
                drop(s);
                texthook_coordinator::on_texthook_log_error(app, &message);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saved_profiles_enable_all_supported_hooks_without_scene_launchers() {
        let disabled_launcher = sample_profile("none", "manual", false);
        for engine in ["agent", "luna", "textractor"] {
            let saved = json!({"engine":engine, "autoHook":true, "agentScriptPath":"game.js", "hookFunction":"TextOutW"});
            assert_eq!(configured_hook_engine(None, &saved), Some(engine));
            assert_eq!(
                configured_hook_engine(Some(&disabled_launcher), &saved),
                Some(engine)
            );
            let mut disabled = saved.clone();
            disabled["autoHook"] = json!(false);
            assert_eq!(
                configured_hook_engine(Some(&disabled_launcher), &disabled),
                None
            );
        }
        assert_eq!(
            configured_hook_engine(None, &json!({"engine":"agent","autoHook":true})),
            None
        );
    }

    #[test]
    fn scene_hook_waits_for_its_saved_executable_when_capturing_another_window() {
        let saved = json!({"autoHook":true,"exeName":"muvluv16.exe","engine":"agent","agentScriptPath":"muv-luv.js"});
        let profiles = json!({"scene:muv":saved, "muvluv16.exe":saved});
        let capture = "Magpie.exe";
        let both_running = |exe: &str| match exe {
            "muvluv16.exe" => Some(42),
            "Magpie.exe" => Some(17),
            _ => None,
        };
        let game = Some(("muvluv16.exe".to_owned(), 42, &saved));
        assert_eq!(resolve_hook_target(&profiles, "muv", capture, "", both_running), game);
        assert_eq!(
            resolve_hook_target(&profiles, "muv", capture, "", |exe| (exe == capture).then_some(17)),
            None
        );
        let path = r"C:\Games\muvluv16.exe";
        assert_eq!(resolve_hook_target(&profiles, "new", capture, path, both_running), game);
        // Without a saved hook the launcher still uses the capture, then the configured game.
        assert_eq!(
            resolve_hook_target(&Value::Null, "new", capture, path, both_running),
            Some((capture.to_owned(), 17, &Value::Null))
        );
        assert_eq!(
            resolve_hook_target(&Value::Null, "new", "", path, both_running),
            Some(("muvluv16.exe".to_owned(), 42, &Value::Null))
        );
    }

    #[test]
    fn auto_hooks_preserve_manual_sessions_and_refresh_changed_scripts_or_games() {
        let desired = json!({"engine":"agent","pid":123,"agentScriptPath":"next.js"});
        let mut active = json!({"running":true,"source":"user","engine":"luna","pid":99});
        assert!(keep_hook_session(&active, &desired, false));
        active = desired.clone();
        active["running"] = json!(true);
        active["source"] = json!("auto");
        assert!(keep_hook_session(&active, &desired, true));
        assert!(!keep_hook_session(&active, &desired, false));
        active["agentScriptPath"] = json!("old.js");
        assert!(!keep_hook_session(&active, &desired, true));
        assert!(script_matches_game(
            "NS_0100123456789000_Game.js",
            Some("0100123456789000")
        ));
        assert!(!script_matches_game(
            "NS_0100123456789000_Game.js",
            Some("0100999999999000")
        ));
    }

    #[test]
    fn failed_agent_start_waits_for_a_new_target_or_configuration() {
        let options = json!({"engine":"agent","pid":123,"sceneId":"scene","agentScriptPath":"game.js"});
        let key = |opts: &Value, game| auto_agent_start_key(opts, &Value::Null, game, "scripts");
        let failed = key(&options, Some("game"));
        let mut state = AutoLauncherInner::default();
        assert!(state.should_attempt_hook(failed.as_ref()));
        state.failed_agent_start = failed.clone();
        for _ in 0..3 {
            assert!(!state.should_attempt_hook(key(&options, Some("game")).as_ref()));
        }
        for (field, next) in [
            ("pid", json!(124)),
            ("sceneId", json!("other")),
            ("agentScriptPath", json!("other.js")),
            ("engine", json!("luna")),
        ] {
            let mut changed = options.clone();
            changed[field] = next;
            state.failed_agent_start = failed.clone();
            assert!(state.should_attempt_hook(key(&changed, Some("game")).as_ref()));
            assert!(state.should_attempt_hook(failed.as_ref()));
        }
        state.failed_agent_start = failed;
        assert!(state.should_attempt_hook(key(&options, Some("next game")).as_ref()));
    }

    fn sample_profile(text_hook_mode: &str, ocr_mode: &str, overlay: bool) -> SceneLaunchProfile {
        SceneLaunchProfile {
            scene_id: Some("scene-1".into()),
            scene_name: "Steins;Gate".into(),
            text_hook_mode: text_hook_mode.into(),
            ocr_mode: ocr_mode.into(),
            launch_overlay: overlay,
            agent_script_path: String::new(),
            launch_delay_seconds: 0.0,
            game_executable_path: None,
        }
    }

    fn automation_input<'a>(session: &'a Value, profile: &'a SceneLaunchProfile) -> AutomationEvalInput<'a> {
        AutomationEvalInput {
            game_session: session,
            profile: Some(profile),
            obs_ocr_scenes: &[],
            force_manual_ocr_all_profiles: false,
            ignore_active_scene_for_ocr: false,
            run_manual_ocr_on_startup: false,
            run_overlay_on_startup: false,
            run_overlay_with_active_game: false,
            inactive_for_limit: false,
            ocr_suppressed_for_scene: false,
            ocr_running: false,
            ocr_started_by_auto: false,
            user_ocr_active: false,
        }
    }

    #[test]
    fn game_automation_follows_either_capture_session_before_recording_starts() {
        for connection in ["obs-websocket-id", "native-replay"] {
            let session = json!({"connected":true,"connection":connection,"active":true,
                "replay_active":false,"scene_id":"scene-1","scene":"Steins;Gate"});
            for (mode, desired_ocr) in [("manual", DesiredOcr::Manual), ("auto", DesiredOcr::Auto)] {
                let profile = sample_profile("agent", mode, true);
                let input = automation_input(&session, &profile);
                assert_eq!(evaluate_automation_decision(&input), AutomationDecision {
                    desired_ocr, desired_overlay: Some(true), should_run_texthook: true,
                });
            }
            let profile = sample_profile("none", "manual", false);
            let mut input = automation_input(&session, &profile);
            input.run_overlay_with_active_game = true;
            assert_eq!(evaluate_automation_decision(&input).desired_overlay, Some(true));

            input.ocr_suppressed_for_scene = true;
            assert_eq!(evaluate_automation_decision(&input).desired_ocr, DesiredOcr::None);
            input.ocr_suppressed_for_scene = false;
            let mut unknown = session.clone();
            unknown["active"] = Value::Null;
            input.game_session = &unknown;
            assert_eq!(evaluate_automation_decision(&input).desired_overlay, None);

            let mut idle = session.clone();
            idle["active"] = json!(false);
            input.game_session = &idle;
            input.inactive_for_limit = true;
            let decision = evaluate_automation_decision(&input);
            assert_eq!(decision.desired_overlay, Some(false));
            assert_eq!(decision.desired_ocr, DesiredOcr::None);

            let disconnected = json!({"connected":false, "scene":"Steins;Gate"});
            let no_scene = json!({"connected":true});
            input.ocr_running = true;
            input.ocr_started_by_auto = true;
            for ended in [&disconnected, &no_scene] {
                input.game_session = ended;
                input.user_ocr_active = false;
                let decision = evaluate_automation_decision(&input);
                assert!(!decision.should_run_texthook);
                assert_eq!(decision.desired_ocr, DesiredOcr::None);
                input.user_ocr_active = true;
                assert_eq!(evaluate_automation_decision(&input).desired_ocr, DesiredOcr::KeepCurrent);
            }
        }
    }

    #[test]
    fn benchmark_automation_decision_50k_evals() {
        let p = sample_profile("agent", "auto", true);
        let session = json!({"connected":true,"active":true,"scene_id":"s1","scene":"Steins;Gate"});
        let scenes = vec!["SceneA".to_owned(), "Steins;Gate".to_owned()];
        let input = AutomationEvalInput {
            obs_ocr_scenes: &scenes,
            run_overlay_with_active_game: true,
            ocr_running: true,
            ocr_started_by_auto: true,
            ..automation_input(&session, &p)
        };
        let t0 = Instant::now();
        for _ in 0..50_000 {
            let _ = std::hint::black_box(evaluate_automation_decision(&input));
        }
        let elapsed = t0.elapsed();
        println!(
            "[bench] auto_launcher decision_50k total_ms={:.3} ns_per_eval={:.1}",
            elapsed.as_secs_f64() * 1000.0,
            elapsed.as_nanos() as f64 / 50_000.0
        );
    }
}
