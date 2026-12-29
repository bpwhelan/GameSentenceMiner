mod portal;

use super::{
    config::Paths, native_games as games, native_worker::Worker, policy, session::SceneOutputProbe,
    text, Obs,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use gsm_settings::preferences::Preferences;
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{atomic::Ordering, Arc, Mutex},
    time::Instant,
};
use tauri::{AppHandle, Manager};
use tokio::sync::Mutex as AsyncMutex;

// Keep the original preference key so existing recorder selections survive upgrades.
const PREFERENCE: &str = "experimentalNativeReplay";
pub(super) const DEFAULT_ENABLED: bool = cfg!(windows);

fn allows_crop_suggestion(target: &Value) -> bool {
    target["crop"].is_null() || target["crop_auto"] == true
}

#[cfg(windows)]
fn direct_wgc_for_ocr(source: &str, status: &Value, presentation: Option<&Value>) -> bool {
    // A Magpie presentation carries the game's recording ID but a different texture.
    let gpu_recording = presentation.is_none()
        && status["running"] == true
        && status["source_id"] == source
        && status["video_transport"] == "d3d11-nvenc";
    !gpu_recording && (source.starts_with("windows:window:") || source.starts_with("windows:display:"))
}

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Stop {
    Manual,
    Managed,
    Switch,
}

pub(super) fn preference(base: &Path) -> Result<bool, String> {
    Ok(Preferences::new(base)
        .get(PREFERENCE)?
        .and_then(|value| value.as_bool())
        .unwrap_or(DEFAULT_ENABLED))
}

pub(super) fn save_preference(base: &Path, enabled: bool) -> Result<(), String> {
    Preferences::new(base).patch(&json!({(PREFERENCE):enabled}))?;
    Ok(())
}

#[derive(Default)]
pub(super) struct Native {
    runtime: AsyncMutex<Runtime>,
    // Published snapshots never wait behind source pickers, encoding or shutdown.
    view: Mutex<Value>,
    // Recently manually saved replay paths authorized for shell open/reveal.
    saved_replays: Mutex<Vec<PathBuf>>,
}

const MAX_SAVED_REPLAYS: usize = 32;

fn record_saved_replay(saved: &mut Vec<PathBuf>, path: PathBuf) {
    saved.retain(|existing| existing != &path);
    saved.push(path);
    if saved.len() > MAX_SAVED_REPLAYS {
        let excess = saved.len() - MAX_SAVED_REPLAYS;
        saved.drain(..excess);
    }
}

fn resolve_saved_replay(saved: &[PathBuf], requested: &str) -> Result<PathBuf, String> {
    let requested = requested.trim();
    if requested.is_empty() {
        return Err("Missing saved replay path".into());
    }
    let requested_path = Path::new(requested);
    let matched = saved
        .iter()
        .rev()
        .find(|candidate| {
            candidate.as_path() == requested_path
                || super::process::same_path(candidate, requested_path)
        })
        .cloned()
        .ok_or_else(|| "That file is not a recently saved replay".to_owned())?;
    if !matched.is_file() {
        return Err("The saved replay file could not be found".into());
    }
    Ok(matched)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct NativeRecordingParams {
    fps: u32,
    max_height: u64,
    crf: u64,
    audio: bool,
    replay_seconds: u64,
    longplay: bool,
}

impl NativeRecordingParams {
    fn from_profile(profile: &Value) -> Self {
        let settings = &profile["obs"];
        let capture = &profile["native_capture"];
        Self {
            fps: gsm_settings::mining_scopes::effective_native_capture_fps(profile),
            max_height: capture["max_height"].as_u64().unwrap_or(0),
            crf: capture["crf"].as_u64().unwrap_or(23),
            audio: capture["audio"] != false,
            replay_seconds: settings["replay_buffer_duration_seconds"]
                .as_u64()
                .unwrap_or(300)
                .clamp(1, 3600),
            longplay: profile["features"]["generate_longplay"] == true,
        }
    }
}

#[derive(Default)]
struct Runtime {
    worker: Option<Worker>,
    // Keep the live recorder and its restore token intact until the editor commits.
    picker: Option<Worker>,
    picker_revision: u64,
    portal: portal::Portal,
    archives: tokio::task::JoinSet<()>,
    library: Option<Value>,
    collection_revision: Option<(PathBuf, Option<std::time::SystemTime>)>,
    source: Value,
    remote_game: Option<(Value, bool)>,
    output: Option<bool>,
    output_probe: SceneOutputProbe,
    presentation: Option<Value>,
    recording_profile: Option<(String, NativeRecordingParams)>,
    policy: policy::ReplayPolicy,
    status: Value,
    error: Option<String>,
}

fn worker_path(app: &AppHandle) -> Result<PathBuf, String> {
    let name = if cfg!(windows) {
        "gsm-replay.exe"
    } else {
        "gsm-replay"
    };
    if crate::LOCAL_BUILD || cfg!(target_os = "macos") {
        let exe = std::env::current_exe().map_err(super::err)?;
        #[cfg(all(windows, any(debug_assertions, feature = "local-build")))]
        return crate::dev_launch::helper_path(&exe, name);
        #[cfg(not(all(windows, any(debug_assertions, feature = "local-build"))))]
        return Ok(exe.with_file_name(name));
    }
    Ok(app
        .state::<crate::desktop_state::DesktopState>()
        .app_root
        .join("native")
        .join(name))
}

impl Runtime {
    fn frame_source(&self, scene: Option<&str>) -> Result<(&Worker, &str), String> {
        if scene.is_some_and(|s| s != text(self.target(), "name")) {
            return Err("The capture target changed".into());
        }
        let worker = self.worker.as_ref().ok_or("Choose a capture window")?;
        let id = self.source["id"]
            .as_str()
            .ok_or("Choose a capture window")?;
        Ok((worker, id))
    }

    fn running(&self) -> bool {
        self.status["running"] == true
    }

    fn needs_share(&self) -> bool {
        self.portal.system_picker && !self.running() && self.source.is_null()
            && self.target()["match"].is_object() && self.target()["needs_selection"] != true
    }

    fn clear_source(&mut self) {
        self.source = Value::Null;
        self.output = None;
        self.output_probe = SceneOutputProbe::default();
    }

    async fn sample_source(
        &mut self,
        app: &AppHandle,
        selected: Option<Value>,
    ) -> Result<(), String> {
        let source = if let Some(source) = selected {
            Some(source)
        } else if self.target()["match"].is_object() {
            let mut catalog = self.worker(app)?.call("sources", Value::Null).await?;
            self.portal.system_picker = catalog["capabilities"]["system_picker_required"] == true;
            let sources = catalog["sources"]
                .as_array_mut()
                .ok_or("Missing native capture sources")?;
            #[cfg(windows)]
            if !sources.iter().any(|source| source["id"] == self.source["id"]) {
                if let Some(window) = games::retained_window(&self.source) {
                    sources.push(window);
                }
            }
            // Keep polling the recorded window even if its caption changes mid-game.
            sources
                .iter()
                .find(|s| self.running() && s["id"] == self.status["source_id"])
                .or_else(|| self.portal.resolve(self.target(), sources))
                .cloned()
        } else {
            None
        };
        let source = source.unwrap_or_default();
        if self.source["id"] != source["id"] {
            self.output_probe = SceneOutputProbe::default();
        }
        self.source = source;
        if self.portal.system_picker && self.source.is_object() {
            // A later close or revocation must not open another picker on a polling tick.
            self.portal.suppress();
        }
        self.output = if self.source.is_null()
            || (self.status["source_lost"] == true && self.source["id"] == self.status["source_id"])
        {
            Some(false)
        } else if self.source["kind"] == "window" {
            Some(true)
        } else {
            if self.output_probe.due(Instant::now()) {
                let params =
                    json!({"source_id":self.source["id"],"crop":self.target()["crop"],"edge":192});
                let frame = self.worker(app)?.call("screenshot", params).await?;
                self.output_probe
                    .record(super::session::nonblank(&frame["image"]), Instant::now());
            }
            self.output_probe.active
        };
        Ok(())
    }

    fn library(&mut self, paths: &Paths) -> Result<&Value, String> {
        if self.library.is_none() {
            self.library = Some(games::load(paths)?);
        }
        Ok(self.library.as_ref().unwrap())
    }

    fn commit(&mut self, paths: &Paths, data: Value) -> Result<(), String> {
        games::store(&paths.base, &data)?;
        self.library = Some(data);
        Ok(())
    }

    async fn finish_archive(
        &mut self,
        app: &AppHandle,
        directory: PathBuf,
        recover: bool,
    ) -> Result<(), String> {
        while self.archives.try_join_next().is_some() {}
        if self.archives.len() >= 2 {
            self.archives.join_next().await;
        }
        let worker = self.worker(app)?;
        let app = app.clone();
        self.archives.spawn(async move {
            if let Err(e) = worker
                .call(
                    "finish_longplay",
                    json!({"directory":directory,"ffmpeg":ffmpeg(&app),"recover":recover}),
                )
                .await
            {
                crate::desktop_log::warn(
                    &app,
                    "capture",
                    format!(
                        "Could not finalize longplay at {}: {e}",
                        directory.display()
                    ),
                );
            }
        });
        Ok(())
    }

    async fn recover_archives(&mut self, app: &AppHandle, paths: &Paths) -> Result<(), String> {
        if !paths.recordings.is_dir() {
            return Ok(());
        }
        for entry in std::fs::read_dir(&paths.recordings).map_err(super::err)? {
            let entry = entry.map_err(super::err)?;
            if entry.file_type().map_err(super::err)?.is_dir()
                && entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".gsm-longplay-")
                && self.status["longplay"]["directory"].as_str().map(Path::new)
                    != Some(entry.path().as_path())
                && entry.path().join("manifest.json").is_file()
            {
                self.finish_archive(app, entry.path(), true).await?;
            }
        }
        Ok(())
    }

    fn worker(&mut self, app: &AppHandle) -> Result<Worker, String> {
        if self.worker.as_ref().is_none_or(Worker::closed) {
            self.worker = Some(Worker::start(&worker_path(app)?)?);
            self.portal.new_worker();
        }
        Ok(self.worker.clone().unwrap())
    }

    fn picker_worker(&mut self, app: &AppHandle) -> Result<Worker, String> {
        match self.picker.clone() {
            Some(worker) => Ok(worker),
            None => self.worker(app),
        }
    }

    fn target(&self) -> &Value {
        self.remote_game.as_ref().map(|(game, _)| game)
            .or_else(|| self.library.as_ref().and_then(games::selected))
            .unwrap_or(&Value::Null)
    }

    async fn preview_source(&mut self, app: &AppHandle, game: &Value) -> Result<String, String> {
        if !game.is_string() || self.target()["id"] != *game {
            return Err("The selected game changed".into());
        }
        if self.running() {
            if let Some(id) = self.status["source_id"].as_str() {
                return Ok(id.to_owned());
            }
        }
        let catalog = self.worker(app)?.call("sources", Value::Null).await?;
        catalog["sources"]
            .as_array()
            .and_then(|sources| self.portal.resolve(self.target(), sources))
            .and_then(|source| source["id"].as_str())
            .map(str::to_owned)
            .ok_or_else(|| "The selected game's capture window is unavailable".into())
    }
}

