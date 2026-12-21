//! Continuous sample-index reader over `AudioRing` for live encoders and archives.
//!
//! Slicing an `AudioRing` into repeated independent wall-clock `snapshot(begin, end)`
//! windows causes 1-sample zero insertions or sample drops at chunk boundaries
//! whenever the initial phase lands near a half-sample or per-packet timestamps
//! jitter by even a few microseconds. Following the ring by absolute sample index
//! keeps consecutive chunks bit-exact while a slow drift controller absorbs long-term
//! hardware crystal mismatch smoothly via C1 cubic interpolation.
use kimochi_capture::audio::AudioRing;

const DRIFT_TAU_SECONDS: f64 = 4.0;
const DRIFT_DEADBAND_MS: f64 = 4.0;
const DRIFT_RELEASE_MS: f64 = 1.0;
const DRIFT_CORRECTION_TAU_SECONDS: f64 = 8.0;
const DRIFT_MAX_RATE_ADJUST: f64 = 0.001; // +/- 1000 ppm (~1.7 cents, inaudible)
const DRIFT_SNAP_FRAC_EPSILON: f64 = 0.002;
const HARD_RESYNC_MS: f64 = 500.0;
const CROSSFADE_SAMPLES: usize = 240; // 5 ms at 48 kHz

#[derive(Debug, Clone, Copy)]
enum Cursor {
    /// Waiting for audio in the ring to reach our stream timeline.
    Unanchored,
    /// Audio started after `start_ms`; emit `remaining` output zeros, then start
    /// reading continuously from absolute ring index `target_index`.
    LeadingSilence { remaining: usize, target_index: u64 },
    /// Actively reading from absolute ring sample position `index + frac` (`0 <= frac < 1`).
    Active { index: u64, frac: f64 },
}

pub(crate) struct AudioStream {
    output_rate: u32,
    align: usize,
    ring_rate: u32,
    cursor: Cursor,
    smoothed_error: f64,
    adjusting: bool,
    last_sample: f32,
    crossfade: Option<(f32, usize)>,
}

impl AudioStream {
    pub(crate) fn new(output_rate: u32, align: usize) -> Self {
        Self {
            output_rate: output_rate.max(1),
            align: align.max(1),
            ring_rate: 0,
            cursor: Cursor::Unanchored,
            smoothed_error: 0.0,
            adjusting: false,
            last_sample: 0.0,
            crossfade: None,
        }
    }

    /// Append up to `max_samples` (rounded down to a multiple of `self.align` unless
    /// `finalizing` is true) continuous output samples into `out`, returning the
    /// number of samples appended.
    pub(crate) fn read(
        &mut self,
        ring: &AudioRing,
        start_ms: f64,
        emitted: u64,
        max_samples: usize,
        finalizing: bool,
        out: &mut Vec<f32>,
    ) -> usize {
        let align = self.align;
        let max_samples = if finalizing {
            max_samples
        } else {
            max_samples / align * align
        };
        if max_samples == 0 || !start_ms.is_finite() {
            return 0;
        }
        if self.ring_rate != ring.sample_rate() {
            if !matches!(self.cursor, Cursor::Unanchored) && self.last_sample != 0.0 {
                self.crossfade = Some((self.last_sample, 0));
            }
            self.ring_rate = ring.sample_rate();
            self.cursor = Cursor::Unanchored;
            self.smoothed_error = 0.0;
            self.adjusting = false;
        }

        let start_len = out.len();
        if matches!(self.cursor, Cursor::Unanchored) && !self.anchor(ring, start_ms, emitted) {
            if finalizing {
                out.extend(std::iter::repeat_n(0.0, max_samples));
                self.apply_crossfade(&mut out[start_len..]);
                self.last_sample = out.last().copied().unwrap_or(0.0);
                return max_samples;
            }
            return 0;
        }

        match self.cursor {
            Cursor::Unanchored => 0,
            Cursor::LeadingSilence {
                mut remaining,
                mut target_index,
            } => {
                if ring.first_index() > target_index {
                    let skipped = ring.first_index() - target_index;
                    let extra_out = (skipped as f64 * f64::from(self.output_rate)
                        / f64::from(ring.sample_rate()))
                    .round() as usize;
                    remaining = remaining.saturating_add(extra_out);
                    target_index = ring.first_index();
                }
                let avail_after = self.ring_output_available(ring, target_index, 0.0, finalizing);
                let total_avail = remaining.saturating_add(avail_after);
                let count = if finalizing {
                    max_samples
                } else {
                    total_avail.min(max_samples) / align * align
                };
                if count == 0 {
                    self.cursor = Cursor::LeadingSilence {
                        remaining,
                        target_index,
                    };
                    return 0;
                }
                let zeros = remaining.min(count);
                out.extend(std::iter::repeat_n(0.0, zeros));
                self.apply_crossfade(&mut out[start_len..start_len + zeros]);
                let rem_after = remaining - zeros;
                if rem_after > 0 {
                    self.cursor = Cursor::LeadingSilence {
                        remaining: rem_after,
                        target_index,
                    };
                    self.last_sample = out.last().copied().unwrap_or(0.0);
                    return zeros;
                }
                self.cursor = Cursor::Active {
                    index: target_index,
                    frac: 0.0,
                };
                if count > zeros {
                    self.read_active(
                        ring,
                        start_ms,
                        emitted + zeros as u64,
                        count - zeros,
                        finalizing,
                        1,
                        out,
                    );
                } else {
                    self.last_sample = out.last().copied().unwrap_or(0.0);
                }
                out.len() - start_len
            }
            Cursor::Active { .. } => {
                self.read_active(ring, start_ms, emitted, max_samples, finalizing, align, out)
            }
        }
    }

