use crate::math::{IndexPair, OverlapInfo, RBox, compute_overlaps, normalize_angle};
use crate::page_layout::{EntityType, PageLayout, RotatedBox};
use std::collections::HashMap;
use std::collections::HashSet;

struct LineWords {
    line: usize,
    words: Vec<usize>,
    counts: Vec<i32>,
}

impl PageLayout {
    pub fn child_lists(&self) -> Vec<Vec<usize>> {
        let mut children = vec![Vec::new(); self.entities.len()];
        for (i, e) in self.entities.iter().enumerate() {
            if e.parent >= 0 && (e.parent as usize) < self.entities.len() {
                children[e.parent as usize].push(i);
            }
        }
        children
    }

    pub fn descendants(&self, of: Option<usize>, children: &[Vec<usize>]) -> Vec<usize> {
        let mut out: Vec<usize> = match of {
            Some(e) => children[e].clone(),
            None => self
                .entities
                .iter()
                .enumerate()
                .filter_map(|(i, e)| {
                    (e.parent < 0 || (e.parent as usize) >= self.entities.len()).then_some(i)
                })
                .collect(),
        };
        let mut k = 0usize;
        while k < out.len() {
            let cur = out[k];
            out.extend_from_slice(&children[cur]);
            k += 1;
        }
        out
    }

    pub fn text(&self, e: usize, children: &[Vec<usize>], own_text: bool) -> String {
        if own_text
            && let Some(ref t) = self.entities[e].text
            && !t.is_empty()
        {
            return t.clone();
        }
        let mut out = String::new();
        for &c in &children[e] {
            let t = self.text(c, children, true);
            if t.is_empty() {
                continue;
            }
            out.push_str(&t);
            match self.entities[c].entity_type {
                EntityType::Paragraph | EntityType::Block => out.push('\n'),
                EntityType::Line => out.push(' '),
                EntityType::Symbol => {}
                EntityType::Word => match self.entities[c]
                    .word_break
                    .as_ref()
                    .map(|b| b.kind)
                    .unwrap_or(0)
                {
                    1 => {}
                    4 => out.push('-'),
                    _ => out.push(' '),
                },
            }
        }
        let bytes = out.as_bytes();
        let mut end = bytes.len();
        while end > 0 && matches!(bytes[end - 1], b' ' | b'\t' | b'\n') {
            end -= 1;
        }
        out.truncate(end);
        out
    }

    pub fn reorder(&mut self, order: &[usize]) -> Vec<i32> {
        let n = self.entities.len();
        let mut new_index = vec![-1i32; n];
        for (k, &i) in order.iter().enumerate() {
            new_index[i] = k as i32;
        }
        let mut next = Vec::with_capacity(order.len());
        for &i in order {
            let mut e = self.entities[i].clone();
            if e.parent >= 0 {
                e.parent = if (e.parent as usize) < new_index.len() {
                    new_index[e.parent as usize]
                } else {
                    -1
                };
            }
            next.push(e);
        }
        self.entities = next;
        new_index
    }

    pub fn delete_with_descendants(&mut self, marked: &[bool]) -> Vec<i32> {
        let children = self.child_lists();
        let mut delete = marked.to_vec();
        for (i, &m) in marked.iter().enumerate() {
            if m {
                for d in self.descendants(Some(i), &children) {
                    delete[d] = true;
                }
            }
        }
        let keep: Vec<usize> = (0..self.entities.len()).filter(|&i| !delete[i]).collect();
        self.reorder(&keep)
    }

    pub fn reorder_using_dfs(&mut self) -> Vec<i32> {
        let children = self.child_lists();
        let mut order = Vec::with_capacity(self.entities.len());
        let mut stack: Vec<usize> = (0..self.entities.len())
            .rev()
            .filter(|&i| {
                self.entities[i].parent < 0 || (self.entities[i].parent as usize) >= self.entities.len()
            })
            .collect();
        while let Some(e) = stack.pop() {
            order.push(e);
            for &c in children[e].iter().rev() {
                stack.push(c);
            }
        }
        self.reorder(&order)
    }

