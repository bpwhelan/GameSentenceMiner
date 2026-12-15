// SPDX-License-Identifier: GPL-3.0-or-later
//! Integer character cells, ported from eval/charbox.py at VOCR revision
//! 205f47ec4e56ca87c00e7dba0a61c9aaec726707. Recognition uses PITCH | INK.
use serde::Serialize;

#[derive(Debug, Serialize)]
pub struct Character {
    pub cls: i64,
    pub f0: usize,
    pub f1: usize,
    pub c: i64,
    pub x0: i64,
    pub x1: i64,
    pub i0: i64,
    pub i1: i64,
}
fn rounded(a: i64, b: i64) -> i64 {
    if a >= 0 {
        (a + b / 2) / b
    } else {
        -((-a + b / 2) / b)
    }
}
pub fn positions(
    best: &[i64],
    w: i64,
    h: i64,
    nw: i64,
    profile: &[i64],
    fast_vocab: Option<&[String]>,
) -> Vec<Character> {
    let mut spans: Vec<(i64, usize, usize)> = vec![];
    let mut last = 0;
    for (frame, &class) in best.iter().enumerate() {
        if class != 0 && class != last {
            spans.push((class, frame, frame));
        } else if class != 0 {
            spans.last_mut().unwrap().2 = frame;
        }
        last = class;
    }
    spans.truncate(256);
    let n = spans.len() as i64;
    if n == 0 || w <= 0 || h <= 0 || nw <= 0 || (fast_vocab.is_some() && w * 16 < 2 * n) {
        return vec![];
    }
    let mut centers: Vec<_> = spans
        .iter()
        .map(|s| rounded(16 * (8 * s.1 as i64 + 4) * w, nw).clamp(0, w * 16))
        .collect();
    let mut distances: Vec<_> = centers.windows(2).map(|p| p[1] - p[0]).collect();
    distances.sort_unstable();
    let mut pitch = if distances.is_empty() {
        h * 16
    } else {
        distances[(distances.len() - 1) / 2]
    };
    if pitch <= 0 {
        pitch = h * 16;
    }
    if n >= 4 && distances.iter().all(|d| (d - pitch).abs() * 4 <= pitch) {
        let sk = n * (n - 1) / 2;
        let skk = (n - 1) * n * (2 * n - 1) / 6;
        let sc = centers.iter().sum::<i64>();
        let skc = centers
            .iter()
            .enumerate()
            .map(|(k, c)| k as i64 * c)
            .sum::<i64>();
        let denominator = n * skk - sk * sk;
        let p = n * skc - sk * sc;
        let a = sc * skk - sk * skc;
        centers = (0..n)
            .map(|k| rounded(a + k * p, denominator).clamp(0, w * 16))
            .collect();
        pitch = rounded(p, denominator).max(1);
    }
    let cuts: Vec<_> = centers
        .windows(2)
        .map(|v| rounded(v[0] + v[1], 2))
        .collect();
    let mut output: Vec<_> = spans
        .iter()
        .enumerate()
        .map(|(i, &(cls, f0, f1))| {
            let x0 = if i == 0 {
                (centers[0] - pitch / 2).max(0)
            } else {
                cuts[i - 1]
            };
            let x1 = if i + 1 == spans.len() {
                (centers[i] + pitch / 2).min(w * 16)
            } else {
                cuts[i]
            }
            .max(x0);
            Character {
                cls,
                f0,
                f1,
                c: centers[i],
                x0,
                x1,
                i0: x0,
                i1: x1,
            }
        })
        .collect();
    let peak = profile.iter().copied().max().unwrap_or(0);
    let has_ink = profile.len() == w as usize && peak > 0;
    if has_ink {
        ink_cuts(&mut output, profile);
    }
    if let Some(vocab) = fast_vocab {
        calibrate_fast(&mut output, vocab, w, h, nw);
    } else if has_ink {
        tighten(&mut output, profile, w, peak);
    }
    output
}
fn ink_cuts(output: &mut [Character], profile: &[i64]) {
    for i in 0..output.len().saturating_sub(1) {
        let a = (output[i].c + 15) / 16;
        let b = output[i + 1].c / 16;
        if b - a < 1 {
            continue;
        }
        let minimum = profile[a as usize..b as usize]
            .iter()
            .copied()
            .min()
            .unwrap();
        let (mut best_len, mut best_start, mut run_start) = (0, a, None);
        for x in a..=b {
            let on = x < b && profile[x as usize] == minimum;
            if on && run_start.is_none() {
                run_start = Some(x);
            }
            if !on
                && let Some(start) = run_start.take()
                && x - start > best_len
            {
                best_len = x - start;
                best_start = start;
            }
        }
        let cut = best_start * 16 + best_len * 8;
        output[i].x1 = cut;
        output[i + 1].x0 = cut;
    }
}

