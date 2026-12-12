//! Scene-specific reading overlay areas, projected into the current OCR frame.
use crate::pipeline::{Projection, TextBox};
use image::{DynamicImage, ImageBuffer, Luma, Pixel, Rgba, RgbaImage};
use serde_json::Value;

#[derive(Default)]
pub struct OverlayAreas {
    include: Vec<[f64; 4]>,
    exclude: Vec<[f64; 4]>,
}

impl OverlayAreas {
    pub fn project(file: &Value, p: &Projection) -> Self {
        let mut areas = Self::default();
        // Older monitor selectors wrote rects. The game-frame editor writes rectangles.
        let modern = file["rectangles"].as_array();
        let reference = if modern.is_some() {
            p.capture
        } else {
            p.monitor
        };
        let fractional = matches!(
            file["coordinate_system"].as_str(),
            None | Some("" | "percentage")
        );
        for row in modern
            .or_else(|| file["rects"].as_array())
            .into_iter()
            .flatten()
        {
            let coords = if modern.is_some() {
                let Ok(coords) = serde_json::from_value::<[f64; 4]>(row["coordinates"].clone())
                else {
                    continue;
                };
                coords
            } else {
                let [Some(x), Some(y), Some(w), Some(h)] =
                    ["x", "y", "w", "h"].map(|key| row[key].as_f64())
                else {
                    continue;
                };
                [x, y, w, h]
            };
            let [mut x, mut y, mut w, mut h] = coords;
            if w <= 0. || h <= 0. {
                continue;
            }
            if fractional {
                x *= reference[2];
                y *= reference[3];
                w *= reference[2];
                h *= reference[3];
            }
            x += reference[0] - p.capture[0];
            y += reference[1] - p.capture[1];
            let sx = f64::from(p.image_size.0) / p.capture[2];
            let sy = f64::from(p.image_size.1) / p.capture[3];
            let rect = [x * sx, y * sy, (x + w) * sx, (y + h) * sy];
            if row["is_excluded"] == true {
                areas.exclude.push(rect);
            } else {
                areas.include.push(rect);
            }
        }
        areas
    }

    pub fn counts(&self) -> (usize, usize) {
        (self.include.len(), self.exclude.len())
    }

