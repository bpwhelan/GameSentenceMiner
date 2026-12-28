use super::MiningService;
use crate::text_intake::Intake;
use gsm_mining::{
    clips::{find_saved_folder, ClipTiming, ClipWindow},
    config::ProfileConfig,
    ffmpeg::{file_mtime_epoch, wait_for_stable_file_async, MediaTools},
    gateway::StatusCode,
    text::now_epoch,
};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{AppHandle, Manager};
use tokio::{
    sync::{watch, Semaphore},
    time::Instant,
};

#[derive(Debug, Clone)]
pub(crate) struct SavedReplayFile {
    pub path: PathBuf,
    pub end_epoch: f64,
}

pub(super) struct Saves {
    pending: Mutex<HashSet<String>>,
    // Serialize clip replay saves so rapid saves never exhaust native capture export slots.
    capture: Semaphore,
    // Copy one replay at a time, after capture finishes for each requested line.
    pub(super) extraction: Semaphore,
}
impl Default for Saves {
    fn default() -> Self {
        Self {
            pending: Default::default(),
            capture: Semaphore::new(1),
            extraction: Semaphore::new(1),
        }
    }
}

fn requested_line_ids(body: &Value) -> Vec<String> {
    let mut ids = Vec::new();
    if let Some(arr) = body["ids"].as_array() {
        for value in arr {
            if let Some(id) = value.as_str().filter(|s| !s.is_empty()) {
                if !ids.iter().any(|existing| existing == id) {
                    ids.push(id.to_owned());
                }
            }
        }
    }
    if ids.is_empty() {
        if let Some(id) = body["id"].as_str().filter(|s| !s.is_empty()) {
            ids.push(id.to_owned());
        }
    }
    ids
}

pub(super) fn queue(
    app: &AppHandle,
    root: Option<&Path>,
    body: &Value,
    config: &ProfileConfig,
) -> (StatusCode, Value) {
    let ids = requested_line_ids(body);
    if ids.is_empty() {
        return (StatusCode::BAD_REQUEST, json!({"error":"Missing id"}));
    }
    let Some(root) = root else {
        return missing_output(app);
    };
    let id_refs: Vec<&str> = ids.iter().map(String::as_str).collect();
    let intake = app.state::<Intake>();
    let changes = intake.clip_updates();
    let window = intake.clip_window(app, &id_refs, true);
    let existing = match &window {
        Some(window) => window.existing(root),
        None if id_refs.len() == 1 => find_saved_folder(root, id_refs[0]),
        None => None,
    };
    if let Some(folder) = existing {
        return (
            StatusCode::OK,
            json!({"queued":false,"already_saved":true,"line_ids":ids,"folder":folder}),
        );
    }
    let Some(window) = window else {
        return (StatusCode::BAD_REQUEST, json!({"error":"Invalid id"}));
    };
    let canonical_ids: Vec<String> = window.selected.iter().map(|l| l.id.clone()).collect();
    let pending_key = canonical_ids.join("\0");
    let timing = ClipTiming::from_config(config);
    let remove_video = config.paths.remove_video;
    let service = app.state::<Arc<MiningService>>().inner().clone();
    let wait = Duration::from_secs_f64(window.wait_seconds_with(now_epoch(), &timing));
    let reply =
        json!({"queued":true,"line_ids":canonical_ids,"wait_seconds":wait.as_secs_f64()});
    {
        let mut pending = service.clip_saves.pending.lock().unwrap();
        if pending.contains(&pending_key) {
            return (StatusCode::OK, reply);
        }
        if pending.len() >= 256 {
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                json!({"error":"Clip save queue is full"}),
            );
        }
        pending.insert(pending_key.clone());
    }
    let app = app.clone();
    let root = root.to_owned();
    tauri::async_runtime::spawn(async move {
        let result = capture(
            &app,
            &service,
            root,
            window,
            timing,
            changes,
            wait,
            remove_video,
        )
        .await;
        service
            .clip_saves
            .pending
            .lock()
            .unwrap()
            .remove(&pending_key);
        let event = match result {
            Ok(folder) => json!({"event":"clip_saved","line_ids":canonical_ids,"folder":folder}),
            Err(error) => {
                crate::desktop_log::warn(&app, "clips", &error);
                json!({"event":"clip_save_failed","line_ids":canonical_ids,"error":error})
            }
        };
        app.state::<Intake>().clip_event(&event);
    });
    (StatusCode::OK, reply)
}

