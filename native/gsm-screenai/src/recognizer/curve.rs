use crate::image::GrayImage;
use crate::math::{sin_cos_f32, sin_cos_f64};
use crate::page_layout::{Curve, RotatedBox};
use crate::recognizer::lu::lu_solve;

struct Correspondence {
    tx: f32,
    ty: f32,
    sx: f32,
    sy: f32,
}

fn centers_and_angles(p: &[(f64, f64)]) -> Option<Vec<f32>> {
    let n = p.len();
    if n < 2 {
        return None;
    }
    let mut out = Vec::with_capacity((n + 1) * 3);
    let mut push = |a: (f64, f64), b: (f64, f64), j: usize| {
        let ang = (p[j].0 - p[j - 1].0).atan2(p[j - 1].1 - p[j].1);
        out.push(((a.0 + b.0) * 0.5) as f32);
        out.push(((a.1 + b.1) * 0.5) as f32);
        out.push(ang as f32);
    };
    push(p[0], p[0], 1);
    for i in 1..=n {
        let j = i.min(n - 1);
        push(p[i - 1], p[j], j);
    }
    Some(out)
}

fn tps_kernel(r2: f32) -> f32 {
    const C0: f32 = f32::from_bits(0x3D9C7946);
    const C2: f32 = f32::from_bits(0x3E5333C6);
    const C4: f32 = f32::from_bits(0x3EAA99CD);
    const C1: f32 = f32::from_bits(0xBE266E2A);
    const C3: f32 = f32::from_bits(0xBE809085);
    const C5: f32 = f32::from_bits(0xBEFFFCBE);
    const LN2: f32 = f32::from_bits(0x3F317218);
    if !(r2 > 0.0) {
        return 0.0;
    }
    let bits = r2.to_bits() as i32;
    let m = bits & (0x807F_FFFFu32 as i32);
    let t = m >> 22;
    let rb = m.wrapping_sub(t << 23).wrapping_add(0x3F80_0000);
    let x1 = f32::from_bits(rb as u32) - 1.0;
    let e = ((bits >> 23) + t - 127) as f32;
    let x2 = x1 * x1;
    let odd = x1 * (x2 * (x2 * (x2 * C0 + C2) + C4) + 1.0);
    let even = x2 * (x2 * (x2 * C1 + C3) + C5);
    r2 * (e * LN2 + (even + odd))
}

fn sample_f(src: &[f32], w: usize, h: usize, x: f32, y: f32) -> f32 {
    let px = x - 0.5;
    let py = y - 0.5;
    let fx = px.floor();
    let fy = py.floor();
    let ix = fx as isize;
    let iy = fy as isize;
    let wi = w as isize;
    let hi = h as isize;
    let x0 = ix.clamp(0, wi - 1) as usize;
    let x1 = ((ix + 2).min(wi) - 1).max(0) as usize;
    let y0 = iy.clamp(0, hi - 1) as usize;
    let y1 = ((iy + 2).min(hi) - 1).max(0) as usize;
    let wx = px - fx;
    let wy = py - fy;
    let a = src[y0 * w + x0] * (1.0 - wy) + wy * src[y1 * w + x0];
    let b = (1.0 - wy) * src[y0 * w + x1] + wy * src[y1 * w + x1];
    (1.0 - wx) * a + wx * b
}

#[inline]
fn div255(v: i32) -> i32 {
    (v + ((v + 128) >> 8) + 128) >> 8
}

fn sample_u8(img: &GrayImage, x: f32, y: f32) -> u8 {
    let px = x - 0.5;
    let py = y - 0.5;
    let fx = px.floor();
    let fy = py.floor();
    let ix = fx as isize;
    let iy = fy as isize;
    let wx = ((px - fx) * 255.0) as i32;
    let wy = ((py - fy) * 255.0) as i32;
    let w = img.width;
    let h = img.height;
    let wi = w as isize;
    let hi = h as isize;
    let x0 = ix.clamp(0, wi - 1) as usize;
    let x1 = ((ix + 2).min(wi) - 1).max(0) as usize;
    let y0 = iy.clamp(0, hi - 1) as usize;
    let y1 = ((iy + 2).min(hi) - 1).max(0) as usize;
    let at = |xx: usize, yy: usize| img.data[yy * w + xx] as i32;
    let c0 = div255(at(x0, y0) * (255 - wy) + at(x0, y1) * wy);
    let c1 = div255(at(x1, y0) * (255 - wy) + at(x1, y1) * wy);
    div255(c0 * (255 - wx) + c1 * wx) as u8
}

