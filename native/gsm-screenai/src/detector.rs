use crate::image::GrayImage;
use crate::libyuv_scale::FilterMode;
use crate::lite::Interpreter;
use crate::math::{
    DEG_TO_RAD, IndexPair, RBox, aligned_box, box_overlap_area, compute_overlaps, libcxx_sort,
    normalize_angle, sin_cos_f32, sin_cos_f64,
};
use crate::page_layout::{Curve, DetectionInfo, Entity, EntityType, PageLayout, RotatedBox};
use crate::proto::{ProtoReader, WireType};
use crate::resources::Resources;
use anyhow::{Context, Result, bail, ensure};
use std::collections::{HashMap, HashSet};

const CONFIG_PATH: &str =
    "gocr/gocr_models/detection/gocr_group_rpn_text_detection_config_2024_q4_chrome.binarypb";
const MODEL_PATH: &str =
    "gocr/gocr_models/detection/gocr_group_rpn_text_detection_model_2024_q4.tflite";
const RAD_TO_DEG: f32 = 57.2957763671875; // 0x42652EE0
const CROP_LINE_HEIGHT: i32 = 64;

#[derive(Default, Clone)]
pub struct Level1Config {
    pub max_height_ratio: f32,
    pub search_radius_factor: f32,
    pub maximum_angle_difference: f32,
    pub max_centers_relative_distance: f32,
    pub optimal_centers_relative_distance: f32,
    pub min_overlap: f32,
    pub min_overlap_with_optimal_centers_alignment: f32,
}

#[derive(Clone)]
pub struct DetectorConfig {
    pub input_names: Vec<String>,
    pub output_names: Vec<String>,
    pub confidence_threshold: f32,
    pub heatmap_width_scaling: Vec<f32>,
    pub heatmap_height_scaling: Vec<f32>,
    pub max_width: Vec<f32>,
    pub max_height: Vec<f32>,
    pub subsampling: Vec<i32>,
    pub heatmap_log_scaling: bool,
    pub apply_sigmoid: bool,
    pub project_cos_sin: bool,
    pub anchor_x_center: f32,
    pub anchor_y_center: f32,
    pub level1: Level1Config,
    /// GocrDetectorMergeLevel1Config fields 1..=18 (index = field - 1).
    pub merge: [f32; 19],
    /// input_image_config.predefined_shapes (width, height).
    pub predefined_shapes: Vec<(i32, i32)>,
    pub box_width_padding: f32,
    pub box_top_height_padding: f32,
    pub box_bottom_height_padding: f32,
    pub box_width_padding_left_portion: f32,
    pub packing_sequence: Vec<i32>,
    pub center_box_packing_sequence: Vec<i32>,
}

impl DetectorConfig {
    pub fn load(resources: &Resources) -> Result<Self> {
        let bytes = resources
            .read(CONFIG_PATH)
            .context("The detector config is missing")?;
        let mut any = ProtoReader::new(&bytes);
        let mut cfg: &[u8] = &[];
        while any.next() {
            if any.field == 2 {
                cfg = any.bytes;
            }
        }
        let mut out = Self {
            input_names: Vec::new(),
            output_names: Vec::new(),
            confidence_threshold: 0.5,
            heatmap_width_scaling: Vec::new(),
            heatmap_height_scaling: Vec::new(),
            max_width: Vec::new(),
            max_height: Vec::new(),
            subsampling: Vec::new(),
            heatmap_log_scaling: false,
            apply_sigmoid: false,
            project_cos_sin: false,
            anchor_x_center: 0.0,
            anchor_y_center: 0.0,
            level1: Level1Config::default(),
            merge: [0.0; 19],
            predefined_shapes: Vec::new(),
            box_width_padding: 0.0,
            box_top_height_padding: 0.0,
            box_bottom_height_padding: 0.0,
            box_width_padding_left_portion: 0.0,
            packing_sequence: Vec::new(),
            center_box_packing_sequence: Vec::new(),
        };
        let mut r = ProtoReader::new(cfg);
        while r.next() {
            match r.field {
                1 => {
                    let mut mr = ProtoReader::new(r.bytes);
                    while mr.next() {
                        if mr.field != 7 {
                            continue;
                        }
                        let mut t = ProtoReader::new(mr.bytes);
                        while t.next() {
                            if t.field == 8 {
                                out.output_names.push(t.string());
                            }
                            if t.field == 12 {
                                out.input_names.push(t.string());
                            }
                        }
                    }
                }
                2 => out.parse_model_settings(r.bytes),
                3 => out.parse_options(r.bytes),
                _ => {}
            }
        }
        ensure!(
            r.ok && !out.output_names.is_empty()
                && !out.packing_sequence.is_empty()
                && !out.predefined_shapes.is_empty()
                && out.center_box_packing_sequence.len() == out.packing_sequence.len(),
            "The detector config can't be read"
        );
        Ok(out)
    }

    fn read_floats(r: &ProtoReader<'_>) -> Vec<f32> {
        if r.wire_type != WireType::Len {
            return vec![r.float32()];
        }
        r.bytes
            .chunks_exact(4)
            .map(|c| f32::from_le_bytes(c.try_into().unwrap()))
            .collect()
    }

    fn read_ints(r: &ProtoReader<'_>) -> Vec<i32> {
        if r.wire_type != WireType::Len {
            return vec![r.int()];
        }
        let mut out = Vec::new();
        let mut v: u64 = 0;
        let mut shift: u32 = 0;
        for &c in r.bytes {
            v |= ((c & 0x7F) as u64) << shift;
            shift += 7;
            if (c & 0x80) == 0 {
                out.push(v as i32);
                v = 0;
                shift = 0;
            }
        }
        out
    }

    fn parse_model_settings(&mut self, b: &[u8]) {
        let mut r = ProtoReader::new(b);
        while r.next() {
            match r.field {
                1 => self.confidence_threshold = r.float32(),
                4 => self.heatmap_width_scaling.extend(Self::read_floats(&r)),
                5 => self.heatmap_height_scaling.extend(Self::read_floats(&r)),
                6 => self.heatmap_log_scaling = r.varint != 0,
                7 => self.apply_sigmoid = r.varint != 0,
                8 => self.anchor_x_center = r.float32(),
                9 => self.anchor_y_center = r.float32(),
                11 => self.project_cos_sin = r.varint != 0,
                12 => self.subsampling.extend(Self::read_ints(&r)),
                19 => self.max_width.extend(Self::read_floats(&r)),
                20 => self.max_height.extend(Self::read_floats(&r)),
                _ => {}
            }
        }
    }

    fn parse_options(&mut self, b: &[u8]) {
        let mut r = ProtoReader::new(b);
        while r.next() {
            match r.field {
                2 => {
                    let mut l = ProtoReader::new(r.bytes);
                    while l.next() {
                        match l.field {
                            1 => self.level1.max_height_ratio = l.float32(),
                            2 => self.level1.search_radius_factor = l.float32(),
                            3 => self.level1.maximum_angle_difference = l.float32(),
                            4 => self.level1.max_centers_relative_distance = l.float32(),
                            5 => self.level1.optimal_centers_relative_distance = l.float32(),
                            6 => self.level1.min_overlap = l.float32(),
                            7 => {
                                self.level1.min_overlap_with_optimal_centers_alignment =
                                    l.float32()
                            }
                            _ => {}
                        }
                    }
                }
                4 => {
                    let mut m = ProtoReader::new(r.bytes);
                    while m.next() {
                        if (1..=18).contains(&m.field) {
                            self.merge[(m.field - 1) as usize] = m.float32();
                        }
                    }
                }
                6 => {
                    let mut ic = ProtoReader::new(r.bytes);
                    while ic.next() {
                        if ic.field != 6 {
                            continue;
                        }
                        let mut s = (0i32, 0i32);
                        let mut sr = ProtoReader::new(ic.bytes);
                        while sr.next() {
                            if sr.field == 1 {
                                s.0 = sr.int();
                            } else {
                                s.1 = sr.int();
                            }
                        }
                        self.predefined_shapes.push(s);
                    }
                }
                7 => {
                    let mut p = ProtoReader::new(r.bytes);
                    while p.next() {
                        match p.field {
                            2 => self.box_width_padding = p.float32(),
                            3 => self.box_top_height_padding = p.float32(),
                            4 => self.box_bottom_height_padding = p.float32(),
                            5 => self.box_width_padding_left_portion = p.float32(),
                            _ => {}
                        }
                    }
                }
                13 => self.packing_sequence.extend(Self::read_ints(&r)),
                16 => self.center_box_packing_sequence.extend(Self::read_ints(&r)),
                _ => {}
            }
        }
    }
}

// MARK: - Image pyramid

pub struct PyramidLevel {
    pub scale: f32,
    pub image: Option<GrayImage>,
}

fn scale_image(src: &GrayImage, scale: f32, filter: FilterMode) -> GrayImage {
    let w = ((scale * src.width as f32).round_ties_even() as isize).max(1) as usize;
    let h = ((scale * src.height as f32).round_ties_even() as isize).max(1) as usize;
    src.scaled(w, h, filter)
}