    pub fn recompute_line_texts(&mut self) {
        let children = self.child_lists();
        for i in 0..self.entities.len() {
            if self.entities[i].entity_type == EntityType::Line {
                self.entities[i].text = None;
                let t = self.text(i, &children, true);
                self.entities[i].text = Some(t);
            }
        }
    }

    pub fn set_detection_confidence(&mut self) {
        for e in &mut self.entities {
            if e.entity_type == EntityType::Line {
                e.detection_confidence = e
                    .detection
                    .as_ref()
                    .map(|d| d.sum_raw_boxes_scores / d.num_raw_boxes as f32);
            }
        }
    }

    pub fn confidence_filter(&mut self) {
        const W_REC: f32 = 3.1155417;
        const W_DET: f32 = 7.5824437;
        const W_GARBAGE: f32 = -8.527104;
        const W_DIR: f32 = 3.6975038;
        const BIAS: f32 = -8.170908;
        let threshold = -((1.0f32 / 0.45f32) - 1.0).ln();
        let n = self.entities.len();
        let mut has_word = vec![false; n];
        for e in &self.entities {
            if e.entity_type == EntityType::Word && e.parent >= 0 && (e.parent as usize) < n {
                has_word[e.parent as usize] = true;
            }
        }
        let mut delete = vec![false; n];
        for (i, e) in self.entities.iter().enumerate() {
            if e.entity_type != EntityType::Line {
                continue;
            }
            let rec = e.confidence.unwrap_or(0.0);
            if rec == 0.0 || !has_word[i] {
                delete[i] = true;
                continue;
            }
            let Some(ref d) = e.detection else {
                continue;
            };
            let garbage = d.garbage_prob.unwrap_or(0.0);
            let score = BIAS
                + (((rec * W_REC + garbage * W_GARBAGE)
                    + e.detection_confidence.unwrap_or(0.0) * W_DET)
                    + e.direction_confidence.unwrap_or(0.0) * W_DIR);
            if !(score >= threshold) {
                delete[i] = true;
            }
        }
        self.delete_with_descendants(&delete);
    }

    fn opt_float_box(b: Option<&RotatedBox>) -> RBox {
        match b {
            Some(b) => RBox::new(
                b.left as f32,
                b.top as f32,
                b.width as f32,
                b.height as f32,
                normalize_angle(b.angle),
            ),
            None => RBox::default(),
        }
    }

    fn overlaps_by_box(boxes: &[RBox], split: Option<usize>) -> Vec<Vec<(usize, OverlapInfo)>> {
        let mut out = vec![Vec::new(); boxes.len()];
        for (pair, info) in compute_overlaps(boxes, split) {
            out[pair.a].push((pair.b, info));
        }
        for list in &mut out {
            list.sort_by_key(|&(other, _)| other);
        }
        out
    }

    fn common_chars_portion(a: &str, b: &str) -> (bool, f32) {
        let ab = a.as_bytes();
        let bb = b.as_bytes();
        if ab == bb {
            return (true, 1.0);
        }
        let mut count = [0i32; 256];
        for &c in bb {
            count[c as usize] += 1;
        }
        for &c in ab {
            count[c as usize] -= 1;
        }
        let missing: i32 = count.iter().map(|&v| v.max(0)).sum();
        (false, 1.0 - (missing as f32) / (bb.len().max(1) as f32))
    }

    fn support(&self, lw: &LineWords, li: usize, pruned: &HashSet<IndexPair>) -> f32 {
        let mut sup = 0.0f32;
        for (k, &wi) in lw.words.iter().enumerate() {
            if !pruned.contains(&IndexPair { a: li, b: k }) {
                sup += self.entities[wi].confidence.unwrap_or(0.0) * lw.counts[k] as f32;
            }
        }
        sup
    }

    fn recompute_line_confidence(&mut self, lw: &LineWords, li: usize, pruned: &HashSet<IndexPair>) {
        let mut sum = 0.0f64;
        let mut count = 0i32;
        for (k, &wi) in lw.words.iter().enumerate() {
            if !pruned.contains(&IndexPair { a: li, b: k }) {
                sum += (self.entities[wi].confidence.unwrap_or(0.0) * lw.counts[k] as f32) as f64;
                count += lw.counts[k];
            }
        }
        self.entities[lw.line].confidence = Some(if count > 0 {
            (sum / count as f64) as f32
        } else {
            0.0
        });
    }

