use crate::replay::{error, hidden_command, video_packet_timing, wait_child_cancel};
use crate::ring::VideoSnapshot;
use crate::session::aac::EncodedAudio;
use crate::session::video::{VideoEncoder, VideoInput};
use crate::session::{SavedReplay, SessionOptions};
use kimochi_capture::audio::AudioRing;
use kimochi_capture::Result;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::AtomicBool;
use std::time::Duration;

pub(crate) struct ReplayAudio {
    rate: u32,
    samples: usize,
    leading: usize,
    pcm: Vec<f32>,
}

impl ReplayAudio {
    pub(crate) fn silence(rate: u32, start_ms: f64, end_ms: f64) -> Self {
        let samples = ((end_ms - start_ms) * f64::from(rate) / 1000.)
            .round()
            .max(0.) as usize;
        Self {
            rate,
            samples,
            leading: 0,
            pcm: Vec::new(),
        }
    }

    pub(crate) fn snapshot(ring: &AudioRing, start_ms: f64, end_ms: f64) -> Self {
        let rate = ring.sample_rate();
        let samples = ((end_ms - start_ms) * f64::from(rate) / 1000.)
            .round()
            .max(0.) as usize;
        let mut leading = 0;
        let mut pcm = Vec::new();
        if samples > 0 && !ring.is_empty() && start_ms.is_finite() && end_ms.is_finite() {
            if let Some(start_index) = ring.sample_index_at(start_ms) {
                let desired = start_index.round();
                let first = ring.first_index() as f64;
                let (read_from, take) = if desired < first {
                    let missing = (first - desired).round().min(samples as f64) as usize;
                    leading = missing;
                    (ring.first_index(), samples - missing)
                } else {
                    (desired as u64, samples)
                };
                if take > 0 && read_from < ring.end_index() {
                    pcm.reserve(take.min((ring.end_index() - read_from) as usize));
                    ring.copy_range(read_from, take, &mut pcm);
                }
            }
        }
        Self {
            rate,
            samples,
            leading,
            pcm,
        }
    }

    pub(crate) fn write_to(&self, mut out: impl Write) -> io::Result<()> {
        write_silence(&mut out, self.leading)?;
        for chunk in self.pcm.chunks(16 * 1024) {
            out.write_all(bytemuck::cast_slice(chunk))?;
        }
        write_silence(
            &mut out,
            self.samples.saturating_sub(self.leading + self.pcm.len()),
        )
    }
}

fn write_silence(out: &mut impl Write, samples: usize) -> io::Result<()> {
    io::copy(&mut io::repeat(0).take(samples as u64 * 4), out)?;
    Ok(())
}

/// The snapshot owns the compressed video GOPs and audio even if capture switches sources.
pub struct ExportJob {
    pub(crate) encoder: VideoEncoder,
    pub(crate) options: SessionOptions,
    pub(crate) video: VideoSnapshot,
    pub(crate) destination: PathBuf,
    pub(crate) start_ms: f64,
    pub(crate) end_ms: f64,
    pub(crate) audio: ReplayAudio,
    pub(crate) encoded_audio: Option<EncodedAudio>,
    pub(crate) video_preroll: bool,
}

impl ExportJob {
    /// A private mining source can keep the preceding keyframe as decoder
    /// preroll and skip `+faststart` rewriting. MP4 presents exactly the
    /// requested window to extraction/review.
    pub fn for_mining(mut self) -> Self {
        self.video_preroll = true;
        self
    }

    fn ffmpeg(&self, work_dir: &Path) -> Command {
        let mut command = hidden_command(&self.options.ffmpeg);
        command
            .current_dir(work_dir)
            .args(["-hide_banner", "-loglevel", "error", "-nostdin", "-y"])
            .stdout(Stdio::null());
        command
    }

    fn spawn(&self, work_dir: &Path, command: &mut Command) -> Result<Child> {
        let log = File::create(work_dir.join("export.log")).map_err(|e| error("storage", e))?;
        command
            .stderr(Stdio::from(log))
            .spawn()
            .map_err(|e| error("export", e))
    }

    fn wait(&self, work_dir: &Path, child: &mut Child, cancel: &AtomicBool) -> Result<()> {
        let status = wait_child_cancel(child, Duration::from_secs(180), cancel)?;
        if !status.success() {
            return Err(error(
                "export",
                fs::read_to_string(work_dir.join("export.log"))
                    .unwrap_or_else(|_| status.to_string()),
            ));
        }
        Ok(())
    }

    fn first_frame(&self) -> usize {
        // GOP boundaries are rounded to microseconds. Keep the picture already
        // on screen for a request starting between capture ticks.
        ((self.video.offset() + 0.0000005) * f64::from(self.options.fps)).floor() as usize
    }