pub fn build_pyramid(c: &DetectorConfig, src: &GrayImage) -> Vec<PyramidLevel> {
    let w = src.width as f32;
    let h = src.height as f32;
    let first = c.predefined_shapes[0];
    let last = *c.predefined_shapes.last().unwrap();
    let mut up = first.0 as f32 / w;
    if (first.1 as f32 / h) < up {
        up = first.1 as f32 / h;
    }
    if up <= 1.0 {
        up = 1.0;
    }
    let mut s0 = last.1 as f32 / h;
    if s0 >= last.0 as f32 / w {
        s0 = last.0 as f32 / w;
    }
    if s0 >= up {
        s0 = up;
    }
    let n = c.packing_sequence.len();
    let mut images: Vec<Option<GrayImage>> = (0..n).map(|_| None).collect();
    let mut scales = vec![0.0f32; n];
    images[0] = Some(scale_image(src, s0, FilterMode::Box));
    scales[0] = s0;
    for k in 1..n.max(1) {
        let prev = images[k - 1].as_ref().unwrap();
        let s = if k == 1 {
            let mut s = first.1 as f32 / prev.height as f32;
            if s >= first.0 as f32 / prev.width as f32 {
                s = first.0 as f32 / prev.width as f32;
            }
            s
        } else {
            0.5
        };
        if (s - 1.0).abs() < 0.001 {
            images[k] = images[k - 1].take();
        } else {
            let filter = if k == 1 {
                FilterMode::Box
            } else {
                FilterMode::Bilinear
            };
            images[k] = Some(scale_image(prev, s, filter));
        }
        scales[k] = s * scales[k - 1];
    }
    images[0] = None;
    scales
        .into_iter()
        .zip(images)
        .map(|(scale, image)| PyramidLevel { scale, image })
        .collect()
}

// MARK: - Raw boxes

#[derive(Clone, Default)]
struct RawBox {
    x: f32,
    y: f32,
    w: f32,
    h: f32,
    angle: f32,
    pts: [f32; 8],
    cx: f32,
    cy: f32,
    score: f32,
}

impl RawBox {
    #[inline]
    fn rbox(&self) -> RBox {
        RBox::new(self.x, self.y, self.w, self.h, self.angle)
    }
}

fn heatmap_to_raw_boxes(
    t: &[f32],
    h_dim: usize,
    w_dim: usize,
    head: usize,
    c: &DetectorConfig,
) -> Vec<RawBox> {
    let mut out = Vec::new();
    let min_logit = -((1.0f32 / c.confidence_threshold) - 1.0).ln();
    let sub = c.subsampling[head] as f32;
    let wscale = c.heatmap_width_scaling[head];
    let hscale = c.heatmap_height_scaling[head];
    let max_w = c.max_width[head];
    let max_h = c.max_height[head];
    for y in 0..h_dim {
        for x in 0..w_dim {
            let base = (y * w_dim + x) * 7;
            let mut score = t[base];
            if c.apply_sigmoid {
                if !(score > min_logit) {
                    continue;
                }
                score = 1.0 / ((-score).exp() + 1.0);
            } else if !(score > c.confidence_threshold) {
                continue;
            }
            let dx = t[base + 1];
            let dy = t[base + 2];
            let lw = t[base + 3];
            let lh = t[base + 4];
            let cs = t[base + 5];
            let sn = t[base + 6];
            let angle = if c.project_cos_sin {
                let n = (cs * cs + sn * sn).sqrt() + 0.00001;
                (((sn / n).atan2(cs / n) * 180.0) as f64 / 3.141592653589793) as f32
            } else {
                let mut v = if sn <= 1.0 { sn } else { 1.0 };
                if v < -1.0 {
                    v = -1.0;
                }
                let mut a = (v.asin() * 180.0) as f64 / 3.141592653589793;
                if cs <= 0.0 {
                    a += 180.0;
                }
                a as f32
            };
            let rad = (angle as f64) * 3.141592653589793 / 180.0;
            let (sd, cd) = sin_cos_f64(rad);
            let (bw, bh) = if c.heatmap_log_scaling {
                (lw.exp() * wscale, lh.exp() * hscale)
            } else {
                (lw * wscale, lh * hscale)
            };
            if !(bw >= 1.0) || !(bh >= 1.0) {
                continue;
            }
            let bcx = (c.anchor_x_center + (dx + x as f32)) * sub;
            let bcy = (c.anchor_y_center + (dy + y as f32)) * sub;
            let c64 = (cd as f32) as f64;
            let s64 = (sd as f32) as f64;
            let hw = (bw as f64) * 0.5;
            let hh = (bh as f64) * 0.5;
            let bx = (((bcx as f64) - c64 * hw) + s64 * hh) as f32;
            let by = (((bcy as f64) - s64 * hw) - c64 * hh) as f32;
            if (bw > max_w && max_w > 0.0) || (bh > max_h && max_h > 0.0) {
                continue;
            }
            let (p1x, p1y, p2x, p2y, p3x, p3y) = if angle == 0.0 {
                (bx + bw, by, bx + bw, by + bh, bx, by + bh)
            } else {
                let (sa, ca) = sin_cos_f32(angle * DEG_TO_RAD);
                let p1x = bx + bw * ca;
                let p1y = by + bw * sa;
                let t2 = -sa * bh;
                (p1x, p1y, t2 + p1x, ca * bh + p1y, bx + t2, by + ca * bh)
            };
            let pts = [bx, by, p1x, p1y, p2x, p2y, p3x, p3y];
            let cx = (((bx + 0.0) + p1x) + p2x + p3x) * 0.25;
            let cy = (((by + 0.0) + p1y) + p2y + p3y) * 0.25;
            out.push(RawBox {
                x: bx,
                y: by,
                w: bw,
                h: bh,
                angle,
                pts,
                cx,
                cy,
                score,
            });
        }
    }
    out
}

// MARK: - Geometry

fn robust_angle_estimation(angles: &[f32]) -> f32 {
    if angles.is_empty() {
        return 0.0;
    }
    let dirs = [(1.0f32, 0.0f32), (0.0, 1.0), (-1.0, 0.0), (0.0, -1.0)];
    let mut hist = [0usize; 4];
    let mut cs = Vec::with_capacity(angles.len());
    for &a in angles {
        let (s, c) = sin_cos_f32(a * DEG_TO_RAD);
        let mut best = 0;
        for k in 1..4 {
            let db = c * dirs[best].0 + s * dirs[best].1;
            let dk = c * dirs[k].0 + s * dirs[k].1;
            if db < dk {
                best = k;
            }
        }
        hist[best] += 1;
        cs.push((c, s));
    }
    let mut dom = 0;
    for k in 1..4 {
        if hist[dom] < hist[k] {
            dom = k;
        }
    }
    let dx = dirs[dom].0;
    let dy = dirs[dom].1;
    let mut v: Vec<(f32, f32, f32)> = cs
        .into_iter()
        .map(|(c, s)| (c, s, (dx * s - dy * c).atan2(dx * c + dy * s)))
        .collect();
    libcxx_sort(&mut v, |a, b| a.2 < b.2);
    let n = v.len();
    let (mc, ms) = if (n & 1) != 0 {
        (v[n / 2].0, v[n / 2].1)
    } else {
        (
            (v[n / 2].0 + v[n / 2 - 1].0) * 0.5,
            (v[n / 2].1 + v[n / 2 - 1].1) * 0.5,
        )
    };
    let a = ms.atan2(mc) * RAD_TO_DEG;
    if ms == 0.0 && mc == 0.0 { 0.0 } else { a }
}

fn mean_angle(a0: f32, a1: f32) -> f32 {
    let (s0, c0) = sin_cos_f32(a0 * DEG_TO_RAD);
    let (s1, c1) = sin_cos_f32(a1 * DEG_TO_RAD);
    let c = c0 + c1;
    let s = s0 + s1;
    if c.abs() > 0.00001 || s.abs() > 0.00001 {
        return if s.abs() > 0.00001 || c > f32::from_bits(0xBFFF_FF58) {
            s.atan2(c) * RAD_TO_DEG
        } else {
            180.0
        };
    }
    let mut a = normalize_angle(a0);
    let mut aa = a.abs();
    if aa >= 180.0 {
        a = 180.0;
        aa = 180.0;
    }
    let b = normalize_angle(a1);
    if b == -a {
        a = a.abs();
    }
    if b.abs() < aa {
        a = b;
    }
    a
}