    pub fn rectangles(&self) -> impl Iterator<Item = ([f64; 4], bool)> + '_ {
        self.include
            .iter()
            .map(|r| (*r, false))
            .chain(self.exclude.iter().map(|r| (*r, true)))
    }

    pub fn mask_frame(&self, image: &mut DynamicImage) {
        match image {
            DynamicImage::ImageLuma8(gray) => self.mask_pixels(gray, Luma([0])),
            DynamicImage::ImageRgba8(rgba) => self.mask(rgba),
            _ => unreachable!("overlay capture only supplies Gray8 or RGBA8"),
        }
    }

    pub fn mask(&self, image: &mut RgbaImage) {
        self.mask_pixels(image, Rgba([0, 0, 0, 255]));
    }

    fn mask_pixels<P: Pixel<Subpixel = u8>>(&self, image: &mut ImageBuffer<P, Vec<u8>>, black: P) {
        if self.counts() == (0, 0) {
            return;
        }
        let (width, height) = image.dimensions();
        let clip = |[x, y, right, bottom]: [f64; 4]| {
            [
                (x.ceil() as u32).min(width),
                (y.ceil() as u32).min(height),
                (right.ceil() as u32).min(width),
                (bottom.ceil() as u32).min(height),
            ]
        };
        let channels = P::CHANNEL_COUNT as usize;
        if !self.include.is_empty() {
            let mut kept = ImageBuffer::from_pixel(width, height, black);
            for &rect in &self.include {
                let [x, y, right, bottom] = clip(rect);
                for row in y..bottom {
                    let start = (row as usize * width as usize + x as usize) * channels;
                    let end = start + (right - x) as usize * channels;
                    kept.as_mut()[start..end].copy_from_slice(&image.as_raw()[start..end]);
                }
            }
            *image = kept;
        }
        for &rect in &self.exclude {
            let [x, y, right, bottom] = clip(rect);
            for row in y..bottom {
                for col in x..right {
                    image.put_pixel(col, row, black);
                }
            }
        }
    }

    pub fn filter(&self, lines: &mut Vec<TextBox>) {
        if self.counts() == (0, 0) {
            return;
        }
        let keep = |line: &TextBox| {
            let [l, t, r, b] = line.bounds;
            let (x, y) = ((l + r) / 2., (t + b) / 2.);
            let contains = |a: &[f64; 4]| a[0] <= x && x < a[2] && a[1] <= y && y < a[3];
            (self.include.is_empty() || self.include.iter().any(contains))
                && !self.exclude.iter().any(contains)
        };
        lines.retain_mut(|line| {
            if line.words.is_empty() {
                return keep(line);
            }
            let count = line.words.len();
            line.words.retain(keep);
            if line.words.is_empty() {
                return false;
            }
            if line.words.len() < count {
                line.text = line.words.iter().map(|w| w.text.as_str()).collect();
                line.bounds = line.words[0].bounds;
                for word in &line.words[1..] {
                    for i in 0..2 {
                        line.bounds[i] = line.bounds[i].min(word.bounds[i]);
                        line.bounds[i + 2] = line.bounds[i + 2].max(word.bounds[i + 2]);
                    }
                }
            }
            true
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn legacy_monitor_and_game_areas_mask_the_same_scaled_capture() {
        let p = Projection {
            monitor: [-200., 0., 200., 100.],
            capture: [-150., 20., 100., 40.],
            image_size: (50, 20),
        };
        let game = json!({"rectangles":[{"coordinates":[0.,0.,0.6,1.]},
            {"coordinates":[0.2,0.,0.2,1.],"is_excluded":true}]});
        let monitor = json!({"coordinate_system":"pixels","rects":[{"x":50,"y":20,"w":60,"h":40},
            {"x":70,"y":20,"w":20,"h":40,"is_excluded":true}]});
        let white = Rgba([255; 4]);
        for file in [game, monitor] {
            let areas = OverlayAreas::project(&file, &p);
            let mut image = RgbaImage::from_pixel(50, 20, white);
            areas.mask(&mut image);
            let mut gray = DynamicImage::from(image::GrayImage::from_pixel(50, 20, Luma([255])));
            areas.mask_frame(&mut gray);
            assert_eq!(
                gray.as_luma8().unwrap(),
                &image::imageops::grayscale(&image)
            );
            assert_eq!(areas.counts(), (1, 1));
            for (x, _, pixel) in image.enumerate_pixels() {
                assert_eq!(*pixel == white, x < 10 || (20..30).contains(&x));
            }
            let word = |x: f64, text: &str| TextBox {
                bounds: [x, 0., x + 2., 2.],
                text: text.into(),
                ..Default::default()
            };
            let mut lines = vec![
                TextBox {
                    text: "名前".into(),
                    bounds: [0., 0., 14., 2.],
                    words: vec![word(0., "名"), word(12., "前")],
                    ..Default::default()
                },
                word(40., "外"),
            ];
            areas.filter(&mut lines);
            assert_eq!(lines.len(), 1);
            assert_eq!(lines[0].text, "名");
            assert_eq!(lines[0].bounds, [0., 0., 2., 2.]);
        }
    }

    #[test]
    fn exclusions_alone_allow_the_remainder_and_invalid_areas_do_nothing() {
        let p = Projection {
            monitor: [0., 0., 20., 10.],
            capture: [0., 0., 20., 10.],
            image_size: (20, 10),
        };
        let areas = OverlayAreas::project(
            &json!({"rects":[{"x":0.5,"y":0,"w":0.5,"h":1,"is_excluded":true}]}),
            &p,
        );
        let white = Rgba([255; 4]);
        let mut image = RgbaImage::from_pixel(20, 10, white);
        areas.mask(&mut image);
        for (x, _, pixel) in image.enumerate_pixels() {
            assert_eq!(*pixel == white, x < 10);
        }
        for file in [
            Value::Null,
            json!({"rects":[]}),
            json!({"rectangles":[{"coordinates":[0,0,0,2]},{}]}),
        ] {
            let areas = OverlayAreas::project(&file, &p);
            assert_eq!(areas.counts(), (0, 0));
            let mut same = image.clone();
            areas.mask(&mut same);
            assert_eq!(same, image);
        }
    }
}
