use crate::math::{cmax, cmin, eigen_pexp, eigen_sum};
use crate::resources::Resources;
use crate::tables::rune::{ISALPHAR, ISALPHAS, TOLOWERP, TOLOWERR, TOLOWERS};
use anyhow::{Context, Result, ensure};
use serde::Deserialize;

#[derive(Deserialize)]
struct ArraySpec {
    offset: usize,
    shape: Vec<usize>,
}

#[derive(Deserialize)]
struct NgramSpec {
    seed: u64,
    ngram_lengths: Vec<usize>,
    vocab_sizes: Vec<usize>,
    #[serde(default = "default_max_splits")]
    max_splits: usize,
    #[serde(default = "default_true")]
    lowercase: bool,
}

fn default_max_splits() -> usize {
    128
}
fn default_true() -> bool {
    true
}

#[derive(Deserialize)]
struct EmbeddingSpec {
    codes: ArraySpec,
    codebook: ArraySpec,
}

#[derive(Deserialize)]
struct LayerSpec {
    weights: ArraySpec,
    bias: ArraySpec,
    scale: f64,
    #[serde(default)]
    relu: bool,
}

#[derive(Deserialize)]
struct LangIdManifest {
    ngram: NgramSpec,
    embeddings: Vec<EmbeddingSpec>,
    layers: Vec<LayerSpec>,
    labels: Vec<String>,
}

struct Embedding {
    codes: Vec<u8>,
    codebook: Vec<f32>,
    m: usize,
    b: usize,
}

struct Dense {
    weights: Vec<i8>,
    row_sums: Vec<i32>,
    scale: f32,
    bias: Vec<f32>,
    relu: bool,
    units: usize,
    inputs: usize,
}

pub struct LanguageIdentifier {
    seed: u64,
    ngram_lengths: Vec<usize>,
    vocab_sizes: Vec<usize>,
    max_splits: usize,
    lowercase: bool,
    embeddings: Vec<Embedding>,
    layers: Vec<Dense>,
    pub labels: Vec<String>,
}

impl LanguageIdentifier {
    pub fn new(resources: &Resources) -> Result<Self> {
        let manifest_bytes = resources
            .read("langid.json")
            .context("The language identifier is missing")?;
        let blob = resources
            .read("gocr/gocr_models/line_recognition_mobile_convnext320_omni/tflite_langid.tflite")
            .context("The language identifier weights are missing")?;
        let manifest: LangIdManifest =
            serde_json::from_slice(&manifest_bytes).context("Bad language identifier manifest")?;

        let read_floats = |spec: &ArraySpec| -> Result<Vec<f32>> {
            let count: usize = spec.shape.iter().product();
            ensure!(
                spec.offset + 4 * count <= blob.len(),
                "Bad language identifier weights"
            );
            Ok(blob[spec.offset..spec.offset + 4 * count]
                .chunks_exact(4)
                .map(|c| f32::from_le_bytes(c.try_into().unwrap()))
                .collect())
        };
        let read_bytes = |spec: &ArraySpec| -> Result<Vec<u8>> {
            let count: usize = spec.shape.iter().product();
            ensure!(
                spec.offset + count <= blob.len(),
                "Bad language identifier weights"
            );
            Ok(blob[spec.offset..spec.offset + count].to_vec())
        };

        let mut embeddings = Vec::with_capacity(manifest.embeddings.len());
        for spec in &manifest.embeddings {
            ensure!(
                spec.codes.shape.len() >= 2 && spec.codebook.shape.len() >= 2,
                "Bad language identifier manifest"
            );
            embeddings.push(Embedding {
                codes: read_bytes(&spec.codes)?,
                codebook: read_floats(&spec.codebook)?,
                m: spec.codes.shape[1],
                b: spec.codebook.shape[1],
            });
        }

        let mut layers = Vec::with_capacity(manifest.layers.len());
        for spec in &manifest.layers {
            ensure!(spec.weights.shape.len() >= 2, "Bad language identifier manifest");
            let raw_w = read_bytes(&spec.weights)?;
            let bias = read_floats(&spec.bias)?;
            let weights: Vec<i8> = raw_w.into_iter().map(|b| b as i8).collect();
            let units = spec.weights.shape[0];
            let inputs = spec.weights.shape[1];
            let mut row_sums = Vec::with_capacity(units);
            for r in 0..units {
                let sum: i32 = weights[r * inputs..(r + 1) * inputs]
                    .iter()
                    .map(|&w| w as i32)
                    .sum();
                row_sums.push(sum);
            }
            layers.push(Dense {
                weights,
                row_sums,
                scale: spec.scale as f32,
                bias,
                relu: spec.relu,
                units,
                inputs,
            });
        }

        ensure!(
            embeddings.len() == manifest.ngram.ngram_lengths.len()
                && manifest.ngram.ngram_lengths.len() == manifest.ngram.vocab_sizes.len()
                && manifest.ngram.max_splits > 0,
            "Bad language identifier manifest"
        );

        Ok(Self {
            seed: manifest.ngram.seed,
            ngram_lengths: manifest.ngram.ngram_lengths,
            vocab_sizes: manifest.ngram.vocab_sizes,
            max_splits: manifest.ngram.max_splits,
            lowercase: manifest.ngram.lowercase,
            embeddings,
            layers,
            labels: manifest.labels,
        })
    }