fn ffmpeg(app: &AppHandle) -> PathBuf {
    gsm_mining::config::resolve_media_tool(
        "ffmpeg",
        Some(&app.state::<crate::settings::Settings>().paths.shared),
    )
}

fn output_path(paths: &Paths, prefix: &str) -> PathBuf {
    paths.recordings.join(format!(
        "{prefix}-{}-{}.mp4",
        chrono::Local::now().format("%Y-%m-%d_%H-%M-%S"),
        uuid::Uuid::new_v4()
    ))
}

impl Obs {
    pub fn native_enabled(&self) -> bool {
        self.0.native_enabled.load(Ordering::Acquire)
    }

    fn native(&self) -> Result<&Native, String> {
        self.native_enabled().then_some(&self.0.native)
            .ok_or_else(|| "Enable native replay capture in Settings".into())
    }

    pub(super) fn native_view(&self) -> Value {
        self.0.native.view.lock().unwrap().clone()
    }

    pub(super) async fn native_collection(&self) -> Result<String, String> {
        if let Some(name) = self.native_view()["collection"].as_str() {
            return Ok(name.to_owned());
        }
        let mut rt = self.native()?.runtime.lock().await;
        Ok(text(rt.library(&self.paths()?)?, "collection").into())
    }

    pub(super) async fn native_saved_identity(&self, id: &str) -> Result<(String, String), String> {
        let mut rt = self.native()?.runtime.lock().await;
        let library = rt.library(&self.paths()?)?;
        let game = library["targets"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|game| game["id"] == id)
            .ok_or("Unknown native capture game")?;
        let rule = &game["match"];
        if rule["kind"] == "window" {
            return Ok((text(rule, "title").into(), text(rule, "app").into()));
        }
        Ok((String::new(), String::new()))
    }

    fn publish_native(
        &self,
        app: &AppHandle,
        rt: &Runtime,
        paths: &Paths,
    ) -> Option<policy::Settings> {
        let running = rt.status["running"] == true;
        let game = rt.target();
        let old = self.native_view();
        let settings = self
            .0
            .session
            .publish_native(game, &rt.source, rt.output, &rt.status, paths);
        if self.0.replay_buffer_active.swap(running, Ordering::AcqRel) != running {
            if let Some(mining) = app.try_state::<Arc<crate::mining::MiningService>>() {
                mining.set_obs_replay_active(running);
            }
        }
        let current_profile = self.game_session()["profile"].clone();
        let mut games = rt
            .library
            .as_ref()
            .and_then(|v| v["targets"].as_array())
            .into_iter()
            .flatten()
            .map(|v| json!({"id":v["id"],"name":v["name"]}))
            .collect::<Vec<_>>();
        if rt.remote_game.is_some() && !games.iter().any(|g| g["id"] == game["id"]) {
            games.push(game.clone());
        }
        *self.0.native.view.lock().unwrap() = json!({"running":running,"profile":current_profile,"collection":rt.library.as_ref().map(|v| &v["collection"]),"games":games,"game":game["id"],"gameName":game["name"],"source":rt.source["id"],
            "requestingShare":rt.portal.requesting(),"needsShare":rt.needs_share(),
            "windowMatch":game["match"],"videoEncoder":rt.status["video_encoder"],"seconds":rt.status["buffered_seconds"],"error":rt.error.as_deref().or(rt.status["error"]["message"].as_str())});
        let changed_game = game["id"].as_str() != old["game"].as_str();
        if old["collection"].is_null() && rt.library.is_some() {
            self.0.state.lock().unwrap().switcher.connected_at = Some(Instant::now());
        }
        if changed_game {
            self.scene_event(app, &json!({"sceneUuid":game["id"], "sceneName":game["name"]}));
        } else if text(&old, "gameName") != text(game, "name") {
            self.emit(app, "obs.sceneChanged", json!({"id":game["id"], "name":game["name"]}));
        }
        if changed_game || text(&old, "gameName") != text(game, "name") {
            crate::game_metadata::dictionary::queue(
                app, crate::game_metadata::dictionary::Selection::Scene(text(game, "name")),
            );
        }
        if !current_profile.is_null() && current_profile != old["profile"] {
            let handle = app.clone();
            tauri::async_runtime::spawn(async move {
                crate::mining_settings::changed(&handle).await;
            });
        }
        settings
    }