fn expand_box_to_contain_box(src: RBox, dst: &mut RBox) {
    if dst.w <= 0.0 || dst.h <= 0.0 {
        *dst = src;
        dst.angle = normalize_angle(src.angle);
        return;
    }
    let sa = normalize_angle(src.angle);
    let da = normalize_angle(dst.angle);
    if sa == 0.0 && da == 0.0 {
        let mut x = src.x;
        let mut w = dst.w;
        let mut h = dst.h;
        let dxl = dst.x - src.x;
        if dxl <= 0.0 {
            x = dst.x;
        } else {
            dst.x = x;
            w += dxl;
            dst.w = w;
        }
        let mut y = src.y;
        let dyt = dst.y - src.y;
        if dyt <= 0.0 {
            y = dst.y;
        } else {
            dst.y = y;
            h += dyt;
            dst.h = h;
        }
        let r = src.x + src.w;
        if r > x + w {
            dst.w = r - x;
        }
        let b = src.y + src.h;
        if b > y + h {
            dst.h = b - y;
        }
        return;
    }
    let ox = dst.x;
    let oy = dst.y;
    let ow = dst.w;
    let oh = dst.h;
    let (s1, c1) = sin_cos_f32(da * -0.017453292);
    let ddy = src.y - oy;
    let k = normalize_angle(src.angle - da);
    let p0x = (ox + c1 * (src.x - ox)) - s1 * ddy;
    let p0y = (oy + s1 * (src.x - ox)) + c1 * ddy;
    let mut px = [p0x, 0.0, 0.0, 0.0];
    let mut py = [p0y, 0.0, 0.0, 0.0];
    if k == 0.0 {
        px[1] = src.w + p0x;
        py[1] = p0y;
        px[2] = src.w + p0x;
        py[2] = src.h + p0y;
        px[3] = p0x;
        py[3] = src.h + p0y;
    } else {
        let (s2, c2) = sin_cos_f32(k * DEG_TO_RAD);
        px[1] = p0x + src.w * c2;
        py[1] = p0y + src.w * s2;
        px[2] = px[1] - s2 * src.h;
        py[2] = src.h * c2 + py[1];
        px[3] = p0x - s2 * src.h;
        py[3] = p0y + src.h * c2;
    }
    let mut mnx = ox;
    let mut mny = oy;
    let mut mxx = ox + ow;
    let mut mxy = oy + oh;
    for i in 0..4 {
        if mnx > px[i] {
            mnx = px[i];
        }
        if mny > py[i] {
            mny = py[i];
        }
        if px[i] > mxx {
            mxx = px[i];
        }
        if py[i] > mxy {
            mxy = py[i];
        }
    }
    let (s3, c3) = sin_cos_f32(da * DEG_TO_RAD);
    let ex = mnx - ox;
    let ey = mny - oy;
    dst.x = (ox + c3 * ex) - s3 * ey;
    dst.y = (oy + s3 * ex) + c3 * ey;
    dst.w = mxx - mnx;
    dst.h = mxy - mny;
}

fn find_containing_box_with_robust_angle(boxes: &[&RawBox]) -> RBox {
    let angles: Vec<f32> = boxes.iter().map(|b| b.angle).collect();
    let angle = robust_angle_estimation(&angles);
    let mut r = RBox::default();
    for b in boxes {
        if r.w <= 0.0 || r.h <= 0.0 {
            r = RBox::new(b.x, b.y, 1.0, 1.0, angle);
        }
        expand_box_to_contain_box(b.rbox(), &mut r);
    }
    r
}

// MARK: - KdTree2 (nanoflann leaf size 10)

#[derive(Default)]
struct KdNode {
    divfeat: usize,
    divlow: f32,
    divhigh: f32,
    left: usize,
    right: usize,
    child2: usize,
}

struct KdTree2 {
    xs: Vec<f32>,
    ys: Vec<f32>,
    vind: Vec<usize>,
    nodes: Vec<KdNode>,
    root_bbox: [f32; 4],
}

impl KdTree2 {
    fn new(points: &[(f32, f32)]) -> Self {
        let n = points.len();
        let xs: Vec<f32> = points.iter().map(|p| p.0).collect();
        let ys: Vec<f32> = points.iter().map(|p| p.1).collect();
        let vind: Vec<usize> = (0..n).collect();
        let mut tree = Self {
            xs,
            ys,
            vind,
            nodes: Vec::with_capacity(2 * n),
            root_bbox: [0.0; 4],
        };
        if n == 0 {
            return tree;
        }
        let mut bb = [tree.xs[0], tree.xs[0], tree.ys[0], tree.ys[0]];
        for i in 1..n {
            let x = tree.xs[i];
            let y = tree.ys[i];
            if x < bb[0] {
                bb[0] = x;
            }
            if x > bb[1] {
                bb[1] = x;
            }
            if y < bb[2] {
                bb[2] = y;
            }
            if y > bb[3] {
                bb[3] = y;
            }
        }
        tree.root_bbox = bb;
        tree.divide_tree(0, n, &mut bb);
        tree
    }

    #[inline]
    fn coord(&self, vi: usize, d: usize) -> f32 {
        if d == 0 {
            self.xs[self.vind[vi]]
        } else {
            self.ys[self.vind[vi]]
        }
    }

    fn min_max(&self, left: usize, right: usize, d: usize) -> (f32, f32) {
        let mut mn = self.coord(left, d);
        let mut mx = mn;
        for k in (left + 1)..right {
            let v = self.coord(k, d);
            if v < mn {
                mn = v;
            }
            if mx < v {
                mx = v;
            }
        }
        (mn, mx)
    }

    fn divide_tree(&mut self, left: usize, right: usize, bbox: &mut [f32; 4]) -> usize {
        let id = self.nodes.len();
        self.nodes.push(KdNode::default());
        let count = right - left;
        if count <= 10 {
            self.nodes[id].left = left;
            self.nodes[id].right = right;
            let mut lo0 = self.coord(left, 0);
            let mut hi0 = lo0;
            let mut lo1 = self.coord(left, 1);
            let mut hi1 = lo1;
            for k in (left + 1)..right.max(left + 1) {
                let x = self.coord(k, 0);
                let y = self.coord(k, 1);
                if lo0 > x {
                    lo0 = x;
                }
                if hi0 < x {
                    hi0 = x;
                }
                if lo1 > y {
                    lo1 = y;
                }
                if hi1 < y {
                    hi1 = y;
                }
            }
            *bbox = [lo0, hi0, lo1, hi1];
            return id;
        }
        let mut max_span = bbox[1] - bbox[0];
        if bbox[3] - bbox[2] > max_span {
            max_span = bbox[3] - bbox[2];
        }
        let lim = max_span * 0.99999;
        let mut cutfeat = 0usize;
        let mut mn0 = 0.0f32;
        let mut mx0 = 0.0f32;
        let mut spread0 = 0.0f32;
        let use0 = bbox[1] - bbox[0] >= lim;
        if use0 {
            (mn0, mx0) = self.min_max(left, right, 0);
            spread0 = mx0 - mn0;
        }
        let mut mn = mn0;
        let mut mx = mx0;
        if bbox[3] - bbox[2] >= lim {
            let (mn1, mx1) = self.min_max(left, right, 1);
            if !(use0 && mx1 - mn1 <= spread0) {
                cutfeat = 1;
                mn = mn1;
                mx = mx1;
            }
        }
        let lo = bbox[2 * cutfeat];
        let span = bbox[2 * cutfeat + 1] - lo;
        let mut cutval = lo + span * 0.5;
        if cutval < mn {
            cutval = mn;
        }
        if cutval > mx {
            cutval = mx;
        }
        let mut lt = 0usize;
        let mut i = 0usize;
        let mut gt = count;
        while i < gt {
            let v = if cutfeat == 0 {
                self.xs[self.vind[left + i]]
            } else {
                self.ys[self.vind[left + i]]
            };
            if v < cutval {
                self.vind.swap(left + lt, left + i);
                lt += 1;
                i += 1;
            } else if v > cutval {
                gt -= 1;
                self.vind.swap(left + i, left + gt);
            } else {
                i += 1;
            }
        }
        let idx = if lt > count / 2 {
            lt
        } else if i < count / 2 {
            i
        } else {
            count / 2
        };
        let mut lb = *bbox;
        lb[2 * cutfeat + 1] = cutval;
        self.divide_tree(left, left + idx, &mut lb);
        let mut rb = *bbox;
        rb[2 * cutfeat] = cutval;
        let c2 = self.divide_tree(left + idx, right, &mut rb);
        self.nodes[id].divfeat = cutfeat;
        self.nodes[id].divlow = lb[2 * cutfeat + 1];
        self.nodes[id].divhigh = rb[2 * cutfeat];
        self.nodes[id].child2 = c2;
        for d in 0..2 {
            bbox[2 * d] = if lb[2 * d] > rb[2 * d] {
                rb[2 * d]
            } else {
                lb[2 * d]
            };
            bbox[2 * d + 1] = if lb[2 * d + 1] > rb[2 * d + 1] {
                lb[2 * d + 1]
            } else {
                rb[2 * d + 1]
            };
        }
        id
    }

    fn radius_search(&self, qx: f32, qy: f32, r2: f32) -> Vec<usize> {
        let mut out = Vec::new();
        if self.xs.is_empty() {
            return out;
        }
        let mut dists = [0.0f32; 2];
        let mut distsq = 0.0f32;
        if qx < self.root_bbox[0] {
            dists[0] = (qx - self.root_bbox[0]) * (qx - self.root_bbox[0]);
            distsq = dists[0];
        } else if qx > self.root_bbox[1] {
            dists[0] = (qx - self.root_bbox[1]) * (qx - self.root_bbox[1]);
            distsq = dists[0];
        }
        if qy < self.root_bbox[2] {
            dists[1] = (qy - self.root_bbox[2]) * (qy - self.root_bbox[2]);
            distsq += dists[1];
        } else if qy > self.root_bbox[3] {
            dists[1] = (qy - self.root_bbox[3]) * (qy - self.root_bbox[3]);
            distsq += dists[1];
        }
        self.search_level([qx, qy], r2, 0, distsq, &mut dists, &mut out);
        out
    }