    pub fn identify(&self, text: &str) -> String {
        let utf8 = text.as_bytes();
        let scores = self.scores(utf8);
        if scores.is_empty() {
            return "und".to_owned();
        }
        let mut best = "";
        let mut confidence = 0.0f32;
        for (i, &s) in scores.iter().enumerate() {
            if s > confidence {
                best = &self.labels[i];
                confidence = s;
            }
        }
        if best == "unknown" {
            best = "und";
        }
        Self::sanitize(utf8, best, confidence)
    }

    pub fn scores(&self, utf8: &[u8]) -> Vec<f32> {
        let (text, spans) = Self::tokenize(utf8, self.max_splits, self.lowercase);
        let mut features = Vec::new();
        for (k, emb) in self.embeddings.iter().enumerate() {
            let n = self.ngram_lengths[k];
            let vocab = self.vocab_sizes[k] as u64;
            let mut ids = Vec::with_capacity(spans.len());
            for i in 0..spans.len() {
                let mut len = 0usize;
                for &(_, slen) in &spans[i..spans.len().min(i + n)] {
                    len += slen;
                }
                let off = spans[i].0;
                len = len.min(text.len() - off);
                ids.push((Self::murmur_hash64(&text[off..off + len], self.seed) % vocab + 1) as usize);
            }
            let mut out = vec![0.0f32; emb.m * emb.b];
            let mut count = 0usize;
            for id in ids {
                if id == 0 {
                    break;
                }
                for j in 0..emb.m {
                    let row = (emb.codes[id * emb.m + j] as usize) * emb.b;
                    for e in 0..emb.b {
                        out[j * emb.b + e] += emb.codebook[row + e];
                    }
                }
                count += 1;
            }
            if count >= 2 {
                let denom = count as f32;
                for v in &mut out {
                    *v /= denom;
                }
            }
            features.extend_from_slice(&out);
        }
        for layer in &self.layers {
            features = Self::hybrid_dense(&features, layer);
        }
        Self::softmax(&features)
    }

    fn hybrid_dense(input: &[f32], l: &Dense) -> Vec<f32> {
        let mut out = l.bias.clone();
        let apply_act = |v: &mut Vec<f32>| {
            if l.relu {
                for x in v.iter_mut() {
                    *x = cmax(0.0, *x);
                }
            }
        };
        if input.iter().all(|&x| x == 0.0) {
            apply_act(&mut out);
            return out;
        }
        let mut rmin = 0.0f32;
        let mut rmax = 0.0f32;
        for &v in input {
            rmin = cmin(rmin, v);
            rmax = cmax(rmax, v);
        }
        let mut quantized = vec![0i32; input.len()];
        let mut scaling_factor = 1.0f32;
        let mut offset = 0i32;
        if rmin != rmax {
            let qmin = -128.0f64;
            let qmax = 127.0f64;
            let scale = ((rmax - rmin) as f64) / (qmax - qmin);
            let from_min = qmin - (rmin as f64) / scale;
            let from_max = qmax - (rmax as f64) / scale;
            let err_min = qmin.abs() + ((rmin as f64) / scale).abs();
            let err_max = qmax.abs() + ((rmax as f64) / scale).abs();
            let zp = if err_min < err_max {
                from_min
            } else {
                from_max
            };
            offset = if zp <= qmin {
                -128
            } else if zp >= qmax {
                127
            } else {
                (zp.round() as i8) as i32
            };
            scaling_factor = scale as f32;
            let inv = if scaling_factor == 0.0 {
                0.0
            } else {
                (1.0 / (scaling_factor as f64)) as f32
            };
            for (i, &v) in input.iter().enumerate() {
                let q = ((v * inv).round() as i32) + offset;
                quantized[i] = q.clamp(-128, 127);
            }
        }
        let factor = scaling_factor * l.scale;
        for r in 0..l.units {
            let mut dot = 0i32;
            let base = r * l.inputs;
            for c in 0..l.inputs {
                dot += (l.weights[base + c] as i32) * quantized[c];
            }
            dot -= l.row_sums[r] * offset;
            out[r] += (dot as f32) * factor;
        }
        apply_act(&mut out);
        out
    }

