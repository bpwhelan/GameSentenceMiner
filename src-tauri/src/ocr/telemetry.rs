//! Live OCR scan timing telemetry and non-blocking CPU/RAM resource sampling.
use gsm_overlay::engines::ModelUsageSnapshot;
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    sync::Mutex,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const DUTY_WINDOW: Duration = Duration::from_secs(10);
const MAX_WORK_SLICES: usize = 256;
const MAX_INFERENCE_SAMPLES: usize = 20;
const MIN_CPU_SAMPLE_INTERVAL: Duration = Duration::from_millis(200);
const MAX_CPU_SAMPLE_AGE: Duration = Duration::from_secs(15);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ScanOutcome {
    Delivered,
    Stabilizing,
    Settled,
    NoText,
    Unchanged,
    Duplicate,
    BlackHole,
    NoArea,
    Error,
    Cancelled,
}

#[derive(Clone, Debug)]
pub(crate) struct ScanRecord {
    pub started: Instant,
    pub finished: Instant,
    pub outcome: ScanOutcome,
    pub capture_ms: f64,
    pub first_pass_ms: Option<f64>,
    pub second_pass_ms: Option<f64>,
    pub ocr_ms: Option<f64>,
    pub total_ms: f64,
    pub first_engine: Option<String>,
    pub second_engine: Option<String>,
    pub frame_size: Option<[u32; 2]>,
    pub crop_size: Option<[u32; 2]>,
    pub ran_inference: bool,
    pub inference_passes: u64,
}

#[derive(Clone, Copy, Debug)]
struct WorkSlice {
    started: Instant,
    finished: Instant,
    ran_inference: bool,
}

#[derive(Clone, Copy, Debug)]
struct InferenceSample {
    total_ms: f64,
    capture_ms: f64,
    first_pass_ms: f64,
    second_pass_ms: Option<f64>,
    ocr_ms: f64,
}

#[derive(Default)]
pub(crate) struct TelemetryTracker {
    session_started: Option<Instant>,
    work_slices: VecDeque<WorkSlice>,
    inference_samples: VecDeque<InferenceSample>,
    pub captured_frames: u64,
    pub inference_calls: u64,
    pub unchanged_frames: u64,
    pub delivered_results: u64,
    pub skipped_duplicates: u64,
    pub skipped_black_hole: u64,
    last_outcome: Option<ScanOutcome>,
    last_engine: Option<String>,
    first_engine: Option<String>,
    second_engine: Option<String>,
    last_frame_size: Option<[u32; 2]>,
    last_crop_size: Option<[u32; 2]>,
    last_total_ms: Option<f64>,
    last_capture_ms: Option<f64>,
    last_first_pass_ms: Option<f64>,
    last_second_pass_ms: Option<f64>,
    last_ocr_ms: Option<f64>,
    last_scan_at_ms: Option<u128>,
}

impl TelemetryTracker {
    pub(crate) fn reset_session(&mut self) {
        *self = Self {
            session_started: Some(Instant::now()),
            ..Self::default()
        };
    }