// VOCR6-L fast calibration from rtr46/meikipop 91734954, mida_vocr6/vocr_onnx.py.
// Offsets are in sixteenths of a pixel at the recognizer's 32 px input height.
const CLOSE_OFFSET: i64 = 183;
const SMALL_KANA: &str =
    "ぁぃぅぇぉっゃゅょゎゕゖァィゥェォッャュョヮヵヶㇰㇱㇲㇳㇴㇵㇶㇷㇸㇹㇺㇻㇼㇽㇾㇿ";
fn fast_offset(text: &str) -> i64 {
    let mut chars = text.chars();
    let (Some(c), None) = (chars.next(), chars.next()) else {
        return 0;
    };
    match c {
        _ if "、。，．」』）】〉》〕｝］〙〗”’".contains(c) => CLOSE_OFFSET,
        _ if "「『（【〈《〔｛［〘〖“‘".contains(c) => 4,
        '…' | '‥' | '・' => 38,
        _ if SMALL_KANA.contains(c) => 7,
        _ if "ー―─～〜－".contains(c) => -4,
        _ if "！？♪☆★♥♡※".contains(c) => 44,
        _ if c.is_ascii() || ('｡'..='ﾟ').contains(&c) => 8,
        _ => 0,
    }
}

fn calibrate_fast(cells: &mut [Character], vocab: &[String], w: i64, h: i64, nw: i64) {
    let (width, em, n) = (w * 16, h * 16, cells.len() as i64);
    let mut centers: Vec<i64> = Vec::with_capacity(cells.len());
    let mut after_close = false;
    for cell in cells.iter() {
        // Use the entire CTC run. Each frame advances eight input pixels.
        let mid = 64 * (cell.f0 + cell.f1 + 1) as i64;
        let offset = fast_offset(&vocab[cell.cls as usize]);
        let c = rounded((mid - 107 + offset) * w, nw).clamp(0, width);
        // Half-width closing punctuation needs less of the full-width offset.
        if after_close && let Some(prev) = centers.last_mut() {
            let gap = c - *prev;
            *prev -= ((7 * em / 8 - gap) / 2).clamp(0, em / 4);
        }
        after_close = offset == CLOSE_OFFSET;
        centers.push(c);
    }
    // Reserve room for adjacent symbols even if calibration reverses two centers.
    let step = (em / 8).min(width / n);
    let mut left = step / 2;
    for (i, center) in centers.iter_mut().enumerate() {
        let right = width - step / 2 - (n - 1 - i as i64) * step;
        *center = (*center).clamp(left, right);
        left = *center + step;
    }
    // Limit the reach on either side of a glyph so spaces stay unassigned.
    let radius = 9 * em / 16;
    let mut gaps: Vec<_> = centers.windows(2).map(|p| p[1] - p[0]).collect();
    gaps.sort_unstable();
    let pitch = if gaps.is_empty() {
        em
    } else {
        gaps[(gaps.len() - 1) / 2]
    };
    let end = (pitch / 2).min(radius);
    cells[0].x0 = (centers[0] - end).max(0);
    for (i, pair) in centers.windows(2).enumerate() {
        let (a, b) = (pair[0], pair[1]);
        // Keep neighboring cells touching. Only split off whitespace when
        // there is room for at least half an extra glyph between centers.
        if b - a > 3 * em / 2 {
            cells[i].x1 = a + radius;
            cells[i + 1].x0 = b - radius;
            continue;
        }
        let mid = rounded(a + b, 2);
        // A stroke or a background seam can be the deepest valley in a glyph.
        // Only let nearby ink boundaries pull the cut away from the midpoint.
        let delta = cells[i].x1 - mid;
        let cut = if delta.abs() <= em / 4 {
            mid + rounded(5 * delta, 8)
        } else {
            mid
        }
        .clamp(a + 1, b - 1);
        cells[i].x1 = cut;
        cells[i + 1].x0 = cut;
    }
    let last = cells.len() - 1;
    cells[last].x1 = (centers[last] + end).min(width);
    for (cell, c) in cells.iter_mut().zip(centers) {
        cell.c = c;
        cell.i0 = cell.x0;
        cell.i1 = cell.x1;
    }
}
fn tighten(output: &mut [Character], profile: &[i64], w: i64, peak: i64) {
    for character in output {
        character.i0 = character.x0;
        character.i1 = character.x1;
        let a = character.x0 / 16;
        let b = w.min((character.x1 + 15) / 16);
        let mut first = None;
        let mut last = 0;
        for x in a..b {
            if profile[x as usize] > peak / 4 {
                first.get_or_insert(x);
                last = x;
            }
        }
        if let Some(first) = first {
            let i0 = character.x0.max(first * 16);
            let i1 = character.x1.min((last + 1) * 16);
            if i1 > i0 {
                character.i0 = i0;
                character.i1 = i1;
                character.c = (i0 + i1) / 2;
            }
        }
    }
}
