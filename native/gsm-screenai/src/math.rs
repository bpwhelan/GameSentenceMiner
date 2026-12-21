use std::collections::HashMap;

// Core 2D geometry types replacing CoreGraphics CGPoint / CGSize / CGRect.

#[derive(Clone, Copy, Default, PartialEq, Debug)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

impl Point {
    #[inline]
    pub const fn new(x: f64, y: f64) -> Self {
        Self { x, y }
    }
}

#[derive(Clone, Copy, Default, PartialEq, Debug)]
pub struct Size {
    pub width: f64,
    pub height: f64,
}

impl Size {
    #[inline]
    pub const fn new(width: f64, height: f64) -> Self {
        Self { width, height }
    }
}

#[derive(Clone, Copy, Default, PartialEq, Debug)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Rect {
    pub const ZERO: Self = Self {
        x: 0.0,
        y: 0.0,
        width: 0.0,
        height: 0.0,
    };

    #[inline]
    pub const fn new(x: f64, y: f64, width: f64, height: f64) -> Self {
        Self {
            x,
            y,
            width,
            height,
        }
    }

    #[inline]
    pub fn min_x(self) -> f64 {
        self.x.min(self.x + self.width)
    }
    #[inline]
    pub fn max_x(self) -> f64 {
        self.x.max(self.x + self.width)
    }
    #[inline]
    pub fn mid_x(self) -> f64 {
        self.min_x() + self.width.abs() * 0.5
    }
    #[inline]
    pub fn min_y(self) -> f64 {
        self.y.min(self.y + self.height)
    }
    #[inline]
    pub fn max_y(self) -> f64 {
        self.y.max(self.y + self.height)
    }
    #[inline]
    pub fn mid_y(self) -> f64 {
        self.min_y() + self.height.abs() * 0.5
    }

    #[inline]
    pub fn is_empty(self) -> bool {
        self.width <= 0.0 || self.height <= 0.0 || self.x.is_nan() || self.y.is_nan()
    }

    #[inline]
    pub fn intersection(self, other: Rect) -> Rect {
        if self.is_empty() || other.is_empty() {
            return Rect::ZERO;
        }
        let x1 = self.min_x().max(other.min_x());
        let y1 = self.min_y().max(other.min_y());
        let x2 = self.max_x().min(other.max_x());
        let y2 = self.max_y().min(other.max_y());
        if x2 <= x1 || y2 <= y1 {
            Rect::ZERO
        } else {
            Rect::new(x1, y1, x2 - x1, y2 - y1)
        }
    }

    #[inline]
    pub fn union(self, other: Rect) -> Rect {
        if self.is_empty() {
            return other;
        }
        if other.is_empty() {
            return self;
        }
        let x1 = self.min_x().min(other.min_x());
        let y1 = self.min_y().min(other.min_y());
        let x2 = self.max_x().max(other.max_x());
        let y2 = self.max_y().max(other.max_y());
        Rect::new(x1, y1, x2 - x1, y2 - y1)
    }
}

// MARK: - EigenMath

/// std::max / std::min (the first argument wins ties and NaN comparisons).
#[inline(always)]
pub fn cmax<T: PartialOrd>(a: T, b: T) -> T {
    if a < b { b } else { a }
}

#[inline(always)]
pub fn cmin<T: PartialOrd>(a: T, b: T) -> T {
    if b < a { b } else { a }
}

#[inline(always)]
pub fn fma_f32(a: f32, b: f32, c: f32) -> f32 {
    a.mul_add(b, c)
}