    pub(crate) fn record_scan(&mut self, record: ScanRecord) {
        if self.session_started.is_none() {
            self.session_started = Some(record.started);
        }
        if record.frame_size.is_some() {
            self.captured_frames = self.captured_frames.saturating_add(1);
            self.last_frame_size = record.frame_size;
        }
        if record.crop_size.is_some() {
            self.last_crop_size = record.crop_size;
        }
        self.inference_calls = self.inference_calls.saturating_add(record.inference_passes);
        match record.outcome {
            ScanOutcome::Unchanged if !record.ran_inference => {
                self.unchanged_frames = self.unchanged_frames.saturating_add(1);
            }
            ScanOutcome::Delivered => {
                self.delivered_results = self.delivered_results.saturating_add(1);
            }
            ScanOutcome::Duplicate => {
                self.skipped_duplicates = self.skipped_duplicates.saturating_add(1);
            }
            ScanOutcome::BlackHole => {
                self.skipped_black_hole = self.skipped_black_hole.saturating_add(1);
            }
            _ => {}
        }
        self.last_outcome = Some(record.outcome);
        self.last_capture_ms = Some(record.capture_ms);
        self.last_scan_at_ms = Some(now_ms());
        if let Some(first) = record.first_engine {
            self.first_engine = Some(first.clone());
            if record.second_engine.is_none() {
                self.last_engine = Some(first);
            }
        }
        if let Some(second) = record.second_engine {
            self.second_engine = Some(second.clone());
            self.last_engine = Some(second);
        }

        if record.ran_inference {
            let first_ms = record.first_pass_ms.unwrap_or(0.0);
            let ocr_ms = record.ocr_ms.unwrap_or(first_ms);
            self.last_total_ms = Some(record.total_ms);
            self.last_first_pass_ms = Some(first_ms);
            self.last_second_pass_ms = record.second_pass_ms;
            self.last_ocr_ms = Some(ocr_ms);
            if self.inference_samples.len() >= MAX_INFERENCE_SAMPLES {
                self.inference_samples.pop_front();
            }
            self.inference_samples.push_back(InferenceSample {
                total_ms: record.total_ms,
                capture_ms: record.capture_ms,
                first_pass_ms: first_ms,
                second_pass_ms: record.second_pass_ms,
                ocr_ms,
            });
        }

        self.prune_work_slices(record.finished);
        if self.work_slices.len() >= MAX_WORK_SLICES {
            self.work_slices.pop_front();
        }
        self.work_slices.push_back(WorkSlice {
            started: record.started,
            finished: record.finished.max(record.started),
            ran_inference: record.ran_inference,
        });
    }

    fn prune_work_slices(&mut self, now: Instant) {
        let cutoff = now.checked_sub(DUTY_WINDOW);
        if let Some(cutoff) = cutoff {
            while self
                .work_slices
                .front()
                .is_some_and(|slice| slice.finished < cutoff)
            {
                self.work_slices.pop_front();
            }
        }
    }

    pub(crate) fn snapshot(
        &self,
        now: Instant,
        running: bool,
        paused: bool,
        mode: &str,
        interval_ms: f64,
        configured_first: &str,
        configured_second: &str,
        two_pass: bool,
        auto_activity: Value,
        resources: Value,
    ) -> Value {
        let (active_duty_percent, scans_per_sec, inferences_per_sec) =
            if running && !paused && !self.work_slices.is_empty() {
                let session_elapsed = self
                    .session_started
                    .map(|started| now.saturating_duration_since(started))
                    .unwrap_or(DUTY_WINDOW);
                let window = session_elapsed.min(DUTY_WINDOW).max(Duration::from_millis(500));
                let window_start = now.checked_sub(window).unwrap_or(now);
                let mut busy_secs = 0.0;
                let mut scan_count = 0u64;
                let mut inference_count = 0u64;
                for slice in &self.work_slices {
                    if slice.finished <= window_start {
                        continue;
                    }
                    let clamped_start = slice.started.max(window_start);
                    let clamped_end = slice.finished.min(now);
                    if clamped_end > clamped_start {
                        busy_secs += clamped_end.duration_since(clamped_start).as_secs_f64();
                    }
                    scan_count += 1;
                    if slice.ran_inference {
                        inference_count += 1;
                    }
                }
                let window_secs = window.as_secs_f64();
                (
                    (busy_secs / window_secs * 100.0).clamp(0.0, 100.0),
                    scan_count as f64 / window_secs,
                    inference_count as f64 / window_secs,
                )
            } else {
                (0.0, 0.0, 0.0)
            };

        let sample_count = self.inference_samples.len();
        let avg = |pick: fn(&InferenceSample) -> f64| -> Option<f64> {
            (sample_count > 0).then(|| {
                self.inference_samples.iter().map(pick).sum::<f64>() / sample_count as f64
            })
        };
        let avg_scan_ms = avg(|s| s.total_ms);
        let avg_capture_ms = avg(|s| s.capture_ms);
        let avg_first_pass_ms = avg(|s| s.first_pass_ms);
        let avg_ocr_ms = avg(|s| s.ocr_ms);
        let second_samples: Vec<f64> = self
            .inference_samples
            .iter()
            .filter_map(|s| s.second_pass_ms)
            .collect();
        let avg_second_pass_ms = (!second_samples.is_empty())
            .then(|| second_samples.iter().sum::<f64>() / second_samples.len() as f64);

        let unchanged_skip_percent = (self.captured_frames > 0)
            .then(|| self.unchanged_frames as f64 / self.captured_frames as f64 * 100.0);
        let over_budget = running
            && !paused
            && mode == "auto"
            && interval_ms > 0.0
            && avg_scan_ms.is_some_and(|avg_ms| avg_ms > interval_ms);

        json!({
            "running": running,
            "paused": paused,
            "mode": mode,
            "twoPass": two_pass,
            "autoActivity": auto_activity,
            "intervalMs": round1(interval_ms),
            "overBudget": over_budget,
            "firstEngine": self.first_engine.as_deref().unwrap_or(configured_first),
            "secondEngine": self.second_engine.as_deref().unwrap_or(configured_second),
            "lastEngine": self.last_engine,
            "lastOutcome": self.last_outcome,
            "lastFrameSize": self.last_frame_size,
            "lastCropSize": self.last_crop_size,
            "lastScanAtMs": self.last_scan_at_ms,
            "sampleCount": sample_count,
            "timings": {
                "lastScanMs": self.last_total_ms.map(round1),
                "avgScanMs": avg_scan_ms.map(round1),
                "lastCaptureMs": self.last_capture_ms.map(round1),
                "avgCaptureMs": avg_capture_ms.map(round1),
                "lastFirstPassMs": self.last_first_pass_ms.map(round1),
                "avgFirstPassMs": avg_first_pass_ms.map(round1),
                "lastSecondPassMs": self.last_second_pass_ms.map(round1),
                "avgSecondPassMs": avg_second_pass_ms.map(round1),
                "lastOcrMs": self.last_ocr_ms.map(round1),
                "avgOcrMs": avg_ocr_ms.map(round1),
            },
            "activity": {
                "activeDutyPercent": round1(active_duty_percent),
                "scansPerSec": round2(scans_per_sec),
                "inferencesPerSec": round2(inferences_per_sec),
                "capturedFrames": self.captured_frames,
                "unchangedFrames": self.unchanged_frames,
                "unchangedSkipPercent": unchanged_skip_percent.map(round1),
                "inferenceCalls": self.inference_calls,
                "deliveredResults": self.delivered_results,
                "skippedDuplicates": self.skipped_duplicates,
                "skippedBlackHole": self.skipped_black_hole,
            },
            "resources": resources,
        })
    }
}

