pub mod bidi;
pub mod curve;
pub mod indic;
pub mod langcode;
pub mod lu;
pub mod words;

use crate::ctc_decoder::{CtcBeamDecoder, sparse_dequantize_frame_into};
use crate::detector::PyramidLevel;
use crate::image::GrayImage;
use crate::language_id::LanguageIdentifier;
use crate::libyuv_scale::FilterMode;
use crate::line_cache::{CacheKey, LineCache};
use crate::lite::{BatchPool, configured_max_workers};
use crate::math::{eigen_sum_exp, fma_f32, sin_cos_f32, sin_cos_f64, stable_sort};
use crate::page_layout::{AksaraResult, Entity, EntityType, PageLayout, RotatedBox, WordBreak};
use crate::proto::ProtoReader;
use crate::recognizer::bidi::symbols_visual_to_logical;
use crate::recognizer::curve::{CurveMapper, curve_to_page, curved_line_image};
use crate::recognizer::indic::join_symbols_logical;
use crate::recognizer::langcode::most_likely_script;
use crate::recognizer::words::{
    RecSymbol, RecWord, build_words, containing_box_with_average_angle, estimate_word_colors,
    has_any_rtl, join_ellipsis_dots, recompute_space_word_break_boxes, to_page,
};
use crate::resources::Resources;
use anyhow::{Context, Result, anyhow, ensure};
use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};

const MODEL_ROOT: &str = "gocr/gocr_models/";
const MODEL_DIR: &str = "gocr/gocr_models/line_recognition_mobile_convnext320_omni/";
const MULTI_PASS_CONFIG: &str =
    "gocr/gocr_models/gocr_line_recognition_omni_mobile_chrome_multiscript_2024_q4.binarypb";

const LINE_HEIGHT: usize = 32;
const CHUNK_WIDTH: usize = 136;
const PAD: usize = 16;
const FRAME_WIDTH: usize = 4;
const BATCH_SIZE: usize = 8;
const CHUNK_INPUT: usize = PAD + CHUNK_WIDTH + PAD; // 168

#[derive(Default)]
struct RecognizerConfig {
    #[allow(dead_code)]
    recognizer_name: String,
    model_path: String,
    label_map_path: String,
    script_id: String,
    base_dir_rtl: bool,
    has_ctc_decoder: bool,
    script_names: Vec<String>,
    supported_scripts: Vec<String>,
    content_type_names: Vec<String>,
    symbol_box_index: i32,
    script_index: i32,
    content_type_index: i32,
    direction_index: i32,
    pool_size: usize,
}

impl RecognizerConfig {
    fn parse(line_recognizer_config: &[u8]) -> Option<Self> {
        let mut sub: &[u8] = &[];
        let mut r = ProtoReader::new(line_recognizer_config);
        while r.next() {
            if r.field != 2 {
                continue;
            }
            let mut any = ProtoReader::new(r.bytes);
            while any.next() {
                if any.field == 2 {
                    sub = any.bytes;
                }
            }
        }
        if sub.is_empty() {
            return None;
        }
        let mut cfg = Self {
            pool_size: 1,
            ..Default::default()
        };
        let mut g = ProtoReader::new(sub);
        while g.next() {
            match g.field {
                1 => cfg.recognizer_name = g.string(),
                12 => cfg.base_dir_rtl = g.varint != 0,
                14 => cfg.label_map_path = g.string(),
                17 => cfg.script_id = g.string(),
                13 => {
                    let mut t = ProtoReader::new(g.bytes);
                    while t.next() {
                        if t.field != 3 {
                            continue;
                        }
                        let mut p = ProtoReader::new(t.bytes);
                        while p.next() {
                            if p.field == 1 {
                                cfg.model_path = p.string();
                            }
                            if p.field == 2 {
                                cfg.pool_size = (p.int() as usize).max(1);
                            }
                        }
                    }
                }
                102 => {
                    let mut d = ProtoReader::new(g.bytes);
                    while d.next() {
                        match d.field {
                            1 => {
                                let mut cd = ProtoReader::new(d.bytes);
                                while cd.next() {
                                    if cd.field == 1 {
                                        cfg.has_ctc_decoder = true;
                                    }
                                }
                            }
                            10 => cfg.script_names.push(d.string()),
                            11 => cfg.supported_scripts.push(d.string()),
                            12 => cfg.content_type_names.push(d.string()),
                            19 => cfg.symbol_box_index = d.int(),
                            20 => cfg.script_index = d.int(),
                            21 => cfg.content_type_index = d.int(),
                            22 => cfg.direction_index = d.int(),
                            _ => {}
                        }
                    }
                }
                _ => {}
            }
        }
        if !g.ok || cfg.model_path.is_empty() {
            None
        } else {
            Some(cfg)
        }
    }
}

// MARK: - Line images

#[inline(always)]
fn round_half_away(v: f32) -> i32 {
    v.round() as i32
}

fn aligned_box(b: &RotatedBox) -> (i32, i32, i32, i32) {
    let a = b.angle;
    if a == 0.0 {
        return (b.left, b.top, b.width, b.height);
    }
    let r = a * 0.0174532924;
    let (sd, cd) = sin_cos_f64(r as f64);
    let s = sd as f32;
    let c = cd as f32;
    let fw = (b.width - 1) as f32;
    let fh = (b.height - 1) as f32;
    let fl = b.left as f32;
    let ft = b.top as f32;
    let x1 = c * fw + fl;
    let y1 = s * fw + ft;
    let x2 = x1 - s * fh;
    let y2 = y1 + c * fh;
    let x3 = -(s * fh) + fl;
    let y3 = c * fh + ft;
    let mnx = fl.min(x1).min(x2).min(x3);
    let mxx = fl.max(x1).max(x2).max(x3);
    let mny = ft.min(y1).min(y2).min(y3);
    let mxy = ft.max(y1).max(y2).max(y3);
    let l = round_half_away(mnx);
    let t = round_half_away(mny);
    let ri = round_half_away(mnx + (mxx - mnx));
    let bt = round_half_away(mny + (mxy - mny));
    (l, t, ri - l + 1, bt - t + 1)
}

fn clip_rect(r: &mut (i32, i32, i32, i32), w: i32, h: i32) {
    if r.0 < 0 {
        r.2 += r.0;
        r.0 = 0;
    }
    if r.1 < 0 {
        r.3 += r.1;
        r.1 = 0;
    }
    if r.0 + r.2 > w {
        r.2 = w - r.0;
    }
    if r.1 + r.3 > h {
        r.3 = h - r.1;
    }
}

struct BilinearTable {
    float: [f32; 4 * 1024],
    fixed: [i32; 4 * 1024],
}

fn bilinear_table() -> &'static BilinearTable {
    static TABLE: OnceLock<BilinearTable> = OnceLock::new();
    TABLE.get_or_init(|| {
        let mut float = [0.0f32; 4 * 1024];
        let mut fixed = [0i32; 4 * 1024];
        for idx in 0..1024 {
            let fx = (idx & 31) as f64 / 32.0;
            let fy = (idx >> 5) as f64 / 32.0;
            let w = [(1.0 - fx) * (1.0 - fy), fx * (1.0 - fy), (1.0 - fx) * fy, fx * fy];
            for k in 0..4 {
                float[4 * idx + k] = w[k] as f32;
                fixed[4 * idx + k] = (w[k] * 32768.0).round_ties_even() as i32;
            }
        }
        BilinearTable { float, fixed }
    })
}

