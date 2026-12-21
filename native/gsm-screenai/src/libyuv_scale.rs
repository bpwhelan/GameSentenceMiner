use crate::image::GrayImage;

// libyuv::ScalePlane (8-bit, one channel), bit for bit: the code paths reachable for positive
// sizes, with the arithmetic of libyuv's C row kernels (which its NEON kernels match).

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(i32)]
pub enum FilterMode {
    None = 0,
    Linear = 1,
    Bilinear = 2,
    Box = 3,
}

#[inline(always)]
fn wrap(v: i64) -> i64 {
    (v as i32) as i64
}

#[inline(always)]
fn fixed_div(num: i64, div: i64) -> i64 {
    (((num << 16) / div) as i32) as i64
}

#[inline(always)]
fn fixed_div1(num: i64, div: i64) -> i64 {
    ((((num << 16) - 0x0001_0001) / (div - 1)) as i32) as i64
}

#[inline(always)]
fn center_start(d: i64) -> i64 {
    if d >= 0 {
        (d >> 1) - 0x8000
    } else {
        0x8000 - ((-d) >> 1)
    }
}

#[inline(always)]
fn min1(v: i64) -> i64 {
    if v < 1 { 1 } else { v }
}

fn filter_reduce(sw: usize, sh: usize, dw: usize, dh: usize, mut f: FilterMode) -> FilterMode {
    if f == FilterMode::Box && (dw * 2 >= sw || dh * 2 >= sh) {
        f = FilterMode::Bilinear;
    }
    if f == FilterMode::Bilinear {
        if sh == 1 {
            f = FilterMode::Linear;
        }
        if dh == sh || dh * 3 == sh {
            f = FilterMode::Linear;
        }
        if sw == 1 {
            f = FilterMode::None;
        }
    }
    if f == FilterMode::Linear {
        if sw == 1 {
            f = FilterMode::None;
        }
        if dw == sw || dw * 3 == sw {
            f = FilterMode::None;
        }
    }
    f
}

fn scale_slope(
    sw: usize,
    sh: usize,
    dw0: usize,
    dh0: usize,
    f: FilterMode,
) -> (i64, i64, i64, i64) {
    let sw = sw as i64;
    let sh = sh as i64;
    let mut dw = dw0 as i64;
    let mut dh = dh0 as i64;
    if dw == 1 && sw >= 32768 {
        dw = sw;
    }
    if dh == 1 && sh >= 32768 {
        dh = sh;
    }
    let mut x = 0i64;
    let mut y = 0i64;
    let mut dx = 0i64;
    let mut dy = 0i64;
    match f {
        FilterMode::Box => {
            dx = fixed_div(sw, dw);
            dy = fixed_div(sh, dh);
        }
        FilterMode::Bilinear | FilterMode::Linear => {
            if dw <= sw {
                dx = fixed_div(sw, dw);
                x = center_start(dx);
            } else if sw > 1 && dw > 1 {
                dx = fixed_div1(sw, dw);
            }
            if f == FilterMode::Linear {
                dy = fixed_div(sh, dh);
                y = dy >> 1;
            } else if dh <= sh {
                dy = fixed_div(sh, dh);
                y = center_start(dy);
            } else if sh > 1 && dh > 1 {
                dy = fixed_div1(sh, dh);
            }
        }
        FilterMode::None => {
            dx = fixed_div(sw, dw);
            dy = fixed_div(sh, dh);
            x = if dx >= 0 { dx >> 1 } else { -((-dx) >> 1) };
            y = if dy >= 0 { dy >> 1 } else { -((-dy) >> 1) };
        }
    }
    (x, y, dx, dy)
}

