use crate::math::{Point, Rect, Size};
use crate::recognizer::words::is_punctuation_text;
use std::collections::BTreeMap;

pub struct RecognizedLine {
    pub text: String,
    pub box_: Rect,
    pub words: Vec<(String, Rect)>,
    pub corners: Option<[Point; 4]>,
    pub vertical: Option<bool>,
}

#[derive(Clone, Debug)]
pub struct LayoutChar {
    pub text: String,
    pub box_: Rect,
}

#[derive(Clone, Debug)]
pub struct LayoutLine {
    pub text: String,
    pub box_: Rect,
    pub vertical: bool,
    pub chars: Vec<LayoutChar>,
    pub corners: Option<[Point; 4]>,
}

const LEAST_TILT: f64 = 3.0 * std::f64::consts::PI / 180.0;
const MOST_TILT_DIFFERENCE: f64 = 8.0 * std::f64::consts::PI / 180.0;

fn bounding_rect(points: &[Point]) -> Rect {
    let mut min_x = points[0].x;
    let mut max_x = points[0].x;
    let mut min_y = points[0].y;
    let mut max_y = points[0].y;
    for p in &points[1..] {
        min_x = min_x.min(p.x);
        max_x = max_x.max(p.x);
        min_y = min_y.min(p.y);
        max_y = max_y.max(p.y);
    }
    Rect::new(min_x, min_y, max_x - min_x, max_y - min_y)
}

impl LayoutLine {
    pub fn tilt(&self) -> Option<f64> {
        let Some(c) = self.corners else {
            return Some(0.0);
        };
        let s0 = (c[1].x - c[0].x).hypot(c[1].y - c[0].y);
        let s1 = (c[3].x - c[0].x).hypot(c[3].y - c[0].y);
        if s0.max(s1) < s0.min(s1) * 2.5 {
            return None;
        }
        let angle =
            ((c[1].y - c[0].y) + (c[2].y - c[3].y)).atan2((c[1].x - c[0].x) + (c[2].x - c[3].x));
        let half_pi = std::f64::consts::FRAC_PI_2;
        Some(angle - (angle / half_pi).round() * half_pi)
    }

    pub fn is_sideways(&self) -> bool {
        !self.vertical
            && self.box_.width < self.box_.height * 2.5
            && !self.text.is_empty()
            && self.text.chars().all(|c| {
                matches!(
                    c,
                    '0'..='9'
                        | 'A'..='Z'
                        | 'a'..='z'
                        | '０'..='９'
                        | 'Ａ'..='Ｚ'
                        | 'ａ'..='ｚ'
                        | '!'
                        | '?'
                        | '！'
                        | '？'
                )
            })
    }

    pub fn length(&self) -> f64 {
        let Some(c) = self.corners else {
            return self.box_.width.max(self.box_.height);
        };
        let s0 = (c[1].x - c[0].x).hypot(c[1].y - c[0].y);
        let s1 = (c[3].x - c[0].x).hypot(c[3].y - c[0].y);
        s0.max(s1)
    }

    fn turned_back(&self, angle: f64) -> Self {
        if angle == 0.0 {
            return self.clone();
        }
        let points = self.corners.unwrap_or([
            Point::new(self.box_.min_x(), self.box_.min_y()),
            Point::new(self.box_.max_x(), self.box_.min_y()),
            Point::new(self.box_.max_x(), self.box_.max_y()),
            Point::new(self.box_.min_x(), self.box_.max_y()),
        ]);
        let (s, c) = angle.sin_cos();
        let turned = points.map(|p| Point::new(p.x * c + p.y * s, -p.x * s + p.y * c));
        let mut line = self.clone();
        line.box_ = bounding_rect(&turned);
        line
    }
}

fn mean_tilt(lines: &[&LayoutLine]) -> f64 {
    let mut total = 0.0f64;
    let mut weighted = 0.0f64;
    for l in lines {
        if let Some(t) = l.tilt() {
            let len = l.length();
            total += len;
            weighted += t * len;
        }
    }
    if total <= 0.0 {
        return 0.0;
    }
    let mean = weighted / total;
    if mean.abs() < LEAST_TILT { 0.0 } else { mean }
}