/// One lane of Eigen's NEON pexp<Packet4f> (with fused multiply-adds).
pub fn eigen_pexp(x0: f32) -> f32 {
    let x = cmin(cmax(x0, f32::from_bits(0xC2D0_0000)), f32::from_bits(0x42B1_722D));
    let t = x * f32::from_bits(0x3FB8_AA3B);
    let m = t.round_ties_even();
    let mut r = fma_f32(f32::from_bits(0xBF31_8000), m, x);
    r = fma_f32(f32::from_bits(0x395E_8083), m, r);
    let r2 = r * r;
    let a = fma_f32(f32::from_bits(0x3AB4_2872), r2, f32::from_bits(0x3D2A_ADCC));
    let b = fma_f32(f32::from_bits(0x3C09_1DE6), r2, f32::from_bits(0x3E2A_AA47));
    let mut c = fma_f32(a, r2, f32::from_bits(0x3EFF_FFFC));
    let low = r + 1.0;
    c = fma_f32(b, r, c);
    let y = fma_f32(c, r2, low);
    let e = ((m as i32).wrapping_add(254)) as u32;
    let h = e >> 1;
    let out = (y * f32::from_bits(h << 23)) * f32::from_bits(e.wrapping_sub(h) << 23);
    cmax(out, x0)
}

/// Eigen's inner-most SumReducer over exp(x): packets of 4 (pexp, pairwise reduction), then scalar expf tail.
pub fn eigen_sum_exp(x: &[f32]) -> f32 {
    let n = x.len();
    let vec = (n / 4) * 4;
    let mut p = [0.0f32; 4];
    for i in (0..vec).step_by(4) {
        for k in 0..4 {
            p[k] += eigen_pexp(x[i + k]);
        }
    }
    let mut s = 0.0f32;
    for &v in &x[vec..n] {
        s += v.exp();
    }
    s + ((p[0] + p[1]) + (p[2] + p[3]))
}

/// Eigen redux<scalar_sum_op> over a 16-byte aligned float vector (NEON, four packet accumulators).
pub fn eigen_sum(v: &[f32]) -> f32 {
    let n = v.len();
    let aligned = n & !3;
    if aligned == 0 {
        let mut res = v[0];
        for &val in &v[1..n] {
            res += val;
        }
        return res;
    }
    #[inline(always)]
    fn load(v: &[f32], i: usize) -> [f32; 4] {
        [v[i], v[i + 1], v[i + 2], v[i + 3]]
    }
    #[inline(always)]
    fn add(a: [f32; 4], b: [f32; 4]) -> [f32; 4] {
        [a[0] + b[0], a[1] + b[1], a[2] + b[2], a[3] + b[3]]
    }
    let mut r0 = load(v, 0);
    let blocks = n & !15;
    if blocks != 0 {
        let mut r1 = load(v, 4);
        let mut r2 = load(v, 8);
        let mut r3 = load(v, 12);
        for i in (16..blocks).step_by(16) {
            r0 = add(r0, load(v, i));
            r1 = add(r1, load(v, i + 4));
            r2 = add(r2, load(v, i + 8));
            r3 = add(r3, load(v, i + 12));
        }
        let rest = n & 0xC;
        if rest != 0 {
            r0 = add(r0, load(v, blocks));
            if rest >= 8 {
                r1 = add(r1, load(v, blocks + 4));
            }
            if rest == 12 {
                r2 = add(r2, load(v, blocks + 8));
            }
        }
        r0 = add(add(r3, r2), add(r1, r0));
    } else {
        if aligned >= 5 {
            r0 = add(r0, load(v, 4));
        }
        if aligned >= 9 {
            r0 = add(r0, load(v, 8));
        }
    }
    let mut res = (r0[0] + r0[1]) + (r0[2] + r0[3]);
    for &val in &v[aligned..n] {
        res += val;
    }
    res
}

#[inline(always)]
pub fn sin_cos_f32(x: f32) -> (f32, f32) {
    x.sin_cos()
}

#[inline(always)]
pub fn sin_cos_f64(x: f64) -> (f64, f64) {
    x.sin_cos()
}

// MARK: - BoxOverlap

pub const DEG_TO_RAD: f32 = f32::from_bits(0x3C8E_FA35); // 0.017453292

#[derive(Clone, Copy, Default, Debug)]
pub struct RBox {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    pub angle: f32,
}

impl RBox {
    #[inline]
    pub const fn new(x: f32, y: f32, w: f32, h: f32, angle: f32) -> Self {
        Self { x, y, w, h, angle }
    }
}

#[derive(Clone, Copy)]
struct ORect {
    l: f32,
    t: f32,
    w: f32,
    h: f32,
    c: f32,
    s: f32,
}