    async fn stop_native_session(
        &self,
        app: &AppHandle,
        rt: &mut Runtime,
        reason: Stop,
    ) -> Result<(), String> {
        if reason == Stop::Switch {
            rt.portal.switch();
            rt.clear_source();
        } else if reason == Stop::Manual && rt.portal.system_picker {
            rt.portal.suppress();
            rt.portal.new_worker();
            rt.clear_source();
        }
        let Some(worker) = rt.worker.clone().filter(|_| rt.running()) else {
            return Ok(());
        };
        let game = text(rt.target(), "name").to_owned();
        let keep_share = reason == Stop::Switch
            || (reason == Stop::Managed
                && rt.status["source_id"]
                    .as_str()
                    .is_some_and(|id| id.starts_with("portal:")));
        // Revoke the recorder even if its worker already exited.
        rt.status = Value::Null;
        rt.recording_profile = None;
        if reason != Stop::Manual {
            rt.policy.expect_method("StopReplayBuffer");
        }
        rt.policy.observe(false);
        let method = if keep_share {
            "stop_for_switch"
        } else {
            "stop"
        };
        let receipt = worker.call(method, Value::Null).await;
        crate::app_lifecycle::native_recording_changed(app, false);
        let receipt = receipt?;
        if let Some(dir) = receipt["longplay"]["directory"].as_str() {
            let output = receipt["longplay"]["output_path"].as_str();
            app.state::<crate::longplay::Service>().recording(
                false,
                output,
                crate::longplay::now(),
                game,
            );
            rt.finish_archive(app, dir.into(), false).await?;
        }
        Ok(())
    }

    async fn start_native_session(
        &self,
        app: &AppHandle,
        rt: &mut Runtime,
        paths: &Paths,
        source: Value,
        game: &Value,
    ) -> Result<(), String> {
        let profile = paths.profile()?;
        let settings = &profile["obs"];
        if settings["disable_recording"] == true || settings["replay_buffer_enabled"] == false {
            return Err("Recording or the replay buffer is disabled in this profile".into());
        }
        let params = NativeRecordingParams::from_profile(&profile);
        let longplay = params
            .longplay
            .then(|| output_path(paths, "Longplay"));
        let seconds = params.replay_seconds;
        let session = self.game_session();
        let magpie = settings["capture_magpie_output"] == true;
        let presentation = magpie
            .then(|| {
                super::magpie_capture::native_request(&session, text(&source, "id"), &game["crop"])
            })
            .flatten();
        let canvas = session["window_state"]["capture_monitor"]
            .as_u64()
            .filter(|_| magpie && cfg!(windows) && presentation.is_none())
            .and_then(|index| session["displays"].get(index as usize))
            .map(|bounds| json!([bounds[2], bounds[3]]));
        let mut options = json!({
            "presentation": presentation, "presentation_canvas":canvas,
            "source_id": source["id"], "crop": game["crop"],
            "directory": paths.base.join("temp/native-replay"), "ffmpeg": ffmpeg(app),
            "fps": params.fps,
            "max_height": params.max_height,
            "crf": params.crf,
            "audio": params.audio,
            "replay_seconds": seconds, "longplay_path": longplay
        });
        let method = if let Some(input) = source.get("remoteInput") {
            options["input"] = input.clone();
            "start_remote"
        } else { "start" };
        let mut status = rt.worker(app)?.call(method, options).await?;
        if status["running"] != true {
            let _ = rt.worker(app)?.call("stop", Value::Null).await;
            return Err(status["error"]["message"]
                .as_str()
                .unwrap_or("Native recording could not start")
                .into());
        }
        status["replay_seconds"] = json!(seconds);
        rt.status = status;
        rt.presentation = presentation;
        rt.recording_profile = Some((
            profile["name"]
                .as_str()
                .unwrap_or_else(|| text(&session, "profile"))
                .to_owned(),
            params,
        ));
        rt.source = source;
        rt.policy.observe(true);
        crate::app_lifecycle::native_recording_changed(app, true);
        if let Some(output) = longplay {
            app.state::<crate::longplay::Service>().recording(
                true,
                output.to_str(),
                crate::longplay::now(),
                text(game, "name").into(),
            );
        }
        Ok(())
    }

    pub(super) async fn start_remote_native(
        &self, app: &AppHandle, scene: &str, port: u16, format: &str, portrait: bool,
    ) -> Result<(), String> {
        let paths = self.paths()?;
        let mut rt = self.native()?.runtime.lock().await;
        if self.capture_tasks_stopping() { return Err("Capture is changing".into()); }
        let library = rt.library(&paths)?;
        let id = library["targets"].as_array().into_iter().flatten().find(|g| g["name"] == scene)
            .and_then(|g| g["id"].as_str()).map(str::to_owned)
            .unwrap_or_else(|| uuid::Uuid::new_v5(&uuid::Uuid::NAMESPACE_URL, format!("gsm:remote:{scene}").as_bytes()).to_string());
        let game = json!({"name":scene,"id":id});
        let source = json!({"id":format!("android:{id}"),"name":scene,"kind":"remote","on_screen":true,
            "remoteInput":{"port":port,"format":format,"portrait":portrait}});
        let resume = rt.running();
        self.stop_native_session(app, &mut rt, Stop::Switch).await?;
        rt.remote_game = Some((game.clone(), resume));
        self.0.session.publish_native(&game, &source, Some(true), &Value::Null, &paths);
        rt.output = Some(true);
        match self.start_native_session(app, &mut rt, &paths, source, &game).await {
            Ok(()) => {
                rt.error = None;
                self.publish_native(app, &rt, &paths);
                Ok(())
            }
            Err(e) => {
                drop(rt);
                self.end_remote_native(app).await?;
                Err(e)
            }
        }
    }

    pub(super) async fn end_remote_native(&self, app: &AppHandle) -> Result<(), String> {
        let paths = self.paths()?;
        let mut rt = self.native()?.runtime.lock().await;
        let Some((_, resume)) = rt.remote_game.as_ref() else { return Ok(()); };
        let resume = *resume;
        let stop = self.stop_native_session(app, &mut rt, Stop::Switch).await;
        rt.remote_game = None;
        rt.clear_source();
        rt.policy = policy::ReplayPolicy::default();
        self.publish_native(app, &rt, &paths);
        self.refresh_session();
        stop?;
        if !self.capture_tasks_stopping() {
            self.manage_native_replay(app, &mut rt, &paths, None, resume).await?;
        }
        Ok(())
    }