pub fn curved_line_image(page: &GrayImage, curve: &Curve, float_thickness: bool) -> GrayImage {
    if page.width == 0 || page.height == 0 {
        return GrayImage::default();
    }
    let Some(ca) = centers_and_angles(&curve.points) else {
        return GrayImage::default();
    };
    let thick_f = curve.thickness as f32;
    let thick = if float_thickness {
        thick_f as f64
    } else {
        curve.thickness
    };
    let mut corr = Vec::new();
    let mut len = 0.0f32;
    for i in (0..ca.len()).step_by(3) {
        let cx = ca[i];
        let cy = ca[i + 1];
        let (s, c) = sin_cos_f32(ca[i + 2]);
        if i > 0 {
            len += (cx - ca[i - 3]).hypot(cy - ca[i - 2]);
        }
        let half = thick * 0.5;
        let dx = (half * c as f64) as f32;
        let dy = (half * s as f64) as f32;
        corr.push(Correspondence {
            tx: len,
            ty: 0.0,
            sx: cx - dx,
            sy: cy - dy,
        });
        corr.push(Correspondence {
            tx: len,
            ty: thick_f,
            sx: cx + dx,
            sy: cy + dy,
        });
    }
    let wi = (len + 1.5) as isize;
    let hi = thick_f as isize;
    if wi < 1 || hi < 1 {
        return GrayImage::default();
    }
    let w = wi as usize;
    let h = hi as usize;
    let sw = w / 4 + 2;
    let sh = h / 4 + 2;
    if sw > w || sh > h {
        return GrayImage::default();
    }
    for pt in &mut corr {
        pt.tx = pt.tx / w as f32 * sw as f32 + 1.0;
        pt.ty = pt.ty / h as f32 * sh as f32 + 1.0;
    }
    let n = corr.len();
    let nn = n + 3;
    let mut a = vec![0.0f32; nn * nn];
    let mut coef = vec![0.0f32; nn * 2];
    for i in 0..n {
        for j in 0..n {
            if i == j {
                continue;
            }
            let dx = corr[i].tx - corr[j].tx;
            let dy = corr[i].ty - corr[j].ty;
            let r2 = dx * dx + dy * dy;
            if r2 > 0.0 {
                a[j * nn + i] = r2 * r2.ln();
            }
        }
        a[i * nn + n] = 1.0;
        a[n * nn + i] = 1.0;
        a[i * nn + n + 1] = corr[i].tx;
        a[(n + 1) * nn + i] = corr[i].tx;
        a[i * nn + n + 2] = corr[i].ty;
        a[(n + 2) * nn + i] = corr[i].ty;
        coef[i] = corr[i].sx;
        coef[nn + i] = corr[i].sy;
    }
    lu_solve(&mut a, nn, &mut coef, 2);
    let c = |i: usize, ch: usize| coef[ch * nn + i];

    let gw = sw + 2;
    let gh = sh + 2;
    let mut grid0 = vec![0.0f32; gw * gh];
    let mut grid1 = vec![0.0f32; gw * gh];
    let mut acc0 = vec![0.0f32; gw];
    let mut acc1 = vec![0.0f32; gw];
    for gy in 0..gh {
        let y = gy as f32 + 0.5;
        acc0.fill(0.0);
        acc1.fill(0.0);
        for i in 0..n {
            let dy = corr[i].ty - y;
            let dy2 = dy * dy;
            let w0 = c(i, 0);
            let w1 = c(i, 1);
            for gx in 0..gw {
                let dx = corr[i].tx - (gx as f32 + 0.5);
                let u = tps_kernel(dx * dx + dy2);
                acc0[gx] += w0 * u;
                acc1[gx] += w1 * u;
            }
        }
        let ya0 = y * c(n + 2, 0);
        let ya1 = y * c(n + 2, 1);
        for gx in 0..gw {
            let x = gx as f32 + 0.5;
            grid0[gy * gw + gx] = ((acc0[gx] + c(n, 0)) + x * c(n + 1, 0)) + ya0;
            grid1[gy * gw + gx] = ((acc1[gx] + c(n, 1)) + x * c(n + 1, 1)) + ya1;
        }
    }

    let fx = sw as f32 / w as f32;
    let fy = sh as f32 / h as f32;
    let mut out = GrayImage::new(w, h);
    for v in 0..h {
        let gy = fy * (v as f32 + 0.5) + 1.0;
        for u in 0..w {
            let gx = fx * (u as f32 + 0.5) + 1.0;
            let px = sample_f(&grid0, gw, gh, gx, gy);
            let py = sample_f(&grid1, gw, gh, gx, gy);
            out.data[v * w + u] = sample_u8(page, px, py);
        }
    }
    out
}

pub struct CurveMapper {
    along: i32,
    across: i32,
    top_to_bottom: bool,
    mid: Vec<(f64, f64)>,
    dx_down: Vec<f64>,
    dy_down: Vec<f64>,
    first_cos: f64,
    first_sin: f64,
    last_cos: f64,
    last_sin: f64,
}