    fn search_level(
        &self,
        q: [f32; 2],
        r2: f32,
        node: usize,
        mindistsq0: f32,
        dists: &mut [f32; 2],
        out: &mut Vec<usize>,
    ) {
        let nd = &self.nodes[node];
        if nd.child2 == 0 {
            for i in nd.left..nd.right {
                let idx = self.vind[i];
                let dx = q[0] - self.xs[idx];
                let dy = q[1] - self.ys[idx];
                if dx * dx + dy * dy < r2 {
                    out.push(idx);
                }
            }
            return;
        }
        let f = nd.divfeat;
        let val = q[f];
        let diff1 = val - nd.divlow;
        let diff2 = val - nd.divhigh;
        let (best, other, cut_dist) = if diff1 + diff2 < 0.0 {
            (node + 1, nd.child2, diff2 * diff2)
        } else {
            (nd.child2, node + 1, diff1 * diff1)
        };
        self.search_level(q, r2, best, mindistsq0, dists, out);
        let dst = dists[f];
        let mindistsq = (mindistsq0 + cut_dist) - dst;
        dists[f] = cut_dist;
        if !(mindistsq > r2) {
            self.search_level(q, r2, other, mindistsq, dists, out);
        }
        dists[f] = dst;
    }
}

// MARK: - Level-1 grouping

#[derive(Clone)]
struct Level1Box {
    box_: RBox,
    members: Vec<usize>,
    avg_height: f32,
    avg_score: f32,
    paragraph: i32,
    paragraph2: i32,
    pts: [f32; 8],
    ax: i32,
    ay: i32,
    aw: i32,
    ah: i32,
    cx: f32,
    cy: f32,
}

impl Default for Level1Box {
    fn default() -> Self {
        Self {
            box_: RBox::default(),
            members: Vec::new(),
            avg_height: 0.0,
            avg_score: 0.0,
            paragraph: -1,
            paragraph2: -1,
            pts: [0.0; 8],
            ax: 0,
            ay: 0,
            aw: 0,
            ah: 0,
            cx: 0.0,
            cy: 0.0,
        }
    }
}

struct DisjointSet {
    parent: Vec<usize>,
    rank: Vec<usize>,
}

impl DisjointSet {
    fn new(n: usize) -> Self {
        Self {
            parent: (0..n).collect(),
            rank: vec![0; n],
        }
    }

    fn root(&mut self, i: usize) -> usize {
        if self.parent[i] != i {
            let p = self.parent[i];
            self.parent[i] = self.root(p);
        }
        self.parent[i]
    }

    fn union(&mut self, a: usize, b: usize) {
        let ra = self.root(a);
        let rb = self.root(b);
        if ra == rb {
            return;
        }
        if self.rank[ra] < self.rank[rb] {
            self.parent[ra] = rb;
        } else {
            self.parent[rb] = ra;
            if self.rank[ra] <= self.rank[rb] {
                self.rank[ra] += 1;
            }
        }
    }

    fn clusters(&mut self) -> Vec<Vec<usize>> {
        let n = self.parent.len();
        let mut id = HashMap::new();
        let mut out = Vec::new();
        for i in 0..n {
            if self.root(i) == i {
                id.insert(i, out.len());
                out.push(Vec::new());
            }
        }
        for i in 0..n {
            let r = self.root(i);
            out[id[&r]].push(i);
        }
        out
    }
}

fn pairwise_connections(cfg: &Level1Config, raw: &[RawBox]) -> Vec<Vec<usize>> {
    let n = raw.len();
    let pts: Vec<(f32, f32)> = raw.iter().map(|b| (b.cx, b.cy)).collect();
    let tree = KdTree2::new(&pts);
    let mut adj = vec![Vec::new(); n];
    let mut seen = HashSet::new();
    for i in 0..n {
        let bi = &raw[i];
        let mut r = bi.h as i32;
        if r <= bi.w as i32 {
            r = bi.w as i32;
        }
        let rr = cfg.search_radius_factor * r as f32;
        for j in tree.radius_search(bi.cx, bi.cy, rr * rr) {
            if !seen.insert(IndexPair {
                a: i.min(j),
                b: i.max(j),
            }) {
                continue;
            }
            let bj = &raw[j];
            let hmin_f = if bj.h >= bi.h { bi.h } else { bj.h };
            let hmin = hmin_f as i32;
            if cfg.max_height_ratio > 0.0 {
                let hmax = if bi.h < bj.h { bj.h } else { bi.h };
                if (hmax as i32) as f32 / (hmin as f32) > cfg.max_height_ratio {
                    continue;
                }
            }
            let mut d = (bi.angle - bj.angle).abs() % 360.0;
            if d > 180.0 {
                d = 360.0 - d;
            }
            if !(d <= cfg.maximum_angle_difference) {
                continue;
            }
            let mut centers_dist = 1.0f32;
            if cfg.max_centers_relative_distance > 0.0 {
                let mean = mean_angle(bi.angle, bj.angle);
                let (sm, cm) = sin_cos_f32(mean * DEG_TO_RAD);
                let px = sm * (bi.cx - bj.cx);
                let py = cm * (bi.cy - bj.cy);
                centers_dist = (py - px).abs() / (hmin as f32);
                if centers_dist > cfg.max_centers_relative_distance {
                    continue;
                }
            }
            let ov = box_overlap_area(bi.rbox(), bj.rbox());
            if ov == 0.0 {
                continue;
            }
            let oi = ov / (bi.w * bi.h);
            let oj = ov / (bj.w * bj.h);
            let thr = if centers_dist < cfg.optimal_centers_relative_distance {
                cfg.min_overlap_with_optimal_centers_alignment
            } else {
                cfg.min_overlap
            };
            if oi > thr || oj > thr {
                adj[i].push(j);
            }
        }
    }
    adj
}

fn level1_boxes(cfg: &Level1Config, raw: &[RawBox]) -> Vec<Level1Box> {
    let adj = pairwise_connections(cfg, raw);
    let mut ds = DisjointSet::new(raw.len());
    for (i, neighbors) in adj.iter().enumerate() {
        for &j in neighbors {
            ds.union(i, j);
        }
    }
    ds.clusters()
        .into_iter()
        .map(|cl| {
            let refs: Vec<&RawBox> = cl.iter().map(|&i| &raw[i]).collect();
            let mut l = Level1Box {
                box_: find_containing_box_with_robust_angle(&refs),
                ..Default::default()
            };
            let mut sh = 0.0f32;
            let mut ss = 0.0f32;
            for &i in &cl {
                ss += raw[i].score;
                sh += raw[i].h;
            }
            l.avg_height = sh / cl.len() as f32;
            l.avg_score = ss / cl.len() as f32;
            l.members = cl;
            l
        })
        .collect()
}

// MARK: - Paragraph predictions

#[derive(Clone, Copy)]
struct ParagraphPrediction {
    box_: RBox,
    score: f32,
}

fn paragraph_nms(lists: &[Vec<RawBox>]) -> Vec<ParagraphPrediction> {
    let mut p: Vec<ParagraphPrediction> = lists
        .iter()
        .flat_map(|list| {
            list.iter().map(|b| ParagraphPrediction {
                box_: b.rbox(),
                score: b.score,
            })
        })
        .collect();
    libcxx_sort(&mut p, |a, b| a.score > b.score);
    let aligned: Vec<RBox> = p.iter().map(|item| aligned_box(item.box_)).collect();
    let areas: Vec<f32> = p.iter().map(|item| item.box_.w * item.box_.h).collect();
    let mut suppressed = vec![false; p.len()];
    let mut kept = Vec::new();
    for i in 0..p.len() {
        if suppressed[i] {
            continue;
        }
        kept.push(p[i]);
        let ai = aligned[i];
        let ai_r = ai.x + ai.w;
        let ai_b = ai.y + ai.h;
        let area_i = areas[i];
        for j in (i + 1)..p.len() {
            if suppressed[j] {
                continue;
            }
            let aj = aligned[j];
            if ai_r <= aj.x || aj.x + aj.w <= ai.x || ai_b <= aj.y || aj.y + aj.h <= ai.y {
                continue;
            }
            let ov = box_overlap_area(p[i].box_, p[j].box_);
            if ov == 0.0 {
                continue;
            }
            if ov / area_i > 0.75 || ov / areas[j] > 0.75 {
                suppressed[j] = true;
            }
        }
    }
    kept
}

fn assign_paragraphs(paras: &[ParagraphPrediction], l1: &mut [Level1Box]) {
    let n1 = l1.len();
    let mut boxes = Vec::with_capacity(n1 + paras.len());
    boxes.extend(l1.iter().map(|b| b.box_));
    boxes.extend(paras.iter().map(|p| p.box_));
    let ov = compute_overlaps(&boxes, Some(n1));
    for i in 0..n1 {
        let mut best: i32 = -1;
        let mut second: i32 = -1;
        let mut vbest = 0.4f32;
        let mut vsecond = 0.4f32;
        for j in 0..paras.len() {
            let Some(o) = ov.get(&IndexPair { a: i, b: n1 + j }) else {
                continue;
            };
            let r = o.over_first;
            if r > vbest {
                if best > -1 {
                    vsecond = vbest;
                    second = best;
                }
                vbest = r;
                best = j as i32;
            } else if r > vsecond {
                vsecond = r;
                second = j as i32;
            }
        }
        if best < 0 {
            continue;
        }
        l1[i].paragraph = best;
        if second < 0 {
            continue;
        }
        if vbest - vsecond < 0.25 && paras[best as usize].score <= paras[second as usize].score {
            std::mem::swap(&mut best, &mut second);
        }
        l1[i].paragraph = best;
        l1[i].paragraph2 = second;
    }
}

// MARK: - Lines

struct MergedLine {
    box_: RBox,
    l1: Vec<usize>,
    count: usize,
    avg_height: f32,
    avg_score: f32,
    min_cos: f32,
    left_padding: f32,
    right_padding: f32,
    paragraph: i32,
    curved: bool,
    thickness: f32,
    top: Vec<(f32, f32)>,
    bottom: Vec<(f32, f32)>,
}