#[allow(clippy::too_many_arguments)]
fn warp(
    page: &GrayImage,
    cl: usize,
    ct: usize,
    sw: usize,
    sh: usize,
    m: [f32; 6],
    dw: usize,
    dh: usize,
) -> GrayImage {
    let mut out = GrayImage::new(dw, dh);
    let fp: [i64; 6] = m.map(|v| (v * 1024.0).round_ties_even() as i64);
    let pw = page.width;
    let tbl = bilinear_table();
    let tf = &tbl.float;
    let tq = &tbl.fixed;
    let base = ct * pw + cl;
    let src = |x: i32, y: i32| page.data[base + y as usize * pw + x as usize] as i32;
    let sw_i = sw as i32;
    let sh_i = sh as i32;
    for v in 0..dh {
        let vi = v as i64;
        for u in 0..dw {
            let ui = u as i64;
            let xf = (fp[4] + 16 + ui * fp[0] + vi * fp[1]) as i32;
            let yf = (fp[5] + 16 + ui * fp[2] + vi * fp[3]) as i32;
            let x = ((xf >> 10) as i16) as i32;
            let y = ((yf >> 10) as i16) as i32;
            let t = 4 * (((yf & 0x3E0) | ((xf >> 5) & 0x1F)) as usize);
            let value = if (x & 0xFFFF) < sw_i - 1 && (y & 0xFFFF) < sh_i - 1 {
                let a = tf[t] * src(x, y) as f32 + tf[t + 1] * src(x + 1, y) as f32;
                let val = (a + tf[t + 2] * src(x, y + 1) as f32)
                    + tf[t + 3] * src(x + 1, y + 1) as f32;
                (val.round_ties_even() as i32).clamp(0, 255)
            } else {
                let x0 = if x < 0 { 0 } else { x.min(sw_i - 1) };
                let x1 = if x < -1 { 0 } else { (x + 1).min(sw_i - 1) };
                let y0 = if y < 0 { 0 } else { y.min(sh_i - 1) };
                let y1 = if y < -1 { 0 } else { (y + 1).min(sh_i - 1) };
                let sum = tq[t] * src(x0, y0)
                    + tq[t + 1] * src(x1, y0)
                    + tq[t + 2] * src(x0, y1)
                    + tq[t + 3] * src(x1, y1);
                (sum + 0x4000) >> 15
            };
            out.data[v * dw + u] = value as u8;
        }
    }
    out
}

fn line_image(page: &GrayImage, b: &RotatedBox) -> GrayImage {
    if let Some(ref curve) = b.curve {
        return curved_line_image(page, curve, true);
    }
    if b.angle == 0.0 {
        let mut r = (b.left, b.top, b.width, b.height);
        clip_rect(&mut r, page.width as i32, page.height as i32);
        if r.2 <= 0 || r.3 <= 0 {
            return GrayImage::default();
        }
        let rw = r.2 as usize;
        let rh = r.3 as usize;
        let mut out = GrayImage::new(rw, rh);
        GrayImage::copy_rows(
            &page.data,
            r.1 as usize * page.width + r.0 as usize,
            page.width,
            &mut out.data,
            0,
            rw,
            rw,
            rh,
        );
        return out;
    }
    let mut r = aligned_box(b);
    clip_rect(&mut r, page.width as i32, page.height as i32);
    if r.2 <= 0 || r.3 <= 0 || b.width <= 0 || b.height <= 0 {
        return GrayImage::default();
    }
    let rad = ((b.angle as f64) * 3.141592653589793 / 180.0) as f32;
    let (sd, cd) = sin_cos_f64(rad as f64);
    let s = sd as f32;
    let c = cd as f32;
    let m = [c, -s, s, c, (b.left - r.0) as f32, (b.top - r.1) as f32];
    warp(
        page,
        r.0 as usize,
        r.1 as usize,
        r.2 as usize,
        r.3 as usize,
        m,
        b.width as usize,
        b.height as usize,
    )
}

fn scale_to_height(img: &GrayImage) -> GrayImage {
    if img.height == LINE_HEIGHT {
        return img.clone();
    }
    let sc = LINE_HEIGHT as f32 / img.height as f32;
    let w = ((sc * img.width as f32).round_ties_even() as isize).max(1) as usize;
    let h = ((sc * img.height as f32).round_ties_even() as isize).max(1) as usize;
    img.scaled(w, h, FilterMode::Box)
}

fn chunks(img: &GrayImage) -> Vec<Vec<u8>> {
    let mut out = Vec::new();
    let w = img.width;
    let h = img.height;
    let mut s = 0usize;
    loop {
        let left = s.min(PAD);
        let n = if s + CHUNK_WIDTH + PAD <= w {
            CHUNK_WIDTH + PAD
        } else {
            w - s
        };
        let mut c = vec![0u8; h * CHUNK_INPUT];
        GrayImage::copy_rows(
            &img.data,
            s - left,
            w,
            &mut c,
            PAD - left,
            CHUNK_INPUT,
            left + n,
            h,
        );
        out.push(c);
        s += CHUNK_WIDTH;
        if s >= w {
            break;
        }
    }
    out
}

fn rotate180(img: &GrayImage) -> GrayImage {
    let mut out = img.clone();
    out.data.reverse();
    out
}

// MARK: - Script recognizer

#[derive(Clone, Default)]
struct LineTensors {
    frames: usize,
    logits: Vec<f32>,
    left: Vec<f32>,
    right: Vec<f32>,
    top: Vec<f32>,
    height: Vec<f32>,
    script: Vec<f32>,
    content: Vec<f32>,
    direction: Vec<f32>,
}

impl LineTensors {
    fn append(&mut self, chunk: &LineTensors) {
        self.frames += chunk.frames;
        self.logits.extend_from_slice(&chunk.logits);
        self.left.extend_from_slice(&chunk.left);
        self.right.extend_from_slice(&chunk.right);
        self.top.extend_from_slice(&chunk.top);
        self.height.extend_from_slice(&chunk.height);
        self.script.extend_from_slice(&chunk.script);
        self.content.extend_from_slice(&chunk.content);
        self.direction.extend_from_slice(&chunk.direction);
    }
}

#[derive(Clone, Copy, Deserialize)]
struct OutputQuantization {
    scale: f32,
    zero_point: i32,
}

fn dequantize_dense(q: &[u8], scale: f32, zp: i32) -> Vec<f32> {
    let n = q.len();
    let mut out = vec![0.0f32; n];
    let bias = ((scale as f64) * (-zp as f64)) as f32;
    let mut i = 0usize;
    while i + 8 <= n {
        for j in i..(i + 8) {
            out[j] = fma_f32(q[j] as f32, scale, bias);
        }
        i += 8;
    }
    while i < n {
        out[i] = ((scale as f64) * ((q[i] as i32 - zp) as f64)) as f32;
        i += 1;
    }
    out
}

fn reduce_gated_softmax(act: &[f32], gate: &[f32], frames: usize, classes: usize) -> Vec<f32> {
    let mut acc = vec![0.0f32; classes];
    let mut gsum = 0.0f32;
    for t in 0..frames {
        let g = gate[t];
        let row = &act[t * classes..(t + 1) * classes];
        for c in 0..classes {
            acc[c] += g * row[c];
        }
        gsum += g;
    }
    let mut mx = -f32::MAX;
    for v in &mut acc {
        *v /= gsum + 1.0;
        if *v > mx {
            mx = *v;
        }
    }
    let mut sum = 0.0f32;
    for v in &mut acc {
        *v = (*v - mx).exp();
        sum += *v;
    }
    for v in &mut acc {
        *v /= sum;
    }
    acc
}

struct ScriptRecognizer {
    config: RecognizerConfig,
    decoder: Option<CtcBeamDecoder>,
    model: BatchPool,
    quantization: HashMap<String, OutputQuantization>,
    labels: HashMap<i32, String>,
    oov_class: Option<usize>,
    chunk_cache: LineCache<LineTensors>,
}