/// InterpolateRow_C: f in [0, 255] is the weight of r1.
#[inline]
fn interpolate_row(dst: &mut [u8], r0: &[u8], r1: &[u8], w: usize, f: i64) {
    if f == 0 {
        dst[..w].copy_from_slice(&r0[..w]);
    } else if f == 128 {
        for i in 0..w {
            dst[i] = ((r0[i] as u16).wrapping_add(r1[i] as u16).wrapping_add(1) >> 1) as u8;
        }
    } else {
        let f0 = (256 - f) as u16;
        let f1 = f as u16;
        for i in 0..w {
            dst[i] = ((r0[i] as u16)
                .wrapping_mul(f0)
                .wrapping_add((r1[i] as u16).wrapping_mul(f1))
                .wrapping_add(128)
                >> 8) as u8;
        }
    }
}

struct FilterColumns {
    index: Vec<i32>,
    fraction: Vec<i32>,
}

impl FilterColumns {
    fn new(dw: usize, x: i64, dx: i64) -> Self {
        let mut index = Vec::with_capacity(dw);
        let mut fraction = Vec::with_capacity(dw);
        let mut xx = x;
        for _ in 0..dw {
            index.push((xx >> 16) as i32);
            fraction.push((xx & 0xFFFF) as i32);
            xx += dx;
        }
        Self { index, fraction }
    }

    /// ScaleFilterCols_C; `row` holds w + 1 readable bytes (the last pixel duplicated).
    #[inline]
    fn filter(&self, dst: &mut [u8], row: &[u8]) {
        for ((d, &ix), &fr) in dst
            .iter_mut()
            .zip(self.index.iter())
            .zip(self.fraction.iter())
        {
            let xi = ix as usize;
            let a = row[xi] as i32;
            let b = row[xi + 1] as i32;
            *d = a.wrapping_add(((b.wrapping_sub(a)).wrapping_mul(fr).wrapping_add(0x8000)) >> 16)
                as u8;
        }
    }
}

struct Plane<'a> {
    data: &'a [u8],
    stride: usize,
    w: usize,
    h: usize,
}

impl<'a> Plane<'a> {
    #[inline]
    fn row(&self, y: usize) -> &'a [u8] {
        let start = y * self.stride;
        &self.data[start..start + self.w]
    }
}

fn fill_padded_row(r: &[u8], w: usize, buf: &mut Vec<u8>) {
    buf.clear();
    buf.extend_from_slice(&r[..w]);
    buf.push(r[w - 1]);
}

fn vertical(
    s: &Plane<'_>,
    dst: &mut [u8],
    ds: usize,
    dh: usize,
    y0: i64,
    dy: i64,
    f: FilterMode,
) {
    let mut y = y0;
    let max_y = if s.h > 1 {
        ((s.h as i64) << 16) - 0x10000 - if f == FilterMode::Bilinear { 1 } else { 0 }
    } else {
        0
    };
    for j in 0..dh {
        if y >= max_y {
            y = max_y;
        }
        let yi = (y >> 16) as usize;
        let yf = if f == FilterMode::Bilinear {
            (y >> 8) & 255
        } else {
            0
        };
        let r0 = s.row(yi);
        let r1 = if yf != 0 && yi + 1 < s.h {
            s.row(yi + 1)
        } else {
            r0
        };
        interpolate_row(&mut dst[j * ds..j * ds + s.w], r0, r1, s.w, yf);
        y = wrap(y + dy);
    }
}

fn down2(s: &Plane<'_>, dst: &mut [u8], ds: usize, dw: usize, dh: usize, f: FilterMode) {
    for j in 0..dh {
        let d = &mut dst[j * ds..j * ds + dw];
        let a = s.row(2 * j);
        let b = s.row(2 * j + 1);
        match f {
            FilterMode::None => {
                for i in 0..dw {
                    d[i] = b[2 * i + 1];
                }
            }
            FilterMode::Linear => {
                for i in 0..dw {
                    d[i] = ((a[2 * i] as u16)
                        .wrapping_add(a[2 * i + 1] as u16)
                        .wrapping_add(1)
                        >> 1) as u8;
                }
            }
            _ => {
                for i in 0..dw {
                    let sum = (a[2 * i] as u16)
                        .wrapping_add(a[2 * i + 1] as u16)
                        .wrapping_add(b[2 * i] as u16)
                        .wrapping_add(b[2 * i + 1] as u16)
                        .wrapping_add(2);
                    d[i] = (sum >> 2) as u8;
                }
            }
        }
    }
}

