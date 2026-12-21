use crate::language_model::CharLanguageModel;
use crate::proto::{ProtoReader, WireType};
use crate::resources::Resources;
use anyhow::{Context, Result, ensure};
use std::collections::HashMap;

/// libc++ std::__nth_element (non-branchless sort3 and selection sort), for the order it leaves equal keys in.
pub fn libcxx_nth_element<T, F>(a: &mut [T], mut first: usize, nth: usize, mut last: usize, mut comp: F)
where
    F: FnMut(&T, &T) -> bool,
{
    fn sort3<T, F: FnMut(&T, &T) -> bool>(
        a: &mut [T],
        x: usize,
        y: usize,
        z: usize,
        comp: &mut F,
    ) -> bool {
        if !comp(&a[y], &a[x]) {
            if !comp(&a[z], &a[y]) {
                return false;
            }
            a.swap(y, z);
            if comp(&a[y], &a[x]) {
                a.swap(x, y);
            }
            return true;
        }
        if comp(&a[z], &a[y]) {
            a.swap(x, z);
            return true;
        }
        a.swap(x, y);
        if comp(&a[z], &a[y]) {
            a.swap(y, z);
        }
        true
    }

    fn selection_sort<T, F: FnMut(&T, &T) -> bool>(
        a: &mut [T],
        mut f: usize,
        l: usize,
        comp: &mut F,
    ) {
        let lm1 = l - 1;
        while f != lm1 {
            let mut m = f;
            for i in (f + 1)..l {
                if comp(&a[i], &a[m]) {
                    m = i;
                }
            }
            if m != f {
                a.swap(f, m);
            }
            f += 1;
        }
    }

    const LIMIT: usize = 7;
    loop {
        if nth == last {
            return;
        }
        let len = last - first;
        match len {
            0 | 1 => return,
            2 => {
                if comp(&a[last - 1], &a[first]) {
                    a.swap(first, last - 1);
                }
                return;
            }
            3 => {
                sort3(a, first, first + 1, last - 1, &mut comp);
                return;
            }
            _ => {}
        }
        if len <= LIMIT {
            selection_sort(a, first, last, &mut comp);
            return;
        }
        let mut m = first + len / 2;
        let lm1 = last - 1;
        let mut n_swaps = if sort3(a, first, m, lm1, &mut comp) {
            1
        } else {
            0
        };
        let mut i = first;
        let mut j = lm1;
        let mut restart = false;
        if !comp(&a[i], &a[m]) {
            let mut found_guard = false;
            loop {
                j -= 1;
                if i == j {
                    break;
                }
                if comp(&a[j], &a[m]) {
                    found_guard = true;
                    break;
                }
            }
            if found_guard {
                a.swap(i, j);
                n_swaps += 1;
            } else {
                i += 1;
                j = last - 1;
                if !comp(&a[first], &a[j]) {
                    loop {
                        if i == j {
                            return;
                        }
                        if comp(&a[first], &a[i]) {
                            a.swap(i, j);
                            n_swaps += 1;
                            i += 1;
                            break;
                        }
                        i += 1;
                    }
                }
                if i == j {
                    return;
                }
                loop {
                    while !comp(&a[first], &a[i]) {
                        i += 1;
                    }
                    loop {
                        j -= 1;
                        if !comp(&a[first], &a[j]) {
                            break;
                        }
                    }
                    if i >= j {
                        break;
                    }
                    a.swap(i, j);
                    n_swaps += 1;
                    i += 1;
                }
                if nth < i {
                    return;
                }
                first = i;
                restart = true;
            }
        }
        if restart {
            continue;
        }
        i += 1;
        if i < j {
            loop {
                while comp(&a[i], &a[m]) {
                    i += 1;
                }
                loop {
                    j -= 1;
                    if comp(&a[j], &a[m]) {
                        break;
                    }
                }
                if i >= j {
                    break;
                }
                a.swap(i, j);
                n_swaps += 1;
                if m == i {
                    m = j;
                }
                i += 1;
            }
        }
        if i != m && comp(&a[m], &a[i]) {
            a.swap(i, m);
            n_swaps += 1;
        }
        if nth == i {
            return;
        }
        if n_swaps == 0 {
            let mut sorted = true;
            if nth < i {
                j = first;
                m = first;
                loop {
                    j += 1;
                    if j == i {
                        break;
                    }
                    if comp(&a[j], &a[m]) {
                        sorted = false;
                        break;
                    }
                    m = j;
                }
            } else {
                j = i;
                m = i;
                loop {
                    j += 1;
                    if j == last {
                        break;
                    }
                    if comp(&a[j], &a[m]) {
                        sorted = false;
                        break;
                    }
                    m = j;
                }
            }
            if sorted {
                return;
            }
        }
        if nth < i {
            last = i;
        } else {
            i += 1;
            first = i;
        }
    }
}

