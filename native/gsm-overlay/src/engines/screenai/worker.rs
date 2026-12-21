//! One isolated worker for the overlay, preview and capture passes. The I/O
//! thread owns both pipes so the deadline also covers a blocked frame write.
use super::{Pixels, Recognition, Result, WORKER_DIRECTORY, parse_annotation};
use crate::engines::telemetry::ModelRegistration;
use crate::scheduling::{ThreadPolicy, ThreadPriority};
use anyhow::{Context, ensure};
use std::{
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        Mutex,
        atomic::{AtomicU32, Ordering},
        mpsc,
    },
    time::{Duration, Instant},
};

const DEADLINE: Duration = Duration::from_secs(30);
const MAX_REPLY: usize = 16 * 1024 * 1024;

fn executable(dir: &Path) -> PathBuf {
    // In a signed .app the executable is a Tauri sidecar in Contents/MacOS.
    // Only the model descriptions and notices live in Resources.
    #[cfg(target_os = "macos")]
    if dir.ends_with("Contents/Resources/app/native/screenai")
        && let Some(contents) = dir.ancestors().nth(4)
    {
        return contents.join("MacOS/gsm-screenai");
    }
    dir.join(format!("gsm-screenai{}", std::env::consts::EXE_SUFFIX))
}

#[derive(Default)]
struct State {
    worker: Option<Worker>,
    failed: Option<Instant>,
    threads: Option<usize>,
    priority: Option<ThreadPriority>,
}

static STATE: Mutex<State> = Mutex::new(State {
    worker: None,
    failed: None,
    threads: None,
    priority: None,
});

static WORKER_PID: AtomicU32 = AtomicU32::new(0);

pub(super) fn worker_pid() -> Option<u32> {
    let pid = WORKER_PID.load(Ordering::Relaxed);
    (pid != 0).then_some(pid)
}

pub(super) fn release_idle(idle_for: Duration) -> bool {
    let Ok(mut state) = STATE.try_lock() else {
        return false;
    };
    if state
        .worker
        .as_ref()
        .is_some_and(|w| w.last_used.elapsed() >= idle_for)
    {
        state.worker = None;
        return true;
    }
    false
}

pub(super) fn recognize(
    image: Pixels<'_>,
    language: &str,
    policy: &ThreadPolicy,
) -> Option<Result<Recognition>> {
    let backend = std::env::var("GSM_SCREENAI_BACKEND").unwrap_or_default();
    if backend == "dll" {
        return None;
    }
    let required = backend == "worker";
    let Some(dir) = WORKER_DIRECTORY.get().filter(|p| executable(p).is_file()) else {
        return required.then(|| Err(anyhow::anyhow!("ScreenAI worker was not staged")));
    };
    let mut state = STATE.lock().unwrap_or_else(|p| p.into_inner());
    let desired_threads = policy.resolve_onnx_threads(4);
    let desired_priority = policy.priority;
    if state.worker.is_some()
        && (state.threads != Some(desired_threads) || state.priority != Some(desired_priority))
    {
        state.worker = None;
    }
    if !required
        && state
            .failed
            .is_some_and(|t| t.elapsed() < Duration::from_secs(60))
    {
        return None;
    }
    let result = state.read(dir, image, language, desired_threads, desired_priority);
    if let Err(error) = &result {
        state.worker = None;
        state.failed = Some(Instant::now());
        if !required {
            eprintln!("ScreenAI worker unavailable, using PerformOCR: {error:#}");
            return None;
        }
    }
    Some(result)
}

impl State {
    fn read(
        &mut self,
        dir: &Path,
        image: Pixels<'_>,
        language: &str,
        threads: usize,
        priority: ThreadPriority,
    ) -> Result<Recognition> {
        let request = frame(image, language)?;
        if self.worker.is_none() {
            self.worker = Some(Worker::start(dir, threads, priority)?);
            self.threads = Some(threads);
            self.priority = Some(priority);
            self.failed = None;
        }
        let worker = self.worker.as_mut().unwrap();
        worker
            .requests
            .send(request)
            .map_err(|_| anyhow::anyhow!("ScreenAI worker stopped"))?;
        let result = worker
            .responses
            .recv_timeout(DEADLINE)
            .context("ScreenAI worker reply")??;
        worker.last_used = Instant::now();
        #[cfg(windows)]
        worker.registration.touch_child(&worker.child);
        #[cfg(not(windows))]
        worker.registration.touch();
        parse_annotation(&result)
    }
}