    pub(super) async fn native_action(
        &self,
        app: &AppHandle,
        op: &str,
        arg: &Value,
    ) -> Result<Value, String> {
        if op == "cropSuggestion" && !self.native_enabled() {
            return Ok(Value::Null);
        }
        let native = self.native()?;
        if self.0.shutting_down.load(Ordering::Acquire) {
            return Err("Capture is shutting down".into());
        }
        if op == "state" {
            return Ok(self.native_view());
        }
        if op == "save" {
            return self.native_save().await;
        }
        if op == "openReplay" || op == "revealReplay" {
            return self.open_saved_replay(arg, op == "revealReplay").await;
        }
        if op == "stop" {
            self.stop_native_buffer(app, Stop::Manual).await?;
            return Ok(self.native_view());
        }
        let paths = self.paths()?;
        let mut rt = native.runtime.lock().await;
        if self.0.shutting_down.load(Ordering::Acquire) {
            return Err("Capture is shutting down".into());
        }
        if op == "closePicker" {
            rt.portal.editing = false;
            rt.picker_revision += 1;
            rt.picker = None;
            return Ok(Value::Null);
        }
        if op == "cropSuggestion" {
            let running = rt.running();
            let desktop = arg["game"].is_null();
            if rt.remote_game.is_some() || (desktop && !running) {
                return Ok(Value::Null);
            }
            rt.library(&paths)?;
            let target = rt.target();
            let game = target["id"].clone();
            if !game.is_string() || (!desktop && arg["game"] != game) {
                return Ok(Value::Null);
            }
            let name = target["name"].clone();
            let previous = target["crop"].clone();
            // Manual/custom crops (e.g. trimming a window title bar or HUD) are
            // intentional and must not trigger black-bar replacement or full-frame
            // restore suggestions.
            if !allows_crop_suggestion(target) {
                return Ok(Value::Null);
            }
            let source = rt.preview_source(app, &game).await?;
            let reply = rt.worker(app)?.request(
                "suggest_crop", json!({"source_id":source,"recording_only":desktop,"previous_crop":previous}),
            )?;
            drop(rt);
            let crop = Worker::receive("suggest_crop", reply).await?;
            return Ok(if crop.is_null() { Value::Null } else {
                json!({"game":game,"name":name,"source":source,"crop":crop,"previousCrop":previous,"running":running})
            });
        }
        let mut library = rt.library(&paths)?.clone();
        if let Some((game, _)) = &rt.remote_game {
            if op == "games" {
                let mut scenes: Vec<Value> = library["targets"].as_array().into_iter().flatten()
                    .map(|v| json!({"id":v["id"],"name":v["name"]})).collect();
                if !scenes.iter().any(|g| g["id"] == game["id"]) { scenes.push(game.clone()); }
                return Ok(json!(scenes));
            }
            if !matches!(op, "capturePreview" | "mode" | "sources" | "permission" | "windows" | "preview") {
                return Err("Stop remote sharing before changing the capture target".into());
            }
        }
        if op == "games" {
            let revision = super::scene_library::Collection::revision(&paths)?;
            if rt.collection_revision.as_ref() != Some(&revision) {
                let collection = super::scene_library::Collection::open(&paths)?;
                let latest = games::project(&collection.data);
                let next = games::selected(&latest);
                if next.map(|g| (&g["id"], &g["match"], &g["crop"]))
                    != games::selected(&library).map(|g| (&g["id"], &g["match"], &g["crop"]))
                {
                    self.stop_native_session(app, &mut rt, Stop::Switch).await?;
                    rt.error = None;
                }
                if library != latest {
                    rt.commit(&paths, latest.clone())?;
                    library = latest;
                }
                rt.collection_revision = Some(revision);
                self.publish_native(app, &rt, &paths);
            }
            return Ok(json!(library["targets"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| {
                    let mut scene = json!({"id":v["id"],"name":v["name"]});
                    if arg["includeWindowMatch"] == true && v["match"]["kind"] == "window" {
                        scene["windowMatch"] = v["match"].clone();
                    }
                    scene
                })
                .collect::<Vec<_>>()));
        }
        if op == "mode" || op == "windowKind" {
            return Ok(library["targets"]
                .as_array()
                .unwrap()
                .iter()
                .find(|v| v["id"] == *arg)
                .filter(|v| op == "mode" || v["match"]["kind"] == "window")
                .map(|v| if op == "mode" { v["mode"].clone() } else { json!("window") })
                .unwrap_or(Value::Null));
        }
        if op == "capturePreview" {
            let source = rt.preview_source(app, &arg["game"]).await?;
            let crop = rt.target()["crop"].clone();
            let raw = arg["fullSource"] == true;
            let max_height = if !raw && !rt.running() {
                paths.profile()?["native_capture"]["max_height"]
                    .as_u64()
                    .filter(|h| *h > 0)
            } else {
                None
            };
            let presentation = if raw {
                None
            } else {
                self.native_presentation(&rt, &source)
            };
            let reply = rt.worker(app)?.request(
                "screenshot",
                json!({
                    "source_id":source, "source_frame":raw, "crop":crop, "presentation":presentation, "max_height":max_height,
                    "edge":if raw {1280} else {800}, "detect_black_bars":raw && arg["detectBlackBars"] == true
                }),
            )?;
            drop(rt);
            let mut result = Worker::receive("screenshot", reply).await?;
            result["source"] = json!(source);
            result["crop"] = crop;
            return Ok(result);
        }
        if matches!(
            op,
            "create"
                | "changeWindow"
                | "rename"
                | "remove"
                | "select"
                | "selectName"
                | "setMode"
                | "setCrop"
                | "setMatchPriority"
        ) {
            return self.edit_native_game(app, &mut rt, &paths, op, arg).await;
        }
        if op == "windows" {
            let catalog = rt.picker_worker(app)?.call("sources", Value::Null).await?;
            let rows: Vec<_> = catalog["sources"].as_array().into_iter().flatten()
                .filter(|s| !cfg!(windows) || (s["kind"] == "window" && games::is_game_source(s)))
                .map(|s| json!({"title":s["name"],"value":s["id"],"targetKind":if s["kind"]=="display" {"monitor"} else {"window"},
                    "suggestedSceneName":super::scenes::game_info(text(s,"name")).0,
                    "captureValues":if cfg!(windows) {json!({"window_capture":s["id"]})} else {Value::Null}})).collect();
            return Ok(json!(rows));
        }
        if op == "sources" {
            return rt.worker(app)?.call("sources", Value::Null).await;
        }
        if op == "permission" {
            if cfg!(target_os = "linux") {
                rt.portal.editing = true;
                if rt.portal.requesting() && arg["replace"] != true {
                    // The editor polls the same catalog as soon as the pending share arrives.
                    return Ok(json!({"granted":false,"systemPickerRequired":true}));
                }
            }
            if cfg!(target_os = "linux") && arg["replace"] == true {
                rt.portal.suppress();
                if rt.remote_game.is_some() {
                    return Err("Stop remote sharing before changing the capture target".into());
                }
                // A separate worker has no saved token, so the desktop always
                // offers a new choice. Recording continues during the prompt.
                rt.picker_revision += 1;
                let revision = rt.picker_revision;
                drop(rt);
                let picker = Worker::start(&worker_path(app)?)?;
                let response = picker.call("permission", Value::Null).await?;
                if response["systemPickerRequired"] == true && response["granted"] == true {
                    let mut rt = native.runtime.lock().await;
                    if rt.picker_revision == revision && rt.remote_game.is_none() {
                        rt.picker = Some(picker);
                    }
                }
                return Ok(response);
            }
            return rt.worker(app)?.call("permission", Value::Null).await;
        }
        if op == "preview" {
            return rt
                .picker_worker(app)?
                .call("preview", json!({"source_id":arg,"edge":480}))
                .await;
        }
        if op != "start" {
            return Err("Unknown native capture action".into());
        }
        // Older callers can still bind a source explicitly through the same library operation.
        let requested_source = arg["source"].as_str().filter(|id| !id.is_empty());
        if requested_source.is_some() {
            let game = text(arg, "game");
            let name = if game.is_empty() {
                ""
            } else {
                let target = library["targets"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|v| v["id"] == game)
                    .ok_or("Unknown game")?;
                text(target, "name")
            };
            self.edit_native_game(
                app,
                &mut rt,
                &paths,
                "create",
                &json!({"value":arg["source"],"sceneName":name}),
            )
            .await?;
            library = rt.library(&paths)?.clone();
        } else if let Some(id) = arg["game"].as_str().filter(|s| !s.is_empty()) {
            library["selected_target_id"] = json!(id);
        }
        let catalog = rt.worker(app)?.call("sources", Value::Null).await?;
        let source = match requested_source {
            Some(id) => games::picker_source(id, &catalog["sources"]),
            None => {
                let sources = catalog["sources"]
                    .as_array()
                    .ok_or("Missing native capture sources")?;
                let target = games::selected(&library).ok_or("Choose a game")?;
                let source = rt.portal.resolve(target, sources);
                if source.is_none() && catalog["capabilities"]["system_picker_required"] == true
                    && target["id"] == rt.target()["id"] && target["match"].is_object()
                    && !rt.running()
                {
                    rt.portal.system_picker = true;
                    rt.portal.request(app, &paths, target.clone())?;
                    rt.error = None;
                    self.publish_native(app, &rt, &paths);
                    return Ok(self.native_view());
                }
                source
            }
        }
        .ok_or("The selected game's capture window is unavailable")?;
        // Do not interrupt a rolling buffer for a duplicate Start click.
        if rt.status["source_id"] == source["id"]
            && rt.target()["id"] == library["selected_target_id"]
            && rt.status["running"] == true
        {
            return Ok(self.native_view());
        }
        let result = self
            .select_native_source(app, &mut rt, &paths, library, source.clone())
            .await;
        rt.error = result.as_ref().err().cloned();
        self.publish_native(app, &rt, &paths);
        result.map(|_| self.native_view())
    }

