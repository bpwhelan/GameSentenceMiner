//! Completed segments are immutable. Exports pin their own copies before pruning.

use kimochi_capture::{CaptureError, Result};
use serde::Serialize;
use std::fs;
use std::path::Path;
use std::process::{Child, Command, ExitStatus};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Serialize)]
pub struct Segment {
    pub name: String,
    pub start: f64,
    pub end: f64,
}

pub fn error(code: &'static str, message: impl ToString) -> CaptureError {
    CaptureError::new(code, message)
}

/// Keep the user's capture rectangle authoritative when this file is mined later.
/// Skip `+faststart` for temporary local mining files to avoid rewriting the whole MP4 twice.
pub(crate) fn mp4_output(command: &mut Command, cropped: bool, faststart: bool) -> &mut Command {
    if cropped {
        // A standard MP4 tag survives FFmpeg's normal remux of a mining clip.
        command.args(["-metadata", "comment=GSM capture crop applied"]);
    }
    if faststart {
        command.args(["-movflags", "+faststart"]);
    }
    command.args(["-f", "mp4"])
}

pub fn parse_segments(csv: &str) -> Result<Vec<Segment>> {
    let mut segments = Vec::new();
    // The segment muxer can be in the middle of writing its final CSV row.
    for line in csv
        .split_inclusive('\n')
        .filter(|line| line.ends_with('\n'))
    {
        let parts: Vec<_> = line.trim().split(',').collect();
        if parts.len() != 3 {
            return Err(error("segment_index", "Invalid replay segment index"));
        }
        let name = parts[0].trim_matches('"');
        let digits = name.strip_prefix("segment-").and_then(|s| {
            s.strip_suffix(".ts")
                .or_else(|| s.strip_suffix(".ivf"))
                .or_else(|| s.strip_suffix(".mp4"))
        });
        if !digits.is_some_and(|s| !s.is_empty() && s.bytes().all(|c| c.is_ascii_digit())) {
            return Err(error("segment_index", "Unsafe replay segment filename"));
        }
        let start = parts[1]
            .parse::<f64>()
            .map_err(|e| error("segment_index", e))?;
        let end = parts[2]
            .parse::<f64>()
            .map_err(|e| error("segment_index", e))?;
        if !start.is_finite() || !end.is_finite() || start < 0.0 || end <= start {
            return Err(error("segment_index", "Invalid replay segment timestamps"));
        }
        segments.push(Segment {
            name: name.into(),
            start,
            end,
        });
    }
    Ok(segments)
}

pub fn read_segments(directory: &Path) -> Result<Vec<Segment>> {
    match fs::read_to_string(directory.join("segments.csv")) {
        Ok(csv) => parse_segments(&csv),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(error("segment_index", e)),
    }
}

#[derive(Debug)]
pub struct ExportPlan {
    pub start: f64,
    pub end: f64,
    pub segments: Vec<Segment>,
}

impl ExportPlan {
    pub fn new(segments: &[Segment], end: f64, seconds: f64) -> Result<Self> {
        if !end.is_finite() || !seconds.is_finite() || end <= 0.0 || seconds <= 0.0 {
            return Err(error("empty_buffer", "The replay buffer has no frames yet"));
        }
        let first = segments
            .first()
            .ok_or_else(|| error("empty_buffer", "Waiting for the first replay segment"))?;
        let last = segments.last().unwrap();
        if last.end + 0.0001 < end {
            return Err(error(
                "segment_pending",
                "Waiting for the current replay segment to finish",
            ));
        }
        let start = (end - seconds).max(first.start);
        let selected: Vec<_> = segments
            .iter()
            // The segment index has microsecond precision, while end comes from frame ticks.
            .filter(|s| s.end > start + 0.0000005 && s.start < end - 0.0000005)
            .cloned()
            .collect();
        if selected.is_empty() || start >= end {
            return Err(error(
                "empty_buffer",
                "Requested replay is no longer buffered",
            ));
        }
        for pair in selected.windows(2) {
            if (pair[0].end - pair[1].start).abs() > 0.001 {
                return Err(error("replay_gap", "The replay contains a missing segment"));
            }
        }
        Ok(Self {
            start,
            end,
            segments: selected,
        })
    }

    pub fn offset(&self) -> f64 {
        self.start - self.segments[0].start
    }
    pub fn duration(&self) -> f64 {
        self.end - self.start
    }

