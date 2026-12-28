use super::{directories, folders, GameLine, PauseHistory, MANIFEST_NAME};
use crate::{
    config::ProfileConfig,
    ffmpeg::{file_mtime_epoch, MediaTools},
    text::sanitize_filename,
};
use chrono::{DateTime, Local};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    fs, io,
    path::{Path, PathBuf},
    time::{Duration, UNIX_EPOCH},
};

pub const CONTEXT_PADDING_SECONDS: f64 = 2.0;
pub const MIN_AFTER_SELECTED_SECONDS: f64 = 6.0;
pub const NO_NEXT_LINE_TAIL_SECONDS: f64 = 20.0;
pub const MAX_CONTEXT_SPAN_SECONDS: f64 = 30.0;
pub const MAX_WAIT_SECONDS: f64 = 20.0;
const REPLAY_BUFFER_SAFETY_MARGIN: f64 = 5.0;
const CLOCK_JITTER_TOLERANCE: f64 = 1.0;

#[derive(Debug, Clone, Copy)]
pub struct ClipTiming {
    /// Extra footage kept before the earliest line in the clip (in addition to source padding).
    pub pre_padding: f64,
    /// Extra footage kept after the latest nearby following line.
    pub post_padding: f64,
    /// Minimum footage kept after the last selected line even when a next line arrives quickly.
    pub min_after_selected: f64,
    /// Footage kept after the last selected line when no nearby next line has arrived.
    pub no_next_line_tail: f64,
    /// Maximum distance before/after the selected span that context lines may expand the clip.
    pub max_context_span: f64,
    /// Maximum seconds to wait for following footage before saving the replay.
    pub max_wait: f64,
    /// Active replay buffer length so waiting never lets the selected line age out.
    pub replay_buffer_seconds: Option<f64>,
}

impl Default for ClipTiming {
    fn default() -> Self {
        Self {
            pre_padding: CONTEXT_PADDING_SECONDS,
            post_padding: CONTEXT_PADDING_SECONDS,
            min_after_selected: MIN_AFTER_SELECTED_SECONDS,
            no_next_line_tail: NO_NEXT_LINE_TAIL_SECONDS,
            max_context_span: MAX_CONTEXT_SPAN_SECONDS,
            max_wait: MAX_WAIT_SECONDS,
            replay_buffer_seconds: None,
        }
    }
}

impl ClipTiming {
    pub fn from_config(config: &ProfileConfig) -> Self {
        let neg_audio_offset = (-config.audio.beginning_offset).max(0.0);
        let neg_screenshot_offset = (-config.screenshot.seconds_after_line).max(0.0);
        let pre_padding = CONTEXT_PADDING_SECONDS
            .max(neg_audio_offset + 1.0)
            .max(neg_screenshot_offset + 1.0);
        let pos_audio_end = config.audio.pre_vad_end_offset.max(0.0);
        let post_padding = CONTEXT_PADDING_SECONDS.max(pos_audio_end + 1.0);
        let pos_screenshot = config.screenshot.seconds_after_line.max(0.0);
        let min_after_selected = MIN_AFTER_SELECTED_SECONDS
            .max(pos_screenshot + 2.0)
            .max(post_padding + 2.0);
        let no_next_line_tail = NO_NEXT_LINE_TAIL_SECONDS.max(min_after_selected);
        let max_wait = MAX_WAIT_SECONDS.max(min_after_selected).min(30.0);
        let replay_buffer_seconds = (config.obs.replay_buffer_duration_seconds > 0)
            .then_some(config.obs.replay_buffer_duration_seconds as f64);
        Self {
            pre_padding,
            post_padding,
            min_after_selected,
            no_next_line_tail,
            max_context_span: MAX_CONTEXT_SPAN_SECONDS,
            max_wait,
            replay_buffer_seconds,
        }
    }
}

#[derive(Deserialize)]
struct SelectedLine {
    id: String,
    #[serde(default)]
    role: Option<String>,
}
#[derive(Deserialize)]
struct ManifestLines {
    lines: Vec<SelectedLine>,
}