    pub(super) async fn stop_native_buffer(
        &self,
        app: &AppHandle,
        reason: Stop,
    ) -> Result<bool, String> {
        let paths = self.paths()?;
        let mut rt = self.native()?.runtime.lock().await;
        if self.0.shutting_down.load(Ordering::Acquire) {
            return Err("Capture is shutting down".into());
        }
        let running = rt.running();
        let result = self.stop_native_session(app, &mut rt, reason).await;
        self.publish_native(app, &rt, &paths);
        result.map(|_| running)
    }

    async fn edit_native_game(
        &self,
        app: &AppHandle,
        rt: &mut Runtime,
        paths: &Paths,
        op: &str,
        arg: &Value,
    ) -> Result<Value, String> {
        let mut collection = super::scene_library::Collection::open(paths)?;
        let previous = rt.target().clone();
        let was_running = rt.running();
        let mut new_source = None;
        let mut result = Value::Null;
        let mut rule = None;
        let mut changed_window = None;
        let mut saved_source = None;
        let mut renamed = None;
        let mut removed = None;
        match op {
            "setMatchPriority" => {
                let snapshot = games::project(&collection.data);
                let game = snapshot["targets"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|game| game["id"] == arg["game"])
                    .ok_or("Unknown saved game")?;
                let editing_active = game["id"] == previous["id"];
                if games::selected(&snapshot) != rt.library.as_ref().and_then(games::selected) {
                    return Err("The selected game changed".into());
                }
                match arg.get("previousMatch") {
                    Some(rule) if rule != &game["match"] => {
                        return Err("The saved window match changed".into());
                    }
                    None if !editing_active => return Err("The selected game changed".into()),
                    _ => {}
                }
                let priority: games::MatchPriority =
                    serde_json::from_value(arg["priority"].clone())
                        .map_err(|_| "Unknown window match priority")?;
                if !priority.supported(&game["match"]) {
                    return Err("The saved window does not support this match priority".into());
                }
                if game["match"]["priority"] == arg["priority"] {
                    return Ok(self.native_view());
                }
                collection.set_match_priority(text(arg, "game"), priority)?;
                if editing_active && was_running {
                    let mut target = game.clone();
                    target["match"]["priority"] = json!(priority);
                    let catalog = rt.worker(app)?.call("sources", Value::Null).await?;
                    new_source = catalog["sources"]
                        .as_array()
                        .and_then(|s| games::resolve(&target, s))
                        .cloned();
                }
            }
            "setCrop" => {
                let source = rt.preview_source(app, &arg["game"]).await?;
                let snapshot = games::project(&collection.data);
                if arg["source"] != source
                    || arg["previousCrop"] != previous["crop"]
                    || games::selected(&snapshot) != Some(&previous)
                {
                    return Err("The capture target changed. Reopen the crop editor.".into());
                }
                let crop = arg.get("crop").ok_or("Missing crop")?;
                let require_detected = arg["requireDetected"] == true;
                if require_detected && !allows_crop_suggestion(&previous) {
                    return Err(
                        "A custom crop is active. Edit or reset it in Capture preview.".into(),
                    );
                }
                let checked = rt
                    .worker(app)?
                    .call("check_crop", json!({
                        "source_id": source, "crop": crop, "previous_crop": previous["crop"],
                        "require_detected": require_detected,
                    }))
                    .await?;
                let auto_black_bars =
                    !checked.is_null() && (require_detected || arg["blackBars"] == true);
                if checked == previous["crop"]
                    && auto_black_bars == (previous["crop_auto"] == true)
                {
                    return Ok(Value::Null);
                }
                let crop_changed = checked != previous["crop"];
                collection.set_native_crop(text(arg, "game"), checked, auto_black_bars)?;
                if rt.status["running"] == true && crop_changed {
                    new_source = Some(rt.source.clone());
                }
            }
            "changeWindow" => {
                let id = text(arg, "sceneUuid");
                let snapshot = games::project(&collection.data);
                let game = snapshot["targets"].as_array().unwrap().iter()
                    .find(|game| game["id"] == id).ok_or("Unknown saved game")?;
                let catalog = rt.picker_worker(app)?.call("sources", Value::Null).await?;
                let source = games::picker_source(text(arg, "value"), &catalog["sources"])
                    .filter(|s| s["kind"] == "window").ok_or("The selected capture window has closed")?;
                saved_source = Some((id.to_owned(), text(source, "id").to_owned()));
                let binding = games::rule(source);
                let selection = json!({"value":source["id"],"captureMode":game["mode"],"targetKind":"window"});
                let inputs = games::inputs_for(text(game, "name"), &selection, &binding)?;
                collection.change_window(id, &inputs, binding)?;
                changed_window = Some((id, text(source, "name").to_owned(), text(&inputs[0]["inputSettings"], "window").to_owned()));
                if snapshot["selected_target_id"] == id {
                    new_source = Some(source.clone());
                }
            }
            "create" => {
                let catalog = rt.picker_worker(app)?.call("sources", Value::Null).await?;
                let source = games::picker_source(text(arg, "value"), &catalog["sources"])
                    .ok_or("The selected capture window has closed")?;
                let title = text(source, "name");
                let (suggested, pattern) = super::scenes::game_info(title);
                let requested = text(arg, "sceneName").trim();
                let name = if requested.is_empty() {
                    suggested.as_str()
                } else {
                    requested
                };
                let window_rule = games::rule(source);
                let inputs = games::inputs_for(name, arg, &window_rule)?;
                let id =
                    collection.put(name, &uuid::Uuid::new_v4().to_string(), &inputs, window_rule)?;
                saved_source = Some((id.clone(), text(source, "id").to_owned()));
                if cfg!(windows) && source["kind"] == "window" {
                    let selector = text(&inputs[0]["inputSettings"], "window");
                    let (_, _, exe) = super::scenes::selector_parts(selector);
                    rule = Some(
                        json!({"sceneUuid":id,"sceneName":name,"titlePattern":pattern,
                        "executableName":exe,"enabled":true,"source":"gsm-generated"}),
                    );
                }
                new_source = Some(source.clone());
            }
            "select" | "selectName" => {
                let id = if op == "select" {
                    arg.as_str()
                } else {
                    collection.data["sources"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .find(|v| v["id"] == "scene" && v["name"] == *arg)
                        .and_then(|v| v["uuid"].as_str())
                }
                .ok_or("Unknown game")?
                .to_owned();
                collection.select(&id)?;
            }
            "rename" => {
                let id = text(arg, "sceneUuid");
                let name = text(arg, "newSceneName").trim();
                collection.rename_or_remove(id, Some(name))?;
                renamed = Some((id, name));
            }
            "remove" => {
                let id = arg.as_str().ok_or("Missing game ID")?;
                collection.rename_or_remove(id, None)?;
                removed = Some(id);
                result = json!({"success":true});
            }
            "setMode" => {
                let mode = text(arg, "targetMode");
                collection.set_mode(text(arg, "sceneUuid"), mode)?;
                result = json!(mode);
            }
            _ => return Err("Unknown game operation".into()),
        }
        collection.save()?;
        let library = games::project(&collection.data);
        let target = games::selected(&library).cloned().unwrap_or_default();
        // Selecting a closed game must still update the library and current game.
        let replace_share = matches!(op, "create" | "changeWindow") && rt.picker.is_some();
        let retry_share = matches!(op, "select" | "selectName")
            && rt.needs_share() && !rt.portal.requesting();
        let switched = retry_share || replace_share || previous["id"] != target["id"]
            || previous["crop"] != target["crop"]
            || previous["match"] != target["match"] && new_source.is_none()
            || new_source
                .as_ref()
                .is_some_and(|s| s["id"] != rt.source["id"]);
        if switched {
            if let Err(e) = self.stop_native_session(app, rt, Stop::Switch).await {
                crate::desktop_log::warn(app, "capture", e);
            }
            rt.error = None;
        }
        if replace_share {
            rt.worker = rt.picker.take();
            rt.portal.new_worker();
        }
        rt.commit(paths, library)?;
        if let Some((scene, source)) = saved_source {
            if source.starts_with("portal:") {
                if let Some(worker) = &rt.worker {
                    rt.portal.bind(app, paths, &scene, &source, worker).await;
                }
            } else if cfg!(target_os = "linux") {
                rt.portal.forget(app, paths, &scene);
            }
        }
        if let Some(rule) = rule {
            self.save_rule(text(&collection.data, "name"), rule, false)?;
        }
        if let Some((id, name)) = renamed {
            self.rename_rule(id, name)?;
        }
        if let Some(id) = removed {
            if cfg!(target_os = "linux") {
                rt.portal.forget(app, paths, id);
            }
            self.remove_rule(id)?;
        }
        if switched {
            rt.error = self
                .manage_native_replay(app, rt, paths, new_source, was_running)
                .await
                .err();
        }
        self.publish_native(app, rt, paths);
        if let Some((id, title, selector)) = changed_window.filter(|_| cfg!(windows)) {
            self.update_window_rule(text(&collection.data, "name"), id, &title, &selector)?;
            self.emit(app, "scene-switcher.stateChanged", Value::Null);
        }
        Ok(if op == "setMatchPriority" {
            self.native_view()
        } else {
            result
        })
    }

    pub(super) async fn native_save(&self) -> Result<Value, String> {
        self.native_save_with_preroll(false).await
    }

    pub(crate) async fn native_save_with_preroll(
        &self,
        private_mining: bool,
    ) -> Result<Value, String> {
        self.native_save_with_options(private_mining, None).await
    }

    pub(crate) async fn native_save_with_options(
        &self,
        private_mining: bool,
        seconds: Option<f64>,
    ) -> Result<Value, String> {
        let _guard = self.0.lifecycle.read().await;
        if self.capture_tasks_stopping() {
            return Err("Capture is changing or shutting down".into());
        }
        let rt = self.native()?.runtime.lock().await;
        if rt.status["running"] != true {
            return Err("Native replay buffer is stopped".into());
        }
        let worker = rt.worker.as_ref().ok_or("No capture worker")?.clone();
        let path = output_path(&self.paths()?, "Replay");
        let mut params = json!({"path": path, "private_mining": private_mining});
        if let Some(seconds) = seconds.filter(|s| s.is_finite() && *s > 0.0) {
            params["seconds"] = json!(seconds);
        }
        // Queue the snapshot before a subsequent source change can reach the worker.
        let reply = worker.request("save", params)?;
        drop(rt);
        let saved = Worker::receive("save", reply).await?;
        if !private_mining {
            if let Some(saved_path) = saved["path"].as_str().filter(|p| !p.trim().is_empty()) {
                let mut recent = self.0.native.saved_replays.lock().unwrap();
                record_saved_replay(&mut recent, PathBuf::from(saved_path));
            }
        }
        let mut result = json!({"savedReplayPath": saved["path"]});
        if let Some(end_ms) = saved["end_ms"]
            .as_f64()
            .filter(|v| v.is_finite() && *v > 0.0)
        {
            result["replayEndEpoch"] = json!(end_ms / 1000.0);
        }
        Ok(result)
    }

    async fn open_saved_replay(&self, arg: &Value, reveal: bool) -> Result<Value, String> {
        let requested = arg
            .as_str()
            .or_else(|| arg["path"].as_str())
            .unwrap_or_default();
        let path = {
            let saved = self.0.native.saved_replays.lock().unwrap();
            resolve_saved_replay(&saved, requested)?
        };
        tokio::task::spawn_blocking(move || {
            if reveal {
                crate::native::shell_reveal(&path)
            } else {
                crate::native::shell_open_path(&path)
            }
        })
        .await
        .map_err(super::err)??;
        Ok(Value::Null)
    }

    // OCR workers run on dedicated blocking threads. Pin the requested game when
    // fetching a frame so a queued scan cannot observe the next game's pixels.
    pub(crate) fn native_frame(&self, scene: &str) -> Result<image::RgbaImage, String> {
        tauri::async_runtime::block_on(self.native_ocr_frame(scene, false))
    }

    pub(crate) async fn native_ocr_frame(&self, scene: &str, remote_only: bool) -> Result<image::RgbaImage, String> {
        Ok(self.native_ocr_pixels(scene, remote_only, None, false).await?.into_rgba8())
    }

    // Called only from dedicated OCR and overlay threads. A live D3D recorder
    // already owns the texture. Otherwise share the host's WGC session to avoid
    // a second process, full-color readback and IPC for local grayscale scans.
    pub(crate) fn native_scan_pixels(
        &self,
        scene: &str,
        remote_only: bool,
        gray: Option<gsm_overlay::ocr::GrayMode>,
        continuous: bool,
        _capture: &mut gsm_capture::Capture,
    ) -> Result<Arc<image::DynamicImage>, String> {
        #[cfg(windows)]
        if let Some(mode) = gray.filter(|_| !remote_only) {
            let runtime = &self.native()?.runtime;
            let source = {
                let rt = tauri::async_runtime::block_on(runtime.lock());
                let (_, source) = rt.frame_source(Some(scene))?;
                direct_wgc_for_ocr(source, &rt.status, rt.presentation.as_ref()).then(|| source.to_owned())
            };
            if let Some(source) = source {
                // Never hold the replay lock while waiting for a WGC frame.
                if let Ok(frame) = _capture.native_gray_shared(&source, mode) {
                    let rt = tauri::async_runtime::block_on(runtime.lock());
                    if rt.frame_source(Some(scene))?.1 != source {
                        return Err("The capture target changed".into());
                    }
                    return Ok(frame);
                }
            }
        }
        #[cfg(windows)]
        _capture.clear();
        tauri::async_runtime::block_on(self.native_ocr_pixels(scene, remote_only, gray, continuous))
            .map(Arc::new)
    }

    async fn native_ocr_pixels(
        &self,
        scene: &str,
        remote_only: bool,
        gray: Option<gsm_overlay::ocr::GrayMode>,
        continuous: bool,
    ) -> Result<image::DynamicImage, String> {
        let reply = {
            let rt = self.native()?.runtime.lock().await;
            if remote_only && rt.source["kind"] != "remote" {
                return Err("The shared game is no longer the active capture.".into());
            }
            let (worker, source) = rt.frame_source(Some(scene))?;
            worker.request("ocr_frame", json!({"source_id":source, "gray":gray, "continuous":continuous}))?
        };
        Worker::receive_frame(reply).await
    }

    fn native_presentation(&self, rt: &Runtime, source: &str) -> Option<Value> {
        if !rt.policy.settings.is_some_and(|s| s.capture_magpie) {
            return None;
        }
        super::magpie_capture::native_request(&self.game_session(), source, &rt.target()["crop"])
    }

    pub(super) async fn native_png(
        &self,
        scene: Option<&str>,
        source_frame: bool,
    ) -> Result<Vec<u8>, String> {
        let rt = self.native()?.runtime.lock().await;
        let (worker, id) = rt.frame_source(scene)?;
        let reply = worker.request(
            "screenshot",
            json!({"source_id":id,"source_frame":source_frame,"crop":rt.target()["crop"],
                "presentation":if source_frame {None} else {self.native_presentation(&rt, id)}}),
        )?;
        drop(rt);
        let mut frame = Worker::receive("screenshot", reply).await?;
        tokio::task::spawn_blocking(move || {
            let data = frame["image"].take();
            STANDARD
                .decode(
                    data.as_str()
                        .and_then(|s| s.split_once(','))
                        .ok_or("Missing capture image")?
                        .1,
                )
                .map_err(super::err)
        })
        .await
        .map_err(super::err)?
    }

    pub(super) async fn native_source_jpeg(
        &self,
        scene: Option<&str>,
        width: Option<u32>,
    ) -> Result<Vec<u8>, String> {
        let png = self.native_png(scene, true).await?;
        tokio::task::spawn_blocking(move || {
            let image = image::load_from_memory(&png).map_err(super::err)?;
            let image = if let Some(width) = width {
                image.thumbnail(width, width)
            } else {
                image
            };
            let mut bytes = Vec::new();
            image::codecs::jpeg::JpegEncoder::new_with_quality(&mut bytes, 85)
                .encode_image(&image.to_rgb8())
                .map_err(super::err)?;
            Ok(bytes)
        })
        .await
        .map_err(super::err)?
    }

    pub(super) async fn shutdown_native(&self, app: &AppHandle) -> Result<(), String> {
        let _guard = self.0.lifecycle.write().await;
        let mut rt = self.native()?.runtime.lock().await;
        let result = self.stop_native_session(app, &mut rt, Stop::Managed).await;
        while rt.archives.join_next().await.is_some() {}
        rt.worker.take();
        self.publish_native(app, &rt, &self.paths()?);
        *rt = Runtime::default();
        *self.0.native.view.lock().unwrap() = Value::Null;
        self.0.native.saved_replays.lock().unwrap().clear();
        result
    }

    pub(super) async fn prepare_native_worker(app: &AppHandle) -> Result<Worker, String> {
        let worker = Worker::start(&worker_path(app)?)?;
        worker.call("status", Value::Null).await?;
        Ok(worker)
    }

    pub(super) async fn prepare_native(&self, app: &AppHandle, worker: Option<Worker>) -> Result<(), String> {
        let mut rt = self.0.native.runtime.lock().await;
        let paths = self.paths()?;
        rt.library(&paths)?;
        rt.worker = worker;
        self.publish_native(app, &rt, &paths);
        Ok(())
    }

    async fn select_native_source(
        &self,
        app: &AppHandle,
        rt: &mut Runtime,
        paths: &Paths,
        library: Value,
        source: Value,
    ) -> Result<(), String> {
        self.stop_native_session(app, rt, Stop::Switch).await?;
        rt.commit(paths, library)?;
        let target = rt.target().clone();
        self.0
            .session
            .publish_native(&target, &source, Some(true), &Value::Null, paths);
        rt.output = Some(true);
        self.start_native_session(app, rt, paths, source, &target)
            .await
    }

    async fn manage_native_replay(
        &self,
        app: &AppHandle,
        rt: &mut Runtime,
        paths: &Paths,
        selected: Option<Value>,
        continue_recording: bool,
    ) -> Result<bool, String> {
        let (selected, continue_recording) = match rt.portal.poll(app, paths)? {
            Some((worker, source)) => {
                rt.worker = Some(worker);
                rt.error = None;
                (Some(source), true)
            }
            None => (selected, continue_recording),
        };
        let sample = rt.sample_source(app, selected).await;
        if sample.is_err() {
            // Unknown output cancels the no-output timer, just as it does for OBS.
            rt.clear_source();
        }
        let replacement =
            rt.running() && rt.source.is_object() && rt.source["id"] != rt.status["source_id"];
        if replacement {
            self.stop_native_session(app, rt, Stop::Managed).await?;
        }
        rt.policy.settings = self.publish_native(app, rt, paths);
        if sample.is_ok() && rt.needs_share() && rt.portal.should_request(rt.target())
            && rt.policy.settings.is_some_and(|s| s.recording_enabled() && (s.automatic || continue_recording))
        {
            // An approved share starts the newly loaded scene even when
            // the previous scene's replay buffer was manually stopped.
            rt.portal.request(app, paths, rt.target().clone())?;
            self.publish_native(app, rt, paths);
        }
        let profile_restart = if rt.running() {
            if let (Some((running_profile, running_params)), Ok(active_profile)) =
                (rt.recording_profile.as_ref(), paths.profile())
            {
                let active_name = active_profile["name"].as_str().unwrap_or("");
                let desired_params = NativeRecordingParams::from_profile(&active_profile);
                !active_name.is_empty()
                    && active_name != running_profile
                    && desired_params != *running_params
            } else {
                false
            }
        } else {
            false
        };
        if profile_restart {
            self.stop_native_session(app, rt, Stop::Managed).await?;
        }
        if rt.running() {
            let presentation = self.native_presentation(rt, text(&rt.source, "id"));
            if rt.presentation != presentation {
                rt.worker(app)?
                    .call(
                        "set_presentation",
                        json!({"source_id":rt.status["source_id"],
                    "presentation":presentation}),
                    )
                    .await?;
                rt.presentation = presentation;
            }
        }
        rt.policy.observe(rt.running());
        let decision = self
            .0
            .session
            .with_state(|state| rt.policy.decision(state, Instant::now()));
        let was_running = rt.running();
        if let Some(settings) = rt.policy.settings {
            if !settings.recording_enabled() || decision.is_some_and(|(start, _)| !start) {
                self.stop_native_session(app, rt, Stop::Managed).await?;
            } else if (continue_recording
                || replacement
                || profile_restart
                || decision.is_some_and(|(start, _)| start))
                && !rt.running()
                && rt.source.is_object()
                && rt.source["on_screen"] != false
            {
                let source = rt.source.clone();
                let target = rt.target().clone();
                self.start_native_session(app, rt, paths, source, &target)
                    .await?;
                rt.error = None;
            }
        }
        sample.map(|_| rt.running() != was_running)
    }

    pub(super) async fn monitor_native(self, app: AppHandle) {
        let Ok(paths) = self.paths() else { return };
        if let Err(e) = self
            .native()
            .unwrap()
            .runtime
            .lock()
            .await
            .recover_archives(&app, &paths)
            .await
        {
            crate::desktop_log::warn(&app, "capture", e);
        }
        loop {
            if self.capture_tasks_stopping() {
                break;
            }
            let mut rt = self.native().unwrap().runtime.lock().await;
            if self.capture_tasks_stopping() {
                break;
            }
            let result = async {
                rt.library(&paths)?;
                if rt.running() {
                    let status = rt
                        .worker
                        .as_ref()
                        .ok_or("Capture worker exited")?
                        .call("status", Value::Null)
                        .await;
                    match status {
                        Ok(mut status) if status["running"] == true => {
                            status["replay_seconds"] = rt.status["replay_seconds"].clone();
                            rt.status = status;
                        }
                        other => {
                            let error = other
                                .map_or_else(|e| e, |v| text(&v["error"], "message").to_owned());
                            self.stop_native_session(&app, &mut rt, Stop::Managed)
                                .await?;
                            return Err(error);
                        }
                    }
                }
                if rt.remote_game.is_some() {
                    // The authenticated socket owns this capture target until disconnect.
                    self.publish_native(&app, &rt, &paths);
                    return Ok(false);
                }
                self.manage_native_replay(&app, &mut rt, &paths, None, false)
                    .await
            }
            .await;
            match result {
                Err(e) => {
                    if rt.error.as_ref() != Some(&e) {
                        crate::desktop_log::warn(&app, "capture", &e);
                    }
                    rt.error = Some(e);
                    self.publish_native(&app, &rt, &paths);
                }
                Ok(true) => {
                    self.publish_native(&app, &rt, &paths);
                }
                Ok(false) => {}
            }
            let refresh_timeout = if self.0.session.has_window_hooks()
                && rt.running()
                && rt.error.is_none()
            {
                std::time::Duration::from_secs(3)
            } else {
                std::time::Duration::from_secs(1)
            };
            drop(rt);
            self.0.session.wait_for_refresh_timeout(refresh_timeout).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[cfg(windows)]
    fn standalone_wgc_is_independent_of_recording_and_reuses_a_matching_gpu_stream() {
        let source = "windows:window:0x1234:56";
        assert!(direct_wgc_for_ocr(source, &Value::Null, None));
        let mut status = json!({"source_id":source,"running":true,"video_transport":"d3d11-nvenc"});
        assert!(!direct_wgc_for_ocr(source, &status, None));
        let magpie = json!({"source_id":"windows:window:0x789:99"});
        assert!(direct_wgc_for_ocr(source, &status, Some(&magpie)));
        assert!(direct_wgc_for_ocr("windows:display:0x123", &status, None));
        assert!(!direct_wgc_for_ocr("remote:phone", &status, None));
        status["running"] = json!(false);
        assert!(direct_wgc_for_ocr(source, &status, None));
        status["running"] = json!(true);
        status["video_transport"] = json!("rgba-pipe");
        assert!(direct_wgc_for_ocr(source, &status, None));
    }

    #[test]
    fn native_capture_defaults_to_windows_without_a_boolean_preference() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(preference(dir.path()).unwrap(), cfg!(windows));
        let prefs = Preferences::new(dir.path());
        assert!(!prefs.file.exists());
        std::fs::write(dir.path().join("capture.json"), "{}").unwrap();
        for value in [json!("true"), json!("false"), json!(1), Value::Null] {
            prefs.patch(&json!({(PREFERENCE):value})).unwrap();
            assert_eq!(preference(dir.path()).unwrap(), cfg!(windows));
        }
    }

    #[test]
    fn saved_recorder_overrides_the_platform_default() {
        let dir = tempfile::tempdir().unwrap();
        save_preference(dir.path(), false).unwrap();
        assert!(!preference(dir.path()).unwrap());
        save_preference(dir.path(), true).unwrap();
        assert!(preference(dir.path()).unwrap());
    }

    #[test]
    fn crop_suggestions_skip_manual_and_legacy_custom_crops() {
        let crop = json!({"x":0,"y":28,"width":1280,"height":720,"reference_width":1280,"reference_height":748});
        assert!(allows_crop_suggestion(&json!({"crop": Value::Null, "crop_auto": false})));
        assert!(allows_crop_suggestion(&json!({"crop": crop, "crop_auto": true})));
        assert!(!allows_crop_suggestion(&json!({"crop": crop, "crop_auto": false})));
        assert!(!allows_crop_suggestion(&json!({"crop": crop})));
    }

    #[test]
    fn saved_replay_lookup_only_allows_existing_recorded_files() {
        let dir = tempfile::tempdir().unwrap();
        let replay = dir.path().join("Replay-1.mp4");
        let other = dir.path().join("unrelated.exe");
        std::fs::write(&replay, b"video").unwrap();
        std::fs::write(&other, b"nope").unwrap();

        let mut saved = Vec::new();
        record_saved_replay(&mut saved, replay.clone());
        assert_eq!(
            resolve_saved_replay(&saved, replay.to_str().unwrap()).unwrap(),
            replay
        );
        assert!(resolve_saved_replay(&saved, other.to_str().unwrap()).is_err());
        assert!(resolve_saved_replay(&saved, "  ").is_err());

        std::fs::remove_file(&replay).unwrap();
        assert!(resolve_saved_replay(&saved, replay.to_str().unwrap()).is_err());

        for index in 0..(MAX_SAVED_REPLAYS + 4) {
            record_saved_replay(&mut saved, dir.path().join(format!("Replay-{index}.mp4")));
        }
        assert_eq!(saved.len(), MAX_SAVED_REPLAYS);
        assert!(!saved.contains(&replay));
    }
}
