//! Recover CJK kanji omitted from ScreenAI's fixed 8,178-class `hanijpan` vocabulary.
//!
//! When `gsm-screenai` encounters an out-of-vocabulary glyph (every logit, including
//! CTC blank, suppressed below threshold), it emits `U+FFFD` with the model's exact
//! symbol bounding box. On Japanese lines we lazily load the bundled VitaOCR recognizer
//! to read only the small context window around each `U+FFFD` and patch the glyph in
//! place while keeping ScreenAI's layout and bounding boxes intact.

use super::Pixels;
use crate::engines::vocr::Vocr;
use crate::pipeline::{Recognition, TextBox};
use image::{GrayImage, Luma, imageops};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const OOV: char = '\u{FFFD}';
const OOV_STR: &str = "\u{FFFD}";
const MAX_RECOVERIES_PER_LINE: usize = 8;
const RETRY_COOLDOWN: Duration = Duration::from_secs(60);

struct Reader {
    vocr: Vocr,
    last_used: Instant,
}

static READER: Mutex<Option<Reader>> = Mutex::new(None);
static FAILED_AT: Mutex<Option<Instant>> = Mutex::new(None);

pub(super) fn release_idle(idle_for: Duration) -> bool {
    let Ok(mut guard) = READER.try_lock() else {
        return false;
    };
    if guard
        .as_ref()
        .is_some_and(|reader| reader.last_used.elapsed() >= idle_for)
    {
        *guard = None;
        return true;
    }
    false
}

fn has_oov(result: &Recognition) -> bool {
    result.lines.iter().any(line_has_oov)
}

fn line_has_oov(line: &TextBox) -> bool {
    line.text.contains(OOV) || line.words.iter().any(|w| w.text.contains(OOV))
}

fn has_japanese_script(text: &str) -> bool {
    text.chars().any(|c| {
        matches!(
            c as u32,
            0x3040..=0x309F // Hiragana
                | 0x30A0..=0x30FF // Katakana
                | 0x4E00..=0x9FFF // CJK Unified Ideographs
                | 0x3400..=0x4DBF // CJK Extension A
                | 0xFF66..=0xFF9F // Halfwidth Katakana
        )
    })
}

fn crop_gray(image: Pixels<'_>, [x, y, w, h]: [u32; 4]) -> GrayImage {
    match image {
        Pixels::Gray(gray) => imageops::crop_imm(gray, x, y, w, h).to_image(),
        Pixels::Rgba(rgba) => GrayImage::from_fn(w, h, |dx, dy| {
            let p = rgba.get_pixel(x + dx, y + dy).0;
            Luma([((77 * u32::from(p[0]) + 150 * u32::from(p[1]) + 29 * u32::from(p[2])) >> 8)
                as u8])
        }),
    }
}

fn horizontal_crop_bounds(
    line_bounds: [f64; 4],
    glyph_bounds: [f64; 4],
    (img_w, img_h): (u32, u32),
) -> Option<[u32; 4]> {
    let h = (line_bounds[3] - line_bounds[1])
        .max(glyph_bounds[3] - glyph_bounds[1])
        .max(1.0);
    let pad_x = h * 2.5;
    let line_pad_x = h * 0.25;
    let pad_y = (h * 0.15).max(3.0);

    let x0 = (glyph_bounds[0] - pad_x)
        .max(line_bounds[0] - line_pad_x)
        .max(0.0)
        .floor() as u32;
    let x1 = (glyph_bounds[2] + pad_x)
        .min(line_bounds[2] + line_pad_x)
        .min(f64::from(img_w))
        .ceil() as u32;
    let y0 = (line_bounds[1].min(glyph_bounds[1]) - pad_y)
        .max(0.0)
        .floor() as u32;
    let y1 = (line_bounds[3].max(glyph_bounds[3]) + pad_y)
        .min(f64::from(img_h))
        .ceil() as u32;

    (x1 > x0 && y1 > y0).then_some([x0, y0, x1 - x0, y1 - y0])
}

fn vertical_crop_bounds(glyph_bounds: [f64; 4], (img_w, img_h): (u32, u32)) -> Option<[u32; 4]> {
    let gw = (glyph_bounds[2] - glyph_bounds[0]).max(1.0);
    let gh = (glyph_bounds[3] - glyph_bounds[1]).max(1.0);
    let pad = (gw.max(gh) * 0.18).max(3.0);

    let x0 = (glyph_bounds[0] - pad).max(0.0).floor() as u32;
    let x1 = (glyph_bounds[2] + pad).min(f64::from(img_w)).ceil() as u32;
    let y0 = (glyph_bounds[1] - pad).max(0.0).floor() as u32;
    let y1 = (glyph_bounds[3] + pad).min(f64::from(img_h)).ceil() as u32;

    (x1 > x0 && y1 > y0).then_some([x0, y0, x1 - x0, y1 - y0])
}

