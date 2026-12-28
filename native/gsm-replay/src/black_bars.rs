use kimochi_capture::{crop_rect, pixels::crop_pixels, Crop};

/// The banner describes the game picture. Only the crop editor and persisted
/// selection use coordinates relative to the entire decorated source.
#[derive(Debug, PartialEq)]
pub(super) struct Suggestion {
    pub picture: Crop,
    pub saved: Option<Crop>,
}

pub(super) fn detect(
    pixels: &[u8],
    width: u32,
    height: u32,
    client: Option<Crop>,
    previous: Option<Crop>,
) -> Option<Suggestion> {
    let picture = if let Some(area) = client {
        if (area.reference_width, area.reference_height) != (width, height)
            || (width as usize).checked_mul(height as usize)?.checked_mul(4)? != pixels.len()
        {
            return None;
        }
        let [x, y, w, h] = crop_rect(Some(area), width, height).ok()?;
        let previous = if let Some(saved) = previous {
            let [left, top, sw, sh] = crop_rect(Some(saved), width, height).ok()?;
            // A manual selection that includes the title bar is intentional.
            // Don't suggest removing it based on a black-bar check.
            if left < x || top < y || left + sw > x + w || top + sh > y + h {
                return None;
            }
            Some(Crop {
                x: left - x, y: top - y, width: sw, height: sh,
                reference_width: w, reference_height: h,
            })
        } else {
            None
        };
        let content = crop_pixels(pixels, width, [x, y, w, h]);
        change(&content, w, h, previous)?
    } else {
        change(pixels, width, height, previous)?
    };
    // Restoring the full game clears the override so future resizes stay automatic.
    let saved = (picture.width != picture.reference_width || picture.height != picture.reference_height)
        .then(|| Crop {
            x: picture.x + client.map_or(0, |c| c.x),
            y: picture.y + client.map_or(0, |c| c.y),
            reference_width: width,
            reference_height: height,
            ..picture
        });
    Some(Suggestion { picture, saved })
}

/// An explicit full-size rectangle means restore the full frame. No result
/// means that the picture is ambiguous or the saved crop already fits.
pub(super) fn change(pixels: &[u8], w: u32, h: u32, previous: Option<Crop>) -> Option<Crop> {
    let candidate = suggest(pixels, w, h);
    let Some(previous) = previous else {
        return candidate;
    };
    // Only monitor crops that match paired black margins; manual asymmetric
    // trims (such as removing a window title bar or HUD) must not trigger
    // restore-full-frame or black-bar replacement prompts.
    if !is_paired_crop(previous) {
        return None;
    }
    let current = crop_rect(Some(previous), w, h).ok()?;
    let next = match candidate {
        Some(crop) => crop,
        None if removed_edges_are_visible(pixels, w as usize, h as usize, current) => Crop {
            x: 0,
            y: 0,
            width: w,
            height: h,
            reference_width: w,
            reference_height: h,
        },
        None => return None,
    };
    // Comparing in today's source coordinates also handles window resizing.
    let proposed = [next.x, next.y, next.width, next.height];
    current
        .iter()
        .zip(proposed)
        .any(|(&a, b)| a.abs_diff(b) > 2)
        .then_some(next)
}

fn removed_edges_are_visible(pixels: &[u8], w: usize, h: usize, crop: [u32; 4]) -> bool {
    if w < 16 || h < 16 || w.checked_mul(h).and_then(|n| n.checked_mul(4)) != Some(pixels.len()) {
        return false;
    }
    // Require visible pixels distributed along each previously trimmed edge. A failed black-bar
    // detection by itself could just be a fade, a subtitle, or a stray cursor.
    let lit = |x, y| pixels[(y * w + x) * 4..][..3].iter().any(|&v| v > 32);
    let [x, y, width, height] = crop.map(|n| n as usize);
    let margins = [x, w - x - width, y, h - y - height];
    let mut counts = [0; 4];
    for i in 0..32 {
        let x = (2 * i + 1) * w / 64;
        let y = (2 * i + 1) * h / 64;
        for (count, (x, y)) in counts.iter_mut().zip([
            ((w / 200).min(margins[0] / 2), y),
            (w - 1 - (w / 200).min(margins[1] / 2), y),
            (x, (h / 200).min(margins[2] / 2)),
            (x, h - 1 - (h / 200).min(margins[3] / 2)),
        ]) {
            *count += u32::from(lit(x, y));
        }
    }
    margins
        .into_iter()
        .zip(counts)
        .all(|(margin, lit)| margin == 0 || lit >= 8)
}

fn is_paired_margin(near: usize, far: usize, extent: usize) -> bool {
    near.min(far) >= (extent / 100).max(3)
        && near.abs_diff(far) <= (extent / 500).max(2)
        && extent - near - far >= (extent / 7).max(8)
}