impl ORect {
    #[inline]
    fn is_axis_aligned(&self) -> bool {
        self.c == 1.0 && self.s == 0.0
    }

    fn from_rbox(b: RBox) -> Self {
        let (s, c) = sin_cos_f32(b.angle * DEG_TO_RAD);
        Self {
            l: b.x,
            t: b.y,
            w: b.w,
            h: b.h,
            c,
            s,
        }
    }
}

/// (-180, 180].
#[inline]
pub fn normalize_angle(mut a: f32) -> f32 {
    while a <= -180.0 {
        a += 360.0;
    }
    while a > 180.0 {
        a -= 360.0;
    }
    a
}

fn intersect_axis_aligned_non_axis_aligned(a: ORect, b: ORect) -> f32 {
    // Clipping a 4-vertex convex quad against 4 axis-aligned half-planes yields at most 8 vertices.
    const MAX_VERTS: usize = 12;
    let mut buf_a = [(0.0f32, 0.0f32); MAX_VERTS];
    let mut buf_b = [(0.0f32, 0.0f32); MAX_VERTS];
    if b.is_axis_aligned() {
        let r = b.w + b.l;
        let bt = b.t + b.h;
        buf_a[0] = (b.l, b.t);
        buf_a[1] = (r, b.t);
        buf_a[2] = (r, bt);
        buf_a[3] = (b.l, bt);
    } else {
        let x1 = b.l + (b.w * b.c);
        let y1 = b.t + (b.w * b.s);
        let ch = b.c * b.h;
        let sh = b.s * b.h;
        buf_a[0] = (b.l, b.t);
        buf_a[1] = (x1, y1);
        buf_a[2] = (x1 - sh, y1 + ch);
        buf_a[3] = (b.l - sh, b.t + ch);
    }

    #[inline]
    fn clip_h(src: &[(f32, f32)], dst: &mut [(f32, f32); MAX_VERTS], v: f32, ge: bool) -> usize {
        let mut out = 0usize;
        let n = src.len();
        for i in 0..n {
            let p = src[i];
            let q = src[if i + 1 == n { 0 } else { i + 1 }];
            let pin = if ge { p.1 >= v } else { p.1 <= v };
            let cross = if pin {
                if ge { q.1 < v } else { q.1 > v }
            } else if ge {
                q.1 > v
            } else {
                q.1 < v
            };
            if pin {
                dst[out] = p;
                out += 1;
            }
            if cross {
                dst[out] = (p.0 + (((v - p.1) * (q.0 - p.0)) / (q.1 - p.1)), v);
                out += 1;
            }
        }
        out
    }

    #[inline]
    fn clip_v(src: &[(f32, f32)], dst: &mut [(f32, f32); MAX_VERTS], v: f32, ge: bool) -> usize {
        let mut out = 0usize;
        let n = src.len();
        for i in 0..n {
            let p = src[i];
            let q = src[if i + 1 == n { 0 } else { i + 1 }];
            let pin = if ge { p.0 >= v } else { p.0 <= v };
            let cross = if pin {
                if ge { q.0 < v } else { q.0 > v }
            } else if ge {
                q.0 > v
            } else {
                q.0 < v
            };
            if pin {
                dst[out] = p;
                out += 1;
            }
            if cross {
                dst[out] = (v, p.1 + (((v - p.0) * (q.1 - p.1)) / (q.0 - p.0)));
                out += 1;
            }
        }
        out
    }

    let n = clip_h(&buf_a[..4], &mut buf_b, a.t, true);
    if n < 3 {
        return 0.0;
    }
    let n = clip_v(&buf_b[..n], &mut buf_a, a.l + a.w, false);
    if n < 3 {
        return 0.0;
    }
    let n = clip_h(&buf_a[..n], &mut buf_b, a.t + a.h, false);
    if n < 3 {
        return 0.0;
    }
    let n = clip_v(&buf_b[..n], &mut buf_a, a.l, true);
    if n < 3 {
        return 0.0;
    }
    let mut sum = 0.0f32;
    for i in 0..n - 1 {
        sum += (buf_a[i].0 * buf_a[i + 1].1) - (buf_a[i].1 * buf_a[i + 1].0);
    }
    ((sum + ((buf_a[n - 1].0 * buf_a[0].1) - (buf_a[n - 1].1 * buf_a[0].0))) * 0.5).abs()
}