fn parse_float_tensor(b: &[u8]) -> Option<Vec<f32>> {
    let mut out = Vec::new();
    let mut r = ProtoReader::new(b);
    let mut dtype = 1i32;
    let floats = |c: &[u8]| -> Vec<f32> {
        c.chunks_exact(4)
            .map(|ch| f32::from_le_bytes(ch.try_into().unwrap()))
            .collect()
    };
    while r.next() {
        match r.field {
            1 => dtype = r.int(),
            4 => out = floats(r.bytes),
            5 => {
                if r.wire_type == WireType::Fixed32 {
                    out.push(r.float32());
                } else if r.wire_type == WireType::Len {
                    out.extend(floats(r.bytes));
                }
            }
            _ => {}
        }
    }
    if r.ok && dtype == 1 { Some(out) } else { None }
}

pub fn sparse_dequantize_frame_into(
    logits: &[u8],
    num_classes: usize,
    zero_point: i32,
    scale: f32,
    k: usize,
    empty_fallback_class: Option<usize>,
    packed: &mut Vec<i32>,
    out: &mut Vec<(f32, f32)>,
) {
    let threshold = ((0.01f32 / scale + zero_point as f32) as i32).clamp(0, 255);
    let start = out.len();
    out.resize(start + k, (0.0f32, 0.0f32));
    packed.clear();
    for (c, &byte) in logits.iter().take(num_classes).enumerate() {
        let q = byte as i32;
        if q >= threshold {
            packed.push((c as i32) + (q << 16));
        }
    }
    let plen = packed.len();
    if plen == 0 {
        // When every class (including CTC blank) falls below threshold on a frame,
        // the model detected a glyph outside its vocabulary. Emit the replacement
        // symbol instead of leaving class 0 (ASCII space) so the host can recover it.
        if let Some(fallback) = empty_fallback_class {
            out[start..start + k].fill((fallback as f32, 0.0));
        }
        return;
    }
    if k < plen {
        libcxx_nth_element(packed, 0, k - 1, plen, |a, b| a > b);
    }
    for i in 0..k.min(plen) {
        let p = packed[i];
        out[start + i] = (
            (p & 0xFFFF) as f32,
            (((p >> 16) & 0xFF) - zero_point) as f32 * scale,
        );
    }
}

#[cfg(test)]
pub fn sparse_dequantize_frame(
    logits: &[u8],
    num_classes: usize,
    zero_point: i32,
    scale: f32,
    k: usize,
    empty_fallback_class: Option<usize>,
) -> Vec<(f32, f32)> {
    let mut packed = Vec::new();
    let mut out = Vec::with_capacity(k);
    sparse_dequantize_frame_into(
        logits,
        num_classes,
        zero_point,
        scale,
        k,
        empty_fallback_class,
        &mut packed,
        &mut out,
    );
    out
}

#[derive(Clone, Copy, Debug)]
pub struct CtcLabel {
    pub label: i32,
    pub frame: usize,
}

#[derive(Clone, Copy)]
struct Item {
    id: i32,
    cost: f32,
}

#[derive(Clone, Copy)]
struct BeamItem {
    label: i32,
    state: i32,
    optical: f32,
    lm: f32,
    misc: f32,
    prior: f32,
    parent: usize,
}

pub struct CtcBeamDecoder {
    beam_size: usize,
    label_selection_size: usize,
    beam_width: f64,
    label_selection_width: f64,
    lm_weight: f32,
    insertion_penalty: f64,
    prior_weight: f64,
    blank_cost: f64,
    self_loop_cost: f64,
    blank: i32,
    prior: Vec<f32>,
    lm: CharLanguageModel,
}

