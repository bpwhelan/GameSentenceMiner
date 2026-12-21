// SPDX-License-Identifier: GPL-3.0-or-later
//! Horizontal MIDA-S detection. See rtr46/mida's infer_mida.py and meikipop
//! 91734954a5d0cb1aa775db910389ea35bfc0d566 (line_crops.py, DEFAULT_H).
use super::{meiki, telemetry::ModelRegistration, vocr::LineBox};
use crate::{inference::Model, models, scheduling::ThreadPolicy};
use anyhow::{Result, ensure};
use image::RgbaImage;
use ort::value::Tensor;
use std::path::Path;

pub(super) const CHECKPOINT: &str = "mida_s_alpha_v0.0.2.onnx";
const MAX_LINES: usize = 256;

pub(super) struct Finder {
    model: Model,
    reg: ModelRegistration,
}

impl Finder {
    pub fn with_policy(root: &Path, policy: &ThreadPolicy) -> Result<Self> {
        let path = models::pinned_model(
            root,
            "rtr46/mida",
            "683e57083c4aee7492522a7442b34205889d1604",
            CHECKPOINT,
            "397244baee29af25f82e6d7dcbe13d4813a6db3317f86fe4a1174fb013e92376",
        )?;
        let file_bytes = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        let default_threads = std::thread::available_parallelism().map_or(1, |n| n.get().min(4));
        let (model, reg) = ModelRegistration::measure_load(
            "mida_detector",
            "MIDA Detector",
            Some(CHECKPOINT.to_owned()),
            file_bytes,
            true,
            || Model::file_with_policy(&path, default_threads, false, policy),
        )?;
        Ok(Self { model, reg })
    }
    pub fn detect(&mut self, image: &RgbaImage) -> Result<Vec<LineBox>> {
        self.reg.touch();
        let (w, h) = image.dimensions();
        ensure!(w > 0 && h > 0, "Empty MIDA input");
        if w < 12 || h < 4 {
            return Ok(Vec::new());
        }
        let (width, height) = target_size(w, h);
        let input = rgb_tensor(image, width, height)?;
        self.model.infer(|session| {
            let output = session.run(ort::inputs!["images" => &input])?;
            let (shape, maps) = output["maps"].try_extract_tensor::<f32>()?;
            let (rows, cols) = (height.div_ceil(8) as usize, width.div_ceil(8) as usize);
            ensure!(
                shape.as_ref() == [1, 4, rows as i64, cols as i64],
                "Unexpected MIDA output shape"
            );
            Ok(decode(maps, rows, cols, (width, height), (w, h)))
        })
    }
}

fn target_size(w: u32, h: u32) -> (u32, u32) {
    // Preserve the reference pixel cap without squeezing wide dialogue to 960px.
    // On small crops, adjacent lines of tiny text merge at the 8px model stride.
    let area = f64::from(w) * f64::from(h);
    let scale = (area.clamp(100_000., 600_000.) / area).sqrt().min(2.);
    let scaled = |v| ((f64::from(v) * scale) as u32).clamp(1, 600_000);
    (scaled(w), scaled(h))
}

fn rgb_tensor(image: &RgbaImage, width: u32, height: u32) -> Result<Tensor<f32>> {
    if image.dimensions() != (width, height) {
        return meiki::resize_tensor(image, width, height, width, height, [0, 1, 2]);
    }
    // Most selected game regions need no interpolation or intermediate image.
    let plane = (width * height) as usize;
    let mut data = vec![0.; 3 * plane];
    for (i, pixel) in image.as_raw().chunks_exact(4).enumerate() {
        for channel in 0..3 {
            data[channel * plane + i] = f32::from(pixel[channel]) / 255.;
        }
    }
    gsm_ort::ensure_initialized().map_err(anyhow::Error::msg)?;
    Ok(Tensor::from_array((
        [1usize, 3, height as usize, width as usize],
        data.into_boxed_slice(),
    ))?)
}

fn sigmoid(logit: f32) -> f64 {
    1. / (1. + (-f64::from(logit)).exp())
}

fn decode(
    maps: &[f32],
    rows: usize,
    cols: usize,
    input: (u32, u32),
    source: (u32, u32),
) -> Vec<LineBox> {
    let plane = rows * cols;
    let (fx, fy) = (
        input.0 as f64 / source.0 as f64,
        input.1 as f64 / source.1 as f64,
    );
    // Every active cell already exceeds 0.5 confidence, so its component
    // does too. Mean confidence is only needed to rank excess detections.
    let mut active: Vec<_> = maps[..plane].iter().map(|k| *k > 0.).collect();
    let mut stack = Vec::new();
    let mut lines = Vec::new();
    for seed in 0..plane {
        if !std::mem::take(&mut active[seed]) {
            continue;
        }
        stack.push(seed);
        let (mut left, mut right) = (cols, 0);
        let (mut top, mut bottom, mut orientation, mut confidence, mut count) = (0., 0., 0., 0., 0);
        while let Some(i) = stack.pop() {
            let (y, x) = (i / cols, i % cols);
            let centre = (8 * y) as f64 + 3.5;
            top += centre - 8. * f64::from(maps[2 * plane + i]);
            bottom += centre + 8. * f64::from(maps[3 * plane + i]);
            orientation += sigmoid(maps[plane + i]);
            confidence += sigmoid(maps[i]);
            count += 1;
            left = left.min(x);
            right = right.max(x + 1);
            let mut visit = |n: usize| {
                if std::mem::take(&mut active[n]) {
                    stack.push(n);
                }
            };
            if x > 0 {
                visit(i - 1);
            }
            if x + 1 < cols {
                visit(i + 1);
            }
            if y > 0 {
                visit(i - cols);
            }
            if y + 1 < rows {
                visit(i + cols);
            }
        }
        let n = f64::from(count);
        if count < 2 || orientation > 0.5 * n || (bottom - top) / n < 2. {
            continue;
        }
        // Filter the clipped source line before adding VOCR's end padding.
        top = (top / n / fy).max(0.);
        bottom = (bottom / n / fy).min(f64::from(source.1));
        let left = (left * 8) as f64 / fx;
        let right = ((right * 8) as f64 / fx).min(f64::from(source.0));
        if bottom - top < 4. || right - left < 12. {
            continue;
        }
        let grow = 0.4 * (bottom - top) + 4.;
        let x = (left - grow).floor().max(0.) as i64;
        let y = top.floor() as i64;
        let x1 = (right + grow).ceil().min(f64::from(source.0)) as i64;
        lines.push((
            confidence / n,
            LineBox {
                x,
                y,
                w: x1 - x,
                h: bottom.ceil() as i64 - y,
                ..Default::default()
            },
        ));
    }
    if lines.len() > MAX_LINES {
        lines.sort_by(|a, b| b.0.total_cmp(&a.0));
        lines.truncate(MAX_LINES);
    }
    let mut lines: Vec<_> = lines.into_iter().map(|(_, line)| line).collect();
    reading_order(&mut lines);
    lines
}

