use crate::layout::symbol_gaps::{
    LAYOUT_RAD_TO_DEG, layout_expand_box, layout_round_to_int, layout_turn_clockwise,
};
use crate::math::{DEG_TO_RAD, RBox, libcxx_sort, normalize_angle, sin_cos_f32, stable_sort};
use crate::page_layout::{Curve, EntityType, PageLayout, RotatedBox};

fn float_box(b: &RotatedBox) -> RBox {
    RBox::new(
        b.left as f32,
        b.top as f32,
        b.width as f32,
        b.height as f32,
        normalize_angle(b.angle),
    )
}

fn robust_angle(angles: &[f32]) -> f32 {
    if angles.is_empty() {
        return 0.0;
    }
    let dirs = [(1.0f32, 0.0f32), (0.0, 1.0), (-1.0, 0.0), (0.0, -1.0)];
    let mut votes = [0usize; 4];
    let mut unit = Vec::with_capacity(angles.len());
    for &a in angles {
        let (s, c) = sin_cos_f32(a * DEG_TO_RAD);
        let mut best = 0;
        for k in 1..4 {
            let cur = c * dirs[best].0 + s * dirs[best].1;
            let cand = c * dirs[k].0 + s * dirs[k].1;
            if cur < cand {
                best = k;
            }
        }
        votes[best] += 1;
        unit.push((c, s));
    }
    let mut dominant = 0;
    for k in 1..4 {
        if votes[dominant] < votes[k] {
            dominant = k;
        }
    }
    let dx = dirs[dominant].0;
    let dy = dirs[dominant].1;
    let mut keyed: Vec<(f32, f32, f32)> = unit
        .into_iter()
        .map(|(c, s)| (c, s, ((dx * s) - (dy * c)).atan2(dx * c + dy * s)))
        .collect();
    libcxx_sort(&mut keyed, |a, b| a.2 < b.2);
    let n = keyed.len();
    let mut mc = keyed[n / 2].0;
    let mut ms = keyed[n / 2].1;
    if n % 2 == 0 {
        mc = (mc + keyed[n / 2 - 1].0) * 0.5;
        ms = (ms + keyed[n / 2 - 1].1) * 0.5;
    }
    if ms == 0.0 && mc == 0.0 {
        return 0.0;
    }
    ms.atan2(mc) * LAYOUT_RAD_TO_DEG
}

fn build_curve(boxes: &[RotatedBox], robust: &RotatedBox, top_to_bottom: bool) -> Curve {
    let mut frame = robust.clone();
    if top_to_bottom {
        layout_turn_clockwise(&mut frame);
    }
    let mut pts: Vec<(f32, f32)> = Vec::with_capacity(boxes.len() * 2);
    let mut t = 0.0f32;
    for orig in boxes {
        let mut b = orig.clone();
        if top_to_bottom {
            layout_turn_clockwise(&mut b);
        }
        let x = b.left as f32;
        let y = b.top as f32;
        let w = b.width as f32;
        let h = b.height as f32;
        let p = if b.angle == 0.0 {
            [x, y, x + w, y, x + w, h + y, x, h + y]
        } else {
            let (s, c) = sin_cos_f32(b.angle * DEG_TO_RAD);
            let p2 = c * w + x;
            let p3 = s * w + y;
            [x, y, p2, p3, p2 - s * h, c * h + p3, x - s * h, c * h + y]
        };
        pts.push(((p[0] + p[6]) * 0.5, (p[1] + p[7]) * 0.5));
        pts.push(((p[2] + p[4]) * 0.5, (p[3] + p[5]) * 0.5));
        if t < h {
            t = h;
        }
    }
    let (dir_s, dir_c) = sin_cos_f32(frame.angle * DEG_TO_RAD);
    let ox = frame.left as f32;
    let oy = frame.top as f32;
    let key = |q: &(f32, f32)| dir_c * (q.0 - ox) + dir_s * (q.1 - oy);
    libcxx_sort(&mut pts, |a, b| key(a) < key(b));
    let mut mid: Vec<(f32, f32)> = Vec::new();
    let n = pts.len();
    if n > 1 {
        mid.push(pts[0]);
        for &pt in &pts[1..n - 1] {
            let last = *mid.last().unwrap();
            let dx = pt.0 - last.0;
            let dy = pt.1 - last.1;
            if dx * dx + dy * dy > t * (t * 0.25) {
                mid.push(pt);
            }
        }
    }
    if n > 0 {
        mid.push(pts[n - 1]);
    }
    let mut top = Vec::new();
    let mut bottom = Vec::new();
    let half = t * 0.5;
    for i in 1..mid.len() {
        let a = mid[i - 1];
        let b = mid[i];
        let (s, c) = sin_cos_f32((b.0 - a.0).atan2(a.1 - b.1));
        let cx = c * half;
        let cy = s * half;
        top.push((a.0 - cx, a.1 - cy));
        bottom.push((cx + a.0, cy + a.1));
        if i + 1 == mid.len() {
            top.push((b.0 - cx, b.1 - cy));
            bottom.push((cx + b.0, cy + b.1));
        }
    }
    let mut c = Curve {
        points: Vec::new(),
        thickness: t as f64,
        top_to_bottom: Some(top_to_bottom),
    };
    for k in 0..top.len().min(bottom.len()) {
        let x = (top[k].0 + bottom[k].0) * 0.5;
        let y = (top[k].1 + bottom[k].1) * 0.5;
        if k > 0
            && let Some(&(lx, ly)) = c.points.last()
            && (lx as f32) == x
            && (ly as f32) == y
        {
            continue;
        }
        c.points.push((x as f64, y as f64));
    }
    c
}

