use crate::math::{DEG_TO_RAD, normalize_angle, sin_cos_f32};
use crate::page_layout::{EntityType, PageLayout, RotatedBox};
use crate::recognizer::words::expand_box_to_contain_box;

const IGNORED_SCRIPTS: &[&str] = &[
    "Arab", "Beng", "Cyrl", "Deva", "Geor", "Grek", "Gujr", "Hani", "Hebr", "Jpan", "Knda",
    "Kore", "Mlym", "Taml", "Telu", "Thai", "und",
];
const MIN_SINGLE_SYMBOL_LENGTH: f64 = 0.3;
pub const LAYOUT_RAD_TO_DEG: f32 = f32::from_bits(0x4265_2EE0);

pub fn layout_round_to_int(v: f32) -> i32 {
    let r = v.round();
    if r >= 2_147_483_648.0 {
        return i32::MAX;
    }
    if r <= -2_147_483_648.0 {
        return i32::MIN;
    }
    r as i32
}

pub fn layout_expand_box(src: &RotatedBox, dst: &mut RotatedBox) {
    let curve = dst.curve.take();
    expand_box_to_contain_box(src, dst);
    dst.curve = curve;
}

pub fn layout_containing_box(boxes: &[RotatedBox]) -> RotatedBox {
    let mut angle = 0.0f32;
    let n = boxes.len();
    if n == 1 {
        angle = normalize_angle(boxes[0].angle);
    } else if n > 1 {
        let mut s = 0.0f32;
        let mut c = 0.0f32;
        for b in boxes {
            let (sn, cs) = sin_cos_f32(b.angle * DEG_TO_RAD);
            s += sn;
            c += cs;
        }
        let abs_s = s.abs();
        if c.abs() > 1e-5 || abs_s > 1e-5 {
            angle = if abs_s > 1e-5 || c > (n as f32) * -0.99999 {
                s.atan2(c) * LAYOUT_RAD_TO_DEG
            } else {
                180.0
            };
        } else {
            let mut best = 180.0f32;
            angle = 180.0;
            for b in boxes {
                let a = normalize_angle(b.angle);
                let alt = if a == -angle { angle.abs() } else { angle };
                if a.abs() < best {
                    angle = a;
                    best = a.abs();
                } else {
                    angle = alt;
                }
            }
        }
    }
    let mut out = RotatedBox {
        angle,
        ..Default::default()
    };
    for b in boxes {
        if out.width < 1 || out.height <= 0 {
            out.left = b.left;
            out.top = b.top;
            out.width = 1;
            out.height = 1;
        }
        layout_expand_box(b, &mut out);
    }
    out
}

fn resize_box(dw: i32, dh: i32, b: &mut RotatedBox) {
    b.width = (b.width + dw).max(0);
    b.height = (b.height + dh).max(0);
    let a = normalize_angle(b.angle);
    if a == 0.0 {
        b.left = (b.left as f32 + dw as f32 * -0.5) as i32;
        b.top = (b.top as f32 + dh as f32 * -0.5) as i32;
        return;
    }
    let l = b.left as f32;
    let t = b.top as f32;
    let nl = (b.left as f64 - dw as f64 * 0.5) as f32;
    let nt = (b.top as f64 - dh as f64 * 0.5) as f32;
    let (s, c) = sin_cos_f32(a * DEG_TO_RAD);
    let y = ((s * (nl - l)) + t) + (c * (nt - t));
    b.left = layout_round_to_int(((c * (nl - l)) + l) - (s * (nt - t)));
    b.top = layout_round_to_int(y);
}

fn rotate_box(cx: i32, cy: i32, a: f32, b: &mut RotatedBox) {
    let (s, c) = sin_cos_f32(a * DEG_TO_RAD);
    let x = b.left as f32;
    let y = b.top as f32;
    let fx = cx as f32;
    let fy = cy as f32;
    let ny = ((s * (x - fx)) + fy) + (c * (y - fy));
    b.left = layout_round_to_int(((c * (x - fx)) + fx) - (s * (y - fy)));
    b.top = layout_round_to_int(ny);
    b.angle = normalize_angle(a + b.angle);
}