impl ScriptRecognizer {
    fn new(
        resources: &Resources,
        config_file: &str,
        quantization_all: &HashMap<String, HashMap<String, OutputQuantization>>,
    ) -> Result<Self> {
        let bytes = resources
            .read(&format!("{MODEL_ROOT}{config_file}"))
            .with_context(|| format!("Can't read the recognizer config {config_file}"))?;
        let cfg = RecognizerConfig::parse(&bytes)
            .with_context(|| format!("Can't read the recognizer config {config_file}"))?;
        let base = cfg.model_path.rsplit('/').next().unwrap_or("");
        let name = base.strip_suffix(".tflite").unwrap_or(base);
        let q = quantization_all
            .get(name)
            .cloned()
            .with_context(|| format!("No output quantization for {name}"))?;
        let model_path = resources.path(&format!("{MODEL_DIR}{name}.tflite"));
        let output_names = resources.output_names(&model_path)?;
        let model = BatchPool::new(model_path, output_names);

        let lm = resources
            .read(&format!("{MODEL_DIR}{}", cfg.label_map_path))
            .with_context(|| format!("Can't read {}", cfg.label_map_path))?;
        let mut labels = HashMap::new();
        let mut lr = ProtoReader::new(&lm);
        while lr.next() {
            if lr.field != 1 {
                continue;
            }
            let mut label_name = String::new();
            let mut id = 0i32;
            let mut e = ProtoReader::new(lr.bytes);
            while e.next() {
                if e.field == 1 {
                    label_name = e.string();
                }
                if e.field == 2 {
                    id = e.int();
                }
            }
            labels.entry(id).or_insert(label_name);
        }
        ensure!(
            lr.ok
                && !labels.is_empty()
                && labels.keys().copied().min() == Some(0)
                && labels.keys().copied().max() == Some(labels.len() as i32 - 1),
            "Label map {} doesn't match the model",
            cfg.label_map_path
        );
        let decoder = if cfg.has_ctc_decoder {
            let file = config_file
                .split_once('/')
                .map(|(_, rest)| rest)
                .unwrap_or(config_file);
            Some(CtcBeamDecoder::new(resources, MODEL_DIR, file)?)
        } else {
            None
        };
        // Only surface OOV replacement symbols for the shared CJK recognizer whose
        // 8,178-class output head omits rarer kanji (e.g. 轢, 礫, 詈).
        let oov_class = if cfg.label_map_path == "hanijpan_label_map.pb" {
            labels
                .iter()
                .find_map(|(&id, text)| (text == "\u{FFFD}").then_some(id as usize))
        } else {
            None
        };
        Ok(Self {
            config: cfg,
            decoder,
            model,
            quantization: q,
            labels,
            oov_class,
            chunk_cache: LineCache::new(),
        })
    }

    fn end_reading(&self) {
        self.chunk_cache.end_reading();
    }

    fn label(&self, id: i32) -> Option<&str> {
        self.labels.get(&id).map(String::as_str)
    }

    fn num_labels(&self) -> i32 {
        self.labels.len() as i32
    }