impl Default for MergedLine {
    fn default() -> Self {
        Self {
            box_: RBox::default(),
            l1: Vec::new(),
            count: 0,
            avg_height: 0.0,
            avg_score: 0.0,
            min_cos: 1.0,
            left_padding: 0.0,
            right_padding: 0.0,
            paragraph: -1,
            curved: false,
            thickness: 0.0,
            top: Vec::new(),
            bottom: Vec::new(),
        }
    }
}

fn merged_boxes_struct(l1: &[Level1Box], raw: &[RawBox], members: Vec<usize>) -> MergedLine {
    let mut m = MergedLine::default();
    let mut boxes = Vec::new();
    let mut sh = 0.0f32;
    let mut ss = 0.0f32;
    for &i in &members {
        for &r in &l1[i].members {
            boxes.push(&raw[r]);
        }
        let n = l1[i].members.len();
        ss += l1[i].avg_score * n as f32;
        m.count += n;
        sh += l1[i].avg_height * n as f32;
    }
    m.l1 = members;
    m.avg_score = ss / m.count as f32;
    m.avg_height = sh / m.count as f32;
    let angles: Vec<f32> = boxes.iter().map(|b| b.angle).collect();
    let angle = robust_angle_estimation(&angles);
    let (sr_s, sr_c) = sin_cos_f32(angle * DEG_TO_RAD);
    for &a in &angles {
        let (sa_s, sa_c) = sin_cos_f32(a * DEG_TO_RAD);
        let d = sr_s * sa_s + sr_c * sa_c;
        if d < m.min_cos {
            m.min_cos = d;
        }
    }
    m.box_ = RBox::new(0.0, 0.0, 0.0, 0.0, angle);
    for b in boxes {
        if m.box_.w <= 0.0 || m.box_.h <= 0.0 {
            m.box_ = RBox::new(b.x, b.y, 1.0, 1.0, angle);
        }
        expand_box_to_contain_box(b.rbox(), &mut m.box_);
    }
    m
}

fn round_to_int(v: f32) -> i32 {
    let r = v.round();
    if r >= 2_147_500_032.0 {
        return i32::MAX;
    }
    if r.trunc() < -2_147_500_032.0 {
        return i32::MIN;
    }
    r as i32
}

fn normalized_centers_distance(
    ax: f32,
    ay: f32,
    bx: f32,
    by: f32,
    angle: f32,
    norm: f32,
) -> f32 {
    let (s, c) = sin_cos_f32(((angle as f64) * 3.141592653589793 / 180.0) as f32);
    let mx = (ax + bx) * -0.5;
    let my = (ay + by) * -0.5;
    ((c * (ay + my) - s * (ax + mx)).abs() + (c * (by + my) - s * (bx + mx)).abs()) / norm
}

fn create_curve_representation(
    raws: &[&RawBox],
    dir_x: f32,
    dir_y: f32,
    ox: f32,
    oy: f32,
    m: &mut MergedLine,
) {
    const WINDOW: usize = 6;
    m.curved = true;
    let mut pts: Vec<(f32, f32)> = Vec::with_capacity(raws.len() * 2);
    let mut t = 0.0f32;
    for r in raws {
        pts.push(((r.pts[0] + r.pts[6]) * 0.5, (r.pts[1] + r.pts[7]) * 0.5));
        pts.push(((r.pts[2] + r.pts[4]) * 0.5, (r.pts[3] + r.pts[5]) * 0.5));
        if t < r.h {
            t = r.h;
        }
    }
    m.thickness = t;
    let key = |p: &(f32, f32)| dir_x * (p.0 - ox) + dir_y * (p.1 - oy);
    libcxx_sort(&mut pts, |a, b| key(a) < key(b));
    let n = pts.len();
    if n == 0 {
        return;
    }
    let mut mid: Vec<(f32, f32)> = Vec::new();
    if n > 1 {
        let mut buf = [(0.0f32, 0.0f32); WINDOW];
        let mut next = 0usize;
        let mut count = 0usize;
        let mut sx = 0.0f32;
        let mut sy = 0.0f32;
        let mut add = |p: (f32, f32)| -> (f32, f32) {
            sx = (sx - buf[next].0) + p.0;
            sy = (sy - buf[next].1) + p.1;
            buf[next] = p;
            count = (count + 1).min(WINDOW);
            next = (next + 1) % WINDOW;
            let c = count as f32;
            (sx / c, sy / c)
        };
        mid.push(add(pts[0]));
        for &pt in &pts[1..n - 1] {
            let a = add(pt);
            let last = *mid.last().unwrap();
            let dx = a.0 - last.0;
            let dy = a.1 - last.1;
            if dx * dx + dy * dy > t * (t * 0.25) {
                mid.push(a);
            }
        }
    }
    mid.push(pts[n - 1]);
    let half = t * 0.5;
    for i in 1..mid.len().max(1) {
        let p = mid[i - 1];
        let q = mid[i];
        let (s, c) = sin_cos_f32((q.0 - p.0).atan2(p.1 - q.1));
        let ox2 = c * half;
        let oy2 = s * half;
        m.top.push((p.0 - ox2, p.1 - oy2));
        m.bottom.push((ox2 + p.0, oy2 + p.1));
        if i + 1 == mid.len() {
            m.top.push((q.0 - ox2, q.1 - oy2));
            m.bottom.push((ox2 + q.0, oy2 + q.1));
        }
    }
}

// MARK: - Guttman RTree

#[derive(Clone, Copy, Default)]
struct RTreeBox {
    x0: f64,
    y0: f64,
    x1: f64,
    y1: f64,
}

#[derive(Clone, Copy)]
struct RTreeEntry {
    box_: RTreeBox,
    child: i32,
    item: i32,
}

struct RTreeNode {
    height: i32,
    entries: Vec<RTreeEntry>,
    parent: i32,
}

struct RTree {
    nodes: Vec<RTreeNode>,
    root: i32,
}

impl RTree {
    const SPLIT_SIZE: usize = 11;

    fn new() -> Self {
        Self {
            nodes: Vec::new(),
            root: -1,
        }
    }

    fn new_node(&mut self, height: i32) -> i32 {
        let idx = self.nodes.len() as i32;
        self.nodes.push(RTreeNode {
            height,
            entries: Vec::new(),
            parent: -1,
        });
        idx
    }

    #[inline]
    fn is_empty(b: RTreeBox) -> bool {
        b.x1 - b.x0 == 0.0 && b.y1 - b.y0 == 0.0
    }

    fn bounds(&self, n: usize) -> RTreeBox {
        let mut u = RTreeBox::default();
        for e in &self.nodes[n].entries {
            if Self::is_empty(u) {
                u = e.box_;
            } else if !Self::is_empty(e.box_) {
                if u.x0 > e.box_.x0 {
                    u.x0 = e.box_.x0;
                }
                if u.y0 > e.box_.y0 {
                    u.y0 = e.box_.y0;
                }
                if u.x1 < e.box_.x1 {
                    u.x1 = e.box_.x1;
                }
                if !(u.y1 >= e.box_.y1) {
                    u.y1 = e.box_.y1;
                }
            }
        }
        u
    }

    fn union(a: RTreeBox, e: RTreeBox) -> RTreeBox {
        if Self::is_empty(a) {
            return e;
        }
        if Self::is_empty(e) {
            return a;
        }
        RTreeBox {
            x0: if e.x0 >= a.x0 { a.x0 } else { e.x0 },
            y0: if e.y0 >= a.y0 { a.y0 } else { e.y0 },
            x1: if a.x1 >= e.x1 { a.x1 } else { e.x1 },
            y1: if a.y1 >= e.y1 { a.y1 } else { e.y1 },
        }
    }

    fn insert(&mut self, b: RTreeBox, item: usize) {
        if self.root < 0 {
            self.root = self.new_node(0);
            self.nodes[self.root as usize].entries.push(RTreeEntry {
                box_: b,
                child: -1,
                item: item as i32,
            });
            return;
        }
        let mut node = self.root as usize;
        while self.nodes[node].height != 0 {
            let mut best = -1i32;
            let mut best_growth = 0.0f64;
            let mut best_area = 0.0f64;
            for e in &self.nodes[node].entries {
                let w = e.box_.x1 - e.box_.x0;
                let h = e.box_.y1 - e.box_.y0;
                let mut u = e.box_;
                if w == 0.0 && h == 0.0 {
                    u = b;
                } else if b.x1 - b.x0 != 0.0 || b.y1 - b.y0 != 0.0 {
                    if b.x0 < u.x0 {
                        u.x0 = b.x0;
                    }
                    if b.y0 < u.y0 {
                        u.y0 = b.y0;
                    }
                    if u.x1 < b.x1 {
                        u.x1 = b.x1;
                    }
                    if u.y1 < b.y1 {
                        u.y1 = b.y1;
                    }
                }
                let area = (u.y1 - u.y0) * (u.x1 - u.x0);
                let growth = area - w * h;
                if best < 0
                    || growth < best_growth
                    || (growth == best_growth && area < best_area)
                {
                    best = e.child;
                    best_growth = growth;
                    best_area = area;
                }
            }
            node = best as usize;
        }
        self.nodes[node].entries.push(RTreeEntry {
            box_: b,
            child: -1,
            item: item as i32,
        });
        let sp = if self.nodes[node].entries.len() >= Self::SPLIT_SIZE {
            self.split(node)
        } else {
            -1
        };
        self.adjust_tree(node as i32, sp);
    }