fn round1(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

pub(crate) fn engine_display_label(engine: &str) -> &str {
    match engine.trim() {
        "oneocr" => "OneOCR",
        "screenai" => "ScreenAI OCR",
        "glens" | "lens" => "Google Lens",
        "bing" => "Bing",
        "meikiocr" => "Meiki OCR",
        "meiki_text_detector" => "Meiki Text Detector",
        "vitaocr" => "VOCR",
        "vocr_detector" => "VOCR Line Detector",
        "mida_detector" => "MIDA",
        "mida_vocr" => "MIDA + VOCR6-L",
        "gvision" => "Google Vision",
        "alivetext" => "Apple Live Text",
        other => other,
    }
}

pub(crate) fn preview_text(text: &str, max_chars: usize) -> String {
    let single_line = text
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let mut chars = single_line.chars();
    let preview: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{preview}…")
    } else {
        preview
    }
}

#[derive(Clone, Copy, Default)]
struct CpuSample {
    taken_at: Option<Instant>,
    host_ticks: Option<u64>,
    worker_ticks: Option<u64>,
    screenai: Option<(u32, u64)>,
}

#[derive(Clone, Copy, Default)]
struct ComputedCpu {
    total_cpu_percent: Option<f64>,
    ocr_worker_cpu_percent: Option<f64>,
    host_cpu_percent: Option<f64>,
    screenai_cpu_percent: Option<f64>,
}

#[cfg(windows)]
struct ThreadHandle(windows::Win32::Foundation::HANDLE);

#[cfg(windows)]
unsafe impl Send for ThreadHandle {}

#[cfg(windows)]
impl Drop for ThreadHandle {
    fn drop(&mut self) {
        unsafe {
            let _ = windows::Win32::Foundation::CloseHandle(self.0);
        }
    }
}

#[derive(Default)]
struct SamplerState {
    #[cfg(windows)]
    worker_thread: Option<ThreadHandle>,
    previous: CpuSample,
    last_computed: Option<(Instant, ComputedCpu)>,
}

