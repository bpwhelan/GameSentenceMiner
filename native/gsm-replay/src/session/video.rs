use super::{lock, video_header, write_packet, SessionOptions};
use crate::replay::{error, hidden_command};
use crate::ring::{pump_ivf_pipe, pump_mpegts_pipe, VideoFormat, VideoRing};
use kimochi_capture::{Frame, Result};
use std::io::{Read, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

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

    fn command(self, options: &SessionOptions, input: VideoInput<'_>) -> Command {
        let mut command = hidden_command(&options.ffmpeg);
        command.args([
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
        ]);
        if self.is_av1() {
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
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        command
    }
}

pub(super) struct StartedEncoder {
    pub encoder: VideoEncoder,
    pub child: Child,
    pub input: ChildStdin,
    pub ring: Arc<VideoRing>,
    pub reader: JoinHandle<()>,
    pub stderr_thread: JoinHandle<()>,
    pub stderr_log: Arc<Mutex<String>>,
}

fn read_stderr_tail(mut stream: impl Read, log: Arc<Mutex<String>>) {
    let mut chunk = [0u8; 2048];
    while let Ok(n) = stream.read(&mut chunk) {
        if n == 0 {
            break;
        }
        let text = String::from_utf8_lossy(&chunk[..n]);
        let mut guard = lock(&log);
        guard.push_str(&text);
        if guard.len() > 8192 {
            let cut = guard.floor_char_boundary(guard.len() - 4096);
            guard.drain(..cut);
        }
    }
}

pub(super) fn start(options: &SessionOptions, first: &Frame) -> Result<StartedEncoder> {
    let header = video_header(first.info.width, first.info.height, options.fps)?;
    let mut av1_header = video_header(first.info.width, first.info.height, 90_000)?;
    av1_header[8..12].copy_from_slice(b"AV01");
    let mut failures = Vec::new();
    let candidates = CANDIDATES.iter().flat_map(|&name| {
        let d3d11 = (cfg!(windows) && name.ends_with("_nvenc")).then_some((name, VideoInput::D3d11));
        d3d11.into_iter().chain([(name, VideoInput::Rgba)])
    });
    for (name, upload) in candidates {
        let encoder = VideoEncoder(name);
        let format = if encoder.is_av1() {
            VideoFormat::Ivf { header: av1_header }
        } else {
            VideoFormat::MpegTs
        };
        let ring = Arc::new(VideoRing::new(
            format,
            options.replay_seconds,
            options.directory.clone(),
        ));
        let mut child = encoder
            .command(options, upload)
            .spawn()
            .map_err(|e| error("encoder", e))?;
        let mut input = child.stdin.take().expect("piped encoder input");
        let stdout = child.stdout.take().expect("piped encoder output");
        let stderr = child.stderr.take().expect("piped encoder stderr");
        let stderr_log = Arc::new(Mutex::new(String::new()));
        let stderr_log_clone = Arc::clone(&stderr_log);
        let stderr_thread = thread::spawn(move || read_stderr_tail(stderr, stderr_log_clone));
        let ring_clone = Arc::clone(&ring);
        let reader = thread::spawn(move || {
            let _ = if encoder.is_av1() {
                pump_ivf_pipe(stdout, &ring_clone)
            } else {
                pump_mpegts_pipe(stdout, &ring_clone)
            };
        });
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
                if ring.has_started() {
                    break true;
                }
                // FFmpeg can report a fatal encoder error, then wait for the
                // still-open input pipe. Drivers may also log recoverable errors
                // while trying adapters, so only act on FFmpeg's terminal error.
                let terminal = {
                    let log = lock(&stderr_log);
                    log.contains("Error while opening encoder")
                        || log.contains("Error initializing output stream")
                };
                if terminal {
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
                child,
                input,
                ring,
                reader,
                stderr_thread,
                stderr_log,
            });
        }
        drop(input);
        let _ = child.kill();
        let _ = child.wait();
        let _ = reader.join();
        let _ = stderr_thread.join();
        let log = lock(&stderr_log).clone();
        failures.push(format!(
            "{name}: {}",
            log.lines().next().unwrap_or("no encoded frame")
        ));
    }
    Err(error("encoder", failures.join("\n")))
}
