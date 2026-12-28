//! Opt-in Migaku Card Creator media preparation and delivery job coordinator.
//! Reuses GSM's existing line selection, saved clips, replay capture, and media
//! extraction without modifying Anki mining or generic media folder exports.
use super::{
    clip_capture::save_mining_replay_window,
    migaku_delivery::{deliver_files, CancelSignal, DeliveryOutcome},
    reader_media::{select_many, Selection},
    MiningService,
};
use crate::settings::Settings;
use gsm_mining::{
    config::ProfileConfig,
    ffmpeg::MediaTools,
    gateway::StatusCode,
    migaku::{prepare_media, PreparedMedia},
    text::now_epoch,
};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};

const JOB_TIMEOUT: Duration = Duration::from_secs(90);
const MAX_RETAINED_JOBS: usize = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum JobState {
    Queued,
    Capturing,
    WaitingForCreator,
    Delivered,
    ManualReady,
    Cancelled,
    Failed,
}

impl JobState {
    fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Capturing => "capturing",
            Self::WaitingForCreator => "waiting_for_creator",
            Self::Delivered => "delivered",
            Self::ManualReady => "manual_ready",
            Self::Cancelled => "cancelled",
            Self::Failed => "failed",
        }
    }

    fn is_active(self) -> bool {
        matches!(self, Self::Queued | Self::Capturing | Self::WaitingForCreator)
    }
}

struct JobEntry {
    id: String,
    state: JobState,
    message: String,
    has_screenshot: bool,
    has_audio: bool,
    folder: Option<PathBuf>,
    cancel: CancelSignal,
    deadline: Instant,
}

impl JobEntry {
    fn snapshot(&self) -> Value {
        json!({
            "job_id": self.id,
            "state": self.state.as_str(),
            "message": self.message,
            "has_screenshot": self.has_screenshot,
            "has_audio": self.has_audio,
            "folder_ready": self.folder.as_ref().is_some_and(|p| p.is_dir()),
        })
    }
}

#[derive(Default)]
struct JobsState {
    active_id: Option<String>,
    jobs: HashMap<String, JobEntry>,
    order: VecDeque<String>,
}

impl JobsState {
    fn expire_if_needed(&mut self, job_id: &str) {
        let now = Instant::now();
        let Some(entry) = self.jobs.get_mut(job_id) else {
            return;
        };
        if entry.state.is_active() && now >= entry.deadline {
            entry.cancel.cancel();
            if entry.folder.as_ref().is_some_and(|p| p.is_dir()) {
                entry.state = JobState::ManualReady;
                entry.message =
                    "Timed out waiting for Migaku Card Creator. Use Open folder to attach manually."
                        .into();
            } else {
                entry.state = JobState::Failed;
                entry.message = "Migaku media request timed out.".into();
            }
            if self.active_id.as_deref() == Some(job_id) {
                self.active_id = None;
            }
        }
    }

    fn prune(&mut self) {
        while self.jobs.len() > MAX_RETAINED_JOBS {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            if self.active_id.as_deref() == Some(oldest.as_str()) {
                self.order.push_back(oldest);
                break;
            }
            self.jobs.remove(&oldest);
        }
    }
}

#[derive(Default)]
pub(super) struct MigakuJobs(Mutex<JobsState>);

impl MigakuJobs {
    fn start(
        &self,
        replace: bool,
        timeout: Duration,
    ) -> Result<(String, CancelSignal, Instant, Value), (StatusCode, Value)> {
        let mut state = self.0.lock().unwrap();
        if let Some(active_id) = state.active_id.clone() {
            state.expire_if_needed(&active_id);
        }
        if let Some(active_id) = state.active_id.clone() {
            if !replace {
                return Err((
                    StatusCode::CONFLICT,
                    json!({"error": "A Migaku media request is already in progress."}),
                ));
            }
            if let Some(old) = state.jobs.get_mut(&active_id) {
                old.cancel.cancel();
                old.state = JobState::Cancelled;
                old.message = "Replaced by a newer Migaku media request.".into();
            }
            state.active_id = None;
        }
        let job_id = uuid::Uuid::new_v4().simple().to_string();
        let cancel = CancelSignal::new();
        let deadline = Instant::now() + timeout;
        let entry = JobEntry {
            id: job_id.clone(),
            state: JobState::Queued,
            message: "Saving replay…".into(),
            has_screenshot: false,
            has_audio: false,
            folder: None,
            cancel: cancel.clone(),
            deadline,
        };
        let snapshot = entry.snapshot();
        state.active_id = Some(job_id.clone());
        state.jobs.insert(job_id.clone(), entry);
        state.order.push_back(job_id.clone());
        state.prune();
        Ok((job_id, cancel, deadline, snapshot))
    }

