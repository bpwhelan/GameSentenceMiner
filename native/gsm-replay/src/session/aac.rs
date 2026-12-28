//! The live AAC encoder consumes capture-clock-aligned PCM. ADTS frames have
//! 1024 samples; the native FFmpeg AAC encoder emits one frame of priming.
use super::{lock, Shared};
use crate::{audio_stream::AudioStream, replay::hidden_command, PLAYBACK_AUDIO_FILTER};
use std::collections::VecDeque;
use std::io::{self, BufReader, Read, Write};
use std::path::Path;
use std::process::{Child, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

const RATE: u32 = 48_000;
const FRAME: usize = 1024;
const PACKETS_PER_BLOCK: usize = 64;

// Group consecutive ADTS packets so saving several minutes of audio only
// copies a few hundred references. A live save may also own the last block.
#[derive(Clone)]
struct PacketBlock {
    bytes: Vec<u8>,
    // ADTS lengths are 13 bits. Even a full block fits comfortably in u32.
    ends: [u32; PACKETS_PER_BLOCK],
}

#[derive(Default)]
struct History {
    first: usize,
    end: usize,
    blocks: VecDeque<Arc<PacketBlock>>,
    closed: bool,
}

impl History {
    fn push(&mut self, packet: &[u8], capacity: usize) {
        let index = self.end % PACKETS_PER_BLOCK;
        if index == 0 {
            self.blocks.push_back(Arc::new(PacketBlock {
                bytes: Vec::with_capacity(packet.len() * PACKETS_PER_BLOCK),
                ends: [0; PACKETS_PER_BLOCK],
            }));
        }
        let block = Arc::make_mut(self.blocks.back_mut().unwrap());
        block.bytes.extend_from_slice(packet);
        block.ends[index] = block.bytes.len() as u32;
        if index + 1 == PACKETS_PER_BLOCK {
            block.bytes.shrink_to_fit();
        }
        self.end += 1;
        if self.end - self.first > capacity {
            self.first += 1;
            if self.first.is_multiple_of(PACKETS_PER_BLOCK) {
                self.blocks.pop_front();
            }
        }
    }
}

#[derive(Default)]
pub(crate) struct PacketCache {
    history: Mutex<History>,
    changed: Condvar,
}

pub(crate) struct EncodedAudio {
    blocks: Vec<Arc<PacketBlock>>,
    start_byte: usize,
    end_byte: usize,
    pub preroll_seconds: f64,
}

impl EncodedAudio {
    pub fn write_to(&self, mut out: impl Write) -> io::Result<()> {
        for (index, block) in self.blocks.iter().enumerate() {
            let start = if index == 0 { self.start_byte } else { 0 };
            let end = if index + 1 == self.blocks.len() {
                self.end_byte
            } else {
                block.bytes.len()
            };
            out.write_all(&block.bytes[start..end])?;
        }
        Ok(())
    }
}

impl PacketCache {
    pub fn snapshot(&self, start: f64, end: f64) -> Option<EncodedAudio> {
        // Keep a preceding access unit for the decoder's overlap state. An MP4
        // edit skips it and the fractional first packet at presentation time.
        let start_sample = (start * f64::from(RATE)).round() as usize;
        let end_sample = (end * f64::from(RATE)).round() as usize;
        let first = start_sample / FRAME;
        let last = end_sample.div_ceil(FRAME) + 1;
        let deadline = Instant::now() + Duration::from_millis(400);
        let mut history = lock(&self.history);
        while history.end < last {
            if history.closed || history.first > first || last - history.end > 32 {
                return None;
            }
            let remaining = deadline.checked_duration_since(Instant::now())?;
            history = self
                .changed
                .wait_timeout(history, remaining)
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
        if history.first > first || last <= first {
            return None;
        }
        let base = history.first / PACKETS_PER_BLOCK;
        let lo = first / PACKETS_PER_BLOCK - base;
        let hi = (last - 1) / PACKETS_PER_BLOCK - base;
        let start_byte = match first % PACKETS_PER_BLOCK {
            0 => 0,
            i => history.blocks[lo].ends[i - 1] as usize,
        };
        let end_byte = history.blocks[hi].ends[(last - 1) % PACKETS_PER_BLOCK] as usize;
        Some(EncodedAudio {
            blocks: history.blocks.range(lo..=hi).cloned().collect(),
            start_byte,
            end_byte,
            preroll_seconds: ((start_sample % FRAME) + FRAME) as f64 / f64::from(RATE),
        })
    }

    fn read(&self, stream: impl Read, capacity: usize) {
        let mut stream = BufReader::new(stream);
        let mut packet = [0; 8192];
        while let Ok(len) = read_adts(&mut stream, &mut packet) {
            lock(&self.history).push(&packet[..len], capacity);
            self.changed.notify_all();
        }
        lock(&self.history).closed = true;
        self.changed.notify_all();
    }
}

fn read_adts(input: &mut impl Read, packet: &mut [u8; 8192]) -> io::Result<usize> {
    let header = &mut packet[..7];
    input.read_exact(header)?;
    let length = ((usize::from(header[3]) & 3) << 11)
        | (usize::from(header[4]) << 3)
        | usize::from(header[5] >> 5);
    if header[0] != 0xff || header[1] & 0xf6 != 0xf0 || header[6] & 3 != 0 || length < 7 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Invalid AAC frame",
        ));
    }
    input.read_exact(&mut packet[7..length])?;
    Ok(length)
}