    fn softmax(logits: &[f32]) -> Vec<f32> {
        if logits.is_empty() {
            return Vec::new();
        }
        let mut mx = logits[0];
        for &v in &logits[1..] {
            if v > mx {
                mx = v;
            }
        }
        let mut out: Vec<f32> = logits.iter().map(|&v| v - mx).collect();
        let vec_len = (out.len() / 4) * 4;
        for v in &mut out[..vec_len] {
            *v = eigen_pexp(*v);
        }
        for v in &mut out[vec_len..] {
            *v = v.exp();
        }
        let scale = 1.0 / eigen_sum(&out);
        for v in &mut out {
            *v *= scale;
        }
        out
    }

    fn tokenize(input: &[u8], max_splits: usize, lowercase: bool) -> (Vec<u8>, Vec<(usize, usize)>) {
        let owned;
        let s: &[u8] = if lowercase {
            owned = Self::lowercase_unicode(input);
            &owned
        } else {
            input
        };
        let mut text = vec![b'^'];
        let mut spans = vec![(0usize, 1usize)];
        let mut i = 0usize;
        while i < s.len() && spans.len() + 1 < max_splits {
            let (r, len) = char_n_to_rune(s, i);
            if r == RUNE_ERROR {
                return (Vec::new(), Vec::new());
            }
            if len == 0 {
                break;
            }
            if is_alpha_rune(r) {
                spans.push((text.len(), len));
                text.extend_from_slice(&s[i..i + len]);
            } else {
                spans.push((text.len(), 1));
                text.push(b' ');
            }
            i += len;
        }
        spans.push((text.len(), 1));
        text.push(b'$');
        (text, spans)
    }

    fn lowercase_unicode(s: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(s.len());
        let mut i = 0usize;
        while i < s.len() {
            let (mut r, len) = char_n_to_rune(s, i);
            if is_alpha_rune(r) {
                r = to_lower_rune(r);
            }
            push_rune_utf8(r, &mut out);
            if len == 0 {
                break;
            }
            i += len;
        }
        out
    }

    fn murmur_hash64(data: &[u8], seed: u64) -> u64 {
        const M: u64 = 0xC6A4_A793_5BD1_E995;
        let len = data.len();
        let mut h = seed ^ ((len as u64).wrapping_mul(M));
        let n8 = len & !7;
        for chunk in data[..n8].chunks_exact(8) {
            let mut k = u64::from_le_bytes(chunk.try_into().unwrap());
            k = k.wrapping_mul(M);
            k ^= k >> 47;
            k = k.wrapping_mul(M);
            h ^= k;
            h = h.wrapping_mul(M);
        }
        if (len & 7) != 0 {
            let mut t = 0u64;
            for &b in data[n8..].iter().rev() {
                t = (t << 8) | (b as u64);
            }
            h ^= t;
            h = h.wrapping_mul(M);
        }
        h ^= h >> 47;
        h = h.wrapping_mul(M);
        h ^= h >> 47;
        h
    }

    fn sanitize(text: &[u8], lang: &str, confidence: f32) -> String {
        let length = text.iter().filter(|&&b| (b as i8) >= -64).count();
        if confidence < 0.2 || length < 5 {
            return "und".to_owned();
        }
        if lang.len() >= 5 {
            if lang.ends_with("-Latn") {
                return "und".to_owned();
            }
        } else if lang == "ru"
            && (length as f64) * 0.005 < Self::count_obsolete_russian_chars(text) as f64
        {
            return "ru-PETR1708".to_owned();
        }
        lang.to_owned()
    }

    fn count_obsolete_russian_chars(s: &[u8]) -> usize {
        let mut runes = Vec::new();
        let mut i = 0usize;
        while i < s.len() {
            let (r, len) = char_n_to_rune(s, i);
            runes.push(r);
            i += if len != 0 { len } else { s.len() };
        }
        let mut count = 0usize;
        for &r in &runes {
            if matches!(r, 0x49 | 0x69 | 0x462 | 0x463 | 0x472 | 0x473 | 0x474 | 0x475) {
                count += 1;
            }
        }
        let mut k = 0usize;
        while k + 2 < runes.len() {
            if is_alpha_rune(runes[k])
                && (runes[k + 1] == 0x44A || runes[k + 1] == 0x42A)
                && !is_alpha_rune(runes[k + 2])
            {
                count += 1;
                k += 3;
            } else {
                k += 1;
            }
        }
        count
    }
}