    fn set_progress(&self, job_id: &str, next_state: JobState, message: impl Into<String>) {
        let mut state = self.0.lock().unwrap();
        let Some(entry) = state.jobs.get_mut(job_id) else {
            return;
        };
        if !entry.state.is_active() || entry.cancel.is_cancelled() {
            return;
        }
        entry.state = next_state;
        entry.message = message.into();
    }

    fn record_media(&self, job_id: &str, prepared: &PreparedMedia) {
        let mut state = self.0.lock().unwrap();
        let Some(entry) = state.jobs.get_mut(job_id) else {
            return;
        };
        entry.has_screenshot = prepared.screenshot.is_some();
        entry.has_audio = prepared.audio.is_some();
        entry.folder = Some(prepared.folder.clone());
    }

    fn finish(&self, job_id: &str, next_state: JobState, message: impl Into<String>) {
        let mut state = self.0.lock().unwrap();
        if state.active_id.as_deref() == Some(job_id) {
            state.active_id = None;
        }
        let Some(entry) = state.jobs.get_mut(job_id) else {
            return;
        };
        if entry.state == JobState::Cancelled {
            return;
        }
        entry.state = next_state;
        entry.message = message.into();
    }

    fn status(&self, job_id: &str) -> (StatusCode, Value) {
        let mut state = self.0.lock().unwrap();
        state.expire_if_needed(job_id);
        match state.jobs.get(job_id) {
            Some(entry) => (StatusCode::OK, entry.snapshot()),
            None => (
                StatusCode::NOT_FOUND,
                json!({"error": "Migaku media job was not found."}),
            ),
        }
    }

    fn cancel(&self, job_id: &str) -> (StatusCode, Value) {
        let mut state = self.0.lock().unwrap();
        let Some(entry) = state.jobs.get_mut(job_id) else {
            return (
                StatusCode::NOT_FOUND,
                json!({"error": "Migaku media job was not found."}),
            );
        };
        entry.cancel.cancel();
        if entry.state.is_active() {
            entry.state = JobState::Cancelled;
            entry.message = "Migaku media request cancelled.".into();
        }
        let snapshot = entry.snapshot();
        if state.active_id.as_deref() == Some(job_id) {
            state.active_id = None;
        }
        (StatusCode::OK, json!({"cancelled": true, "job": snapshot}))
    }

    fn folder(&self, job_id: &str) -> Result<PathBuf, (StatusCode, Value)> {
        let state = self.0.lock().unwrap();
        let Some(entry) = state.jobs.get(job_id) else {
            return Err((
                StatusCode::NOT_FOUND,
                json!({"error": "Migaku media job was not found."}),
            ));
        };
        let Some(folder) = entry.folder.as_ref().filter(|p| p.is_dir()) else {
            return Err((
                StatusCode::NOT_FOUND,
                json!({"error": "No prepared media folder is available for this job."}),
            ));
        };
        Ok(folder.clone())
    }
}

