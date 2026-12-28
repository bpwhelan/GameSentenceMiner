//! Native capture session and recorder ownership.
pub(crate) mod aac;
mod remote;
#[cfg(all(windows, target_env = "msvc", target_pointer_width = "64"))]
mod gpu;
pub(crate) mod video;
pub use remote::RemoteInput;

use crate::audio_target;
use gsm_ocr_frame::GrayMode;
pub use crate::export::ExportJob;
use crate::export::ReplayAudio;
use crate::longplay::{Archive, ArchiveInfo};
use crate::replay::{error, hidden_command, prepare_media_processes, tick_pts, wait_child};
use crate::ring::VideoRing;
use kimochi_capture::audio::{now_ms, AudioRing, SystemAudio};
use kimochi_capture::{
    crop_rect, CaptureBackend, CaptureError, CaptureRequest, Crop, Frame, Result,
};
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

pub type Backend = Arc<Mutex<Box<dyn CaptureBackend>>>;

pub fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|p| p.into_inner())
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SessionOptions {
    pub source_id: String,
    /// The game owns the session and audio even when Magpie supplies the video.
    #[serde(default)]
    pub presentation: Option<CaptureRequest>,
    #[serde(default)]
    pub presentation_canvas: Option<[u32; 2]>,
    #[serde(default)]
    pub crop: Option<Crop>,
    pub ffmpeg: PathBuf,
    pub directory: PathBuf,
    #[serde(default = "default_fps")]
    pub fps: u32,
    /// Zero preserves the cropped source resolution.
    #[serde(default)]
    pub max_height: u32,
    #[serde(default = "default_crf")]
    pub crf: u32,
    #[serde(default = "default_seconds")]
    pub replay_seconds: u32,
    #[serde(default = "default_audio")]
    pub audio: bool,
    #[serde(default)]
    pub longplay_path: Option<PathBuf>,
}
fn default_fps() -> u32 {
    15
}
fn default_crf() -> u32 {
    23
}
fn default_seconds() -> u32 {
    300
}
fn default_audio() -> bool {
    true
}

impl SessionOptions {
    pub fn validate(&self) -> Result<()> { self.validate_input(false) }

    fn validate_input(&self, remote: bool) -> Result<()> {
        if self.max_height > 4320 || !(16..=32).contains(&self.crf) {
            return Err(error(
                "invalid_settings",
                "Invalid recording resolution or quality",
            ));
        }
        if let Some(crop) = self.crop {
            crop_rect(Some(crop), crop.reference_width, crop.reference_height)?;
            if crop.width < 2 || crop.height < 2 {
                return Err(error(
                    "invalid_crop",
                    "The crop must be at least 2 × 2 pixels",
                ));
            }
        }
        if !(1..=60).contains(&self.fps) || !(1..=3600).contains(&self.replay_seconds) {
            return Err(error(
                "invalid_settings",
                "Capture requires 1–60 FPS and a replay buffer of 1–3600 seconds",
            ));
        }
        if !self.ffmpeg.is_absolute() || !self.ffmpeg.is_file() || !self.directory.is_absolute() {
            return Err(error(
                "invalid_settings",
                "Capture requires an installed FFmpeg executable and an absolute storage directory",
            ));
        }
        if self.audio && !remote {
            audio_target(&self.source_id, cfg!(windows))?;
        }
        if self
            .longplay_path
            .as_ref()
            .is_some_and(|path| !path.is_absolute() || path.exists())
        {
            return Err(error(
                "invalid_settings",
                "Longplay requires a new, absolute output path",
            ));
        }
        Ok(())
    }
}

struct Shared {
    stop: AtomicBool,
    failure: Mutex<Option<CaptureError>>,
    latest: Mutex<CaptureImage>,
    presentation: Mutex<Option<Arc<CaptureRequest>>>,
    audio: Mutex<AudioRing>,
    audio_progress: aac::Progress,
    frames: AtomicU64,
    flush_through: AtomicU64,
    start_ms: Mutex<Option<f64>>,
    writer_progress: Mutex<Instant>,
    archive: Mutex<Option<Archive>>,
}

struct CaptureImage {
    // GPU sessions read back on demand. Do not retain an unused startup
    // screenshot (or construct a second black CPU frame on minimize).
    frame: Option<Arc<Frame>>,
    signal: VideoSignal,
}

#[derive(Clone, Copy, PartialEq)]
enum VideoSignal {
    Visible,
    Hidden,
    Lost,
}

impl CaptureImage {
    fn cpu_frame(&self) -> Result<Arc<Frame>> {
        self.frame
            .clone()
            .ok_or_else(|| error("capture", "GPU capture stopped"))
    }

    fn blank(&mut self, signal: VideoSignal) {
        if self.signal == VideoSignal::Visible {
            if let Some(frame) = &mut self.frame {
                let mut info = frame.info.clone();
                info.source_bounds = None;
                let pixels = vec![[0, 0, 0, 255]; frame.pixels.len() / 4].into_flattened();
                *frame = Arc::new(Frame { info, pixels });
            }
        }
        self.signal = signal;
    }
}