pub(super) fn missing_output(app: &AppHandle) -> (StatusCode, Value) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = crate::gui_dialog::open(
            &app,
            crate::gui_dialog::Dialog::Settings {
                root_tab_key: "general".into(),
                subtab_key: "paths".into(),
            },
        )
        .await;
    });
    (
        StatusCode::BAD_REQUEST,
        json!({"error":"No output folder is set. Set an Output Folder in the Paths settings, then try again.","open_settings":true}),
    )
}

fn refresh_window(app: &AppHandle, window: ClipWindow) -> ClipWindow {
    let ids: Vec<&str> = window.selected.iter().map(|l| l.id.as_str()).collect();
    let Some(mut current) = app.state::<Intake>().clip_window(app, &ids, false) else {
        return window;
    };
    // If the selected lines aged out of the active ring while waiting, retain prior context.
    if current.before.is_empty() && !window.before.is_empty() {
        current.before = window.before;
    }
    if current.after.is_empty() && !window.after.is_empty() {
        current.after = window.after;
    }
    current
}

#[allow(clippy::too_many_arguments)]
async fn capture(
    app: &AppHandle,
    service: &MiningService,
    root: PathBuf,
    mut window: ClipWindow,
    timing: ClipTiming,
    mut changes: watch::Receiver<()>,
    wait: Duration,
    remove_video: bool,
) -> Result<PathBuf, String> {
    let deadline = Instant::now() + wait;
    loop {
        let remaining = Duration::from_secs_f64(window.wait_seconds_with(now_epoch(), &timing))
            .min(deadline.saturating_duration_since(Instant::now()));
        if remaining.is_zero() {
            break;
        }
        tokio::select! {
            _ = tokio::time::sleep(remaining) => break,
            result = changes.changed() => if result.is_err() { return Err("Text Feed closed".into()); }
        }
        window = refresh_window(app, window);
    }
    let replay = {
        let _capture_slot = service
            .clip_saves
            .capture
            .acquire()
            .await
            .map_err(|e| e.to_string())?;
        window = refresh_window(app, window);
        let targeted_seconds =
            remove_video.then(|| window.replay_seconds_needed_with(now_epoch(), &timing));
        save_mining_replay_window(app, remove_video, targeted_seconds).await?
    };
    window = refresh_window(app, window);
    let _slot = service
        .clip_saves
        .extraction
        .acquire()
        .await
        .map_err(|e| e.to_string())?;
    let pause = service.pause_history.clone();
    let shared = app
        .state::<crate::settings::Settings>()
        .paths
        .shared
        .clone();
    let temp = service.temp_dir();
    tauri::async_runtime::spawn_blocking(move || {
        let media = MediaTools::discover(Some(&shared), temp);
        let result = window.save_with_options(
            &root,
            &replay.path,
            Some(replay.end_epoch),
            &timing,
            &media,
            &pause,
        );
        if remove_video {
            // A temporary replay must be removed even when clip extraction fails.
            let _ = std::fs::remove_file(&replay.path);
        }
        result
    })
    .await
    .map_err(|e| e.to_string())?
}

