use super::{video_header, write_packet, SessionOptions};
use crate::replay::{error, hidden_command};
use kimochi_capture::{Frame, Result};
use std::fs::{self, File};
use std::io::Write;
use std::path::Path;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};
use tempfile::TempDir;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct VideoEncoder(pub &'static str);

#[derive(Clone, Copy)]
pub(crate) enum VideoInput<'a> {
    Rgba,
    D3d11,
    Filtered(&'a str),
}

#[cfg(windows)]
const CANDIDATES: &[&str] = &[
    "av1_nvenc",
    "av1_qsv",
    "av1_amf",
    "h264_nvenc",
    "h264_qsv",
    "h264_amf",
    "libx264",
];
#[cfg(target_os = "linux")]
const CANDIDATES: &[&str] = &[
    "av1_nvenc",
    "av1_vaapi",
    "h264_nvenc",
    "h264_vaapi",
    "libx264",
];
#[cfg(target_os = "macos")]
const CANDIDATES: &[&str] = &["h264_videotoolbox", "libx264"];
#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
const CANDIDATES: &[&str] = &["libx264"];

impl VideoEncoder {
    pub fn is_av1(self) -> bool {
        self.0.starts_with("av1_") || self.0 == "libaom-av1"
    }

    pub fn extension(self) -> &'static str {
        if self.is_av1() {
            "ivf"
        } else {
            "ts"
        }
    }

    // TS carries H.264 on a 90 kHz clock. Give IVF the same precision so a
    // fractional-frame cut keeps the correct MP4 edit and final picture duration.
    pub fn time_base(self, fps: u32) -> String {
        format!("1:{}", if self.is_av1() { 90_000 } else { fps })
    }

    pub fn video_args(self, command: &mut Command, crf: u32, input: VideoInput<'_>) {
        let quality = crf.to_string();
        let (filter, gpu_format) = match input {
            VideoInput::Rgba => (None, "rgba"),
            VideoInput::Filtered(filter) => (Some(filter), "nv12"),
            VideoInput::D3d11 => {
                // Upload directly to NVENC-compatible D3D11 textures. Select
                // NVIDIA explicitly on machines whose default adapter is Intel.
                command.args([
                    "-init_hw_device",
                    "d3d11va=enc:,vendor_id=0x10de",
                    "-filter_hw_device",
                    "enc",
                ]);
                (Some("hwupload"), "d3d11")
            }
        };
        command.args(["-c:v", self.0]);
        if self.0.ends_with("_vaapi") {
            let upload = match filter {
                Some(filter) => format!("{filter},format=nv12,hwupload"),
                None => "format=nv12,hwupload".to_owned(),
            };
            command.args([
                "-init_hw_device",
                "vaapi=va:",
                "-filter_hw_device",
                "va",
                "-vf",
                &upload,
                "-rc_mode",
                "CQP",
                "-qp",
                &quality,
                "-async_depth",
                "1",
            ]);
            return;
        }
        if let Some(filter) = filter {
            command.args(["-vf", filter]);
        }
        if self.0.ends_with("_nvenc") {
            command.args([
                "-preset",
                "p4",
                "-tune",
                "ll",
                "-rc",
                "vbr",
                "-cq",
                &quality,
                "-b:v",
                "0",
                "-delay",
                "0",
                "-forced-idr",
                "1",
                "-pix_fmt",
                gpu_format,
            ]);
        } else if self.0.ends_with("_qsv") {
            command.args([
                "-preset",
                "veryfast",
                "-global_quality",
                &quality,
                "-async_depth",
                "1",
                "-forced_idr",
                "1",
                "-pix_fmt",
                "nv12",
            ]);
        } else if self.0.ends_with("_amf") {
            command.args([
                "-usage",
                "lowlatency",
                "-async_depth",
                "1",
                "-rc",
                "qvbr",
                "-qvbr_quality_level",
                &quality,
                "-forced_idr",
                "1",
                "-pix_fmt",
                gpu_format,
            ]);
        } else if self.0 == "h264_videotoolbox" {
            command.args([
                "-allow_sw",
                "0",
                "-realtime",
                "1",
                "-q:v",
                &(100 - crf * 2).to_string(),
                "-pix_fmt",
                "nv12",
            ]);
        } else if self.0 == "libaom-av1" {
            // Used only for a partial-GOP export if a second GPU session is unavailable.
            command.args([
                "-usage",
                "realtime",
                "-cpu-used",
                "8",
                "-lag-in-frames",
                "0",
                "-crf",
                &quality,
                "-b:v",
                "0",
            ]);
        } else {
            command.args([
                "-preset",
                if filter.is_some() {
                    "superfast"
                } else {
                    "veryfast"
                },
                "-tune",
                "zerolatency",
                "-crf",
                &quality,
                "-pix_fmt",
                "yuv420p",
                "-sc_threshold",
                "0",
            ]);
        }
    }

    fn command(
        self,
        options: &SessionOptions,
        spool: &Path,
        input: VideoInput<'_>,
    ) -> Result<Command> {
        let mut command = hidden_command(&options.ffmpeg);
        command.current_dir(spool).args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-nostdin",
            "-y",
            "-f",
            "ivf",
            "-c:v",
            "rawvideo",
            "-probesize",
            "32",
            "-fpsprobesize",
            "0",
            "-i",
            "pipe:0",
            "-an",
        ]);
        self.video_args(&mut command, options.crf, input);
        command.args([
            "-fps_mode",
            "vfr",
            "-enc_time_base",
            &self.time_base(options.fps),
            "-threads",
            "2",
            "-bf",
            "0",
            "-g",
            &(options.fps * 2).to_string(),
            "-force_key_frames",
            "expr:gte(t,n_forced*2)",
            "-maxrate",
            "20M",
            "-bufsize",
            "40M",
            "-f",
            "segment",
            "-segment_time",
            "2",
        ]);
        if self.is_av1() {
            // FFmpeg identifies AV1 in MPEG-TS as private data. IVF preserves
            // each picture's capture tick and allows reading the open segment.
            command.args([
                "-segment_format",
                "ivf",
                "-segment_format_options",
                "flush_packets=1",
            ]);
        } else {
            command.args([
                "-segment_format",
                "mpegts",
                "-segment_format_options",
                "mpegts_copyts=1:mpegts_flags=+initial_discontinuity:flush_packets=1",
            ]);
        }
        let log = File::create(spool.join("encoder.log")).map_err(|e| error("storage", e))?;
        command
            .args([
                "-segment_list",
                "segments.csv",
                "-segment_list_type",
                "csv",
                "-segment_list_size",
                &(options.replay_seconds.div_ceil(2) + 8).to_string(),
                &format!("segment-%06d.{}", self.extension()),
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::from(log));
        Ok(command)
    }
}

