//! OCR-tab computation. No window, webview, Python, or asynchronous runtime access.
use crate::pipeline::{self, Recognition};
pub use gsm_ocr_frame::GrayMode;
use image::{DynamicImage, GenericImageView, GrayImage, RgbaImage};
use serde_json::Value;
use smallvec::SmallVec;
use std::borrow::Cow;
use std::hash::{BuildHasher, Hasher};
use std::sync::Arc;
use std::time::{Duration, Instant};
use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};
mod dialogue;
mod preprocessing;
mod replacements;
pub use dialogue::new_dialogue;
pub use preprocessing::{Preprocess, PreprocessingPlan, preprocess_images};

/// Cover the first pass's lines with the same 20 source-pixel margin on every side.
pub fn second_pass_crop(image: &RgbaImage, first: &Recognition) -> Option<(RgbaImage, u32, u32)> {
    let [x, y, w, h] = second_pass_bounds(image.dimensions(), first)?;
    Some((image::imageops::crop_imm(image, x, y, w, h).to_image(), x, y))
}

pub fn second_pass_bounds((width, height): (u32, u32), first: &Recognition) -> Option<[u32; 4]> {
    let mut boxes = first
        .lines
        .iter()
        .map(|line| line.bounds)
        .chain(first.detections.iter().copied());
    let [mut left, mut top, mut right, mut bottom] = boxes.next()?;
    for [x0, y0, x1, y1] in boxes {
        left = left.min(x0);
        top = top.min(y0);
        right = right.max(x1);
        bottom = bottom.max(y1);
    }
    let x = (left - 20.).max(0.) as u32;
    let y = (top - 20.).max(0.) as u32;
    let r = (right + 20.).ceil().min(width as f64) as u32;
    let b = (bottom + 20.).ceil().min(height as f64) as u32;
    (r > x && b > y).then(|| [x, y, r - x, b - y])
}

pub fn number(settings: &Value, key: &str, default: f64) -> f64 {
    settings[key]
        .as_f64()
        .filter(|x| x.is_finite())
        .unwrap_or(default)
}
pub fn flag(settings: &Value, key: &str, default: bool) -> bool {
    settings[key].as_bool().unwrap_or(default)
}
fn normalized_chars(text: &str) -> impl Iterator<Item = char> + '_ {
    text.nfkc()
        .filter(|c| c.is_alphanumeric() || is_combining_mark(*c))
}
pub fn normalize(text: &str) -> String {
    normalized_chars(text).collect()
}
/// RapidFuzz's normalized indel similarity, using Unicode scalar values.
pub fn ratio(a: &str, b: &str) -> f64 {
    if a == b {
        return 100.;
    }
    if a.is_empty() || b.is_empty() {
        return 0.;
    }
    let (na, nb) = (a.chars().count(), b.chars().count());
    let shared = if na >= nb {
        crate::text_matching::lcs_len(a, b, nb)
    } else {
        crate::text_matching::lcs_len(b, a, na)
    };
    200. * shared as f64 / (na + nb) as f64
}

fn prefix(text: &str, count: usize) -> &str {
    text.char_indices()
        .nth(count)
        .map_or(text, |(end, _)| &text[..end])
}

fn flat_duplicate(a: &str, b: &str, s: &Value) -> bool {
    let threshold = number(s, "duplicate_similarity_threshold", 80.);
    let score = ratio(a, b);
    if score >= threshold {
        return true;
    }
    let (na, nb) = (a.chars().count(), b.chars().count());
    let (short, long, n, m) = if na <= nb {
        (a, b, na, nb)
    } else {
        (b, a, nb, na)
    };
    if n == m
        || threshold < number(s, "truncation_compare_threshold_min", 70.)
        || n < number(s, "truncation_min_length", 8.) as usize
        || n as f64 / (m.max(1) as f64) < number(s, "truncation_min_ratio_percent", 25.) / 100.
        || (threshold >= number(s, "truncation_strict_threshold_min", 75.)
            && score < threshold - number(s, "truncation_similarity_margin", 15.))
    {
        return false;
    }
    ratio(short, prefix(long, n)) >= threshold
        || ratio(short, &long[prefix(long, m - n).len()..]) >= threshold
}
/// A mark on a short label can miss the per-box threshold. Use the surrounding
/// text as evidence only when every base character still agrees in order.
fn matches_with_diacritic_noise(previous: &str, incoming: &[String], threshold: f64) -> bool {
    let base_chars = |ch: char| ch.nfd().filter(|c| !is_combining_mark(*c));
    let mut previous = previous.chars();
    let mut exact = 0usize;
    let mut total = 0usize;
    for ch in incoming.iter().flat_map(|line| line.chars()) {
        let Some(prior) = previous.next() else {
            return false;
        };
        if ch == prior {
            exact += 1;
        } else if !base_chars(ch).eq(base_chars(prior)) {
            return false;
        }
        total += 1;
    }
    previous.next().is_none() && 100. * exact as f64 >= threshold * total as f64
}
/// Preserve the chunk API for callers that only need a yes/no decision.
pub fn duplicate(previous: &[String], incoming: &[String], s: &Value) -> bool {
    new_dialogue(&previous.join("\n"), &incoming.join("\n"), s).is_none()
}

/// Every incoming chunk must be explained by the previous screen.
fn duplicate_chunks(previous: &[String], flat: &str, incoming: &[String], s: &Value) -> bool {
    incoming.iter().all(|line| {
        if flat.contains(line) || previous.iter().any(|p| flat_duplicate(p, line, s)) {
            return true;
        }
        let n = line.chars().count();
        if n < number(s, "subset_chunk_min_length", 5.) as usize {
            return false;
        }
        let minimum = if n <= number(s, "matching_block_short_chunk_char_limit", 4.) as usize {
            number(s, "matching_block_small_chunk_min_size", 1.)
        } else {
            number(s, "matching_block_default_min_size", 2.)
        };
        let metrics = crate::text_matching::match_metrics(flat, line, minimum.max(1.) as usize);
        let coverage = ((number(s, "duplicate_similarity_threshold", 80.)
            - number(s, "subset_coverage_threshold_offset", 5.))
            / 100.)
            .min(number(s, "subset_coverage_ceiling_percent", 95.) / 100.)
            .max(number(s, "subset_coverage_floor_percent", 80.) / 100.);
        metrics.covered as f64 / n as f64 >= coverage
            && metrics.longest
                >= (number(s, "subset_longest_block_min_chars", 2.) as usize)
                    .max(n / number(s, "subset_longest_block_divisor", 4.).max(1.) as usize)
    }) || matches_with_diacritic_noise(
        flat,
        incoming,
        number(s, "duplicate_similarity_threshold", 80.),
    )
}

