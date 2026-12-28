//! Optional full-session archive, independent of the bounded replay history.
//! Closed GOPs append sequentially to a single video stream file; spool files
//! survive interruption and are removed only after a successful mux.

use crate::audio_stream::AudioStream;
use crate::replay::{
    error, hidden_command, video_packet_timing, wait_child_cancel, write_padded_ts,
};
use crate::ring::{write_gop_body, VideoFormat, VideoRing};
use crate::session::{lock, SavedReplay};
use kimochi_capture::audio::AudioRing;
use kimochi_capture::Result;
use serde::{Deserialize, Serialize};
use std::fs::{self, File, OpenOptions};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::AtomicBool;
use std::sync::Mutex;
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
    #[serde(default)]
    pub video_file: Option<String>,
    #[serde(default)]
    pub video_bytes: u64,
}

pub struct Archive {
    pub info: ArchiveInfo,
    audio: BufWriter<File>,
    video: Option<BufWriter<File>>,
    stream: AudioStream,
    pcm: Vec<f32>,
    samples: u64,
    last_gop_id: Option<u64>,
    video_bytes: u64,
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
                video_file: None,
                video_bytes: 0,
            },
            audio,
            video: None,
            stream: AudioStream::new(RATE, 1),
            pcm: Vec::new(),
            samples: 0,
            last_gop_id: None,
            video_bytes: 0,
            video_end: 0.0,
        })
    }

    pub(crate) fn checkpoint(
        &mut self,
        video_ring: &VideoRing,
        ring: &Mutex<AudioRing>,
        start_ms: f64,
        duration: f64,
        finalizing: bool,
    ) -> Result<()> {
        let format = video_ring.format();
        let new_gops = video_ring.closed_gops_after(self.last_gop_id)?;
        for gop in new_gops {
            if gop.end <= self.video_end + 0.0001 {
                self.last_gop_id = Some(gop.id);
                continue;
            }
            if gop.start > self.video_end + 0.001 {
                return Err(error(
                    "longplay",
                    "Recording archive is missing a video segment",
                ));
            }
            if self.video.is_none() {
                let name = format!("video.{}", format.extension());
                let mut writer = BufWriter::new(
                    File::create(self.info.directory.join(&name))
                        .map_err(|e| error("longplay", e))?,
                );
                if let VideoFormat::Ivf { header } = format {
                    writer.write_all(&header).map_err(|e| error("longplay", e))?;
                    self.video_bytes = 32;
                }
                self.info.video_file = Some(name);
                self.video = Some(writer);
            }
            let writer = self.video.as_mut().unwrap();
            let written =
                write_gop_body(format, &gop, writer).map_err(|e| error("longplay", e))?;
            self.video_bytes = self.video_bytes.saturating_add(written);
            self.video_end = gop.end;
            self.last_gop_id = Some(gop.id);
        }
        if let Some(video) = self.video.as_mut() {
            video.flush().map_err(|e| error("longplay", e))?;
        }
        // Allow delayed device packets to arrive before committing silence.
        let end_samples = ((if finalizing {
            duration
        } else {
            (duration - 0.5).max(0.0)
        }) * RATE as f64)
            .round() as u64;
        let want = end_samples.saturating_sub(self.samples) as usize;
        if want > 0 {
            // The capture thread drains device audio every 20 ms. Never hold
            // its mutex across video, PCM or manifest I/O.
            self.pcm.clear();
            let got = {
                let ring = lock(ring);
                if !finalizing
                    && ring.is_empty()
                    && duration - self.samples as f64 / RATE as f64 > 2.0
                {
                    drop(ring);
                    let commit_end = ((duration - 2.0).max(0.0) * RATE as f64).round() as u64;
                    let zeros = commit_end.saturating_sub(self.samples) as usize;
                    self.pcm.resize(zeros, 0.0);
                    zeros
                } else {
                    self.stream.read(
                        &ring,
                        start_ms,
                        self.samples,
                        want,
                        finalizing,
                        &mut self.pcm,
                    )
                }
            };
            write_pcm16(&mut self.audio, &self.pcm[..got]).map_err(|e| error("longplay", e))?;
            self.samples += got as u64;
        }
        self.audio.flush().map_err(|e| error("longplay", e))?;
        self.info.start_ms = Some(start_ms);
        self.info.end_ms = Some(start_ms + duration * 1000.0);
        self.info.ready = finalizing && self.video_end >= duration - 0.001 && duration > 0.0;
        self.info.video_seconds = self.video_end;
        self.info.video_bytes = self.video_bytes;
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

fn write_pcm16(out: &mut impl Write, samples: &[f32]) -> std::io::Result<()> {
    let mut bytes = [0; 8192];
    for chunk in samples.chunks(bytes.len() / 2) {
        for (dest, value) in bytes.chunks_exact_mut(2).zip(chunk) {
            let sample = (value.clamp(-1.0, 1.0) * i16::MAX as f32) as i16;
            dest.copy_from_slice(&sample.to_le_bytes());
        }
        out.write_all(&bytes[..chunk.len() * 2])?;
    }
    Ok(())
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
        // An interrupted encoder may have a partial last write. Only the
        // completed GOPs committed in the checkpoint are recoverable.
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
    if let Some(video_name) = info.video_file.as_deref() {
        if !matches!(video_name, "video.ivf" | "video.ts") {
            return Err(error("longplay", "Unsafe archive video filename"));
        }
        let video_path = directory.join(video_name);
        if !info.ready && info.video_bytes > 0 {
            let meta = fs::metadata(&video_path).map_err(|e| error("longplay", e))?;
            if meta.len() > info.video_bytes {
                OpenOptions::new()
                    .write(true)
                    .open(&video_path)
                    .and_then(|file| file.set_len(info.video_bytes))
                    .map_err(|e| error("longplay", e))?;
            }
        }
        if video_name == "video.ts" {
            let len = fs::metadata(&video_path)
                .map_err(|e| error("longplay", e))?
                .len();
            if len < 4096 {
                let bytes = fs::read(&video_path).map_err(|e| error("longplay", e))?;
                write_padded_ts(&video_path, &bytes).map_err(|e| error("longplay", e))?;
            }
        }
        fs::write(
            directory.join("replay.txt"),
            format!("file '{video_name}'\nduration {duration:.9}\n"),
        )
        .map_err(|e| error("longplay", e))?;
    }
    let output = tempfile::Builder::new()
        .prefix(".gsm-longplay-export-")
        .suffix(".partial")
        .tempfile_in(&parent)
        .map_err(|e| error("longplay", e))?;
    let log = File::create(directory.join("export.log")).map_err(|e| error("longplay", e))?;
    let mut command = hidden_command(ffmpeg);
    command.current_dir(directory).args([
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
    let mut child = crate::replay::mp4_output(&mut command, info.capture_cropped, true)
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pcm_batches_preserve_clipping_byte_order_and_short_tail() {
        #[derive(Default)]
        struct Output(Vec<u8>, usize);
        impl Write for Output {
            fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
                self.0.extend_from_slice(buf);
                self.1 += 1;
                Ok(buf.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let samples = [-1.2, -0.75, 0., 0.125, 0.75, 1.2, f32::NAN].repeat(1371);
        let mut out = Output::default();
        write_pcm16(&mut out, &samples).unwrap();
        let expected: Vec<_> = samples
            .iter()
            .flat_map(|value| ((value.clamp(-1., 1.) * i16::MAX as f32) as i16).to_le_bytes())
            .collect();
        assert_eq!(out.0, expected);
        assert_eq!(out.1, 3);
    }
}