pub(super) struct StartedEncoder {
    pub encoder: VideoEncoder,
    pub spool: TempDir,
    pub child: Child,
    pub input: ChildStdin,
}

pub(super) fn start(options: &SessionOptions, first: &Frame) -> Result<StartedEncoder> {
    let header = video_header(first.info.width, first.info.height, options.fps)?;
    let mut failures = Vec::new();
    let candidates = CANDIDATES.iter().flat_map(|&name| {
        let d3d11 = (cfg!(windows) && name.ends_with("_nvenc")).then_some((name, VideoInput::D3d11));
        d3d11.into_iter().chain([(name, VideoInput::Rgba)])
    });
    for (name, upload) in candidates {
        let encoder = VideoEncoder(name);
        let spool = tempfile::Builder::new()
            .prefix("gsm-capture-")
            .tempdir_in(&options.directory)
            .map_err(|e| error("storage", e))?;
        let mut child = encoder
            .command(options, spool.path(), upload)?
            .spawn()
            .map_err(|e| error("encoder", e))?;
        let mut input = child.stdin.take().expect("piped encoder input");
        let segment = spool
            .path()
            .join(format!("segment-000000.{}", encoder.extension()));
        let log_path = spool.path().join("encoder.log");
        // Keep the successfully initialized process. A separate capability
        // probe can succeed even when the real session cannot acquire the GPU.
        let ready = thread::scope(|scope| {
            let writer = scope.spawn(|| -> Result<()> {
                input.write_all(&header).map_err(|e| error("encoder", e))?;
                write_packet(&mut input, 0, &first.pixels)
            });
            let deadline = Instant::now() + Duration::from_secs(3);
            let ready = loop {
                if !matches!(child.try_wait(), Ok(None)) || Instant::now() >= deadline {
                    break false;
                }
                if fs::metadata(&segment).is_ok_and(|m| m.len() > 44) {
                    break true;
                }
                // FFmpeg can report a fatal encoder error, then wait for the
                // still-open input pipe. Drivers may also log recoverable errors
                // while trying adapters, so only act on FFmpeg's terminal error.
                if fs::metadata(&log_path).is_ok_and(|m| m.len() != 0)
                    && fs::read_to_string(&log_path).is_ok_and(|log| {
                        log.contains("Error while opening encoder")
                            || log.contains("Error initializing output stream")
                    })
                {
                    break false;
                }
                thread::sleep(Duration::from_millis(8));
            };
            if !ready {
                let _ = child.kill();
            }
            ready
                && writer
                    .join()
                    .expect("encoder input writer panicked")
                    .is_ok()
        });
        if ready {
            return Ok(StartedEncoder {
                encoder,
                spool,
                child,
                input,
            });
        }
        let _ = child.kill();
        let _ = child.wait();
        let log = fs::read_to_string(&log_path).unwrap_or_default();
        failures.push(format!(
            "{name}: {}",
            log.lines().next().unwrap_or("no encoded frame")
        ));
    }
    Err(error("encoder", failures.join("\n")))
}
