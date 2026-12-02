use crate::replay::{error, hidden_command, video_packet_timing, wait_child_cancel, ExportPlan};
use crate::session::aac::{EncodedAudio, PacketCache};
use crate::session::{SavedReplay, SessionOptions};
use kimochi_capture::audio::{AudioRing, Clip};
use kimochi_capture::Result;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::Duration;
use tempfile::TempDir;

pub(crate) struct ReplayAudio {
    rate: u32,
    samples: usize,
    start_ms: f64,
    clip: Option<Clip>,
}

impl ReplayAudio {
    pub(crate) fn snapshot(ring: &AudioRing, start_ms: f64, end_ms: f64) -> Self {
        let rate = ring.sample_rate();
        Self {
            rate,
            samples: ((end_ms - start_ms) * f64::from(rate) / 1000.).round() as usize,
            start_ms,
            clip: ring.snapshot(start_ms, end_ms),
        }
    }

    pub(crate) fn write_to(&self, mut out: impl Write) -> io::Result<()> {
        let mut written = 0;
        if let Some(clip) = &self.clip {
            let offset = ((clip.start_ms - self.start_ms) * f64::from(self.rate) / 1000.).round();
            let leading = (offset as usize).min(self.samples);
            let skip = ((-offset) as usize).min(clip.samples.len());
            let count = (clip.samples.len() - skip).min(self.samples - leading);
            write_silence(&mut out, leading)?;
            for chunk in clip.samples[skip..skip + count].chunks(16 * 1024) {
                out.write_all(bytemuck::cast_slice(chunk))?;
            }
            written = leading + count;
        }
        write_silence(&mut out, self.samples - written)
    }
}

fn write_silence(out: &mut impl Write, samples: usize) -> io::Result<()> {
    io::copy(&mut io::repeat(0).take(samples as u64 * 4), out)?;
    Ok(())
}

/// The snapshot owns the segments and audio even if capture switches sources.
pub struct ExportJob {
    pub(crate) options: SessionOptions,
    pub(crate) snapshot: TempDir,
    pub(crate) plan: ExportPlan,
    pub(crate) destination: PathBuf,
    pub(crate) start_ms: f64,
    pub(crate) end_ms: f64,
    pub(crate) audio: ReplayAudio,
    pub(crate) cached_audio: Option<Arc<PacketCache>>,
    pub(crate) video_preroll: bool,
}

impl ExportJob {
    /// A private mining source can keep the preceding keyframe as decoder
    /// preroll. MP4 presents exactly the requested window to extraction/review.
    pub fn for_mining(mut self) -> Self {
        self.video_preroll = true;
        self
    }

    fn ffmpeg(&self) -> Command {
        let mut command = hidden_command(&self.options.ffmpeg);
        command
            .current_dir(self.snapshot.path())
            .args(["-hide_banner", "-loglevel", "error", "-nostdin", "-y"])
            .stdout(Stdio::null());
        command
    }

    fn spawn(&self, command: &mut Command) -> Result<Child> {
        let log = File::create(self.snapshot.path().join("export.log"))
            .map_err(|e| error("storage", e))?;
        command
            .stderr(Stdio::from(log))
            .spawn()
            .map_err(|e| error("export", e))
    }

    fn wait(&self, child: &mut Child, cancel: &AtomicBool) -> Result<()> {
        let status = wait_child_cancel(child, Duration::from_secs(180), cancel)?;
        if !status.success() {
            return Err(error(
                "export",
                fs::read_to_string(self.snapshot.path().join("export.log"))
                    .unwrap_or_else(|_| status.to_string()),
            ));
        }
        Ok(())
    }

    fn first_frame(&self) -> usize {
        // Segment CSV timestamps are rounded to microseconds. Keep the picture
        // already on screen for a request starting between capture ticks.
        ((self.plan.offset() + 0.0000005) * f64::from(self.options.fps)).floor() as usize
    }