    fn prune_overlap(
        &self,
        lines: &[LineWords],
        oi: usize,
        pi: usize,
        word_overlap: f64,
        conf_diff: f64,
        pruned: &mut HashSet<IndexPair>,
    ) {
        const EXACT_MATCH: f32 = 0.5;
        const COMMON_CHARS: f32 = 0.6;
        let p = &lines[pi];
        let o = &lines[oi];
        let mut boxes = Vec::with_capacity(p.words.len() + o.words.len());
        for &w in &p.words {
            boxes.push(Self::opt_float_box(self.entities[w].box_.as_ref()));
        }
        for &w in &o.words {
            boxes.push(Self::opt_float_box(self.entities[w].box_.as_ref()));
        }
        let n = p.words.len();
        let overlaps = Self::overlaps_by_box(&boxes, Some(n));
        for a in 0..n {
            if pruned.contains(&IndexPair { a: pi, b: a }) {
                continue;
            }
            let w = &self.entities[p.words[a]];
            for &(other, info) in &overlaps[a] {
                let b = other - n;
                if pruned.contains(&IndexPair { a: oi, b }) {
                    continue;
                }
                let ow = &self.entities[o.words[b]];
                let ov = info.over_first;
                if (EXACT_MATCH as f64) >= (ov as f64) && word_overlap >= (ov as f64) {
                    continue;
                }
                let (exact, portion) = Self::common_chars_portion(
                    ow.text.as_deref().unwrap_or(""),
                    w.text.as_deref().unwrap_or(""),
                );
                let exact_test = EXACT_MATCH < ov && exact;
                let prune = if word_overlap >= (ov as f64) {
                    exact_test
                } else {
                    let keep = conf_diff
                        <= ((w.confidence.unwrap_or(0.0) - ow.confidence.unwrap_or(0.0)) as f64)
                        && COMMON_CHARS > portion;
                    !keep || exact_test
                };
                if prune {
                    pruned.insert(IndexPair { a: pi, b: a });
                }
            }
        }
    }

    pub fn prune_overlapping_words(&mut self) {
        let children = self.child_lists();
        let mut lines = Vec::new();
        let mut order: Vec<(f32, usize)> = Vec::new();
        for li in self.descendants(None, &children) {
            if self.entities[li].entity_type != EntityType::Line {
                continue;
            }
            let words: Vec<usize> = self
                .descendants(Some(li), &children)
                .into_iter()
                .filter(|&w| self.entities[w].entity_type == EntityType::Word)
                .collect();
            let mut counts = Vec::with_capacity(words.len());
            let mut total = 0.0f64;
            let mut total_count = 0i32;
            for &wi in &words {
                let mut count = 0i32;
                let mut sum = 0.0f64;
                for si in self.descendants(Some(wi), &children) {
                    if self.entities[si].entity_type == EntityType::Symbol
                        && let Some(c) = self.entities[si].confidence
                    {
                        count += 1;
                        sum += c as f64;
                    }
                }
                self.entities[wi].confidence = Some(if count <= 0 {
                    0.0
                } else {
                    (sum / count as f64) as f32
                });
                counts.push(count);
                total += sum;
                total_count += count;
            }
            self.entities[li].confidence = Some(if total > 0.0 {
                (total / total_count as f64) as f32
            } else {
                0.0
            });
            order.push((total as f32, lines.len()));
            lines.push(LineWords {
                line: li,
                words,
                counts,
            });
        }
        order.sort_by(|a, b| {
            if a.0 != b.0 {
                b.0.total_cmp(&a.0)
            } else {
                b.1.cmp(&a.1)
            }
        });
        self.prune_overlapping_lines(&lines, &order);
    }