/// Non-blocking delta sampler for GSM desktop + OCR worker CPU and memory.
#[derive(Default)]
pub(crate) struct ResourceSampler(Mutex<SamplerState>);

impl ResourceSampler {
    pub(crate) fn register_current_worker_thread(&self) {
        #[cfg(windows)]
        {
            use windows::Win32::{
                Foundation::{DuplicateHandle, DUPLICATE_HANDLE_OPTIONS, HANDLE},
                System::Threading::{
                    GetCurrentProcess, GetCurrentThread, THREAD_QUERY_LIMITED_INFORMATION,
                },
            };
            let mut duplicated = HANDLE::default();
            let ok = unsafe {
                let proc_handle = GetCurrentProcess();
                DuplicateHandle(
                    proc_handle,
                    GetCurrentThread(),
                    proc_handle,
                    &mut duplicated,
                    THREAD_QUERY_LIMITED_INFORMATION.0,
                    false,
                    DUPLICATE_HANDLE_OPTIONS(0),
                )
            };
            if ok.is_ok() && !duplicated.is_invalid() {
                if let Ok(mut state) = self.0.lock() {
                    state.worker_thread = Some(ThreadHandle(duplicated));
                }
            }
        }
    }

    pub(crate) fn sample(&self) -> Value {
        let models: Vec<ModelUsageSnapshot> = gsm_overlay::engines::loaded_models_snapshot()
            .into_iter()
            .filter(|model| model.category == "ocr")
            .collect();
        let ocr_models_file_bytes: u64 = models.iter().map(|m| m.file_bytes).sum();
        let mut ram_sum = 0u64;
        let mut has_model_ram = false;
        for model in &models {
            if let Some(bytes) = model.estimated_ram_bytes {
                ram_sum = ram_sum.saturating_add(bytes);
                has_model_ram = true;
            }
        }
        let ocr_models_ram_bytes = has_model_ram.then_some(ram_sum);

        let now = Instant::now();
        let mut state = self.0.lock().unwrap();
        let raw = sample_platform_raw(&state);

        let cached = state.last_computed.and_then(|(computed_at, cached)| {
            (now.saturating_duration_since(computed_at) < MIN_CPU_SAMPLE_INTERVAL).then_some(cached)
        });
        let computed = if let Some(cached) = cached {
            cached
        } else {
            let next_computed = match state.previous.taken_at {
                Some(prev_at)
                    if now.saturating_duration_since(prev_at) >= MIN_CPU_SAMPLE_INTERVAL
                        && now.saturating_duration_since(prev_at) <= MAX_CPU_SAMPLE_AGE =>
                {
                    let elapsed = now.saturating_duration_since(prev_at).as_secs_f64();
                    let scale = cpu_scale(elapsed, raw.logical_cores, raw.ticks_per_sec);
                    let host_cpu = state
                        .previous
                        .host_ticks
                        .zip(raw.host_ticks)
                        .map(|(b, a)| (a.saturating_sub(b) as f64 * scale).clamp(0.0, 100.0));
                    let worker_thread_cpu = state
                        .previous
                        .worker_ticks
                        .zip(raw.worker_ticks)
                        .map(|(b, a)| (a.saturating_sub(b) as f64 * scale).clamp(0.0, 100.0));
                    let screenai_cpu = match (state.previous.screenai, raw.screenai) {
                        (Some((prev_pid, prev_ticks)), Some((pid, ticks))) if prev_pid == pid => {
                            Some((ticks.saturating_sub(prev_ticks) as f64 * scale).clamp(0.0, 100.0))
                        }
                        _ => None,
                    };
                    let total_cpu = host_cpu
                        .map(|host| (host + screenai_cpu.unwrap_or(0.0)).clamp(0.0, 100.0))
                        .or(screenai_cpu);
                    let ocr_worker_cpu = match (worker_thread_cpu, screenai_cpu) {
                        (Some(t), Some(s)) => Some((t + s).clamp(0.0, 100.0)),
                        (Some(t), None) => Some(t),
                        (None, Some(s)) => Some(s),
                        (None, None) => None,
                    };
                    ComputedCpu {
                        total_cpu_percent: total_cpu,
                        ocr_worker_cpu_percent: ocr_worker_cpu,
                        host_cpu_percent: host_cpu,
                        screenai_cpu_percent: screenai_cpu,
                    }
                }
                _ => ComputedCpu::default(),
            };
            state.previous = CpuSample {
                taken_at: Some(now),
                host_ticks: raw.host_ticks,
                worker_ticks: raw.worker_ticks,
                screenai: raw.screenai,
            };
            state.last_computed = Some((now, next_computed));
            next_computed
        };

        let total_ram_bytes = match (raw.host_ram_bytes, raw.screenai_ram_bytes) {
            (Some(host), Some(screenai)) => Some(host.saturating_add(screenai)),
            (Some(host), None) => Some(host),
            (None, Some(screenai)) => Some(screenai),
            (None, None) => None,
        };

        json!({
            "cpuPercent": computed.total_cpu_percent.map(round1),
            "ocrWorkerCpuPercent": computed.ocr_worker_cpu_percent.map(round1),
            "hostCpuPercent": computed.host_cpu_percent.map(round1),
            "screenaiCpuPercent": computed.screenai_cpu_percent.map(round1),
            "hostRamBytes": raw.host_ram_bytes,
            "screenaiRamBytes": raw.screenai_ram_bytes,
            "totalRamBytes": total_ram_bytes,
            "ocrModelsRamBytes": ocr_models_ram_bytes,
            "ocrModelsFileBytes": ocr_models_file_bytes,
            "logicalCores": raw.logical_cores,
            "models": models,
        })
    }
}

