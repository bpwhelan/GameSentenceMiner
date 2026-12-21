use anyhow::{Result, bail, ensure};
use std::collections::HashMap;

/// fst::BitmapIndex: rank and select over a bit array.
#[derive(Default)]
struct BitmapIndex {
    bits: Vec<u64>,
    num_bits: usize,
    /// Ones before each 64-bit word, plus the total.
    rank: Vec<usize>,
}

impl BitmapIndex {
    fn new(bits: Vec<u64>, num_bits: usize) -> Self {
        let n = (num_bits + 63) >> 6;
        let mut rank = vec![0usize; n + 1];
        for i in 0..n {
            let mut w = bits[i];
            if i + 1 == n && (num_bits & 63) != 0 {
                w &= (1u64 << (num_bits & 63)) - 1;
            }
            rank[i + 1] = rank[i] + w.count_ones() as usize;
        }
        Self {
            bits,
            num_bits,
            rank,
        }
    }

    #[inline]
    fn get(&self, i: usize) -> bool {
        ((self.bits[i >> 6] >> (i & 63)) & 1) != 0
    }

    #[inline]
    fn rank1(&self, end: usize) -> usize {
        let w = end >> 6;
        let b = end & 63;
        let mut r = self.rank[w];
        if b != 0 {
            r += (self.bits[w] & ((1u64 << b) - 1)).count_ones() as usize;
        }
        r
    }

    #[inline]
    fn rank0(&self, end: usize) -> usize {
        end - self.rank1(end)
    }

    #[inline]
    fn select_in_word(mut w: u64, r: usize) -> usize {
        for _ in 0..r {
            w &= w - 1;
        }
        w.trailing_zeros() as usize
    }