fn frame(image: Pixels<'_>, language: &str) -> Result<Vec<u8>> {
    let (w, h) = image.dimensions();
    ensure!(
        (1..32768).contains(&w)
            && (1..32768).contains(&h)
            && w * h <= 64 * 1024 * 1024
            && language.len() <= 128,
        "Invalid ScreenAI input"
    );
    let mut packet = Vec::with_capacity(12 + language.len() + (w * h) as usize);
    for field in [w, h, language.len() as u32] {
        packet.extend(field.to_le_bytes());
    }
    packet.extend_from_slice(language.as_bytes());
    match image {
        Pixels::Gray(gray) => packet.extend_from_slice(gray.as_raw()),
        Pixels::Rgba(rgba) => {
            let offset = packet.len();
            packet.resize(offset + (w * h) as usize, 0);
            gsm_ocr_frame::GrayMode::Bt601.write(&mut packet[offset..], rgba.as_raw());
        }
    }
    Ok(packet)
}

fn read_reply(reader: &mut impl Read) -> Result<Vec<u8>> {
    let mut len = [0; 4];
    reader.read_exact(&mut len)?;
    let len = u32::from_le_bytes(len) as usize;
    ensure!(len <= MAX_REPLY, "Oversized ScreenAI worker reply");
    let mut bytes = vec![0; len];
    reader.read_exact(&mut bytes)?;
    Ok(bytes)
}

struct Worker {
    child: Child,
    requests: mpsc::Sender<Vec<u8>>,
    responses: mpsc::Receiver<Result<Vec<u8>>>,
    last_used: Instant,
    registration: ModelRegistration,
}