    pub fn pin(&self, source: &Path, destination: &Path) -> Result<()> {
        self.pin_closed(source, destination, None)
    }

    pub(crate) fn pin_closed(
        &self,
        source: &Path,
        destination: &Path,
        open: Option<&str>,
    ) -> Result<()> {
        for segment in &self.segments {
            if open == Some(&segment.name) {
                continue;
            }
            let from = source.join(&segment.name);
            let to = destination.join(&segment.name);
            pin_segment(&from, &to).map_err(|e| error("replay_copy", e))?;
        }
        Ok(())
    }
}

pub(crate) fn pin_segment(from: &Path, to: &Path) -> std::io::Result<()> {
    // A minimized window can produce just two tiny H.264 pictures. FFmpeg's
    // concat demuxer misidentifies such short TS inputs as MPEG program streams.
    // Standard TS null packets provide enough sync bytes to identify the format
    // without changing a single video packet or writing to the live capture file.
    if from.extension().is_some_and(|ext| ext == "ts") && fs::metadata(from)?.len() < 4096 {
        return write_padded_ts(to, &fs::read(from)?);
    }
    fs::hard_link(from, to).or_else(|_| fs::copy(from, to).map(|_| ()))
}

pub(crate) fn write_padded_ts(to: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut file = fs::File::create(to)?;
    file.write_all(bytes)?;
    let mut null_packet = [0xff; 188];
    null_packet[..4].copy_from_slice(&[0x47, 0x1f, 0xff, 0x10]);
    for _ in (bytes.len()..4096).step_by(188) {
        file.write_all(&null_packet)?;
    }
    Ok(())
}

/// Convert a capture frame tick to the 90 kHz timescale used by IVF and MPEG-TS.
pub(crate) fn tick_pts(tick: u64, fps: u32) -> u64 {
    (tick * 90_000 + u64::from(fps) / 2) / u64::from(fps)
}

/// The recorder disables B-frames, so picture order is also decode order.
/// TS has no per-picture duration. Hold each picture until the next timestamp
/// and the final picture until the end of the requested window.
pub(crate) fn video_packet_timing(duration: f64) -> String {
    let next = format!(r"if(gt(NEXT_PTS\,PTS)\,NEXT_PTS\,round({duration:.9}/TB))");
    // Keep decode-only packets negative. A held picture straddling the start
    // must become visible at zero, even when there is no tick at the cut.
    let start = format!(r"if(gt({next}\,0)\,max(PTS\,0)\,PTS)");
    format!("setts=ts={start}:duration={next}-{start}")
}

pub fn hidden_command(program: &Path) -> Command {
    #[allow(unused_mut)] // Linux attaches the encoder to its parent's lifetime.
    let mut command = gsm_process::media_command(program);
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::process::CommandExt;
        let parent = std::process::id() as libc::pid_t;
        unsafe {
            command.pre_exec(move || {
                if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM) != 0 {
                    return Err(std::io::Error::last_os_error());
                }
                if libc::getppid() != parent {
                    return Err(std::io::Error::other("Capture owner exited"));
                }
                Ok(())
            });
        }
    }
    command
}

/// Contain only this worker and its encoder children. The selected game is
/// never assigned to this job, even when capture and game share an ancestor.
pub fn prepare_media_processes() -> Result<()> {
    #[cfg(windows)]
    {
        use std::sync::OnceLock;
        use windows::Win32::Foundation::CloseHandle;
        use windows::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        use windows::Win32::System::Threading::GetCurrentProcess;
        // Keep the handle for the worker's entire life. OS teardown closes it
        // on crash/forced termination as well as normal shutdown.
        static JOB: OnceLock<std::result::Result<isize, String>> = OnceLock::new();
        let initialized = JOB.get_or_init(|| unsafe {
            let job = CreateJobObjectW(None, None).map_err(|e| e.to_string())?;
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let result = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const _,
                std::mem::size_of_val(&info) as u32,
            )
            .and_then(|_| AssignProcessToJobObject(job, GetCurrentProcess()));
            if let Err(e) = result {
                let _ = CloseHandle(job);
                return Err(e.to_string());
            }
            Ok(job.0 as isize)
        });
        if let Err(reason) = initialized {
            return Err(error("encoder_lifecycle", reason));
        }
    }
    Ok(())
}