    fn pick_split_seeds(&self, n: usize) -> (usize, usize) {
        let v = &self.nodes[n].entries;
        let mut max_x0 = v[0].box_.x0;
        let mut max_y0 = v[0].box_.y0;
        let mut min_x1 = v[0].box_.x1;
        let mut min_y1 = v[0].box_.y1;
        let mut i_max_x0 = 0usize;
        let mut i_max_y0 = 0usize;
        let mut i_min_x1 = 0usize;
        let mut i_min_y1 = 0usize;
        for (k, e) in v.iter().enumerate().skip(1) {
            let b = e.box_;
            if b.x0 <= max_x0 {
                if b.x1 < min_x1 {
                    min_x1 = b.x1;
                    i_min_x1 = k;
                }
            } else {
                max_x0 = b.x0;
                i_max_x0 = k;
            }
            if b.y0 > max_y0 {
                max_y0 = b.y0;
                i_max_y0 = k;
            } else if b.y1 < min_y1 {
                min_y1 = b.y1;
                i_min_y1 = k;
            }
        }
        let all = self.bounds(n);
        let mut sx = (max_x0 - min_x1).abs() / (all.x1 - all.x0);
        let sy = (max_y0 - min_y1).abs() / (all.y1 - all.y0);
        if i_max_x0 == i_min_x1 {
            sx = 0.0;
        }
        let ty = if i_max_y0 != i_min_y1 { sy } else { 0.0 };
        let (s1, mut s2) = if sx <= ty {
            (i_max_y0, i_min_y1)
        } else {
            (i_max_x0, i_min_x1)
        };
        if s1 == s2 {
            s2 = v.len() - 1;
        }
        (s1, s2)
    }

    fn split(&mut self, n: usize) -> i32 {
        let (s1, s2) = self.pick_split_seeds(n);
        let entries = std::mem::take(&mut self.nodes[n].entries);
        let mut a = vec![entries[s1]];
        let mut b = vec![entries[s2]];
        let mut ba = a[0].box_;
        let mut bb = b[0].box_;
        for (k, &e) in entries.iter().enumerate() {
            if k == s1 || k == s2 {
                continue;
            }
            if a.len() == 8 {
                b.push(e);
                continue;
            }
            if b.len() == 8 {
                a.push(e);
                continue;
            }
            let ua = Self::union(ba, e.box_);
            let ub = Self::union(bb, e.box_);
            let area_a = (ua.y1 - ua.y0) * (ua.x1 - ua.x0);
            let grow_a = area_a - (ba.y1 - ba.y0) * (ba.x1 - ba.x0);
            let area_b = (ub.y1 - ub.y0) * (ub.x1 - ub.x0);
            let grow_b = area_b - (bb.y1 - bb.y0) * (bb.x1 - bb.x0);
            if grow_a > grow_b || (grow_a == grow_b && area_a >= area_b) {
                b.push(e);
                bb = ub;
            } else {
                a.push(e);
                ba = ua;
            }
        }
        let h = self.nodes[n].height;
        let sib = self.new_node(h);
        self.nodes[n].entries = a;
        if h != 0 {
            for e in &b {
                self.nodes[e.child as usize].parent = sib;
            }
        }
        self.nodes[sib as usize].entries = b;
        sib
    }

    fn add_node(&mut self, n: i32, child: i32) {
        let nu = n as usize;
        let cu = child as usize;
        if self.nodes[nu].entries.is_empty() && self.nodes[nu].height == -1 {
            self.nodes[nu].height = self.nodes[cu].height + 1;
        }
        let cb = self.bounds(cu);
        self.nodes[nu].entries.push(RTreeEntry {
            box_: cb,
            child,
            item: -1,
        });
        self.nodes[cu].parent = n;
    }

    fn adjust_tree(&mut self, start: i32, split0: i32) {
        let mut n = start;
        let mut split_node = split0;
        while n != self.root {
            let parent = self.nodes[n as usize].parent;
            let pu = parent as usize;
            let nb = self.bounds(n as usize);
            if let Some(entry) = self.nodes[pu].entries.iter_mut().find(|e| e.child == n) {
                entry.box_ = nb;
            }
            if split_node >= 0 {
                self.add_node(parent, split_node);
                split_node = if self.nodes[pu].entries.len() >= Self::SPLIT_SIZE {
                    self.split(pu)
                } else {
                    -1
                };
            }
            n = parent;
        }
        if split_node >= 0 {
            let r = self.new_node(-1);
            let old_root = self.root;
            self.add_node(r, old_root);
            self.add_node(r, split_node);
            self.root = r;
        }
    }

    fn find(&self, q: RTreeBox) -> Vec<usize> {
        let mut out = Vec::new();
        if self.root >= 0 {
            self.find_node(self.root as usize, q, &mut out);
        }
        out
    }

    fn find_node(&self, n: usize, q: RTreeBox, out: &mut Vec<usize>) {
        let node = &self.nodes[n];
        for e in &node.entries {
            if e.box_.x0 <= q.x1
                && !(e.box_.x1 < q.x0 || e.box_.y0 > q.y1)
                && e.box_.y1 >= q.y0
            {
                if node.height != 0 {
                    self.find_node(e.child as usize, q, out);
                } else {
                    out.push(e.item as usize);
                }
            }
        }
    }
}

struct PairAndCost {
    left: usize,
    right: usize,
    cost: f32,
}