fn shared_tilt(a: &LayoutLine, b: &LayoutLine) -> Option<f64> {
    if let (Some(ta), Some(tb)) = (a.tilt(), b.tilt())
        && (ta - tb).abs() > MOST_TILT_DIFFERENCE
    {
        return None;
    }
    Some(mean_tilt(&[a, b]))
}

fn is_next_row(next: &LayoutLine, after: &LayoutLine) -> bool {
    if next.vertical != after.vertical {
        return false;
    }
    let a = after.box_;
    let b = next.box_;
    let (size_a, size_b) = if after.vertical {
        (a.width, b.width)
    } else {
        (a.height, b.height)
    };
    let size = size_a.max(size_b);
    if size_a.min(size_b) < size * 0.6 {
        return false;
    }
    let gap = if after.vertical {
        a.min_x() - b.max_x()
    } else {
        b.min_y() - a.max_y()
    };
    let overlaps = if after.vertical {
        b.min_y() < a.max_y() && a.min_y() < b.max_y()
    } else {
        b.min_x() < a.max_x() && a.min_x() < b.max_x()
    };
    gap > -size * 0.5 && gap < size * 1.2 && overlaps
}

fn continues(next: &LayoutLine, line: &LayoutLine) -> bool {
    if !(next.vertical == line.vertical
        || (line.vertical && next.is_sideways())
        || (next.vertical && line.is_sideways()))
    {
        return false;
    }
    let vertical = line.vertical || next.vertical;
    let end = if vertical {
        line.box_.max_y()
    } else {
        line.box_.max_x()
    };
    let next_start = if vertical {
        next.box_.min_y()
    } else {
        next.box_.min_x()
    };
    let across = |b: Rect| {
        if vertical {
            (b.min_x(), b.max_x())
        } else {
            (b.min_y(), b.max_y())
        }
    };
    let (near, far) = across(line.box_);
    let (next_near, next_far) = across(next.box_);
    let size = far - near;
    let next_size = next_far - next_near;
    if size <= 0.0 || next_size <= 0.0 {
        return false;
    }
    far.min(next_far) - near.max(next_near) >= size.min(next_size) / 2.0
        && size.min(next_size) >= size.max(next_size) * 0.6
        && next_start >= end - size / 2.0
        && next_start <= end + size * 2.0
}

fn joins(a: &LayoutLine, b: &LayoutLine) -> bool {
    let Some(angle) = shared_tilt(a, b) else {
        return false;
    };
    let a = a.turned_back(angle);
    let b = b.turned_back(angle);
    continues(&b, &a) || continues(&a, &b) || is_next_row(&b, &a) || is_next_row(&a, &b)
}

fn in_rows<T>(items: Vec<T>, box_fn: impl Fn(&T) -> Rect, vertical: bool) -> Vec<T> {
    let across = |b: Rect| {
        if vertical {
            (-b.max_x(), -b.min_x())
        } else {
            (b.min_y(), b.max_y())
        }
    };
    let along = |b: Rect| if vertical { b.min_y() } else { b.min_x() };

    let mut keyed: Vec<(T, Rect)> = items
        .into_iter()
        .map(|it| {
            let b = box_fn(&it);
            (it, b)
        })
        .collect();
    keyed.sort_by(|a, b| across(a.1).0.total_cmp(&across(b.1).0));

    let mut rows: Vec<(f64, f64, Vec<(T, Rect)>)> = Vec::new();
    for item in keyed {
        let extent = across(item.1);
        if let Some(row) = rows.last_mut()
            && extent.1.min(row.1) - extent.0.max(row.0)
                >= (extent.1 - extent.0).max(row.1 - row.0) / 2.0
        {
            row.1 = row.1.max(extent.1);
            row.2.push(item);
        } else {
            rows.push((extent.0, extent.1, vec![item]));
        }
    }
    let mut out = Vec::new();
    for (_, _, mut row_items) in rows {
        row_items.sort_by(|a, b| along(a.1).total_cmp(&along(b.1)));
        for (it, _) in row_items {
            out.push(it);
        }
    }
    out
}