fn manifest_selected_ids(folder: &Path) -> Option<Vec<String>> {
    let bytes = fs::read(folder.join(MANIFEST_NAME)).ok()?;
    let manifest = serde_json::from_slice::<ManifestLines>(&bytes).ok()?;
    Some(
        manifest
            .lines
            .into_iter()
            .filter(|l| l.role.as_deref() == Some("selected"))
            .map(|l| l.id)
            .collect(),
    )
}

fn selects(folder: &Path, id: &str) -> bool {
    manifest_selected_ids(folder).is_some_and(|ids| ids.iter().any(|s| s == id))
}

fn selects_exact(folder: &Path, expected: &[&str]) -> bool {
    manifest_selected_ids(folder).is_some_and(|ids| {
        ids.len() == expected.len() && ids.iter().zip(expected).all(|(a, b)| a == b)
    })
}

pub fn find_saved_folder(root: &Path, id: &str) -> Option<PathBuf> {
    folders(root).find(|folder| selects(folder, id))
}

fn line_folder_prefix(root: &Path, line: &GameLine) -> (PathBuf, String) {
    let date = local_time(line.first_seen_time_epoch.unwrap_or(line.time_epoch));
    (
        root.join(date.format("%Y-%m-%d").to_string()),
        date.format("%H-%M-%S-%3f_").to_string(),
    )
}

pub(super) fn saved_folders_for_line<'a>(
    root: &'a Path,
    line: &'a GameLine,
) -> impl Iterator<Item = PathBuf> + 'a {
    let (day, prefix) = line_folder_prefix(root, line);
    let preferred = directories(&day).into_iter().filter(move |p| {
        p.file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|s| s.starts_with(&prefix))
    });
    // Defer walking the library until all matching timestamped copies fail.
    preferred
        .chain(std::iter::once(root).flat_map(folders))
        .filter(move |p| selects(p, &line.id))
}

#[derive(Debug, Clone)]
pub struct ClipWindow {
    pub selected: Vec<GameLine>,
    pub before: Vec<GameLine>,
    pub after: Vec<GameLine>,
}

fn local_time(epoch: f64) -> DateTime<Local> {
    DateTime::from_timestamp_micros((epoch * 1e6).round() as i64)
        .unwrap_or_default()
        .with_timezone(&Local)
}

impl ClipWindow {
    pub fn single(selected: GameLine, before: Vec<GameLine>, after: Vec<GameLine>) -> Self {
        Self {
            selected: vec![selected],
            before,
            after,
        }
    }

    pub fn selected_ids(&self) -> Vec<&str> {
        self.selected.iter().map(|l| l.id.as_str()).collect()
    }

    fn selected_span(&self) -> Option<(f64, f64)> {
        let first = self.selected.first()?.time_epoch;
        let (min_t, max_t) = self
            .selected
            .iter()
            .fold((first, first), |(lo, hi), l| (lo.min(l.time_epoch), hi.max(l.time_epoch)));
        Some((min_t, max_t))
    }

    fn lines(&self) -> impl Iterator<Item = (&GameLine, &'static str)> {
        self.before
            .iter()
            .map(|l| (l, "previous"))
            .chain(self.selected.iter().map(|l| (l, "selected")))
            .chain(self.after.iter().map(|l| (l, "next")))
    }

