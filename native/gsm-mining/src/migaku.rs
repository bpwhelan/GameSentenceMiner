//! Non-interactive media preparation for Migaku Card Creator delivery.
//! Captures a bounded screenshot and strict voice-only sentence audio on the
//! exact same replay timeline, returning concrete output paths so concurrent
//! exports cannot mix files.
use crate::{
    config::{ProfileConfig, ScreenshotConfig},
    ffmpeg::{MediaTools, ScreenshotOptions},
    pause_gaps::PauseHistory,
    text::{sanitize_filename, GameLine},
    vad::{VadResult, VadSystem},
};
use chrono::{DateTime, Local};
use std::path::{Path, PathBuf};

/// Migaku's general paste handler routes pasted audio clips <= 3 seconds into
/// Word Audio rather than Sentence Audio. Padding short voiced clips slightly
/// past 3 seconds ensures game dialogue lands in Sentence Audio.
pub const MIGAKU_SENTENCE_AUDIO_THRESHOLD_SECONDS: f64 = 3.05;
pub const MIGAKU_SENTENCE_AUDIO_PADDED_SECONDS: f64 = 3.15;
pub const MIGAKU_DEFAULT_LEAD_IN_SECONDS: f64 = 0.15;

#[derive(Debug, Clone)]
pub struct PreparedMedia {
    pub folder: PathBuf,
    pub screenshot: Option<PathBuf>,
    pub audio: Option<PathBuf>,
    pub voice_detected: bool,
    pub audio_duration_seconds: Option<f64>,
}

impl PreparedMedia {
    /// Concrete media files to attach to Migaku Card Creator (image + audio).
    pub fn media_files(&self) -> Vec<PathBuf> {
        let mut files = Vec::with_capacity(2);
        if let Some(path) = self.screenshot.as_ref().filter(|p| p.is_file()) {
            files.push(path.clone());
        }
        if let Some(path) = self.audio.as_ref().filter(|p| p.is_file()) {
            files.push(path.clone());
        }
        files
    }
}

/// Locate the selected dialogue's start time within the saved replay.
/// Returns `None` when the line starts outside the replay buffer rather than
/// falling back to an unrelated part of the video.
pub fn line_position_in_replay(
    recording_end: f64,
    replay_duration: f64,
    line_epoch: f64,
) -> Option<f64> {
    if !recording_end.is_finite()
        || !replay_duration.is_finite()
        || !line_epoch.is_finite()
        || replay_duration <= 0.0
    {
        return None;
    }
    let pos = replay_duration - (recording_end - line_epoch);
    (pos.is_finite() && pos > 0.0 && pos < replay_duration).then_some(pos)
}

/// Pre-card successor boundary for audio and screenshot clamping.
/// Unlike Anki-card exports, pre-card Migaku exports have no `mined_time_epoch`,
/// so they use the next captured dialogue directly when it falls within the replay.
pub fn audio_cutoff_epoch(
    line_epoch: f64,
    next_line_epoch: Option<f64>,
    recording_end: f64,
) -> Option<f64> {
    next_line_epoch
        .filter(|&next| next.is_finite() && next > line_epoch && next < recording_end)
}

/// Choose a screenshot timestamp on the same timeline as the sentence audio,
/// clamped inside the selected dialogue span so large offsets do not spill into
/// the following line.
pub fn screenshot_position(
    line_position: f64,
    replay_duration: f64,
    line_epoch: f64,
    cutoff_epoch: Option<f64>,
    settings: &ScreenshotConfig,
) -> f64 {
    let end = match cutoff_epoch.filter(|&c| c > line_epoch) {
        Some(c) => (line_position + (c - line_epoch)).min(replay_duration),
        None => replay_duration,
    };
    let offset = settings.seconds_after_line;
    let target = match settings.screenshot_timing_setting.as_str() {
        "middle" => (line_position + end) / 2.0 + offset,
        "end" => end - offset,
        _ => line_position + offset,
    };
    let upper = (end - 0.1).max(line_position).min(replay_duration);
    target.max(line_position).min(upper).max(0.001)
}