fn resolve_replay_end_epoch(saved: &Value, mtime: Option<f64>, fallback_now: f64) -> f64 {
    if let Some(exact) = saved["replayEndEpoch"]
        .as_f64()
        .filter(|v| v.is_finite() && *v > 0.0)
    {
        return exact;
    }
    let requested = saved["requestedEpoch"]
        .as_f64()
        .filter(|v| v.is_finite() && *v > 0.0);
    let completed = saved["completedEpoch"]
        .as_f64()
        .filter(|v| v.is_finite() && *v > 0.0);
    match (mtime, requested, completed) {
        // OBS snapshots the replay buffer at request time and then flushes to disk, so the
        // file's mtime lags the last recorded frame by the disk write duration (~0.5-2s).
        // When the file was written during this request, anchor to request time; if mtime
        // predates the request (e.g. pre-recorded fixtures), keep mtime.
        (Some(mt), Some(req), Some(done)) if mt >= req - 0.5 && mt <= done + 5.0 => req.min(mt),
        (Some(mt), _, _) => mt,
        (None, Some(req), _) => req,
        (None, None, _) => fallback_now,
    }
}

pub(crate) async fn save_stable_replay(app: &AppHandle) -> Result<SavedReplayFile, String> {
    save_mining_replay(app, false).await
}

pub(crate) async fn save_mining_replay(
    app: &AppHandle,
    temporary: bool,
) -> Result<SavedReplayFile, String> {
    save_mining_replay_window(app, temporary, None).await
}

pub(crate) async fn save_mining_replay_window(
    app: &AppHandle,
    temporary: bool,
    seconds: Option<f64>,
) -> Result<SavedReplayFile, String> {
    let obs = app.state::<crate::obs::Obs>();
    let saved = if temporary && obs.native_enabled() {
        obs.native_save_with_options(true, seconds).await
    } else {
        obs.save_replay(app).await
    }
    .map_err(|e| format!("Could not save the replay: {e}"))?;
    let replay = PathBuf::from(
        saved["savedReplayPath"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("Capture backend did not return a saved replay path")?,
    );
    // OBS has already emitted ReplayBufferSaved. Only delayed filesystems need polling.
    let ready = if let Ok(file) = tokio::fs::File::open(&replay).await {
        file.metadata()
            .await
            .is_ok_and(|m| m.is_file() && m.len() > 0)
    } else {
        false
    };
    if !ready
        && !wait_for_stable_file_async(
            replay.clone(),
            Duration::from_secs(10),
            Duration::from_millis(100),
        )
        .await
    {
        return Err("Replay did not finish writing".into());
    }
    let end_epoch = resolve_replay_end_epoch(&saved, file_mtime_epoch(&replay), now_epoch());
    Ok(SavedReplayFile {
        path: replay,
        end_epoch,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replay_end_epoch_prefers_exact_native_timestamp_and_removes_obs_disk_flush_lag() {
        // Native replay supplies the exact frame end timestamp.
        let native = json!({"replayEndEpoch": 1000.25, "requestedEpoch": 1000.0, "completedEpoch": 1001.5});
        assert_eq!(resolve_replay_end_epoch(&native, Some(1001.5), 1002.0), 1000.25);

        // OBS replay written during SaveReplayBuffer: mtime is 1.55s after request due to disk flush.
        let obs = json!({"requestedEpoch": 1000.0, "completedEpoch": 1001.55});
        assert_eq!(resolve_replay_end_epoch(&obs, Some(1001.55), 1001.6), 1000.0);

        // Pre-baked fixture file whose mtime predates the request keeps its fixture mtime.
        assert_eq!(resolve_replay_end_epoch(&obs, Some(900.0), 1001.6), 900.0);

        // Missing mtime falls back to requestedEpoch, then now.
        assert_eq!(resolve_replay_end_epoch(&obs, None, 1001.6), 1000.0);
        assert_eq!(resolve_replay_end_epoch(&json!({}), None, 1001.6), 1001.6);
    }

    #[test]
    fn requested_line_ids_supports_single_id_and_deduplicated_ids() {
        assert_eq!(requested_line_ids(&json!({"id": "a"})), vec!["a"]);
        assert_eq!(
            requested_line_ids(&json!({"ids": ["a", "b", "a", ""], "id": "ignored"})),
            vec!["a", "b"]
        );
        assert!(requested_line_ids(&json!({})).is_empty());
    }
}