/// A single queued wake is enough. Each turn drains all work permitted by
/// the video clock. Only a PCM underrun needs an extra wake from the device.
#[derive(Default)]
pub(super) struct Progress {
    wake: OnceLock<mpsc::SyncSender<()>>,
    needs_audio: AtomicBool,
}

impl Progress {
    fn subscribe(&self) -> mpsc::Receiver<()> {
        let (tx, rx) = mpsc::sync_channel(1);
        self.wake.set(tx).expect("one live AAC writer per session");
        rx
    }

    pub fn notify(&self) {
        if let Some(tx) = self.wake.get() {
            let _ = tx.try_send(());
        }
    }

    pub fn samples_ready(&self) {
        if self.needs_audio.swap(false, Ordering::AcqRel) {
            self.notify();
        }
    }
}

pub(super) struct Encoder {
    child: Child,
    workers: Vec<JoinHandle<()>>,
    pub cache: Arc<PacketCache>,
}

impl Encoder {
    pub fn start(ffmpeg: &Path, shared: Arc<Shared>, fps: u32, seconds: u32) -> io::Result<Self> {
        let format = if cfg!(target_endian = "little") {
            "f32le"
        } else {
            "f32be"
        };
        let mut child = hidden_command(ffmpeg)
            .args([
                "-hide_banner",
                "-loglevel",
                "error",
                "-nostdin",
                "-probesize",
                "32",
                "-analyzeduration",
                "1",
                "-f",
                format,
                "-ar",
                "48000",
                "-ac",
                "1",
                "-i",
                "pipe:0",
                "-af",
                PLAYBACK_AUDIO_FILTER,
                "-c:a",
                "aac",
                "-b:a",
                "192k",
                "-threads",
                "1",
                "-f",
                "adts",
                "-flush_packets",
                "1",
                "pipe:1",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let mut stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let cache = Arc::new(PacketCache::default());
        let reader = cache.clone();
        let capacity = ((seconds as usize + 12) * RATE as usize).div_ceil(FRAME) + 2;
        let fallback_seconds = seconds as f64 + 12.0;
        let read_shared = shared.clone();
        let read = thread::spawn(move || {
            reader.read(stdout, capacity);
            if !read_shared.stop.load(Ordering::Acquire) {
                lock(&read_shared.audio).set_seconds(fallback_seconds);
            }
        });
        let progress = shared.audio_progress.subscribe();
        let write = thread::spawn(move || {
            let mut sent = 0u64;
            let mut stream = AudioStream::new(RATE, FRAME);
            let mut pcm = Vec::with_capacity(16 * FRAME);
            while !shared.stop.load(Ordering::Acquire) {
                let start = *lock(&shared.start_ms);
                if let Some(start) = start {
                    let captured = shared.frames.load(Ordering::Acquire) as f64 / f64::from(fps);
                    let target = (captured * f64::from(RATE)) as u64;
                    let max_count = target.saturating_sub(sent).min((16 * FRAME) as u64) as usize
                        / FRAME
                        * FRAME;
                    if max_count > 0 {
                        pcm.clear();
                        // Read contiguously by sample index rather than re-slicing wall-clock
                        // snapshots so half-sample phase or packet jitter never inserts zeros.
                        let ring = lock(&shared.audio);
                        let count = stream.read(&ring, start, sent, max_count, false, &mut pcm);
                        // Arm before releasing the ring so a device packet
                        // arriving just before recv() cannot be missed.
                        shared
                            .audio_progress
                            .needs_audio
                            .store(count == 0, Ordering::Release);
                        drop(ring);
                        if count > 0 {
                            sent += count as u64;
                            if write_pcm(&mut stdin, &pcm[..count]).is_err() {
                                lock(&shared.audio).set_seconds(fallback_seconds);
                                break;
                            }
                            continue;
                        }
                    }
                }
                if progress.recv().is_err() {
                    break;
                }
            }
        });
        Ok(Self {
            child,
            workers: vec![read, write],
            cache,
        })
    }
}

impl Drop for Encoder {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        for thread in self.workers.drain(..) {
            let _ = thread.join();
        }
    }
}

fn write_pcm(out: &mut impl Write, samples: &[f32]) -> io::Result<()> {
    for chunk in samples.chunks(16 * 1024) {
        out.write_all(bytemuck::cast_slice(chunk))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn progress_coalesces_ticks_and_only_requests_pcm_when_starved() {
        let progress = Progress::default();
        let rx = progress.subscribe();
        progress.samples_ready();
        assert!(rx.try_recv().is_err());
        progress.needs_audio.store(true, Ordering::Release);
        progress.samples_ready();
        assert_eq!(rx.try_recv(), Ok(()));
        progress.samples_ready();
        assert!(rx.try_recv().is_err());
        for _ in 0..100 {
            progress.notify();
        }
        assert_eq!(rx.try_recv(), Ok(()));
        assert!(rx.try_recv().is_err());
    }

    fn seconds(index: usize) -> f64 {
        (index * FRAME) as f64 / f64::from(RATE)
    }

    fn packet(index: usize) -> Vec<u8> {
        let len = 7 + index % 53;
        let mut bytes = vec![index as u8; len];
        bytes[..7].copy_from_slice(&[
            0xff,
            0xf1,
            0x4c,
            0x40,
            (len >> 3) as u8,
            (len << 5) as u8,
            0xfc,
        ]);
        bytes
    }

    #[test]
    fn partial_block_snapshots_survive_appends_and_eviction() {
        let cache = PacketCache::default();
        let capacity = 139;
        for n in 0..150 {
            lock(&cache.history).push(&packet(n), capacity);
        }
        assert!(cache.snapshot(seconds(10), seconds(18)).is_none());
        let saved = cache.snapshot(seconds(11), seconds(149)).unwrap();
        assert_eq!(saved.blocks.len(), 3);
        assert!(Arc::ptr_eq(
            &saved.blocks[2],
            &lock(&cache.history).blocks[2]
        ));
        for n in 150..346 {
            lock(&cache.history).push(&packet(n), capacity);
        }
        let mut bytes = Vec::new();
        saved.write_to(&mut bytes).unwrap();
        assert_eq!(bytes, (11..150).flat_map(packet).collect::<Vec<_>>());
        assert!(cache.snapshot(seconds(206), seconds(209)).is_none());
        let next = cache.snapshot(seconds(207), seconds(345)).unwrap();
        bytes.clear();
        next.write_to(&mut bytes).unwrap();
        assert_eq!(bytes, (207..346).flat_map(packet).collect::<Vec<_>>());
    }

    #[test]
    fn adts_reader_keeps_preroll_and_only_complete_packets() {
        let mut input: Vec<_> = (0..151).flat_map(packet).collect();
        input.pop();
        let cache = PacketCache::default();
        cache.read(input.as_slice(), 256);
        for (first, last) in [(0, 64), (62, 66), (64, 128), (72, 77), (128, 150)] {
            let start = seconds(first) + 11.0 / f64::from(RATE);
            let saved = cache.snapshot(start, seconds(last - 1)).unwrap();
            let mut bytes = Vec::new();
            saved.write_to(&mut bytes).unwrap();
            assert_eq!(bytes, (first..last).flat_map(packet).collect::<Vec<_>>());
            assert_eq!(saved.preroll_seconds, (FRAME + 11) as f64 / f64::from(RATE));
        }
        assert!(cache.snapshot(0., seconds(150)).is_none());
    }
}