/// Pick a screenshot format universally accepted by Chromium / Migaku Card Creator.
pub fn migaku_screenshot_extension(settings: &ScreenshotConfig) -> String {
    let configured = settings
        .extension
        .trim()
        .trim_start_matches('.')
        .to_ascii_lowercase();
    if !settings.custom_ffmpeg_settings.trim().is_empty() && !configured.is_empty() {
        return configured;
    }
    match configured.as_str() {
        "png" => "png".into(),
        "jpeg" | "jpg" => "jpeg".into(),
        "webp" => "webp".into(),
        _ => "webp".into(),
    }
}

/// Trim dead air before the first detected speech segment when GSM's VAD
/// `trim_beginning` is disabled, preserving a small natural lead-in.
pub fn audio_lead_trim_seconds(vad_result: &VadResult, config: &ProfileConfig) -> f64 {
    if config.vad.trim_beginning || config.vad.cut_and_splice_segments {
        return 0.0;
    }
    vad_result
        .segments
        .first()
        .map_or(0.0, |seg| (seg.start - MIGAKU_DEFAULT_LEAD_IN_SECONDS).max(0.0))
}

/// Determine whether the audio clip should be re-encoded/padded to WAV for
/// reliable Chromium/Migaku MIME detection and Sentence Audio routing.
pub fn needs_migaku_audio_transcode(source_ext: &str, clip_duration: f64, lead_trim: f64) -> bool {
    if lead_trim > 0.0 || clip_duration <= MIGAKU_SENTENCE_AUDIO_THRESHOLD_SECONDS {
        return true;
    }
    !matches!(
        source_ext.trim().trim_start_matches('.').to_ascii_lowercase().as_str(),
        "wav" | "mp3" | "ogg" | "m4a"
    )
}

/// Build the FFmpeg `-af` filter graph for trimming lead-in and/or padding
/// short voiced clips past Migaku's 3-second Word Audio cutoff.
pub fn build_migaku_audio_filter(lead_trim: f64, clip_duration: f64) -> Option<String> {
    let mut filters = Vec::new();
    if lead_trim > 0.0 {
        filters.push(format!("atrim=start={lead_trim:.4},asetpts=PTS-STARTPTS"));
    }
    if clip_duration <= MIGAKU_SENTENCE_AUDIO_THRESHOLD_SECONDS {
        filters.push(format!(
            "apad=whole_dur={MIGAKU_SENTENCE_AUDIO_PADDED_SECONDS:.2}"
        ));
    }
    (!filters.is_empty()).then(|| filters.join(","))
}

fn reserve_destination_folder(
    output_folder: &str,
    fallback_root: &Path,
    job_id: &str,
    sentence: &str,
    now: DateTime<Local>,
) -> Result<(PathBuf, PathBuf, String), String> {
    let trimmed_output = output_folder.trim();
    let (parent, base) = if !trimmed_output.is_empty() {
        let name: String = sanitize_filename(sentence.trim())
            .chars()
            .take(32)
            .collect();
        let name = if name.trim().is_empty() {
            "line"
        } else {
            name.trim()
        };
        let parent = Path::new(trimmed_output)
            .join("Migaku")
            .join(now.format("%Y-%m/%d").to_string());
        let base = format!("{name}_{}", now.format("%H-%M-%S"));
        (parent, base)
    } else {
        (fallback_root.to_path_buf(), format!("job-{job_id}"))
    };
    std::fs::create_dir_all(&parent).map_err(|e| format!("Could not create Migaku media directory: {e}"))?;
    let stage = tempfile::Builder::new()
        .prefix(".gsm-migaku-")
        .tempdir_in(&parent)
        .map_err(|e| format!("Could not create Migaku staging directory: {e}"))?;
    Ok((parent, stage.keep(), base))
}

fn publish_staged(staged: &Path, parent: &Path, base: &str) -> Result<PathBuf, String> {
    let mut entries = std::fs::read_dir(staged)
        .map_err(|e| e.to_string())?
        .map(|entry| entry.map(|e| e.file_name()))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    entries.sort();
    let mut destination = parent.join(base);
    loop {
        match std::fs::create_dir(&destination) {
            Ok(()) => break,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                destination = parent.join(format!("{base}_{}", uuid::Uuid::new_v4().simple()));
            }
            Err(e) => return Err(e.to_string()),
        }
    }
    for (i, name) in entries.iter().enumerate() {
        if let Err(e) = std::fs::rename(staged.join(name), destination.join(name)) {
            for moved in &entries[..i] {
                let _ = std::fs::remove_file(destination.join(moved));
            }
            let _ = std::fs::remove_dir(&destination);
            return Err(e.to_string());
        }
    }
    let _ = std::fs::remove_dir_all(staged);
    Ok(destination)
}