fn horizontal_overlap(a0: f64, a1: f64, b0: f64, b1: f64) -> f64 {
    (a1.min(b1) - a0.max(b0)).max(0.0)
}

fn pick_horizontal_match(
    candidates: &[TextBox],
    crop_x: f64,
    glyph_bounds: [f64; 4],
    non_oov_bounds: &[[f64; 4]],
) -> Option<String> {
    let [gx0, _, gx1, _] = glyph_bounds;
    let gw = (gx1 - gx0).max(1.0);
    let gmid = 0.5 * (gx0 + gx1);
    let mut best: Option<(f64, f64, &str)> = None;

    for cand in candidates {
        if cand.text.is_empty()
            || cand.text.chars().all(char::is_whitespace)
            || cand.text.contains(OOV)
        {
            continue;
        }
        let cx0 = crop_x + cand.bounds[0];
        let cx1 = crop_x + cand.bounds[2];
        let cw = (cx1 - cx0).max(1.0);
        let overlap = horizontal_overlap(cx0, cx1, gx0, gx1);
        if overlap < 0.35 * gw.min(cw) {
            continue;
        }
        // Reject candidates that belong to an already-recognized neighbor glyph.
        if non_oov_bounds
            .iter()
            .any(|&[nx0, _, nx1, _]| horizontal_overlap(cx0, cx1, nx0, nx1) > overlap)
        {
            continue;
        }
        let dist = (0.5 * (cx0 + cx1) - gmid).abs();
        let better = match best {
            None => true,
            Some((best_ov, best_dist, _)) => {
                overlap > best_ov + 1e-6
                    || ((overlap - best_ov).abs() <= 1e-6 && dist < best_dist)
            }
        };
        if better {
            best = Some((overlap, dist, cand.text.as_str()));
        }
    }

    best.map(|(_, _, text)| text.to_owned())
}

fn pick_vertical_match(candidates: &[TextBox]) -> Option<String> {
    let mut matched: Option<&str> = None;
    for cand in candidates {
        if cand.text.is_empty()
            || cand.text.chars().all(char::is_whitespace)
            || cand.text.contains(OOV)
        {
            continue;
        }
        if matched.is_some() {
            return None;
        }
        matched = Some(cand.text.as_str());
    }
    matched.map(str::to_owned)
}

fn recognize_crop(crop: &GrayImage) -> Option<TextBox> {
    {
        let failed = FAILED_AT.lock().unwrap_or_else(|p| p.into_inner());
        if failed.is_some_and(|t| t.elapsed() < RETRY_COOLDOWN) {
            return None;
        }
    }
    let mut guard = READER.lock().unwrap_or_else(|p| p.into_inner());
    if guard.is_none() {
        match Vocr::normal_recognizer() {
            Ok(vocr) => {
                *guard = Some(Reader {
                    vocr,
                    last_used: Instant::now(),
                });
                *FAILED_AT.lock().unwrap_or_else(|p| p.into_inner()) = None;
            }
            Err(error) => {
                eprintln!("ScreenAI OOV fallback unavailable: {error:#}");
                *FAILED_AT.lock().unwrap_or_else(|p| p.into_inner()) = Some(Instant::now());
                return None;
            }
        }
    }
    let reader = guard.as_mut().unwrap();
    let result = reader.vocr.recognize_gray_crop(crop).ok();
    reader.last_used = Instant::now();
    result
}

/// Replace `U+FFFD` entries in `line.words` and `line.text`, dropping unresolved ones.
/// Returns `false` if the line becomes empty and should be removed.
fn apply_line_replacements(line: &mut TextBox, replacements: &[Option<String>]) -> bool {
    let mut rep_idx = 0usize;
    let mut kept_words = Vec::with_capacity(line.words.len());
    for mut word in std::mem::take(&mut line.words) {
        if word.text == OOV_STR {
            let replacement = replacements.get(rep_idx).and_then(|r| r.as_ref());
            rep_idx += 1;
            if let Some(ch) = replacement {
                word.text = ch.clone();
                kept_words.push(word);
            }
        } else if word.text.contains(OOV) {
            word.text = word.text.replace(OOV, "");
            if !word.text.is_empty() {
                kept_words.push(word);
            }
        } else {
            kept_words.push(word);
        }
    }
    line.words = kept_words;

    let text_oov_count = line.text.chars().filter(|&c| c == OOV).count();
    if text_oov_count == replacements.len() {
        let mut out = String::with_capacity(line.text.len());
        let mut idx = 0usize;
        for ch in line.text.chars() {
            if ch == OOV {
                if let Some(Some(rep)) = replacements.get(idx) {
                    out.push_str(rep);
                }
                idx += 1;
            } else {
                out.push(ch);
            }
        }
        line.text = out.trim().to_owned();
    } else {
        line.text = line.text.replace(OOV, "").trim().to_owned();
    }

    !line.text.is_empty()
}

