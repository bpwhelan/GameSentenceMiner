//! Optional full-session archive, independent of the bounded replay history.
//! Spool files survive interruption and are removed only after a successful mux.

use crate::replay::{
    error, hidden_command, pin_segment, read_segments, video_packet_timing, wait_child_cancel,
};
use crate::session::SavedReplay;
use kimochi_capture::audio::AudioRing;
use kimochi_capture::Result;
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::AtomicBool;
use std::time::Duration;

const RATE: u32 = 48_000;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ArchiveInfo {
    pub directory: PathBuf,
    pub output_path: PathBuf,
    pub source_id: String,
    #[serde(default)]
    pub capture_cropped: bool,
    pub start_ms: Option<f64>,
    pub end_ms: Option<f64>,
    pub ready: bool,
    #[serde(default)]
    pub video_seconds: f64,
}

pub struct Archive {
    pub info: ArchiveInfo,
    audio: BufWriter<File>,
    playlist: BufWriter<File>,
    samples: u64,
    video_end: f64,
}

impl Archive {
    pub fn new(output_path: &Path, source_id: &str, capture_cropped: bool) -> Result<Self> {
        let parent = output_path
            .parent()
            .ok_or_else(|| error("longplay", "Missing output folder"))?;
        fs::create_dir_all(parent).map_err(|e| error("longplay", e))?;
        if !output_path.is_absolute() || output_path.exists() {
            return Err(error(
                "longplay",
                "Longplay requires a new, absolute output path",
            ));
        }
        let directory = tempfile::Builder::new()
            .prefix(".gsm-longplay-")
            .tempdir_in(parent)
            .map_err(|e| error("longplay", e))?
            .keep();
        let audio = BufWriter::new(
            File::create(directory.join("audio.pcm")).map_err(|e| error("longplay", e))?,
        );
        let playlist = BufWriter::new(
            File::create(directory.join("replay.txt")).map_err(|e| error("longplay", e))?,
        );
        Ok(Self {
            info: ArchiveInfo {
                capture_cropped,
                directory,
                output_path: output_path.into(),
                source_id: source_id.into(),
                start_ms: None,
                end_ms: None,
                ready: false,
                video_seconds: 0.0,
            },
            audio,
            playlist,
            samples: 0,
            video_end: 0.0,
        })
    }

    pub fn checkpoint(
        &mut self,
        spool: &Path,
        ring: &AudioRing,
        start_ms: f64,
        duration: f64,
        finalizing: bool,
    ) -> Result<()> {
        for segment in read_segments(spool)? {
            if segment.end <= self.video_end + 0.0001 {
                continue;
            }
            if segment.start > self.video_end + 0.001 {
                return Err(error(
                    "longplay",
                    "Recording archive is missing a video segment",
                ));
            }
            let target = self.info.directory.join(&segment.name);
            pin_segment(&spool.join(&segment.name), &target).map_err(|e| error("longplay", e))?;
            writeln!(
                self.playlist,
                "file '{}'\nduration {:.9}",
                segment.name,
                segment.end - segment.start
            )
            .map_err(|e| error("longplay", e))?;
            self.video_end = segment.end;
        }
        // Allow delayed device packets to arrive before committing silence.
        let end_samples = ((if finalizing {
            duration
        } else {
            (duration - 0.5).max(0.0)
        }) * RATE as f64)
            .round() as u64;
        let begin = start_ms + self.samples as f64 * 1000.0 / RATE as f64;
        let end = start_ms + end_samples as f64 * 1000.0 / RATE as f64;
        let clip = ring.snapshot(begin, end);
        for index in self.samples..end_samples {
            let time = start_ms + index as f64 * 1000.0 / RATE as f64;
            let value = clip
                .as_ref()
                .map(|clip| {
                    let offset = (time - clip.start_ms) * clip.sample_rate as f64 / 1000.0;
                    if offset < 0.0 {
                        return 0.0;
                    }
                    let i = offset.floor() as usize;
                    let left = clip.samples.get(i).copied().unwrap_or(0.0);
                    let right = clip.samples.get(i + 1).copied().unwrap_or(left);
                    left + (right - left) * offset.fract() as f32
                })
                .unwrap_or(0.0);
            self.audio
                .write_all(&((value.clamp(-1.0, 1.0) * i16::MAX as f32) as i16).to_le_bytes())
                .map_err(|e| error("longplay", e))?;
        }
        self.samples = end_samples;
        self.audio
            .flush()
            .and_then(|_| self.playlist.flush())
            .map_err(|e| error("longplay", e))?;
        self.info.start_ms = Some(start_ms);
        self.info.end_ms = Some(start_ms + duration * 1000.0);
        self.info.ready = finalizing && self.video_end >= duration - 0.001 && duration > 0.0;
        self.info.video_seconds = self.video_end;
        let manifest = self.info.directory.join("manifest.json");
        let temporary = manifest.with_extension("tmp");
        fs::write(
            &temporary,
            serde_json::to_vec(&self.info).map_err(|e| error("longplay", e))?,
        )
        .and_then(|_| fs::rename(temporary, manifest))
        .map_err(|e| error("longplay", e))
    }
}

