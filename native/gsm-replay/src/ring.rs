//! In-memory compressed GOP ring buffer with lazy disk spill for huge buffers.
//!
//! Keeps short GOPs (2s) in RAM with zero continuous disk writes during normal
//! sessions. If compressed RAM usage exceeds `ram_budget_bytes` (default 256 MiB),
//! batches of oldest closed GOPs spill to chunk files in a lazily created temp
//! directory whose lifetime is tied to `Arc<SpillFile>` references.

use crate::replay::{error, write_padded_ts};
use kimochi_capture::Result;
use std::collections::VecDeque;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Instant;
use tempfile::TempDir;

const DEFAULT_RAM_BUDGET_BYTES: usize = 256 * 1024 * 1024;
const SPILL_CHUNK_MIN_BYTES: usize = 16 * 1024 * 1024;
const SPILL_CHUNK_MAX_BYTES: usize = 32 * 1024 * 1024;
const TS_PTS_MOD: u64 = 1 << 33;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum VideoFormat {
    Ivf { header: [u8; 32] },
    MpegTs,
}

impl VideoFormat {
    pub(crate) fn is_av1(self) -> bool {
        matches!(self, Self::Ivf { .. })
    }

    pub(crate) fn extension(self) -> &'static str {
        if self.is_av1() {
            "ivf"
        } else {
            "ts"
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct EncodedFrame {
    pub pts_90k: u64,
    /// For IVF: raw AV1 OBU frame payload (12-byte IVF frame header is written on serialize).
    /// For MpegTs: complete 188-byte MPEG-TS packets for this picture (with PAT/PMT on keyframes).
    pub bytes: bytes::Bytes,
}

pub(crate) struct SpillFile {
    path: PathBuf,
    _dir: Arc<TempDir>,
}

impl Drop for SpillFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

#[derive(Clone)]
enum GopPayload {
    Open(Vec<EncodedFrame>),
    Sealed(Arc<Vec<EncodedFrame>>),
    Spilled {
        file: Arc<SpillFile>,
        offset: u64,
        len: u64,
    },
}

struct Gop {
    id: u64,
    start_sec: f64,
    end_sec: Option<f64>,
    byte_len: usize,
    frame_count: usize,
    payload: GopPayload,
}

#[derive(Clone)]
pub(crate) enum SnapshotPayload {
    Frames(Arc<Vec<EncodedFrame>>),
    Spilled {
        file: Arc<SpillFile>,
        offset: u64,
        len: u64,
    },
}

#[derive(Clone)]
pub(crate) struct SnapshotGop {
    pub id: u64,
    pub start: f64,
    pub end: f64,
    #[cfg_attr(not(test), allow(dead_code))]
    pub frame_count: usize,
    pub payload: SnapshotPayload,
}

pub(crate) struct VideoSnapshot {
    pub format: VideoFormat,
    pub start: f64,
    pub end: f64,
    pub gops: Vec<SnapshotGop>,
}

impl VideoSnapshot {
    pub(crate) fn offset(&self) -> f64 {
        self.start - self.gops[0].start
    }

    pub(crate) fn duration(&self) -> f64 {
        self.end - self.start
    }

    /// Write `self.gops[range]` as a single contiguous `.ivf` or `.ts` file.
    pub(crate) fn write_range(&self, range: Range<usize>, destination: &Path) -> Result<()> {
        write_gops(self.format, &self.gops[range], destination)
            .map_err(|e| error("replay_copy", e))
    }
}

struct RingState {
    format: VideoFormat,
    replay_seconds: u32,
    ram_budget_bytes: usize,
    spill_root: PathBuf,
    spill_dir: Option<Arc<TempDir>>,
    spill_seq: u64,
    ram_bytes: usize,
    next_gop_id: u64,
    gops: VecDeque<Gop>,
    /// All pictures strictly before `confirmed_pts` are complete in `gops`.
    confirmed_pts: Option<u64>,
    closed: bool,
    closed_end_sec: Option<f64>,
}

pub(crate) struct VideoRing {
    state: Mutex<RingState>,
    changed: Condvar,
}

fn configured_ram_budget() -> usize {
    std::env::var("GSM_REPLAY_RAM_BUDGET_MIB")
        .ok()
        .and_then(|v| v.parse::<usize>().ok())
        .filter(|&mib| mib > 0)
        .map(|mib| mib.saturating_mul(1024 * 1024))
        .unwrap_or(DEFAULT_RAM_BUDGET_BYTES)
}

impl VideoRing {
    pub(crate) fn new(format: VideoFormat, replay_seconds: u32, spill_root: PathBuf) -> Self {
        Self::with_ram_budget(format, replay_seconds, spill_root, configured_ram_budget())
    }

    pub(crate) fn with_ram_budget(
        format: VideoFormat,
        replay_seconds: u32,
        spill_root: PathBuf,
        ram_budget_bytes: usize,
    ) -> Self {
        Self {
            state: Mutex::new(RingState {
                format,
                replay_seconds,
                ram_budget_bytes: ram_budget_bytes.max(1),
                spill_root,
                spill_dir: None,
                spill_seq: 0,
                ram_bytes: 0,
                next_gop_id: 0,
                gops: VecDeque::new(),
                confirmed_pts: None,
                closed: false,
                closed_end_sec: None,
            }),
            changed: Condvar::new(),
        }
    }

    pub(crate) fn format(&self) -> VideoFormat {
        self.lock().format
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, RingState> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub(crate) fn has_started(&self) -> bool {
        let state = self.lock();
        !state.gops.is_empty() || state.confirmed_pts.is_some()
    }

    #[cfg(test)]
    pub(crate) fn ram_bytes(&self) -> usize {
        self.lock().ram_bytes
    }

    #[cfg(test)]
    pub(crate) fn has_spilled(&self) -> bool {
        self.lock().spill_dir.is_some()
    }

    #[cfg(test)]
    pub(crate) fn gop_frame_counts(&self) -> Vec<usize> {
        self.lock().gops.iter().map(|g| g.frame_count).collect()
    }

    /// Push one complete encoded picture into the ring.
    /// When `confirm_through` is `Some(pts)`, marks every picture strictly `< pts`
    /// as present and wakes any waiting snapshot callers.
    pub(crate) fn push_frame(
        &self,
        pts_90k: u64,
        time_sec: f64,
        keyframe: bool,
        bytes: Vec<u8>,
        confirm_through: Option<u64>,
    ) -> Result<()> {
        // A growing TS packet buffer can have nearly as much unused capacity
        // as data. Compact it before taking the lock so the RAM budget tracks
        // the allocation. Cloning an open GOP now shares the immutable bytes.
        let frame_bytes = bytes.len();
        let frame = EncodedFrame {
            pts_90k,
            bytes: bytes.into_boxed_slice().into(),
        };
        let spill_work = {
            let mut state = self.lock();
            if state.closed {
                return Ok(());
            }
            let opened_new_gop = keyframe || state.gops.is_empty();
            if opened_new_gop {
                if let Some(prev) = state.gops.back_mut() {
                    if let GopPayload::Open(frames) =
                        std::mem::replace(&mut prev.payload, GopPayload::Open(Vec::new()))
                    {
                        prev.payload = GopPayload::Sealed(Arc::new(frames));
                    }
                    prev.end_sec = Some(time_sec);
                }
                let id = state.next_gop_id;
                state.next_gop_id += 1;
                state.gops.push_back(Gop {
                    id,
                    start_sec: time_sec,
                    end_sec: None,
                    byte_len: frame_bytes,
                    frame_count: 1,
                    payload: GopPayload::Open(vec![frame]),
                });
                state.ram_bytes = state.ram_bytes.saturating_add(frame_bytes);
                prune_expired(&mut state, time_sec);
            } else if let Some(back) = state.gops.back_mut() {
                if let GopPayload::Open(frames) = &mut back.payload {
                    frames.push(frame);
                    back.byte_len = back.byte_len.saturating_add(frame_bytes);
                    back.frame_count += 1;
                    state.ram_bytes = state.ram_bytes.saturating_add(frame_bytes);
                }
            }
            if let Some(confirmed) = confirm_through {
                advance_confirmed(&mut state.confirmed_pts, confirmed);
            }
            self.changed.notify_all();
            if opened_new_gop && state.ram_bytes > state.ram_budget_bytes {
                prepare_spill_batch(&mut state)?
            } else {
                None
            }
        };

        if let Some(batch) = spill_work {
            self.finish_spill_batch(batch)?;
        }
        Ok(())
    }

    /// Advance the confirmed capture clock (e.g. on Direct GPU skipped idle ticks, or
    /// when a TS pipe reader observes the next picture's PUSI header).
    pub(crate) fn confirm_through(&self, pts_90k: u64) {
        let mut state = self.lock();
        advance_confirmed(&mut state.confirmed_pts, pts_90k);
        self.changed.notify_all();
    }

    /// Mark the stream closed at `end_sec` (e.g. on clean shutdown or encoder EOF),
    /// sealing the final open GOP and waking any waiting snapshots.
    pub(crate) fn close(&self, end_sec: f64) {
        let mut state = self.lock();
        if state.closed {
            return;
        }
        state.closed = true;
        if let Some(back) = state.gops.back_mut() {
            let final_end = end_sec.max(back.start_sec);
            back.end_sec = Some(final_end);
            if let GopPayload::Open(frames) =
                std::mem::replace(&mut back.payload, GopPayload::Open(Vec::new()))
            {
                back.payload = GopPayload::Sealed(Arc::new(frames));
            }
            state.closed_end_sec = Some(final_end);
        } else {
            state.closed_end_sec = Some(end_sec.max(0.0));
        }
        self.changed.notify_all();
    }

    /// Return all closed GOPs with `id > after_id` (and when `include_final` is true
    /// after `close()`, includes the final GOP as well) for longplay checkpointing.
    pub(crate) fn closed_gops_after(&self, after_id: Option<u64>) -> Result<Vec<SnapshotGop>> {
        let state = self.lock();
        let mut out = Vec::new();
        for gop in &state.gops {
            if after_id.is_some_and(|prev| gop.id <= prev) {
                continue;
            }
            let Some(end) = gop.end_sec else {
                continue;
            };
            let payload = match &gop.payload {
                GopPayload::Sealed(frames) => SnapshotPayload::Frames(Arc::clone(frames)),
                GopPayload::Spilled { file, offset, len } => SnapshotPayload::Spilled {
                    file: Arc::clone(file),
                    offset: *offset,
                    len: *len,
                },
                GopPayload::Open(_) => continue,
            };
            out.push(SnapshotGop {
                id: gop.id,
                start: gop.start_sec,
                end,
                frame_count: gop.frame_count,
                payload,
            });
        }
        Ok(out)
    }

    /// Wait until frames strictly before `end_pts` have arrived (or the ring closes),
    /// then capture an immutable `VideoSnapshot` covering `[end - seconds, end]`.
    pub(crate) fn snapshot(
        &self,
        end_sec: f64,
        end_pts: u64,
        seconds: f64,
        deadline: Instant,
        mut check_health: impl FnMut() -> Result<()>,
    ) -> Result<VideoSnapshot> {
        if !end_sec.is_finite() || !seconds.is_finite() || end_sec <= 0.0 || seconds <= 0.0 {
            return Err(error("empty_buffer", "The replay buffer has no frames yet"));
        }
        let cutoff_pts = end_pts.saturating_sub(2);
        let mut state = self.lock();
        loop {
            let ready = state.closed
                || state
                    .confirmed_pts
                    .is_some_and(|confirmed| confirmed >= cutoff_pts);
            if ready && !state.gops.is_empty() {
                break;
            }
            if state.closed {
                return Err(error("empty_buffer", "The replay buffer has no frames yet"));
            }
            let now = Instant::now();
            if now >= deadline {
                return Err(error(
                    if state.gops.is_empty() {
                        "empty_buffer"
                    } else {
                        "segment_pending"
                    },
                    "Waiting for the current replay frames to finish",
                ));
            }
            let wait = (deadline - now).min(std::time::Duration::from_millis(25));
            let (guard, _) = self
                .changed
                .wait_timeout(state, wait)
                .unwrap_or_else(|p| p.into_inner());
            drop(guard);
            check_health()?;
            state = self.lock();
        }

        let first = state
            .gops
            .front()
            .ok_or_else(|| error("empty_buffer", "Waiting for the first replay frame"))?;
        let effective_end = if state.closed {
            state
                .closed_end_sec
                .map_or(end_sec, |closed| end_sec.min(closed))
        } else {
            end_sec
        };
        let start = (effective_end - seconds).max(first.start_sec);
        if start >= effective_end {
            return Err(error(
                "empty_buffer",
                "Requested replay is no longer buffered",
            ));
        }

        let mut selected = Vec::new();
        for gop in &state.gops {
            let gop_end = gop.end_sec.unwrap_or(effective_end);
            if gop_end <= start + 0.0000005 {
                continue;
            }
            if gop.start_sec >= effective_end - 0.0000005 {
                break;
            }
            let clipped_end = gop_end.min(effective_end);
            let needs_tail_trim = gop.end_sec.is_none() || gop_end > effective_end + 0.0000005;
            let (payload, frame_count) = match &gop.payload {
                GopPayload::Open(frames) => snapshot_before(frames, cutoff_pts),
                GopPayload::Sealed(frames) if needs_tail_trim => {
                    snapshot_before(frames, cutoff_pts)
                }
                GopPayload::Sealed(frames) => {
                    (SnapshotPayload::Frames(Arc::clone(frames)), gop.frame_count)
                }
                GopPayload::Spilled { file, offset, len } => (
                    SnapshotPayload::Spilled {
                        file: Arc::clone(file),
                        offset: *offset,
                        len: *len,
                    },
                    gop.frame_count,
                ),
            };
            if frame_count == 0 {
                continue;
            }
            selected.push(SnapshotGop {
                id: gop.id,
                start: gop.start_sec,
                end: clipped_end,
                frame_count,
                payload,
            });
        }
        if selected.is_empty() {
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
        Ok(VideoSnapshot {
            format: state.format,
            start,
            end: effective_end,
            gops: selected,
        })
    }

    fn finish_spill_batch(&self, batch: SpillBatch) -> Result<()> {
        let mut file = File::create(&batch.path).map_err(|e| error("storage", e))?;
        let mut writer = BufWriter::new(&mut file);
        let mut ranges = Vec::with_capacity(batch.items.len());
        let mut offset = 0u64;
        for (id, frames) in &batch.items {
            let written = write_frames_body(batch.format, frames, &mut writer)
                .map_err(|e| error("storage", e))?;
            ranges.push((*id, offset, written));
            offset += written;
        }
        writer.flush().map_err(|e| error("storage", e))?;
        drop(writer);
        drop(file);

        let spill_file = Arc::new(SpillFile {
            path: batch.path,
            _dir: batch.dir,
        });
        let mut state = self.lock();
        let mut freed = 0usize;
        for (id, off, len) in ranges {
            if let Some(gop) = state.gops.iter_mut().find(|g| g.id == id) {
                if matches!(gop.payload, GopPayload::Sealed(_)) {
                    gop.payload = GopPayload::Spilled {
                        file: Arc::clone(&spill_file),
                        offset: off,
                        len,
                    };
                    freed = freed.saturating_add(gop.byte_len);
                }
            }
        }
        state.ram_bytes = state.ram_bytes.saturating_sub(freed);
        Ok(())
    }
}

fn snapshot_before(frames: &[EncodedFrame], cutoff_pts: u64) -> (SnapshotPayload, usize) {
    let filtered: Vec<_> = frames
        .iter()
        .filter(|f| f.pts_90k < cutoff_pts)
        .cloned()
        .collect();
    let count = filtered.len();
    (SnapshotPayload::Frames(Arc::new(filtered)), count)
}

struct SpillBatch {
    format: VideoFormat,
    dir: Arc<TempDir>,
    path: PathBuf,
    items: Vec<(u64, Arc<Vec<EncodedFrame>>)>,
}

fn prepare_spill_batch(state: &mut RingState) -> Result<Option<SpillBatch>> {
    let excess = state.ram_bytes.saturating_sub(state.ram_budget_bytes);
    if excess == 0 {
        return Ok(None);
    }
    let target = excess.max(
        (state.ram_budget_bytes / 4)
            .clamp(SPILL_CHUNK_MIN_BYTES.min(state.ram_budget_bytes), SPILL_CHUNK_MAX_BYTES),
    );
    let mut items = Vec::new();
    let mut collected = 0usize;
    for gop in &state.gops {
        if let GopPayload::Sealed(frames) = &gop.payload {
            items.push((gop.id, Arc::clone(frames)));
            collected = collected.saturating_add(gop.byte_len);
            if collected >= target {
                break;
            }
        }
    }
    if items.is_empty() {
        return Ok(None);
    }
    if state.spill_dir.is_none() {
        fs::create_dir_all(&state.spill_root).map_err(|e| error("storage", e))?;
        let dir = tempfile::Builder::new()
            .prefix("gsm-spill-")
            .tempdir_in(&state.spill_root)
            .map_err(|e| error("storage", e))?;
        state.spill_dir = Some(Arc::new(dir));
    }
    let dir = Arc::clone(state.spill_dir.as_ref().unwrap());
    let seq = state.spill_seq;
    state.spill_seq += 1;
    let path = dir
        .path()
        .join(format!("spill-{seq:06}.{}", state.format.extension()));
    Ok(Some(SpillBatch {
        format: state.format,
        dir,
        path,
        items,
    }))
}

fn prune_expired(state: &mut RingState, now_sec: f64) {
    let cutoff = now_sec - state.replay_seconds as f64 - 10.0;
    while state.gops.len() > 1 {
        let expired = state
            .gops
            .front()
            .and_then(|g| g.end_sec)
            .is_some_and(|end| end < cutoff);
        if !expired {
            break;
        }
        if let Some(old) = state.gops.pop_front() {
            if matches!(old.payload, GopPayload::Open(_) | GopPayload::Sealed(_)) {
                state.ram_bytes = state.ram_bytes.saturating_sub(old.byte_len);
            }
        }
    }
}

fn advance_confirmed(slot: &mut Option<u64>, pts: u64) {
    *slot = Some(slot.map_or(pts, |prev| prev.max(pts)));
}

pub(crate) fn write_frames_body(
    format: VideoFormat,
    frames: &[EncodedFrame],
    out: &mut impl Write,
) -> io::Result<u64> {
    let mut written = 0u64;
    match format {
        VideoFormat::Ivf { .. } => {
            for frame in frames {
                let mut header = [0u8; 12];
                header[..4].copy_from_slice(&(frame.bytes.len() as u32).to_le_bytes());
                header[4..12].copy_from_slice(&frame.pts_90k.to_le_bytes());
                out.write_all(&header)?;
                out.write_all(&frame.bytes)?;
                written += 12 + frame.bytes.len() as u64;
            }
        }
        VideoFormat::MpegTs => {
            for frame in frames {
                out.write_all(&frame.bytes)?;
                written += frame.bytes.len() as u64;
            }
        }
    }
    Ok(written)
}

pub(crate) fn write_gop_body(
    format: VideoFormat,
    gop: &SnapshotGop,
    out: &mut impl Write,
) -> io::Result<u64> {
    match &gop.payload {
        SnapshotPayload::Frames(frames) => write_frames_body(format, frames, out),
        SnapshotPayload::Spilled { file, offset, len } => {
            let mut src = File::open(&file.path)?;
            src.seek(SeekFrom::Start(*offset))?;
            io::copy(&mut src.take(*len), out)
        }
    }
}

pub(crate) fn write_gops(
    format: VideoFormat,
    gops: &[SnapshotGop],
    destination: &Path,
) -> io::Result<()> {
    let mut written = 0u64;
    {
        let file = File::create(destination)?;
        let mut writer = BufWriter::new(file);
        if let VideoFormat::Ivf { header } = format {
            writer.write_all(&header)?;
            written += 32;
        }
        for gop in gops {
            written += write_gop_body(format, gop, &mut writer)?;
        }
        writer.flush()?;
    }
    if matches!(format, VideoFormat::MpegTs) && written < 4096 {
        let bytes = fs::read(destination)?;
        write_padded_ts(destination, &bytes)?;
    }
    Ok(())
}

/// Detect whether an AV1 frame OBU stream contains an `OBU_SEQUENCE_HEADER` (type 1),
/// which NVENC, QSV, AMF, VAAPI, and libaom emit on every keyframe / IDR.
pub(crate) fn av1_frame_is_keyframe(bytes: &[u8]) -> bool {
    let mut pos = 0usize;
    while pos < bytes.len() {
        let header = bytes[pos];
        pos += 1;
        let obu_type = (header >> 3) & 0x0F;
        if obu_type == 1 {
            return true;
        }
        let has_extension = (header & 0x04) != 0;
        let has_size = (header & 0x02) != 0;
        if has_extension {
            pos += 1;
        }
        if !has_size {
            break;
        }
        let mut size = 0usize;
        let mut shift = 0u32;
        let mut valid = false;
        while pos < bytes.len() && shift < 56 {
            let b = bytes[pos];
            pos += 1;
            size |= usize::from(b & 0x7F) << shift;
            shift += 7;
            if b & 0x80 == 0 {
                valid = true;
                break;
            }
        }
        if !valid {
            break;
        }
        pos = match pos.checked_add(size) {
            Some(next) if next <= bytes.len() => next,
            _ => break,
        };
    }
    false
}

/// Stream an FFmpeg `-f ivf pipe:1` output directly into a `VideoRing`.
pub(crate) fn pump_ivf_pipe(mut input: impl Read, ring: &VideoRing) -> Result<()> {
    let mut header = [0u8; 32];
    if let Err(e) = input.read_exact(&mut header) {
        if e.kind() == io::ErrorKind::UnexpectedEof {
            return Ok(());
        }
        return Err(error("encoder", e));
    }
    if &header[..4] != b"DKIF" || &header[8..12] != b"AV01" {
        return Err(error("encoder", "Unexpected IVF header from AV1 encoder"));
    }
    let rate = u32::from_le_bytes(header[16..20].try_into().unwrap()).max(1);
    let scale = u32::from_le_bytes(header[20..24].try_into().unwrap()).max(1);
    let ticks_per_sec = f64::from(rate) / f64::from(scale);
    let mut origin_pts: Option<u64> = None;
    let mut frame_hdr = [0u8; 12];
    loop {
        match input.read_exact(&mut frame_hdr) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(()),
            Err(e) => return Err(error("encoder", e)),
        }
        let len = u32::from_le_bytes(frame_hdr[..4].try_into().unwrap()) as usize;
        let raw_pts = u64::from_le_bytes(frame_hdr[4..12].try_into().unwrap());
        let mut payload = vec![0u8; len];
        if let Err(e) = input.read_exact(&mut payload) {
            if e.kind() == io::ErrorKind::UnexpectedEof {
                return Ok(());
            }
            return Err(error("encoder", e));
        }
        let origin = *origin_pts.get_or_insert(raw_pts);
        let rel_pts = raw_pts.saturating_sub(origin);
        let time_sec = rel_pts as f64 / ticks_per_sec;
        let pts_90k = if rate == 90_000 && scale == 1 {
            rel_pts
        } else {
            (time_sec * 90_000.0).round() as u64
        };
        let keyframe = av1_frame_is_keyframe(&payload);
        // An IVF frame record carries its own exact length, so every picture strictly
        // before `pts_90k` (and `pts_90k` itself) is now completely received.
        ring.push_frame(pts_90k, time_sec, keyframe, payload, Some(pts_90k))?;
    }
}

fn ts_pid(packet: &[u8]) -> u16 {
    ((u16::from(packet[1]) & 0x1f) << 8) | u16::from(packet[2])
}

fn is_table(pid: u16) -> bool {
    matches!(pid, 0x0000 | 0x1000 | 0x0011)
}

/// Stream an FFmpeg `-f mpegts pipe:1` output directly into a `VideoRing`.
pub(crate) fn pump_mpegts_pipe(input: impl Read, ring: &VideoRing) -> Result<()> {
    // FFmpeg flushes pictures to a pipe. Take available bytes in batches,
    // without waiting for a full buffer or issuing one OS read per TS packet.
    let mut input = BufReader::with_capacity(64 * 1024, input);
    let mut packet = [0u8; 188];
    let mut prefix = Vec::new();
    let mut last_pat: Option<[u8; 188]> = None;
    let mut last_pmt: Option<[u8; 188]> = None;
    let mut prefix_has_pat = false;
    let mut prefix_has_pmt = false;
    let mut current: Option<(u64, f64, bool)> = None;
    let mut picture = Vec::new();
    let mut origin_pts: Option<u64> = None;
    let mut last_unwrapped: Option<u64> = None;

    let unwrap_pts = |raw_pts: u64, last: &mut Option<u64>| -> u64 {
        let unwrapped = match *last {
            None => raw_pts,
            Some(prev) => {
                let delta = raw_pts.wrapping_sub(prev & (TS_PTS_MOD - 1)) & (TS_PTS_MOD - 1);
                if delta < TS_PTS_MOD / 2 {
                    prev + delta
                } else {
                    prev.saturating_sub(TS_PTS_MOD - delta)
                }
            }
        };
        *last = Some(unwrapped);
        unwrapped
    };

    loop {
        match input.read_exact(&mut packet) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => {
                if let Some((pts, time_sec, keyframe)) = current {
                    ring.push_frame(pts, time_sec, keyframe, picture, Some(pts + 1))?;
                }
                return Ok(());
            }
            Err(e) => return Err(error("encoder", e)),
        }
        if packet[0] != 0x47 {
            continue;
        }
        let pid = ts_pid(&packet);
        // Buffer PAT / PMT / SDT tables that precede the next video picture so every
        // keyframe GOP starts with its own PAT+PMT headers.
        if is_table(pid) {
            if pid == 0x0000 {
                last_pat = Some(packet);
                prefix_has_pat = true;
            } else if pid == 0x1000 {
                last_pmt = Some(packet);
                prefix_has_pmt = true;
            }
            prefix.extend_from_slice(&packet);
            continue;
        }
        if let Some((raw_pts, rai)) = crate::ts_mux::video_ts_start(&packet) {
            let unwrapped = unwrap_pts(raw_pts, &mut last_unwrapped);
            let origin = *origin_pts.get_or_insert(unwrapped);
            let rel_pts = unwrapped.saturating_sub(origin);
            let time_sec = rel_pts as f64 / 90_000.0;
            // The next picture's PUSI proves every TS packet of the previous picture arrived.
            let is_start = rai || current.is_none();
            if let Some((prev_pts, prev_sec, prev_kf)) = current {
                // Reuse the growing packet buffer. Store only the actual picture
                // length in the ring, and don't retain unusually large buffers.
                let bytes = if picture.capacity() > 1024 * 1024 {
                    std::mem::take(&mut picture)
                } else {
                    let bytes = picture.clone();
                    picture.clear();
                    bytes
                };
                ring.push_frame(prev_pts, prev_sec, prev_kf, bytes, Some(rel_pts))?;
            } else {
                ring.confirm_through(rel_pts);
            }
            if is_start {
                if !prefix_has_pat {
                    if let Some(pat) = last_pat {
                        picture.extend_from_slice(&pat);
                    }
                }
                if !prefix_has_pmt {
                    if let Some(pmt) = last_pmt {
                        picture.extend_from_slice(&pmt);
                    }
                }
                picture.extend_from_slice(&prefix);
            }
            prefix.clear();
            prefix_has_pat = false;
            prefix_has_pmt = false;
            picture.extend_from_slice(&packet);
            current = Some((rel_pts, time_sec, rai));
        } else if current.is_some() {
            if !prefix.is_empty() {
                picture.extend_from_slice(&prefix);
                prefix.clear();
                prefix_has_pat = false;
                prefix_has_pmt = false;
            }
            picture.extend_from_slice(&packet);
            // Copy a run of already buffered continuations together. Leave
            // partial packets, payload starts and tables for the parser above.
            let buffered = input.buffer();
            let bytes = buffered
                .chunks_exact(188)
                .take_while(|p| p[0] == 0x47 && p[1] & 0x40 == 0 && !is_table(ts_pid(p)))
                .count()
                * 188;
            picture.extend_from_slice(&buffered[..bytes]);
            input.consume(bytes);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ivf_format() -> VideoFormat {
        let mut header = [0u8; 32];
        header[..4].copy_from_slice(b"DKIF");
        header[6..8].copy_from_slice(&32u16.to_le_bytes());
        header[8..12].copy_from_slice(b"AV01");
        header[12..14].copy_from_slice(&64u16.to_le_bytes());
        header[14..16].copy_from_slice(&48u16.to_le_bytes());
        header[16..20].copy_from_slice(&90_000u32.to_le_bytes());
        header[20..24].copy_from_slice(&1u32.to_le_bytes());
        VideoFormat::Ivf { header }
    }

    #[test]
    fn in_memory_ring_stays_zero_disk_and_snapshots_open_gop_without_future_frames() {
        let dir = tempfile::tempdir().unwrap();
        let ring = VideoRing::new(ivf_format(), 10, dir.path().into());
        ring.push_frame(0, 0.0, true, vec![1, 2, 3], Some(3_000))
            .unwrap();
        ring.push_frame(90_000, 1.0, false, vec![4, 5], Some(93_000))
            .unwrap();
        ring.push_frame(180_000, 2.0, true, vec![6, 7, 8], Some(183_000))
            .unwrap();
        ring.push_frame(270_000, 3.0, false, vec![9, 10], Some(273_000))
            .unwrap();
        assert!(!ring.has_spilled(), "normal recording writes nothing to disk");

        // Request through 2.5s (pts 225_000): frame at 270_000 must be excluded.
        let snap = ring
            .snapshot(
                2.5,
                225_000,
                2.0,
                Instant::now() + std::time::Duration::from_secs(1),
                || Ok(()),
            )
            .unwrap();
        assert_eq!((snap.start, snap.end), (0.5, 2.5));
        assert_eq!(snap.gops.len(), 2);
        assert_eq!(snap.gops[0].frame_count, 2);
        assert_eq!(snap.gops[1].frame_count, 1);

        let out = dir.path().join("out.ivf");
        snap.write_range(0..snap.gops.len(), &out).unwrap();
        let bytes = fs::read(&out).unwrap();
        assert_eq!(&bytes[..4], b"DKIF");
        // 32 header + (12+3) + (12+2) + (12+3) = 76 bytes
        assert_eq!(bytes.len(), 76);
    }

    #[test]
    fn live_and_trimmed_snapshots_share_payloads_across_spill_and_pruning() {
        let dir = tempfile::tempdir().unwrap();
        let ring = VideoRing::with_ram_budget(ivf_format(), 2, dir.path().into(), 1024);
        let payload = vec![42; 900];
        let original = payload.as_ptr();
        ring.push_frame(0, 0., true, payload, Some(90_000)).unwrap();
        let snap = || {
            ring.snapshot(
                1.,
                90_000,
                1.,
                Instant::now() + std::time::Duration::from_secs(1),
                || Ok(()),
            )
            .unwrap()
        };
        let live = snap();
        ring.push_frame(90_000, 1., false, vec![11], Some(180_000))
            .unwrap();
        ring.push_frame(180_000, 2., true, vec![12], Some(270_000))
            .unwrap();
        let trimmed = snap();
        ring.push_frame(360_000, 4., true, vec![13; 500], None)
            .unwrap();
        assert!(ring.has_spilled());
        ring.push_frame(1_800_000, 20., true, vec![14], None)
            .unwrap();
        drop(ring);
        for snapshot in [live, trimmed] {
            let SnapshotPayload::Frames(frames) = &snapshot.gops[0].payload else {
                panic!()
            };
            assert_eq!(frames.len(), 1);
            assert_eq!(frames[0].bytes.as_ptr(), original);
            assert_eq!(frames[0].bytes.as_ref(), &[42; 900]);
        }
    }

    #[test]
    fn ts_reader_batches_pipe_reads_and_accepts_fragmented_packets() {
        struct Pipe<'a> {
            input: &'a [u8],
            limit: usize,
            reads: usize,
        }
        impl Read for Pipe<'_> {
            fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
                self.reads += 1;
                let size = buf.len().min(self.limit);
                self.input.read(&mut buf[..size])
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let mut mux = crate::ts_mux::TsMuxer::default();
        let mut data = mux.packetize(0, true, &[37; 80_000]);
        data.extend(mux.packetize(3000, false, &[50; 11_111]));
        for limit in [13, 4096, 65536] {
            let mut pipe = Pipe {
                input: &data,
                limit,
                reads: 0,
            };
            let ring = VideoRing::new(VideoFormat::MpegTs, 10, dir.path().into());
            pump_mpegts_pipe(&mut pipe, &ring).unwrap();
            assert!(pipe.reads <= data.len().div_ceil(limit) + 1);
            assert_eq!(ring.ram_bytes(), data.len());
            ring.close(2. / 30.);
            let groups = ring.closed_gops_after(None).unwrap();
            assert_eq!(groups.len(), 1);
            assert_eq!(groups[0].frame_count, 2);
            let mut out = Vec::new();
            write_gop_body(VideoFormat::MpegTs, &groups[0], &mut out).unwrap();
            assert_eq!(out, data);
        }
    }

    #[test]
    fn buffered_continuations_stop_at_corruption_and_stream_tables() {
        let dir = tempfile::tempdir().unwrap();
        let ring = VideoRing::new(VideoFormat::MpegTs, 10, dir.path().into());
        let mut mux = crate::ts_mux::TsMuxer::default();
        let first = mux.packetize(0, true, &[37; 1200]);
        let second = mux.packetize(3000, false, &[50; 900]);
        let third = mux.packetize(6000, true, &[9; 800]);
        let mut data = first[..4 * 188].to_vec();
        data.extend_from_slice(&[0; 188]); // bad sync
        data.extend_from_slice(&first[4 * 188..]);
        // Non-start table packets still belong to the prefix. The next
        // picture isn't a keyframe, so this prefix should be discarded.
        let mut table = [0u8; 188];
        table[0] = 0x47;
        table[2] = 0x11;
        data.extend_from_slice(&table);
        data.extend_from_slice(&second);
        data.extend_from_slice(&third);
        data.extend_from_slice(&[0x47; 45]); // truncated at EOF
        pump_mpegts_pipe(&data[..], &ring).unwrap();
        ring.close(3. / 30.);
        let groups = ring.closed_gops_after(None).unwrap();
        assert_eq!(groups.len(), 2);
        let mut out = Vec::new();
        write_gop_body(VideoFormat::MpegTs, &groups[0], &mut out).unwrap();
        assert_eq!(out, [first, second].concat());
        out.clear();
        write_gop_body(VideoFormat::MpegTs, &groups[1], &mut out).unwrap();
        assert_eq!(out, third);
    }

    #[test]
    fn spill_moves_oldest_closed_gops_to_disk_and_deletes_chunks_after_prune() {
        let dir = tempfile::tempdir().unwrap();
        // Tiny 200-byte RAM budget forces spilling on every new GOP.
        let ring = VideoRing::with_ram_budget(ivf_format(), 4, dir.path().into(), 200);
        for i in 0u64..12 {
            let pts = i * 180_000;
            ring.push_frame(pts, i as f64 * 2.0, true, vec![i as u8; 150], Some(pts + 1))
                .unwrap();
        }
        assert!(ring.has_spilled());
        assert!(
            ring.ram_bytes() <= 300,
            "RAM usage stayed bounded: {}",
            ring.ram_bytes()
        );
        // Snapshot spans both spilled and in-memory GOPs (16..18, 18..20, 20..22, open 22..23).
        ring.confirm_through(23 * 90_000);
        let snap = ring
            .snapshot(
                23.0,
                23 * 90_000,
                7.0,
                Instant::now() + std::time::Duration::from_secs(1),
                || Ok(()),
            )
            .unwrap();
        assert_eq!(snap.gops.len(), 4);
        assert!(matches!(snap.gops[0].payload, SnapshotPayload::Spilled { .. }));
        assert!(matches!(snap.gops[3].payload, SnapshotPayload::Frames(_)));
        let out = dir.path().join("spilled.ivf");
        snap.write_range(0..snap.gops.len(), &out).unwrap();
        assert_eq!(fs::metadata(&out).unwrap().len(), 32 + 4 * 162);
    }

    #[test]
    fn av1_obu_keyframe_detector_recognizes_sequence_headers() {
        // Temporal delimiter (type 2, size 0) + Sequence header (type 1, size 2)
        assert!(av1_frame_is_keyframe(&[0x12, 0x00, 0x0A, 0x02, 0xAA, 0xBB]));
        // Temporal delimiter + Frame (type 6, size 2) without sequence header
        assert!(!av1_frame_is_keyframe(&[0x12, 0x00, 0x32, 0x02, 0xCC, 0xDD]));
    }
}