impl PageLayout {
    pub fn robust_box_estimation(&mut self, e: usize, children: &[Vec<usize>]) {
        let mut boxes = Vec::new();
        for d in self.descendants(Some(e), children) {
            let ent = &self.entities[d];
            if ent.entity_type == EntityType::Symbol {
                boxes.push(ent.box_.clone().unwrap_or_default());
            }
            if ent.entity_type == EntityType::Word
                && let Some(b) = ent.word_break.as_ref().and_then(|wb| wb.box_.as_ref())
            {
                boxes.push(b.clone());
            }
        }
        if boxes.is_empty() {
            return;
        }
        let angles: Vec<f32> = boxes.iter().map(|b| b.angle).collect();
        let angle = robust_angle(&angles);
        let mut out = RotatedBox {
            angle,
            ..Default::default()
        };
        for b in &boxes {
            if out.width < 1 || out.height <= 0 {
                out.left = b.left;
                out.top = b.top;
                out.width = 1;
                out.height = 1;
            }
            layout_expand_box(b, &mut out);
        }
        if matches!(
            self.entities[e].entity_type,
            EntityType::Word | EntityType::Line
        ) {
            let (rs, rc) = sin_cos_f32(angle * DEG_TO_RAD);
            let mut min_cos = 1.0f32;
            for &a in &angles {
                let (ras, rac) = sin_cos_f32(a * DEG_TO_RAD);
                let d = (rs * ras) + (rc * rac);
                if d < min_cos {
                    min_cos = d;
                }
            }
            if (min_cos as f64) < 0.99 {
                out.curve = Some(build_curve(
                    &boxes,
                    &out,
                    self.entities[e].writing_direction == Some(2),
                ));
            }
        }
        self.entities[e].box_ = Some(out);
    }

    fn canonicalize_min_abs_angle(b: &mut RotatedBox) {
        let mut i = b.angle;
        let a = normalize_angle(i);
        let mut v = if a <= 45.0 { a } else { a - 360.0 };
        while v < -45.0 {
            let (s, c) = sin_cos_f32(i * DEG_TO_RAD);
            let w = b.width as f32;
            let l = layout_round_to_int((c * w) + b.left as f32);
            let t = layout_round_to_int((s * w) + b.top as f32);
            b.left = l;
            b.top = t;
            std::mem::swap(&mut b.width, &mut b.height);
            i = normalize_angle(i + 90.0);
            v += 90.0;
        }
        b.angle = v;
    }