    fn trim_first_segment(&self, cancel: &AtomicBool) -> Result<()> {
        // A cut between keyframes needs a new independently decodable first picture.
        // Expand held pictures in this GOP so cuts inside minimized windows work too.
        let fps = self.options.fps;
        let first = &self.plan.segments[0];
        let frames = ((first.end - first.start) * f64::from(fps)).round() as usize;
        let skip = self.first_frame();
        let filter = format!("fps={fps},tpad=stop_mode=clone:stop=1,trim=start_frame={skip}:end_frame={frames},setpts=PTS-STARTPTS");
        let threads = std::thread::available_parallelism()
            .map_or(2, |cores| (cores.get() / 2).clamp(1, 6))
            .to_string();
        let mut command = self.ffmpeg();
        command
            .args([
                "-threads",
                "2",
                "-f",
                "mpegts",
                "-i",
                &self.plan.segments[0].name,
                "-an",
                "-vf",
                &filter,
                "-c:v",
                "libx264",
                "-preset",
                "superfast",
                "-tune",
                "zerolatency",
                "-crf",
                &self.options.crf.min(18).to_string(),
                "-threads",
                &threads,
                "-bf",
                "0",
                "-enc_time_base",
                &format!("1:{fps}"),
                "-video_track_timescale",
                "90000",
                "first.mp4",
            ])
            .stdin(Stdio::null());
        self.wait(&mut self.spawn(&mut command)?, cancel)
    }

    fn video_playlist(&self, cancel: &AtomicBool) -> Result<()> {
        let mut playlist = String::new();
        let mut segments = self.plan.segments.as_slice();
        if !self.video_preroll && self.first_frame() > 0 {
            self.trim_first_segment(cancel)?;
            playlist.push_str("file 'first.mp4'\n");
            segments = &segments[1..];
        }
        // TS segments share one continuous clock. Read their bytes as one input
        // instead of probing/decoding each file separately. Bound the number of
        // file handles concatf can open for very long replay buffers.
        for (i, group) in segments.chunks(64).enumerate() {
            let list_name = format!("segments-{i}.txt");
            let mut files = String::new();
            for segment in group {
                files.push_str(&segment.name);
                files.push('\n');
            }
            fs::write(self.snapshot.path().join(&list_name), files)
                .map_err(|e| error("replay_copy", e))?;
            let duration = group.last().unwrap().end - group[0].start;
            playlist.push_str(&format!(
                "file 'concatf:{list_name}'\nduration {duration:.9}\n"
            ));
        }
        fs::write(self.snapshot.path().join("replay.txt"), playlist)
            .map_err(|e| error("replay_copy", e))
    }

    fn mux(
        &self,
        output: &Path,
        audio_encoder: &str,
        encoded: Option<&EncodedAudio>,
        cancel: &AtomicBool,
    ) -> Result<()> {
        let duration = format!("{:.9}", self.plan.duration());
        // -t excludes packets starting at/after the cut. A held VFR picture can
        // span it, and AAC encoders can round up to a whole audio packet.
        let offset = if self.video_preroll {
            self.plan.offset()
        } else {
            self.plan.offset() - self.first_frame() as f64 / f64::from(self.options.fps)
        };
        let cap_duration = format!(r"setts=duration=min(DURATION\,round({duration}/TB)-PTS)");
        let mut command = self.ffmpeg();
        command.args([
            "-f",
            "concat",
            "-safe",
            "0",
            "-protocol_whitelist",
            "file,concatf",
            "-itsoffset",
            &format!("{:.9}", -offset),
            "-i",
            "replay.txt",
        ]);
        if let Some(encoded) = encoded {
            command.args([
                "-f",
                "aac",
                "-probesize",
                "16384",
                "-analyzeduration",
                "100000",
                "-itsoffset",
                &format!("{:.9}", -encoded.preroll_seconds),
            ]);
        } else {
            command.args([
                "-f",
                if cfg!(target_endian = "little") {
                    "f32le"
                } else {
                    "f32be"
                },
                "-ar",
                &self.audio.rate.to_string(),
                "-ac",
                "1",
            ]);
        }
        command.args([
            "-i",
            "pipe:0",
            "-map",
            "0:v:0",
            "-map",
            "1:a:0",
            "-t",
            &duration,
            "-c:v",
            "copy",
            "-bsf:v",
            &video_packet_timing(self.plan.duration()),
        ]);
        if encoded.is_some() {
            command.args([
                "-c:a",
                "copy",
                "-bsf:a",
                &format!("aac_adtstoasc,{cap_duration}"),
            ]);
        } else {
            command.args([
                "-af",
                crate::PLAYBACK_AUDIO_FILTER,
                "-c:a",
                audio_encoder,
                "-b:a",
                "192k",
                "-bsf:a",
                &cap_duration,
            ]);
        }
        command
            .args([
                "-avoid_negative_ts",
                "disabled",
                "-use_editlist",
                "1",
                "-movflags",
                "+faststart",
                "-f",
                "mp4",
            ])
            .arg(output)
            .stdin(Stdio::piped());
        let mut child = self.spawn(&mut command)?;
        let mut stdin = child.stdin.take().expect("piped FFmpeg input");
        std::thread::scope(|scope| {
            let writer = scope.spawn(move || match encoded {
                Some(audio) => stdin.write_all(&audio.bytes),
                None => self.audio.write_to(stdin),
            });
            self.wait(&mut child, cancel)?;
            writer
                .join()
                .expect("audio writer panicked")
                .map_err(|e| error("audio_export", e))
        })
    }