pub(crate) fn request(app: &AppHandle, path: &str, body: &Value) -> (StatusCode, Value) {
    let Some(rest) = path.strip_prefix("/api/migaku/media") else {
        return (StatusCode::NOT_FOUND, json!({"error": "Unknown Migaku route"}));
    };
    if rest.is_empty() {
        return queue(app, body);
    }
    let Some(rest) = rest.strip_prefix('/') else {
        return (StatusCode::NOT_FOUND, json!({"error": "Unknown Migaku route"}));
    };
    let service = app.state::<Arc<MiningService>>().inner().clone();
    if let Some((job_id, action)) = rest.split_once('/') {
        return match action {
            "cancel" => service.migaku.cancel(job_id),
            "open" => match service.migaku.folder(job_id) {
                Ok(folder) => match crate::native::shell_open_path(&folder) {
                    Ok(()) => (StatusCode::OK, json!({"opened": true})),
                    Err(error) => (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        json!({"error": format!("Could not open media folder: {error}")}),
                    ),
                },
                Err(err) => err,
            },
            _ => (StatusCode::NOT_FOUND, json!({"error": "Unknown Migaku action"})),
        };
    }
    service.migaku.status(rest)
}

fn extract_requested_ids(body: &Value) -> Vec<&str> {
    let mut ids = Vec::new();
    if let Some(arr) = body["ids"].as_array() {
        for value in arr {
            if let Some(id) = value.as_str().filter(|s| !s.is_empty()) {
                if !ids.contains(&id) {
                    ids.push(id);
                }
            }
        }
    }
    if ids.is_empty() {
        if let Some(id) = body["id"].as_str().filter(|s| !s.is_empty()) {
            ids.push(id);
        }
    }
    ids
}

fn queue(app: &AppHandle, body: &Value) -> (StatusCode, Value) {
    let ids = extract_requested_ids(body);
    if ids.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            json!({"error": "Select a dialogue line first."}),
        );
    }
    let service = app.state::<Arc<MiningService>>().inner().clone();
    let config = match service.load_config() {
        Ok(config) => config,
        Err(error) => return (StatusCode::INTERNAL_SERVER_ERROR, json!({"error": error})),
    };
    if !config.screenshot.enabled && !config.audio.enabled {
        return (
            StatusCode::BAD_REQUEST,
            json!({"error": "Enable Screenshot or Audio capture in GSM settings first."}),
        );
    }
    let lines = select_many(app, &service, &config, &ids);
    if lines.is_empty() {
        return (
            StatusCode::NOT_FOUND,
            json!({"error": "This dialogue is no longer available in the replay buffer or saved clips."}),
        );
    }

    let replace = body["replace"].as_bool().unwrap_or(true);
    let (job_id, cancel, deadline, snapshot) = match service.migaku.start(replace, JOB_TIMEOUT) {
        Ok(started) => started,
        Err(err) => return err,
    };

    let app_handle = app.clone();
    let job_id_clone = job_id.clone();
    tauri::async_runtime::spawn(async move {
        run_job(&app_handle, &service, config, lines, &job_id_clone, cancel, deadline).await;
    });

    (StatusCode::ACCEPTED, snapshot)
}

fn targeted_replay_seconds(
    requested_at: f64,
    first: &Selection,
    config: &ProfileConfig,
) -> Option<f64> {
    if !config.paths.remove_video {
        return None;
    }
    let age = (requested_at - first.line.time_epoch).max(0.0);
    let margin = first.line.effective_padding() + config.audio.beginning_offset.abs() + 15.0;
    let max_buffer = config.obs.replay_buffer_duration_seconds.max(30) as f64;
    Some((age + margin).clamp(15.0, max_buffer))
}

fn summary_note(prepared: &PreparedMedia, config: &ProfileConfig) -> &'static str {
    match (prepared.screenshot.is_some(), prepared.audio.is_some()) {
        (true, true) => "Screenshot and voiced audio ready.",
        (true, false) if config.audio.enabled => "Screenshot ready (no confirmed voice audio).",
        (true, false) => "Screenshot ready.",
        (false, true) => "Voiced audio ready.",
        (false, false) => "No media captured.",
    }
}