    pub fn sort_children(&mut self, e: usize, children: &[Vec<usize>], track: &mut Vec<i32>) {
        let ch = &children[e];
        let Some(ref pbox) = self.entities[e].box_ else {
            return;
        };
        let neg_angle = -float_box(pbox).angle;
        let order = self.entities[e].textline_order.unwrap_or(0);
        let direction = self.entities[e].writing_direction.unwrap_or(0);
        let keys: Vec<Option<RotatedBox>> = ch
            .iter()
            .map(|&c| {
                let mut b = self.entities[c].box_.clone()?;
                let (rs, rc) = sin_cos_f32(neg_angle * DEG_TO_RAD);
                let x = b.left as f32;
                let y = b.top as f32;
                let ny = (rs * x) + (rc * y);
                b.left = layout_round_to_int((rc * x) - (rs * y));
                b.top = layout_round_to_int(ny);
                b.angle = normalize_angle(neg_angle + b.angle);
                Self::canonicalize_min_abs_angle(&mut b);
                Some(b)
            })
            .collect();
        let less = |ia: usize, ib: usize| -> bool {
            let Some(ref a) = keys[ia] else {
                return false;
            };
            let Some(ref b) = keys[ib] else {
                return true;
            };
            if (order & !1) == 2 {
                let cb = (b.height as f64 * 0.5 + b.top as f64) as i32;
                let ca = (a.height as f64 * 0.5 + a.top as f64) as i32;
                if a.top + a.height <= cb || a.top > cb || b.top + b.height <= ca || b.top > ca {
                    return if order == 2 { ca < cb } else { ca > cb };
                }
                return if direction != 0 {
                    a.left + a.width > b.left + b.width
                } else {
                    a.left < b.left
                };
            }
            let ca = (a.width as f64 * 0.5 + a.left as f64) as i32;
            let cb = (b.width as f64 * 0.5 + b.left as f64) as i32;
            if a.left + a.width < cb || a.left > cb || b.left + b.width < ca || b.left > ca {
                return if order != 0 { ca > cb } else { ca < cb };
            }
            if direction == 2 {
                a.top < b.top
            } else {
                a.top > b.top
            }
        };
        let n = ch.len();
        let mut priority = vec![0usize; n];
        for i in 0..n {
            for j in 0..n {
                if i != j && less(i, j) {
                    priority[j] += 1;
                }
            }
        }
        let mut idx: Vec<usize> = (0..n).collect();
        stable_sort(&mut idx, |&a, &b| priority[a] < priority[b]);
        let mut new_order: Vec<usize> = (0..self.entities.len()).collect();
        for k in 0..n {
            new_order[ch[k]] = ch[idx[k]];
        }
        let remap = self.reorder(&new_order);
        for t in track.iter_mut() {
            if *t >= 0 {
                *t = remap[*t as usize];
            }
        }
    }

    pub fn fit_boxes(&mut self, lines: &mut Vec<i32>) {
        let track = |lines: &mut Vec<i32>, remap: &[i32]| {
            for t in lines.iter_mut() {
                if *t >= 0 {
                    *t = remap[*t as usize];
                } else {
                    *t = -1;
                }
            }
        };
        let remap = self.reorder_using_dfs();
        track(lines, &remap);
        let children = self.child_lists();
        let desc = self.descendants(None, &children);
        for &e in desc.iter().rev() {
            self.robust_box_estimation(e, &children);
        }
        self.recompute_confidences_from_symbols();
        let children = self.child_lists();
        let mut delete = vec![false; self.entities.len()];
        for i in 0..self.entities.len() {
            if self.entities[i].entity_type != EntityType::Paragraph {
                continue;
            }
            if children[i].is_empty() {
                delete[i] = true;
                continue;
            }
            let p = &self.entities[i];
            if p.orientation.is_none()
                && p.writing_direction.is_none()
                && p.textline_order.is_none()
            {
                let c0 = children[i][0];
                let orient = self.entities[c0].orientation;
                let wd = self.entities[c0].writing_direction;
                let tlo = self.entities[c0].textline_order;
                self.entities[i].orientation = orient;
                self.entities[i].writing_direction = wd;
                self.entities[i].textline_order = tlo;
            }
        }
        let remap = self.delete_with_descendants(&delete);
        track(lines, &remap);
        let children = self.child_lists();
        for i in 0..self.entities.len() {
            if self.entities[i].entity_type == EntityType::Paragraph {
                self.sort_children(i, &children, lines);
            }
        }
    }
}