fn construct_lines(cfg: &[f32; 19], raw: &[RawBox], l1: &mut [Level1Box]) -> Vec<MergedLine> {
    let n = l1.len();
    for item in l1.iter_mut() {
        let b = item.box_;
        let mut p = [0.0f32; 8];
        p[0] = b.x;
        p[1] = b.y;
        if b.angle == 0.0 {
            p[2] = b.x + b.w;
            p[3] = b.y;
            p[4] = p[2];
            p[5] = b.y + b.h;
            p[6] = b.x;
            p[7] = p[5];
        } else {
            let (s, c) = sin_cos_f32(b.angle * DEG_TO_RAD);
            p[2] = b.x + c * b.w;
            p[3] = b.y + s * b.w;
            p[4] = p[2] - s * b.h;
            p[5] = p[3] + c * b.h;
            p[6] = b.x - s * b.h;
            p[7] = b.y + c * b.h;
        }
        let mut mnx = p[0];
        let mut mny = p[1];
        let mut mxx = p[0];
        let mut mxy = p[1];
        for k in 1..4 {
            if mnx > p[2 * k] {
                mnx = p[2 * k];
            }
            if mny > p[2 * k + 1] {
                mny = p[2 * k + 1];
            }
            if p[2 * k] > mxx {
                mxx = p[2 * k];
            }
            if p[2 * k + 1] > mxy {
                mxy = p[2 * k + 1];
            }
        }
        item.pts = p;
        item.ax = round_to_int(mnx);
        item.ay = round_to_int(mny);
        item.aw = round_to_int(mnx + (mxx - mnx)) - item.ax;
        item.ah = round_to_int(mny + (mxy - mny)) - item.ay;
        item.cx = (p[0] + p[2] + p[4] + p[6]) * 0.25;
        item.cy = (p[1] + p[3] + p[5] + p[7]) * 0.25;
    }

    let mut query = Vec::with_capacity(n);
    for l in l1.iter() {
        let mut a = l.box_.angle;
        while a <= -180.0 {
            a += 360.0;
        }
        while a > 180.0 {
            a -= 360.0;
        }
        if a < 0.0 {
            a += 360.0;
        }
        let quadrant = (a / 90.0).round_ties_even() as i64;
        let mut q = RTreeBox {
            x0: l.ax as f64,
            y0: l.ay as f64,
            x1: (l.aw + l.ax) as f64,
            y1: (l.ah + l.ay) as f64,
        };
        let e = (l.box_.h * cfg[0]) as f64;
        if (quadrant & 1) != 0 {
            q.y0 -= e;
            q.y1 += e;
        } else {
            q.x0 -= e;
            q.x1 += e;
        }
        query.push(q);
    }

    let mut tree = RTree::new();
    for (i, l) in l1.iter().enumerate() {
        tree.insert(
            RTreeBox {
                x0: l.ax as f64,
                y0: l.ay as f64,
                x1: (l.aw + l.ax) as f64,
                y1: (l.ah + l.ay) as f64,
            },
            i,
        );
    }

    let mut pairs = Vec::new();
    let mut seen = HashSet::new();
    for i in 0..n {
        for j in tree.find(query[i]) {
            if j == i {
                continue;
            }
            let lo = i.min(j);
            let hi = i.max(j);
            if !seen.insert(IndexPair { a: lo, b: hi }) {
                continue;
            }
            let a = &l1[lo];
            let b = &l1[hi];
            let hmax = if a.avg_height >= b.avg_height {
                a.avg_height
            } else {
                b.avg_height
            };
            let hmin = if b.avg_height < a.avg_height {
                b.avg_height
            } else {
                a.avg_height
            };
            let mut d = (a.box_.angle - b.box_.angle).abs() % 360.0;
            if d > 180.0 {
                d = 360.0 - d;
            }
            if !(d <= 45.0) {
                continue;
            }
            let mean = mean_angle(a.box_.angle, b.box_.angle);
            let centers = normalized_centers_distance(a.cx, a.cy, b.cx, b.cy, mean, hmin);
            let (s, c) = sin_cos_f32(((mean as f64) * 3.141592653589793 / -180.0) as f32);
            let extent = |l: &Level1Box| -> ([f32; 2], [f32; 2]) {
                let mut mn = [3.4028235e38f32; 2];
                let mut mx = [-3.4028235e38f32; 2];
                for k in 0..4 {
                    let px = l.pts[2 * k];
                    let py = l.pts[2 * k + 1];
                    let r = [s * px + c * py, c * px - s * py];
                    for ci in 0..2 {
                        if mn[ci] > r[ci] {
                            mn[ci] = r[ci];
                        }
                        if r[ci] > mx[ci] {
                            mx[ci] = r[ci];
                        }
                    }
                }
                (mn, mx)
            };
            let (bmn, bmx) = extent(b);
            let (amn, amx) = extent(a);
            let b_right = bmn[1] > amn[1];
            let mut lo2 = [0.0f32; 2];
            let mut hi2 = [0.0f32; 2];
            for ci in 0..2 {
                lo2[ci] = if bmn[ci] > amn[ci] { bmn[ci] } else { amn[ci] };
                hi2[ci] = if amx[ci] > bmx[ci] { bmx[ci] } else { amx[ci] };
            }
            let xov = if lo2[1] < hi2[1] {
                hi2[1] - lo2[1]
            } else {
                0.0
            };
            let yov_abs = if hi2[0] > lo2[0] {
                hi2[0] - lo2[0]
            } else {
                0.0
            };
            let gap_abs = if hi2[1] > lo2[1] {
                0.0
            } else {
                lo2[1] - hi2[1]
            };
            let hmin_box = if b.box_.h < a.box_.h {
                b.box_.h
            } else {
                a.box_.h
            };
            let yov = yov_abs / hmin_box;
            let gap = gap_abs / hmin;
            let wmin = if b.box_.w < a.box_.w {
                b.box_.w
            } else {
                a.box_.w
            };
            let xovr = xov / wmin;
            let mut reject = yov == 0.0;
            let pa = a.paragraph;
            let pb = b.paragraph;
            let pa2 = a.paragraph2;
            let pb2 = b.paragraph2;
            if pa == -1 {
                if gap > 0.5 && pb != -1 {
                    reject = true;
                }
            } else if pb == -1 {
                if gap > 0.5 {
                    reject = true;
                }
            } else {
                let share = pa == pb
                    || (pb2 != -1 && pa == pb2)
                    || (pa2 != -1 && (pa2 == pb || pa2 == pb2));
                if !share {
                    reject = true;
                }
            }
            if reject {
                continue;
            }
            if xovr > cfg[6] && yov < cfg[7] {
                continue;
            }
            if xovr > cfg[4] && yov > cfg[5] {
                continue;
            }
            if yov < cfg[2] && centers > cfg[3] {
                continue;
            }
            let ratio = hmin / hmax;
            let cost = (((1.0 - ratio) as f64) * 0.5 + (gap + centers) as f64) as f32;
            pairs.push(PairAndCost {
                left: if b_right { lo } else { hi },
                right: if b_right { hi } else { lo },
                cost,
            });
        }
    }

    libcxx_sort(&mut pairs, |a, b| a.cost < b.cost);
    let mut ds = DisjointSet::new(n);
    let mut has_right = HashSet::new();
    let mut has_left = HashSet::new();
    for p in &pairs {
        if has_right.contains(&p.left) || has_left.contains(&p.right) {
            continue;
        }
        has_right.insert(p.left);
        has_left.insert(p.right);
        if p.cost < -cfg[1] {
            ds.union(p.left, p.right);
        }
    }

    let mut lines = Vec::new();
    for cl in ds.clusters() {
        let mut m = merged_boxes_struct(l1, raw, cl.clone());
        if m.min_cos >= 0.99 && m.box_.h <= m.avg_height * cfg[9] {
            lines.push(m);
            continue;
        }
        let (s, c) = sin_cos_f32(m.box_.angle * DEG_TO_RAD);
        let mut order: Vec<(f32, usize)> = cl
            .iter()
            .map(|&i| {
                let l = &l1[i];
                let px = ((l.pts[0] + l.pts[6]) * 0.5 - m.box_.x) * c;
                let py = ((l.pts[1] + l.pts[7]) * 0.5 - m.box_.y) * s;
                (px + py, i)
            })
            .collect();
        libcxx_sort(&mut order, |a, b| a.0 < b.0);
        if m.min_cos < 0.99 {
            let raws: Vec<&RawBox> = order
                .iter()
                .flat_map(|&(_, idx)| l1[idx].members.iter().map(|&r| &raw[r]))
                .collect();
            create_curve_representation(&raws, c, s, m.box_.x, m.box_.y, &mut m);
            lines.push(m);
            continue;
        }
        let first = order[0].1;
        if l1[first].avg_height <= m.avg_height + m.avg_height {
            lines.push(m);
            continue;
        }
        lines.push(merged_boxes_struct(l1, raw, vec![first]));
        let rest: Vec<usize> = order.into_iter().skip(1).map(|o| o.1).collect();
        lines.push(merged_boxes_struct(l1, raw, rest));
    }
    lines
}

// MARK: - Cropping and padding

fn scale_detection_box(s: f32, b: &mut RotatedBox, curve: &mut Option<Curve>) {
    let right = (s * (b.left + b.width) as f32) as i32;
    let bottom = (s * (b.top + b.height) as f32) as i32;
    b.left = (s * b.left as f32) as i32;
    b.top = (s * b.top as f32) as i32;
    b.width = right - b.left;
    b.height = bottom - b.top;
    if let Some(c) = curve {
        let sd = s as f64;
        c.thickness *= sd;
        for pt in &mut c.points {
            pt.0 *= sd;
            pt.1 *= sd;
        }
    }
}

fn clip_to_image(w: i32, h: i32, b: &mut RotatedBox) -> bool {
    let mut x = b.left;
    let mut y = b.top;
    let mut bw = b.width;
    let mut bh = b.height;
    if bw < 0 || bh < 0 {
        return false;
    }
    if x < 0 {
        bw += x;
        x = 0;
        if bw < 1 {
            return false;
        }
    }
    if y < 0 {
        bh += y;
        y = 0;
        if bh < 1 {
            return false;
        }
    }
    if x >= w || y >= h || bw + x < 1 || bh + y < 1 {
        return false;
    }
    if bw + x > w {
        bw = w - x;
    }
    if bh + y > h {
        bh = h - y;
    }
    if bw != b.width || bh != b.height {
        b.left = x;
        b.top = y;
        b.width = bw;
        b.height = bh;
    }
    true
}

fn crop_detection(
    pyramid: &[PyramidLevel],
    page_w: i32,
    page_h: i32,
    box_: &mut RotatedBox,
    curve: &mut Option<Curve>,
) -> i32 {
    let height = curve
        .as_ref()
        .map(|c| c.thickness)
        .unwrap_or(box_.height as f64);
    let min_scale = (CROP_LINE_HEIGHT as f32) / ((height as i32) as f32) - 0.001;
    let mut chosen: Option<usize> = None;
    for (k, l) in pyramid.iter().enumerate() {
        if l.image.is_some() && l.scale >= min_scale {
            chosen = Some(k);
        }
    }
    let scaled = chosen.is_some_and(|k| pyramid[k].scale < 0.999);
    let s = if scaled {
        pyramid[chosen.unwrap()].scale
    } else {
        1.0
    };
    if scaled {
        scale_detection_box(s, box_, curve);
    }
    if curve.is_none() && box_.angle == 0.0 {
        let (cw, ch) = if scaled {
            let im = pyramid[chosen.unwrap()].image.as_ref().unwrap();
            (im.width as i32, im.height as i32)
        } else {
            (page_w, page_h)
        };
        let _ = clip_to_image(cw, ch, box_);
    }
    if scaled {
        scale_detection_box(1.0 / s, box_, curve);
    }
    (s * 1000.0) as i32
}