    fn prune_overlapping_lines(&mut self, lines: &[LineWords], order: &[(f32, usize)]) {
        let iou_threshold = (0.6f32) as f64;
        let overlap_threshold = (0.6f32) as f64;
        let line_boxes: Vec<RBox> = lines
            .iter()
            .map(|lw| Self::opt_float_box(self.entities[lw.line].box_.as_ref()))
            .collect();
        let overlaps = Self::overlaps_by_box(&line_boxes, None);
        let mut removed = HashSet::new();
        let mut pruned = HashSet::new();
        let mut processed = HashSet::new();
        let curved: Vec<bool> = lines
            .iter()
            .map(|lw| {
                self.entities[lw.line]
                    .box_
                    .as_ref()
                    .and_then(|b| b.curve.as_ref())
                    .is_some()
            })
            .collect();

        for &(_, i) in order {
            if removed.contains(&i) || curved[i] {
                continue;
            }
            let ei_orient = self.entities[lines[i].line].orientation.unwrap_or(0);
            let ei_wd = self.entities[lines[i].line].writing_direction.unwrap_or(0);
            let mut covered = Vec::new();
            for &(j, o) in &overlaps[i] {
                if removed.contains(&j) || curved[j] {
                    continue;
                }
                let ej_orient = self.entities[lines[j].line].orientation.unwrap_or(0);
                let ej_wd = self.entities[lines[j].line].writing_direction.unwrap_or(0);
                let same_orientation = ei_orient == ej_orient;
                let same_direction = ei_wd == ej_wd;
                let same = if ei_wd == 2 || ej_wd == 2 {
                    same_orientation && same_direction
                } else {
                    same_orientation
                };
                let kind = if same {
                    if o.iou > 0.95 {
                        2
                    } else if o.over_first > 0.95 {
                        6
                    } else if o.over_second > 0.95 {
                        9
                    } else if iou_threshold < o.iou as f64 {
                        1
                    } else if overlap_threshold < o.over_first as f64 {
                        5
                    } else if overlap_threshold < o.over_second as f64 {
                        8
                    } else {
                        0
                    }
                } else if o.iou > 0.95 {
                    3
                } else if o.over_first > 0.95 {
                    7
                } else if o.over_second > 0.95 {
                    10
                } else if iou_threshold < o.iou as f64 {
                    4
                } else if overlap_threshold < o.over_second as f64 {
                    8
                } else {
                    0
                };
                if kind != 0 {
                    covered.push((j, kind));
                }
            }
            if covered.is_empty() {
                continue;
            }
            let sup_i = self.support(&lines[i], i, &pruned);
            let mut sup: HashMap<usize, f32> = HashMap::new();
            for &(j, _) in &covered {
                if removed.contains(&j) || removed.contains(&i) {
                    continue;
                }
                if !processed.insert(IndexPair {
                    a: i.min(j),
                    b: i.max(j),
                }) {
                    continue;
                }
                sup.insert(j, self.support(&lines[j], j, &pruned));
            }
            for (j, kind) in covered {
                let Some(&sup_j) = sup.get(&j) else {
                    continue;
                };
                if kind == 7 && sup_j > sup_i {
                    removed.insert(i);
                    continue;
                }
                if (kind & !1) == 2 {
                    let a_dc = self.entities[lines[i].line].direction_confidence.unwrap_or(0.0);
                    let b_dc = self.entities[lines[j].line].direction_confidence.unwrap_or(0.0);
                    if sup_i == sup_j {
                        removed.insert(if a_dc >= b_dc { j } else { i });
                    } else {
                        removed.insert(if sup_j <= sup_i { j } else { i });
                    }
                    continue;
                }
                let complete = ((0x6D0 >> kind) & 1) != 0;
                let word_overlap = if complete { (0.1f32) as f64 } else { 0.5 };
                let conf_diff = if complete {
                    (0.2f32) as f64
                } else {
                    (0.05f32) as f64
                };
                let prune = if sup_i <= sup_j { i } else { j };
                let other = if prune == i { j } else { i };
                self.prune_overlap(lines, other, prune, word_overlap, conf_diff, &mut pruned);
                self.recompute_line_confidence(&lines[prune], prune, &pruned);
                if self.entities[lines[prune].line].confidence.unwrap_or(0.0) == 0.0 {
                    removed.insert(prune);
                }
            }
        }
        if removed.is_empty() && pruned.is_empty() {
            return;
        }
        let mut delete = vec![false; self.entities.len()];
        for i in removed {
            delete[lines[i].line] = true;
        }
        for p in pruned {
            delete[lines[p.a].words[p.b]] = true;
        }
        self.delete_with_descendants(&delete);
        self.delete_text_entities_with_no_symbols();
    }