impl CurveMapper {
    pub fn new(curve: &Curve) -> Self {
        let p = &curve.points;
        let top_to_bottom = curve.top_to_bottom.unwrap_or(false);
        let n = p.len();
        if n < 2 {
            return Self {
                along: 0,
                across: 0,
                top_to_bottom,
                mid: Vec::new(),
                dx_down: Vec::new(),
                dy_down: Vec::new(),
                first_cos: 0.0,
                first_sin: 0.0,
                last_cos: 0.0,
                last_sin: 0.0,
            };
        }
        let offset = 0.0f64;
        let mut ang = Vec::with_capacity(n - 1);
        for i in 0..(n - 1) {
            ang.push((p[i + 1].1 - p[i].1).atan2(p[i + 1].0 - p[i].0));
        }
        let (first_sin, first_cos) = sin_cos_f64(ang[0]);
        let (last_sin, last_cos) = sin_cos_f64(*ang.last().unwrap());
        let average = |mut a2: f64, mut a3: f64, t: f64| -> f64 {
            if (a3 - a2).abs() > std::f64::consts::PI {
                if a2 >= a3 {
                    a3 += 2.0 * std::f64::consts::PI;
                } else {
                    a2 += 2.0 * std::f64::consts::PI;
                }
            }
            (1.0 - t) * a3 + t * a2
        };
        let last = ang.len() - 1;
        let mut cum = 0.0f64;
        let mut k = 0i32;
        let mut mid = Vec::new();
        let mut dx_down = Vec::new();
        let mut dy_down = Vec::new();
        for i in 0..(n - 1) {
            let sx = p[i + 1].0 - p[i].0;
            let sy = p[i + 1].1 - p[i].1;
            let seg = (sx * sx + sy * sy).sqrt();
            let prev = cum;
            cum += seg;
            if !(cum > k as f64) {
                continue;
            }
            let bx = p[i].0 + offset * (sx / seg);
            let by = p[i].1 + offset * (sy / seg);
            loop {
                let t = (k as f64 - prev) / seg;
                let a = if t >= 0.5 {
                    average(if i != last { ang[i + 1] } else { ang[i] }, ang[i], t - 0.5)
                } else {
                    average(ang[i], if i != 0 { ang[i - 1] } else { ang[i] }, t + 0.5)
                };
                let (sn, cs) = sin_cos_f64(a + std::f64::consts::FRAC_PI_2);
                dx_down.push(cs);
                dy_down.push(sn);
                mid.push((bx + sx * t + cs * offset, by + sy * t + offset * sn));
                k += 1;
                if !(cum > k as f64) {
                    break;
                }
            }
        }
        Self {
            along: k,
            across: curve.thickness as i32,
            top_to_bottom,
            mid,
            dx_down,
            dy_down,
            first_cos,
            first_sin,
            last_cos,
            last_sin,
        }
    }

    pub fn map_to_source(&self, x: i32, y: i32) -> (f64, f64) {
        if self.along < 1 || self.across < 1 {
            return (0.0, 0.0);
        }
        let a = if self.top_to_bottom { y } else { x };
        let across_pos = if self.top_to_bottom {
            self.across + !x
        } else {
            y
        };
        let d = across_pos as f64 + (self.across as u32) as f64 * -0.5;
        if a < 0 {
            return (
                (self.mid[0].0 + self.first_cos * a as f64) + d * self.dx_down[0],
                (self.mid[0].1 + self.first_sin * a as f64) + d * self.dy_down[0],
            );
        }
        if a >= self.along {
            let e = ((a - self.along + 1) as u32) as f64;
            let last = self.mid.len() - 1;
            return (
                (self.mid[last].0 + self.last_cos * e) + d * self.dx_down[last],
                (self.mid[last].1 + self.last_sin * e) + d * self.dy_down[last],
            );
        }
        let au = a as usize;
        (
            self.mid[au].0 + d * self.dx_down[au],
            self.mid[au].1 + d * self.dy_down[au],
        )
    }
}

pub fn curve_to_page(mapper: &CurveMapper, rel: &RotatedBox) -> RotatedBox {
    let ox = rel.left as f64;
    let oy = rel.top as f64;
    let dx = (rel.left + rel.width) as f64 - ox;
    let dy = 0.0f64;
    let (sn, cs) = sin_cos_f64((rel.angle as f64) * std::f64::consts::PI / 180.0);
    let rx = ox + (cs * dx - sn * dy);
    let ry = oy + (sn * dx + cs * dy);
    let p0 = mapper.map_to_source(ox as i32, oy as i32);
    let p1 = mapper.map_to_source(rx as i32, ry as i32);
    let mut out = rel.clone();
    out.left = p0.0 as i32;
    out.top = p0.1 as i32;
    out.angle = ((p1.1 - p0.1).atan2(p1.0 - p0.0) * 57.29577951308232) as f32;
    out
}