    fn mux_replay(&self, output: &Path, cancel: &AtomicBool) -> Result<()> {
        if let Some(audio) = self
            .cached_audio
            .as_ref()
            .and_then(|cache| cache.snapshot(self.plan.start, self.plan.end))
        {
            return self.mux(output, "copy", Some(&audio), cancel);
        }
        // Media Foundation can discard a clip that fits in a single AAC packet.
        if cfg!(windows) && self.audio.samples > 1024 && matches!(self.audio.rate, 44_100 | 48_000)
        {
            match self.mux(output, "aac_mf", None, cancel) {
                // Windows N editions and custom FFmpeg builds can lack Media Foundation AAC.
                Err(e) if e.code == "export" && e.message.contains("aac_mf") => {}
                result => return result,
            }
        }
        self.mux(output, "aac", None, cancel)
    }

    pub fn finish(self, cancel: &AtomicBool) -> Result<SavedReplay> {
        let parent = self
            .destination
            .parent()
            .ok_or_else(|| error("output_path", "Replay folder is missing"))?;
        fs::create_dir_all(parent).map_err(|e| error("storage", e))?;
        let output = tempfile::Builder::new()
            .prefix(".gsm-replay-")
            .suffix(".partial")
            .tempfile_in(parent)
            .map_err(|e| error("storage", e))?;
        self.video_playlist(cancel)?;
        self.mux_replay(output.path(), cancel)?;
        // Mining maps dialogue wall times to media offsets using this timestamp.
        output
            .as_file()
            .set_modified(std::time::UNIX_EPOCH + Duration::from_secs_f64(self.end_ms / 1000.))
            .map_err(|e| error("output_path", e))?;
        output
            .persist_noclobber(&self.destination)
            .map_err(|e| error("output_path", e))?;
        Ok(SavedReplay {
            path: self.destination,
            source_id: self.options.source_id,
            start_ms: self.start_ms,
            end_ms: self.end_ms,
            duration_seconds: self.plan.duration(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::replay::read_segments;

    #[test]
    fn audio_snapshot_aligns_samples_and_pads_only_missing_time() {
        let mut ring = AudioRing::new(1000, 10.);
        ring.push(1200., 1000, &[0.5; 100]);
        let audio = ReplayAudio::snapshot(&ring, 1000., 1500.);
        // Recording can continue or be replaced while the export owns this audio.
        ring.clear();
        let mut bytes = Vec::new();
        audio.write_to(&mut bytes).unwrap();
        let samples: Vec<_> = bytes
            .as_chunks::<4>()
            .0
            .iter()
            .copied()
            .map(f32::from_ne_bytes)
            .collect();
        assert_eq!(samples.len(), 500);
        assert!(samples[..200]
            .iter()
            .chain(&samples[300..])
            .all(|&s| s == 0.));
        assert!(samples[200..300].iter().all(|&s| s == 0.5));
    }

    #[test]
    #[ignore = "requires GSM_CAPTURE_TEST_FFMPEG"]
    fn middle_segments_are_lossless_and_the_last_held_picture_ends_at_the_cut() {
        let ffmpeg = PathBuf::from(std::env::var_os("GSM_CAPTURE_TEST_FFMPEG").unwrap());
        let directory = tempfile::tempdir().unwrap();
        let made = hidden_command(&ffmpeg)
            .current_dir(directory.path())
            .args([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=s=64x48:r=30:d=6",
                "-vf",
                "select='lte(t,4)+eq(n,179)'",
                "-fps_mode",
                "vfr",
                "-enc_time_base",
                "1:30",
                "-c:v",
                "libx264",
                "-tune",
                "zerolatency",
                "-bf",
                "0",
                "-g",
                "60",
                "-sc_threshold",
                "0",
                "-f",
                "segment",
                "-segment_time",
                "2",
                "-segment_format",
                "mpegts",
                "-segment_format_options",
                "mpegts_copyts=1:mpegts_flags=+initial_discontinuity",
                "-segment_list",
                "segments.csv",
                "segment-%06d.ts",
            ])
            .output()
            .unwrap();
        assert!(
            made.status.success(),
            "{}",
            String::from_utf8_lossy(&made.stderr)
        );
        let segments = read_segments(directory.path()).unwrap();
        let decode = |path: &Path| {
            let result = hidden_command(&ffmpeg)
                .args(["-v", "error", "-i"])
                .arg(path)
                .args([
                    "-an", "-vf", "fps=30", "-pix_fmt", "gray", "-f", "rawvideo", "-",
                ])
                .output()
                .unwrap();
            assert!(
                result.status.success(),
                "{}",
                String::from_utf8_lossy(&result.stderr)
            );
            result.stdout
        };
        let original: Vec<_> = segments
            .iter()
            .flat_map(|s| decode(&directory.path().join(&s.name)))
            .collect();
        let end = 157. / 30.;
        for (start, video_preroll) in [
            (0., false),
            (0.7, false),
            (0.71, false),
            (1.994, false),
            (0.7, true),
            (0.71, true),
            (1.994, true),
            (4.4, true),
        ] {
            let plan = ExportPlan::new(&segments, end, end - start).unwrap();
            let snapshot = tempfile::tempdir_in(directory.path()).unwrap();
            plan.pin(directory.path(), snapshot.path()).unwrap();
            let job = ExportJob {
                options: SessionOptions {
                    presentation: None,
                    presentation_canvas: None,
                    source_id: "fixture".into(),
                    ffmpeg: ffmpeg.clone(),
                    directory: directory.path().into(),
                    crop: None,
                    fps: 30,
                    max_height: 0,
                    crf: 23,
                    replay_seconds: 6,
                    audio: false,
                    longplay_path: None,
                },
                snapshot,
                plan,
                destination: directory
                    .path()
                    .join(format!("from-{start}-{video_preroll}.mp4")),
                start_ms: 1000. + start * 1000.,
                end_ms: 1000. + end * 1000.,
                audio: ReplayAudio::snapshot(
                    &AudioRing::new(if start > 1. { 32_000 } else { 48_000 }, 6.),
                    start * 1000.,
                    end * 1000.,
                ),
                cached_audio: None,
                video_preroll,
            };
            let saved = job.finish(&AtomicBool::new(false)).unwrap();
            let pixels = decode(&saved.path);
            let frame_size = 64 * 48;
            let start_frame = (start * 30.).round() as usize;
            assert_eq!(pixels.len(), (157 - start_frame) * frame_size);
            let copied_from = if video_preroll || start_frame == 0 {
                start_frame
            } else {
                60
            };
            assert!(
                pixels[(copied_from - start_frame) * frame_size..]
                    == original[copied_from * frame_size..157 * frame_size],
                "Every copied picture must match its original pixels at the same playback time"
            );
        }
    }
}