/// Extract screenshot and strict voice-only sentence audio for one or more
/// selected dialogue lines and publish them into a unique folder.
#[allow(clippy::too_many_arguments)]
pub fn prepare_media(
    video_path: &Path,
    recording_end: f64,
    lines: &[GameLine],
    next_line_epoch: Option<f64>,
    job_id: &str,
    fallback_root: &Path,
    media: &MediaTools,
    config: &ProfileConfig,
    pauses: &PauseHistory,
    vad: &VadSystem,
    now: DateTime<Local>,
    mut warn: impl FnMut(String),
) -> Result<PreparedMedia, String> {
    let first = lines.first().ok_or("No dialogue lines selected.")?;
    let replay_duration = media.get_video_duration(video_path);
    let line_position = line_position_in_replay(recording_end, replay_duration, first.time_epoch)
        .ok_or("This dialogue is outside the saved replay buffer. Choose a newer line.")?;
    let cutoff = audio_cutoff_epoch(first.time_epoch, next_line_epoch, recording_end);

    let full_text = lines
        .iter()
        .map(|l| l.text.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    let game_name = if first.scene.trim().is_empty() {
        "Migaku"
    } else {
        first.scene.trim()
    };

    let scratch = tempfile::Builder::new()
        .prefix("migaku-work-")
        .tempdir_in(&media.temp_dir)
        .map_err(|e| format!("Could not create scratch directory: {e}"))?;
    let tools = MediaTools {
        temp_dir: scratch.path().to_owned(),
        ..media.clone()
    };

    let (parent, stage_path, base) =
        reserve_destination_folder(&config.paths.output_folder, fallback_root, job_id, &full_text, now)?;
    struct StageCleanup(Option<PathBuf>);
    impl Drop for StageCleanup {
        fn drop(&mut self) {
            if let Some(dir) = self.0.take() {
                let _ = std::fs::remove_dir_all(dir);
            }
        }
    }
    let mut stage_guard = StageCleanup(Some(stage_path.clone()));

    std::fs::write(stage_path.join("sentence.txt"), &full_text)
        .map_err(|e| format!("Could not write sentence.txt: {e}"))?;

    let mut screenshot_name: Option<std::ffi::OsString> = None;
    if config.screenshot.enabled {
        let ts = screenshot_position(
            line_position,
            replay_duration,
            first.time_epoch,
            cutoff,
            &config.screenshot,
        );
        match tools.get_raw_screenshot(video_path, ts, game_name).and_then(|raw| {
            let ext = migaku_screenshot_extension(&config.screenshot);
            let target = stage_path.join(format!("screenshot.{ext}"));
            tools.encode_screenshot(
                &raw,
                game_name,
                config,
                ScreenshotOptions {
                    source_video_path: Some(video_path),
                    screenshot_timing: Some(ts),
                    output_path: Some(&target),
                    already_processed: false,
                },
            )
        }) {
            Ok(encoded) if encoded.is_file() => {
                screenshot_name = encoded.file_name().map(std::ffi::OsStr::to_os_string);
            }
            Ok(_) => warn("Screenshot encoding produced no output file.".into()),
            Err(error) => warn(format!("Screenshot capture failed: {error}")),
        }
    }

    let mut audio_name: Option<std::ffi::OsString> = None;
    let mut voice_detected = false;
    let mut audio_duration_seconds = None;
    if config.audio.enabled {
        match tools.get_audio_and_trim(
            video_path,
            first,
            cutoff,
            Some(recording_end),
            pauses,
            config,
        ) {
            Ok((_, trimmed, _, _, _)) if trimmed.is_file() => {
                let resolved_source: Option<(PathBuf, f64)> = if config.vad.do_vad_postprocessing {
                    let vad_target = scratch
                        .path()
                        .join(format!("voice.{}", config.audio.extension));
                    let vad_result = vad.trim_audio_with_vad(
                        &tools,
                        &trimmed,
                        &vad_target,
                        Some(first),
                        cutoff.is_some(),
                        config,
                    );
                    if !vad_result.error.is_empty() {
                        warn(format!("Voice detection warning: {}", vad_result.error));
                    }
                    let output_path = PathBuf::from(&vad_result.output_audio);
                    if vad_result.voice_detected && vad_result.success && output_path.is_file() {
                        let lead = audio_lead_trim_seconds(&vad_result, config);
                        Some((output_path, lead))
                    } else {
                        None
                    }
                } else {
                    Some((trimmed, 0.0))
                };

                if let Some((source_path, lead)) = resolved_source {
                    let raw_len = tools.get_audio_length(&source_path);
                    let clip_duration = (raw_len - lead).max(0.0);
                    if clip_duration > 0.0 {
                        let source_ext = source_path
                            .extension()
                            .and_then(|e| e.to_str())
                            .unwrap_or("");
                        if needs_migaku_audio_transcode(source_ext, clip_duration, lead) {
                            let dest = stage_path.join("sentence-audio.wav");
                            let mut args = vec![
                                "-hide_banner".into(),
                                "-loglevel".into(),
                                "error".into(),
                                "-nostdin".into(),
                                "-y".into(),
                                "-i".into(),
                                source_path.to_string_lossy().into_owned(),
                                "-vn".into(),
                            ];
                            if let Some(filter) = build_migaku_audio_filter(lead, clip_duration) {
                                args.extend(["-af".into(), filter]);
                            }
                            args.extend([
                                "-c:a".into(),
                                "pcm_s16le".into(),
                                dest.to_string_lossy().into_owned(),
                            ]);
                            match tools.run_ffmpeg_checked(&args, 0) {
                                Ok(_) if dest.is_file() => {
                                    audio_name = dest.file_name().map(std::ffi::OsStr::to_os_string);
                                    voice_detected = true;
                                    audio_duration_seconds = Some(clip_duration);
                                }
                                Ok(_) => warn("Audio transcoding produced no output file.".into()),
                                Err(error) => warn(format!("Audio transcoding failed: {error}")),
                            }
                        } else {
                            let dest = stage_path.join(format!("sentence-audio.{source_ext}"));
                            match std::fs::copy(&source_path, &dest) {
                                Ok(_) if dest.is_file() => {
                                    audio_name = dest.file_name().map(std::ffi::OsStr::to_os_string);
                                    voice_detected = true;
                                    audio_duration_seconds = Some(clip_duration);
                                }
                                Ok(_) => warn("Audio copy produced no output file.".into()),
                                Err(error) => warn(format!("Audio copy failed: {error}")),
                            }
                        }
                    }
                }
            }
            Ok(_) => warn("Audio extraction produced no output file.".into()),
            Err(error) => warn(format!("Audio extraction failed: {error}")),
        }
    }

    if screenshot_name.is_none() && audio_name.is_none() {
        return Err("No screenshot or confirmed voice audio was captured for this line.".into());
    }

    let destination = publish_staged(&stage_path, &parent, &base)?;
    stage_guard.0 = None;

    Ok(PreparedMedia {
        screenshot: screenshot_name.map(|n| destination.join(n)),
        audio: audio_name.map(|n| destination.join(n)),
        folder: destination,
        voice_detected,
        audio_duration_seconds,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vad::Segment;

    #[test]
    fn line_position_rejects_out_of_buffer_and_invalid_timings() {
        assert_eq!(line_position_in_replay(1000.0, 60.0, 990.0), Some(50.0));
        assert_eq!(line_position_in_replay(1000.0, 60.0, 940.0), None);
        assert_eq!(line_position_in_replay(1000.0, 60.0, 935.0), None);
        assert_eq!(line_position_in_replay(1000.0, 60.0, 1000.0), None);
        assert_eq!(line_position_in_replay(1000.0, 60.0, 1005.0), None);
        assert_eq!(line_position_in_replay(1000.0, 0.0, 990.0), None);
        assert_eq!(line_position_in_replay(f64::NAN, 60.0, 990.0), None);
    }

    #[test]
    fn audio_cutoff_uses_explicit_successor_within_replay() {
        assert_eq!(audio_cutoff_epoch(100.0, Some(104.5), 110.0), Some(104.5));
        assert_eq!(audio_cutoff_epoch(100.0, Some(100.0), 110.0), None);
        assert_eq!(audio_cutoff_epoch(100.0, Some(99.0), 110.0), None);
        assert_eq!(audio_cutoff_epoch(100.0, Some(110.0), 110.0), None);
        assert_eq!(audio_cutoff_epoch(100.0, Some(115.0), 110.0), None);
        assert_eq!(audio_cutoff_epoch(100.0, None, 110.0), None);
    }

    #[test]
    fn screenshot_position_respects_strategy_and_clamps_to_successor() {
        let mut cfg = ScreenshotConfig::default();
        cfg.screenshot_timing_setting = "beginning".into();
        cfg.seconds_after_line = 2.0;
        // Normal beginning offset inside a 5s line (pos 20..25 in 60s replay)
        assert!((screenshot_position(20.0, 60.0, 100.0, Some(105.0), &cfg) - 22.0).abs() < 1e-6);

        // Large offset must not spill into next line (clamped to end - 0.1 = 24.9)
        cfg.seconds_after_line = 10.0;
        assert!((screenshot_position(20.0, 60.0, 100.0, Some(105.0), &cfg) - 24.9).abs() < 1e-6);

        // Middle strategy
        cfg.screenshot_timing_setting = "middle".into();
        cfg.seconds_after_line = 0.0;
        assert!((screenshot_position(20.0, 60.0, 100.0, Some(105.0), &cfg) - 22.5).abs() < 1e-6);

        // End strategy
        cfg.screenshot_timing_setting = "end".into();
        cfg.seconds_after_line = 0.5;
        assert!((screenshot_position(20.0, 60.0, 100.0, Some(105.0), &cfg) - 24.5).abs() < 1e-6);

        // Without successor, uses replay duration
        cfg.screenshot_timing_setting = "middle".into();
        cfg.seconds_after_line = 0.0;
        assert!((screenshot_position(20.0, 30.0, 100.0, None, &cfg) - 25.0).abs() < 1e-6);
    }

    #[test]
    fn screenshot_extension_normalizes_avif_to_webp_unless_custom_ffmpeg() {
        let mut cfg = ScreenshotConfig::default();
        cfg.extension = "avif".into();
        assert_eq!(migaku_screenshot_extension(&cfg), "webp");

        cfg.extension = "png".into();
        assert_eq!(migaku_screenshot_extension(&cfg), "png");

        cfg.extension = "jpg".into();
        assert_eq!(migaku_screenshot_extension(&cfg), "jpeg");

        cfg.extension = "avif".into();
        cfg.custom_ffmpeg_settings = "-c:v libsvtav1".into();
        assert_eq!(migaku_screenshot_extension(&cfg), "avif");
    }

    #[test]
    fn short_voiced_clips_and_lead_in_build_expected_filters() {
        assert_eq!(
            build_migaku_audio_filter(0.0, 1.8).as_deref(),
            Some("apad=whole_dur=3.15")
        );
        assert_eq!(
            build_migaku_audio_filter(0.85, 2.2).as_deref(),
            Some("atrim=start=0.8500,asetpts=PTS-STARTPTS,apad=whole_dur=3.15")
        );
        assert_eq!(
            build_migaku_audio_filter(0.85, 4.5).as_deref(),
            Some("atrim=start=0.8500,asetpts=PTS-STARTPTS")
        );
        assert_eq!(build_migaku_audio_filter(0.0, 4.5), None);

        assert!(needs_migaku_audio_transcode("mp3", 2.9, 0.0));
        assert!(needs_migaku_audio_transcode("mp3", 4.5, 0.5));
        assert!(needs_migaku_audio_transcode("opus", 4.5, 0.0));
        assert!(!needs_migaku_audio_transcode("mp3", 4.5, 0.0));
        assert!(!needs_migaku_audio_transcode("wav", 4.5, 0.0));
    }

    #[test]
    fn audio_lead_trim_preserves_small_lead_in_only_when_beginning_not_trimmed() {
        let mut cfg = ProfileConfig::default();
        let mut vr = VadResult::new(true, 0.0, 3.0, "FIRERED");
        vr.segments = vec![Segment { start: 1.0, end: 2.5 }];

        cfg.vad.trim_beginning = false;
        cfg.vad.cut_and_splice_segments = false;
        assert!((audio_lead_trim_seconds(&vr, &cfg) - 0.85).abs() < 1e-6);

        cfg.vad.trim_beginning = true;
        assert_eq!(audio_lead_trim_seconds(&vr, &cfg), 0.0);

        cfg.vad.trim_beginning = false;
        cfg.vad.cut_and_splice_segments = true;
        assert_eq!(audio_lead_trim_seconds(&vr, &cfg), 0.0);
    }
}