    /// Single source of truth for the desired wall-clock clip span used by waiting,
    /// targeted replay length estimation, and final segment cutting.
    pub fn bounds(&self, timing: &ClipTiming) -> (f64, f64) {
        let Some((sel_min, sel_max)) = self.selected_span() else {
            return (0.0, 0.0);
        };
        let pre = timing.pre_padding.max(0.0);
        let post = timing.post_padding.max(0.0);
        let span = timing.max_context_span.max(0.0);

        let mut start = self
            .selected
            .iter()
            .map(|l| l.time_epoch - l.effective_padding().max(0.0) - pre)
            .reduce(f64::min)
            .unwrap_or(sel_min - pre);
        for line in &self.before {
            let delta = sel_min - line.time_epoch;
            if delta >= -CLOCK_JITTER_TOLERANCE && delta <= span {
                start = start.min(line.time_epoch - line.effective_padding().max(0.0) - pre);
            }
        }

        let latest_nearby_after = self
            .after
            .iter()
            .filter(|line| {
                let delta = line.time_epoch - sel_max;
                delta >= -CLOCK_JITTER_TOLERANCE && delta <= span
            })
            .map(|line| line.time_epoch.max(sel_max))
            .reduce(f64::max);

        let end = match latest_nearby_after {
            Some(after_t) => (after_t + post).max(sel_max + timing.min_after_selected.max(0.0)),
            None => sel_max + timing.no_next_line_tail.max(0.0),
        };
        (start, end.max(start))
    }

    pub fn wait_seconds(&self, now: f64) -> f64 {
        self.wait_seconds_with(now, &ClipTiming::default())
    }

    pub fn wait_seconds_with(&self, now: f64, timing: &ClipTiming) -> f64 {
        let Some((sel_min, _)) = self.selected_span() else {
            return 0.0;
        };
        let (start, mut end) = self.bounds(timing);
        if let Some(buffer) = timing
            .replay_buffer_seconds
            .filter(|b| b.is_finite() && *b > 0.0)
        {
            // Never wait so long that the earliest selected line ages out of the replay buffer.
            let safe_end = (sel_min + (buffer - REPLAY_BUFFER_SAFETY_MARGIN).max(0.0)).max(start);
            end = end.min(safe_end);
        }
        (end - now).clamp(0.0, timing.max_wait.max(0.0))
    }

    pub fn replay_seconds_needed(&self, now: f64) -> f64 {
        self.replay_seconds_needed_with(now, &ClipTiming::default())
    }

    pub fn replay_seconds_needed_with(&self, now: f64, timing: &ClipTiming) -> f64 {
        let (start, _) = self.bounds(timing);
        (now - start + 10.0).max(15.0)
    }

    pub fn offsets(&self, replay_end: f64, length: f64) -> Result<(f64, f64), String> {
        self.offsets_with(replay_end, length, &ClipTiming::default())
    }

    pub fn offsets_with(
        &self,
        replay_end: f64,
        length: f64,
        timing: &ClipTiming,
    ) -> Result<(f64, f64), String> {
        let Some((sel_min, _)) = self.selected_span() else {
            return Err("No lines selected for clip.".into());
        };
        if length <= 0. || !length.is_finite() {
            return Err("Could not read the replay duration.".into());
        }
        if !replay_end.is_finite() {
            return Err("Could not read the replay timestamp.".into());
        }
        let origin = replay_end - length;
        if sel_min < origin {
            return Err(
                "The line is older than the replay buffer, so its clip can no longer be saved."
                    .into(),
            );
        }
        let (start, end) = self.bounds(timing);
        let (start, end) = ((start - origin).max(0.), (end - origin).min(length));
        if end <= start {
            return Err("The selected line is outside this replay.".into());
        }
        Ok((start, end))
    }

    pub fn entries(&self, start: f64, end: f64) -> Vec<Value> {
        self.lines()
            .filter(|(line, role)| *role == "selected" || (start..=end).contains(&line.time_epoch))
            .map(|(line, role)| {
                json!({
                    "id": line.id,
                    "text": line.text,
                    "time": local_time(line.time_epoch).format("%Y-%m-%dT%H:%M:%S%.6f").to_string(),
                    "role": role,
                    "scene": line.scene,
                    "source": line.source,
                    "source_padding": line.effective_padding()
                })
            })
            .collect()
    }

    fn folder_prefix(&self, root: &Path) -> Option<(PathBuf, String)> {
        let first = self.selected.first()?;
        Some(line_folder_prefix(root, first))
    }