    fn select1(&self, r: usize) -> usize {
        if r >= *self.rank.last().unwrap() {
            return self.num_bits;
        }
        let mut lo = 0usize;
        let mut hi = self.rank.len();
        while lo < hi {
            let mid = (lo + hi) / 2;
            if self.rank[mid] <= r {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        let w = lo - 1;
        (w << 6) + Self::select_in_word(self.bits[w], r - self.rank[w])
    }

    fn select0(&self, r: usize) -> usize {
        if r >= self.num_bits - *self.rank.last().unwrap() {
            return self.num_bits;
        }
        let mut lo = 0usize;
        let mut hi = self.rank.len() - 1;
        while hi - lo > 1 {
            let mid = (lo + hi) / 2;
            if (mid << 6) - self.rank[mid] <= r {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        let w = lo;
        (w << 6) + Self::select_in_word(!self.bits[w], r - ((w << 6) - self.rank[w]))
    }

    #[inline]
    fn select0s(&self, r: usize) -> (usize, usize) {
        (self.select0(r), self.select0(r + 1))
    }
}

struct Arc {
    weight: f32,
    nextstate: i32,
}

struct CompactLmFst {
    start: i32,
    num_labels: i32,
    scale: f32,
    context_words: Vec<u16>,
    future_words: Vec<u16>,
    backoff: Vec<u8>,
    future_probs: Vec<u8>,
    unigram_weights: Vec<u8>,
    context_index: BitmapIndex,
    future_index: BitmapIndex,
    label_index: BitmapIndex,
    select_root: (usize, usize),
    root_children: usize,
    root_offset: usize,
}

impl CompactLmFst {
    fn new(file: &[u8]) -> Result<Self> {
        let mut pos = 0usize;
        let read_bytes = |pos: &mut usize, n: usize| -> Result<&[u8]> {
            ensure!(file.len() - *pos >= n, "Truncated language model");
            let s = &file[*pos..*pos + n];
            *pos += n;
            Ok(s)
        };
        let get_i32 = |pos: &mut usize| -> Result<i32> {
            Ok(i32::from_le_bytes(read_bytes(pos, 4)?.try_into().unwrap()))
        };
        let get_u32 = |pos: &mut usize| -> Result<u32> {
            Ok(u32::from_le_bytes(read_bytes(pos, 4)?.try_into().unwrap()))
        };
        let get_i64 = |pos: &mut usize| -> Result<i64> {
            Ok(i64::from_le_bytes(read_bytes(pos, 8)?.try_into().unwrap()))
        };
        let get_u64 = |pos: &mut usize| -> Result<u64> {
            Ok(u64::from_le_bytes(read_bytes(pos, 8)?.try_into().unwrap()))
        };
        let get_u8 = |pos: &mut usize| -> Result<u8> { Ok(read_bytes(pos, 1)?[0]) };
        let get_str = |pos: &mut usize| -> Result<String> {
            let n = get_i32(pos)?;
            ensure!(n >= 0, "Truncated language model");
            let b = read_bytes(pos, n as usize)?;
            Ok(String::from_utf8_lossy(b).into_owned())
        };

        ensure!(get_i32(&mut pos)? == 0x7EB2_FDD6, "Not an OpenFst file");
        ensure!(
            get_str(&mut pos)? == "compact_lm",
            "The language model isn't compact_lm"
        );
        let _ = get_str(&mut pos)?;
        let _version = get_i32(&mut pos)?;
        let flags = get_i32(&mut pos)?;
        let _props = get_u64(&mut pos)?;
        let start = get_i64(&mut pos)? as i32;
        let _states = get_i64(&mut pos)?;
        let _arcs = get_i64(&mut pos)?;
        ensure!((flags & !4) == 0, "Unsupported OpenFst header flags");
        let num_labels = get_i32(&mut pos)?;
        let num_unigrams = get_i32(&mut pos)? as usize;
        let _ = get_u8(&mut pos)?;
        let scale = f32::from_bits(get_u32(&mut pos)?);
        let ngram_size = get_u64(&mut pos)? as usize;
        if (flags & 4) != 0 {
            pos = (pos + 15) & !15;
        }
        let label_words = ((num_labels as usize) + 63) >> 6;
        let lw = (ngram_size + 7) & !7;
        ensure!(
            pos <= file.len() && file.len() - pos >= lw + 8 * label_words + num_unigrams,
            "Truncated language model data"
        );
        let base = pos;
        let u64s = |off: usize, n: usize| -> Vec<u64> {
            file[base + off..base + off + 8 * n]
                .chunks_exact(8)
                .map(|c| u64::from_le_bytes(c.try_into().unwrap()))
                .collect()
        };
        let u16s = |off: usize, n: usize| -> Vec<u16> {
            file[base + off..base + off + 2 * n]
                .chunks_exact(2)
                .map(|c| u16::from_le_bytes(c.try_into().unwrap()))
                .collect()
        };
        let u8s = |off: usize, n: usize| -> Vec<u8> { file[base + off..base + off + n].to_vec() };

        let head = u64s(0, 3);
        let ns = head[0] as usize;
        let nf = head[1] as usize;
        let nfinal = head[2] as usize;
        let words = |bits: usize| (bits + 63) >> 6;
        let mut off = 24usize;
        let context = u64s(off, words(2 * ns + 1));
        off += 8 * words(2 * ns + 1);
        let future = u64s(off, words(ns + nf + 1));
        off += 8 * words(ns + nf + 1);
        off += 8 * words(ns);
        let context_words = u16s(off, ns + 1);
        off += 2 * (ns + 1);
        let future_words = u16s(off, nf);
        off += 2 * nf;
        let backoff = u8s(off, ns + 1);
        off += ns + 1;
        off += nfinal;
        let future_probs = u8s(off, nf + 1);
        off += nf + 1;
        ensure!(off <= ngram_size, "Inconsistent language model");

        let context_index = BitmapIndex::new(context, 2 * ns + 1);
        let future_index = BitmapIndex::new(future, ns + nf + 1);
        let select_root = context_index.select0s(0);
        ensure!(
            context_index.rank1(0) == 0 && select_root.0 == 1 && context_index.get(2),
            "Malformed language model"
        );
        let root_children = context_index.rank1(2);
        let label_index = BitmapIndex::new(u64s(lw, label_words), num_labels as usize);
        let unigram_weights = u8s(lw + 8 * label_words, num_unigrams);
        let z = future_index.select0s(0);
        let root_offset = future_index.rank1(z.0 + 1);

        Ok(Self {
            start,
            num_labels,
            scale,
            context_words,
            future_words,
            backoff,
            future_probs,
            unigram_weights,
            context_index,
            future_index,
            label_index,
            select_root,
            root_children,
            root_offset,
        })
    }

    #[inline]
    fn weight(&self, q: u8) -> f32 {
        if q == 254 {
            f32::INFINITY
        } else {
            self.scale * q as f32
        }
    }

    #[inline]
    fn inst_future(&self, state: usize) -> (usize, usize) {
        let zeros = self.future_index.select0s(state);
        (
            self.future_index.rank1(zeros.0 + 1),
            zeros.1 - zeros.0 - 1,
        )
    }

    #[inline]
    fn node(&self, state: usize) -> usize {
        self.context_index.select1(state)
    }

    fn context(&self, mut node: usize) -> Vec<u16> {
        let mut out = Vec::new();
        while node != 0 {
            out.push(self.context_words[self.context_index.rank1(node)]);
            node = self
                .context_index
                .select1(self.context_index.rank0(node) - 1);
        }
        out
    }

    #[inline]
    fn lower_bound(a: &[u16], start: usize, n: usize, v: u16) -> usize {
        let mut lo = start;
        let mut hi = start + n;
        while lo < hi {
            let mid = (lo + hi) / 2;
            if a[mid] < v {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        lo
    }

    fn transition(&self, context: &[u16], future: u16) -> i32 {
        let mut children = self.root_children;
        let num_children = self.select_root.1 - 2;
        let mut loc = Self::lower_bound(&self.context_words, children, num_children, future);
        if loc == children + num_children || self.context_words[loc] != future {
            return self.context_index.rank1(0) as i32;
        }
        let mut node = 2 + (loc - children);
        let mut node_rank = self.context_index.rank1(node);
        let mut zeros = if node_rank == 0 {
            self.select_root
        } else {
            self.context_index.select0s(node_rank)
        };
        let mut first_child = zeros.0 + 1;
        if !self.context_index.get(first_child) {
            return self.context_index.rank1(node) as i32;
        }
        let mut last_child = zeros.1 - 1;
        for &word in context.iter().rev() {
            children = self.context_index.rank1(first_child);
            let n = last_child - first_child + 1;
            loc = Self::lower_bound(&self.context_words, children, n, word);
            if loc == children + n || self.context_words[loc] != word {
                break;
            }
            node = first_child + (loc - children);
            node_rank = self.context_index.rank1(node);
            zeros = if node_rank == 0 {
                self.select_root
            } else {
                self.context_index.select0s(node_rank)
            };
            first_child = zeros.0 + 1;
            if !self.context_index.get(first_child) {
                break;
            }
            last_child = zeros.1 - 1;
        }
        self.context_index.rank1(node) as i32
    }

    fn find_label(&self, state: i32, label: i32) -> Option<Arc> {
        if label <= 0 || label >= self.num_labels {
            return None;
        }
        let label_u = label as usize;
        if state == 0 {
            let arc = if !self.label_index.get(label_u) {
                Arc {
                    weight: self.weight(
                        self.unigram_weights[label_u - self.label_index.rank1(label_u)],
                    ),
                    nextstate: 0,
                }
            } else {
                let pos = (self.label_index.rank1(label_u) as u16) as usize - 1;
                let short_label = self.future_words[self.root_offset + pos];
                Arc {
                    weight: self.weight(self.future_probs[self.root_offset + pos]),
                    nextstate: self.transition(&[], short_label),
                }
            };
            return if arc.weight != f32::INFINITY {
                Some(arc)
            } else {
                None
            };
        }
        if !self.label_index.get(label_u) {
            return None;
        }
        let short_label = self.label_index.rank1(label_u) as u16;
        let (offset, count) = self.inst_future(state as usize);
        let it = Self::lower_bound(&self.future_words, offset, count, short_label);
        if it == offset + count || self.future_words[it] != short_label {
            return None;
        }
        let ctx = self.context(self.node(state as usize));
        Some(Arc {
            weight: self.weight(self.future_probs[it]),
            nextstate: self.transition(&ctx, short_label),
        })
    }

    fn find_backoff(&self, state: i32) -> Option<Arc> {
        if state == 0 {
            return None;
        }
        let n = self.node(state as usize);
        let parent = self
            .context_index
            .select1(self.context_index.rank0(n) - 1);
        Some(Arc {
            weight: self.weight(self.backoff[state as usize]),
            nextstate: self.context_index.rank1(parent) as i32,
        })
    }
}

pub struct CharLanguageModel {
    fst: CompactLmFst,
    class_symbols: Vec<Vec<i32>>,
    unk: i32,
    pub eos_class: i32,
    pub max_cost: f64,
}

impl CharLanguageModel {
    pub fn new(fst_file: &[u8], syms_file: &[u8], labels: &[(usize, Vec<u8>)]) -> Result<Self> {
        let fst = CompactLmFst::new(fst_file)?;
        let mut symbols: HashMap<Vec<u8>, i32> = HashMap::new();
        for line in syms_file.split(|&b| b == 0x0A) {
            let cols: Vec<&[u8]> = line
                .split(|&b| b == 0x09 || b == 0x20)
                .filter(|c| !c.is_empty())
                .collect();
            if cols.is_empty() {
                continue;
            }
            if cols.len() != 2 {
                bail!(
                    "Bad LM symbol table line: {}",
                    String::from_utf8_lossy(&line[..line.len().min(80)])
                );
            }
            let Ok(id) = std::str::from_utf8(cols[1])
                .unwrap_or("")
                .parse::<i64>()
            else {
                bail!(
                    "Bad LM symbol table line: {}",
                    String::from_utf8_lossy(&line[..line.len().min(80)])
                );
            };
            ensure!(
                (0..=i32::MAX as i64).contains(&id),
                "Bad LM symbol table id"
            );
            symbols.entry(cols[0].to_vec()).or_insert(id as i32);
        }

        let mut max_id = 0usize;
        let mut eos = None;
        for (id, name) in labels {
            if name.starts_with(b"eos") {
                eos = Some(*id);
            }
            max_id = max_id.max(*id);
        }
        let eos_class = match eos {
            Some(e) => e,
            None => {
                max_id += 1;
                max_id
            }
        };

        let unk = *symbols.get(b"<unk>".as_slice()).unwrap_or(&-1);
        let lm_id = |token: &[u8]| -> i32 {
            if token == b" " {
                return *symbols.get(b"<space>".as_slice()).unwrap_or(&unk);
            }
            *symbols.get(token).unwrap_or(&unk)
        };

        let mut class_symbols = vec![Vec::new(); max_id + 1];
        for (id, name) in labels {
            if *id == eos_class {
                continue;
            }
            if name == b" " {
                class_symbols[*id].push(lm_id(b"<space>"));
                continue;
            }
            for piece in Self::prepare_points(name) {
                class_symbols[*id].push(lm_id(&piece));
            }
        }
        let mut eos_symbol = lm_id(b"</S>");
        if eos_symbol == unk {
            eos_symbol = lm_id(b"<eos>");
        }
        class_symbols[eos_class].push(eos_symbol);

        Ok(Self {
            fst,
            class_symbols,
            unk,
            eos_class: eos_class as i32,
            max_cost: -(1e-6f64).ln(),
        })
    }

    #[inline]
    pub fn bos_state(&self) -> i32 {
        self.fst.start
    }

    fn lookup(&self, state: &mut i32, symbol: i32) -> f64 {
        if symbol == self.unk {
            *state = self.fst.start;
            return self.max_cost;
        }
        let mut cost = 0.0f32;
        let mut s = *state;
        let mut arc = self.fst.find_label(s, symbol);
        while arc.is_none() {
            let Some(b) = self.fst.find_backoff(s) else {
                *state = self.fst.start;
                return self.max_cost;
            };
            s = b.nextstate;
            cost += b.weight;
            arc = self.fst.find_label(s, symbol);
        }
        let arc = arc.unwrap();
        let mut c = (cost + arc.weight) as f64;
        if self.max_cost < c {
            c = self.max_cost;
        }
        *state = arc.nextstate;
        c
    }

    pub fn cost_for_class(&self, c: i32, mut state: i32) -> (f64, i32) {
        let mut cost = 0.0f64;
        if c >= 0 && (c as usize) < self.class_symbols.len() {
            for &sym in &self.class_symbols[c as usize] {
                cost += self.lookup(&mut state, sym);
            }
        } else {
            cost += self.lookup(&mut state, self.unk);
        }
        (cost, state)
    }

    fn code_points(s: &[u8]) -> Vec<&[u8]> {
        let mut out = Vec::new();
        let mut i = 0usize;
        while i < s.len() {
            let c = s[i];
            let mut n = if c < 0x80 {
                1
            } else if c < 0xC0 {
                1
            } else if c < 0xE0 {
                2
            } else if c < 0xF0 {
                3
            } else {
                4
            };
            n = n.min(s.len() - i);
            out.push(&s[i..i + n]);
            i += n;
        }
        out
    }

    fn decode_cp(cp: &[u8]) -> u32 {
        let c = cp[0];
        if cp.len() == 1 {
            return c as u32;
        }
        let mut v = (c as u32) & (0x7Fu32 >> (cp.len() as u32));
        for &b in &cp[1..] {
            v = (v << 6) | ((b as u32) & 0x3F);
        }
        v
    }

    fn is_horiz_whitespace(c: u32) -> bool {
        c == 0x09
            || c == 0x20
            || c == 0xA0
            || c == 0x1680
            || (0x2000..=0x200A).contains(&c)
            || c == 0x202F
            || c == 0x205F
            || c == 0x3000
    }

    fn is_whitespace(c: u32) -> bool {
        (0x09..=0x0D).contains(&c)
            || c == 0x20
            || c == 0x85
            || Self::is_horiz_whitespace(c)
            || c == 0x2028
            || c == 0x2029
    }

    fn replace_all(s: &[u8], from: &[u8], to: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(s.len());
        let mut i = 0usize;
        while i < s.len() {
            if i + from.len() <= s.len() && &s[i..i + from.len()] == from {
                out.extend_from_slice(to);
                i += from.len();
            } else {
                out.push(s[i]);
                i += 1;
            }
        }
        out
    }

    fn normalize(s: &[u8]) -> Vec<u8> {
        let mut p = s.to_vec();
        for from in [
            [0xE2u8, 0x80, 0x8E],
            [0xE2, 0x80, 0x8D],
            [0xE2, 0x80, 0x8C],
            [0xE2, 0x80, 0xA9],
        ] {
            p = Self::replace_all(&p, &from, b" ");
        }
        if !s.is_empty() {
            let cps = Self::code_points(s);
            if cps.len() == 1 {
                if Self::is_horiz_whitespace(Self::decode_cp(cps[0])) {
                    return b"<space>".to_vec();
                }
                if (s[0] as i8) <= 31 {
                    return Vec::new();
                }
            }
        }
        Self::replace_all(&p, b" ", &[])
    }

    fn prepare_points(s: &[u8]) -> Vec<Vec<u8>> {
        let norm = Self::normalize(s);
        let cps = Self::code_points(&norm);
        let mut out = Vec::new();
        let mut i = 0usize;
        if !cps.is_empty() && cps[0] == [0xC2, 0xA0] {
            out.push(b"<space>".to_vec());
            i = 1;
        }
        while i < cps.len() {
            let cp = cps[i];
            i += 1;
            if Self::is_whitespace(Self::decode_cp(cp)) {
                continue;
            }
            if cp == b" " {
                out.push(b"<space>".to_vec());
            } else {
                out.push(cp.to_vec());
            }
        }
        out
    }
}