// MARK: - Plan 9 libutf

const RUNE_ERROR: i32 = 0xFFFD;
const RUNE_DELTA: i32 = 1_048_576;

fn char_n_to_rune(s: &[u8], i: usize) -> (i32, usize) {
    let n = s.len() - i;
    if n < 1 {
        return (RUNE_ERROR, 0);
    }
    let c = s[i] as u32;
    if c < 0x80 {
        return (c as i32, 1);
    }
    if n == 1 {
        return (RUNE_ERROR, 0);
    }
    let c1 = (s[i + 1] as u32) ^ 0x80;
    if c1 > 0x3F {
        return (RUNE_ERROR, 1);
    }
    if c <= 0xDF {
        if c >= 0xC0 {
            let v = ((c & 0x1F) << 6) | c1;
            if v >= 0x80 {
                return (v as i32, 2);
            }
        }
        return (RUNE_ERROR, 1);
    }
    if n < 3 {
        return (RUNE_ERROR, 0);
    }
    let c2 = (s[i + 2] as u32) ^ 0x80;
    if c2 > 0x3F {
        return (RUNE_ERROR, 1);
    }
    if c <= 0xEF {
        let v = ((c & 0xF) << 12) | (c1 << 6);
        if v >= 0x800 {
            return ((v | c2) as i32, 3);
        }
        return (RUNE_ERROR, 1);
    }
    if n == 3 {
        return (RUNE_ERROR, 0);
    }
    let c3 = (s[i + 3] as u32) ^ 0x80;
    if c3 > 0x3F || c > 0xF7 {
        return (RUNE_ERROR, 1);
    }
    let v = (((c & 7) << 12) | (c1 << 6) | c2) << 6;
    if v.wrapping_sub(0x110000) < 0xFFF0_0000 {
        return (RUNE_ERROR, 1);
    }
    ((v | c3) as i32, 4)
}

fn push_rune_utf8(r: i32, out: &mut Vec<u8>) {
    let mut c = r as u32;
    if c <= 0x7F {
        out.push(c as u8);
    } else if c <= 0x7FF {
        out.push((0xC0 | (c >> 6)) as u8);
        out.push((0x80 | (c & 0x3F)) as u8);
    } else {
        if c > 0x10FFFF {
            c = RUNE_ERROR as u32;
        }
        if c <= 0xFFFF {
            out.push((0xE0 | (c >> 12)) as u8);
            out.push((0x80 | ((c >> 6) & 0x3F)) as u8);
            out.push((0x80 | (c & 0x3F)) as u8);
        } else {
            out.push((0xF0 | (c >> 18)) as u8);
            out.push((0x80 | ((c >> 12) & 0x3F)) as u8);
            out.push((0x80 | ((c >> 6) & 0x3F)) as u8);
            out.push((0x80 | (c & 0x3F)) as u8);
        }
    }
}

fn rb_search(c: i32, t: &[i32], stride: usize) -> Option<usize> {
    let mut base = 0usize;
    let mut n = t.len() / stride;
    while n > 1 {
        let m = n >> 1;
        if c >= t[base + m * stride] {
            base += m * stride;
            n -= m;
        } else {
            n = m;
        }
    }
    if n != 0 && c >= t[base] {
        Some(base)
    } else {
        None
    }
}

fn is_alpha_rune(c: i32) -> bool {
    if let Some(p) = rb_search(c, ISALPHAR, 2)
        && c >= ISALPHAR[p]
        && c <= ISALPHAR[p + 1]
    {
        return true;
    }
    if let Some(p) = rb_search(c, ISALPHAS, 1)
        && c == ISALPHAS[p]
    {
        return true;
    }
    false
}

fn to_lower_rune(c: i32) -> i32 {
    if let Some(p) = rb_search(c, TOLOWERR, 3)
        && c >= TOLOWERR[p]
        && c <= TOLOWERR[p + 1]
    {
        return c + TOLOWERR[p + 2] - RUNE_DELTA;
    }
    if let Some(p) = rb_search(c, TOLOWERP, 3)
        && c >= TOLOWERP[p]
        && c <= TOLOWERP[p + 1]
        && ((c - TOLOWERP[p]) & 1) == 0
    {
        return c + TOLOWERP[p + 2] - RUNE_DELTA;
    }
    if let Some(p) = rb_search(c, TOLOWERS, 2)
        && c == TOLOWERS[p]
    {
        return c + TOLOWERS[p + 1] - RUNE_DELTA;
    }
    c
}