fn down4(s: &Plane<'_>, dst: &mut [u8], ds: usize, dw: usize, dh: usize, f: FilterMode) {
    for j in 0..dh {
        let d = &mut dst[j * ds..j * ds + dw];
        for i in 0..dw {
            if f == FilterMode::None {
                d[i] = s.row(4 * j + 2)[4 * i + 2];
            } else {
                let mut sum = 0usize;
                for r in 0..4 {
                    let row = s.row(4 * j + r);
                    for c in 0..4 {
                        sum += row[4 * i + c] as usize;
                    }
                }
                d[i] = ((sum + 8) >> 4) as u8;
            }
        }
    }
}

fn down34(s: &Plane<'_>, dst: &mut [u8], ds: usize, dw: usize, dh: usize, f: FilterMode) {
    let stride_f: isize = if f == FilterMode::Linear { 0 } else { 1 };
    let n = dw / 3;
    let mut ha = vec![0i32; dw];
    let mut hb = vec![0i32; dw];

    let hrow = |r: &[u8], o: &mut [i32]| {
        for k in 0..n {
            let q0 = r[4 * k] as i32;
            let q1 = r[4 * k + 1] as i32;
            let q2 = r[4 * k + 2] as i32;
            let q3 = r[4 * k + 3] as i32;
            o[3 * k] = (q0 * 3 + q1 + 2) >> 2;
            o[3 * k + 1] = (q1 + q2 + 1) >> 1;
            o[3 * k + 2] = (q2 + q3 * 3 + 2) >> 2;
        }
    };

    let pick = |d: &mut [u8], r: usize| {
        let row = s.row(r);
        for k in 0..n {
            d[3 * k] = row[4 * k];
            d[3 * k + 1] = row[4 * k + 1];
            d[3 * k + 2] = row[4 * k + 3];
        }
    };

    let k0 = |d: &mut [u8], r: usize, off: isize, ha: &mut [i32], hb: &mut [i32]| {
        if f == FilterMode::None {
            pick(d, r);
            return;
        }
        hrow(s.row(r), ha);
        hrow(s.row((r as isize + off * stride_f) as usize), hb);
        for i in 0..3 * n {
            d[i] = ((ha[i] * 3 + hb[i] + 2) >> 2) as u8;
        }
    };

    let k1 = |d: &mut [u8], r: usize, off: isize, ha: &mut [i32], hb: &mut [i32]| {
        if f == FilterMode::None {
            pick(d, r);
            return;
        }
        hrow(s.row(r), ha);
        hrow(s.row((r as isize + off * stride_f) as usize), hb);
        for i in 0..3 * n {
            d[i] = ((ha[i] + hb[i] + 1) >> 1) as u8;
        }
    };

    let mut r = 0usize;
    let mut j = 0usize;
    while j + 2 < dh {
        k0(&mut dst[j * ds..j * ds + dw], r, 1, &mut ha, &mut hb);
        k1(&mut dst[(j + 1) * ds..(j + 1) * ds + dw], r + 1, 1, &mut ha, &mut hb);
        k0(&mut dst[(j + 2) * ds..(j + 2) * ds + dw], r + 3, -1, &mut ha, &mut hb);
        r += 4;
        j += 3;
    }
    if dh % 3 == 1 {
        k0(&mut dst[j * ds..j * ds + dw], r, 0, &mut ha, &mut hb);
    } else if dh % 3 == 2 {
        k0(&mut dst[j * ds..j * ds + dw], r, 1, &mut ha, &mut hb);
        k1(&mut dst[(j + 1) * ds..(j + 1) * ds + dw], r + 1, 0, &mut ha, &mut hb);
    }
}