fn cpu_scale(elapsed_secs: f64, logical_cores: u32, ticks_per_sec: f64) -> f64 {
    if elapsed_secs <= 0.0 || ticks_per_sec <= 0.0 {
        return 0.0;
    }
    100.0 / (ticks_per_sec * elapsed_secs * f64::from(logical_cores.max(1)))
}

struct PlatformRawSample {
    host_ticks: Option<u64>,
    worker_ticks: Option<u64>,
    screenai: Option<(u32, u64)>,
    host_ram_bytes: Option<u64>,
    screenai_ram_bytes: Option<u64>,
    logical_cores: u32,
    ticks_per_sec: f64,
}

#[cfg(windows)]
fn sample_platform_raw(state: &SamplerState) -> PlatformRawSample {
    use windows::core::Owned;
    use windows::Win32::{
        Foundation::{FILETIME, HANDLE},
        System::{
            ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS_EX2},
            Threading::{
                GetActiveProcessorCount, GetCurrentProcess, GetProcessTimes, GetThreadTimes,
                OpenProcess, ALL_PROCESSOR_GROUPS, PROCESS_QUERY_LIMITED_INFORMATION,
            },
        },
    };

    fn filetime_ticks(value: FILETIME) -> u64 {
        u64::from(value.dwHighDateTime) << 32 | u64::from(value.dwLowDateTime)
    }

    fn process_cpu_ticks(process: HANDLE) -> Option<u64> {
        let [mut created, mut exited, mut kernel, mut user] = [FILETIME::default(); 4];
        unsafe { GetProcessTimes(process, &mut created, &mut exited, &mut kernel, &mut user).ok()? };
        Some(filetime_ticks(kernel).saturating_add(filetime_ticks(user)))
    }

    fn thread_cpu_ticks(thread: HANDLE) -> Option<u64> {
        let [mut created, mut exited, mut kernel, mut user] = [FILETIME::default(); 4];
        unsafe { GetThreadTimes(thread, &mut created, &mut exited, &mut kernel, &mut user).ok()? };
        Some(filetime_ticks(kernel).saturating_add(filetime_ticks(user)))
    }

    fn process_private_working_set(process: HANDLE) -> Option<u64> {
        let mut counters = PROCESS_MEMORY_COUNTERS_EX2 {
            cb: std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX2>() as u32,
            ..Default::default()
        };
        unsafe {
            GetProcessMemoryInfo(
                process,
                (&mut counters as *mut PROCESS_MEMORY_COUNTERS_EX2).cast(),
                counters.cb,
            )
            .ok()?
        };
        Some(counters.PrivateWorkingSetSize as u64)
    }

    let current = unsafe { GetCurrentProcess() };
    let host_ticks = process_cpu_ticks(current);
    let host_ram_bytes = process_private_working_set(current);
    let worker_ticks = state
        .worker_thread
        .as_ref()
        .and_then(|handle| thread_cpu_ticks(handle.0));
    let mut screenai = None;
    let mut screenai_ram_bytes = None;
    if let Some(pid) = gsm_overlay::engines::screenai_worker_pid() {
        if let Ok(handle) = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) } {
            let owned = unsafe { Owned::new(handle) };
            if let Some(ticks) = process_cpu_ticks(*owned) {
                screenai = Some((pid, ticks));
            }
            screenai_ram_bytes = process_private_working_set(*owned);
        }
    }
    let logical_cores = unsafe { GetActiveProcessorCount(ALL_PROCESSOR_GROUPS) }.max(1);

    PlatformRawSample {
        host_ticks,
        worker_ticks,
        screenai,
        host_ram_bytes,
        screenai_ram_bytes,
        logical_cores,
        ticks_per_sec: 10_000_000.0,
    }
}