pub fn in_reading_order<T>(items: Vec<T>, line_fn: impl Fn(&T) -> &LayoutLine) -> Vec<T> {
    let n = items.len();
    if n <= 1 {
        return items;
    }
    let lines: Vec<&LayoutLine> = items.iter().map(&line_fn).collect();
    let mut parent: Vec<usize> = (0..n).collect();
    let root = |parent: &mut [usize], mut idx: usize| -> usize {
        while parent[idx] != idx {
            parent[idx] = parent[parent[idx]];
            idx = parent[idx];
        }
        idx
    };
    let mut tilts: Vec<Option<(f64, f64)>> = lines.iter().map(|l| l.tilt().map(|t| (t, t))).collect();
    for i in 0..n {
        for j in (i + 1)..n {
            if !joins(lines[i], lines[j]) {
                continue;
            }
            let a = root(&mut parent, i);
            let b = root(&mut parent, j);
            if a == b {
                continue;
            }
            if let (Some(ta), Some(tb)) = (tilts[a], tilts[b]) {
                let range = (ta.0.min(tb.0), ta.1.max(tb.1));
                if range.1 - range.0 > MOST_TILT_DIFFERENCE {
                    continue;
                }
                tilts[a] = Some(range);
            } else {
                tilts[a] = tilts[a].or(tilts[b]);
            }
            parent[b] = a;
        }
    }
    let mut members: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    for i in 0..n {
        let r = root(&mut parent, i);
        members.entry(r).or_default().push(i);
    }
    let paragraphs: Vec<(Vec<usize>, Rect)> = members
        .into_values()
        .map(|indices| {
            let vert_count = indices.iter().filter(|&&i| lines[i].vertical).count();
            let vertical = vert_count * 2 > indices.len();
            let group_lines: Vec<&LayoutLine> = indices.iter().map(|&i| lines[i]).collect();
            let angle = mean_tilt(&group_lines);
            let ordered = in_rows(
                indices.clone(),
                |&idx| lines[idx].turned_back(angle).box_,
                vertical,
            );
            let mut bounds: Option<Rect> = None;
            for &idx in &indices {
                let b = lines[idx].box_;
                bounds = Some(match bounds {
                    None => b,
                    Some(acc) => acc.union(b),
                });
            }
            (ordered, bounds.unwrap_or(Rect::ZERO))
        })
        .collect();
    let vert_all = lines.iter().filter(|l| l.vertical).count() * 2 > n;
    let ordered_paras = in_rows(paragraphs, |p| p.1, vert_all);

    let mut slots: Vec<Option<T>> = items.into_iter().map(Some).collect();
    let mut result = Vec::with_capacity(n);
    for (indices, _) in ordered_paras {
        for idx in indices {
            if let Some(it) = slots[idx].take() {
                result.push(it);
            }
        }
    }
    result
}

fn is_gap_barrier(c: &LayoutChar) -> bool {
    c.text.is_empty()
        || c.text.chars().all(char::is_whitespace)
        || is_punctuation_text(&c.text)
}

fn refine_char_boxes(chars: &[LayoutChar], vertical: bool) -> Vec<LayoutChar> {
    if chars.is_empty() {
        return Vec::new();
    }
    let start = |b: Rect| if vertical { b.min_y() } else { b.min_x() };
    let end = |b: Rect| if vertical { b.max_y() } else { b.max_x() };
    let cross_near = |b: Rect| if vertical { b.min_x() } else { b.min_y() };
    let cross_far = |b: Rect| if vertical { b.max_x() } else { b.max_y() };

    let mut band_near = f64::INFINITY;
    let mut band_far = f64::NEG_INFINITY;
    for c in chars {
        if c.text.chars().all(char::is_whitespace) {
            continue;
        }
        band_near = band_near.min(cross_near(c.box_));
        band_far = band_far.max(cross_far(c.box_));
    }
    if !band_near.is_finite() || !band_far.is_finite() {
        return chars.to_vec();
    }
    let band_extent = (band_far - band_near).max(1.0);
    let max_gap = band_extent * 0.65;
    let max_reach = band_extent * 0.2;

    // Only bridge small gaps between adjacent non-punctuation, non-whitespace characters.
    // Never mirror gaps onto the outer edges of the line or across punctuation/spaces.
    let reach: Vec<f64> = chars
        .windows(2)
        .map(|w| {
            if is_gap_barrier(&w[0]) || is_gap_barrier(&w[1]) {
                return 0.0;
            }
            let gap = start(w[1].box_) - end(w[0].box_);
            if gap > 0.0 && gap <= max_gap {
                (gap * 0.5).min(max_reach)
            } else {
                0.0
            }
        })
        .collect();

    chars
        .iter()
        .enumerate()
        .map(|(index, c)| {
            if c.text.chars().all(char::is_whitespace) {
                return c.clone();
            }
            let (before, after) = if is_gap_barrier(c) {
                (0.0, 0.0)
            } else {
                (
                    if index > 0 { reach[index - 1] } else { 0.0 },
                    if index < reach.len() { reach[index] } else { 0.0 },
                )
            };
            let a0 = start(c.box_) - before;
            let a1 = end(c.box_) + after;
            // Every visible character on the line shares the full line cross-axis extent
            // (full height for horizontal lines, full width for vertical lines).
            let b = if vertical {
                Rect::new(band_near, a0, band_extent, (a1 - a0).max(1.0))
            } else {
                Rect::new(a0, band_near, (a1 - a0).max(1.0), band_extent)
            };
            LayoutChar {
                text: c.text.clone(),
                box_: b,
            }
        })
        .collect()
}