fn down38(s: &Plane<'_>, dst: &mut [u8], ds: usize, dw: usize, dh: usize, f: FilterMode) {
    let stride_f = if f == FilterMode::Linear { 0 } else { 1 };
    let n = dw / 3;
    let mut q = vec![0i32; 8 * n];

    let pick = |d: &mut [u8], r: usize| {
        let row = s.row(r);
        for k in 0..n {
            d[3 * k] = row[8 * k];
            d[3 * k + 1] = row[8 * k + 3];
            d[3 * k + 2] = row[8 * k + 6];
        }
    };

    let k3 = |d: &mut [u8], r: usize, use_rows: usize, q: &mut [i32]| {
        if f == FilterMode::None {
            pick(d, r);
            return;
        }
        q.fill(0);
        for rr in [r, r + use_rows * stride_f, r + 2 * use_rows * stride_f] {
            let row = s.row(rr);
            for i in 0..8 * n {
                q[i] += row[i] as i32;
            }
        }
        for k in 0..n {
            let p = 8 * k;
            d[3 * k] = (((q[p] + q[p + 1] + q[p + 2]) * (65536 / 9)) >> 16) as u8;
            d[3 * k + 1] = (((q[p + 3] + q[p + 4] + q[p + 5]) * (65536 / 9)) >> 16) as u8;
            d[3 * k + 2] = (((q[p + 6] + q[p + 7]) * (65536 / 6)) >> 16) as u8;
        }
    };

    let k2 = |d: &mut [u8], r: usize, use_rows: usize, q: &mut [i32]| {
        if f == FilterMode::None {
            pick(d, r);
            return;
        }
        let a = s.row(r);
        let b = s.row(r + use_rows * stride_f);
        for i in 0..8 * n {
            q[i] = a[i] as i32 + b[i] as i32;
        }
        for k in 0..n {
            let p = 8 * k;
            d[3 * k] = (((q[p] + q[p + 1] + q[p + 2]) * (65536 / 6)) >> 16) as u8;
            d[3 * k + 1] = (((q[p + 3] + q[p + 4] + q[p + 5]) * (65536 / 6)) >> 16) as u8;
            d[3 * k + 2] = ((q[p + 6] + q[p + 7]) >> 2) as u8;
        }
    };

    let mut r = 0usize;
    let mut j = 0usize;
    while j + 2 < dh {
        k3(&mut dst[j * ds..j * ds + dw], r, 1, &mut q);
        k3(&mut dst[(j + 1) * ds..(j + 1) * ds + dw], r + 3, 1, &mut q);
        k2(&mut dst[(j + 2) * ds..(j + 2) * ds + dw], r + 6, 1, &mut q);
        r += 8;
        j += 3;
    }
    if dh % 3 == 1 {
        k3(&mut dst[j * ds..j * ds + dw], r, 0, &mut q);
    } else if dh % 3 == 2 {
        k3(&mut dst[j * ds..j * ds + dw], r, 1, &mut q);
        k3(&mut dst[(j + 1) * ds..(j + 1) * ds + dw], r + 3, 0, &mut q);
    }
}