fn pad_line(c: &DetectorConfig, m: &mut MergedLine) {
    let mut b = m.box_;
    let a = normalize_angle(b.angle);
    let (sn_s, sn_c) = sin_cos_f32(a * DEG_TO_RAD);
    let h = b.h;
    let w = b.w;
    let cx = (b.x - (h * 0.5) * sn_s) + sn_c * (w * 0.5);
    let cy = (b.y + (h * 0.5) * sn_c) + sn_s * (w * 0.5);
    let mut pad = c.box_width_padding * h;
    if pad > 16.0 {
        pad = 16.0;
    }
    if pad < 4.0 {
        pad = 4.0;
    }
    let (so_s, so_c) = sin_cos_f32(b.angle * DEG_TO_RAD);
    let mut top = c.box_top_height_padding * h;
    if top > 8.0 {
        top = 8.0;
    }
    let ht = h * 0.5 + top;
    let left = c.box_width_padding_left_portion * pad;
    let wl = w * 0.5 + left;
    let x = (cx + so_s * ht) - so_c * wl;
    let y = (cy - so_c * ht) - so_s * wl;
    let mut bottom = c.box_bottom_height_padding * h;
    if bottom > 8.0 {
        bottom = 8.0;
    }
    if bottom < 1.0 {
        bottom = 1.0;
    }
    let hh = (((h as f64) * 0.5 + (ht as f64)) + (bottom as f64)) as f32;
    b.w = ((w + pad).round_ties_even() as i64) as f32;
    b.x = (x.round_ties_even() as i64) as f32;
    b.y = (y.round_ties_even() as i64) as f32;
    b.h = (hh.round_ties_even() as i64) as f32;
    m.box_ = b;
    m.left_padding = left;
    m.right_padding = pad - left;
    if !m.curved {
        return;
    }
    let t = m.thickness;
    let mut ct = c.box_top_height_padding * t;
    if ct > 8.0 {
        ct = 8.0;
    }
    let mut cb = c.box_bottom_height_padding * t;
    if cb > 8.0 {
        cb = 8.0;
    }
    if cb < 1.0 {
        cb = 1.0;
    }
    m.thickness = t + (ct + cb);
    let n = m.top.len();
    if n < 2 {
        return;
    }
    let mut cw = c.box_width_padding * t;
    if cw > 16.0 {
        cw = 16.0;
    }
    if cw < 4.0 {
        cw = 4.0;
    }
    let dir = |a: (f32, f32), b: (f32, f32)| -> (f32, f32, f32) {
        let dx = a.0 - b.0;
        let dy = a.1 - b.1;
        let l = dx * dx + dy * dy;
        let r = l.sqrt();
        (dx, dy, if l == 0.0 { r } else { 1.0 / r })
    };
    let t0 = dir(m.top[0], m.top[1]);
    let tn = dir(m.top[n - 1], m.top[n - 2]);
    let b0 = dir(m.bottom[0], m.bottom[1]);
    let bn = dir(m.bottom[n - 1], m.bottom[n - 2]);
    let cl = c.box_width_padding_left_portion * cw;
    let cr = cw - cl;
    let move_pt = |p: &mut (f32, f32), d: (f32, f32, f32), len: f32| {
        p.0 += (d.0 * d.2) * len;
        p.1 += (d.1 * d.2) * len;
    };
    move_pt(&mut m.top[0], t0, cl);
    move_pt(&mut m.top[n - 1], tn, cr);
    move_pt(&mut m.bottom[0], b0, cl);
    move_pt(&mut m.bottom[n - 1], bn, cr);
}

fn line_paragraph(l1: &[Level1Box], m: &MergedLine) -> i32 {
    let mut v: Vec<(i32, f32)> = m
        .l1
        .iter()
        .map(|&i| (l1[i].paragraph, l1[i].box_.w * l1[i].box_.h))
        .collect();
    libcxx_sort(&mut v, |a, b| a.0 < b.0);
    let mut best = -1i32;
    let mut vbest = -1.0f32;
    let mut run = 0.0f32;
    for k in 0..v.len() {
        let acc = run + v[k].1;
        if k + 1 < v.len() && v[k].0 == v[k + 1].0 {
            run = acc;
        } else {
            run = 0.0;
            if acc > vbest {
                best = v[k].0;
                vbest = acc;
            }
        }
    }
    best
}

// MARK: - TextDetector

pub struct TextDetector {
    pub config: DetectorConfig,
    model: Interpreter,
}

impl TextDetector {
    pub fn new(resources: &Resources) -> Result<Self> {
        let config = DetectorConfig::load(resources)?;
        let path = resources.path(MODEL_PATH);
        let outputs = resources.output_names(&path)?;
        let model = Interpreter::new(&path, outputs, true)?;
        Ok(Self { config, model })
    }

    pub fn detect(&mut self, gray: &GrayImage) -> Result<(PageLayout, Vec<PyramidLevel>)> {
        let w = gray.width;
        let h = gray.height;
        ensure!(
            (1..32768).contains(&w) && (1..32768).contains(&h),
            "The image is too large"
        );
        let mut out = PageLayout {
            width: w as i32,
            height: h as i32,
            entities: Vec::new(),
        };
        let levels = build_pyramid(&self.config, gray);
        let num_levels = levels.len();

        let mut input_level = Vec::new();
        for k in 0..num_levels {
            if self.config.packing_sequence[k] != 0
                || self.config.center_box_packing_sequence[k] != 0
            {
                input_level.push(k);
            }
        }
        ensure!(
            input_level.len() == self.config.input_names.len(),
            "Unexpected detector config"
        );
        let padded = |x: usize| (((x + 31) / 32).max(1) * 32) as i32;
        let shapes: Vec<Vec<i32>> = input_level
            .iter()
            .map(|&k| {
                let (ih, iw) = levels[k]
                    .image
                    .as_ref()
                    .map(|im| (im.height, im.width))
                    .unwrap_or((0, 0));
                vec![1, padded(ih), padded(iw), 1]
            })
            .collect();

        let outputs = self.model.run(&shapes, |k, dst| {
            let Some(ref p) = levels[input_level[k]].image else {
                return;
            };
            let stride = shapes[k][2] as usize;
            for y in 0..p.height {
                let s = y * p.width;
                let d = y * stride;
                dst[d..d + p.width].copy_from_slice(&p.data[s..s + p.width]);
            }
        })?;

        let mut all = Vec::new();
        let mut vlists = Vec::new();
        let mut head = 0usize;
        for pass in 0..2 {
            let seq = if pass == 0 {
                &self.config.packing_sequence
            } else {
                &self.config.center_box_packing_sequence
            };
            let mut local = 0usize;
            for k in 0..num_levels {
                for _ in 0..seq[k] {
                    let cur_head = head;
                    let cur_local = local;
                    head += 1;
                    local += 1;
                    if levels[k].image.is_none() {
                        continue;
                    }
                    let name = &self.config.output_names[cur_head];
                    let Some(t) = outputs.get(name) else {
                        bail!("The detector has no output {}", name);
                    };
                    ensure!(t.shape.len() == 4, "The detector has no output {}", name);
                    let th = t.shape[1];
                    let tw = t.shape[2];
                    let mut boxes = heatmap_to_raw_boxes(
                        t.as_f32(),
                        th,
                        tw,
                        cur_local,
                        &self.config,
                    );
                    let inv = 1.0 / levels[k].scale;
                    for b in &mut boxes {
                        b.x *= inv;
                        b.y *= inv;
                        b.w *= inv;
                        b.h *= inv;
                        for q in &mut b.pts {
                            *q *= inv;
                        }
                        b.cx *= inv;
                        b.cy *= inv;
                    }
                    if pass == 0 {
                        all.extend(boxes);
                    } else {
                        vlists.push(boxes);
                    }
                }
            }
        }
        drop(outputs);

        let paragraphs = paragraph_nms(&vlists);
        let mut l1 = level1_boxes(&self.config.level1, &all);
        assign_paragraphs(&paragraphs, &mut l1);
        let mut lines = construct_lines(&self.config.merge, &all, &mut l1);

        let mut paragraph_entity: HashMap<i32, usize> = HashMap::new();
        for m in &mut lines {
            pad_line(&self.config, m);
            m.paragraph = line_paragraph(&l1, m);
            let line_index = out.entities.len();
            out.entities.push(Entity::default());
            let parent = if m.paragraph != -1
                && let Some(&p) = paragraph_entity.get(&m.paragraph)
            {
                p
            } else {
                let p = out.entities.len();
                out.entities.push(Entity {
                    entity_type: EntityType::Paragraph,
                    ..Default::default()
                });
                if m.paragraph != -1 {
                    paragraph_entity.insert(m.paragraph, p);
                }
                p
            };
            let mut box_ = RotatedBox {
                left: m.box_.x as i32,
                top: m.box_.y as i32,
                width: (m.box_.w.round_ties_even() as i64) as i32,
                height: (m.box_.h.round_ties_even() as i64) as i32,
                angle: m.box_.angle,
                curve: None,
            };
            let mut curve = if m.curved {
                let mut cv = Curve {
                    points: Vec::new(),
                    thickness: m.thickness as f64,
                    top_to_bottom: None,
                };
                for k in 0..m.top.len().min(m.bottom.len()) {
                    let x = (m.top[k].0 + m.bottom[k].0) * 0.5;
                    let y = (m.top[k].1 + m.bottom[k].1) * 0.5;
                    if k > 0
                        && let Some(&(lx, ly)) = cv.points.last()
                        && (lx as f32) == x
                        && (ly as f32) == y
                    {
                        continue;
                    }
                    cv.points.push((x as f64, y as f64));
                }
                Some(cv)
            } else {
                None
            };
            let image_scale = crop_detection(&levels, w as i32, h as i32, &mut box_, &mut curve);
            let mut e = Entity {
                entity_type: EntityType::Line,
                parent: parent as i32,
                detection_confidence: Some(m.avg_score),
                ..Default::default()
            };
            let mut e_box = box_.clone();
            if let Some(mut cv) = curve.clone()
                && cv.points.len() >= 2
            {
                cv.top_to_bottom = Some(false);
                e_box.curve = Some(cv);
            }
            e.box_ = Some(e_box);
            let mut d_box = box_;
            d_box.curve = curve;
            e.detection = Some(DetectionInfo {
                detection_box: d_box,
                detection_image_scale: image_scale,
                average_raw_detections_height: m.avg_height,
                variance_raw_detections_height: 0.0,
                detection_nms_score: m.avg_score,
                num_raw_boxes: m.count as i32,
                sum_raw_boxes_scores: m.avg_score * m.count as f32,
                left_padding: m.left_padding,
                right_padding: m.right_padding,
                garbage_prob: None,
                fallback_upscaling: false,
            });
            out.entities[line_index] = e;
        }
        Ok((out, levels))
    }
}