fn rect_overlap_area(a: ORect, b: ORect) -> f32 {
    if a.is_axis_aligned() && b.is_axis_aligned() {
        let l = if b.l > a.l { b.l } else { a.l };
        let t = if b.t > a.t { b.t } else { a.t };
        let mut r = a.l + a.w;
        let mut bt = a.t + a.h;
        let br = b.l + b.w;
        let bb = b.t + b.h;
        if r > br {
            r = br;
        }
        if bt > bb {
            bt = bb;
        }
        let mut w = r - l;
        let mut h = bt - t;
        if w < 0.0 {
            w = 0.0;
        }
        if h < 0.0 {
            h = 0.0;
        }
        return w * h;
    }
    if a.is_axis_aligned() {
        return intersect_axis_aligned_non_axis_aligned(a, b);
    }
    if b.is_axis_aligned() {
        return intersect_axis_aligned_non_axis_aligned(b, a);
    }
    let c = a.c;
    let s = a.s;
    let ra = ORect {
        l: (c * a.l) + (s * a.t),
        t: (c * a.t) - (s * a.l),
        w: a.w,
        h: a.h,
        c: 1.0,
        s: 0.0,
    };
    let rb = ORect {
        l: (c * b.l) + (s * b.t),
        t: (c * b.t) - (s * b.l),
        w: b.w,
        h: b.h,
        c: (c * b.c) + (s * b.s),
        s: (c * b.s) - (s * b.c),
    };
    intersect_axis_aligned_non_axis_aligned(ra, rb)
}

pub fn axis_aligned_overlap_area(a: RBox, b: RBox) -> f32 {
    let l = if a.x >= b.x { a.x } else { b.x };
    let mut r = a.x + a.w;
    if b.x + b.w < r {
        r = b.x + b.w;
    }
    let w = r - l;
    if !(w >= 0.0) {
        return 0.0;
    }
    let t = if a.y >= b.y { a.y } else { b.y };
    let mut bt = a.y + a.h;
    if b.y + b.h < bt {
        bt = b.y + b.h;
    }
    let h = bt - t;
    if h < 0.0 { 0.0 } else { w * h }
}

pub fn box_overlap_area(a: RBox, b: RBox) -> f32 {
    if a.angle == 0.0 && b.angle == 0.0 {
        return axis_aligned_overlap_area(a, b);
    }
    rect_overlap_area(ORect::from_rbox(a), ORect::from_rbox(b))
}

pub fn aligned_box(b: RBox) -> RBox {
    if normalize_angle(b.angle) == 0.0 {
        return RBox::new(b.x, b.y, b.w, b.h, 0.0);
    }
    let (s, c) = sin_cos_f32(b.angle * DEG_TO_RAD);
    let sh = s * b.h;
    let ch = c * b.h;
    let x1 = b.x + (c * b.w);
    let y1 = b.y + (s * b.w);
    let p = [(b.x, b.y), (x1, y1), (x1 - sh, y1 + ch), (b.x - sh, b.y + ch)];
    let mut mn = p[0];
    let mut mx = p[0];
    for &(px, py) in &p[1..] {
        if mn.0 > px {
            mn.0 = px;
        }
        if mn.1 > py {
            mn.1 = py;
        }
        if px > mx.0 {
            mx.0 = px;
        }
        if py > mx.1 {
            mx.1 = py;
        }
    }
    RBox::new(mn.0, mn.1, mx.0 - mn.0, mx.1 - mn.1, 0.0)
}