pub fn finish(directory: &Path, ffmpeg: &Path, cancel: &AtomicBool) -> Result<SavedReplay> {
    finish_archive(directory, ffmpeg, cancel, false)
}

pub fn finish_archive(
    directory: &Path,
    ffmpeg: &Path,
    cancel: &AtomicBool,
    recover: bool,
) -> Result<SavedReplay> {
    let info: ArchiveInfo = serde_json::from_slice(
        &fs::read(directory.join("manifest.json")).map_err(|e| error("longplay", e))?,
    )
    .map_err(|e| error("longplay", e))?;
    let canonical = directory.canonicalize().map_err(|e| error("longplay", e))?;
    let parent = info
        .output_path
        .parent()
        .ok_or_else(|| error("longplay", "Missing output folder"))?
        .canonicalize()
        .map_err(|e| error("longplay", e))?;
    if canonical.parent() != Some(parent.as_path())
        || !canonical
            .file_name()
            .is_some_and(|name| name.to_string_lossy().starts_with(".gsm-longplay-"))
        || canonical
            != info
                .directory
                .canonicalize()
                .map_err(|e| error("longplay", e))?
        || (!info.ready && !recover)
    {
        return Err(error(
            "longplay",
            "The recording archive is not ready to finalize",
        ));
    }
    let start_ms = info
        .start_ms
        .ok_or_else(|| error("longplay", "Missing start time"))?;
    let mut end_ms = info
        .end_ms
        .ok_or_else(|| error("longplay", "Missing end time"))?;
    if !info.ready {
        // An interrupted encoder may have a partial last segment. Only the
        // completed, linked segments recorded in the checkpoint are recoverable.
        if !info.video_seconds.is_finite() || info.video_seconds <= 0.0 {
            return Err(error(
                "longplay",
                "No completed video segments are available to recover",
            ));
        }
        end_ms = end_ms.min(start_ms + info.video_seconds * 1000.0);
    }
    let duration = (end_ms - start_ms) / 1000.0;
    if !duration.is_finite() || duration <= 0.0 {
        return Err(error("longplay", "Invalid recording duration"));
    }
    let output = tempfile::Builder::new()
        .prefix(".gsm-longplay-export-")
        .suffix(".partial")
        .tempfile_in(&parent)
        .map_err(|e| error("longplay", e))?;
    let log = File::create(directory.join("export.log")).map_err(|e| error("longplay", e))?;
    let mut command = hidden_command(ffmpeg);
    command
        .current_dir(directory)
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-nostdin",
            "-y",
            "-f",
            "concat",
            "-safe",
            "1",
            "-i",
            "replay.txt",
            "-f",
            "s16le",
            "-ar",
            "48000",
            "-ac",
            "1",
            "-i",
            "audio.pcm",
            "-map",
            "0:v:0",
            "-map",
            "1:a:0",
            "-c:v",
            "copy",
            "-bsf:v",
            &video_packet_timing(duration),
            "-c:a",
            "aac",
            "-b:a",
            "192k",
            "-af",
            &format!("apad,{}", crate::PLAYBACK_AUDIO_FILTER),
            "-t",
            &duration.to_string(),
        ]);
    let mut child = crate::replay::mp4_output(&mut command, info.capture_cropped)
        .arg(output.path())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::from(log))
        .spawn()
        .map_err(|e| error("longplay", e))?;
    if !wait_child_cancel(&mut child, Duration::from_secs(600), cancel)?.success() {
        return Err(error(
            "longplay",
            "Recording finalization failed; the original archive has been kept",
        ));
    }
    output
        .persist_noclobber(&info.output_path)
        .map_err(|e| error("longplay", e))?;
    // Only remove this verified, generated child directory after publication.
    fs::remove_dir_all(canonical).map_err(|e| error("longplay", e))?;
    Ok(SavedReplay {
        path: info.output_path,
        source_id: info.source_id,
        start_ms,
        end_ms,
        duration_seconds: duration,
    })
}