    pub fn existing(&self, root: &Path) -> Option<PathBuf> {
        let (day, prefix) = self.folder_prefix(root)?;
        let expected = self.selected_ids();
        directories(&day).into_iter().find(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|s| s.starts_with(&prefix))
                && selects_exact(p, &expected)
        })
    }

    pub fn save(
        &self,
        root: &Path,
        replay: &Path,
        media: &MediaTools,
        history: &PauseHistory,
    ) -> Result<PathBuf, String> {
        self.save_with_options(root, replay, None, &ClipTiming::default(), media, history)
    }

    pub fn save_with_options(
        &self,
        root: &Path,
        replay: &Path,
        replay_end_override: Option<f64>,
        timing: &ClipTiming,
        media: &MediaTools,
        history: &PauseHistory,
    ) -> Result<PathBuf, String> {
        let first = self.selected.first().ok_or("No lines selected for clip.")?;
        if let Some(folder) = self.existing(root) {
            return Ok(folder);
        }
        let replay_end = replay_end_override
            .filter(|v| v.is_finite() && *v > 0.0)
            .or_else(|| file_mtime_epoch(replay))
            .ok_or("Could not read replay modification time")?;
        let length = media.get_video_duration(replay);
        let (start, end) = self.offsets_with(replay_end, length, timing)?;
        let (day, prefix) = line_folder_prefix(root, first);
        let err = |e: io::Error| e.to_string();
        fs::create_dir_all(&day).map_err(err)?;
        let staged = tempfile::Builder::new()
            .prefix(".gsm-clip-writing-")
            .tempdir_in(&day)
            .map_err(err)?;
        let name = format!(
            "clip.{}",
            replay
                .extension()
                .and_then(|s| s.to_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("mkv")
        );
        let video = staged.path().join(&name);
        let actual = media
            .copy_replay_segment(replay, start, end, &video)
            .ok_or("FFmpeg could not copy the selected replay segment")?;
        let clip_length = media.get_video_duration(&video);
        if clip_length <= 0. {
            return Err("FFmpeg produced an empty clip".into());
        }
        let clip_start = replay_end - length + actual;
        let clip_end = clip_start + clip_length;
        let modified = Duration::try_from_secs_f64(clip_end)
            .ok()
            .and_then(|t| UNIX_EPOCH.checked_add(t))
            .ok_or("Invalid clip timestamp")?;
        fs::OpenOptions::new()
            .write(true)
            .open(&video)
            .and_then(|f| f.set_modified(modified))
            .map_err(err)?;
        let manifest = json!({"lines":self.entries(clip_start,clip_end),"clip":{"file":name,
            "end_time":local_time(clip_end).format("%Y-%m-%dT%H:%M:%S%.6f").to_string()},"pauses":history.get_pauses_between(clip_start,clip_end)});
        let manifest_path = staged.path().join("ready.json");
        fs::write(&manifest_path, manifest.to_string()).map_err(err)?;

        let raw_label: String = sanitize_filename(first.text.trim())
            .chars()
            .take(32)
            .collect();
        // Windows strips trailing dots and spaces from folder names during CreateDirectory.
        let label = raw_label.trim_matches(|c: char| c.is_whitespace() || c == '.');
        let label = if label.is_empty() { "line" } else { label };
        let stem = format!("{prefix}{label}");
        let mut folder = day.join(&stem);
        for suffix in 2.. {
            match fs::create_dir(&folder) {
                Ok(()) => break,
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                    folder = day.join(format!("{stem}_{suffix}"))
                }
                Err(e) => return Err(e.to_string()),
            }
        }
        // A manifest is the commit marker. Interrupted exports never appear as saved clips.
        let final_video = folder.join(name);
        if let Err(e) = fs::rename(&video, &final_video) {
            let _ = fs::remove_dir(&folder);
            return Err(e.to_string());
        }
        if let Err(e) = fs::rename(manifest_path, folder.join(MANIFEST_NAME)) {
            let _ = fs::remove_file(final_video);
            let _ = fs::remove_dir(&folder);
            return Err(e.to_string());
        }
        Ok(folder)
    }
}