    fn run(&self, lines: &[GrayImage]) -> Result<Vec<LineTensors>> {
        let mut all_chunks = Vec::new();
        let mut refs: Vec<(usize, usize, usize)> = Vec::new();
        for (li, line) in lines.iter().enumerate() {
            if line.width == 0 {
                continue;
            }
            for (c, chunk) in chunks(line).into_iter().enumerate() {
                let off = c * CHUNK_WIDTH;
                refs.push((li, off, CHUNK_WIDTH.min(line.width - off)));
                all_chunks.push(chunk);
            }
        }
        let frames_per_chunk = CHUNK_INPUT / FRAME_WIDTH; // 42
        let first_frame = PAD / FRAME_WIDTH; // 4
        let mut out = vec![LineTensors::default(); lines.len()];
        if all_chunks.is_empty() {
            return Ok(out);
        }

        let keys: Vec<CacheKey> = all_chunks
            .iter()
            .enumerate()
            .map(|(c, data)| CacheKey::new(data, &refs[c].2))
            .collect();
        let mut shares: Vec<Option<LineTensors>> =
            keys.iter().map(|&k| self.chunk_cache.get(k)).collect();
        let missing: Vec<usize> = shares
            .iter()
            .enumerate()
            .filter_map(|(i, s)| s.is_none().then_some(i))
            .collect();

        if missing.is_empty() {
            for (c, share) in shares.into_iter().enumerate() {
                out[refs[c].0].append(&share.unwrap());
            }
            return Ok(self.finished(out));
        }

        let chunk_data: Vec<&[u8]> = missing.iter().map(|&i| all_chunks[i].as_slice()).collect();
        let num_batches = chunk_data.len().div_ceil(BATCH_SIZE);
        let chunk_bytes = LINE_HEIGHT * CHUNK_INPUT;

        let logits_q = *self
            .quantization
            .get("decode_logits")
            .context("The recognizer has no decode_logits output")?;

        let batch_bucket = |valid: usize| -> usize {
            match valid {
                0..=1 => 1,
                2 => 2,
                3..=4 => 4,
                _ => BATCH_SIZE,
            }
        };

        let outputs: Mutex<Vec<HashMap<String, (Vec<u8>, usize)>>> =
            Mutex::new((0..num_batches).map(|_| HashMap::new()).collect());
        let sparse_logits: Mutex<Vec<Vec<(f32, f32)>>> =
            Mutex::new((0..chunk_data.len()).map(|_| Vec::new()).collect());
        let shapes: Mutex<HashMap<String, Vec<usize>>> = Mutex::new(HashMap::new());
        let failure: Mutex<Option<anyhow::Error>> = Mutex::new(None);
        let next_batch = AtomicUsize::new(0);

        let run_batch = |b: usize| -> Result<()> {
            let valid_in_batch = (chunk_data.len() - b * BATCH_SIZE).min(BATCH_SIZE);
            let batch_cap = batch_bucket(valid_in_batch);
            let mut it = self.model.take(batch_cap)?;
            let run_res = (|| -> Result<()> {
                let input_shapes = [vec![
                    batch_cap as i32,
                    LINE_HEIGHT as i32,
                    CHUNK_INPUT as i32,
                    1,
                ]];
                let result = it.run(&input_shapes, |_, d| {
                    for j in 0..valid_in_batch {
                        let idx = b * BATCH_SIZE + j;
                        let c = chunk_data[idx];
                        d[j * chunk_bytes..j * chunk_bytes + c.len()].copy_from_slice(c);
                    }
                })?;
                let mut batch_out = HashMap::new();
                let mut batch_shapes = HashMap::new();
                for name in self.quantization.keys() {
                    if let Some(a) = result.get(name) {
                        batch_shapes.insert(name.clone(), a.shape.clone());
                        if name != "decode_logits" {
                            let inner = a.bytes.len() / (batch_cap * frames_per_chunk);
                            let valid_bytes = valid_in_batch * frames_per_chunk * inner;
                            batch_out.insert(
                                name.clone(),
                                (a.bytes[..valid_bytes].to_vec(), inner),
                            );
                        }
                    }
                }
                let logits = result
                    .get("decode_logits")
                    .context("Missing decode_logits")?;
                let c_dim = *batch_shapes
                    .get("decode_logits")
                    .and_then(|s| s.last())
                    .context("Missing decode_logits")?;
                ensure!(
                    logits.shape.len() == 3
                        && logits.bytes.len() == batch_cap * frames_per_chunk * c_dim,
                    "Missing decode_logits"
                );
                let mut batch_sparse = Vec::with_capacity(valid_in_batch);
                let mut packed_scratch = Vec::with_capacity(64);
                let stride0 = frames_per_chunk * c_dim;
                let stride1 = c_dim;
                for j in 0..valid_in_batch {
                    let idx = b * BATCH_SIZE + j;
                    let nf = refs[missing[idx]].2.div_ceil(FRAME_WIDTH);
                    let mut frames = Vec::with_capacity(nf * 5);
                    for f in 0..nf {
                        let off = j * stride0 + (first_frame + f) * stride1;
                        sparse_dequantize_frame_into(
                            &logits.bytes[off..off + c_dim],
                            c_dim,
                            logits_q.zero_point,
                            logits_q.scale,
                            5,
                            self.oov_class,
                            &mut packed_scratch,
                            &mut frames,
                        );
                    }
                    batch_sparse.push(frames);
                }
                drop(result);
                outputs.lock().unwrap()[b] = batch_out;
                {
                    let mut sl = sparse_logits.lock().unwrap();
                    for (j, frames) in batch_sparse.into_iter().enumerate() {
                        sl[b * BATCH_SIZE + j] = frames;
                    }
                }
                {
                    let mut sh = shapes.lock().unwrap();
                    for (k, v) in batch_shapes {
                        sh.entry(k).or_insert(v);
                    }
                }
                Ok(())
            })();
            self.model.give(batch_cap, it);
            run_res
        };

        let workers = configured_max_workers(self.config.pool_size).min(num_batches);
        if workers <= 1 {
            for b in 0..num_batches {
                run_batch(b)?;
            }
        } else {
            std::thread::scope(|scope| {
                for _ in 0..workers {
                    scope.spawn(|| loop {
                        if failure.lock().unwrap().is_some() {
                            return;
                        }
                        let b = next_batch.fetch_add(1, Ordering::Relaxed);
                        if b >= num_batches {
                            return;
                        }
                        if let Err(err) = run_batch(b) {
                            let mut f = failure.lock().unwrap();
                            if f.is_none() {
                                *f = Some(err);
                            }
                            return;
                        }
                    });
                }
            });
            if let Some(err) = failure.into_inner().unwrap() {
                return Err(err);
            }
        }

        let outputs = outputs.into_inner().unwrap();
        let sparse_logits = sparse_logits.into_inner().unwrap();
        let shapes = shapes.into_inner().unwrap();

        let dense_names = [
            "symbol_left_offset",
            "symbol_right_offset",
            "symbol_top",
            "symbol_height",
            "script_activations",
            "script_gates",
            "content_type_activations",
            "content_type_gates",
            "direction_activations",
            "direction_gates",
        ];
        let c_dim = *shapes
            .get("decode_logits")
            .and_then(|s| s.last())
            .context("The recognizer has no decode_logits output")?;
        ensure!(
            self.labels.len() + 1 == c_dim,
            "Label map {} doesn't match the model",
            self.config.label_map_path
        );

        let mut b0 = 0usize;
        while b0 < chunk_data.len() {
            let batch_out = &outputs[b0 / BATCH_SIZE];
            let mut d: Vec<(Vec<f32>, usize)> = Vec::with_capacity(dense_names.len());
            for name in dense_names {
                if let (Some((data, inner)), Some(q)) =
                    (batch_out.get(name), self.quantization.get(name))
                {
                    d.push((dequantize_dense(data, q.scale, q.zero_point), *inner));
                } else {
                    d.push((Vec::new(), 0));
                }
            }
            for j in 0..BATCH_SIZE {
                let idx = b0 + j;
                if idx >= chunk_data.len() {
                    break;
                }
                let c = missing[idx];
                let nf = refs[c].2.div_ceil(FRAME_WIDTH);
                let mut share = LineTensors::default();
                share.logits.reserve(nf * 10);
                for &(id, val) in &sparse_logits[idx] {
                    share.logits.push(id);
                    share.logits.push(val);
                }
                for f in 0..nf {
                    let src = j * frames_per_chunk + first_frame + f;
                    if !d[0].0.is_empty() {
                        share.left.push(d[0].0[src]);
                    }
                    if !d[1].0.is_empty() {
                        share.right.push(d[1].0[src]);
                    }
                    if !d[2].0.is_empty() {
                        share.top.push(d[2].0[src]);
                    }
                    if !d[3].0.is_empty() {
                        share.height.push(d[3].0[src]);
                    }
                    share.frames += 1;
                }
                for h in 0..3 {
                    let (ref act, inner) = d[4 + 2 * h];
                    let (ref gate, _) = d[5 + 2 * h];
                    if act.is_empty() {
                        continue;
                    }
                    let dst = match h {
                        0 => &mut share.script,
                        1 => &mut share.content,
                        _ => &mut share.direction,
                    };
                    for f in 0..nf {
                        let src = j * frames_per_chunk + first_frame + f;
                        dst.extend_from_slice(&act[src * inner..(src + 1) * inner]);
                        dst.push(gate[src]);
                    }
                }
                self.chunk_cache.insert(keys[c], share.clone());
                shares[c] = Some(share);
            }
            b0 += BATCH_SIZE;
        }

        for (c, share) in shares.into_iter().enumerate() {
            out[refs[c].0].append(&share.unwrap());
        }
        Ok(self.finished(out))
    }

    fn finished(&self, mut out: Vec<LineTensors>) -> Vec<LineTensors> {
        let reduce = |v: &[f32], frames: usize| -> Vec<f32> {
            if v.is_empty() || frames == 0 {
                return v.to_vec();
            }
            let stride = v.len() / frames;
            let classes = stride - 1;
            let mut act = vec![0.0f32; frames * classes];
            let mut gate = vec![0.0f32; frames];
            for t in 0..frames {
                act[t * classes..(t + 1) * classes]
                    .copy_from_slice(&v[t * stride..t * stride + classes]);
                gate[t] = v[t * stride + classes];
            }
            reduce_gated_softmax(&act, &gate, frames, classes)
        };
        for l in &mut out {
            if self.config.symbol_box_index <= 0 {
                l.left.clear();
                l.right.clear();
                l.top.clear();
                l.height.clear();
            }
            if self.config.script_index <= 0 {
                l.script.clear();
            }
            if self.config.content_type_index <= 0 {
                l.content.clear();
            }
            if self.config.direction_index <= 0 {
                l.direction.clear();
            }
            l.script = reduce(&l.script, l.frames);
            l.content = reduce(&l.content, l.frames);
            l.direction = reduce(&l.direction, l.frames);
        }
        out
    }
}

// MARK: - Decoding

struct DecodedLabel {
    id: i32,
    frame: usize,
    prob: f32,
}

fn greedy_decode(l: &LineTensors, r: &ScriptRecognizer) -> Vec<DecodedLabel> {
    let blank = r.num_labels();
    let mut out: Vec<DecodedLabel> = Vec::new();
    let mut prev = blank;
    for t in 0..l.frames {
        let e = t * 10;
        let mut best = 0usize;
        for i in 1..5 {
            if l.logits[e + 2 * i + 1] > l.logits[e + 2 * best + 1] {
                best = i;
            }
        }
        let mx = l.logits[e + 2 * best + 1];
        let mut sum = 0.0f32;
        for i in 0..5 {
            sum += (l.logits[e + 2 * i + 1] - mx).exp();
        }
        let prob = 1.0 / sum;
        let mut id = l.logits[e + 2 * best].round_ties_even() as i32;
        if r.label(id).is_none() {
            id = blank;
        }
        if id != blank {
            if id != prev {
                out.push(DecodedLabel { id, frame: t, prob });
            } else if let Some(last) = out.last_mut() {
                last.prob = prob;
            }
        }
        prev = id;
    }
    out
}