    fn anchor(&mut self, ring: &AudioRing, start_ms: f64, emitted: u64) -> bool {
        if ring.is_empty() {
            return false;
        }
        let begin_ms = start_ms + emitted as f64 * 1000.0 / f64::from(self.output_rate);
        let Some(end_ms) = ring.end_ms() else {
            return false;
        };
        if end_ms <= begin_ms {
            return false;
        }
        let Some(target) = ring.sample_index_at(begin_ms) else {
            return false;
        };
        let first = ring.first_index() as f64;
        if target < first {
            let leading = ((first - target) * f64::from(self.output_rate)
                / f64::from(ring.sample_rate()))
            .round() as usize;
            if leading > 0 {
                self.cursor = Cursor::LeadingSilence {
                    remaining: leading,
                    target_index: ring.first_index(),
                };
            } else {
                self.cursor = Cursor::Active {
                    index: ring.first_index(),
                    frac: 0.0,
                };
            }
            return true;
        }
        if target >= ring.end_index() as f64 {
            return false;
        }
        if ring.sample_rate() == self.output_rate {
            let index = (target.round() as u64).clamp(ring.first_index(), ring.end_index());
            self.cursor = Cursor::Active { index, frac: 0.0 };
        } else {
            let index = (target.floor() as u64).clamp(ring.first_index(), ring.end_index());
            let frac = (target - index as f64).clamp(0.0, 1.0 - 1e-12);
            self.cursor = Cursor::Active { index, frac };
        }
        true
    }