    pub fn delete_text_entities_with_no_symbols(&mut self) -> Vec<i32> {
        let children = self.child_lists();
        let mut delete = vec![false; self.entities.len()];
        let desc = self.descendants(None, &children);
        for &i in desc.iter().rev() {
            let e = &self.entities[i];
            let t = e.entity_type as i32;
            if e.content_type.unwrap_or(0) > 1 || t > 4 || t == 1 {
                continue;
            }
            if children[i].iter().all(|&c| delete[c]) {
                delete[i] = true;
            }
        }
        self.delete_with_descendants(&delete)
    }

    fn line_symbols_area(&self, line: usize, children: &[Vec<usize>]) -> f64 {
        let mut area = 0.0f64;
        for s in self.descendants(Some(line), children) {
            if self.entities[s].entity_type == EntityType::Symbol {
                let b = Self::opt_float_box(self.entities[s].box_.as_ref());
                area += (b.w * b.h) as f64;
            }
        }
        area
    }

    fn symbols_overlap_area(&self, wa: usize, wb: usize, children: &[Vec<usize>]) -> f64 {
        let sa: Vec<usize> = self
            .descendants(Some(wa), children)
            .into_iter()
            .filter(|&s| self.entities[s].entity_type == EntityType::Symbol)
            .collect();
        let sb: Vec<usize> = self
            .descendants(Some(wb), children)
            .into_iter()
            .filter(|&s| self.entities[s].entity_type == EntityType::Symbol)
            .collect();
        let mut boxes = Vec::with_capacity(sa.len() + sb.len());
        for &s in sa.iter().chain(sb.iter()) {
            boxes.push(Self::opt_float_box(self.entities[s].box_.as_ref()));
        }
        let overlaps = Self::overlaps_by_box(&boxes, Some(sa.len()));
        let mut area = 0.0f64;
        for (k, &sk) in sa.iter().enumerate() {
            let b = self.entities[sk].box_.as_ref();
            let ak = b.map(|b| (b.height * b.width) as f32).unwrap_or(0.0);
            for &(_, info) in &overlaps[k] {
                area += (info.over_first * ak) as f64;
            }
        }
        area
    }