fn beam_decode(l: &LineTensors, dec: &CtcBeamDecoder) -> Vec<DecodedLabel> {
    const K: usize = 5;
    let total = l.frames * K;
    let mut ids = vec![0.0f32; total];
    let mut values = vec![0.0f32; total];
    for i in 0..total {
        ids[i] = l.logits[2 * i];
        values[i] = l.logits[2 * i + 1];
    }
    let mut labels = Vec::new();
    for item in dec.decode(l.frames, K, &ids, &values) {
        let row = &values[item.frame * K..(item.frame + 1) * K];
        let rid = &ids[item.frame * K..(item.frame + 1) * K];
        let mut v = row.to_vec();
        v.sort_by(|a, b| b.total_cmp(a));
        let mut j = 0usize;
        while j < K && (rid[j].round_ties_even() as i32) != item.label {
            j += 1;
        }
        if j == K {
            j = 0;
        }
        let logit = row[j];
        let shifted: Vec<f32> = v.iter().map(|&x| x - logit).collect();
        let conf = 1.0 / eigen_sum_exp(&shifted);
        labels.push(DecodedLabel {
            id: item.label,
            frame: item.frame,
            prob: conf,
        });
    }
    labels
}

fn argmax(v: &[f32], n: usize) -> usize {
    let mut best = 0usize;
    for i in 1..n.max(1) {
        if v[i] > v[best] {
            best = i;
        }
    }
    best
}

fn rotate_clockwise(b: &RotatedBox, quadrants: i32) -> RotatedBox {
    let q = quadrants & 3;
    if q == 0 {
        return b.clone();
    }
    let x = b.left as f32;
    let y = b.top as f32;
    let w = b.width as f32;
    let h = b.height as f32;
    let (s, c) = sin_cos_f32(b.angle * 0.0174532924);
    let (nx, ny) = if q == 1 {
        (x + w * c, y + w * s)
    } else if q == 2 {
        ((x + w * c) - h * s, h * c + (y + w * s))
    } else {
        (x - h * s, y + h * c)
    };
    let mut a = b.angle + (90 * q) as f32;
    while a <= -180.0 {
        a += 360.0;
    }
    while a > 180.0 {
        a -= 360.0;
    }
    let mut out = RotatedBox {
        left: round_half_away(nx),
        top: round_half_away(ny),
        width: if (q & 1) != 0 { b.height } else { b.width },
        height: if (q & 1) != 0 { b.width } else { b.height },
        angle: a,
        curve: None,
    };
    if let Some(mut curve) = b.curve.clone() {
        for pt in &mut curve.points {
            pt.0 = (pt.0 as f32) as f64;
            pt.1 = (pt.1 as f32) as f64;
        }
        curve.thickness = (curve.thickness as f32) as f64;
        if curve.points.len() >= 2 {
            let mut ttb = curve.top_to_bottom.unwrap_or(false);
            for _ in 0..q {
                if !ttb {
                    curve.points.reverse();
                }
                ttb = !ttb;
            }
            curve.top_to_bottom = Some(ttb);
        }
        out.curve = Some(curve);
    }
    out
}

fn orientation_from_angle(a: f32) -> i32 {
    if (-45.0..45.0).contains(&a) {
        return 0;
    }
    if (45.0..135.0).contains(&a) {
        return 1;
    }
    if (-135.0..135.0).contains(&a) {
        return 3;
    }
    2
}

#[derive(Clone, Default)]
struct LineDecode {
    symbols: Vec<RecSymbol>,
    text: String,
    confidence: f32,
}

#[inline(always)]
fn llround_f32(v: f32) -> i32 {
    v.round() as i32
}

#[inline(always)]
fn llround_f64(v: f64) -> i32 {
    v.round() as i32
}

fn frame_scale(line_width: f32, scaled_width: usize, frames: usize) -> f64 {
    if scaled_width > 0 {
        (FRAME_WIDTH as f64) * (line_width as f64) / (scaled_width as f64)
    } else if frames > 0 {
        (line_width as f64) / (frames as f64)
    } else {
        0.0
    }
}

fn frame_span(frame: usize, frames: usize, line_width: f64, scale: f64, reversed: bool) -> (f64, f64) {
    if !reversed {
        let left = frame as f64 * scale;
        let center = (frame as f64 + 0.5) * scale;
        (left.clamp(0.0, line_width), center.clamp(0.0, line_width))
    } else {
        let orig = frames.saturating_sub(1 + frame);
        let left = (line_width - (orig as f64 + 1.0) * scale).clamp(0.0, line_width);
        let center = (line_width - (orig as f64 + 0.5) * scale).clamp(0.0, line_width);
        (left, center)
    }
}

fn decode_line(
    l: &LineTensors,
    r: &ScriptRecognizer,
    line: &GrayImage,
    scaled_width: usize,
    reversed: bool,
) -> LineDecode {
    let mut d = LineDecode::default();
    let mut ll = l.clone();
    if reversed {
        for t in 0..l.frames {
            let s = (l.frames - 1 - t) * 10;
            ll.logits[t * 10..t * 10 + 10].copy_from_slice(&l.logits[s..s + 10]);
        }
    }
    let labels = match r.decoder {
        Some(ref dec) => beam_decode(&ll, dec),
        None => greedy_decode(&ll, r),
    };
    let w = line.width as f32;
    let h = line.height as f32;
    let scale = frame_scale(w, scaled_width, l.frames);
    let (left, right, top, height) = if reversed && !l.left.is_empty() {
        let n = l.frames;
        let mut l2 = vec![0.0f32; n];
        let mut r2 = vec![0.0f32; n];
        let mut t2 = vec![0.0f32; n];
        let mut h2 = vec![0.0f32; n];
        for t in 0..n {
            let s = n - 1 - t;
            l2[t] = l.right[s];
            r2[t] = l.left[s];
            h2[t] = l.height[s];
            t2[t] = (1.0 - l.top[s]) - l.height[s];
        }
        (l2, r2, t2, h2)
    } else {
        (
            l.left.clone(),
            l.right.clone(),
            l.top.clone(),
            l.height.clone(),
        )
    };
    let have = !left.is_empty() && !right.is_empty() && !top.is_empty() && !height.is_empty();
    let mut ns_top = 0i32;
    let mut ns_h = h as i32;
    for lb in &labels {
        let Some(s) = r.label(lb.id) else {
            continue;
        };
        if s == " " {
            continue;
        }
        if have {
            ns_top = llround_f32(top[lb.frame] * h).clamp(0, (h - 1.0) as i32);
            ns_h = llround_f32(h * height[lb.frame]).max(1);
            ns_h = ns_h.min((h - ns_top as f32) as i32);
        }
        break;
    }
    let mut sum = 0.0f64;
    for lb in labels {
        let text = r.label(lb.id).unwrap_or("").to_owned();
        let mut sym = RecSymbol {
            text,
            confidence: lb.prob,
            box_: RotatedBox::default(),
            mirrored: false,
        };
        let f = lb.frame;
        let (frame_left, frame_center) = frame_span(f, l.frames, w as f64, scale, reversed);
        if !have || sym.text == " " {
            sym.box_.left = llround_f64(frame_left).clamp(0, (w - 1.0) as i32);
            sym.box_.width = llround_f64(scale).max(1);
            sym.box_.width = sym.box_.width.min((w - sym.box_.left as f32) as i32);
            if !have {
                sym.box_.top = 0;
                sym.box_.height = h as i32;
            } else {
                sym.box_.top = ns_top;
                sym.box_.height = ns_h;
            }
        } else {
            let center = frame_center as f32;
            let lo = left[f] * h;
            sym.box_.left = llround_f32(center - lo).clamp(0, (w - 1.0) as i32);
            sym.box_.width = llround_f32(lo + h * right[f]).max(1);
            sym.box_.width = sym.box_.width.min((w - sym.box_.left as f32) as i32);
            sym.box_.top = llround_f32(h * top[f]).clamp(0, (h - 1.0) as i32);
            sym.box_.height = llround_f32(h * height[f]).max(1);
            sym.box_.height = sym.box_.height.min((h - sym.box_.top as f32) as i32);
        }
        d.text.push_str(&sym.text);
        sum += sym.confidence as f64;
        d.symbols.push(sym);
    }
    d.confidence = if d.symbols.is_empty() {
        0.0
    } else {
        (sum / d.symbols.len() as f64) as f32
    };
    d
}