    fn ring_output_available(
        &self,
        ring: &AudioRing,
        index: u64,
        frac: f64,
        finalizing: bool,
    ) -> usize {
        if finalizing {
            return usize::MAX;
        }
        let step = f64::from(ring.sample_rate()) / f64::from(self.output_rate);
        let exact = (step - 1.0).abs() == 0.0 && frac == 0.0;
        let span = ring.end_index().saturating_sub(index);
        if exact {
            span as usize
        } else {
            interpolated_available(span, frac, step)
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn read_active(
        &mut self,
        ring: &AudioRing,
        start_ms: f64,
        emitted: u64,
        max_samples: usize,
        finalizing: bool,
        align: usize,
        out: &mut Vec<f32>,
    ) -> usize {
        let Cursor::Active {
            mut index,
            mut frac,
        } = self.cursor
        else {
            return 0;
        };

        let ring_rate = f64::from(ring.sample_rate());
        let out_rate = f64::from(self.output_rate);
        let nominal_step = ring_rate / out_rate;
        let begin_ms = start_ms + emitted as f64 * 1000.0 / out_rate;

        // If the ring cleared or wrapped past our read cursor, or wall time jumped
        // discontinuously by more than HARD_RESYNC_MS, re-anchor with a short fade.
        let overrun = index < ring.first_index();
        let mut raw_error = ring
            .sample_index_at(begin_ms)
            .map(|expected| expected - (index as f64 + frac));
        let hard_jump = raw_error.is_some_and(|e| e.abs() > HARD_RESYNC_MS * ring_rate / 1000.0);
        if overrun || hard_jump {
            if self.last_sample != 0.0 {
                self.crossfade = Some((self.last_sample, 0));
            }
            self.cursor = Cursor::Unanchored;
            self.smoothed_error = 0.0;
            self.adjusting = false;
            return self.read(ring, start_ms, emitted, max_samples, finalizing, out);
        }

        let deadband = DRIFT_DEADBAND_MS * ring_rate / 1000.0;
        let release = DRIFT_RELEASE_MS * ring_rate / 1000.0;
        if !self.adjusting && self.smoothed_error.abs() > deadband {
            self.adjusting = true;
        }
        let step = if self.adjusting {
            let adj = (self.smoothed_error / (DRIFT_CORRECTION_TAU_SECONDS * ring_rate))
                .clamp(-DRIFT_MAX_RATE_ADJUST, DRIFT_MAX_RATE_ADJUST);
            nominal_step * (1.0 + adj)
        } else {
            nominal_step
        };

        let exact_passthrough = (step - 1.0).abs() == 0.0 && frac == 0.0;
        let count = if finalizing {
            max_samples
        } else {
            let span = ring.end_index().saturating_sub(index);
            let avail = if exact_passthrough {
                span as usize
            } else {
                interpolated_available(span, frac, step)
            };
            avail.min(max_samples) / align * align
        };
        if count == 0 {
            return 0;
        }

        let start_len = out.len();
        out.reserve(count);
        if exact_passthrough {
            if index < ring.end_index() {
                ring.copy_range(index, count, out);
            }
            let got = out.len() - start_len;
            index += got as u64;
            if got < count {
                out.extend(std::iter::repeat_n(0.0, count - got));
            }
        } else {
            let end_index = ring.end_index();
            for k in 0..count {
                let offset = frac + k as f64 * step;
                let whole = offset.floor() as u64;
                let i = index + whole;
                let sample = if i >= end_index {
                    0.0
                } else {
                    let t = offset.fract() as f32;
                    let y1 = ring.sample_at(i).unwrap_or(0.0);
                    let y0 = i
                        .checked_sub(1)
                        .and_then(|p| ring.sample_at(p))
                        .unwrap_or(y1);
                    let y2 = ring.sample_at(i + 1).unwrap_or(y1);
                    let y3 = ring.sample_at(i + 2).unwrap_or(y2);
                    catmull_rom(y0, y1, y2, y3, t)
                };
                out.push(sample);
            }
            let next_offset = frac + count as f64 * step;
            let advance = next_offset.floor() as u64;
            index += advance;
            frac = next_offset - advance as f64;
            if index > end_index {
                index = end_index;
                frac = 0.0;
            }
        }

        self.apply_crossfade(&mut out[start_len..]);
        self.last_sample = out.last().copied().unwrap_or(0.0);

        if let Some(err) = raw_error.take() {
            let dt = count as f64 / out_rate;
            let alpha = dt / (DRIFT_TAU_SECONDS + dt);
            self.smoothed_error += alpha * (err - self.smoothed_error);
        }
        if self.adjusting && self.smoothed_error.abs() < release {
            self.adjusting = false;
            if (nominal_step - 1.0).abs() == 0.0 {
                if frac < DRIFT_SNAP_FRAC_EPSILON {
                    frac = 0.0;
                } else if frac > 1.0 - DRIFT_SNAP_FRAC_EPSILON {
                    index += 1;
                    frac = 0.0;
                }
            }
        }

        self.cursor = Cursor::Active { index, frac };
        count
    }

    fn apply_crossfade(&mut self, samples: &mut [f32]) {
        let Some((from, mut done)) = self.crossfade else {
            return;
        };
        let remaining = CROSSFADE_SAMPLES.saturating_sub(done);
        let n = remaining.min(samples.len());
        for (i, sample) in samples[..n].iter_mut().enumerate() {
            let alpha = (done + i + 1) as f32 / (CROSSFADE_SAMPLES + 1) as f32;
            *sample = from * (1.0 - alpha) + *sample * alpha;
        }
        done += n;
        self.crossfade = (done < CROSSFADE_SAMPLES).then_some((from, done));
    }
}

/// Number of output samples readable with full 4-point Catmull-Rom lookahead (`i + 2 < end`)
/// and without advancing `index` past `end`.
fn interpolated_available(span: u64, frac: f64, step: f64) -> usize {
    if span <= 2 || step <= 0.0 {
        return 0;
    }
    let lookahead_limit = (span - 2) as f64 - frac;
    if lookahead_limit <= 0.0 {
        return 0;
    }
    let by_lookahead = ((lookahead_limit - 1e-9) / step).floor();
    let by_lookahead = if by_lookahead < 0.0 {
        0
    } else {
        by_lookahead as usize + 1
    };
    let by_advance = ((span as f64 - frac) / step).floor().max(0.0) as usize;
    by_lookahead.min(by_advance)
}

#[inline]
fn catmull_rom(y0: f32, y1: f32, y2: f32, y3: f32, t: f32) -> f32 {
    let t2 = t * t;
    let t3 = t2 * t;
    0.5 * ((2.0 * y1)
        + (-y0 + y2) * t
        + (2.0 * y0 - 5.0 * y1 + 4.0 * y2 - y3) * t2
        + (-y0 + 3.0 * y1 - 3.0 * y2 + y3) * t3)
}

#[cfg(test)]
mod tests {
    use super::*;

    const RATE: u32 = 48_000;

    fn sine_chunk(start_sample: usize, len: usize, freq: f64, rate: u32) -> Vec<f32> {
        (start_sample..start_sample + len)
            .map(|i| {
                (0.5 * (std::f64::consts::TAU * freq * i as f64 / f64::from(rate)).sin()) as f32
            })
            .collect()
    }

    fn max_impulse(samples: &[f32]) -> f32 {
        samples
            .windows(3)
            .map(|w| (w[1] - 0.5 * (w[0] + w[2])).abs())
            .fold(0.0_f32, f32::max)
    }

    #[test]
    fn ring_overrun_and_clock_step_resync_without_hard_pop() {
        let mut ring = AudioRing::new(RATE, 2.0);
        let t0 = 10_000.0;
        ring.push(t0, RATE, &sine_chunk(0, RATE as usize, 440.0, RATE));
        let mut stream = AudioStream::new(RATE, 1024);
        let mut output = Vec::new();
        let got = stream.read(&ring, t0, 0, 1024, false, &mut output);
        assert_eq!(got, 1024);

        // Simulate a massive gap (> ring capacity) that clears the ring and resumes mid-wave.
        let t_later = t0 + 10_000.0;
        ring.push(t_later, RATE, &vec![0.5; RATE as usize]);
        let emitted = (10.0 * f64::from(RATE)) as u64;
        let before_len = output.len();
        let got = stream.read(&ring, t0, emitted, 1024, false, &mut output);
        assert_eq!(got, 1024);
        // Crossfade over CROSSFADE_SAMPLES prevents an instantaneous step pop at the splice.
        let splice_jump = (output[before_len] - output[before_len - 1]).abs();
        assert!(splice_jump < 0.01, "hard resync jumped by {splice_jump}");
        assert!((output.last().copied().unwrap() - 0.5).abs() < 1e-4);
    }

    #[test]
    fn finalizing_pads_uncaptured_tail_to_requested_length() {
        let mut ring = AudioRing::new(RATE, 10.0);
        let t0 = 1_000.0;
        ring.push(t0, RATE, &vec![0.25; 500]);
        let mut stream = AudioStream::new(RATE, 1);
        let mut output = Vec::new();
        let got = stream.read(&ring, t0, 0, 1000, true, &mut output);
        assert_eq!(got, 1000);
        assert!(output[..500].iter().all(|&s| s == 0.25));
        assert!(output[500..].iter().all(|&s| s == 0.0));
    }

    #[test]
    fn half_sample_phase_and_packet_jitter_produce_zero_pops_across_1024_chunks() {
        let mut ring = AudioRing::new(RATE, 30.0);
        let t0 = 1_797_486_000_000.0;
        // Deterministic pseudo-random jitter up to +/- 0.4 ms (+/- 19 samples) per 10 ms packet.
        let mut seed = 0x1234_5678_9abc_def0_u64;
        for chunk in 0..1000 {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
            let u = ((seed >> 33) as f64 / (1u64 << 31) as f64) * 2.0 - 1.0;
            let jitter_ms = u * 0.4;
            let idx0 = chunk * 480;
            let wall = t0 + idx0 as f64 * 1000.0 / f64::from(RATE) + jitter_ms;
            ring.push(wall, RATE, &sine_chunk(idx0, 480, 440.0, RATE));
        }

        // Test both integer-aligned and worst-case half-sample phase offsets.
        for phase in [0.0, 0.25, 0.5, 0.75] {
            let start_ms = t0 + (100.0 + phase) * 1000.0 / f64::from(RATE);
            let mut stream = AudioStream::new(RATE, 1024);
            let mut output = Vec::new();
            let mut emitted = 0u64;
            let mut chunk_idx = 0usize;
            while emitted + 2048 < 450_000 {
                let want = if chunk_idx.is_multiple_of(2) {
                    1024
                } else {
                    2048
                };
                let got = stream.read(&ring, start_ms, emitted, want, false, &mut output);
                assert_eq!(got, want);
                emitted += got as u64;
                chunk_idx += 1;
            }
            // A pure 440 Hz sine at 48 kHz (amp 0.5) has max second difference
            // 0.5 * (2*pi*440/48000)^2 ~= 0.00166. Any inserted 0 or dropped sample
            // would jump > 0.03–0.5.
            let imp = max_impulse(&output);
            assert!(
                imp < 0.003,
                "phase={phase}: unexpected click/discontinuity (max impulse={imp})"
            );
        }
    }

    #[test]
    fn hardware_clock_drift_stays_click_free_and_tracks_sync() {
        for drift_ppm in [-150.0_f64, 150.0_f64] {
            let mut ring = AudioRing::new(RATE, 300.0);
            let t0 = 1_797_486_000_000.0;
            let mut stream = AudioStream::new(RATE, 1024);
            let mut output = Vec::new();
            let mut emitted = 0u64;
            // Simulate 90 seconds of live capture with +/- 150 ppm crystal mismatch.
            for packet in 0..9000 {
                let idx0 = packet * 480;
                let wall = t0 + idx0 as f64 * 1000.0 / f64::from(RATE) * (1.0 + drift_ppm * 1e-6);
                ring.push(wall, RATE, &sine_chunk(idx0, 480, 440.0, RATE));
                let elapsed_s = (packet + 1) as f64 * 0.01;
                let target = (elapsed_s * f64::from(RATE)) as u64;
                let max_count = target.saturating_sub(emitted) as usize;
                let got = stream.read(&ring, t0, emitted, max_count, false, &mut output);
                emitted += got as u64;
            }
            assert!(emitted > 88 * u64::from(RATE), "drift={drift_ppm}ppm stalled at {emitted}");
            let (worst_k, imp) = output
                .windows(3)
                .enumerate()
                .map(|(k, w)| (k + 1, (w[1] - 0.5 * (w[0] + w[2])).abs()))
                .max_by(|a, b| a.1.total_cmp(&b.1))
                .unwrap();
            assert!(
                imp < 0.005,
                "drift={drift_ppm}ppm produced a pop at k={worst_k} (mod1024={}) (max impulse={imp}): {:?}",
                worst_k % 1024,
                &output[worst_k.saturating_sub(4)..(worst_k + 5).min(output.len())]
            );
            // Verify A/V sync stayed tightly bounded (well below 10 ms instead of 13.5 ms uncorrected).
            let expected_end = ring
                .sample_index_at(t0 + emitted as f64 * 1000.0 / f64::from(RATE))
                .unwrap();
            let Cursor::Active { index, frac } = stream.cursor else {
                panic!("expected active cursor");
            };
            let sync_err_ms = (expected_end - (index as f64 + frac)).abs() * 1000.0 / f64::from(RATE);
            assert!(
                sync_err_ms < 6.0,
                "drift={drift_ppm}ppm drifted out of sync: {sync_err_ms:.2} ms"
            );
        }
    }

    #[test]
    fn leading_silence_before_first_audio_transitions_cleanly() {
        let mut ring = AudioRing::new(RATE, 10.0);
        let start_ms = 1_000.0;
        // Audio begins 50 ms (2400 samples) after start_ms.
        ring.push(start_ms + 50.0, RATE, &vec![0.25; 4800]);
        let mut stream = AudioStream::new(RATE, 1024);
        let mut output = Vec::new();
        let mut emitted = 0u64;
        while emitted < 6144 {
            let got = stream.read(&ring, start_ms, emitted, 1024, false, &mut output);
            assert_eq!(got, 1024);
            emitted += got as u64;
        }
        assert!(output[..2400].iter().all(|&s| s == 0.0));
        assert!(output[2400..].iter().all(|&s| s == 0.25));
    }

    #[test]
    fn non_48k_ring_resamples_smoothly_across_checkpoints() {
        let mut ring = AudioRing::new(44_100, 10.0);
        let t0 = 10_000.0;
        ring.push(t0, 44_100, &sine_chunk(0, 44_100 * 4, 440.0, 44_100));
        let mut stream = AudioStream::new(RATE, 1);
        let mut output = Vec::new();
        for sec in 0..3 {
            let got = stream.read(
                &ring,
                t0,
                sec * u64::from(RATE),
                RATE as usize,
                false,
                &mut output,
            );
            assert_eq!(got, RATE as usize);
        }
        let imp = max_impulse(&output);
        assert!(imp < 0.005, "44.1k->48k resample produced a pop: {imp}");
    }
}