fn strip_line_oov(line: &mut TextBox) -> bool {
    let count = line.words.iter().filter(|w| w.text == OOV_STR).count();
    let empty = vec![None; count];
    apply_line_replacements(line, &empty)
}

pub(super) fn resolve(image: Pixels<'_>, language: &str, result: &mut Recognition) {
    if !has_oov(result) {
        return;
    }

    let allow_vocr = matches!(language, "ja" | "auto");
    let dims = image.dimensions();

    result.lines.retain_mut(|line| {
        if !line_has_oov(line) {
            return true;
        }
        let recover_line = allow_vocr && (language == "ja" || has_japanese_script(&line.text));
        if !recover_line {
            return strip_line_oov(line);
        }

        let oov_indices: Vec<usize> = line
            .words
            .iter()
            .enumerate()
            .filter_map(|(i, w)| (w.text == OOV_STR).then_some(i))
            .collect();
        if oov_indices.is_empty() || oov_indices.len() > MAX_RECOVERIES_PER_LINE {
            return strip_line_oov(line);
        }

        let non_oov_bounds: Vec<[f64; 4]> = line
            .words
            .iter()
            .filter(|w| w.text != OOV_STR && !w.text.contains(OOV))
            .map(|w| w.bounds)
            .collect();

        let mut replacements = Vec::with_capacity(oov_indices.len());
        for &idx in &oov_indices {
            let glyph_bounds = line.words[idx].bounds;
            let crop_rect = if line.vertical {
                vertical_crop_bounds(glyph_bounds, dims)
            } else {
                horizontal_crop_bounds(line.bounds, glyph_bounds, dims)
            };
            let matched = crop_rect.and_then(|rect| {
                let crop = crop_gray(image, rect);
                let vocr_line = recognize_crop(&crop)?;
                if line.vertical {
                    pick_vertical_match(&vocr_line.words)
                } else {
                    pick_horizontal_match(
                        &vocr_line.words,
                        f64::from(rect[0]),
                        glyph_bounds,
                        &non_oov_bounds,
                    )
                }
            });
            replacements.push(matched);
        }

        apply_line_replacements(line, &replacements)
    });

    result.text = result
        .lines
        .iter()
        .map(|l| l.text.as_str())
        .collect::<Vec<_>>()
        .join("\n");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn word(text: &str, x0: f64, x1: f64) -> TextBox {
        TextBox {
            text: text.into(),
            bounds: [x0, 10.0, x1, 70.0],
            ..Default::default()
        }
    }

    #[test]
    fn horizontal_match_selects_overlapping_glyph_and_rejects_shifted_neighbor() {
        let candidates = vec![
            word("（", 0.0, 28.0),
            word("轢", 28.0, 98.0),
            word("き", 98.0, 165.0),
        ];
        let neighbors = [[118.0, 10.0, 136.0, 70.0], [213.0, 10.0, 275.0, 70.0]];
        assert_eq!(
            pick_horizontal_match(&candidates, 115.0, [141.0, 10.0, 213.0, 70.0], &neighbors),
            Some("轢".into())
        );

        // If VitaOCR skipped an icon and only returned a slightly shifted neighbor 'き',
        // the neighbor overlap check rejects duplicating 'き'.
        let only_neighbor = vec![word("き", 60.0, 140.0)];
        assert_eq!(
            pick_horizontal_match(&only_neighbor, 115.0, [141.0, 10.0, 200.0, 70.0], &neighbors),
            None
        );
    }

    #[test]
    fn apply_replacements_patches_recovered_glyphs_and_strips_unresolved_ones() {
        let mut line = TextBox {
            text: "(\u{FFFD}き\u{FFFD})".into(),
            bounds: [100.0, 10.0, 400.0, 70.0],
            words: vec![
                word("(", 100.0, 120.0),
                word("\u{FFFD}", 120.0, 190.0),
                word("き", 190.0, 250.0),
                word("\u{FFFD}", 250.0, 310.0),
                word(")", 310.0, 330.0),
            ],
            vertical: false,
        };
        assert!(apply_line_replacements(&mut line, &[Some("轢".into()), None]));
        assert_eq!(line.text, "(轢き)");
        assert_eq!(
            line.words.iter().map(|w| w.text.as_str()).collect::<Vec<_>>(),
            vec!["(", "轢", "き", ")"]
        );
        // Preserves ScreenAI's exact bounding box on the recovered glyph.
        assert_eq!(line.words[1].bounds, [120.0, 10.0, 190.0, 70.0]);

        let mut only_oov = TextBox {
            text: "\u{FFFD}".into(),
            bounds: [0.0, 0.0, 40.0, 40.0],
            words: vec![word("\u{FFFD}", 0.0, 40.0)],
            vertical: false,
        };
        assert!(!apply_line_replacements(&mut only_oov, &[None]));
    }
}