async fn run_job(
    app: &AppHandle,
    service: &Arc<MiningService>,
    config: ProfileConfig,
    lines: Vec<Selection>,
    job_id: &str,
    cancel: CancelSignal,
    deadline: Instant,
) {
    let first = &lines[0];
    let saved_clip = first
        .saved
        .as_ref()
        .filter(|_| lines.iter().all(|s| s.saved == first.saved))
        .cloned();

    let (video_path, recording_end, remove_temp_video) = match saved_clip {
        Some((path, end)) => (path, end, false),
        None => {
            let requested_at = now_epoch();
            let targeted = targeted_replay_seconds(requested_at, first, &config);
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                service
                    .migaku
                    .finish(job_id, JobState::Failed, "Migaku media request timed out.");
                return;
            }
            let replay_result = tokio::select! {
                _ = cancel.cancelled() => return,
                _ = tokio::time::sleep(remaining) => {
                    service.migaku.finish(job_id, JobState::Failed, "Timed out saving the replay.");
                    return;
                }
                res = save_mining_replay_window(app, config.paths.remove_video, targeted) => res,
            };
            match replay_result {
                Ok(saved) => (saved.path, saved.end_epoch, config.paths.remove_video),
                Err(error) => {
                    crate::desktop_log::warn(app, "migaku", &error);
                    service.migaku.finish(job_id, JobState::Failed, error);
                    return;
                }
            }
        }
    };

    if cancel.is_cancelled() {
        if remove_temp_video {
            let _ = std::fs::remove_file(&video_path);
        }
        return;
    }

    service.migaku.set_progress(
        job_id,
        JobState::Capturing,
        "Capturing screenshot and detecting voice…",
    );

    let remaining = deadline.saturating_duration_since(Instant::now());
    let permit = tokio::select! {
        _ = cancel.cancelled() => {
            if remove_temp_video {
                let _ = std::fs::remove_file(&video_path);
            }
            return;
        }
        _ = tokio::time::sleep(remaining) => {
            if remove_temp_video {
                let _ = std::fs::remove_file(&video_path);
            }
            service.migaku.finish(job_id, JobState::Failed, "Migaku media request timed out.");
            return;
        }
        permit = service.clip_saves.extraction.acquire() => match permit {
            Ok(permit) => permit,
            Err(error) => {
                if remove_temp_video {
                    let _ = std::fs::remove_file(&video_path);
                }
                service.migaku.finish(job_id, JobState::Failed, error.to_string());
                return;
            }
        }
    };

    let shared = app.state::<Settings>().paths.shared.clone();
    let temp_dir = service.temp_dir();
    let fallback_root = temp_dir.join("migaku");
    let media = MediaTools::discover(Some(&shared), temp_dir);
    let pauses = service.pause_history.clone();
    let vad = service.vad.clone();
    let next_epoch = lines.last().and_then(|s| s.next);
    let game_lines: Vec<_> = lines.iter().map(|s| s.line.clone()).collect();
    let config_clone = config.clone();
    let job_id_owned = job_id.to_owned();
    let app_for_log = app.clone();
    let video_for_extract = video_path.clone();

    let extract_result = tauri::async_runtime::spawn_blocking(move || {
        prepare_media(
            &video_for_extract,
            recording_end,
            &game_lines,
            next_epoch,
            &job_id_owned,
            &fallback_root,
            &media,
            &config_clone,
            &pauses,
            &vad,
            chrono::Local::now(),
            |warning| crate::desktop_log::warn(&app_for_log, "migaku", &warning),
        )
    })
    .await;
    drop(permit);

    if remove_temp_video {
        let _ = std::fs::remove_file(&video_path);
    }

    if cancel.is_cancelled() {
        return;
    }

    let prepared = match extract_result {
        Ok(Ok(prepared)) => prepared,
        Ok(Err(error)) => {
            crate::desktop_log::warn(app, "migaku", &error);
            service.migaku.finish(job_id, JobState::Failed, error);
            return;
        }
        Err(error) => {
            service
                .migaku
                .finish(job_id, JobState::Failed, format!("Media extraction task failed: {error}"));
            return;
        }
    };

    service.migaku.record_media(job_id, &prepared);
    let note = summary_note(&prepared, &config);
    let files = prepared.media_files();
    if files.is_empty() {
        service.migaku.finish(
            job_id,
            JobState::Failed,
            "No screenshot or confirmed voice audio was captured for this line.",
        );
        return;
    }

    let service_for_wait = Arc::clone(service);
    let job_id_for_wait = job_id.to_owned();
    let cancel_for_delivery = cancel.clone();
    let delivery = tauri::async_runtime::spawn_blocking(move || {
        deliver_files(&files, &cancel_for_delivery, deadline, || {
            service_for_wait.migaku.set_progress(
                &job_id_for_wait,
                JobState::WaitingForCreator,
                format!("{note} Open or focus Migaku Card Creator to attach."),
            );
        })
    })
    .await;

    match delivery {
        Ok(DeliveryOutcome::Delivered) => {
            service.migaku.finish(
                job_id,
                JobState::Delivered,
                format!("{note} Sent to Migaku Card Creator."),
            );
        }
        Ok(DeliveryOutcome::Cancelled) => {}
        Ok(DeliveryOutcome::ManualFallback(reason)) => {
            service
                .migaku
                .finish(job_id, JobState::ManualReady, format!("{note} {reason}"));
        }
        Err(error) => {
            service.migaku.finish(
                job_id,
                JobState::ManualReady,
                format!("{note} Automatic paste unavailable ({error}). Use Open folder to attach manually."),
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replacing_active_job_cancels_previous_job_immediately() {
        let jobs = MigakuJobs::default();
        let (first_id, first_cancel, _, _) = jobs.start(true, Duration::from_secs(30)).unwrap();
        assert!(!first_cancel.is_cancelled());

        // Non-replacing start conflicts while active
        let conflict = jobs.start(false, Duration::from_secs(30));
        assert_eq!(conflict.unwrap_err().0, StatusCode::CONFLICT);

        // Replacing start cancels first job cleanly
        let (second_id, second_cancel, _, snap) = jobs.start(true, Duration::from_secs(30)).unwrap();
        assert_ne!(first_id, second_id);
        assert!(first_cancel.is_cancelled());
        assert!(!second_cancel.is_cancelled());
        assert_eq!(snap["state"], "queued");

        let (code, first_status) = jobs.status(&first_id);
        assert_eq!(code, StatusCode::OK);
        assert_eq!(first_status["state"], "cancelled");

        // Late finish on cancelled job must not overwrite cancelled state
        jobs.finish(&first_id, JobState::Delivered, "should be ignored");
        assert_eq!(jobs.status(&first_id).1["state"], "cancelled");
    }

    #[test]
    fn cancelling_job_fires_signal_and_allows_subsequent_job() {
        let jobs = MigakuJobs::default();
        let (id, cancel, _, _) = jobs.start(false, Duration::from_secs(30)).unwrap();
        let (code, body) = jobs.cancel(&id);
        assert_eq!(code, StatusCode::OK);
        assert_eq!(body["cancelled"], true);
        assert!(cancel.is_cancelled());
        assert_eq!(jobs.status(&id).1["state"], "cancelled");

        assert!(jobs.start(false, Duration::from_secs(30)).is_ok());
    }

    #[test]
    fn expired_job_with_folder_transitions_to_manual_ready() {
        let dir = tempfile::tempdir().unwrap();
        let jobs = MigakuJobs::default();
        let (id, cancel, _, _) = jobs.start(false, Duration::from_millis(1)).unwrap();
        jobs.record_media(
            &id,
            &PreparedMedia {
                folder: dir.path().to_path_buf(),
                screenshot: Some(dir.path().join("shot.webp")),
                audio: None,
                voice_detected: false,
                audio_duration_seconds: None,
            },
        );
        std::thread::sleep(Duration::from_millis(10));
        let (code, status) = jobs.status(&id);
        assert_eq!(code, StatusCode::OK);
        assert_eq!(status["state"], "manual_ready");
        assert_eq!(status["folder_ready"], true);
        assert!(cancel.is_cancelled());
    }

    #[test]
    fn extracts_deduplicated_ids_from_array_or_single_id() {
        assert_eq!(
            extract_requested_ids(&json!({"ids": ["a", "b", "a", ""]})),
            vec!["a", "b"]
        );
        assert_eq!(extract_requested_ids(&json!({"id": "solo"})), vec!["solo"]);
        assert!(extract_requested_ids(&json!({})).is_empty());
    }
}