impl Shared {
    fn request_stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
        self.audio_progress.notify();
    }

    fn fail(&self, failure: CaptureError) {
        let mut current = lock(&self.failure);
        if current.is_none() {
            *current = Some(failure);
        }
        self.request_stop();
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct SessionStatus {
    pub running: bool,
    pub source_lost: bool,
    pub source_id: String,
    pub started_at_ms: Option<f64>,
    pub duration_seconds: f64,
    pub buffered_seconds: f64,
    pub audio_source: Option<String>,
    pub video_encoder: &'static str,
    pub video_transport: &'static str,
    pub width: u32,
    pub height: u32,
    pub error: Option<CaptureError>,
    pub longplay: Option<ArchiveInfo>,
}

#[derive(Debug, Serialize)]
pub struct SavedReplay {
    pub path: PathBuf,
    pub source_id: String,
    pub start_ms: f64,
    pub end_ms: f64,
    pub duration_seconds: f64,
}

enum Input {
    Local(Backend),
    Android(remote::Decoder),
}

pub enum Snapshot {
    Color(Arc<Frame>),
    Gray { width: u32, height: u32, pixels: Vec<u8> },
}

impl Snapshot {
    pub fn color(self) -> Result<Arc<Frame>> {
        match self {
            Self::Color(frame) => Ok(frame),
            Self::Gray { .. } => Err(error("capture", "Expected a color snapshot")),
        }
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
struct SnapshotRequest {
    uncropped: bool,
    gray: Option<GrayMode>,
    reply: std::sync::mpsc::SyncSender<Result<Snapshot>>,
}
type SnapshotRequests = std::sync::mpsc::Sender<SnapshotRequest>;

struct LocalAudio {
    target_pid: Option<u32>,
}

pub struct Session {
    options: SessionOptions,
    output_size: (u32, u32),
    shared: Arc<Shared>,
    video_ring: Arc<VideoRing>,
    child: Option<Child>,
    video_reader: Option<JoinHandle<()>>,
    stderr_thread: Option<JoinHandle<()>>,
    stderr_log: Option<Arc<Mutex<String>>>,
    snapshots: Option<SnapshotRequests>,
    encoder: video::VideoEncoder,
    audio_encoder: Option<aac::Encoder>,
    decoder: Option<remote::Decoder>,
    threads: Vec<JoinHandle<()>>,
    audio_source: Option<String>,
    longplay_info: Option<ArchiveInfo>,
}

impl Session {
    pub fn start(backend: Backend, options: SessionOptions) -> Result<Self> {
        options.validate()?;
        let request = CaptureRequest {
            source_id: options.source_id.clone(),
            crop: options.crop,
        };
        let first = capture_video(&backend, &request, options.presentation.as_ref())?;
        let audio = if options.audio {
            Some(LocalAudio {
                target_pid: audio_target(&options.source_id, cfg!(windows))?,
            })
        } else {
            None
        };
        Self::start_inner(Input::Local(backend), options, first, audio)
    }

    pub fn start_remote(mut options: SessionOptions, input: RemoteInput) -> Result<Self> {
        options.validate_input(true)?;
        let (decoder, first) = remote::Decoder::open(&options, input)?;
        // Remote streams arrive precomposed and bypass the local capture backend.
        options.crop = None;
        Self::start_inner(Input::Android(decoder), options, Arc::new(first), None)
    }

    fn start_inner(
        input_source: Input,
        options: SessionOptions,
        first: Arc<Frame>,
        audio: Option<LocalAudio>,
    ) -> Result<Self> {
        prepare_media_processes()?;
        fs::create_dir_all(&options.directory).map_err(|e| error("storage", e))?;
        if first.info.width < 2 || first.info.height < 2 {
            return Err(error("empty_source", "The selected window has no image"));
        }
        let (width, height) = canvas_size(&first, &options);
        let StartedVideo {
            encoder,
            ring: video_ring,
            child,
            video_reader,
            stderr_thread,
            stderr_log,
            writer,
            snapshots,
        } = FrameWriter::start(&input_source, &options, first.clone(), width, height)?;

        // Live 48 kHz AAC encoding stores the full replay window in compressed
        // ADTS packets (~7.5 MB for 300s). Keep the raw PCM ring compact unless
        // live AAC encoding is unavailable or the audio device is non-48 kHz.
        const LIVE_AAC_RING_SECONDS: f64 = 20.0;
        let initial_audio_seconds = if options.audio {
            (options.replay_seconds as f64 + 12.0).min(LIVE_AAC_RING_SECONDS)
        } else {
            1.0
        };
        let shared = Arc::new(Shared {
            stop: AtomicBool::new(false),
            failure: Mutex::new(None),
            presentation: Mutex::new(options.presentation.clone().map(Arc::new)),
            latest: Mutex::new(CaptureImage {
                frame: snapshots.is_none().then_some(first),
                signal: VideoSignal::Visible,
            }),
            audio: Mutex::new(AudioRing::new(48_000, initial_audio_seconds)),
            audio_progress: aac::Progress::default(),
            frames: AtomicU64::new(0),
            flush_through: AtomicU64::new(0),
            start_ms: Mutex::new(None),
            writer_progress: Mutex::new(Instant::now()),
            archive: Mutex::new(None),
        });
        let mut session = Self {
            options,
            output_size: (width, height),
            shared,
            video_ring,
            child,
            video_reader,
            stderr_thread,
            stderr_log,
            snapshots,
            encoder,
            audio_encoder: None,
            decoder: None,
            threads: Vec::new(),
            audio_source: None,
            longplay_info: None,
        };
        // Trying multiple video encoders can outlast the audio queue. Start
        // capturing only once the video writer is ready to run.
        let audio = match audio.map(|target| SystemAudio::start(target.target_pid)).transpose() {
            Ok(audio) => audio,
            Err(error) => {
                drop(writer);
                return Err(error);
            }
        };
        session.audio_source = audio.as_ref().map(SystemAudio::source);
        if let Some(path) = &session.options.longplay_path {
            match Archive::new(path, &session.options.source_id, session.options.crop.is_some()) {
                Ok(archive) => *lock(&session.shared.archive) = Some(archive),
                Err(e) => {
                    drop(writer);
                    return Err(e);
                }
            }
        }
        let state = session.shared.clone();
        let fps = session.options.fps;
        match input_source {
            Input::Android(mut decoder) => {
                decoder.read_frames(&mut session);
                session.decoder = Some(decoder);
                if session.options.audio { session.audio_source = Some("Android playback".into()); }
            }
            Input::Local(_) if session.snapshots.is_some() => {}
            Input::Local(backend) => {
                let request = CaptureRequest {
                    source_id: session.options.source_id.clone(),
                    crop: session.options.crop,
                };
                session.threads.push(thread::spawn(move || {
                    let interval = Duration::from_secs_f64(1.0 / fps as f64);
                    let mut failing_since = None;
                    while !state.stop.load(Ordering::SeqCst) {
                        let tick = Instant::now();
                        let presentation = lock(&state.presentation).clone();
                        let result = capture_video(&backend, &request, presentation.as_deref());
                        match result {
                            Ok(frame) => {
                                *lock(&state.latest) = CaptureImage {
                                    frame: Some(frame),
                                    signal: VideoSignal::Visible,
                                };
                                failing_since = None;
                            }
                            // Keep the rolling history available while the controller times
                            // the inactive window or missing output and looks for a new match.
                            Err(e) if matches!(e.code, kimochi_capture::WINDOW_HIDDEN | "stale_source") => {
                                let signal = if e.code == "stale_source" {
                                    VideoSignal::Lost
                                } else {
                                    VideoSignal::Hidden
                                };
                                lock(&state.latest).blank(signal);
                                failing_since = None;
                                thread::sleep(Duration::from_millis(250));
                                continue;
                            }
                            Err(e)
                                if e.code == "permission"
                                    || failing_since.get_or_insert_with(Instant::now).elapsed()
                                        > Duration::from_secs(3) =>
                            {
                                state.fail(e);
                                break;
                            }
                            Err(_) => {}
                        }
                        thread::sleep(interval.saturating_sub(tick.elapsed()));
                    }
                }));
            }
        }
        if let Some(mut audio) = audio {
            let state = session.shared.clone();
            session.threads.push(thread::spawn(move || {
                while !state.stop.load(Ordering::SeqCst) {
                    if audio.drain_into(&mut lock(&state.audio)) > 0 {
                        state.audio_progress.samples_ready();
                    }
                    if let Some(reason) = audio.ended() {
                        state.fail(error("audio_ended", reason));
                        break;
                    }
                    if audio.dropped_chunks() > 0 {
                        state.fail(error(
                            "audio_overrun",
                            "Audio could not keep up with capture",
                        ));
                        break;
                    }
                    thread::sleep(Duration::from_millis(20));
                }
                audio.drain_into(&mut lock(&state.audio));
            }));
        }
        let state = session.shared.clone();
        let ring = Arc::clone(&session.video_ring);
        let seconds = session.options.replay_seconds;
        session.threads.push(thread::spawn(move || {
            if let Err(e) = write_frames(writer, &state, &ring, fps) {
                state.fail(e);
            }
        }));
        if session.options.audio {
            session.audio_encoder = aac::Encoder::start(
                &session.options.ffmpeg,
                session.shared.clone(),
                fps,
                seconds,
            )
            .ok();
            if session.audio_encoder.is_none() {
                lock(&session.shared.audio).set_seconds(seconds as f64 + 12.0);
            }
        }
        let deadline = Instant::now() + Duration::from_secs(2);
        while session.shared.frames.load(Ordering::SeqCst) == 0
            && !session.shared.stop.load(Ordering::SeqCst)
            && Instant::now() < deadline
        {
            thread::sleep(Duration::from_millis(5));
        }
        Ok(session)
    }

    pub fn status(&mut self) -> SessionStatus {
        if !self.shared.stop.load(Ordering::SeqCst) {
            if let Some(status) = self.child.as_mut().and_then(|c| c.try_wait().ok().flatten()) {
                self.shared.fail(error(
                    "encoder",
                    format!("Encoder exited ({status}): {}", self.encoder_error()),
                ));
            }
            if lock(&self.shared.writer_progress).elapsed() > Duration::from_secs(5) {
                self.shared.fail(error(
                    "encoder_stalled",
                    "The encoder stopped accepting frames",
                ));
                if let Some(child) = self.child.as_mut() { let _ = child.kill(); }
            }
        }
        let duration = self.shared.frames.load(Ordering::SeqCst) as f64 / self.options.fps as f64;
        let started_at_ms = *lock(&self.shared.start_ms);
        let longplay = lock(&self.shared.archive)
            .as_ref()
            .map(|archive| {
                let mut info = archive.info.clone();
                info.start_ms = started_at_ms;
                info.end_ms = started_at_ms.map(|start| start + duration * 1000.0);
                info
            })
            .or_else(|| self.longplay_info.clone());
        let latest = lock(&self.shared.latest);
        SessionStatus {
            running: !self.shared.stop.load(Ordering::SeqCst),
            source_lost: latest.signal == VideoSignal::Lost,
            source_id: self.options.source_id.clone(),
            started_at_ms,
            duration_seconds: duration,
            buffered_seconds: duration.min(self.options.replay_seconds as f64),
            audio_source: self.audio_source.clone(),
            video_encoder: self.encoder.0,
            video_transport: if self.uses_direct_gpu() {
                "d3d11-nvenc"
            } else {
                "rgba-pipe"
            },
            width: self.output_size.0,
            height: self.output_size.1,
            error: lock(&self.shared.failure).clone(),
            longplay,
        }
    }

    fn encoder_error(&self) -> String {
        let text = self
            .stderr_log
            .as_ref()
            .map(|log| lock(log).clone())
            .unwrap_or_default();
        text.chars()
            .rev()
            .take(2000)
            .collect::<String>()
            .chars()
            .rev()
            .collect()
    }

    pub fn frame(&self) -> Result<Arc<Frame>> {
        self.request_frame(false, None)?.color()
    }

    pub fn uses_direct_gpu(&self) -> bool {
        self.snapshots.is_some()
    }

    fn request_frame(&self, uncropped: bool, gray: Option<GrayMode>) -> Result<Snapshot> {
        if let Some(requests) = self
            .snapshots
            .as_ref()
            .filter(|_| !self.shared.stop.load(Ordering::Acquire))
        {
            let (reply, response) = std::sync::mpsc::sync_channel(1);
            requests
                .send(SnapshotRequest { uncropped, gray, reply })
                .map_err(|_| error("capture", "GPU capture stopped"))?;
            return response
                .recv_timeout(Duration::from_secs(2))
                .map_err(|_| error("capture", "GPU snapshot timed out"))?;
        }
        lock(&self.shared.latest).cpu_frame().map(Snapshot::Color)
    }

    pub fn set_presentation(&self, request: Option<CaptureRequest>) {
        *lock(&self.shared.presentation) = request.map(Arc::new);
    }

    pub fn uncropped_game_frame(&self) -> Result<Option<Arc<Frame>>> {
        self.game_snapshot(None)?.map(Snapshot::color).transpose()
    }

    pub fn game_snapshot(&self, gray: Option<GrayMode>) -> Result<Option<Snapshot>> {
        if self.options.crop.is_some() && self.snapshots.is_none() {
            return Ok(None);
        }
        let snapshot = self.request_frame(true, gray)?;
        if let Snapshot::Color(frame) = &snapshot {
            if frame.info.source_id != self.options.source_id
                || frame.info.crop_pixels != [0, 0, frame.info.full_width, frame.info.full_height]
            {
                return Ok(None);
            }
        }
        Ok(Some(snapshot))
    }

    pub fn recording_source(&self, source: &str) -> bool {
        source == self.options.source_id && !self.shared.stop.load(Ordering::SeqCst)
    }

    /// Use the same fixed canvas as the encoder when a running window changes size.
    pub fn output_frame(&self) -> Result<Arc<Frame>> {
        let (width, height) = self.output_size;
        Ok(on_canvas(self.frame()?, width, height))
    }

    pub fn stop(&mut self) {
        self.shared.request_stop();
        self.decoder.take();
        self.audio_encoder.take();
        let deadline = Instant::now() + Duration::from_secs(3);
        while self.threads.iter().any(|t| !t.is_finished()) && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(20));
        }
        if self.threads.iter().any(|t| !t.is_finished()) {
            if let Some(child) = self.child.as_mut() {
                let _ = child.kill();
            }
        }
        for worker in self.threads.drain(..) {
            let _ = worker.join();
        }
        if let Some(child) = self.child.as_mut() {
            if let Err(e) = wait_child(child, Duration::from_secs(5)) {
                self.shared.fail(e);
            }
        }
        if let Some(reader) = self.video_reader.take() {
            let _ = reader.join();
        }
        if let Some(stderr) = self.stderr_thread.take() {
            let _ = stderr.join();
        }
        let duration =
            self.shared.frames.load(Ordering::SeqCst) as f64 / self.options.fps as f64;
        self.video_ring.close(duration);
        if let Some(mut archive) = lock(&self.shared.archive).take() {
            if let Some(start) = *lock(&self.shared.start_ms) {
                if let Err(e) =
                    archive.checkpoint(&self.video_ring, &self.shared.audio, start, duration, true)
                {
                    self.shared.fail(e);
                }
            }
            self.longplay_info = Some(archive.info.clone());
        }
    }

    pub fn save(&mut self, destination: &Path, seconds: Option<f64>) -> Result<SavedReplay> {
        self.prepare_save(destination, seconds)?
            .finish(&AtomicBool::new(false))
    }

    pub fn prepare_save(&mut self, destination: &Path, seconds: Option<f64>) -> Result<ExportJob> {
        if !destination.is_absolute() {
            return Err(error("output_path", "Replay output path must be absolute"));
        }
        let end_tick = self.shared.frames.load(Ordering::SeqCst);
        let end = end_tick as f64 / self.options.fps as f64;
        let end_pts = tick_pts(end_tick, self.options.fps);
        if !self.uses_direct_gpu() {
            self.shared
                .flush_through
                .store(end_tick + 2, Ordering::Release);
        }
        let seconds = seconds
            .unwrap_or(self.options.replay_seconds as f64)
            .min(self.options.replay_seconds as f64);
        let started = (*lock(&self.shared.start_ms))
            .ok_or_else(|| error("empty_buffer", "The replay buffer is starting"))?;
        let status = self.status();
        if let Some(failure) = status.error {
            return Err(failure);
        }
        if !status.running {
            self.stop();
        }
        let deadline = Instant::now() + Duration::from_secs(8);
        let ring = Arc::clone(&self.video_ring);
        let video = ring.snapshot(end, end_pts, seconds, deadline, || {
            let status = self.status();
            if let Some(failure) = status.error {
                return Err(failure);
            }
            if !status.running {
                self.stop();
            }
            Ok(())
        })?;
        let start_ms = started + video.start * 1000.0;
        let end_ms = started + video.end * 1000.0;
        // Prefer the already-encoded live AAC packet cache before touching the
        // raw PCM AudioRing mutex so saves avoid copying 58-691 MB of f32 PCM
        // and blocking the 20 ms WASAPI drain thread.
        let encoded_audio = self
            .audio_encoder
            .as_ref()
            .and_then(|e| e.cache.snapshot(video.start, video.end));
        let audio = if encoded_audio.is_some() {
            ReplayAudio::silence(48_000, start_ms, end_ms)
        } else {
            let audio_ring = lock(&self.shared.audio);
            if audio_ring.is_empty() {
                ReplayAudio::silence(audio_ring.sample_rate(), start_ms, end_ms)
            } else {
                ReplayAudio::snapshot(&audio_ring, start_ms, end_ms)
            }
        };
        Ok(ExportJob {
            encoder: self.encoder,
            audio,
            encoded_audio,
            video_preroll: false,
            options: self.options.clone(),
            video,
            destination: destination.into(),
            start_ms,
            end_ms,
        })
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.stop();
    }
}

// IVF carries an explicit frame number with each RGBA packet. This lets FFmpeg
// hold a picture across skipped ticks without sending or encoding the duplicates.
fn video_header(width: u32, height: u32, fps: u32) -> Result<[u8; 32]> {
    let dimension = |v| u16::try_from(v).map_err(|_| error("dimensions", "Capture is too large"));
    let mut header = [0; 32];
    header[..4].copy_from_slice(b"DKIF");
    header[6..8].copy_from_slice(&32u16.to_le_bytes());
    header[8..12].copy_from_slice(b"RGBA");
    header[12..14].copy_from_slice(&dimension(width)?.to_le_bytes());
    header[14..16].copy_from_slice(&dimension(height)?.to_le_bytes());
    header[16..20].copy_from_slice(&fps.to_le_bytes());
    header[20..24].copy_from_slice(&1u32.to_le_bytes());
    Ok(header)
}

fn write_packet(input: &mut impl Write, tick: u64, pixels: &[u8]) -> Result<()> {
    let mut header = [0; 12];
    header[..4].copy_from_slice(&(pixels.len() as u32).to_le_bytes());
    header[4..].copy_from_slice(&tick.to_le_bytes());
    input
        .write_all(&header)
        .and_then(|_| input.write_all(pixels))
        .map_err(|e| error("encoder", e))
}

enum FrameWriter {
    Pipe {
        input: ChildStdin,
        source: Arc<Frame>,
        output_size: (u32, u32),
        canvas_buf: Vec<u8>,
        columns_cache: (u32, u32, Vec<usize>),
    },
    #[cfg(all(windows, target_env = "msvc", target_pointer_width = "64"))]
    Gpu(Box<gpu::Writer>),
}

struct StartedVideo {
    encoder: video::VideoEncoder,
    ring: Arc<VideoRing>,
    child: Option<Child>,
    video_reader: Option<JoinHandle<()>>,
    stderr_thread: Option<JoinHandle<()>>,
    stderr_log: Option<Arc<Mutex<String>>>,
    writer: FrameWriter,
    snapshots: Option<SnapshotRequests>,
}

impl FrameWriter {
    fn is_gpu(&self) -> bool {
        #[cfg(all(windows, target_env = "msvc", target_pointer_width = "64"))]
        if matches!(self, Self::Gpu(_)) {
            return true;
        }
        false
    }

    fn start(
        _source: &Input,
        options: &SessionOptions,
        first: Arc<Frame>,
        width: u32,
        height: u32,
    ) -> Result<StartedVideo> {
        #[cfg(all(windows, target_env = "msvc", target_pointer_width = "64"))]
        if let Input::Local(backend) = _source {
            if lock(backend).capabilities().backend == "windows-graphics-capture"
                && options.source_id.starts_with("windows:window:")
                && std::env::var_os("GSM_REPLAY_DISABLE_DIRECT_GPU").is_none()
            {
                let (requests, snapshots) = std::sync::mpsc::channel();
                match gpu::Writer::start(options, width, height, snapshots) {
                    Ok((writer, encoder, ring)) => {
                        lock(backend).close();
                        return Ok(StartedVideo {
                            encoder,
                            ring,
                            child: None,
                            video_reader: None,
                            stderr_thread: None,
                            stderr_log: None,
                            writer: Self::Gpu(Box::new(writer)),
                            snapshots: Some(requests),
                        });
                    }
                    Err(e) => eprintln!(
                        "Direct GPU replay unavailable, trying FFmpeg: {}",
                        e.message
                    ),
                }
            }
        }
        let output = on_canvas(first.clone(), width, height);
        let started = video::start(options, &output)?;
        // A scaled canvas is uniquely owned. An unscaled frame is still
        // shared with the source and needs no separate canvas.
        let canvas_buf = Arc::into_inner(output)
            .map(|frame| frame.pixels)
            .unwrap_or_default();
        Ok(StartedVideo {
            encoder: started.encoder,
            ring: started.ring,
            child: Some(started.child),
            video_reader: Some(started.reader),
            stderr_thread: Some(started.stderr_thread),
            stderr_log: Some(started.stderr_log),
            writer: Self::Pipe {
                input: started.input,
                source: first,
                output_size: (width, height),
                canvas_buf,
                columns_cache: (0, 0, Vec::new()),
            },
            snapshots: None,
        })
    }

    fn tick(&mut self, state: &Shared, tick: u64, required: bool) -> Result<bool> {
        match self {
            Self::Pipe {
                input,
                source,
                output_size: (width, height),
                canvas_buf,
                columns_cache,
            } => {
                let frame = lock(&state.latest).cpu_frame()?;
                let unchanged = Arc::ptr_eq(source, &frame)
                    || (source.info.width == frame.info.width
                        && source.info.height == frame.info.height
                        && source.pixels == frame.pixels);
                let direct_match = (frame.info.width, frame.info.height) == (*width, *height);
                if !unchanged && !direct_match {
                    scale_into_canvas(&frame, *width, *height, canvas_buf, columns_cache);
                }
                *source = frame;
                if required || !unchanged {
                    let pixels: &[u8] = if direct_match {
                        &source.pixels
                    } else {
                        if canvas_buf.is_empty() {
                            scale_into_canvas(source, *width, *height, canvas_buf, columns_cache);
                        }
                        canvas_buf.as_slice()
                    };
                    write_packet(input, tick, pixels)?;
                    return Ok(true);
                }
                Ok(false)
            }
            #[cfg(all(windows, target_env = "msvc", target_pointer_width = "64"))]
            Self::Gpu(writer) => writer.tick(state, tick, required),
        }
    }

    fn wait_until(&mut self, _state: &Shared, deadline: Instant) -> Result<()> {
        #[cfg(all(windows, target_env = "msvc", target_pointer_width = "64"))]
        if let Self::Gpu(writer) = self {
            return writer.wait_until(_state, deadline);
        }
        thread::sleep(deadline.saturating_duration_since(Instant::now()));
        Ok(())
    }

    fn finish(&mut self, count: u64, skipped: bool) -> Result<()> {
        match self {
            Self::Pipe {
                input,
                source,
                output_size: (width, height),
                canvas_buf,
                columns_cache,
            } => {
                if skipped {
                    let pixels: &[u8] = if (source.info.width, source.info.height) == (*width, *height) {
                        &source.pixels
                    } else {
                        if canvas_buf.is_empty() {
                            scale_into_canvas(source, *width, *height, canvas_buf, columns_cache);
                        }
                        canvas_buf.as_slice()
                    };
                    write_packet(input, count - 1, pixels)?;
                }
                Ok(())
            }
            #[cfg(all(windows, target_env = "msvc", target_pointer_width = "64"))]
            Self::Gpu(writer) => writer.finish(count),
        }
    }
}

fn write_frames(
    mut writer: FrameWriter,
    state: &Shared,
    ring: &VideoRing,
    fps: u32,
) -> Result<()> {
    let origin = Instant::now();
    *lock(&state.start_ms) = Some(now_ms());
    *lock(&state.writer_progress) = origin;
    let interval = Duration::from_secs_f64(1.0 / fps as f64);
    let segment_ticks = u64::from(fps) * 2;
    let direct_gpu = writer.is_gpu();
    let mut skipped = false;
    // The startup handshake committed tick zero to the live encoder.
    let mut count = 1u64;
    state.frames.store(count, Ordering::SeqCst);
    state.audio_progress.notify();
    writer.wait_until(state, origin + interval)?;
    while !state.stop.load(Ordering::SeqCst) {
        let bookend = !direct_gpu && (count + 1).is_multiple_of(segment_ticks);
        let required = count <= state.flush_through.load(Ordering::Acquire)
            || count.is_multiple_of(segment_ticks)
            || bookend;
        skipped = !writer.tick(state, count, required)?;
        count += 1;
        state.frames.store(count, Ordering::SeqCst);
        state.audio_progress.notify();
        *lock(&state.writer_progress) = Instant::now();
        if count.is_multiple_of(fps as u64) {
            if let Some(archive) = lock(&state.archive).as_mut() {
                let start = lock(&state.start_ms).unwrap_or_else(now_ms);
                archive.checkpoint(ring, &state.audio, start, count as f64 / fps as f64, false)?;
            }
        }
        let deadline = origin + interval.mul_f64(count as f64);
        if Instant::now().saturating_duration_since(deadline) > Duration::from_secs(2) {
            return Err(error(
                "encoder_overrun",
                "Recording cannot keep up; lower the capture frame rate",
            ));
        }
        writer.wait_until(state, deadline)?;
    }
    writer.finish(count, skipped)
}

// The scaler can close between the desktop sample and this frame. Only a
// failure from the game itself can mark the game as lost.
fn capture_video(
    backend: &Backend,
    game: &CaptureRequest,
    presentation: Option<&CaptureRequest>,
) -> Result<Arc<Frame>> {
    let mut backend = lock(backend);
    if let Some(request) =
        presentation.filter(|p| crate::presentation_matches(&game.source_id, &p.source_id))
    {
        if let Ok(frame) = backend.capture_shared(request) {
            return Ok(frame);
        }
    }
    backend.capture_output(game)
}

fn canvas_size(frame: &Frame, options: &SessionOptions) -> (u32, u32) {
    let (width, height) = (frame.info.width, frame.info.height);
    // Reserve room for scaling that may start later in the same replay.
    if let Some([w, h]) = options.presentation_canvas {
        // The monitor fits the full game. A saved subregion gets the same
        // scale factor as the rest of the game.
        let factor = (w as f64 / frame.info.full_width.max(1) as f64)
            .min(h as f64 / frame.info.full_height.max(1) as f64);
        if factor > 1.0 && w <= 8192 && h <= 8192 {
            return recording_size(
                (width as f64 * factor).round() as u32,
                (height as f64 * factor).round() as u32,
                options.max_height,
            );
        }
    }
    recording_size(width, height, options.max_height)
}

/// Our 4:2:0 encoders require even dimensions. Only scale down after cropping.
fn recording_size(width: u32, height: u32, max_height: u32) -> (u32, u32) {
    let capped = if max_height == 0 {
        height
    } else {
        height.min(max_height)
    };
    let scaled_width = (u64::from(width) * u64::from(capped) / u64::from(height)) as u32;
    ((scaled_width & !1).max(2), (capped & !1).max(2))
}

pub fn recording_preview(frame: Frame, max_height: u32) -> Arc<Frame> {
    if frame.info.width < 2 || frame.info.height < 2 {
        return Arc::new(frame);
    }
    let (width, height) = recording_size(frame.info.width, frame.info.height, max_height);
    on_canvas(Arc::new(frame), width, height)
}

fn scale_into_canvas(
    frame: &Frame,
    width: u32,
    height: u32,
    pixels: &mut Vec<u8>,
    columns_cache: &mut (u32, u32, Vec<usize>),
) {
    let scale =
        (width as f64 / frame.info.width as f64).min(height as f64 / frame.info.height as f64);
    let w = (frame.info.width as f64 * scale).floor().max(1.0) as u32;
    let h = (frame.info.height as f64 * scale).floor().max(1.0) as u32;
    let left = (width - w) / 2;
    let top = (height - h) / 2;
    let needed = width as usize * height as usize * 4;
    if pixels.len() != needed {
        pixels.resize(needed, 0);
    }
    let direct = frame.info.width == w;
    if !direct && (columns_cache.0 != frame.info.width || columns_cache.1 != w) {
        columns_cache.0 = frame.info.width;
        columns_cache.1 = w;
        columns_cache.2.clear();
        columns_cache.2.extend(
            (0..w).map(|x| (u64::from(x) * u64::from(frame.info.width) / u64::from(w)) as usize),
        );
    }
    let columns = &columns_cache.2;
    let source_pixels = frame.pixels.as_chunks::<4>().0;
    let dest_pixels = pixels.as_chunks_mut::<4>().0;
    // Only clear the letterbox/pillarbox. Every pixel inside it is overwritten.
    let stride = width as usize;
    dest_pixels[..top as usize * stride].fill([0; 4]);
    dest_pixels[(top + h) as usize * stride..].fill([0; 4]);
    let mut previous_y = None;
    for y in 0..h {
        let source_y = (u64::from(y) * u64::from(frame.info.height) / u64::from(h)) as usize;
        let row = (y + top) as usize * stride;
        let start = row + left as usize;
        let end = start + w as usize;
        if w != width {
            dest_pixels[row..start].fill([0; 4]);
            dest_pixels[end..row + stride].fill([0; 4]);
        }
        if previous_y == Some(source_y) {
            dest_pixels.copy_within(start - stride..end - stride, start);
        } else {
            let row_start = source_y * frame.info.width as usize;
            let row = &source_pixels[row_start..row_start + frame.info.width as usize];
            if direct {
                dest_pixels[start..end].copy_from_slice(row);
            } else {
                for (target, &x) in dest_pixels[start..end].iter_mut().zip(columns) {
                    *target = row[x];
                }
            }
        }
        previous_y = Some(source_y);
    }
}

/// Resizing a live window never changes the encoder's input size or distorts it.
fn on_canvas(frame: Arc<Frame>, width: u32, height: u32) -> Arc<Frame> {
    if (frame.info.width, frame.info.height) == (width, height) {
        return frame;
    }
    let mut pixels = Vec::new();
    let mut columns_cache = (0, 0, Vec::new());
    scale_into_canvas(&frame, width, height, &mut pixels, &mut columns_cache);
    let mut info = frame.info.clone();
    info.width = width;
    info.height = height;
    info.stride = width as usize * 4;
    Arc::new(Frame { info, pixels })
}

#[cfg(test)]
mod tests {
    use super::*;
    use kimochi_capture::{Capabilities, FrameInfo, Source};

    #[test]
    fn resolution_cap_preserves_aspect_ratio_and_never_upscales_small_sources() {
        assert_eq!(recording_size(2560, 1440, 720), (1280, 720));
        assert_eq!(recording_size(900, 1600, 720), (404, 720));
        assert_eq!(recording_size(801, 601, 1080), (800, 600));
        assert_eq!(recording_size(1919, 1079, 0), (1918, 1078));
    }

    #[test]
    fn canvas_scaling_duplicates_the_correct_rows_and_centers_padding() {
        let frame = Arc::new(Frame {
            info: FrameInfo {
                source_id: "fixture".into(),
                width: 3,
                height: 2,
                stride: 12,
                full_width: 3,
                full_height: 2,
                crop_pixels: [0, 0, 3, 2],
                scale_factor: 1.,
                source_bounds: None,
                pixel_format: "rgba",
                color_space: "srgb",
                resolve_ms: 0.,
                acquisition_ms: 0.,
                pixels_ms: 0.,
                total_ms: 0.,
            },
            pixels: (1..=6).flat_map(|v| [v, 0, 0, 255]).collect(),
        });
        let red = |w, h| {
            on_canvas(frame.clone(), w, h)
                .pixels
                .chunks_exact(4)
                .map(|p| p[0])
                .collect::<Vec<_>>()
        };
        let top = [1, 1, 2, 2, 3];
        let bottom = [4, 4, 5, 5, 6];
        assert_eq!(red(5, 5), [[0; 5], top, top, bottom, [0; 5]].concat());
        assert_eq!(red(4, 1), [0, 1, 0, 0]);

        // Alternate a direct row copy and scaled frames in the same buffer.
        let mut pixels = vec![255; 5 * 5 * 4];
        let mut cache = (0, 0, Vec::new());
        for (width, height) in [(5, 5), (6, 2), (3, 5), (4, 1), (5, 5)] {
            scale_into_canvas(&frame, width, height, &mut pixels, &mut cache);
            assert_eq!(pixels, on_canvas(frame.clone(), width, height).pixels);
        }
    }

    #[test]
    fn displaced_pixels_are_reused_only_when_readers_are_done() {
        let mut backend = Synthetic::default();
        let frame = backend
            .capture_shared(&CaptureRequest {
                source_id: "fixture".into(),
                crop: None,
            })
            .unwrap();
        let len = frame.pixels.len();
        let address = frame.pixels.as_ptr();
        let mut replacement = remote::recycle_pixels(Some(frame.clone()), len);
        replacement.fill(7);
        assert_ne!(replacement.as_ptr(), address);
        assert_eq!(&frame.pixels[..4], &[255, 0, 0, 255]);
        let recycled = remote::recycle_pixels(Some(frame), len);
        assert_eq!(recycled.as_ptr(), address);
    }

    #[test]
    fn gpu_signals_do_not_require_a_cpu_image() {
        let mut latest = CaptureImage {
            frame: None,
            signal: VideoSignal::Visible,
        };
        latest.blank(VideoSignal::Hidden);
        latest.blank(VideoSignal::Lost);
        assert!(latest.signal == VideoSignal::Lost);
        assert!(latest.cpu_frame().is_err());
    }

    #[derive(Default)]
    struct Synthetic {
        sequence: u32,
        hidden: Arc<AtomicBool>,
    }
    impl CaptureBackend for Synthetic {
        fn capabilities(&self) -> Capabilities {
            Capabilities {
                backend: "test",
                enumeration: true,
                system_picker_required: false,
                retained_session: true,
            }
        }
        fn permission(&self) -> &'static str {
            "granted"
        }
        fn request_permission(&self) -> bool {
            true
        }
        fn enumerate(&mut self) -> Result<Vec<Source>> {
            Ok(vec![])
        }
        fn capture(&mut self, request: &CaptureRequest) -> Result<Frame> {
            if self.hidden.load(Ordering::SeqCst) {
                return Err(error(kimochi_capture::WINDOW_HIDDEN, "Minimized fixture"));
            }
            self.sequence += 1;
            let full_width = if self.sequence < 20 { 160 } else { 200 };
            let rect = crop_rect(request.crop, full_width, 90)?;
            let [left, _, width, height] = rect;
            let row: Vec<u8> = (left..left + width)
                .flat_map(|x| {
                    if x < full_width / 4 || x >= full_width * 3 / 4 {
                        [255, 0, 0, 255]
                    } else {
                        [0, 64, 128, 255]
                    }
                })
                .collect();
            Ok(Frame {
                info: FrameInfo {
                    source_id: request.source_id.clone(),
                    width,
                    height,
                    stride: width as usize * 4,
                    full_width,
                    full_height: 90,
                    crop_pixels: rect,
                    scale_factor: 1.0,
                    source_bounds: None,
                    pixel_format: "rgba",
                    color_space: "srgb",
                    resolve_ms: 0.0,
                    acquisition_ms: 0.0,
                    pixels_ms: 0.0,
                    total_ms: 0.0,
                },
                pixels: row.repeat(height as usize),
            })
        }
    }

    #[cfg(windows)]
    #[test]
    fn video_follows_only_the_scaler_bound_to_the_recorded_game() {
        use windows::{
            core::w,
            Win32::{Foundation::HANDLE, UI::WindowsAndMessaging::*},
        };
        let window = || unsafe {
            CreateWindowExW(
                WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
                w!("STATIC"),
                w!(""),
                WS_POPUP | WS_VISIBLE,
                -20000,
                -20000,
                4,
                4,
                None,
                None,
                None,
                None,
            )
            .unwrap()
        };
        let game = window();
        let scaler = window();
        let request = |h: windows::Win32::Foundation::HWND| CaptureRequest {
            source_id: format!("windows:window:0x{:X}:{}", h.0 as usize, std::process::id()),
            crop: None,
        };
        let source = request(game);
        let presentation = request(scaler);
        let backend: Backend = Arc::new(Mutex::new(Box::new(Synthetic::default())));
        let frame_source = || {
            capture_video(&backend, &source, Some(&presentation))
                .unwrap()
                .info
                .source_id
                .clone()
        };
        unsafe {
            assert_eq!(frame_source(), source.source_id);
            SetPropW(scaler, w!("Magpie.SrcHWND"), Some(HANDLE(game.0))).unwrap();
            assert_eq!(frame_source(), presentation.source_id);
            SetPropW(scaler, w!("Magpie.SrcHWND"), Some(HANDLE(scaler.0))).unwrap();
            assert_eq!(frame_source(), source.source_id);
            DestroyWindow(scaler).unwrap();
            assert_eq!(frame_source(), source.source_id);
            DestroyWindow(game).unwrap();
        }
    }

    #[test]
    #[ignore = "requires GSM_CAPTURE_TEST_FFMPEG; records synthetic frames and timed audio pulses"]
    fn live_save_uses_the_open_segment_and_preserves_cached_audio_timing() {
        let ffmpeg = PathBuf::from(std::env::var_os("GSM_CAPTURE_TEST_FFMPEG").unwrap());
        let dir = tempfile::tempdir().unwrap();
        let mut backend = Synthetic::default();
        let request = CaptureRequest {
            source_id: "fixture".into(),
            crop: None,
        };
        let first = backend.capture_shared(&request).unwrap();
        let options = SessionOptions {
            presentation: None,
            presentation_canvas: None,
            source_id: request.source_id,
            crop: None,
            ffmpeg: ffmpeg.clone(),
            directory: dir.path().into(),
            fps: 30,
            max_height: 0,
            crf: 23,
            replay_seconds: 2,
            audio: true,
            longplay_path: None,
        };
        let mut session = Session::start_inner(
            Input::Local(Arc::new(Mutex::new(Box::new(backend)))),
            options,
            first,
            None,
        )
        .unwrap();
        let start = lock(&session.shared.start_ms).unwrap();
        let tone: Vec<_> = (0..48_000 * 5)
            .map(|i| {
                if (100_800..105_600).contains(&i) {
                    0.5 * (std::f32::consts::TAU * 500. * i as f32 / 48_000.).sin()
                } else {
                    0.
                }
            })
            .collect();
        lock(&session.shared.audio).push(start, 48_000, &tone);
        thread::sleep(Duration::from_millis(2350));
        let mut job = session
            .prepare_save(&dir.path().join("clip.mp4"), None)
            .unwrap();
        let closed = session.video_ring.closed_gops_after(None).unwrap();
        assert!(
            closed.last().is_none_or(|s| s.end < job.video.end),
            "Waited for the next segment boundary"
        );
        assert!(
            job.encoded_audio.is_some(),
            "Live AAC cache should supply audio directly without touching raw PCM"
        );
        // Silence the fallback so only the normal cached route can produce the pulse.
        job.audio = ReplayAudio::silence(48_000, job.start_ms, job.end_ms);
        let audible_at = ((2.1 - job.video.start) * 48_000.).round() as usize;
        let saved = job.finish(&AtomicBool::new(false)).unwrap();
        let decoded = hidden_command(&ffmpeg)
            .args(["-v", "error", "-i"])
            .arg(&saved.path)
            .args(["-map", "0:a:0", "-ac", "1", "-f", "f32le", "-"])
            .output()
            .unwrap();
        assert!(decoded.status.success());
        let first_loud = decoded
            .stdout
            .as_chunks::<4>()
            .0
            .iter()
            .position(|&b| f32::from_le_bytes(b).abs() > 0.1)
            .unwrap();
        assert!(
            first_loud.abs_diff(audible_at) < 48,
            "AAC pulse shifted by more than 1ms: {first_loud} vs {audible_at}"
        );
        let packets = hidden_command(&ffmpeg)
            .args(["-v", "error", "-copyts", "-i"])
            .arg(&saved.path)
            .args(["-map", "0:a", "-c:a", "copy", "-f", "framecrc", "-"])
            .output()
            .unwrap();
        assert!(packets.status.success());
        let text = String::from_utf8(packets.stdout).unwrap();
        let mut times = text
            .lines()
            .filter(|line| !line.starts_with('#'))
            .map(|line| {
                let mut fields = line.split(',').skip(2).map(str::trim);
                (
                    fields.next().unwrap().parse::<i64>().unwrap(),
                    fields.next().unwrap().parse::<i64>().unwrap(),
                )
            });
        assert!(
            times.next().unwrap().0 < 0,
            "AAC priming must precede playback"
        );
        let (pts, length) = times.next_back().unwrap();
        assert!(
            (pts + length - 96_000).abs() <= 1,
            "Keep the last sample of the two-second cut"
        );
        let pending = session
            .prepare_save(&dir.path().join("pending.mp4"), Some(1.))
            .unwrap()
            .for_mining();
        drop(session);
        let pending = pending.finish(&AtomicBool::new(false)).unwrap();
        let decode = hidden_command(&ffmpeg)
            .args(["-v", "error", "-xerror", "-i"])
            .arg(pending.path)
            .args(["-f", "null", "-"])
            .output()
            .unwrap();
        assert!(
            decode.status.success(),
            "Switching sources must not invalidate an in-flight save"
        );
    }

    #[test]
    #[ignore = "requires GSM_CAPTURE_TEST_FFMPEG; verifies live AAC cache has no 1024-boundary pops"]
    fn live_cached_aac_has_no_1024_boundary_pops_under_half_sample_phase_and_jitter() {
        let ffmpeg = PathBuf::from(std::env::var_os("GSM_CAPTURE_TEST_FFMPEG").unwrap());
        let dir = tempfile::tempdir().unwrap();
        let mut backend = Synthetic::default();
        let request = CaptureRequest {
            source_id: "fixture".into(),
            crop: None,
        };
        let first = backend.capture_shared(&request).unwrap();
        let options = SessionOptions {
            presentation: None,
            presentation_canvas: None,
            source_id: request.source_id,
            crop: None,
            ffmpeg: ffmpeg.clone(),
            directory: dir.path().into(),
            fps: 30,
            max_height: 0,
            crf: 23,
            replay_seconds: 3,
            audio: true,
            longplay_path: None,
        };
        let mut session = Session::start_inner(
            Input::Local(Arc::new(Mutex::new(Box::new(backend)))),
            options,
            first,
            None,
        )
        .unwrap();
        let start = lock(&session.shared.start_ms).unwrap();
        // Push 10 ms packets like WASAPI with a half-sample phase offset and +/-0.25 ms jitter.
        let t0 = start - 50.5 / 48.0;
        let mut seed = 0x9e37_79b9_7f4a_7c15_u64;
        for packet in 0..450 {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
            let jitter_ms = (((seed >> 33) as f64 / (1u64 << 31) as f64) * 2.0 - 1.0) * 0.25;
            let idx0 = packet * 480;
            let chunk: Vec<f32> = (idx0..idx0 + 480)
                .map(|i| (0.5 * (std::f64::consts::TAU * 440.0 * i as f64 / 48_000.0).sin()) as f32)
                .collect();
            let wall = t0 + idx0 as f64 / 48.0 + jitter_ms;
            lock(&session.shared.audio).push(wall, 48_000, &chunk);
        }
        thread::sleep(Duration::from_millis(2400));
        let mut job = session
            .prepare_save(&dir.path().join("smooth.mp4"), Some(2.0))
            .unwrap();
        assert!(job.encoded_audio.is_some());
        // Silence the fallback so only the live AAC PacketCache can supply the tone.
        job.audio = ReplayAudio::silence(48_000, job.start_ms, job.end_ms);
        let saved = job.finish(&AtomicBool::new(false)).unwrap();
        let decoded = hidden_command(&ffmpeg)
            .args(["-v", "error", "-i"])
            .arg(&saved.path)
            .args(["-map", "0:a:0", "-ac", "1", "-f", "f32le", "-"])
            .output()
            .unwrap();
        assert!(decoded.status.success());
        let samples: Vec<f32> = decoded
            .stdout
            .as_chunks::<4>()
            .0
            .iter()
            .copied()
            .map(f32::from_le_bytes)
            .collect();
        // Skip first/last 200 samples of codec edge transient; check the full middle for pops.
        let inner = &samples[200..samples.len() - 200];
        let max_imp = inner
            .windows(3)
            .map(|w| (w[1] - 0.5 * (w[0] + w[2])).abs())
            .fold(0.0_f32, f32::max);
        assert!(
            max_imp < 0.01,
            "Decoded live-cached AAC replay contained a pop (max impulse={max_imp})"
        );
    }

    #[test]
    #[ignore = "requires GSM_CAPTURE_TEST_FFMPEG; records synthetic frames only"]
    fn minimized_window_keeps_replay_time_and_exports_until_and_after_restore() {
        let ffmpeg = PathBuf::from(std::env::var_os("GSM_CAPTURE_TEST_FFMPEG").unwrap());
        let dir = tempfile::tempdir().unwrap();
        let fixture = Synthetic::default();
        let hidden = fixture.hidden.clone();
        let options = SessionOptions {
            presentation: None,
            presentation_canvas: None,
            source_id: "windows:window:abcd:42".into(),
            crop: None,
            ffmpeg: ffmpeg.clone(),
            directory: dir.path().into(),
            fps: 10,
            max_height: 0,
            crf: 23,
            replay_seconds: 15,
            audio: false,
            longplay_path: Some(dir.path().join("longplay.mp4")),
        };
        let mut session = Session::start(Arc::new(Mutex::new(Box::new(fixture))), options).unwrap();
        let decode = |path: &Path, playback: bool| {
            // Sample playback at capture FPS, or inspect the actual stored pictures.
            let mut command = hidden_command(&ffmpeg);
            if path.extension().is_some_and(|ext| ext == "ts") {
                command.args(["-f", "mpegts"]);
            }
            let output = command
                .args(["-v", "error", "-i"])
                .arg(path)
                .args([
                    "-an",
                    "-vf",
                    if playback {
                        "fps=10,scale=1:1"
                    } else {
                        "scale=1:1"
                    },
                    "-fps_mode",
                    "passthrough",
                    "-pix_fmt",
                    "gray",
                    "-f",
                    "rawvideo",
                    "-",
                ])
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            output.stdout
        };
        thread::sleep(Duration::from_millis(450));
        hidden.store(true, Ordering::SeqCst);
        let tone = (0..48_000 * 7)
            .map(|i| (i as f32 * std::f32::consts::TAU * 440.0 / 48_000.).sin() * 0.25)
            .collect::<Vec<_>>();
        {
            let mut ring = lock(&session.shared.audio);
            ring.set_seconds(15.0);
            ring.push(now_ms(), 48_000, &tone);
        }
        thread::sleep(Duration::from_secs(6));
        let status = session.status();
        assert!(
            status.running && status.duration_seconds >= 6.0,
            "{status:?}"
        );
        let idle = session
            .save(&dir.path().join("idle.mp4"), Some(0.5))
            .unwrap();
        assert_eq!(
            decode(&idle.path, true),
            vec![0; 5],
            "Trim inside a held black frame"
        );
        let audio = hidden_command(&ffmpeg)
            .args(["-v", "error", "-i"])
            .arg(&idle.path)
            .args(["-vn", "-f", "s16le", "-"])
            .output()
            .unwrap();
        assert!(
            audio.status.success()
                && audio
                    .stdout
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .any(|&v| i16::from_le_bytes(v) > 4000),
            "Game audio continues during black video"
        );
        assert_eq!(
            session.video_ring.gop_frame_counts().get(1).copied(),
            Some(2),
            "Only two pictures for two seconds of idle video"
        );

        hidden.store(false, Ordering::SeqCst);
        thread::sleep(Duration::from_secs(1));
        let resumed = session.save(&dir.path().join("resumed.mp4"), None).unwrap();
        let frames = decode(&resumed.path, true);
        assert!(
            decode(&resumed.path, false).len() + 25 < frames.len(),
            "Saving should preserve sparse video across full minimized segments"
        );
        assert!(frames[0] > 20 && *frames.last().unwrap() > 20);
        assert!(frames[15..60].iter().all(|p| *p == 0));
        assert_eq!(
            frames.len(),
            (resumed.duration_seconds * 10.).round() as usize
        );
        assert_eq!(status.started_at_ms, session.status().started_at_ms);

        hidden.store(true, Ordering::SeqCst);
        thread::sleep(Duration::from_millis(650));
        session.stop();
        let stopped = session.status();
        let archive = stopped.longplay.unwrap();
        assert!(archive.ready && (archive.video_seconds - stopped.duration_seconds).abs() < 0.001);
        let saved =
            crate::longplay::finish(&archive.directory, &ffmpeg, &AtomicBool::new(false)).unwrap();
        assert_eq!(decode(&saved.path, false).last(), Some(&0));
    }

    #[test]
    #[ignore = "requires GSM_CAPTURE_TEST_FFMPEG; records synthetic frames only"]
    fn real_encoder_saves_while_recording_and_handles_resize_and_stop() {
        let ffmpeg = PathBuf::from(
            std::env::var_os("GSM_CAPTURE_TEST_FFMPEG").expect("absolute FFmpeg path"),
        );
        let dir = tempfile::tempdir().unwrap();
        let backend: Backend = Arc::new(Mutex::new(Box::new(Synthetic::default())));
        let options = SessionOptions {
            presentation: None,
            presentation_canvas: None,
            source_id: "windows:window:abcd:42".into(),
            crop: Some(Crop {
                x: 40,
                y: 0,
                width: 80,
                height: 90,
                reference_width: 160,
                reference_height: 90,
            }),
            ffmpeg: ffmpeg.clone(),
            directory: dir.path().into(),
            fps: 10,
            max_height: 72,
            crf: 28,
            replay_seconds: 3,
            audio: false,
            longplay_path: Some(dir.path().join("longplay.mp4")),
        };
        let mut session = Session::start(backend, options).unwrap();
        let audio_start = lock(&session.shared.start_ms).expect("Capture clock started");
        let tone = (0..48_000 * 12)
            .map(|i| (i as f32 * std::f32::consts::TAU * 440.0 / 48_000.0).sin() * 0.25)
            .collect::<Vec<_>>();
        {
            let mut ring = lock(&session.shared.audio);
            ring.set_seconds(15.0);
            ring.push(audio_start, 48_000, &tone);
        }
        thread::sleep(Duration::from_millis(3300));
        let count = session
            .video_ring
            .gop_frame_counts()
            .first()
            .copied()
            .unwrap_or(0);
        assert!(
            (2..=3).contains(&count),
            "Expected segment bookends and at most one resize, got {count} pictures"
        );
        assert!(
            !session.video_ring.has_spilled(),
            "Normal replay buffers stay completely in RAM without disk spooling"
        );
        let first = session
            .save(&dir.path().join("first.mp4"), Some(2.0))
            .unwrap();
        assert!((first.duration_seconds - 2.0).abs() < 0.001);
        assert!((first.end_ms - first.start_ms - 2000.0).abs() < 0.1);
        let mtime = fs::metadata(&first.path)
            .unwrap()
            .modified()
            .unwrap()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs_f64()
            * 1000.;
        assert!(
            (mtime - first.end_ms).abs() < 1.,
            "Mining uses the original capture time"
        );
        assert!(session.status().running);
        assert_eq!(
            session.frame().unwrap().info.crop_pixels,
            [50, 0, 100, 90],
            "Scale the crop on resize"
        );
        assert_eq!(
            session.output_frame().unwrap().info.width,
            64,
            "Keep the encoder canvas fixed"
        );
        let decoded = hidden_command(&ffmpeg)
            .args(["-v", "error", "-i"])
            .arg(&first.path)
            .args(["-f", "null", "-"])
            .output()
            .unwrap();
        assert!(
            decoded.status.success(),
            "{}",
            String::from_utf8_lossy(&decoded.stderr)
        );
        let assert_playback_audio = |path: &Path| {
            let decoded_path = dir.path().join("playback-check.wav");
            let decoded = hidden_command(&ffmpeg)
                .args(["-v", "error", "-y", "-i"])
                .arg(path)
                .args(["-vn", "-c:a", "pcm_f32le", "-f", "wav"])
                .arg(&decoded_path)
                .output()
                .unwrap();
            assert!(decoded.status.success());
            let mut reader = hound::WavReader::open(decoded_path).unwrap();
            assert_eq!(
                reader.spec().channels,
                2,
                "Keep the legacy stereo input contract for Anki loudness filters"
            );
            let samples = reader
                .samples::<f32>()
                .map(|sample| sample.unwrap())
                .collect::<Vec<_>>();
            let rms = (samples.iter().map(|sample| sample * sample).sum::<f32>()
                / samples.len() as f32)
                .sqrt();
            assert!(
                (rms - 0.25 / 2.0_f32.sqrt()).abs() < 0.02,
                "Playback gain changed: {rms}"
            );
        };
        assert_playback_audio(&first.path);
        let assert_cropped_video = |path: &Path| {
            let decoded = hidden_command(&ffmpeg)
                .args(["-v", "error", "-i"])
                .arg(path)
                .args(["-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"])
                .output()
                .unwrap();
            assert!(decoded.status.success());
            assert_eq!(decoded.stdout.len(), 64 * 72 * 3);
            assert!(
                decoded
                    .stdout
                    .as_chunks::<3>()
                    .0
                    .iter()
                    .all(|rgb| rgb[0] < 32),
                "Side controls entered the video"
            );
            assert!(
                decoded
                    .stdout
                    .as_chunks::<3>()
                    .0
                    .iter()
                    .any(|rgb| rgb[2] > 100),
                "Missing game image"
            );
        };
        assert_cropped_video(&first.path);
        session.stop();
        assert!(!session.status().running);
        let archive = session.status().longplay.expect("Full session archive");
        assert!(archive.ready);
        let recovery_dir = dir.path().join(".gsm-longplay-recovery-test");
        fs::create_dir(&recovery_dir).unwrap();
        for entry in fs::read_dir(&archive.directory).unwrap() {
            let entry = entry.unwrap();
            fs::copy(entry.path(), recovery_dir.join(entry.file_name())).unwrap();
        }
        let mut interrupted = archive.clone();
        interrupted.directory = recovery_dir.clone();
        interrupted.output_path = dir.path().join("recovered.mp4");
        interrupted.ready = false;
        interrupted.video_seconds = 2.0;
        fs::write(
            recovery_dir.join("manifest.json"),
            serde_json::to_vec(&interrupted).unwrap(),
        )
        .unwrap();
        assert!(crate::longplay::finish(&recovery_dir, &ffmpeg, &AtomicBool::new(false)).is_err());
        let recovered =
            crate::longplay::finish_archive(&recovery_dir, &ffmpeg, &AtomicBool::new(false), true)
                .unwrap();
        assert_eq!(recovered.duration_seconds, 2.0);
        assert!(recovered.path.is_file());
        assert!(!recovery_dir.exists());
        let longplay =
            crate::longplay::finish(&archive.directory, &ffmpeg, &AtomicBool::new(false)).unwrap();
        assert!(longplay.path.is_file());
        assert!(longplay.duration_seconds > 3.0);
        assert_playback_audio(&longplay.path);
        assert_cropped_video(&longplay.path);
        assert!(
            !archive.directory.exists(),
            "Published archives release their spool"
        );
        let stopped = session
            .save(&dir.path().join("stopped.mp4"), Some(1.0))
            .unwrap();
        assert_eq!(stopped.duration_seconds, 1.0);
        assert!(
            session.save(&first.path, Some(1.0)).is_err(),
            "Exports cannot overwrite an existing replay"
        );
        assert!(
            !session.video_ring.has_spilled(),
            "No disk spill directory should exist for small buffers"
        );
        drop(session);
    }
}