    pub fn remove_overlaps_with_curved_lines(&mut self) {
        const THRESHOLD: f64 = 0.3;
        let children = self.child_lists();
        let lines: Vec<usize> = self
            .descendants(None, &children)
            .into_iter()
            .filter(|&i| self.entities[i].entity_type == EntityType::Line)
            .collect();
        let n = lines.len();
        let mut order = Vec::with_capacity(n);
        let mut curved_count = 0usize;
        for (i, &li) in lines.iter().enumerate() {
            let e = &self.entities[li];
            let mut score = 0.0f32;
            if e.box_.as_ref().and_then(|b| b.curve.as_ref()).is_some() {
                let symbols = self
                    .descendants(Some(li), &children)
                    .into_iter()
                    .filter(|&s| self.entities[s].entity_type == EntityType::Symbol)
                    .count();
                score = ((e.direction_confidence.unwrap_or(0.0) as f64 * 0.01
                    + e.confidence.unwrap_or(0.0) as f64)
                    * symbols as f64) as f32;
                curved_count += 1;
            }
            order.push((score, i));
        }
        if curved_count == 0 {
            return;
        }
        order.sort_by(|a, b| {
            if a.0 != b.0 {
                b.0.total_cmp(&a.0)
            } else {
                b.1.cmp(&a.1)
            }
        });
        let line_boxes: Vec<RBox> = lines
            .iter()
            .map(|&li| Self::opt_float_box(self.entities[li].box_.as_ref()))
            .collect();
        let overlaps = compute_overlaps(&line_boxes, None);
        let mut removed = vec![false; n];
        let mut marks: Vec<Vec<bool>> = vec![Vec::new(); n];
        let mut removed_count = 0usize;
        for a in 0..curved_count {
            let ia = order[a].1;
            if removed[ia] || a + 1 >= n {
                continue;
            }
            for &(_, ib) in &order[(a + 1)..n] {
                let Some(o) = overlaps.get(&IndexPair { a: ia, b: ib }) else {
                    continue;
                };
                if o.over_first == 0.0 {
                    continue;
                }
                let wa: Vec<usize> = self
                    .descendants(Some(lines[ia]), &children)
                    .into_iter()
                    .filter(|&w| self.entities[w].entity_type == EntityType::Word)
                    .collect();
                let wb: Vec<usize> = self
                    .descendants(Some(lines[ib]), &children)
                    .into_iter()
                    .filter(|&w| self.entities[w].entity_type == EntityType::Word)
                    .collect();
                if marks[ib].is_empty() {
                    marks[ib] = vec![false; wb.len()];
                }
                let mut wboxes = Vec::with_capacity(wa.len() + wb.len());
                for &w in wa.iter().chain(wb.iter()) {
                    wboxes.push(Self::opt_float_box(self.entities[w].box_.as_ref()));
                }
                let word_overlaps = Self::overlaps_by_box(&wboxes, Some(wa.len()));
                let mut total = 0.0f64;
                for k in 0..wa.len() {
                    for &(other, _) in &word_overlaps[k] {
                        let j = other - wa.len();
                        let area = self.symbols_overlap_area(wa[k], wb[j], &children);
                        total += area;
                        if area > 0.0 {
                            marks[ib][j] = true;
                        }
                    }
                }
                let area_a = self.line_symbols_area(lines[ia], &children);
                let area_b = self.line_symbols_area(lines[ib], &children);
                let smaller = area_a.min(area_b).max(0.0001);
                if THRESHOLD < total / smaller {
                    removed[ib] = true;
                    removed_count += 1;
                }
            }
        }
        if removed_count == 0 {
            return;
        }
        let mut delete = vec![false; self.entities.len()];
        let mut recompute = false;
        for i in 0..n {
            if !removed[i] {
                continue;
            }
            if self.entities[lines[i]]
                .box_
                .as_ref()
                .and_then(|b| b.curve.as_ref())
                .is_some()
                || marks[i].iter().all(|&m| m)
            {
                delete[lines[i]] = true;
                continue;
            }
            let words: Vec<usize> = self
                .descendants(Some(lines[i]), &children)
                .into_iter()
                .filter(|&w| self.entities[w].entity_type == EntityType::Word)
                .collect();
            for (k, &wk) in words.iter().enumerate() {
                if marks[i][k] {
                    delete[wk] = true;
                }
            }
            recompute = true;
        }
        self.delete_with_descendants(&delete);
        self.delete_text_entities_with_no_symbols();
        if recompute {
            self.recompute_boxes_from_symbols();
            self.recompute_word_texts();
            self.recompute_confidences_from_symbols();
        }
    }

    fn recompute_word_texts(&mut self) {
        let children = self.child_lists();
        for i in 0..self.entities.len() {
            if self.entities[i].entity_type == EntityType::Word {
                let mut text = String::new();
                for s in self.descendants(Some(i), &children) {
                    if self.entities[s].entity_type == EntityType::Symbol
                        && let Some(ref st) = self.entities[s].text
                    {
                        text.push_str(st);
                    }
                }
                self.entities[i].text = Some(text);
            }
        }
    }

    pub fn recompute_confidences_from_symbols(&mut self) {
        let children = self.child_lists();
        let n = self.entities.len();
        for i in 0..n {
            if self.entities[i].parent < 0 || (self.entities[i].parent as usize) >= n {
                self.recompute_confidence(i, &children);
            }
        }
    }

    pub fn recompute_confidence(&mut self, e: usize, children: &[Vec<usize>]) -> (i32, f64) {
        let mut n = 0i32;
        let mut sum = 0.0f64;
        for &c in &children[e] {
            let (cn, csum) = self.recompute_confidence(c, children);
            n += cn;
            sum += csum;
        }
        if n < 1 {
            return match self.entities[e].confidence {
                Some(c) => (1, c as f64),
                None => (0, 0.0),
            };
        }
        self.entities[e].confidence = Some((sum / n as f64) as f32);
        (n, sum)
    }
}