fn is_paired_crop(crop: Crop) -> bool {
    let (w, h) = (crop.reference_width as usize, crop.reference_height as usize);
    let left = crop.x as usize;
    let top = crop.y as usize;
    let Some(right) = w.checked_sub(left + crop.width as usize) else {
        return false;
    };
    let Some(bottom) = h.checked_sub(top + crop.height as usize) else {
        return false;
    };
    let sides = if left == 0 && right == 0 {
        false
    } else if is_paired_margin(left, right, w) {
        true
    } else {
        return false;
    };
    let ends = if top == 0 && bottom == 0 {
        false
    } else if is_paired_margin(top, bottom, h) {
        true
    } else {
        return false;
    };
    sides || ends
}

/// Suggest paired black margins in a full-resolution RGBA source frame.
/// A single scene can resemble letterboxing, so applying the result requires a user action.
pub(super) fn suggest(pixels: &[u8], width: u32, height: u32) -> Option<Crop> {
    let (w, h) = (width as usize, height as usize);
    if w < 16 || h < 16 || w.checked_mul(h)?.checked_mul(4)? != pixels.len() {
        return None;
    }
    let (mut left, mut right, mut top, mut bottom) = (w, 0, h, 0);
    for (y, row) in pixels.chunks_exact(w * 4).enumerate() {
        let mut row = row.chunks_exact(4);
        if let Some(first) = row.position(|p| p[..3].iter().any(|&v| v > 12)) {
            // The iterator has already consumed the first lit pixel.
            let last = row
                .rposition(|p| p[..3].iter().any(|&v| v > 12))
                .map_or(first, |i| first + 1 + i);
            left = left.min(first);
            right = right.max(last);
            top = top.min(y);
            bottom = y;
        }
    }
    if left >= right || top >= bottom {
        return None;
    }

    let bright = |x: usize, y: usize| pixels[(y * w + x) * 4..][..3].iter().any(|&v| v > 32);
    // Require a substantial, nearly symmetric pair and a visible transition on
    // both sides. Text, a fade, or a single bright speck is weak evidence.
    let sides = is_paired_margin(left, w - 1 - right, w)
        && [left, right]
            .into_iter()
            .all(|x| (top..=bottom).filter(|&y| bright(x, y)).count() * 3 > bottom - top);
    let ends = is_paired_margin(top, h - 1 - bottom, h)
        && [top, bottom]
            .into_iter()
            .all(|y| (left..=right).filter(|&x| bright(x, y)).count() * 3 > right - left);
    if !sides && !ends {
        return None;
    }
    let (x, width) = if sides {
        (left, right - left + 1)
    } else {
        (0, w)
    };
    let (y, height) = if ends {
        (top, bottom - top + 1)
    } else {
        (0, h)
    };
    // Slim portrait games on wide monitors can fill less than a third of the
    // screen. Require coverage on the untrimmed axis to rule out isolated text.
    if (!ends && bottom - top + 1 < h / 2) || (!sides && right - left + 1 < w / 2) {
        return None;
    }
    // A small, unscaled game may be surrounded on all four sides. For this
    // case look for picture detail across the interior to avoid title cards.
    if sides && ends && width * height < w * h / 3 {
        let mut ranges = [(255u16, 0u16); 4];
        for row in 0..8 {
            let py = y + (2 * row + 1) * height / 16;
            for col in 0..8 {
                let px = x + (2 * col + 1) * width / 16;
                let rgb = &pixels[(py * w + px) * 4..][..3];
                let level = (u16::from(rgb[0]) + 2 * u16::from(rgb[1]) + u16::from(rgb[2])) / 4;
                let range = &mut ranges[(row / 4) * 2 + col / 4];
                range.0 = range.0.min(level);
                range.1 = range.1.max(level);
            }
        }
        if ranges.iter().filter(|(min, max)| max - min >= 20).count() < 3 {
            return None;
        }
    }
    Some(Crop {
        x: x as u32,
        y: y as u32,
        width: width as u32,
        height: height as u32,
        reference_width: w as u32,
        reference_height: h as u32,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn image(rect: [usize; 4], level: u8) -> Vec<u8> {
        let [x, y, w, h] = rect;
        let mut pixels = vec![0; 160 * 90 * 4];
        for row in y..y + h {
            for col in x..x + w {
                pixels[(row * 160 + col) * 4] = level;
            }
        }
        pixels
    }

    #[test]
    fn checks_inside_the_title_bar_and_saves_only_one_source_crop() {
        let client = Crop {
            x: 0, y: 12, width: 160, height: 90,
            reference_width: 160, reference_height: 102,
        };
        let mut decorated = vec![210; 160 * 12 * 4];
        decorated.extend(image([20, 0, 120, 90], 80));
        let detect_bars = |pixels: &[u8], previous| detect(pixels, 160, 102, Some(client), previous);
        let bars = detect_bars(&decorated, None).unwrap();
        assert_eq!((bars.picture.x, bars.picture.y, bars.picture.reference_height), (20, 0, 90));
        assert_eq!(bars.saved, Some(Crop { x: 20, width: 120, ..client }));
        assert_eq!(detect_bars(&decorated, bars.saved), None);
        decorated.fill(90);
        let restore = detect_bars(&decorated, bars.saved).unwrap();
        assert_eq!(restore.saved, None);
        assert_eq!((restore.picture.width, restore.picture.height), (160, 90));
        assert_eq!(detect_bars(&decorated, None), None);
        assert_eq!(detect_bars(&decorated, Some(client)), None);
        assert_eq!(detect_bars(&decorated, Some(Crop { y: 0, height: 102, ..client })), None);
    }

    #[test]
    fn returns_exact_paired_margins_in_source_pixels() {
        for rect in [
            [20, 0, 120, 90],
            [55, 0, 50, 90],
            [0, 10, 160, 70],
            [20, 10, 120, 70],
        ] {
            let crop = suggest(&image(rect, 90), 160, 90).unwrap();
            assert_eq!(
                [crop.x, crop.y, crop.width, crop.height],
                rect.map(|n| n as u32)
            );
            assert_eq!((crop.reference_width, crop.reference_height), (160, 90));
        }
    }

    #[test]
    fn follows_a_saved_crop_when_the_picture_changes_or_fills_the_window() {
        let pillarboxed = image([20, 0, 120, 90], 90);
        let saved = suggest(&pillarboxed, 160, 90).unwrap();
        let scaled_saved = Crop {
            x: 40,
            width: 240,
            height: 180,
            reference_width: 320,
            reference_height: 180,
            ..saved
        };
        assert_eq!(change(&pillarboxed, 160, 90, Some(scaled_saved)), None);
        let wider = image([8, 0, 144, 90], 90);
        assert_eq!(change(&wider, 160, 90, Some(saved)).unwrap().width, 144);
        let letterboxed = image([0, 9, 160, 72], 90);
        assert_eq!(change(&letterboxed, 160, 90, Some(saved)).unwrap().y, 9);
        let full = image([0, 0, 160, 90], 90);
        let restored = change(&full, 160, 90, Some(saved)).unwrap();
        assert_eq!(
            [restored.x, restored.y, restored.width, restored.height],
            [0, 0, 160, 90]
        );
        assert_eq!(change(&full, 160, 90, None), None);
        assert_eq!(
            change(&image([0, 12, 160, 78], 90), 160, 90, Some(saved)),
            Some(restored)
        );
        assert_eq!(
            change(&image([0, 0, 150, 90], 90), 160, 90, Some(saved)),
            None
        );
        assert_eq!(
            change(&image([0, 0, 160, 90], 0), 160, 90, Some(saved)),
            None
        );
        let mut sparse = pillarboxed;
        sparse[0] = 255;
        sparse[(160 * 90 - 1) * 4] = 255;
        assert_eq!(change(&sparse, 160, 90, Some(saved)), None);
    }

    #[test]
    fn ignores_manual_asymmetric_crops_like_window_title_bars() {
        let full = image([0, 0, 160, 90], 90);
        let pillarboxed = image([20, 0, 120, 90], 90);
        for custom in [
            // Top-only title bar trim
            Crop {
                x: 0,
                y: 12,
                width: 160,
                height: 78,
                reference_width: 160,
                reference_height: 90,
            },
            // Left-only sidebar trim
            Crop {
                x: 20,
                y: 0,
                width: 140,
                height: 90,
                reference_width: 160,
                reference_height: 90,
            },
            // Asymmetric horizontal margins
            Crop {
                x: 10,
                y: 0,
                width: 120,
                height: 90,
                reference_width: 160,
                reference_height: 90,
            },
            // Symmetric side crop combined with a top title bar trim
            Crop {
                x: 20,
                y: 12,
                width: 120,
                height: 78,
                reference_width: 160,
                reference_height: 90,
            },
        ] {
            assert_eq!(change(&full, 160, 90, Some(custom)), None);
            assert_eq!(change(&pillarboxed, 160, 90, Some(custom)), None);
        }
    }

    #[test]
    fn recognizes_a_small_unscaled_picture_with_black_borders_on_every_edge() {
        let rect = [48, 21, 64, 48];
        let mut pixels = image(rect, 80);
        for y in 21..69 {
            for x in 48..112 {
                pixels[(y * 160 + x) * 4 + 1] = ((x - 48) * 4) as u8;
            }
        }
        let crop = suggest(&pixels, 160, 90).unwrap();
        assert_eq!(
            [crop.x, crop.y, crop.width, crop.height],
            rect.map(|n| n as u32)
        );
    }

    #[test]
    fn declines_full_frame_dark_asymmetric_and_sparse_content() {
        for (rect, level) in [
            ([0, 0, 160, 90], 80),
            ([0, 0, 160, 90], 0),
            ([20, 0, 120, 90], 24),
            ([20, 0, 140, 90], 80),
            ([55, 33, 50, 24], 255),
            ([20, 70, 120, 9], 255),
        ] {
            assert!(suggest(&image(rect, level), 160, 90).is_none());
        }
        let mut subtitle = image([20, 0, 120, 90], 80);
        subtitle[(83 * 160 + 6) * 4] = 255;
        assert!(suggest(&subtitle, 160, 90).is_none());
    }
}