#[derive(Default)]
pub struct Stability {
    pending: String,
    boxes: Vec<[f64; 4]>,
    first_seen: Option<(Instant, u128)>,
    stable: usize,
    processed: String,
}
impl Stability {
    pub fn observe(
        &mut self,
        result: &Recognition,
        capture_started: Instant,
        captured_at: u128,
        s: &Value,
    ) -> bool {
        self.observe_with_text(result, &result.text, capture_started, captured_at, s)
    }

    /// Detector passes supply a pixel fingerprint while retaining the original
    /// recognition (including words and model metadata) for the second pass.
    pub fn observe_with_text(
        &mut self,
        result: &Recognition,
        identity: &str,
        capture_started: Instant,
        captured_at: u128,
        s: &Value,
    ) -> bool {
        let text = normalize(identity);
        let boxes: Vec<_> = if result.detections.is_empty() {
            result.lines.iter().map(|l| l.bounds).collect()
        } else {
            result.detections.clone()
        };
        if text.is_empty() && boxes.is_empty() {
            *self = Self::default();
            return false;
        }
        let detector = text.is_empty();
        let same_boxes = !boxes.is_empty()
            && boxes.len() == self.boxes.len()
            && boxes
                .iter()
                .zip(&self.boxes)
                .all(|(a, b)| a.iter().zip(b).all(|(a, b)| (a - b).abs() <= 3.));
        let growing = !self.pending.is_empty()
            && text.len() > self.pending.len()
            && text.starts_with(&self.pending);
        let same = if detector {
            same_boxes
        } else {
            let a = self.pending.chars().count();
            let b = text.chars().count();
            // One or two more glyphs on a long line can easily score above
            // 90%. A moving end still needs another observation to settle.
            text == self.pending
                || (!self.pending.is_empty()
                    && !growing
                    && !self.pending.starts_with(&text)
                    && a.abs_diff(b) <= 2.max(a.max(b) / 10)
                    && crate::text_matching::match_metrics(&self.pending, &text, 1).matched as f64
                        * 200.
                        / (a + b).max(1) as f64
                        >= number(s, "duplicate_similarity_threshold", 80.).max(90.))
        };
        if same {
            self.stable += 1;
        } else {
            let n = self.pending.chars().count().min(text.chars().count());
            if self.pending.is_empty()
                || self.pending == self.processed
                || (!same_boxes
                    && (n == 0
                        || ratio(prefix(&self.pending, n), prefix(&text, n))
                            < number(s, "evolving_prefix_similarity_threshold", 85.)))
            {
                self.first_seen = Some((capture_started, captured_at));
            }
            self.stable = 1;
        }
        self.pending = text;
        self.boxes = boxes;
        let identity = if detector {
            Cow::Owned(format!("{:?}", self.boxes))
        } else {
            Cow::Borrowed(self.pending.as_str())
        };
        if identity == self.processed {
            return false;
        }
        if flag(s, "text_appears_instantly", false)
            || flag(s, "force_stable", false)
            || self.stable >= 2
            // The noise deadline should not split a slow typewriter page
            // while each observation is still extending the previous one.
            || (!growing
                && self.first_seen.is_some_and(|(first, _)| {
                    capture_started.duration_since(first) >= Duration::from_secs(4)
                }))
        {
            self.processed = identity.into_owned();
            return true;
        }
        false
    }
    pub fn first_seen_at(&self) -> Option<u128> {
        self.first_seen.map(|(_, captured_at)| captured_at)
    }
    pub fn retry(&mut self) {
        self.processed.clear();
    }
    pub fn pending(&self) -> bool {
        !self.pending.is_empty() && self.pending != self.processed
    }
}

#[inline]
fn mix64(mut h: u64, v: u64) -> u64 {
    h ^= v.wrapping_mul(0x9e37_79b9_7f4a_7c15);
    h = h.rotate_left(27).wrapping_mul(0x517c_c1b7_2722_0a95);
    h
}

// These fingerprints only live for one OCR session. Use the same seed for
// consecutive frames and process wide spans in parallel inside foldhash.
fn pixel_hasher((w, h): (u32, u32)) -> impl Hasher {
    foldhash::quality::FixedState::with_seed((u64::from(w) << 32) | u64::from(h)).build_hasher()
}

pub fn fast_image_hash(dimensions: (u32, u32), pixels: &[u8]) -> u64 {
    let mut hash = pixel_hasher(dimensions);
    hash.write_usize(pixels.len());
    hash.write(pixels);
    hash.finish()
}

/// Fast pixel fingerprint over detected text regions (step 3x3).
pub fn fast_fingerprint(image: &DynamicImage, boxes: &[[f64; 4]]) -> u64 {
    let (w, h_img) = image.dimensions();
    let (raw, bpp) = match image {
        DynamicImage::ImageLuma8(g) => (g.as_raw().as_slice(), 1usize),
        DynamicImage::ImageRgba8(c) => (c.as_raw().as_slice(), 4usize),
        _ => {
            let mut h = 0xcbf2_9ce4_8422_2325u64;
            for b in boxes {
                for y in (b[1].max(0.) as u32..(b[3] as u32).min(h_img)).step_by(3) {
                    for x in (b[0].max(0.) as u32..(b[2] as u32).min(w)).step_by(3) {
                        let px = image.get_pixel(x, y).0;
                        h = mix64(h, u32::from_le_bytes(px) as u64);
                    }
                }
            }
            return h ^ (h >> 33);
        }
    };
    let mut hash = 0xcbf2_9ce4_8422_2325u64;
    let row_bytes = w as usize * bpp;
    for b in boxes {
        let y0 = b[1].max(0.) as u32;
        let y1 = (b[3] as u32).min(h_img);
        let x0 = b[0].max(0.) as u32;
        let x1 = (b[2] as u32).min(w);
        for y in (y0..y1).step_by(3) {
            let row_off = y as usize * row_bytes;
            for x in (x0..x1).step_by(3) {
                let off = row_off + x as usize * bpp;
                let v = if bpp == 1 {
                    raw[off] as u64
                } else {
                    u32::from_le_bytes(raw[off..off + 4].try_into().unwrap()) as u64
                };
                hash = mix64(hash, v);
            }
        }
    }
    hash ^ (hash >> 33)
}

/// Read the saved level even when the layout has priorities switched off.
/// The old "exclusive" tier is equivalent to priority 1.
pub fn area_priority(area: &Value) -> Option<u8> {
    if area["is_excluded"] == true || area["is_secondary"] == true || area["is_black_hole"] == true
    {
        return None;
    }
    area["priority"]
        .as_f64()
        .filter(|n| n.fract() == 0. && (0.0..=255.0).contains(n))
        .map(|n| n as u8)
        .or_else(|| (area["is_exclusive"] == true).then_some(1))
        .filter(|&n| n > 0)
}

#[derive(Clone)]
pub struct Prepared {
    pub image: Arc<DynamicImage>,
    pub offset: (u32, u32),
    pub excluded: Vec<[u32; 4]>,
    pub regions: Vec<pipeline::PackedRegion>,
    priorities: Vec<([u32; 4], u8)>,
    pub black_holes: Vec<[u32; 4]>,
}