    fn trim_first_segment(&self, work_dir: &Path, input_name: &str, cancel: &AtomicBool) -> Result<()> {
        // A cut between keyframes needs a new independently decodable first picture.
        // An open GOP can end with a single held picture. Its last packet has no
        // following timestamp, so extend it through the indexed end.
        let fps = self.options.fps;
        let first = &self.video.gops[0];
        let frames = ((first.end - first.start) * f64::from(fps)).round() as usize;
        let skip = self.first_frame();
        let filter = format!("fps={fps}:eof_action=pass,tpad=stop_mode=clone:stop={frames},trim=start_frame={skip}:end_frame={frames},setpts=PTS-STARTPTS");
        let av1 = self.encoder.is_av1();
        // The first GOP must have the same codec and demuxer time base as the
        // following stream-copied pictures. The full replay is never re-encoded.
        let trim = |encoder: &'static str| -> Result<()> {
            let mut command = self.ffmpeg(work_dir);
            command.args([
                "-threads",
                "2",
                "-f",
                if av1 { "ivf" } else { "mpegts" },
                "-i",
                input_name,
                "-an",
            ]);
            VideoEncoder(encoder).video_args(
                &mut command,
                self.options.crf.min(18),
                VideoInput::Filtered(&filter),
            );
            command.args([
                "-threads",
                "2",
                "-bf",
                "0",
                "-fps_mode",
                "passthrough",
                "-enc_time_base",
                &self.encoder.time_base(fps),
            ]);
            if av1 {
                command.arg("first.ivf");
            } else {
                command.args(["-video_track_timescale", "90000", "first.mp4"]);
            }
            command.stdin(Stdio::null());
            self.wait(work_dir, &mut self.spawn(work_dir, &mut command)?, cancel)
        };
        let fallback = if av1 { "libaom-av1" } else { "libx264" };
        match trim(self.encoder.0) {
            Err(e)
                if self.encoder.0 != fallback
                    && e.code == "export"
                    && !cancel.load(std::sync::atomic::Ordering::Acquire) =>
            {
                trim(fallback)
            }
            result => result,
        }
    }

    fn video_playlist(&self, work_dir: &Path, cancel: &AtomicBool) -> Result<()> {
        let mut playlist = String::new();
        let ext = self.video.format.extension();
        if !self.video_preroll && self.first_frame() > 0 {
            let seg0_name = format!("seg0.{ext}");
            self.video.write_range(0..1, &work_dir.join(&seg0_name))?;
            self.trim_first_segment(work_dir, &seg0_name, cancel)?;
            let trimmed = if self.encoder.is_av1() {
                "first.ivf"
            } else {
                "first.mp4"
            };
            let first = &self.video.gops[0];
            let duration =
                first.end - first.start - self.first_frame() as f64 / f64::from(self.options.fps);
            playlist.push_str(&format!("file '{trimmed}'\nduration {duration:.9}\n"));
            if self.video.gops.len() > 1 {
                let rest_name = format!("rest.{ext}");
                self.video
                    .write_range(1..self.video.gops.len(), &work_dir.join(&rest_name))?;
                let rest_duration =
                    self.video.gops.last().unwrap().end - self.video.gops[1].start;
                playlist.push_str(&format!("file '{rest_name}'\nduration {rest_duration:.9}\n"));
            }
        } else {
            let all_name = format!("video.{ext}");
            self.video
                .write_range(0..self.video.gops.len(), &work_dir.join(&all_name))?;
            let duration = self.video.gops.last().unwrap().end - self.video.gops[0].start;
            playlist.push_str(&format!("file '{all_name}'\nduration {duration:.9}\n"));
        }
        fs::write(work_dir.join("replay.txt"), playlist).map_err(|e| error("replay_copy", e))
    }

    fn mux(
        &self,
        work_dir: &Path,
        output: &Path,
        audio_encoder: &str,
        encoded: Option<&EncodedAudio>,
        cancel: &AtomicBool,
    ) -> Result<()> {
        let duration = format!("{:.9}", self.video.duration());
        // -t excludes packets starting at/after the cut. A held VFR picture can
        // span it, and AAC encoders can round up to a whole audio packet.
        let offset = if self.video_preroll {
            self.video.offset()
        } else {
            self.video.offset() - self.first_frame() as f64 / f64::from(self.options.fps)
        };
        let cap_duration = format!(r"setts=duration=min(DURATION\,round({duration}/TB)-PTS)");
        let mut command = self.ffmpeg(work_dir);
        command.args([
            "-f",
            "concat",
            "-safe",
            "0",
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
            &video_packet_timing(self.video.duration()),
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
        command.args(["-avoid_negative_ts", "disabled", "-use_editlist", "1"]);
        // Temporary private mining exports are read locally by FFmpeg/FFprobe and
        // immediately deleted; skipping `+faststart` avoids rewriting the MP4 twice.
        crate::replay::mp4_output(&mut command, self.options.crop.is_some(), !self.video_preroll)
            .arg(output)
            .stdin(Stdio::piped());
        let mut child = self.spawn(work_dir, &mut command)?;
        let mut stdin = child.stdin.take().expect("piped FFmpeg input");
        std::thread::scope(|scope| {
            let writer = scope.spawn(move || match encoded {
                Some(audio) => stdin.write_all(&audio.bytes),
                None => self.audio.write_to(stdin),
            });
            self.wait(work_dir, &mut child, cancel)?;
            writer
                .join()
                .expect("audio writer panicked")
                .map_err(|e| error("audio_export", e))
        })
    }

    fn mux_replay(&self, work_dir: &Path, output: &Path, cancel: &AtomicBool) -> Result<()> {
        if let Some(audio) = self.encoded_audio.as_ref() {
            return self.mux(work_dir, output, "copy", Some(audio), cancel);
        }
        // Media Foundation can discard a clip that fits in a single AAC packet.
        if cfg!(windows) && self.audio.samples > 1024 && matches!(self.audio.rate, 44_100 | 48_000)
        {
            match self.mux(work_dir, output, "aac_mf", None, cancel) {
                // Windows N editions and custom FFmpeg builds can lack Media Foundation AAC.
                Err(e) if e.code == "export" && e.message.contains("aac_mf") => {}
                result => return result,
            }
        }
        self.mux(work_dir, output, "aac", None, cancel)
    }

    pub fn finish(self, cancel: &AtomicBool) -> Result<SavedReplay> {
        let parent = self
            .destination
            .parent()
            .ok_or_else(|| error("output_path", "Replay folder is missing"))?;
        fs::create_dir_all(parent).map_err(|e| error("storage", e))?;
        fs::create_dir_all(&self.options.directory).map_err(|e| error("storage", e))?;
        let work = tempfile::Builder::new()
            .prefix("gsm-export-")
            .tempdir_in(&self.options.directory)
            .map_err(|e| error("storage", e))?;
        let output = tempfile::Builder::new()
            .prefix(".gsm-replay-")
            .suffix(".partial")
            .tempfile_in(parent)
            .map_err(|e| error("storage", e))?;
        self.video_playlist(work.path(), cancel)?;
        self.mux_replay(work.path(), output.path(), cancel)?;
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
            duration_seconds: self.video.duration(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::replay::tick_pts;
    use crate::ring::{pump_ivf_pipe, pump_mpegts_pipe, VideoFormat, VideoRing};
    use std::time::Instant;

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
    fn audio_snapshot_never_inserts_rounding_zeros_at_half_sample_phase_or_jitter() {
        let mut ring = AudioRing::new(48_000, 10.);
        let t0 = 1_797_486_000_000.0;
        // Two consecutive 10 ms packets with +0.2 ms jitter on the second packet.
        ring.push(t0, 48_000, &vec![0.5; 480]);
        ring.push(t0 + 10.2, 48_000, &vec![0.5; 480]);
        // Request 500 samples starting at an exact half-sample phase (+0.5 / 48 ms).
        let start_ms = t0 + 10.5 / 48.0;
        let end_ms = start_ms + 500.0 / 48.0;
        let audio = ReplayAudio::snapshot(&ring, start_ms, end_ms);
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
        assert!(
            samples.iter().all(|&s| s == 0.5),
            "expected no zero-padding pop inside held audio"
        );
    }

    #[test]
    #[ignore = "requires GSM_CAPTURE_TEST_FFMPEG"]
    fn middle_segments_are_lossless_and_the_last_held_picture_ends_at_the_cut() {
        let ffmpeg = PathBuf::from(std::env::var_os("GSM_CAPTURE_TEST_FFMPEG").unwrap());
        for encoder in [VideoEncoder("libx264"), VideoEncoder("libaom-av1")] {
            check_segment_cuts(&ffmpeg, encoder);
        }
    }

    fn check_segment_cuts(ffmpeg: &Path, encoder: VideoEncoder) {
        let directory = tempfile::tempdir().unwrap();
        let mut command = hidden_command(ffmpeg);
        command.args([
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=s=64x48:r=30:d=6",
        ]);
        encoder.video_args(
            &mut command,
            23,
            VideoInput::Filtered("select='lte(t,4)+eq(n,179)'"),
        );
        command.args([
            "-fps_mode",
            "vfr",
            "-enc_time_base",
            &encoder.time_base(30),
            "-bf",
            "0",
            "-g",
            "60",
            "-force_key_frames",
            "expr:gte(t,n_forced*2)",
        ]);
        if encoder.is_av1() {
            command.args(["-f", "ivf", "-flush_packets", "1", "pipe:1"]);
        } else {
            command.args([
                "-f",
                "mpegts",
                "-mpegts_copyts",
                "1",
                "-mpegts_flags",
                "+initial_discontinuity+resend_headers",
                "-flush_packets",
                "1",
                "pipe:1",
            ]);
        }
        let made = command.output().unwrap();
        assert!(
            made.status.success(),
            "{}",
            String::from_utf8_lossy(&made.stderr)
        );
        let format = if encoder.is_av1() {
            let mut header = [0u8; 32];
            header.copy_from_slice(&made.stdout[..32]);
            VideoFormat::Ivf { header }
        } else {
            VideoFormat::MpegTs
        };
        let ring = VideoRing::new(format, 6, directory.path().into());
        if encoder.is_av1() {
            pump_ivf_pipe(made.stdout.as_slice(), &ring).unwrap();
        } else {
            pump_mpegts_pipe(made.stdout.as_slice(), &ring).unwrap();
        }
        ring.close(6.0);

        let decode = |path: &Path| {
            let result = hidden_command(ffmpeg)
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
        let full_snap = ring
            .snapshot(
                6.0,
                tick_pts(180, 30),
                6.0,
                Instant::now() + Duration::from_secs(1),
                || Ok(()),
            )
            .unwrap();
        let full_path = directory
            .path()
            .join(format!("full.{}", format.extension()));
        full_snap
            .write_range(0..full_snap.gops.len(), &full_path)
            .unwrap();
        let original = decode(&full_path);

        let end = 157. / 30.;
        let end_pts = tick_pts(157, 30);
        for (start, video_preroll) in [
            (0., false),
            (0.7, false),
            (0.71, false),
            (1.994, false),
            (0.7, true),
            (0.71, true),
            (1.994, true),
            (4.4, false),
            (4.4, true),
        ] {
            let video = ring
                .snapshot(
                    end,
                    end_pts,
                    end - start,
                    Instant::now() + Duration::from_secs(1),
                    || Ok(()),
                )
                .unwrap();
            let job = ExportJob {
                encoder,
                options: SessionOptions {
                    presentation: None,
                    presentation_canvas: None,
                    source_id: "fixture".into(),
                    ffmpeg: ffmpeg.into(),
                    directory: directory.path().into(),
                    crop: None,
                    fps: 30,
                    max_height: 0,
                    crf: 23,
                    replay_seconds: 6,
                    audio: false,
                    longplay_path: None,
                },
                video,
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
                encoded_audio: None,
                video_preroll,
            };
            let saved = job.finish(&AtomicBool::new(false)).unwrap();
            let mp4 = fs::read(&saved.path).unwrap();
            let (mut moov_pos, mut mdat_pos) = (None, None);
            let mut pos = 0usize;
            while pos + 8 <= mp4.len() {
                let raw_size = u32::from_be_bytes(mp4[pos..pos + 4].try_into().unwrap()) as usize;
                let kind = &mp4[pos + 4..pos + 8];
                if kind == b"moov" {
                    moov_pos = Some(pos);
                } else if kind == b"mdat" {
                    mdat_pos = Some(pos);
                }
                let size = if raw_size == 1 && pos + 16 <= mp4.len() {
                    u64::from_be_bytes(mp4[pos + 8..pos + 16].try_into().unwrap()) as usize
                } else if raw_size == 0 {
                    break;
                } else {
                    raw_size
                };
                if size < 8 {
                    break;
                }
                pos = pos.saturating_add(size);
            }
            if video_preroll {
                assert!(
                    mdat_pos.unwrap() < moov_pos.unwrap(),
                    "private mining export should skip +faststart double-write"
                );
            } else {
                assert!(
                    moov_pos.unwrap() < mdat_pos.unwrap(),
                    "user-facing export should retain +faststart"
                );
            }
            let pixels = decode(&saved.path);
            let frame_size = 64 * 48;
            let start_frame = (start * 30.).round() as usize;
            assert_eq!(
                pixels.len(),
                (157 - start_frame) * frame_size,
                "{encoder:?} start={start} preroll={video_preroll}"
            );
            let copied_from = if video_preroll || start_frame == 0 {
                start_frame
            } else {
                ((start_frame / 60 + 1) * 60).min(157)
            };
            assert!(
                pixels[(copied_from - start_frame) * frame_size..]
                    == original[copied_from * frame_size..157 * frame_size],
                "Every copied picture must match its original pixels at the same playback time: {encoder:?}, {start}, preroll={video_preroll}, original bytes={}",
                original.len()
            );
        }
    }
}