impl Worker {
    fn start(dir: &Path, threads: usize, priority: ThreadPriority) -> Result<Self> {
        let library = crate::models::ensure_screenai_library()?;
        let models = library
            .parent()
            .context("Missing ScreenAI resource directory")?;
        // The output indices, scales and language-weight offsets belong to
        // these exact graphs. Other component versions can still use PerformOCR.
        let mut file_bytes = library.metadata()?.len();
        for entry in include_str!("../../../../gsm-screenai/metadata/sha256.txt").lines() {
            let (digest, name) = entry.split_once("  ").context("Invalid model manifest")?;
            let file = models.join(name);
            crate::models::verify_sha256(&file, digest)?;
            file_bytes += file.metadata()?.len();
        }

        let (mut child, registration) = ModelRegistration::measure_load(
            "screenai_worker",
            "ScreenAI",
            Some("Rust · TFLite worker".into()),
            file_bytes,
            true,
            || {
                let mut cmd = Command::new(executable(dir));
                #[cfg(windows)]
                {
                    use std::os::windows::process::CommandExt;
                    let priority_flag = match priority {
                        ThreadPriority::Low => 0x0000_0040,         // IDLE_PRIORITY_CLASS
                        ThreadPriority::BelowNormal => 0x0000_4000, // BELOW_NORMAL_PRIORITY_CLASS
                        ThreadPriority::Normal => 0x0000_0020,      // NORMAL_PRIORITY_CLASS
                        ThreadPriority::AboveNormal => 0x0000_8000, // ABOVE_NORMAL_PRIORITY_CLASS
                        ThreadPriority::High => 0x0000_0080,        // HIGH_PRIORITY_CLASS
                    };
                    cmd.env("PATH", models)
                        .creation_flags(0x0800_0000 | priority_flag); // CREATE_NO_WINDOW
                }
                #[cfg(not(windows))]
                let _ = priority;
                cmd.env("GSM_SCREENAI_THREADS", threads.to_string())
                    .args([models, &dir.join("metadata")])
                    .current_dir(dir)
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .spawn()
                    .context("Start ScreenAI worker")
            },
        )?;
        let mut input = child.stdin.take().unwrap();
        let mut output = child.stdout.take().unwrap();
        let (requests, rx) = mpsc::channel::<Vec<u8>>();
        let (tx, responses) = mpsc::channel();
        WORKER_PID.store(child.id(), Ordering::Relaxed);
        let worker = Self {
            child,
            requests,
            responses,
            last_used: Instant::now(),
            registration,
        };
        std::thread::Builder::new()
            .name("screenai-pipe".into())
            .spawn(move || {
                let pump = || -> Result<()> {
                    let mut ready = [0; 4];
                    output.read_exact(&mut ready)?;
                    ensure!(&ready == b"GSA1", "Incompatible ScreenAI worker");
                    for frame in rx {
                        input.write_all(&frame)?;
                        let reply = read_reply(&mut output)?;
                        if tx.send(Ok(reply)).is_err() {
                            break;
                        }
                    }
                    Ok(())
                };
                if let Err(error) = pump() {
                    let _ = tx.send(Err(error));
                }
            })?;
        Ok(worker)
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        let _ = WORKER_PID.compare_exchange(
            self.child.id(),
            0,
            Ordering::Relaxed,
            Ordering::Relaxed,
        );
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::RgbaImage;

    #[test]
    fn request_uses_bt601_grayscale_and_an_explicit_language() {
        let image =
            RgbaImage::from_raw(3, 1, vec![255, 0, 0, 0, 0, 255, 0, 255, 0, 0, 255, 1]).unwrap();
        assert_eq!(
            frame(Pixels::Rgba(&image), "ja").unwrap(),
            [3, 0, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0, b'j', b'a', 77, 149, 29]
        );
        assert!(frame(Pixels::Rgba(&image), &"e".repeat(129)).is_err());
        let gray = image::GrayImage::from_raw(3, 1, vec![77, 149, 29]).unwrap();
        assert_eq!(
            frame(Pixels::Gray(&gray), "ja").unwrap(),
            frame(Pixels::Rgba(&image), "ja").unwrap()
        );
    }

    #[test]
    fn an_empty_reply_is_valid_but_a_broken_pipe_is_not() {
        assert!(read_reply(&mut &[0, 0, 0, 0][..]).unwrap().is_empty());
        assert!(read_reply(&mut &[2, 0, 0, 0, 1][..]).is_err());
        assert!(read_reply(&mut &[255, 255, 255, 255][..]).is_err());
    }

    #[test]
    #[ignore = "Requires a built worker and installed Chrome ScreenAI models"]
    fn real_worker_reads_symbols_reuses_the_child_and_releases_on_idle() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"));
        let dir = std::env::var_os("GSM_SCREENAI_TEST_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| root.join("../screenai"));
        let image = image::open(root.join("tests/fixtures/dialogue.png"))
            .unwrap()
            .to_rgba8();
        super::super::set_worker_directory(dir);
        let read = |language| {
            recognize(Pixels::Rgba(&image), language, &ThreadPolicy::default())
                .expect("worker fallback")
                .unwrap()
        };
        let first = read("ja");
        let model = || {
            crate::engines::loaded_models_snapshot()
                .into_iter()
                .find(|entry| entry.id == "screenai_worker")
        };
        assert!(model().is_some());
        #[cfg(windows)]
        assert!(model().unwrap().estimated_ram_bytes.unwrap_or(0) > 0);
        let japanese = first
            .lines
            .iter()
            .find(|line| line.text.contains("日本語"))
            .unwrap();
        assert!(japanese.words.len() >= 10);
        assert_eq!(japanese.words[0].text, "日");
        assert!(japanese.words.iter().all(|w| {
            let [x, y, r, b] = w.bounds;
            x >= 0.
                && y >= 0.
                && r > x
                && b > y
                && r <= f64::from(image.width())
                && b <= f64::from(image.height())
        }));
        let pid = || STATE.lock().unwrap().worker.as_ref().unwrap().child.id();
        let original = pid();
        let mut engines = crate::engines::Engines::new(root);
        for enabled in [true, false] {
            let result = engines
                .recognize_configured(&image, "screenai", "ja", enabled)
                .unwrap();
            assert_eq!(result.text, first.text);
            assert_eq!(
                serde_json::to_value(&result.lines).unwrap(),
                serde_json::to_value(&first.lines).unwrap()
            );
        }
        let english = read("en");
        assert!(
            english
                .lines
                .iter()
                .any(|l| l.words.iter().any(|w| w.text == "Sentence"))
        );
        assert_eq!(pid(), original);
        assert!(!release_idle(Duration::from_secs(60)));
        assert!(release_idle(Duration::ZERO));
        assert!(model().is_none());
        assert_eq!(read("ja").text, first.text);
        assert!(release_idle(Duration::ZERO));
    }
}