/// Lay out a recognized line with tight symbol boxes.
pub fn lay_out_exact(line: &RecognizedLine, size: Size) -> LayoutLine {
    let to_pixels = |b: Rect| {
        Rect::new(
            b.min_x() * size.width,
            b.min_y() * size.height,
            b.width * size.width,
            b.height * size.height,
        )
    };
    let line_box = to_pixels(line.box_);
    let word_boxes: Vec<Rect> = line.words.iter().map(|(_, b)| to_pixels(*b)).collect();
    let is_vertical = line.vertical.unwrap_or_else(|| {
        if word_boxes.len() > 1 {
            let first = word_boxes[0];
            let last = *word_boxes.last().unwrap();
            (last.mid_y() - first.mid_y()).abs() > (last.mid_x() - first.mid_x()).abs()
        } else {
            line_box.height > line_box.width * 1.5
        }
    });

    let mut chars = Vec::new();
    let mut add = |text: &str, b: Rect| {
        let characters: Vec<String> = text.chars().map(|c| c.to_string()).collect();
        if characters.is_empty() {
            return;
        }
        let count = characters.len() as f64;
        for (index, ch) in characters.into_iter().enumerate() {
            let i = index as f64;
            let rect = if is_vertical {
                Rect::new(
                    b.min_x(),
                    b.min_y() + b.height * i / count,
                    b.width,
                    b.height / count,
                )
            } else {
                Rect::new(
                    b.min_x() + b.width * i / count,
                    b.min_y(),
                    b.width / count,
                    b.height,
                )
            };
            chars.push(LayoutChar {
                text: ch,
                box_: rect,
            });
        }
    };

    if line.words.is_empty() {
        add(&line.text, line_box);
    } else {
        let mut remaining = line.text.as_str();
        let mut previous: Option<Rect> = None;
        for ((wtext, _), &wbox) in line.words.iter().zip(word_boxes.iter()) {
            if let Some(pos) = remaining.find(wtext.as_str()) {
                let between = &remaining[..pos];
                if !between.is_empty()
                    && let Some(prev) = previous
                {
                    let gap = if is_vertical {
                        Rect::new(
                            wbox.min_x(),
                            prev.max_y(),
                            wbox.width,
                            (wbox.min_y() - prev.max_y()).max(1.0),
                        )
                    } else {
                        Rect::new(
                            prev.max_x(),
                            wbox.min_y(),
                            (wbox.min_x() - prev.max_x()).max(1.0),
                            wbox.height,
                        )
                    };
                    add(between, gap);
                }
                remaining = &remaining[pos + wtext.len()..];
            }
            add(wtext, wbox);
            previous = Some(wbox);
        }
    }

    let chars = refine_char_boxes(&chars, is_vertical);

    let text: String = chars.iter().map(|c| c.text.as_str()).collect();
    let out_chars: Vec<LayoutChar> = chars
        .into_iter()
        .map(|c| LayoutChar {
            text: c.text,
            box_: Rect::new(
                c.box_.min_x() / size.width,
                c.box_.min_y() / size.height,
                c.box_.width / size.width,
                c.box_.height / size.height,
            ),
        })
        .collect();

    LayoutLine {
        text,
        box_: line.box_,
        vertical: is_vertical,
        chars: out_chars,
        corners: line.corners,
    }
}