pub fn layout_turn_clockwise(b: &mut RotatedBox) {
    let w = b.width;
    std::mem::swap(&mut b.width, &mut b.height);
    let (s, c) = sin_cos_f32(b.angle * DEG_TO_RAD);
    let ny = (s * w as f32) + b.top as f32;
    b.left = layout_round_to_int((c * w as f32) + b.left as f32);
    b.top = layout_round_to_int(ny);
    b.angle = normalize_angle(b.angle + 90.0);
}

fn turn_counter_clockwise(b: &mut RotatedBox) {
    let h = b.height;
    std::mem::swap(&mut b.width, &mut b.height);
    let (s, c) = sin_cos_f32(b.angle * DEG_TO_RAD);
    let ny = (c * h as f32) + b.top as f32;
    b.left = layout_round_to_int(b.left as f32 - (s * h as f32));
    b.top = layout_round_to_int(ny);
    b.angle = normalize_angle(b.angle + 270.0);
}

impl PageLayout {
    pub fn writing_direction(&self, e: usize) -> i32 {
        let mut i = e as i32;
        let mut guard_count = 0;
        while i >= 0 && (i as usize) < self.entities.len() && guard_count < 64 {
            let ent = &self.entities[i as usize];
            if ent.writing_direction.is_some() || ent.orientation.is_some() {
                return ent.writing_direction.unwrap_or(0);
            }
            i = ent.parent;
            guard_count += 1;
        }
        0
    }

    fn line_length(b: &RotatedBox, wd: i32) -> i32 {
        if wd == 2 { b.height } else { b.width }
    }

    fn depth_gap(&self, a: usize, b: usize) -> f64 {
        let ba = self.entities[a].box_.clone().unwrap_or_default();
        let bb = self.entities[b].box_.clone().unwrap_or_default();
        let mut u = ba.clone();
        layout_expand_box(&bb, &mut u);
        let wa = self.writing_direction(a);
        let d = Self::line_length(&u, wa)
            - (Self::line_length(&ba, wa) + Self::line_length(&bb, self.writing_direction(b)));
        d.max(0) as f64
    }

    fn recompute_space_break_boxes(&mut self, words: &[usize], children: &[Vec<usize>]) {
        if words.len() <= 1 {
            return;
        }
        for k in 0..(words.len() - 1) {
            let brk_ok = self.entities[words[k]]
                .word_break
                .as_ref()
                .is_some_and(|b| (b.kind & !1) == 2 && b.box_.is_some());
            if !brk_ok {
                continue;
            }
            let Some(&last_a) = children[words[k]].last() else {
                continue;
            };
            let Some(&first_b) = children[words[k + 1]].first() else {
                continue;
            };
            let gap = self.depth_gap(last_a, first_b);
            let wd = self.writing_direction(words[k]);
            let mut box_ = self.entities[words[k]]
                .word_break
                .as_ref()
                .unwrap()
                .box_
                .clone()
                .unwrap();
            let delta = (gap - Self::line_length(&box_, wd) as f64) as i32;
            if wd == 2 {
                resize_box(0, delta, &mut box_);
                box_.height = box_.height.max(1);
            } else {
                resize_box(delta, 0, &mut box_);
                box_.width = box_.width.max(1);
            }
            if let Some(ref mut wb) = self.entities[words[k]].word_break {
                wb.box_ = Some(box_);
            }
        }
    }