pub fn wait_child(child: &mut Child, timeout: Duration) -> Result<ExitStatus> {
    wait_child_cancel(child, timeout, &AtomicBool::new(false))
}

pub fn wait_child_cancel(
    child: &mut Child,
    timeout: Duration,
    cancel: &AtomicBool,
) -> Result<ExitStatus> {
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Ok(status),
            Ok(None) if Instant::now() < deadline && !cancel.load(Ordering::SeqCst) => {
                let delay = deadline
                    .saturating_duration_since(Instant::now())
                    .min(Duration::from_millis(25));
                #[cfg(windows)]
                {
                    use std::os::windows::io::AsRawHandle;
                    use windows::Win32::Foundation::{HANDLE, WAIT_FAILED};
                    use windows::Win32::System::Threading::WaitForSingleObject;

                    // A save can launch several FFmpeg processes. Wake as soon
                    // as each exits while still checking cancellation every 25 ms.
                    let handle = HANDLE(child.as_raw_handle());
                    let millis = delay.as_nanos().div_ceil(1_000_000) as u32;
                    // SAFETY: the borrowed Child owns the handle throughout the wait.
                    if unsafe { WaitForSingleObject(handle, millis) } != WAIT_FAILED {
                        continue;
                    }
                }
                std::thread::sleep(delay);
            }
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(error(
                    "encoder_timeout",
                    "The media encoder did not finish in time",
                ));
            }
            Err(e) => return Err(error("encoder", e)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "requires GSM_CAPTURE_TEST_FFMPEG"]
    fn encoder_wait_handles_exit_cancellation_and_timeout() {
        use std::process::Stdio;
        let ffmpeg = std::path::PathBuf::from(std::env::var_os("GSM_CAPTURE_TEST_FFMPEG").unwrap());
        let mut probe = hidden_command(&ffmpeg)
            .arg("-version")
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        assert!(wait_child(&mut probe, Duration::from_secs(5))
            .unwrap()
            .success());

        for (cancelled, timeout) in [
            (true, Duration::from_secs(5)),
            (false, Duration::from_millis(40)),
        ] {
            // Keep stdin open so the process cannot complete before cancellation.
            let mut encoder = hidden_command(&ffmpeg)
                .args(["-v", "error", "-i", "pipe:0", "-f", "null", "-"])
                .stdin(Stdio::piped())
                .spawn()
                .unwrap();
            let failure =
                wait_child_cancel(&mut encoder, timeout, &AtomicBool::new(cancelled)).unwrap_err();
            assert_eq!(failure.code, "encoder_timeout");
            assert!(encoder.try_wait().unwrap().is_some());
        }
    }

    fn segments() -> Vec<Segment> {
        (0..5)
            .map(|i| Segment {
                name: format!("segment-{i:06}.ts"),
                start: i as f64 * 2.0,
                end: (i + 1) as f64 * 2.0,
            })
            .collect()
    }

    #[test]
    fn replay_window_is_clamped_to_available_history_and_excludes_future_frames() {
        let plan = ExportPlan::new(&segments(), 5.5, 4.0).unwrap();
        assert_eq!((plan.start, plan.end), (1.5, 5.5));
        assert_eq!(plan.segments.len(), 3);
        assert_eq!(plan.offset(), 1.5);
        let short = ExportPlan::new(&segments(), 1.0, 300.0).unwrap();
        assert_eq!((short.start, short.end), (0.0, 1.0));
    }

    #[test]
    fn incomplete_segments_and_gaps_cannot_masquerade_as_a_valid_replay() {
        assert!(ExportPlan::new(&segments(), 10.1, 4.0).is_err());
        assert!(ExportPlan::new(&[], 1.0, 1.0).is_err());
        let mut gap = segments();
        gap.remove(2);
        assert!(ExportPlan::new(&gap, 8.0, 6.0).is_err());
    }

    #[test]
    fn malformed_and_untrusted_segment_names_are_rejected() {
        assert!(
            parse_segments("segment-000000.ts,0.0,2.0\nsegment-000001.ts,2.0,")
                .unwrap()
                .len()
                == 1
        );
        assert!(parse_segments("../../outside.ts,0,2\n").is_err());
        assert!(parse_segments("segment-000001.ts,NaN,2\n").is_err());
    }
}
