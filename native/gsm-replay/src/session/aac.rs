//! The live AAC encoder consumes capture-clock-aligned PCM. ADTS frames have
//! 1024 samples; the native FFmpeg AAC encoder emits one frame of priming.
use super::{lock, Shared};
use crate::{export::ReplayAudio, replay::hidden_command, PLAYBACK_AUDIO_FILTER};
use std::collections::VecDeque;
use std::io::{self, Read};
use std::path::Path;
use std::process::{Child, Stdio};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

const RATE: u32 = 48_000;
const FRAME: usize = 1024;

#[derive(Default)]
struct History {
    first: usize,
    packets: VecDeque<Vec<u8>>,
    closed: bool,
}

#[derive(Default)]
pub(crate) struct PacketCache {
    history: Mutex<History>,
    changed: Condvar,
}

pub(crate) struct EncodedAudio {
    pub bytes: Vec<u8>,
    pub preroll_seconds: f64,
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
        while history.first + history.packets.len() < last {
            if history.closed
                || history.first > first
                || last.saturating_sub(history.first + history.packets.len()) > 32
            {
                return None;
            }
            let remaining = deadline.checked_duration_since(Instant::now())?;
            history = self
                .changed
                .wait_timeout(history, remaining)
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
        if history.first > first {
            return None;
        }
        let packets = history
            .packets
            .range(first - history.first..last - history.first);
        let mut bytes = Vec::with_capacity(packets.clone().map(Vec::len).sum());
        for packet in packets {
            bytes.extend_from_slice(packet);
        }
        Some(EncodedAudio {
            bytes,
            preroll_seconds: ((start_sample % FRAME) + FRAME) as f64 / f64::from(RATE),
        })
    }

    fn read(&self, mut stream: impl Read, capacity: usize) {
        while let Ok(packet) = read_adts(&mut stream) {
            let mut history = lock(&self.history);
            if history.packets.len() == capacity {
                history.packets.pop_front();
                history.first += 1;
            }
            history.packets.push_back(packet);
            self.changed.notify_all();
        }
        lock(&self.history).closed = true;
        self.changed.notify_all();
    }
}

fn read_adts(input: &mut impl Read) -> io::Result<Vec<u8>> {
    let mut header = [0; 7];
    input.read_exact(&mut header)?;
    let length = ((usize::from(header[3]) & 3) << 11)
        | (usize::from(header[4]) << 3)
        | usize::from(header[5] >> 5);
    if header[0] != 0xff || header[1] & 0xf6 != 0xf0 || header[6] & 3 != 0 || length < 7 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Invalid AAC frame",
        ));
    }
    let mut packet = vec![0; length];
    packet[..7].copy_from_slice(&header);
    input.read_exact(&mut packet[7..])?;
    Ok(packet)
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
        let read = thread::spawn(move || reader.read(stdout, capacity));
        let write = thread::spawn(move || {
            let mut sent = 0;
            while !shared.stop.load(Ordering::Acquire) {
                let start = *lock(&shared.start_ms);
                if let Some(start) = start {
                    let captured = shared.frames.load(Ordering::Acquire) as f64 / f64::from(fps);
                    let ring = lock(&shared.audio);
                    // Keep uncommon device rates on the original export encoder.
                    if ring.sample_rate() != RATE {
                        break;
                    }
                    let received = ring.end_ms().map_or(0., |end| (end - start) / 1000.);
                    // The device/ring owns gap detection. Only commit through its
                    // watermark, so late audio can never be replaced with silence.
                    let ready = (received.min(captured) * f64::from(RATE)) as usize;
                    let count = ready.saturating_sub(sent).min(16 * FRAME) / FRAME * FRAME;
                    if count > 0 {
                        let begin = start + sent as f64 * 1000. / f64::from(RATE);
                        sent += count;
                        let end = start + sent as f64 * 1000. / f64::from(RATE);
                        let audio = ReplayAudio::snapshot(&ring, begin, end);
                        drop(ring);
                        if audio.write_to(&mut stdin).is_err() {
                            break;
                        }
                        continue;
                    }
                }
                thread::sleep(Duration::from_millis(10));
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