/// Resolve saved coordinates once for both the unchanged-frame check and the
/// actual crop. The reader may need the original pixels, so it lends its frame.
pub struct ScanFrame<'a> {
    image: &'a DynamicImage,
    shared: Option<&'a Arc<DynamicImage>>,
    stride: usize,
    includes: SmallVec<[[u32; 4]; 2]>,
    excludes: SmallVec<[[u32; 4]; 2]>,
    priorities: Vec<([u32; 4], u8)>,
    black_holes: Vec<[u32; 4]>,
    allow_compact: bool,
}

impl<'a> ScanFrame<'a> {
    pub fn new(
        image: &'a Arc<DynamicImage>,
        areas: &Value,
        secondary: bool,
        whole: bool,
    ) -> Option<Self> {
        let mut scan = Self::borrowed(image, areas, secondary, whole)?;
        scan.shared = Some(image);
        Some(scan)
    }

    fn borrowed(
        image: &'a DynamicImage,
        areas: &Value,
        secondary: bool,
        whole: bool,
    ) -> Option<Self> {
        let (w, h) = image.dimensions();
        if w == 0 || h == 0 {
            return None;
        }
        let stride = match image {
            DynamicImage::ImageLuma8(_) => 1,
            DynamicImage::ImageRgba8(_) => 4,
            _ => return None,
        };
        let mut includes = SmallVec::new();
        let mut excludes = SmallVec::new();
        let mut configured = false;
        let mut priorities = Vec::new();
        let mut black_holes = Vec::new();
        if !whole {
            let priority_enabled = areas["priority_enabled"] == true;
            for area in areas["rectangles"].as_array().into_iter().flatten() {
                if area["is_excluded"] != true && flag(area, "is_secondary", false) != secondary {
                    continue;
                }
                if area["is_excluded"] != true {
                    configured = true;
                }
                let Some(c) = area["coordinates"].as_array().filter(|v| v.len() == 4) else {
                    continue;
                };
                let [Some(x), Some(y), Some(width), Some(height)] =
                    std::array::from_fn(|i| c[i].as_f64().filter(|n| n.is_finite()))
                else {
                    continue;
                };
                let (sx, sy) = if areas["coordinate_system"] == "percentage" {
                    (w as f64, h as f64)
                } else {
                    (1., 1.)
                };
                let r = [
                    (x * sx).floor().clamp(0., w as f64) as u32,
                    (y * sy).floor().clamp(0., h as f64) as u32,
                    ((x + width) * sx).ceil().clamp(0., w as f64) as u32,
                    ((y + height) * sy).ceil().clamp(0., h as f64) as u32,
                ];
                if r[2] <= r[0] || r[3] <= r[1] {
                    continue;
                }
                if area["is_excluded"] == true {
                    excludes.push(r);
                } else {
                    includes.push(r);
                    if area["is_black_hole"] == true {
                        black_holes.push(r);
                    } else if priority_enabled && let Some(priority) = area_priority(area) {
                        priorities.push((r, priority));
                    }
                }
            }
        }
        if includes.is_empty() {
            if !whole && (configured || secondary) {
                return None;
            }
            includes.push([0, 0, w, h]);
        }
        Some(Self {
            image,
            shared: None,
            stride,
            includes,
            excludes,
            priorities,
            black_holes,
            allow_compact: !whole && !secondary,
        })
    }

    fn full_frame(&self) -> bool {
        self.excludes.is_empty()
            && self.includes.as_slice() == [[0, 0, self.image.width(), self.image.height()]]
    }

    fn should_pack(&self, settings: &Value) -> bool {
        if !self.allow_compact || self.includes.len() < 2 || !flag(settings, "compactBoxes", false)
        {
            return false;
        }
        // A priority area is itself one of the crops. Packing it alongside
        // another intersecting crop would give OCR two copies of the same text.
        self.priorities.iter().all(|(area, _)| {
            self.includes
                .iter()
                .filter(|other| {
                    area[0] < other[2]
                        && area[2] > other[0]
                        && area[1] < other[3]
                        && area[3] > other[1]
                })
                .nth(1)
                .is_none()
        })
    }

    pub fn preserves_pixels(&self, preprocess: Preprocess) -> bool {
        self.full_frame()
            && (preprocess == Preprocess::Original
                || (self.stride == 1 && preprocess != Preprocess::Sharpen))
    }

    /// Fingerprint every included pixel, skipping masked portions. With a
    /// full-width selection, a single contiguous read covers all of its rows.
    pub fn source_hash(&self) -> u64 {
        let (w, h) = self.image.dimensions();
        let src = self.image.as_bytes();
        if self.full_frame() {
            return fast_image_hash((w, h), src);
        }
        let mut hash = pixel_hasher((w, h));
        hash.write_usize(self.stride);
        let mut spans = SmallVec::<[(u32, u32); 4]>::new();
        for &[x, y, right, bottom] in &self.includes {
            hash.write_u64((u64::from(x) << 32) | u64::from(y));
            hash.write_u64((u64::from(right) << 32) | u64::from(bottom));
            if self.excludes.is_empty() && x == 0 && right == w {
                let pitch = w as usize * self.stride;
                hash.write(&src[y as usize * pitch..bottom as usize * pitch]);
                continue;
            }
            for row in y..bottom {
                let base = row as usize * w as usize;
                let index = |x: u32| (base + x as usize) * self.stride;
                spans.clear();
                for &[left, top, end, floor] in &self.excludes {
                    if row >= top && row < floor && end > x && left < right {
                        spans.push((left.max(x), end.min(right)));
                    }
                }
                spans.sort_unstable();
                let mut cursor = x;
                for &(left, end) in &spans {
                    if left > cursor {
                        hash.write(&src[index(cursor)..index(left)]);
                    }
                    cursor = cursor.max(end);
                }
                if cursor < right {
                    hash.write(&src[index(cursor)..index(right)]);
                }
            }
        }
        hash.finish()
    }