#[derive(Clone, Copy, Default, Debug)]
pub struct OverlapInfo {
    pub iou: f32,
    pub over_first: f32,
    pub over_second: f32,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub struct IndexPair {
    pub a: usize,
    pub b: usize,
}

pub fn compute_overlaps(boxes: &[RBox], split: Option<usize>) -> HashMap<IndexPair, OverlapInfo> {
    let mut m = HashMap::new();
    let n = boxes.len();
    let aligned: Vec<RBox> = boxes.iter().copied().map(aligned_box).collect();
    let candidate = |i: usize, j: usize| -> bool {
        let p = aligned[i];
        let q = aligned[j];
        if !(p.w > 0.0 && p.h > 0.0 && q.w > 0.0 && q.h > 0.0) {
            return false;
        }
        let l = if p.x >= q.x { p.x } else { q.x };
        let mut r = p.x + p.w;
        if q.x + q.w < r {
            r = q.x + q.w;
        }
        let w = r - l;
        if !(w >= 0.0) {
            return false;
        }
        let t = if p.y >= q.y { p.y } else { q.y };
        let mut bt = p.y + p.h;
        if q.y + q.h < bt {
            bt = q.y + q.h;
        }
        let h = bt - t;
        h >= 0.0 && w * h != 0.0
    };

    for a in 0..n {
        if let Some(sp) = split
            && a >= sp
        {
            break;
        }
        let start_b = match split {
            Some(sp) => (a + 1).max(sp),
            None => a + 1,
        };
        for b in start_b..n {
            if !candidate(a, b) {
                continue;
            }
            let ba = boxes[a];
            let bb = boxes[b];
            let inter = box_overlap_area(ba, bb);
            if inter == 0.0 {
                continue;
            }
            let aa = ba.w * ba.h;
            let ab = bb.w * bb.h;
            let iou = inter / ((aa + ab) - inter);
            m.insert(
                IndexPair { a, b },
                OverlapInfo {
                    iou,
                    over_first: inter / aa,
                    over_second: inter / ab,
                },
            );
            m.insert(
                IndexPair { a: b, b: a },
                OverlapInfo {
                    iou,
                    over_first: inter / ab,
                    over_second: inter / aa,
                },
            );
        }
    }
    m
}

// MARK: - libc++ std::sort / std::push_heap / std::pop_heap / std::stable_sort

pub fn libcxx_sort<T, F>(slice: &mut [T], mut cmp: F)
where
    F: FnMut(&T, &T) -> bool,
{
    let mut n = slice.len();
    let mut log2 = 0usize;
    while n > 1 {
        n >>= 1;
        log2 += 1;
    }
    let mut s = LibcxxSorter { a: slice, c: &mut cmp };
    let len = s.a.len();
    s.introsort(0, len, 2 * log2, true);
}

pub fn stable_sort<T, F>(slice: &mut [T], mut cmp: F)
where
    F: FnMut(&T, &T) -> bool,
{
    slice.sort_by(|a, b| {
        if cmp(a, b) {
            std::cmp::Ordering::Less
        } else if cmp(b, a) {
            std::cmp::Ordering::Greater
        } else {
            std::cmp::Ordering::Equal
        }
    });
}

struct LibcxxSorter<'a, T, F> {
    a: &'a mut [T],
    c: &'a mut F,
}