fn box_scale(s: &Plane<'_>, dst: &mut [u8], ds: usize, dw: usize, dh: usize) {
    let (x, mut y, dx, dy) = scale_slope(s.w, s.h, dw, dh, FilterMode::Box);
    let max_y = (s.h as i64) << 16;
    let mut row = vec![0u16; s.w];
    let minbox = dx >> 16;
    for j in 0..dh {
        let iy = y >> 16;
        y = wrap(y + dy);
        if y >= max_y {
            y = max_y;
        }
        let bh = ((y >> 16) - iy).max(1);
        row.fill(0);
        for k in 0..bh as usize {
            let r = s.row(iy as usize + k);
            for i in 0..s.w {
                row[i] = row[i].wrapping_add(r[i] as u16);
            }
        }
        let d = &mut dst[j * ds..j * ds + dw];
        if dx == 0x10000 {
            let sv = (65536 / bh) as u32;
            let x0 = (x >> 16) as usize;
            for i in 0..dw {
                d[i] = ((row[x0 + i] as u32).wrapping_mul(sv) >> 16) as u8;
            }
        } else if (dx & 0xFFFF) == 0 {
            let bw = min1(minbox) as usize;
            let sv = (65536 / (bw as i64 * bh)) as u32;
            let mut xi = (x >> 16) as usize;
            for i in 0..dw {
                let mut sum = 0u32;
                for k in 0..bw {
                    sum = sum.wrapping_add(row[xi + k] as u32);
                }
                d[i] = (sum.wrapping_mul(sv) >> 16) as u8;
                xi += bw;
            }
        } else {
            let sv0 = (65536 / (min1(minbox) * bh)) as u32;
            let sv1 = (65536 / (min1(minbox + 1) * bh)) as u32;
            let narrow = minbox.max(0);
            let mut xx = x;
            for i in 0..dw {
                let ix = xx >> 16;
                xx += dx;
                let bw = min1((xx >> 16) - ix);
                let mut sum = 0u32;
                for k in 0..bw as usize {
                    sum = sum.wrapping_add(row[ix as usize + k] as u32);
                }
                let sv = if bw == narrow { sv0 } else { sv1 };
                d[i] = (sum.wrapping_mul(sv) >> 16) as u8;
            }
        }
    }
}

fn bilinear_down(s: &Plane<'_>, dst: &mut [u8], ds: usize, dw: usize, dh: usize, f: FilterMode) {
    let (x, mut y, dx, dy) = scale_slope(s.w, s.h, dw, dh, f);
    let max_y = ((s.h as i64) << 16) - 0x10000;
    if y > max_y {
        y = max_y;
    }
    let columns = FilterColumns::new(dw, x, dx);
    let mut tmp = vec![0u8; s.w + 1];
    for j in 0..dh {
        let yi = (y >> 16) as usize;
        if f == FilterMode::Linear {
            tmp[..s.w].copy_from_slice(s.row(yi));
        } else {
            let yf = (y >> 8) & 255;
            let r0 = s.row(yi);
            let r1 = if yf != 0 && yi + 1 < s.h {
                s.row(yi + 1)
            } else {
                r0
            };
            interpolate_row(&mut tmp, r0, r1, s.w, yf);
        }
        tmp[s.w] = tmp[s.w - 1];
        columns.filter(&mut dst[j * ds..j * ds + dw], &tmp);
        y = wrap(y + dy);
        if y >= max_y {
            y = max_y;
        }
    }
}

fn bilinear_up(s: &Plane<'_>, dst: &mut [u8], ds: usize, dw: usize, dh: usize, f: FilterMode) {
    let (x, mut y, dx, dy) = scale_slope(s.w, s.h, dw, dh, f);
    let max_y = ((s.h as i64) << 16) - 0x10000;
    if y > max_y {
        y = max_y;
    }
    let mut yi = (y >> 16) as usize;
    let mut sp = yi;
    let mut bufs = [vec![0u8; dw], vec![0u8; dw]];
    let columns = FilterColumns::new(dw, x, dx);
    let mut pad = Vec::with_capacity(s.w + 1);

    let fill = |buf: &mut [u8], r: usize, pad: &mut Vec<u8>| {
        fill_padded_row(s.row(r), s.w, pad);
        columns.filter(buf, pad);
    };
    fill(&mut bufs[0], sp, &mut pad);
    if s.h > 1 {
        sp += 1;
    }
    fill(&mut bufs[1], sp, &mut pad);
    if s.h > 2 {
        sp += 1;
    }
    let mut cur = 0usize;
    let mut lasty = yi;
    for j in 0..dh {
        if y > max_y {
            y = max_y;
        }
        yi = (y >> 16) as usize;
        if yi != lasty {
            fill(&mut bufs[cur], sp, &mut pad);
            cur ^= 1;
            if y + 0x10000 < max_y {
                sp += 1;
            }
            lasty = yi;
        }
        let d = &mut dst[j * ds..j * ds + dw];
        if f == FilterMode::Linear {
            d.copy_from_slice(&bufs[cur]);
        } else {
            interpolate_row(d, &bufs[cur], &bufs[cur ^ 1], dw, (y >> 8) & 255);
        }
        y = wrap(y + dy);
    }
}