// MARK: - Pyramid crops

fn unscale_truncated(v: i32, s: f32) -> i32 {
    let r = 1.0 / s;
    let x = (v as f32 * s).floor() as i32;
    for d in [0, 1, -1, 2, -2, 3, -3] {
        if (r * (x + d) as f32) as i32 == v {
            return x + d;
        }
    }
    x
}

fn unscale_double(v: f64, s: f32) -> f64 {
    let r = (1.0 / s) as f64;
    let mut c = v / r;
    for _ in 0..4 {
        if c * r == v {
            break;
        }
        c = if c * r < v { c.next_up() } else { c.next_down() };
    }
    c
}

fn pyramid_crop_box(page: &RotatedBox, s: f32) -> RotatedBox {
    let mut b = page.clone();
    b.left = unscale_truncated(page.left, s);
    b.top = unscale_truncated(page.top, s);
    b.width = unscale_truncated(page.left + page.width, s) - b.left;
    b.height = unscale_truncated(page.top + page.height, s) - b.top;
    if let Some(ref mut curve) = b.curve {
        curve.thickness = unscale_double(curve.thickness, s);
        for pt in &mut curve.points {
            pt.0 = unscale_double(pt.0, s);
            pt.1 = unscale_double(pt.1, s);
        }
    }
    b
}

fn scale_line_boxes(f: f32, symbols: &mut [RecSymbol], words: &mut [RecWord]) {
    let scale_box = |b: &mut RotatedBox| {
        let l = (b.left as f32 * f).floor() as i32;
        let t = (b.top as f32 * f).floor() as i32;
        b.width = ((b.width + b.left) as f32 * f).ceil() as i32 - l;
        b.height = ((b.height + b.top) as f32 * f).ceil() as i32 - t;
        b.left = l;
        b.top = t;
    };
    let scale_pt = |(x, y): (i32, i32)| ((x as f32 * f) as i32, (y as f32 * f) as i32);
    for s in symbols.iter_mut() {
        scale_box(&mut s.box_);
    }
    for w in words.iter_mut() {
        if let Some(ref mut bb) = w.brk.as_mut().and_then(|b| b.box_.as_mut()) {
            scale_box(bb);
        }
        if let Some(ref mut c) = w.colors {
            c.foreground_samples = c.foreground_samples.iter().copied().map(scale_pt).collect();
            c.background_samples = c.background_samples.iter().copied().map(scale_pt).collect();
        }
    }
}

// MARK: - Multi-pass LineRecognizer

#[derive(Clone)]
struct LineState {
    decode: LineDecode,
    words: Vec<RecWord>,
    key: String,
    base_image: GrayImage,
    box_scale: f32,
    flipped: bool,
}

impl Default for LineState {
    fn default() -> Self {
        Self {
            decode: LineDecode::default(),
            words: Vec::new(),
            key: String::new(),
            base_image: GrayImage::default(),
            box_scale: 1.0,
            flipped: false,
        }
    }
}

pub struct LineRecognizer {
    config_files: HashMap<String, String>,
    default_key: String,
    maximum_iterations: i32,
    langid: LanguageIdentifier,
    recognizers: HashMap<String, ScriptRecognizer>,
    quantization: HashMap<String, HashMap<String, OutputQuantization>>,
}

impl LineRecognizer {
    pub fn new(resources: &Resources) -> Result<Self> {
        let bytes = resources
            .read(MULTI_PASS_CONFIG)
            .context("Missing the recognizer config")?;
        let mut cfg: &[u8] = &[];
        let mut any = ProtoReader::new(&bytes);
        while any.next() {
            if any.field == 2 {
                cfg = any.bytes;
            }
        }
        let mut config_files = HashMap::new();
        let mut default_key = String::new();
        let mut maximum_iterations = 0i32;
        let mut m = ProtoReader::new(cfg);
        while m.next() {
            if m.field == 1 {
                let mut key = String::new();
                let mut file = String::new();
                let mut e = ProtoReader::new(m.bytes);
                while e.next() {
                    if e.field == 1 {
                        key = e.string();
                    }
                    if e.field == 2 {
                        let mut v = ProtoReader::new(e.bytes);
                        while v.next() {
                            if v.field == 2 {
                                file = v.string();
                            }
                        }
                    }
                }
                config_files.insert(key, file);
            } else if m.field == 2 {
                let mut s = ProtoReader::new(m.bytes);
                while s.next() {
                    if s.field == 3 {
                        default_key = s.string();
                    }
                }
            } else if m.field == 5 {
                maximum_iterations = m.int();
            }
        }
        ensure!(
            config_files.contains_key(&default_key),
            "Unexpected recognizer config"
        );
        let q_bytes = resources
            .read("recognizers.json")
            .context("Missing recognizers.json")?;
        let quantization: HashMap<String, HashMap<String, OutputQuantization>> =
            serde_json::from_slice(&q_bytes).context("Invalid recognizers.json")?;
        let langid = LanguageIdentifier::new(resources)?;
        let mut this = Self {
            config_files,
            default_key: default_key.clone(),
            maximum_iterations,
            langid,
            recognizers: HashMap::new(),
            quantization,
        };
        this.ensure_recognizer(resources, &default_key)?;
        Ok(this)
    }

    fn ensure_recognizer(&mut self, resources: &Resources, key: &str) -> Result<()> {
        if self.recognizers.contains_key(key) {
            return Ok(());
        }
        let file = self
            .config_files
            .get(key)
            .with_context(|| format!("No recognizer {key}"))?
            .clone();
        let r = ScriptRecognizer::new(resources, &file, &self.quantization)?;
        self.recognizers.insert(key.to_owned(), r);
        Ok(())
    }

    fn select_key(&self, e: &Entity) -> Option<String> {
        if let Some(ref id) = e.recognizer_script_id
            && !id.is_empty()
            && e.content_type == Some(101)
            && self.config_files.contains_key(id)
        {
            return Some(id.clone());
        }
        const HANDWRIT: &str = "-t-i0-handwrit";
        for tag in &e.languages {
            let mut lang = tag.as_str();
            let mut handwritten = e.content_type == Some(1);
            if let Some(idx) = lang.rfind(HANDWRIT) {
                if idx + HANDWRIT.len() != lang.len() {
                    return None;
                }
                lang = &lang[..idx];
                handwritten = true;
            }
            let mut suffixes = vec![""];
            if handwritten {
                suffixes.push(HANDWRIT);
            }
            if e.writing_direction == Some(2) {
                suffixes.push(":vert");
                if handwritten {
                    suffixes.push("-t-i0-handwrit:vert");
                }
            }
            suffixes.reverse();
            let language = lang
                .split(['-', '_'])
                .next()
                .unwrap_or("")
                .to_ascii_lowercase();
            let script = most_likely_script(lang);
            for s in suffixes {
                let k1 = format!("{lang}{s}");
                if self.config_files.contains_key(&k1) {
                    return Some(k1);
                }
                if language != "und" && language != "mul" {
                    let k2 = format!("{language}{s}");
                    if self.config_files.contains_key(&k2) {
                        return Some(k2);
                    }
                }
                let k3 = format!("{script}{s}");
                if self.config_files.contains_key(&k3) {
                    return Some(k3);
                }
                if script == "Hans" || script == "Hant" {
                    let k4 = format!("Hani{s}");
                    if self.config_files.contains_key(&k4) {
                        return Some(k4);
                    }
                }
            }
        }
        Some(self.default_key.clone())
    }