impl<T, F: FnMut(&T, &T) -> bool> LibcxxSorter<'_, T, F> {
    #[inline(always)]
    fn less(&mut self, i: usize, j: usize) -> bool {
        (self.c)(&self.a[i], &self.a[j])
    }

    #[inline(always)]
    fn swap_at(&mut self, i: usize, j: usize) {
        self.a.swap(i, j);
    }

    fn sort3(&mut self, x: usize, y: usize, z: usize) -> bool {
        if !self.less(y, x) {
            if !self.less(z, y) {
                return false;
            }
            self.swap_at(y, z);
            if self.less(y, x) {
                self.swap_at(x, y);
            }
            return true;
        }
        if self.less(z, y) {
            self.swap_at(x, z);
            return true;
        }
        self.swap_at(x, y);
        if self.less(z, y) {
            self.swap_at(y, z);
        }
        true
    }

    fn sort4(&mut self, x1: usize, x2: usize, x3: usize, x4: usize) {
        self.sort3(x1, x2, x3);
        if self.less(x4, x3) {
            self.swap_at(x3, x4);
            if self.less(x3, x2) {
                self.swap_at(x2, x3);
                if self.less(x2, x1) {
                    self.swap_at(x1, x2);
                }
            }
        }
    }

    fn sort5(&mut self, x1: usize, x2: usize, x3: usize, x4: usize, x5: usize) {
        self.sort4(x1, x2, x3, x4);
        if self.less(x5, x4) {
            self.swap_at(x4, x5);
            if self.less(x4, x3) {
                self.swap_at(x3, x4);
                if self.less(x3, x2) {
                    self.swap_at(x2, x3);
                    if self.less(x2, x1) {
                        self.swap_at(x1, x2);
                    }
                }
            }
        }
    }

    fn insertion_sort(&mut self, first: usize, last: usize, guarded: bool) {
        if first == last {
            return;
        }
        let mut i = first + 1;
        while i != last {
            let mut j = i;
            while (!guarded || j > first) && self.less(j, j - 1) {
                self.swap_at(j, j - 1);
                j -= 1;
            }
            i += 1;
        }
    }

    fn insertion_sort_incomplete(&mut self, first: usize, last: usize) -> bool {
        match last - first {
            0 | 1 => return true,
            2 => {
                if self.less(last - 1, first) {
                    self.swap_at(first, last - 1);
                }
                return true;
            }
            3 => {
                self.sort3(first, first + 1, last - 1);
                return true;
            }
            4 => {
                self.sort4(first, first + 1, first + 2, last - 1);
                return true;
            }
            5 => {
                self.sort5(first, first + 1, first + 2, first + 3, last - 1);
                return true;
            }
            _ => {}
        }
        let mut j = first + 2;
        self.sort3(first, first + 1, j);
        let limit = 8;
        let mut count = 0;
        let mut i = j + 1;
        while i != last {
            if self.less(i, j) {
                let mut cur = i;
                while cur > first && self.less(cur, cur - 1) {
                    self.swap_at(cur, cur - 1);
                    cur -= 1;
                }
                count += 1;
                if count == limit {
                    return i + 1 == last;
                }
            }
            j = i;
            i += 1;
        }
        true
    }

    fn partition_with_equals_on_right(&mut self, begin: usize, end: usize) -> (usize, bool) {
        let mut first = begin;
        let mut last = end;
        // Pivot stays at `begin` until final placement.
        loop {
            first += 1;
            if !self.less(first, begin) {
                break;
            }
        }
        if begin == first - 1 {
            while first < last {
                last -= 1;
                if self.less(last, begin) {
                    break;
                }
            }
        } else {
            loop {
                last -= 1;
                if self.less(last, begin) {
                    break;
                }
            }
        }
        let already_partitioned = first >= last;
        while first < last {
            self.swap_at(first, last);
            loop {
                first += 1;
                if !self.less(first, begin) {
                    break;
                }
            }
            loop {
                last -= 1;
                if self.less(last, begin) {
                    break;
                }
            }
        }
        let pivot_pos = first - 1;
        if begin != pivot_pos {
            self.swap_at(begin, pivot_pos);
        }
        (pivot_pos, already_partitioned)
    }

    fn partition_with_equals_on_left(&mut self, begin: usize, end: usize) -> usize {
        let mut first = begin;
        let mut last = end;
        if self.less(begin, last - 1) {
            loop {
                first += 1;
                if self.less(begin, first) {
                    break;
                }
            }
        } else {
            first += 1;
            while first < last && !self.less(begin, first) {
                first += 1;
            }
        }
        if first < last {
            loop {
                last -= 1;
                if !self.less(begin, last) {
                    break;
                }
            }
        }
        while first < last {
            self.swap_at(first, last);
            loop {
                first += 1;
                if self.less(begin, first) {
                    break;
                }
            }
            loop {
                last -= 1;
                if !self.less(begin, last) {
                    break;
                }
            }
        }
        let pivot_pos = first - 1;
        if begin != pivot_pos {
            self.swap_at(begin, pivot_pos);
        }
        first
    }

    fn sift_down(&mut self, first: usize, len: usize, mut start: usize) {
        let mut child = start - first;
        if len < 2 || (len - 2) / 2 < child {
            return;
        }
        child = 2 * child + 1;
        let mut ci = first + child;
        if child + 1 < len && self.less(ci, ci + 1) {
            ci += 1;
            child += 1;
        }
        if self.less(ci, start) {
            return;
        }
        loop {
            self.swap_at(start, ci);
            start = ci;
            if (len - 2) / 2 < child {
                break;
            }
            child = 2 * child + 1;
            ci = first + child;
            if child + 1 < len && self.less(ci, ci + 1) {
                ci += 1;
                child += 1;
            }
            if self.less(ci, start) {
                break;
            }
        }
    }

    /// Moves `a[first]` down along the max-child path, leaving the original `a[first]` at the returned leaf `hole`.
    fn floyd_sift_down(&mut self, first: usize, len: usize) -> usize {
        let mut hole = first;
        let mut ci = first;
        let mut child = 0;
        loop {
            ci += child + 1;
            child = 2 * child + 1;
            if child + 1 < len && self.less(ci, ci + 1) {
                ci += 1;
                child += 1;
            }
            self.swap_at(hole, ci);
            hole = ci;
            if child > (len - 2) / 2 {
                return hole;
            }
        }
    }

    fn sift_up(&mut self, first: usize, mut last: usize, mut len: usize) {
        if len > 1 {
            len = (len - 2) / 2;
            let mut ptr = first + len;
            last -= 1;
            if self.less(ptr, last) {
                loop {
                    self.swap_at(last, ptr);
                    last = ptr;
                    if len == 0 {
                        break;
                    }
                    len = (len - 1) / 2;
                    ptr = first + len;
                    if !self.less(ptr, last) {
                        break;
                    }
                }
            }
        }
    }

    fn heap_sort(&mut self, first: usize, mut last: usize) {
        let n = last - first;
        if n == 0 {
            return;
        }
        if n > 1 {
            for start in (0..=(n - 2) / 2).rev() {
                self.sift_down(first, n, first + start);
            }
        }
        let mut m = n;
        while m > 1 {
            let hole = self.floyd_sift_down(first, m);
            let back = last - 1;
            if hole != back {
                self.swap_at(hole, back);
                self.sift_up(first, hole + 1, hole + 1 - first);
            }
            last -= 1;
            m -= 1;
        }
    }

    fn introsort(
        &mut self,
        mut first: usize,
        mut last: usize,
        mut depth: usize,
        mut leftmost: bool,
    ) {
        const LIMIT: usize = 24;
        const NINTHER_THRESHOLD: usize = 128;
        loop {
            let len = last - first;
            match len {
                0 | 1 => return,
                2 => {
                    if self.less(last - 1, first) {
                        self.swap_at(first, last - 1);
                    }
                    return;
                }
                3 => {
                    self.sort3(first, first + 1, last - 1);
                    return;
                }
                4 => {
                    self.sort4(first, first + 1, first + 2, last - 1);
                    return;
                }
                5 => {
                    self.sort5(first, first + 1, first + 2, first + 3, last - 1);
                    return;
                }
                _ => {}
            }
            if len < LIMIT {
                self.insertion_sort(first, last, leftmost);
                return;
            }
            if depth == 0 {
                self.heap_sort(first, last);
                return;
            }
            depth -= 1;
            let half = len / 2;
            if len > NINTHER_THRESHOLD {
                self.sort3(first, first + half, last - 1);
                self.sort3(first + 1, first + (half - 1), last - 2);
                self.sort3(first + 2, first + (half + 1), last - 3);
                self.sort3(first + (half - 1), first + half, first + (half + 1));
                self.swap_at(first, first + half);
            } else {
                self.sort3(first + half, first, last - 1);
            }
            if !leftmost && !self.less(first - 1, first) {
                first = self.partition_with_equals_on_left(first, last);
                continue;
            }
            let (mut i, already_partitioned) = self.partition_with_equals_on_right(first, last);
            if already_partitioned {
                let fs = self.insertion_sort_incomplete(first, i);
                if self.insertion_sort_incomplete(i + 1, last) {
                    if fs {
                        return;
                    }
                    last = i;
                    continue;
                }
                if fs {
                    i += 1;
                    first = i;
                    continue;
                }
            }
            self.introsort(first, i, depth, leftmost);
            leftmost = false;
            i += 1;
            first = i;
        }
    }
}