fn up2_linear_row(out: &mut [u8], r: &[u8], dw: usize) {
    out[0] = r[0];
    let work = (dw - 1) & !1;
    for k in 0..work / 2 {
        let a = r[k] as i32;
        let b = r[k + 1] as i32;
        out[1 + 2 * k] = ((a * 3 + b + 2) >> 2) as u8;
        out[2 + 2 * k] = ((a + b * 3 + 2) >> 2) as u8;
    }
    out[dw - 1] = r[(dw - 1) / 2];
}

fn up2_linear(s: &Plane<'_>, dst: &mut [u8], ds: usize, dw: usize, dh: usize) {
    if dh == 1 {
        up2_linear_row(&mut dst[..dw], s.row((s.h - 1) / 2), dw);
        return;
    }
    let dy = fixed_div((s.h - 1) as i64, (dh - 1) as i64);
    let mut y = 0x7FFFi64;
    for j in 0..dh {
        up2_linear_row(&mut dst[j * ds..j * ds + dw], s.row((y >> 16) as usize), dw);
        y = wrap(y + dy);
    }
}

fn up2_bilinear_rows(da: &mut [u8], mut db: Option<&mut [u8]>, a: &[u8], b: &[u8], dw: usize) {
    da[0] = ((3 * a[0] as i32 + b[0] as i32 + 2) >> 2) as u8;
    if let Some(ref mut db) = db {
        db[0] = ((a[0] as i32 + 3 * b[0] as i32 + 2) >> 2) as u8;
    }
    let work = (dw - 1) & !1;
    for k in 0..work / 2 {
        let s0 = a[k] as i32;
        let s1 = a[k + 1] as i32;
        let t0 = b[k] as i32;
        let t1 = b[k + 1] as i32;
        da[1 + 2 * k] = ((s0 * 9 + s1 * 3 + t0 * 3 + t1 + 8) >> 4) as u8;
        da[2 + 2 * k] = ((s0 * 3 + s1 * 9 + t0 + t1 * 3 + 8) >> 4) as u8;
        if let Some(ref mut db) = db {
            db[1 + 2 * k] = ((s0 * 3 + s1 + t0 * 9 + t1 * 3 + 8) >> 4) as u8;
            db[2 + 2 * k] = ((s0 + s1 * 3 + t0 * 3 + t1 * 9 + 8) >> 4) as u8;
        }
    }
    let k = (dw - 1) / 2;
    da[dw - 1] = ((3 * a[k] as i32 + b[k] as i32 + 2) >> 2) as u8;
    if let Some(ref mut db) = db {
        db[dw - 1] = ((a[k] as i32 + 3 * b[k] as i32 + 2) >> 2) as u8;
    }
}

fn up2_bilinear(s: &Plane<'_>, dst: &mut [u8], ds: usize, dw: usize, dh: usize) {
    up2_bilinear_rows(&mut dst[..dw], None, s.row(0), s.row(0), dw);
    let mut o = 1usize;
    for i in 1..s.h.max(1) {
        let (head, tail) = dst.split_at_mut((o + 1) * ds);
        let da = &mut head[o * ds..o * ds + dw];
        let db = &mut tail[..dw];
        up2_bilinear_rows(da, Some(db), s.row(i - 1), s.row(i), dw);
        o += 2;
    }
    if (dh & 1) == 0 {
        up2_bilinear_rows(
            &mut dst[o * ds..o * ds + dw],
            None,
            s.row(s.h - 1),
            s.row(s.h - 1),
            dw,
        );
    }
}