#[cfg(target_os = "macos")]
fn sample_platform_raw(_state: &SamplerState) -> PlatformRawSample {
    let mut usage: libc::rusage = unsafe { std::mem::zeroed() };
    let host_ticks = if unsafe { libc::getrusage(libc::RUSAGE_SELF, &mut usage) } == 0 {
        let user_us = (usage.ru_utime.tv_sec as u64)
            .saturating_mul(1_000_000)
            .saturating_add(usage.ru_utime.tv_usec as u64);
        let sys_us = (usage.ru_stime.tv_sec as u64)
            .saturating_mul(1_000_000)
            .saturating_add(usage.ru_stime.tv_usec as u64);
        Some(user_us.saturating_add(sys_us))
    } else {
        None
    };
    let logical_cores = std::thread::available_parallelism()
        .map(|n| n.get() as u32)
        .unwrap_or(1)
        .max(1);
    PlatformRawSample {
        host_ticks,
        worker_ticks: None,
        screenai: None,
        host_ram_bytes: None,
        screenai_ram_bytes: None,
        logical_cores,
        ticks_per_sec: 1_000_000.0,
    }
}

#[cfg(target_os = "linux")]
fn sample_platform_raw(_state: &SamplerState) -> PlatformRawSample {
    fn proc_cpu_jiffies(pid: Option<u32>) -> Option<u64> {
        let path = match pid {
            Some(pid) => format!("/proc/{pid}/stat"),
            None => "/proc/self/stat".to_owned(),
        };
        let stat = std::fs::read_to_string(path).ok()?;
        let after_comm = stat.rsplit_once(')')?.1;
        let fields: Vec<&str> = after_comm.split_whitespace().collect();
        let utime: u64 = fields.get(11)?.parse().ok()?;
        let stime: u64 = fields.get(12)?.parse().ok()?;
        Some(utime.saturating_add(stime))
    }

    fn proc_rss_bytes(pid: Option<u32>) -> Option<u64> {
        let path = match pid {
            Some(pid) => format!("/proc/{pid}/status"),
            None => "/proc/self/status".to_owned(),
        };
        let status = std::fs::read_to_string(path).ok()?;
        for line in status.lines() {
            if let Some(rest) = line.strip_prefix("VmRSS:") {
                let kb: u64 = rest.split_whitespace().next()?.parse().ok()?;
                return Some(kb.saturating_mul(1024));
            }
        }
        None
    }

    let host_ticks = proc_cpu_jiffies(None);
    let host_ram_bytes = proc_rss_bytes(None);
    let (screenai, screenai_ram_bytes) = match gsm_overlay::engines::screenai_worker_pid() {
        Some(pid) => (
            proc_cpu_jiffies(Some(pid)).map(|ticks| (pid, ticks)),
            proc_rss_bytes(Some(pid)),
        ),
        None => (None, None),
    };
    let logical_cores = std::thread::available_parallelism()
        .map(|n| n.get() as u32)
        .unwrap_or(1)
        .max(1);
    PlatformRawSample {
        host_ticks,
        worker_ticks: None,
        screenai,
        host_ram_bytes,
        screenai_ram_bytes,
        logical_cores,
        ticks_per_sec: 100.0,
    }
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
fn sample_platform_raw(_state: &SamplerState) -> PlatformRawSample {
    let logical_cores = std::thread::available_parallelism()
        .map(|n| n.get() as u32)
        .unwrap_or(1)
        .max(1);
    PlatformRawSample {
        host_ticks: None,
        worker_ticks: None,
        screenai: None,
        host_ram_bytes: None,
        screenai_ram_bytes: None,
        logical_cores,
        ticks_per_sec: 1.0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tracker_computes_rolling_averages_skip_rate_and_over_budget() {
        let base = Instant::now();
        let mut tracker = TelemetryTracker::default();
        tracker.reset_session();
        tracker.session_started = Some(base);

        tracker.record_scan(ScanRecord {
            started: base,
            finished: base + Duration::from_millis(60),
            outcome: ScanOutcome::Delivered,
            capture_ms: 4.0,
            first_pass_ms: 20.0.into(),
            second_pass_ms: 36.0.into(),
            ocr_ms: 56.0.into(),
            total_ms: 60.0,
            first_engine: Some("screenai".into()),
            second_engine: Some("glens".into()),
            frame_size: Some([1920, 1080]),
            crop_size: Some([1200, 220]),
            ran_inference: true,
            inference_passes: 2,
        });
        tracker.record_scan(ScanRecord {
            started: base + Duration::from_millis(500),
            finished: base + Duration::from_millis(503),
            outcome: ScanOutcome::Unchanged,
            capture_ms: 3.0,
            first_pass_ms: None,
            second_pass_ms: None,
            ocr_ms: None,
            total_ms: 3.0,
            first_engine: Some("screenai".into()),
            second_engine: None,
            frame_size: Some([1920, 1080]),
            crop_size: Some([1200, 220]),
            ran_inference: false,
            inference_passes: 0,
        });
        tracker.record_scan(ScanRecord {
            started: base + Duration::from_millis(1000),
            finished: base + Duration::from_millis(1040),
            outcome: ScanOutcome::NoText,
            capture_ms: 2.0,
            first_pass_ms: 38.0.into(),
            second_pass_ms: None,
            ocr_ms: 38.0.into(),
            total_ms: 40.0,
            first_engine: Some("screenai".into()),
            second_engine: None,
            frame_size: Some([1920, 1080]),
            crop_size: Some([1200, 220]),
            ran_inference: true,
            inference_passes: 1,
        });

        let snap = tracker.snapshot(
            base + Duration::from_millis(2000),
            true,
            false,
            "auto",
            500.0,
            "screenai",
            "glens",
            true,
            json!("watching"),
            json!({}),
        );
        assert_eq!(snap["timings"]["avgScanMs"], 50.0);
        assert_eq!(snap["timings"]["lastScanMs"], 40.0);
        assert_eq!(snap["timings"]["avgFirstPassMs"], 29.0);
        assert_eq!(snap["timings"]["avgSecondPassMs"], 36.0);
        assert_eq!(snap["activity"]["capturedFrames"], 3);
        assert_eq!(snap["activity"]["unchangedFrames"], 1);
        assert_eq!(snap["activity"]["inferenceCalls"], 3);
        assert_eq!(snap["activity"]["deliveredResults"], 1);
        assert_eq!(snap["overBudget"], false);
        assert!(snap["activity"]["activeDutyPercent"].as_f64().unwrap() > 4.0);

        let tight = tracker.snapshot(
            base + Duration::from_millis(2000),
            true,
            false,
            "auto",
            40.0,
            "screenai",
            "glens",
            true,
            json!("watching"),
            json!({}),
        );
        assert_eq!(tight["overBudget"], true);

        let paused = tracker.snapshot(
            base + Duration::from_millis(2000),
            true,
            true,
            "auto",
            500.0,
            "screenai",
            "glens",
            true,
            Value::Null,
            json!({}),
        );
        assert_eq!(paused["activity"]["activeDutyPercent"], 0.0);
        assert_eq!(paused["overBudget"], false);
    }

    #[test]
    fn preview_text_collapses_whitespace_and_truncates() {
        assert_eq!(preview_text("  こんにちは\n世界  ", 20), "こんにちは 世界");
        assert_eq!(preview_text("あいうえおかきくけこ", 5), "あいうえお…");
    }
}