    pub fn prepare(self, settings: &Value, preprocess: Preprocess) -> Option<Prepared> {
        if self.full_frame() {
            let image = if self.preserves_pixels(preprocess) {
                self.shared
                    .cloned()
                    .unwrap_or_else(|| Arc::new(self.image.clone()))
            } else {
                Arc::new(preprocess.apply(self.image).into_owned())
            };
            return Some(Prepared {
                image,
                offset: (0, 0),
                excluded: self.excludes.into_vec(),
                regions: Vec::new(),
                priorities: self.priorities,
                black_holes: self.black_holes,
            });
        }
        let pack = self.should_pack(settings);
        let Self {
            image,
            stride,
            includes,
            excludes,
            priorities,
            black_holes,
            ..
        } = self;
        let w = image.width();
        let gray = preprocess.gray_mode();
        let bounds = [
            includes.iter().map(|r| r[0]).min()?,
            includes.iter().map(|r| r[1]).min()?,
            includes.iter().map(|r| r[2]).max()?,
            includes.iter().map(|r| r[3]).max()?,
        ];
        let mut size = (bounds[2] - bounds[0], bounds[3] - bounds[1]);
        let mut regions = Vec::new();
        if pack {
            let gap = number(settings, "compactBoxesGap", 12.).clamp(0., 256.) as u32;
            let mut sorted = includes.clone();
            sorted.sort_by_key(|r| (r[1], r[0]));
            let mut rows: Vec<(u32, u32, Vec<[u32; 4]>)> = Vec::new();
            for rect in sorted {
                let row = rows.last_mut().filter(|(top, bottom, _)| {
                    rect[3].min(*bottom).saturating_sub(rect[1].max(*top)) as f64
                        >= 0.4 * (rect[3] - rect[1]).min(*bottom - *top) as f64
                });
                if let Some((top, bottom, items)) = row {
                    *top = (*top).min(rect[1]);
                    *bottom = (*bottom).max(rect[3]);
                    items.push(rect);
                } else {
                    rows.push((rect[1], rect[3], vec![rect]));
                }
            }
            let (mut width, mut y) = (0, 0);
            for (_, _, mut row) in rows {
                row.sort_by_key(|r| r[0]);
                let (mut x, mut height) = (0, 0);
                for r in row {
                    let (w, h) = (r[2] - r[0], r[3] - r[1]);
                    regions.push(pipeline::PackedRegion {
                        source: r,
                        at: [x, y],
                    });
                    x += w + gap;
                    height = height.max(h);
                }
                width = width.max(x.saturating_sub(gap));
                y += height + gap;
            }
            let height = y.saturating_sub(gap);
            if width as u64 * height as u64 > 64_000_000 {
                return None;
            }
            size = (width, height);
        }
        // Copy only the selected rows. Packed areas never need a full intermediate
        // bounding box. Convert directly into the destination when capture gave us RGBA.
        let src = image.as_bytes();
        let channels = if gray.is_some() { 1 } else { stride };
        let (width, height) = size;
        let pixel_count = width as usize * height as usize;
        let mut dst = if channels == 4 && includes.len() > 1 {
            // Disjoint areas and packing gaps are opaque black.
            vec![[0, 0, 0, 255]; pixel_count].into_flattened()
        } else {
            vec![0; pixel_count * channels]
        };
        let mut copy = |[x, y, right, bottom]: [u32; 4], [dx, dy]: [u32; 2]| {
            for row in y..bottom {
                let start = (row as usize * w as usize + x as usize) * stride;
                let len = (right - x) as usize;
                let from = &src[start..start + len * stride];
                let pos = ((dy + row - y) as usize * width as usize + dx as usize) * channels;
                let to = &mut dst[pos..pos + len * channels];
                if let (4, Some(mode)) = (stride, gray) {
                    mode.write(to, from);
                } else {
                    to.copy_from_slice(from);
                }
                for &[left, top, end, base] in &excludes {
                    if row < top || row >= base || end <= x || left >= right {
                        continue;
                    }
                    let a = (left.max(x) - x) as usize * channels;
                    let b = (end.min(right) - x) as usize * channels;
                    if channels == 1 {
                        to[a..b].fill(0);
                    } else {
                        for px in to[a..b].chunks_exact_mut(4) {
                            px.copy_from_slice(&[0, 0, 0, 255]);
                        }
                    }
                }
            }
        };
        if regions.is_empty() {
            for &rect in &includes {
                copy(rect, [rect[0] - bounds[0], rect[1] - bounds[1]]);
            }
        } else {
            for region in &regions {
                copy(region.source, region.at);
            }
        }
        let crop = if channels == 1 {
            let luma = GrayImage::from_raw(width, height, dst)?;
            preprocess.finish_gray(luma).into()
        } else {
            RgbaImage::from_raw(width, height, dst)?.into()
        };
        Some(Prepared {
            image: Arc::new(crop),
            offset: (bounds[0], bounds[1]),
            excluded: excludes.into_vec(),
            regions,
            priorities,
            black_holes,
        })
    }
}

pub fn roi_source_hash(
    image: &DynamicImage,
    areas: &Value,
    secondary: bool,
    whole: bool,
) -> Option<u64> {
    Some(ScanFrame::borrowed(image, areas, secondary, whole)?.source_hash())
}