fn simple(s: &Plane<'_>, dst: &mut [u8], ds: usize, dw: usize, dh: usize) {
    let (x, mut y, dx, dy) = scale_slope(s.w, s.h, dw, dh, FilterMode::None);
    for j in 0..dh {
        let row = s.row((y >> 16) as usize);
        let d = &mut dst[j * ds..j * ds + dw];
        if dx < 0x8000 && 2 * s.w == dw {
            for i in 0..dw {
                d[i] = row[i >> 1];
            }
        } else {
            let mut xx = x;
            for i in 0..dw {
                d[i] = row[(xx >> 16) as usize];
                xx += dx;
            }
        }
        y = wrap(y + dy);
    }
}

/// Scales a sw x sh plane (rows `src_stride` bytes apart) into dst (rows `dst_stride` bytes apart).
#[allow(clippy::too_many_arguments)]
pub fn scale_plane(
    src: &[u8],
    src_stride: usize,
    sw: usize,
    sh: usize,
    dst: &mut [u8],
    dst_stride: usize,
    dw: usize,
    dh: usize,
    filtering: FilterMode,
) {
    let s = Plane {
        data: src,
        stride: src_stride,
        w: sw,
        h: sh,
    };
    let f = filter_reduce(sw, sh, dw, dh, filtering);
    if dw == sw && dh == sh {
        for j in 0..dh {
            dst[j * dst_stride..j * dst_stride + sw].copy_from_slice(s.row(j));
        }
        return;
    }
    if dw == sw && f != FilterMode::Box {
        let mut y = 0i64;
        let mut dy = 0i64;
        if dh <= sh {
            dy = fixed_div(sh as i64, dh as i64);
            y = center_start(dy);
        } else if sh > 1 && f != FilterMode::None {
            dy = fixed_div1(sh as i64, dh as i64);
        } else if sh > 1 {
            dy = fixed_div(sh as i64, dh as i64);
            y = if dy >= 0 { dy >> 1 } else { -((-dy) >> 1) };
        }
        vertical(&s, dst, dst_stride, dh, y, dy, f);
        return;
    }
    if dw <= sw && dh <= sh {
        if 4 * dw == 3 * sw && 4 * dh == 3 * sh {
            down34(&s, dst, dst_stride, dw, dh, f);
            return;
        }
        if 2 * dw == sw && 2 * dh == sh {
            down2(&s, dst, dst_stride, dw, dh, f);
            return;
        }
        if 8 * dw == 3 * sw && 8 * dh == 3 * sh {
            down38(&s, dst, dst_stride, dw, dh, f);
            return;
        }
        if 4 * dw == sw && 4 * dh == sh && (f == FilterMode::Box || f == FilterMode::None) {
            down4(&s, dst, dst_stride, dw, dh, f);
            return;
        }
    }
    if f == FilterMode::Box && 2 * dh < sh {
        box_scale(&s, dst, dst_stride, dw, dh);
        return;
    }
    if f == FilterMode::Linear && (dw + 1) / 2 == sw {
        up2_linear(&s, dst, dst_stride, dw, dh);
        return;
    }
    if (f == FilterMode::Bilinear || f == FilterMode::Box)
        && (dh + 1) / 2 == sh
        && (dw + 1) / 2 == sw
    {
        up2_bilinear(&s, dst, dst_stride, dw, dh);
        return;
    }
    if f != FilterMode::None && dh > sh {
        bilinear_up(&s, dst, dst_stride, dw, dh, f);
        return;
    }
    if f != FilterMode::None {
        bilinear_down(&s, dst, dst_stride, dw, dh, f);
        return;
    }
    simple(&s, dst, dst_stride, dw, dh);
}

impl GrayImage {
    /// The whole image scaled to w x h.
    pub fn scaled(&self, w: usize, h: usize, filter: FilterMode) -> GrayImage {
        let mut out = GrayImage::new(w, h);
        scale_plane(
            &self.data,
            self.width,
            self.width,
            self.height,
            &mut out.data,
            w,
            w,
            h,
            filter,
        );
        out
    }
}