    fn expand_symbols(&mut self, symbols: &[usize], wd: i32, frame: &RotatedBox, pad_start: f32) {
        let n = symbols.len();
        if n < 1 {
            return;
        }
        let min_left = (pad_start + frame.left as f32) as i32;
        let mut b: Vec<RotatedBox> = symbols
            .iter()
            .map(|&s| self.entities[s].box_.clone().unwrap_or_default())
            .collect();
        for bk in &mut b {
            if wd == 2 {
                layout_turn_clockwise(bk);
            }
            rotate_box(frame.left, frame.top, -frame.angle, bk);
        }
        let gap = |b: &[RotatedBox], a: usize, c: usize| -> f32 {
            let first = if b[a].left > b[c].left { &b[c] } else { &b[a] };
            let g = b[a].left.max(b[c].left) - b[a].left.min(b[c].left) - first.width;
            g.max(0) as f32
        };
        for k in 0..n {
            let ki = k as isize;
            let left_neighbour = if wd == 1 { ki + 1 } else { ki - 1 };
            let right_neighbour = if wd == 1 { ki - 1 } else { ki + 1 };
            let mut delta = 0.0f32;
            if n == 1 {
                let min_length = (MIN_SINGLE_SYMBOL_LENGTH * b[k].height as f64) as i32;
                if b[k].width < min_length {
                    delta = (min_length - b[k].width) as f32;
                }
            } else {
                if left_neighbour >= 0 && (left_neighbour as usize) < n {
                    let f = if k == n - 1 { 0.8 } else { 0.4 };
                    delta = f * gap(&b, k, left_neighbour as usize);
                }
                if right_neighbour >= 0 && (right_neighbour as usize) < n {
                    let f = if k != 0 { 0.4 } else { 0.8 };
                    delta += f * gap(&b, k, right_neighbour as usize);
                }
            }
            let mut left = ((b[k].left as f64) + (delta as f64) * -0.5).round_ties_even() as i32;
            if min_left > left {
                delta -= (min_left - left) as f32;
                left = min_left;
            }
            if b[k].left < min_left {
                continue;
            }
            b[k].left = left;
            b[k].width = ((delta + b[k].width as f32) as i32).max(1);
        }
        for (k, bk) in b.iter_mut().enumerate() {
            rotate_box(frame.left, frame.top, frame.angle, bk);
            if wd == 2 {
                turn_counter_clockwise(bk);
            }
            let curve = self.entities[symbols[k]]
                .box_
                .as_ref()
                .and_then(|bx| bx.curve.clone());
            bk.curve = curve;
            self.entities[symbols[k]].box_ = Some(bk.clone());
        }
    }

    pub fn fill_symbol_gaps(&mut self) {
        let children = self.child_lists();
        for i in 0..self.entities.len() {
            if self.entities[i].entity_type != EntityType::Line {
                continue;
            }
            let words: Vec<usize> = self
                .descendants(Some(i), &children)
                .into_iter()
                .filter(|&w| self.entities[w].entity_type == EntityType::Word)
                .collect();
            if words.is_empty() {
                continue;
            }
            let ignored = self.entities[i]
                .recognizer_script_id
                .as_deref()
                .is_some_and(|id| IGNORED_SCRIPTS.contains(&id));
            if !ignored {
                let mut frame = self.entities[i].box_.clone().unwrap_or_default();
                frame.curve = None;
                let mut pad_start = 0.0f32;
                if let Some(ref d) = self.entities[i].detection {
                    let mut pads = [d.left_padding, d.right_padding];
                    let det_angle = d.detection_box.angle;
                    if self.writing_direction(i) == 2 {
                        layout_turn_clockwise(&mut frame);
                    }
                    if ((frame.angle - det_angle).abs() - 180.0).abs() < 0.01 {
                        pads.swap(0, 1);
                    }
                    pad_start = pads[0];
                }
                for &w in &words {
                    let wd = self.writing_direction(w);
                    self.expand_symbols(&children[w], wd, &frame, pad_start);
                }
            }
            self.recompute_space_break_boxes(&words, &children);
        }
        self.recompute_boxes_from_symbols();
    }

    pub fn recompute_boxes_from_symbols(&mut self) {
        let children = self.child_lists();
        let desc = self.descendants(None, &children);
        for &e in desc.iter().rev() {
            self.recompute_box_from_children(e, &children);
        }
    }

    pub fn recompute_box_from_children(&mut self, e: usize, children: &[Vec<usize>]) {
        let mut boxes = Vec::new();
        for &c in &children[e] {
            if let Some(ref b) = self.entities[c].box_ {
                boxes.push(b.clone());
            }
            if let Some(b) = self.entities[c].word_break.as_ref().and_then(|wb| wb.box_.as_ref()) {
                boxes.push(b.clone());
            }
        }
        if boxes.is_empty() {
            return;
        }
        let curve = self.entities[e].box_.as_ref().and_then(|b| b.curve.clone());
        let mut out = layout_containing_box(&boxes);
        out.curve = curve;
        self.entities[e].box_ = Some(out);
    }
}