impl CtcBeamDecoder {
    pub fn new(resources: &Resources, dir: &str, config_file: &str) -> Result<Self> {
        let config = resources
            .read(&format!("{dir}{config_file}"))
            .with_context(|| format!("Missing {config_file}"))?;
        let mut gocr: &[u8] = &[];
        let mut r = ProtoReader::new(&config);
        while r.next() {
            if r.field != 2 {
                continue;
            }
            let mut any = ProtoReader::new(r.bytes);
            while any.next() {
                if any.field == 2 {
                    gocr = any.bytes;
                }
            }
        }
        let mut label_map_path = String::new();
        let mut lm_filename = String::new();
        let mut lm_symbols = String::new();
        let mut prior_path = String::new();
        let mut encoded_prior: Vec<u8> = Vec::new();
        let mut has_lm = false;
        let mut beam_size = 0usize;
        let mut label_selection_size = 0usize;
        let mut beam_width = 0.0f64;
        let mut label_selection_width = 0.0f64;
        let mut lm_weight = 0.0f32;
        let mut insertion_penalty = 0.0f64;
        let mut prior_weight = 0.0f64;
        let mut blank_cost = 0.0f64;
        let mut self_loop_cost = 0.0f64;

        let mut rec: &[u8] = &[];
        let mut g = ProtoReader::new(gocr);
        while g.next() {
            if g.field == 14 {
                label_map_path = g.string();
            }
            if g.field == 102 {
                rec = g.bytes;
            }
        }
        let mut rr = ProtoReader::new(rec);
        while rr.next() {
            if rr.field == 9 {
                prior_path = rr.string();
            }
            if rr.field == 8 {
                encoded_prior = rr.bytes.to_vec();
            }
            if rr.field != 1 {
                continue;
            }
            let mut dc = ProtoReader::new(rr.bytes);
            while dc.next() {
                let mut m = ProtoReader::new(dc.bytes);
                match dc.field {
                    1 => {
                        while m.next() {
                            if m.field != 7 {
                                continue;
                            }
                            has_lm = true;
                            let mut f = ProtoReader::new(m.bytes);
                            while f.next() {
                                if f.field == 1 {
                                    lm_filename = f.string();
                                }
                                if f.field == 2 {
                                    lm_symbols = f.string();
                                }
                            }
                        }
                    }
                    2 => {
                        while m.next() {
                            match m.field {
                                1 => beam_size = m.int() as usize,
                                2 => beam_width = m.float64(),
                                3 => label_selection_size = m.int() as usize,
                                4 => label_selection_width = m.float64(),
                                _ => {}
                            }
                        }
                    }
                    3 => {
                        while m.next() {
                            match m.field {
                                1 => lm_weight = m.float64() as f32,
                                2 => insertion_penalty = m.float64(),
                                3 => prior_weight = m.float64(),
                                4 => blank_cost = m.float64(),
                                5 => self_loop_cost = m.float64(),
                                _ => {}
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        ensure!(has_lm, "{config_file} has no language model");

        let label_map = resources
            .read(&format!("{dir}{label_map_path}"))
            .with_context(|| format!("Missing {label_map_path}"))?;
        let mut labels: HashMap<i32, Vec<u8>> = HashMap::new();
        let mut lr = ProtoReader::new(&label_map);
        while lr.next() {
            if lr.field != 1 {
                continue;
            }
            let mut id = 0i32;
            let mut name = Vec::new();
            let mut l = ProtoReader::new(lr.bytes);
            while l.next() {
                if l.field == 1 {
                    name = l.bytes.to_vec();
                }
                if l.field == 2 {
                    id = l.int();
                }
            }
            labels.entry(id).or_insert(name);
        }
        ensure!(
            lr.ok
                && !labels.is_empty()
                && labels.keys().copied().min() == Some(0)
                && labels.keys().copied().max() == Some(labels.len() as i32 - 1),
            "Corrupt label map {label_map_path}"
        );
        let blank = labels.len() as i32;
        let prior_bytes = if encoded_prior.is_empty() {
            resources
                .read(&format!("{dir}{prior_path}"))
                .with_context(|| format!("Bad prior for {config_file}"))?
        } else {
            encoded_prior
        };
        let prior = parse_float_tensor(&prior_bytes)
            .filter(|p| p.len() > blank as usize)
            .with_context(|| format!("Bad prior for {config_file}"))?;
        let fst = resources
            .read(&format!("{dir}{lm_filename}"))
            .with_context(|| format!("Missing language model for {config_file}"))?;
        let syms = resources
            .read(&format!("{dir}{lm_symbols}"))
            .with_context(|| format!("Missing language model symbols for {config_file}"))?;
        let mut sorted_labels: Vec<(usize, Vec<u8>)> = labels
            .into_iter()
            .map(|(k, v)| (k as usize, v))
            .collect();
        sorted_labels.sort_by_key(|(k, _)| *k);
        let lm = CharLanguageModel::new(&fst, &syms, &sorted_labels)?;

        Ok(Self {
            beam_size,
            label_selection_size,
            beam_width,
            label_selection_width,
            lm_weight,
            insertion_penalty,
            prior_weight,
            blank_cost,
            self_loop_cost,
            blank,
            prior,
            lm,
        })
    }

    fn prune(items: &mut Vec<Item>, n: usize, width: f64) {
        if items.is_empty() || n == 0 {
            items.clear();
            return;
        }
        let mut best = 0usize;
        for i in 1..items.len() {
            if items[i].cost < items[best].cost {
                best = i;
            }
        }
        let mut threshold = (width + items[best].cost as f64) as f32;
        let k = (n - 1).min(items.len() - 1);
        let len = items.len();
        libcxx_nth_element(items, 0, k, len, |a, b| a.cost < b.cost);
        if items[k].cost <= threshold {
            threshold = items[k].cost;
        }
        items.retain(|it| it.cost <= threshold);
        if items.len() > n {
            items.truncate(n);
        }
        items.sort_by(|a, b| {
            if a.cost != b.cost {
                a.cost.total_cmp(&b.cost)
            } else {
                a.id.cmp(&b.id)
            }
        });
    }

    fn expand(&self, beam: &[BeamItem], labels: &[Item]) -> Vec<BeamItem> {
        let mut cand = Vec::with_capacity(beam.len() * labels.len());
        for (b, &item) in beam.iter().enumerate() {
            for &l in labels {
                let mut e = item;
                e.optical = l.cost + item.optical;
                e.parent = b;
                if l.id == self.blank {
                    e.misc = (self.blank_cost + e.misc as f64) as f32;
                } else if l.id == item.label {
                    e.misc = (self.self_loop_cost + e.misc as f64) as f32;
                } else {
                    let (cost, state) = self.lm.cost_for_class(l.id, item.state);
                    e.lm = (cost * self.lm_weight as f64 + e.lm as f64) as f32;
                    e.state = state;
                    if l.id != self.lm.eos_class {
                        e.misc = (self.insertion_penalty + e.misc as f64) as f32;
                        e.prior = (self.prior_weight * self.prior[l.id as usize] as f64
                            + e.prior as f64) as f32;
                    }
                }
                e.label = l.id;
                cand.push(e);
            }
        }
        let mut infos: Vec<Item> = cand
            .iter()
            .enumerate()
            .map(|(idx, c)| Item {
                id: idx as i32,
                cost: ((c.optical + c.lm) + c.misc) + c.prior,
            })
            .collect();
        Self::prune(&mut infos, self.beam_size, self.beam_width);
        let mut next: Vec<BeamItem> = Vec::with_capacity(infos.len());
        for it in infos {
            let e = cand[it.id as usize];
            if let Some(last) = next.last()
                && last.label == e.label
                && last.state == e.state
            {
                continue;
            }
            next.push(e);
        }
        next
    }

    pub fn decode(&self, frames: usize, k: usize, ids: &[f32], values: &[f32]) -> Vec<CtcLabel> {
        let mut beams: Vec<Vec<BeamItem>> = vec![Vec::new(); frames + 2];
        beams[0].push(BeamItem {
            label: self.blank,
            state: self.lm.bos_state(),
            optical: 0.0,
            lm: 0.0,
            misc: 0.0,
            prior: 0.0,
            parent: 0,
        });
        for t in 0..frames {
            let mut items: Vec<Item> = (0..k)
                .map(|j| Item {
                    id: (ids[t * k + j].round_ties_even() as i64) as i32,
                    cost: -values[t * k + j],
                })
                .collect();
            Self::prune(&mut items, self.label_selection_size, self.label_selection_width);
            beams[t + 1] = self.expand(&beams[t], &items);
        }
        beams[frames + 1] = self.expand(
            &beams[frames],
            &[Item {
                id: self.lm.eos_class,
                cost: 0.0,
            }],
        );

        let mut last = frames as isize;
        for (i, b) in beams.iter().enumerate() {
            if b.is_empty() {
                last = i as isize - 2;
                break;
            }
        }
        if last <= 0 {
            return Vec::new();
        }
        let last = last as usize;
        let mut path = Vec::with_capacity(last);
        let mut cur = beams[last + 1][0];
        for v in (1..=last).rev() {
            cur = beams[v][cur.parent];
            path.push(cur);
        }
        path.reverse();
        let mut out = Vec::new();
        let mut prev = 0.0f32;
        if path[0].label != self.blank && path[0].label != -1 {
            out.push(CtcLabel {
                label: path[0].label,
                frame: 0,
            });
            prev = path[0].optical;
        }
        for ki in 1..path.len() {
            let p = path[ki - 1];
            let c = path[ki];
            if c.label == self.blank {
                continue;
            }
            let d = (c.optical as f64) - (p.optical as f64);
            if p.label == c.label {
                if d >= prev as f64 || out.is_empty() {
                    continue;
                }
                out.last_mut().unwrap().frame = ki;
            } else {
                out.push(CtcLabel {
                    label: c.label,
                    frame: ki,
                });
            }
            prev = d as f32;
        }
        out
    }
}