fn reading_order(mut lines: &mut [LineBox]) {
    // A speaker and dialogue can be separate components a few pixels apart
    // vertically. Anchor each row to its first box to avoid chaining rows.
    lines.sort_by_key(|b| (b.y, b.x));
    while let Some(first) = lines.first() {
        let count = lines
            .iter()
            .take_while(|b| 3 * (b.y - first.y) <= first.h.min(b.h))
            .count();
        let (row, rest) = lines.split_at_mut(count);
        row.sort_by_key(|b| b.x);
        lines = rest;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resize_preserves_wide_dialogue_and_bounds_small_and_large_inputs() {
        assert_eq!(target_size(1572, 120), (1572, 120));
        assert_eq!(target_size(250, 41), (500, 82));
        assert_eq!(target_size(500, 100), (707, 141));
        assert_eq!(target_size(1920, 1080), (1032, 580));
        assert_eq!(target_size(1080, 1920), (580, 1032));
        for (w, h) in [(u32::MAX, 4), (12, u32::MAX), (u32::MAX, u32::MAX)] {
            let (width, height) = target_size(w, h);
            assert!((1..=600_000).contains(&(u64::from(width) * u64::from(height))));
        }
    }

    #[test]
    fn native_and_resized_inputs_are_planar_rgb_without_alpha() -> Result<()> {
        let image = RgbaImage::from_pixel(2, 1, image::Rgba([255, 64, 0, 19]));
        for (w, h) in [(2, 1), (4, 2), (1, 1)] {
            let tensor = rgb_tensor(&image, w, h)?;
            let (shape, data) = tensor.try_extract_tensor::<f32>()?;
            assert_eq!(shape.as_ref(), [1, 3, i64::from(h), i64::from(w)]);
            for (plane, expected) in data
                .chunks_exact((w * h) as usize)
                .zip([1., 64. / 255., 0.])
            {
                assert!(plane.iter().all(|&value| value == expected));
            }
        }
        Ok(())
    }

    #[test]
    fn orientation_uses_mean_probability_and_filters_tiny_lines_before_padding() {
        // One strong vertical vote must not outweigh two clear horizontal votes.
        let mut maps = [1., 1., 1., 12., -2., -2., 0., 0., 0., 1., 1., 1.];
        let lines = decode(&maps, 1, 3, (24, 8), (24, 8));
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].edges(), [0., 3., 24., 8.]);
        assert!(decode(&maps, 1, 3, (24, 8), (11, 8)).is_empty());
        assert!(decode(&maps, 1, 3, (24, 8), (24, 6)).is_empty());
        maps[9..].fill(0.125);
        assert!(decode(&maps, 1, 3, (24, 8), (240, 80)).is_empty());
    }

    #[test]
    fn excess_components_keep_the_strongest_lines_in_reading_order() {
        let cols = (MAX_LINES + 1) * 3;
        let mut maps = vec![0.; 4 * cols];
        for i in (0..cols).step_by(3) {
            maps[i..i + 2].fill(if i == 0 { 0.1 } else { 1. });
        }
        maps[3 * cols..].fill(1.);
        let dimensions = (cols as u32 * 8, 8);
        let lines = decode(&maps, 1, cols, dimensions, dimensions);
        assert_eq!(lines.len(), MAX_LINES);
        assert!(lines[0].x > 0);
        assert!(lines.windows(2).all(|pair| pair[0].x < pair[1].x));
    }

    #[test]
    fn same_row_speaker_precedes_dialogue_without_chaining_into_the_next_row() {
        let line = |x, y| LineBox {
            x,
            y,
            h: 18,
            ..Default::default()
        };
        let mut lines = [line(100, 10), line(5, 20), line(30, 15)];
        reading_order(&mut lines);
        assert_eq!(lines.map(|line| line.x), [30, 100, 5]);
    }

    #[test]
    fn horizontal_components_are_clipped_and_mapped_to_source_pixels() {
        // A two-cell line touches the left edge. A separate vertical pair
        // and an isolated positive cell should produce no boxes.
        let mut maps = vec![0.; 4 * 12];
        for i in [0, 1, 6, 10, 3] {
            maps[i] = 1.;
        }
        for i in [6, 10] {
            maps[12 + i] = 2.;
        }
        maps[36..].fill(1.);
        let lines = decode(&maps, 3, 4, (32, 24), (64, 48));
        assert_eq!(
            lines.iter().map(LineBox::edges).collect::<Vec<_>>(),
            [[0., 7., 43., 23.]]
        );
    }
}