    #[allow(clippy::too_many_arguments)]
    fn run_pass(
        &mut self,
        resources: &Resources,
        gray: &GrayImage,
        pyramid: &[PyramidLevel],
        layout: &mut PageLayout,
        line_idx: &[usize],
        state: &mut [LineState],
        key: &str,
        which: &[usize],
        colors: bool,
    ) -> Result<()> {
        self.ensure_recognizer(resources, key)?;
        let r = &self.recognizers[key];
        let cfg = &r.config;

        let mut images = Vec::with_capacity(which.len());
        let mut scaled = Vec::with_capacity(which.len());
        for &w in which {
            let e = &layout.entities[line_idx[w]];
            if state[w].key.is_empty()
                && let Some(ref box_) = e.box_
            {
                let dis = e
                    .detection
                    .as_ref()
                    .map(|d| d.detection_image_scale)
                    .unwrap_or(1000);
                let mut level: Option<&PyramidLevel> = None;
                if dis > 0 && dis < 1000 {
                    for l in pyramid {
                        if l.image.is_some() && (l.scale * 1000.0) as i32 == dis {
                            level = Some(l);
                        }
                    }
                }
                if let Some(level) = level
                    && let Some(ref image) = level.image
                {
                    let mut b = box_.clone();
                    if let Some(ref mut bcurve) = b.curve
                        && let Some(ref dc) = e
                            .detection
                            .as_ref()
                            .and_then(|d| d.detection_box.curve.as_ref())
                    {
                        bcurve.points = dc.points.clone();
                        bcurve.thickness = dc.thickness;
                    }
                    let crop = pyramid_crop_box(&b, level.scale);
                    state[w].base_image = match crop.curve {
                        Some(ref cv) => curved_line_image(image, cv, false),
                        None => line_image(image, &crop),
                    };
                    state[w].box_scale = 1000.0 / dis as f32;
                } else {
                    state[w].base_image = line_image(gray, box_);
                }
            }
            let img = if state[w].flipped {
                rotate180(&state[w].base_image)
            } else {
                state[w].base_image.clone()
            };
            let sc = if img.width > 0 {
                scale_to_height(&img)
            } else {
                GrayImage::default()
            };
            images.push(img);
            scaled.push(sc);
        }

        let tensors = r.run(&scaled)?;
        for (k, &w) in which.iter().enumerate() {
            let ei = line_idx[w];
            let l = &tensors[k];
            state[w].key = key.to_owned();
            if l.frames == 0 {
                continue;
            }
            let mut reversed = false;
            if !l.direction.is_empty() {
                let d = argmax(&l.direction, 4) as i32;
                let cur_box = layout.entities[ei].box_.clone().unwrap();
                let rotated = rotate_clockwise(&cur_box, d);
                if d == 1 || d == 2 {
                    layout.entities[ei].box_ = Some(rotate_clockwise(&cur_box, 2));
                    state[w].flipped = !state[w].flipped;
                    reversed = true;
                }
                let ent = &mut layout.entities[ei];
                ent.orientation = Some(orientation_from_angle(rotated.angle));
                ent.writing_direction = Some(if (d & !2) == 1 { 2 } else { 0 });
                ent.textline_order = Some(if (d & !2) == 1 { 1 } else { 2 });
                ent.predicted_direction = Some(d);
                ent.direction_confidence = Some(l.direction[d as usize]);
                if let Some(ref mut det) = ent.detection {
                    det.garbage_prob = Some(l.direction[4]);
                }
            }
            let mut decode = decode_line(l, r, &images[k], scaled[k].width, reversed);
            if key == "Jpan" {
                join_ellipsis_dots(&mut decode.symbols, images[k].height as i32);
            }
            let before = decode.symbols.len();
            join_symbols_logical(&mut decode.symbols);
            if decode.symbols.len() != before {
                let sum: f64 = decode.symbols.iter().map(|s| s.confidence as f64).sum();
                decode.confidence = if decode.symbols.is_empty() {
                    0.0
                } else {
                    (sum / decode.symbols.len() as f64) as f32
                };
            }
            let sym_texts: Vec<String> = decode.symbols.iter().map(|s| s.text.clone()).collect();
            let (text, offsets) = symbols_visual_to_logical(&sym_texts, cfg.base_dir_rtl);
            decode.text = text;
            if !offsets.contains(&-1) {
                let mut perm: Vec<usize> = (0..offsets.len()).collect();
                stable_sort(&mut perm, |&a, &b| offsets[a] < offsets[b]);
                decode.symbols = perm.into_iter().map(|i| decode.symbols[i].clone()).collect();
            }
            let rtl = cfg.base_dir_rtl && has_any_rtl(&decode.text);
            let e = &mut layout.entities[ei];
            if rtl {
                e.writing_direction = Some(1);
            }
            if !l.content.is_empty() || e.content_type.is_none() {
                e.content_type = Some(0);
            }
            if !l.content.is_empty() {
                let c = argmax(&l.content, l.content.len());
                e.content_type = Some(
                    if c < cfg.content_type_names.len()
                        && cfg.content_type_names[c] == "HANDWRITTEN_TEXT"
                    {
                        1
                    } else {
                        0
                    },
                );
                e.type_confidence = Some(l.content[c]);
            }
            let mut predicted_script = None;
            let language = if !l.script.is_empty() {
                let s = argmax(&l.script, l.script.len());
                let name = cfg.script_names.get(s).cloned().unwrap_or_default();
                let lang = if cfg.supported_scripts.iter().any(|x| x == &name) {
                    self.langid.identify(&decode.text)
                } else {
                    name.clone()
                };
                predicted_script = Some(name);
                lang
            } else {
                self.langid.identify(&decode.text)
            };
            e.confidence = Some(decode.confidence);
            e.languages = vec![language.clone()];
            e.recognizer_script_id = Some(if cfg.script_id.is_empty() {
                key.to_owned()
            } else {
                cfg.script_id.clone()
            });
            let mut a = AksaraResult::default();
            if !decode.symbols.is_empty() {
                a.text = Some(decode.text.clone());
                a.confidence = Some(decode.confidence);
            }
            a.language = Some(language);
            a.predicted_script = predicted_script;
            if cfg.base_dir_rtl {
                a.right_to_left = Some(rtl);
            }
            e.aksara = Some(a);
            let vertical = e.writing_direction == Some(2);

            let mut words = build_words(&decode.symbols, &decode.text);
            if !rtl {
                recompute_space_word_break_boxes(&decode.symbols, vertical, &mut words);
                if colors {
                    estimate_word_colors(&images[k], &decode.symbols, &mut words);
                }
            }
            if state[w].box_scale != 1.0 {
                scale_line_boxes(state[w].box_scale, &mut decode.symbols, &mut words);
            }
            state[w].decode = decode;
            state[w].words = words;
        }
        Ok(())
    }

    pub fn recognize(
        &mut self,
        resources: &Resources,
        gray: &GrayImage,
        mut layout: PageLayout,
        pyramid: &[PyramidLevel],
        keys: Option<&HashSet<String>>,
        colors: bool,
    ) -> Result<PageLayout> {
        let res = self.recognize_inner(resources, gray, &mut layout, pyramid, keys, colors);
        for rec in self.recognizers.values() {
            rec.end_reading();
        }
        res
    }