pub fn prepare(
    image: &DynamicImage,
    areas: &Value,
    secondary: bool,
    whole: bool,
    settings: &Value,
    preprocess: Preprocess,
) -> Option<Prepared> {
    ScanFrame::borrowed(image, areas, secondary, whole)?.prepare(settings, preprocess)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FinishOutcome {
    Accepted,
    BlackHoleSkipped,
    Empty,
}

pub fn finish(
    result: &mut Recognition,
    prepared: &Prepared,
    settings: &Value,
    replacements: &Value,
) -> Result<(), String> {
    finish_with_outcome(result, prepared, settings, replacements).map(|_| ())
}

pub fn finish_with_outcome(
    result: &mut Recognition,
    prepared: &Prepared,
    settings: &Value,
    replacements: &Value,
) -> Result<FinishOutcome, String> {
    let language = settings["language"]
        .as_str()
        .unwrap_or("ja")
        .split(['-', '_'])
        .next()
        .unwrap_or("ja");
    if prepared.regions.is_empty() {
        result.remap((prepared.offset.0 as f64, prepared.offset.1 as f64), (1., 1.));
    } else {
        result.lines = pipeline::restore_packed_lines(std::mem::take(&mut result.lines), &prepared.regions, language);
    }
    let overlaps = |b: [f64; 4], r: &[u32; 4]| {
        b[0] < r[2] as f64 && b[2] > r[0] as f64 && b[1] < r[3] as f64 && b[3] > r[1] as f64
    };
    if result.lines.iter().any(|l| {
        l.text
            .chars()
            .any(|c| crate::text_filter::is_comparable(c, language))
            && prepared.black_holes.iter().any(|r| overlaps(l.bounds, r))
    }) {
        *result = Recognition::default();
        return Ok(FinishOutcome::BlackHoleSkipped);
    }
    result.lines.retain(|l| {
        let (x, y) = (
            (l.bounds[0] + l.bounds[2]) / 2.,
            (l.bounds[1] + l.bounds[3]) / 2.,
        );
        !prepared
            .excluded
            .iter()
            .any(|r| x >= r[0] as f64 && x < r[2] as f64 && y >= r[1] as f64 && y < r[3] as f64)
            && l.text
                .chars()
                .any(|c| crate::text_filter::is_comparable(c, language))
    });
    if language == "ja" && result.lines.len() > 1 {
        // Use layout to identify furigana, keeping the engine's order and word boxes.
        let mut keep = vec![false; result.lines.len()];
        for paragraph in pipeline::order_lines(&result.lines, language, true) {
            for id in paragraph.lines.into_iter().flat_map(|line| line.source_ids) {
                keep[id] = true;
            }
        }
        let mut keep = keep.into_iter();
        result.lines.retain(|_| keep.next().unwrap());
    }
    let rules: Vec<(&str, &str)> = if let Some(rules) = replacements.as_array() {
        rules
            .iter()
            .filter_map(|r| Some((r[0].as_str()?, r[1].as_str()?)))
            .collect()
    } else {
        replacements
            .as_object()
            .into_iter()
            .flatten()
            .filter_map(|(from, to)| Some((from.as_str(), to.as_str()?)))
            .collect()
    };
    for line in &mut result.lines {
        let original = (!rules.is_empty() && !line.words.is_empty()).then(|| line.text.clone());
        for &(from, to) in &rules {
            line.text = if let Some(pattern) = from.strip_prefix("re:") {
                replacements::replace(&line.text, pattern, to)?
            } else {
                replace_literal(&line.text, from, to)
            };
        }
        // A replacement can span several words or change length. The line box
        // still locates the corrected text, but the old lookup targets do not.
        if original.is_some_and(|text| line.text != text) {
            line.words.clear();
        }
    }
    // Only usable text can suppress dialogue. Use the restored source bounds
    // so overlapping and compacted areas obey the same full-line rule.
    if !prepared.priorities.is_empty() {
        let priority = |b: [f64; 4]| {
            prepared
                .priorities
                .iter()
                .filter_map(|(r, level)| {
                    (b[0] >= r[0] as f64
                        && b[1] >= r[1] as f64
                        && b[2] <= r[2] as f64
                        && b[3] <= r[3] as f64)
                        .then_some(*level)
                })
                .max()
                .unwrap_or(0)
        };
        result.lines.retain(|l| !l.text.trim().is_empty());
        let highest = result
            .lines
            .iter()
            .map(|l| priority(l.bounds))
            .max()
            .unwrap_or(0);
        if highest > 0 {
            result.lines.retain(|l| priority(l.bounds) == highest);
        }
    }
    result.text = result
        .lines
        .iter()
        .map(|l| l.text.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    if result.text.trim().is_empty() {
        Ok(FinishOutcome::Empty)
    } else {
        Ok(FinishOutcome::Accepted)
    }
}
fn replace_literal(text: &str, from: &str, to: &str) -> String {
    if from.is_empty() {
        return text.into();
    }
    if !from.is_ascii() {
        return text.replace(from, to);
    }
    let word = |c: char| c == '_' || c.is_alphanumeric();
    let mut result = String::new();
    let mut previous = 0;
    for (offset, _) in text.match_indices(from) {
        let end = offset + from.len();
        if text[..offset].chars().next_back().is_some_and(word)
            || text[end..].chars().next().is_some_and(word)
        {
            continue;
        }
        result.push_str(&text[previous..offset]);
        result.push_str(to);
        previous = end;
    }
    result.push_str(&text[previous..]);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pipeline::TextBox;
    use serde_json::json;

    fn prepare(image: &RgbaImage, areas: &Value, secondary: bool, whole: bool, settings: &Value) -> Option<Prepared> {
        super::prepare(&image.clone().into(), areas, secondary, whole, settings, Preprocess::Original)
    }

    #[test]
    fn indel_scores_and_truncations_use_unicode_characters() {
        assert_eq!(ratio("", ""), 100.);
        assert_eq!(ratio("あ", ""), 0.);
        assert_eq!(ratio("あ🍡日", "あ𠀀日"), 400. / 6.);
        let line = "今日は🍡を食べに行こう";
        let settings = json!({"duplicate_similarity_threshold": 95.});
        assert!(flat_duplicate(line, &format!("{line}。！"), &settings));
        assert!(flat_duplicate(line, &format!("え、{line}"), &settings));
        assert!(!flat_duplicate(line, "今日はご飯を食べよう", &settings));
        for n in [63, 64, 65, 127, 128, 129] {
            let middle = "日".repeat(n);
            assert_eq!(
                ratio(&format!("前{middle}後"), &format!("🍡{middle}𠀀")),
                200. * n as f64 / (2 * n + 4) as f64,
            );
        }
    }

    #[test]
    fn second_pass_covers_lines_and_detections_and_clips_padding() {
        let image = RgbaImage::new(100, 80);
        assert!(second_pass_crop(&image, &Recognition::default()).is_none());
        let mut found = line("文");
        found.detections.push([40., 50., 98., 72.]);
        let (crop, x, y) = second_pass_crop(&image, &found).unwrap();
        assert_eq!((x, y, crop.dimensions()), (0, 0, (100, 80)));
        found.lines.clear();
        let (crop, x, y) = second_pass_crop(&image, &found).unwrap();
        assert_eq!((x, y, crop.dimensions()), (20, 30, (80, 50)));
    }

    fn line(text: &str) -> Recognition {
        Recognition::from_lines(vec![TextBox {
            text: text.into(),
            bounds: [1., 2., 80., 20.],
            ..Default::default()
        }])
    }
    #[test]
    fn typewriter_waits_and_keeps_the_first_capture_time() {
        let mut gate = Stability::default();
        let settings = json!({});
        let start = Instant::now();
        let mut scan = |result: Recognition, ms: u64| {
            let ready = gate.observe(
                &result,
                start + Duration::from_millis(ms),
                10_000 + u128::from(ms),
                &settings,
            );
            (ready, gate.first_seen_at())
        };
        assert_eq!(scan(line("今日"), 0), (false, Some(10_000)));
        assert_eq!(scan(line("今日は晴れです"), 500), (false, Some(10_000)));
        assert_eq!(scan(line("今日は晴れです"), 1000), (true, Some(10_000)));
        assert_eq!(scan(line("今日は晴れです"), 1500), (false, Some(10_000)));
        assert_eq!(scan(line("別の文章"), 2000), (false, Some(12_000)));
        assert_eq!(scan(Recognition::default(), 2500), (false, None));
        assert_eq!(scan(line("別の文章"), 3000), (false, Some(13_000)));
        assert_eq!(scan(line("別の文章"), 3500), (true, Some(13_000)));
    }
    #[test]
    fn small_typewriter_steps_are_not_stable_or_timed_from_the_previous_page() {
        let mut gate = Stability::default();
        let start = Instant::now();
        let mut scan = |text: &str, ms: u64| {
            let ready = gate.observe(
                &line(text),
                start + Duration::from_millis(ms),
                u128::from(ms),
                &json!({}),
            );
            (ready, gate.first_seen_at())
        };
        assert_eq!(scan("今日はとても天気が", 0), (false, Some(0)));
        assert_eq!(scan("今日はとても天気が良", 250), (false, Some(0)));
        assert_eq!(scan("今日はとても天気が良い", 500), (false, Some(0)));
        assert_eq!(scan("今日はとても天気が良い", 750), (true, Some(0)));
        assert_eq!(scan("今日はとても天気が良いね", 8000), (false, Some(8000)));
        assert_eq!(scan("今日はとても天気が良いね", 8250), (true, Some(8000)));
    }
    #[test]
    fn slow_typewriter_growth_waits_past_the_noise_deadline() {
        let mut gate = Stability::default();
        let start = Instant::now();
        let page = "一文字ずつゆっくり表示される文章";
        for (i, (at, ch)) in page.char_indices().enumerate() {
            let elapsed = Duration::from_millis(500 * i as u64);
            assert!(!gate.observe(
                &line(&page[..at + ch.len_utf8()]),
                start + elapsed,
                elapsed.as_millis(),
                &json!({}),
            ));
        }
        assert!(gate.observe(
            &line(page),
            start + Duration::from_secs(10),
            10_000,
            &json!({})
        ));
        assert_eq!(gate.first_seen_at(), Some(0));
    }
    #[test]
    fn nfkc_and_punctuation_match_but_new_chunks_survive() {
        assert!(duplicate(
            &["ＡＢＣ、１２３".into()],
            &["ABC123".into()],
            &json!({})
        ));
        assert!(!duplicate(
            &["これは長い長い文章です".into()],
            &["これは長い長い文章です".into(), "新規".into()],
            &json!({})
        ));
    }
    #[test]
    fn afterimage_menu_voicing_noise_is_a_duplicate_across_box_boundaries() {
        let menu = ["アフターイメージ", "スタート", "オプション", "ゲーム終了"].map(String::from);
        let misread = [
            "アフター",
            "イメージ",
            "スタード",
            "オプション",
            "ゲーム終了",
        ]
        .map(String::from);
        assert!(duplicate(&menu, &misread, &json!({})));
        assert!(duplicate(&misread, &menu, &json!({})));
        assert!(!duplicate(
            &menu,
            &misread,
            &json!({"duplicate_similarity_threshold": 96})
        ));

        let mut changed = menu.clone();
        changed[1] = "スターズ".into();
        assert!(!duplicate(&menu, &changed, &json!({})));
        let mut extended = misread.to_vec();
        extended.push("次へ".into());
        assert!(!duplicate(&menu, &extended, &json!({})));
    }
    #[test]
    fn areas_crop_and_exclusions_remain_black() {
        let image = RgbaImage::from_pixel(100, 100, image::Rgba([255, 255, 255, 255]));
        let areas = json!({"coordinate_system":"percentage", "rectangles":[
            {"coordinates":[0.2,0.3,0.5,0.4]},
            {"coordinates":[0.3,0.4,0.1,0.1],"is_excluded":true}
        ]});
        let frame = prepare(&image, &areas, false, false, &json!({})).unwrap();
        assert_eq!(frame.offset, (20, 30));
        assert_eq!(frame.image.dimensions(), (50, 40));
        assert_eq!(frame.image.get_pixel(15, 15).0, [0, 0, 0, 255]);
        assert_eq!(frame.image.get_pixel(1, 1).0, [255, 255, 255, 255]);
    }

    #[test]
    fn full_frame_scan_reuses_owned_pixels_and_preserves_area_metadata() {
        let rgba = RgbaImage::from_fn(79, 41, |x, y| {
            image::Rgba([x as u8, y as u8, (x * y) as u8, 255])
        });
        let areas = json!({"priority_enabled":true,"rectangles":[
            {"coordinates":[0,0,79,41],"is_exclusive":true}
        ]});
        for source in [
            DynamicImage::from(rgba.clone()),
            DynamicImage::from(GrayImage::new(79, 41)),
        ] {
            for mode in [
                Preprocess::Original,
                Preprocess::Grayscale,
                Preprocess::Bt601,
                Preprocess::Sharpen,
            ] {
                let input = Arc::new(source.clone());
                let original_ptr = input.as_bytes().as_ptr();
                let scan = ScanFrame::new(&input, &areas, false, false).unwrap();
                let unchanged = scan.preserves_pixels(mode);
                let hash = scan.source_hash();
                let prepared = scan.prepare(&Value::Null, mode).unwrap();
                assert_eq!(prepared.priorities, [([0, 0, 79, 41], 1)]);
                assert_eq!(prepared.image.as_ref(), mode.apply(&source).as_ref());
                if unchanged {
                    assert!(Arc::ptr_eq(&prepared.image, &input));
                    assert_eq!(prepared.image.as_bytes().as_ptr(), original_ptr);
                    assert_eq!(
                        hash,
                        fast_image_hash(prepared.image.dimensions(), prepared.image.as_bytes())
                    );
                }
            }
        }
    }

    #[test]
    fn source_hash_ignores_only_unselected_or_masked_pixels() {
        let areas = json!({"rectangles":[
            {"coordinates":[1,1,9,4]},
            {"coordinates":[2,1,2,3],"is_excluded":true},
            {"coordinates":[3,2,3,3],"is_excluded":true},
            {"coordinates":[8,1,10,4],"is_excluded":true}
        ]});
        for stride in [1, 4] {
            let image = |data| {
                if stride == 1 {
                    DynamicImage::from(GrayImage::from_raw(11, 6, data).unwrap())
                } else {
                    DynamicImage::from(RgbaImage::from_raw(11, 6, data).unwrap())
                }
            };
            let hash = |pixels| roi_source_hash(&image(pixels), &areas, false, false).unwrap();
            let original = hash(vec![0; 66 * stride]);
            for index in 0..66 * stride {
                let mut bytes = vec![0; 66 * stride];
                bytes[index] = 1;
                let (x, y) = (index / stride % 11, index / stride / 11);
                let included = (1..8).contains(&x)
                    && (1..5).contains(&y)
                    && !((2..4).contains(&x) && y < 4)
                    && !((3..6).contains(&x) && y >= 2);
                assert_eq!(
                    hash(bytes) != original,
                    included,
                    "byte {index}, stride {stride}"
                );
            }
        }
        let black = vec![0; 64];
        assert_ne!(
            fast_image_hash((8, 8), &black),
            fast_image_hash((4, 16), &black)
        );
        assert_ne!(
            fast_image_hash((8, 8), &black),
            fast_image_hash((8, 8), &[0; 256])
        );
    }
    #[test]
    fn gray_capture_and_local_crops_match_the_original_preprocessing_order() {
        let rgba = RgbaImage::from_fn(110, 80, |x, y| {
            image::Rgba([(x * 11) as u8, (y * 17) as u8, (x * y) as u8, (x + y) as u8])
        });
        let raw = DynamicImage::from(rgba.clone());
        let early = image::imageops::grayscale(&rgba);
        assert_eq!(GrayMode::Grayscale.convert(rgba.as_raw()), *early.as_raw());
        let early = DynamicImage::from(early);
        let areas = json!({"rectangles":[
            {"coordinates":[3,4,48,26]}, {"coordinates":[16,48,90,26]},
            {"coordinates":[11,13,21,48],"is_excluded":true}
        ]});
        for compact in [false, true] {
            let settings = json!({"compactBoxes":compact});
            let color = super::prepare(&raw, &areas, false, false, &settings, Preprocess::Original).unwrap();
            let color = color.image.as_rgba8().unwrap();
            assert_eq!(color.get_pixel(0, 0), rgba.get_pixel(3, 4));
            assert_eq!(color.get_pixel(10, 10).0, [0, 0, 0, 255]);
            assert_eq!(color.get_pixel(0, 29).0, [0, 0, 0, 255]);
            for mode in [Preprocess::Grayscale, Preprocess::Sharpen] {
                let mut expected = image::imageops::grayscale(color);
                if mode == Preprocess::Sharpen {
                    expected = image::imageops::unsharpen(&expected, 1., 3);
                }
                for source in [&raw, &early] {
                    let frame = super::prepare(source, &areas, false, false, &settings, mode).unwrap();
                    assert_eq!(frame.image.as_luma8(), Some(&expected));
                    let scaled = frame.image.resize_exact(55, 38, image::imageops::FilterType::Triangle);
                    assert!(scaled.crop_imm(2, 3, 40, 20).as_luma8().is_some());
                    let old = image::imageops::resize(&frame.image.to_rgba8(), 55, 38, image::imageops::FilterType::Triangle);
                    assert_eq!(scaled.to_rgba8(), old);
                }
            }
        }
    }
    #[test]
    fn missing_secondary_area_and_outside_area_never_scan_whole_window() {
        let image = RgbaImage::new(100, 100);
        assert!(prepare(&image, &json!({}), true, false, &json!({})).is_none());
        assert!(
            prepare(
                &image,
                &json!({"rectangles":[{"coordinates":[20,30]}]}),
                false,
                false,
                &json!({})
            )
            .is_none(),
            "malformed saved areas must not silently select the whole window"
        );
        assert!(
            prepare(
                &image,
                &json!({"rectangles":[{"coordinates":[200,0,50,50]}]}),
                false,
                false,
                &json!({})
            )
            .is_none()
        );
    }
    #[test]
    fn forcing_stability_flushes_once_and_noisy_text_has_a_deadline() {
        let start = Instant::now();
        let later = |ms| start + Duration::from_millis(ms);
        let mut gate = Stability::default();
        let forced = json!({"force_stable":true});
        assert!(gate.observe(&line("今すぐ読み取る"), start, 10_000, &forced));
        assert_eq!(gate.first_seen_at(), Some(10_000));
        assert!(!gate.observe(&line("今すぐ読み取る"), later(500), 10_500, &forced));
        let mut gate = Stability::default();
        let settings = json!({});
        assert!(!gate.observe(&line("今夜は曇りです"), start, 10_000, &settings));
        assert!(!gate.observe(&line("文字認識の揺れ"), later(500), 10_500, &settings));
        assert!(gate.observe(&line("同じ領域の文章"), later(4100), 14_100, &settings));
        assert_eq!(gate.first_seen_at(), Some(10_000));
    }
    #[test]
    fn language_filter_and_source_coordinates_survive_a_crop() {
        let prepared = Prepared {
            image: Arc::new(RgbaImage::new(100, 40).into()),
            offset: (200, 300),
            excluded: vec![],
            regions: vec![],
            priorities: vec![],
            black_holes: vec![],
        };
        let mut result = Recognition::from_lines(vec![
            TextBox {
                text: "日本語".into(),
                bounds: [0., 0., 60., 30.],
                ..Default::default()
            },
            TextBox {
                text: "English UI".into(),
                bounds: [0., 30., 60., 40.],
                ..Default::default()
            },
        ]);
        finish(
            &mut result,
            &prepared,
            &json!({"language":"ja"}),
            &json!({}),
        )
        .unwrap();
        assert_eq!(result.text, "日本語");
        assert_eq!(result.lines[0].bounds, [200., 300., 260., 330.]);
    }
    #[test]
    fn automatic_furigana_filter_works_for_japanese_scans() {
        let image = RgbaImage::new(400, 200);
        let prepared = prepare(&image, &Value::Null, false, false, &json!({})).unwrap();
        let mut result = Recognition::from_lines(vec![
            TextBox {
                text: "かんじ".into(),
                bounds: [20., 18., 50., 28.],
                ..Default::default()
            },
            TextBox {
                text: "漢字です".into(),
                bounds: [20., 30., 100., 50.],
                ..Default::default()
            },
            TextBox {
                text: "たてがき".into(),
                bounds: [324., 30., 334., 70.],
                vertical: true,
                ..Default::default()
            },
            TextBox {
                text: "縦書きです".into(),
                bounds: [300., 25., 320., 125.],
                vertical: true,
                ..Default::default()
            },
            TextBox {
                text: "かなだけ".into(),
                bounds: [20., 120., 60., 130.],
                ..Default::default()
            },
        ]);
        let settings = json!({"language":"ja-JP"});
        finish(&mut result, &prepared, &settings, &json!([])).unwrap();
        assert_eq!(result.text, "漢字です\n縦書きです\nかなだけ");
        assert_eq!(result.lines[1].bounds, [300., 25., 320., 125.]);
    }
    #[test]
    fn replacements_keep_order_and_ascii_word_boundaries() {
        assert_eq!(
            replace_literal("cat catfish 日本cat cat_", "cat", "dog"),
            "dog catfish 日本cat cat_"
        );
        let prepared = Prepared {
            image: Arc::new(RgbaImage::new(100, 40).into()),
            offset: (0, 0),
            excluded: vec![],
            regions: vec![],
            priorities: vec![],
            black_holes: vec![],
        };
        let mut result = line("日本語の文章");
        result.lines[0].words = vec![line("日本語の文章").lines.remove(0)];
        finish(
            &mut result,
            &prepared,
            &json!({"language":"ja"}),
            &json!([["日本語", "英語"], ["英語", "翻訳"]]),
        )
        .unwrap();
        assert_eq!(result.text, "翻訳の文章");
        assert!(result.lines[0].words.is_empty());
    }
    #[test]
    fn packed_regions_restore_source_coordinates_and_legacy_exclusive_text_wins() {
        let image = RgbaImage::from_pixel(1000, 1000, image::Rgba([255, 255, 255, 255]));
        let areas = json!({"priority_enabled":true,"rectangles":[
            {"coordinates":[10,20,100,40]},
            {"coordinates":[700,800,100,40],"is_exclusive":true}
        ]});
        let p = prepare(
            &image,
            &areas,
            false,
            false,
            &json!({"compactBoxes":true,"compactBoxesGap":12}),
        )
        .unwrap();
        assert_eq!(p.image.dimensions(), (100, 92));
        let mut r = Recognition::from_lines(vec![
            TextBox {
                text: "通常".into(),
                bounds: [1., 1., 80., 30.],
                ..Default::default()
            },
            TextBox {
                text: "優先".into(),
                bounds: [1., 53., 80., 82.],
                ..Default::default()
            },
        ]);
        finish(&mut r, &p, &json!({"language":"ja"}), &json!([])).unwrap();
        assert_eq!(r.text, "優先");
        assert_eq!(r.lines[0].bounds, [701., 801., 780., 830.]);
    }

    #[test]
    fn compact_scans_do_not_pack_overlapping_priority_pixels_twice() {
        let image = RgbaImage::new(500, 100);
        let settings = json!({"compactBoxes":true});
        for x in [100, 250] {
            let areas = json!({"priority_enabled":true,"rectangles":[
                {"coordinates":[0,0,300,100]},
                {"coordinates":[x,0,200,100],"priority":2}
            ]});
            let p = prepare(&image, &areas, false, false, &settings).unwrap();
            assert!(p.regions.is_empty());
            assert_eq!(p.image.dimensions(), ((x + 200).max(300), 100));
            assert_eq!(p.priorities, [([x, 0, x + 200, 100], 2)]);
        }
    }

    #[test]
    fn saved_levels_and_legacy_flags_cannot_enable_priority() {
        let image = RgbaImage::new(300, 100);
        let mut areas = json!({"rectangles":[
            {"coordinates":[0,0,100,100]},
            {"coordinates":[100,0,100,100],"is_exclusive":true},
            {"coordinates":[200,0,100,100],"priority":2}
        ]});
        let read = |areas: &Value| {
            let prepared = prepare(&image, areas, false, false, &json!({})).unwrap();
            let mut result = Recognition::from_lines(
                ["dialogue", "choice", "popup"]
                    .into_iter()
                    .enumerate()
                    .map(|(i, text)| {
                        let x = i as f64 * 100.;
                        TextBox {
                            text: text.into(),
                            bounds: [x, 0., x + 80., 20.],
                            ..Default::default()
                        }
                    })
                    .collect(),
            );
            finish(
                &mut result,
                &prepared,
                &json!({"language":"en"}),
                &json!([]),
            )
            .unwrap();
            result.text
        };
        assert_eq!(read(&areas), "dialogue\nchoice\npopup");
        areas["priority_enabled"] = json!(true);
        assert_eq!(read(&areas), "popup");
        for disabled in [json!(false), json!(1), json!("true"), Value::Null] {
            areas["priority_enabled"] = disabled;
            assert_eq!(read(&areas), "dialogue\nchoice\npopup");
        }
    }

    #[test]
    fn priority_keeps_ties_and_falls_back_when_higher_areas_are_empty() {
        let image = RgbaImage::new(500, 100);
        let areas = json!({"priority_enabled":true,"rectangles":[
            {"coordinates":[0,0,500,100]},
            {"coordinates":[100,0,300,100],"priority":1},
            {"coordinates":[200,0,100,100],"priority":3},
            {"coordinates":[400,0,100,100],"priority":3}
        ]});
        let p = prepare(&image, &areas, false, false, &json!({})).unwrap();
        let read = |lines: &[(&str, f64)]| {
            let mut result = Recognition::from_lines(
                lines
                    .iter()
                    .map(|&(text, x)| TextBox {
                        text: text.into(),
                        bounds: [x, 0., x + 100., 20.],
                        ..Default::default()
                    })
                    .collect(),
            );
            finish(&mut result, &p, &json!({"language":"en"}), &json!([])).unwrap();
            result.text
        };
        assert_eq!(read(&[("dialogue", 0.)]), "dialogue");
        // Partial overlap with the higher tier is insufficient.
        assert_eq!(read(&[("dialogue", 0.), ("choice", 150.)]), "choice");
        assert_eq!(
            read(&[
                ("yes", 400.),
                ("dialogue", 0.),
                ("choice", 150.),
                ("no", 200.)
            ]),
            "yes\nno"
        );
    }

    #[test]
    fn ignored_or_removed_text_cannot_activate_a_priority_area() {
        let image = RgbaImage::new(400, 80);
        let areas = json!({"priority_enabled":true,"rectangles":[
            {"coordinates":[0,0,400,80]},
            {"coordinates":[100,0,300,80],"priority":2},
            {"coordinates":[200,0,100,80],"is_excluded":true}
        ]});
        let p = prepare(&image, &areas, false, false, &json!({})).unwrap();
        let mut result = Recognition::from_lines(
            ["会話", "HUD", "除外", "削除"]
                .into_iter()
                .enumerate()
                .map(|(i, text)| {
                    let x = i as f64 * 100.;
                    TextBox {
                        text: text.into(),
                        bounds: [x, 0., x + 80., 20.],
                        ..Default::default()
                    }
                })
                .collect(),
        );
        finish(
            &mut result,
            &p,
            &json!({"language":"ja"}),
            &json!([["削除", ""]]),
        )
        .unwrap();
        assert_eq!(result.text, "会話");
    }

    #[test]
    fn priorities_only_apply_to_normal_areas_and_explicit_zero_clears_legacy_priority() {
        assert_eq!(
            area_priority(&json!({"is_exclusive":true,"priority":0})),
            None
        );
        assert_eq!(
            area_priority(&json!({"is_exclusive":true,"priority":255})),
            Some(255)
        );
        for priority in [json!(-1), json!(1.5), json!(256), json!("3")] {
            assert_eq!(area_priority(&json!({"priority":priority})), None);
        }
        let image = RgbaImage::new(80, 40);
        let areas = json!({"priority_enabled":true,"rectangles":[
            {"coordinates":[0,0,80,40],"priority":2},
            {"coordinates":[0,0,40,40],"priority":3,"is_secondary":true},
            {"coordinates":[0,0,20,20],"priority":4,"is_black_hole":true},
            {"coordinates":[0,0,10,10],"priority":5,"is_excluded":true}
        ]});
        let scan = |menu, whole| prepare(&image, &areas, menu, whole, &json!({})).unwrap();
        assert_eq!(scan(false, false).priorities, [([0, 0, 80, 40], 2)]);
        assert!(scan(true, false).priorities.is_empty());
        assert!(scan(false, true).priorities.is_empty());
    }

    #[test]
    fn black_hole_voids_whole_result_before_priority_filtering() {
        let image = RgbaImage::new(100, 100);
        let areas = json!({"priority_enabled":true,"rectangles":[
            {"coordinates":[0,0,100,100],"priority":2},
            {"coordinates":[40,0,50,30],"is_black_hole":true}
        ]});
        let p = prepare(&image, &areas, false, false, &json!({})).unwrap();
        let mut r = line("日本語");
        assert_eq!(
            finish_with_outcome(&mut r, &p, &json!({}), &json!([])).unwrap(),
            FinishOutcome::BlackHoleSkipped
        );
        assert!(r.text.is_empty());
        let mut r = line("English");
        assert_eq!(
            finish_with_outcome(&mut r, &p, &json!({"language":"ja"}), &json!([])).unwrap(),
            FinishOutcome::Empty
        );
        assert!(r.text.is_empty());
    }
}