    fn recognize_inner(
        &mut self,
        resources: &Resources,
        gray: &GrayImage,
        layout: &mut PageLayout,
        pyramid: &[PyramidLevel],
        keys: Option<&HashSet<String>>,
        colors: bool,
    ) -> Result<PageLayout> {
        let line_idx: Vec<usize> = layout
            .entities
            .iter()
            .enumerate()
            .filter_map(|(i, e)| (e.entity_type == EntityType::Line).then_some(i))
            .collect();
        let mut state = vec![LineState::default(); line_idx.len()];

        let mut order: Vec<usize> = (0..line_idx.len()).collect();
        let ent_len = layout.entities.len() as i32;
        let parent_rank = |k: usize| -> i32 {
            let p = layout.entities[line_idx[k]].parent;
            if p >= 0 && p < ent_len {
                p
            } else {
                line_idx[k] as i32
            }
        };
        stable_sort(&mut order, |&a, &b| parent_rank(a) < parent_rank(b));

        let default_key = self.default_key.clone();
        self.run_pass(
            resources,
            gray,
            pyramid,
            layout,
            &line_idx,
            &mut state,
            &default_key,
            &order,
            colors,
        )?;

        if self.maximum_iterations > 1 {
            let mut second: HashMap<String, Vec<usize>> = HashMap::new();
            let mut kept = Vec::new();
            let mut selected = Vec::with_capacity(order.len());
            for &i in &order {
                let k = self
                    .select_key(&layout.entities[line_idx[i]])
                    .ok_or_else(|| anyhow!("Can't select a recognizer"))?;
                selected.push(k);
            }
            let restrict = keys
                .map(|ks| selected.iter().any(|s| ks.contains(s)))
                .unwrap_or(false);
            for (&i, key) in order.iter().zip(selected.into_iter()) {
                let allowed = !restrict || keys.is_some_and(|ks| ks.contains(&key));
                if key != state[i].key && allowed {
                    second.entry(key).or_default().push(i);
                } else {
                    kept.push(i);
                }
            }
            order = kept;
            let mut sec_keys: Vec<String> = second.keys().cloned().collect();
            sec_keys.sort_by(|a, b| a.as_bytes().cmp(b.as_bytes()));
            for key in sec_keys {
                let which = &second[&key];
                self.run_pass(
                    resources,
                    gray,
                    pyramid,
                    layout,
                    &line_idx,
                    &mut state,
                    &key,
                    which,
                    colors,
                )?;
                order.extend_from_slice(which);
            }
        }

        let mut out = PageLayout {
            width: layout.width,
            height: layout.height,
            entities: Vec::new(),
        };
        let mut remap = vec![-1i32; layout.entities.len()];
        for (i, e) in layout.entities.iter().enumerate() {
            if e.entity_type != EntityType::Line {
                remap[i] = out.entities.len() as i32;
                out.entities.push(e.clone());
            }
        }
        let mut next = out.entities.len() as i32;
        for &k in &order {
            remap[line_idx[k]] = next;
            next += 1;
            for w in &state[k].words {
                next += 1 + w.symbols.len() as i32;
            }
        }
        for e in &mut out.entities {
            if e.parent >= 0 {
                e.parent = remap[e.parent as usize];
            }
        }
        for &k in &order {
            let mut line = layout.entities[line_idx[k]].clone();
            if line.parent >= 0 {
                line.parent = remap[line.parent as usize];
            }
            let line_id = out.entities.len() as i32;
            let vertical = line.writing_direction == Some(2);
            let upright = |b: &RotatedBox| -> RotatedBox {
                if vertical {
                    rotate_clockwise(b, 3)
                } else {
                    b.clone()
                }
            };
            let mut lb = line.box_.clone().unwrap_or_default();
            if vertical && state[k].key != self.default_key {
                lb = rotate_clockwise(&rotate_clockwise(&lb, 3), 1);
            }
            let mapper = lb.curve.as_ref().map(CurveMapper::new);
            let page = |rel: &RotatedBox| -> RotatedBox {
                match mapper {
                    Some(ref m) => curve_to_page(m, rel),
                    None => to_page(&lb, rel),
                }
            };
            if let Some(ref b) = line.box_ {
                line.box_ = Some(upright(b));
            }
            let line_content_type = line.content_type;
            let line_orientation = line.orientation;
            let line_writing_direction = line.writing_direction;
            let line_textline_order = line.textline_order;
            let line_languages = line.languages.clone();
            out.entities.push(line);

            let st = &state[k];
            for w in &st.words {
                let child_boxes: Vec<RotatedBox> = w
                    .symbols
                    .iter()
                    .map(|&si| page(&st.decode.symbols[si].box_))
                    .collect();
                let mut we = Entity {
                    entity_type: EntityType::Word,
                    parent: line_id,
                    content_type: line_content_type,
                    orientation: line_orientation,
                    writing_direction: if w.writing_direction.is_some() && !vertical {
                        w.writing_direction
                    } else {
                        line_writing_direction
                    },
                    textline_order: line_textline_order,
                    confidence: Some(w.confidence),
                    languages: line_languages.clone(),
                    text: Some(w.text.clone()),
                    box_: Some(upright(&containing_box_with_average_angle(&child_boxes))),
                    ..Default::default()
                };
                if let Some(ref brk) = w.brk {
                    we.word_break = Some(WordBreak {
                        kind: brk.kind,
                        box_: brk.box_.as_ref().map(|bb| upright(&page(bb))),
                    });
                }
                if let Some(mut c) = w.colors.clone() {
                    let pt = |(px, py): (i32, i32)| {
                        let q = page(&RotatedBox {
                            left: px,
                            top: py,
                            width: 1,
                            height: 1,
                            angle: 0.0,
                            curve: None,
                        });
                        (q.left, q.top)
                    };
                    c.foreground_samples = c.foreground_samples.into_iter().map(pt).collect();
                    c.background_samples = c.background_samples.into_iter().map(pt).collect();
                    we.colors = Some(c);
                }
                let word_id = out.entities.len() as i32;
                out.entities.push(we);
                for (j, &si) in w.symbols.iter().enumerate() {
                    let s = &st.decode.symbols[si];
                    let se = Entity {
                        entity_type: EntityType::Symbol,
                        parent: word_id,
                        content_type: line_content_type,
                        confidence: Some(s.confidence),
                        text: Some(s.text.clone()),
                        writing_direction: if s.mirrored { Some(1) } else { None },
                        box_: Some(upright(&child_boxes[j])),
                        ..Default::default()
                    };
                    out.entities.push(se);
                }
            }
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_scale_uses_unpadded_scaled_width_and_mirrors_reversed_frames() {
        // Scaled width 965 pads to 242 frames (968 scaled px); true stride is 4 * 1116 / 965.
        let scale = frame_scale(1116.0, 965, 242);
        let expected_scale = 4.0 * 1116.0 / 965.0;
        assert!((scale - expected_scale).abs() < 1e-9);

        let (_, c_end) = frame_span(240, 242, 1116.0, scale, false);
        assert!((c_end - 240.5 * expected_scale).abs() < 1e-9);

        // Reversed frame 1 corresponds to original frame 240, mirrored across [0, 1116].
        let (_, c_rev) = frame_span(1, 242, 1116.0, scale, true);
        assert!((c_rev - (1116.0 - c_end)).abs() < 1e-9);

        // Exact multiple of FRAME_WIDTH matches both ways.
        let exact = frame_scale(960.0, 960, 240);
        let (_, fwd) = frame_span(10, 240, 960.0, exact, false);
        let (_, rev) = frame_span(229, 240, 960.0, exact, true);
        assert!((fwd - (960.0 - rev)).abs() < 1e-9);
    }
}
