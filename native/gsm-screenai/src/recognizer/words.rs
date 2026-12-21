use crate::image::GrayImage;
use crate::math::{normalize_angle, sin_cos_f32, sin_cos_f64};
use crate::page_layout::{Colors, RotatedBox, WordBreak};
use crate::tables::unicode::{BIDI_LTR, BIDI_RTL, PUNCTUATION, SEPARATOR};
use std::collections::HashSet;

#[derive(Clone, Default)]
pub struct RecSymbol {
    pub text: String,
    pub confidence: f32,
    pub box_: RotatedBox,
    pub mirrored: bool,
}

pub fn join_ellipsis_dots(symbols: &mut Vec<RecSymbol>, line_height: i32) {
    if symbols.len() < 3 || !symbols.iter().any(|s| s.text == "･") {
        return;
    }
    let mut result = Vec::with_capacity(symbols.len());
    let mut index = 0usize;
    while index < symbols.len() {
        let mut s = symbols[index].clone();
        if index + 2 < symbols.len()
            && s.text == "･"
            && symbols[index + 2].text == "･"
            && (symbols[index + 1].text == "･" || symbols[index + 1].text == "…")
        {
            let middle = &symbols[index + 1];
            let end = &symbols[index + 2];
            let mut b = s.box_.clone();
            expand_box_to_contain_box(&middle.box_, &mut b);
            expand_box_to_contain_box(&end.box_, &mut b);
            if b.width * 2 <= line_height * 3 {
                s.text = "…".to_owned();
                s.box_ = b;
                s.confidence = (s.confidence + middle.confidence + end.confidence) / 3.0;
                index += 2;
            }
        }
        result.push(s);
        index += 1;
    }
    *symbols = result;
}

#[derive(Clone, Default)]
pub struct RecWord {
    pub symbols: Vec<usize>,
    pub text: String,
    pub confidence: f32,
    pub box_: RotatedBox,
    pub brk: Option<WordBreak>,
    pub writing_direction: Option<i32>,
    pub colors: Option<Colors>,
}

fn in_table(table: &[u32], cp: u32) -> bool {
    let mut lo = 0usize;
    let mut hi = table.len() / 2;
    while lo < hi {
        let mid = (lo + hi) / 2;
        if cp < table[2 * mid] {
            hi = mid;
        } else if cp > table[2 * mid + 1] {
            lo = mid + 1;
        } else {
            return true;
        }
    }
    false
}

pub fn is_whitespace_text(s: &str) -> bool {
    !s.is_empty() && s.chars().all(|c| in_table(SEPARATOR, c as u32))
}

pub fn is_punctuation_text(s: &str) -> bool {
    !s.is_empty() && s.chars().all(|c| in_table(PUNCTUATION, c as u32))
}

pub fn has_any_rtl(s: &str) -> bool {
    s.chars().any(|c| in_table(BIDI_RTL, c as u32))
}

pub fn has_any_ltr(s: &str) -> bool {
    s.chars().any(|c| in_table(BIDI_LTR, c as u32))
}

fn saturating_int(v: f32) -> i32 {
    if v >= 2_147_500_032.0 {
        return i32::MAX;
    }
    if v <= -2_147_500_032.0 {
        return i32::MIN;
    }
    v as i32
}

const REC_DEG_TO_RAD: f32 = 0.0174532924;

fn union_start(b: &RotatedBox) -> RotatedBox {
    RotatedBox {
        left: b.left,
        top: b.top,
        width: 1,
        height: 1,
        angle: 0.0,
        curve: None,
    }
}

pub fn expand_box_to_contain_box(src: &RotatedBox, dst: &mut RotatedBox) {
    let mut w = dst.width;
    let mut h = dst.height;
    if w < 1 || h < 1 {
        *dst = src.clone();
        dst.angle = normalize_angle(src.angle);
        return;
    }
    let j = normalize_angle(src.angle);
    let k = normalize_angle(dst.angle);
    if j == 0.0 && k == 0.0 {
        let mut left = dst.left;
        if left - src.left >= 1 {
            w += left - src.left;
            dst.width = w;
            left = src.left;
            dst.left = left;
        }
        let mut top = dst.top;
        if top - src.top >= 1 {
            h += top - src.top;
            dst.height = h;
            top = src.top;
            dst.top = top;
        }
        if src.width + src.left > w + left {
            dst.width = src.width + src.left - left;
        }
        if src.height + src.top > h + top {
            dst.height = src.height + src.top - top;
        }
        return;
    }
    let ox = dst.left as f32;
    let oy = dst.top as f32;
    let sx = src.left as f32;
    let sy = src.top as f32;
    let (s1, c1) = sin_cos_f32(k * -REC_DEG_TO_RAD);
    let ty = (s1 * (sx - ox) + oy) + c1 * (sy - oy);
    let l_i = saturating_int(((c1 * (sx - ox) + ox) - s1 * (sy - oy)).round());
    let t_i = saturating_int(ty.round());
    let m = normalize_angle(src.angle - k);
    let (p0x, p0y, p1x, p1y, p2x, p2y, p3x, p3y) = if m == 0.0 {
        let p0x = l_i as f32;
        let p0y = t_i as f32;
        let p1x = (src.width + l_i) as f32;
        let p2y = (src.height + t_i) as f32;
        (p0x, p0y, p1x, p0y, p1x, p2y, p0x, p2y)
    } else {
        let (s2, c2) = sin_cos_f32(m * REC_DEG_TO_RAD);
        let fw = src.width as f32;
        let fh = src.height as f32;
        let p0x = l_i as f32;
        let p0y = t_i as f32;
        let p1x = c2 * fw + p0x;
        let p1y = s2 * fw + p0y;
        let ch = c2 * fh;
        (p0x, p0y, p1x, p1y, p1x - s2 * fh, p1y + ch, p0x - s2 * fh, ch + p0y)
    };
    let fx = (dst.width + dst.left) as f32;
    let fy = (dst.height + dst.top) as f32;
    let mn = |a: f32, b: f32| if a > b { b } else { a };
    let mx = |a: f32, b: f32| if a > b { a } else { b };
    let mut minx = mn(ox, p0x);
    let mut miny = mn(oy, p0y);
    let mut maxx = mx(p0x, fx);
    let mut maxy = mx(p0y, fy);
    for (px, py) in [(p1x, p1y), (p2x, p2y), (p3x, p3y)] {
        minx = mn(minx, px);
        miny = mn(miny, py);
        maxx = mx(px, maxx);
        maxy = mx(py, maxy);
    }
    let (s3, c3) = sin_cos_f32(k * REC_DEG_TO_RAD);
    let d = minx - ox;
    let ny = (s3 * d + oy) + c3 * (miny - oy);
    dst.width = saturating_int(maxx.round()) - saturating_int(minx.round());
    dst.height = saturating_int(maxy.round()) - saturating_int(miny.round());
    dst.left = saturating_int(((c3 * d + ox) - s3 * (miny - oy)).round());
    dst.top = saturating_int(ny.round());
}

pub fn containing_box_with_average_angle(boxes: &[RotatedBox]) -> RotatedBox {
    let mut acc = RotatedBox::default();
    if boxes.is_empty() {
        return acc;
    }
    let n = boxes.len();
    let angle = if n == 1 {
        normalize_angle(boxes[0].angle)
    } else {
        let mut s = 0.0f32;
        let mut c = 0.0f32;
        for b in boxes {
            let (sn, cs) = sin_cos_f32(b.angle * REC_DEG_TO_RAD);
            s += sn;
            c += cs;
        }
        if c.abs() > 1e-5 || s.abs() > 1e-5 {
            if s.abs() > 1e-5 || c > (n as f32) * -0.99999 {
                normalize_angle(s.atan2(c) * 57.2957763671875)
            } else {
                180.0
            }
        } else {
            let mut a = boxes[0].angle;
            for b in boxes {
                if b.angle.abs() < a.abs() {
                    a = b.angle;
                }
            }
            a
        }
    };
    acc.angle = angle;
    for b in boxes {
        if acc.width < 1 || acc.height < 1 {
            acc.left = b.left;
            acc.top = b.top;
            acc.width = 1;
            acc.height = 1;
        }
        expand_box_to_contain_box(b, &mut acc);
    }
    acc
}

pub fn to_page(line_box: &RotatedBox, rel: &RotatedBox) -> RotatedBox {
    let cx = line_box.left as f64;
    let cy = line_box.top as f64;
    let px = cx + rel.left as f64;
    let py = cy + rel.top as f64;
    let dx = px - cx;
    let dy = py - cy;
    let rad = (line_box.angle as f64) * 3.14159265358979311600 / 180.0;
    let (sn, cs) = sin_cos_f64(rad);
    let x = cx + (cs * dx - sn * dy);
    let y = cy + (sn * dx + cs * dy);
    let mut out = rel.clone();
    out.left = x.round() as i32;
    out.top = y.round() as i32;
    let mut a = ((line_box.angle + rel.angle) as f64) % 360.0;
    a = if a > 180.0 {
        a - 360.0
    } else if a > -180.0 {
        a
    } else {
        a + 360.0
    };
    out.angle = a as f32;
    out
}

pub fn build_words(symbols: &[RecSymbol], line_text: &str) -> Vec<RecWord> {
    let bytes = line_text.as_bytes();
    let mut token_ends = HashSet::new();
    for i in 0..bytes.len() {
        if bytes[i] != b' ' && (i + 1 == bytes.len() || bytes[i + 1] == b' ') {
            token_ends.insert(i + 1);
        }
    }
    let mut words: Vec<RecWord> = Vec::new();
    let mut cur: Option<usize> = None;
    let mut last: Option<usize> = None;
    let mut rtl = false;
    let mut ltr = false;

    let finalize = |words: &mut Vec<RecWord>,
                    cur: &mut Option<usize>,
                    last: &mut Option<usize>,
                    rtl: bool,
                    ltr: bool| {
        let ci = cur.take().unwrap();
        let w = &mut words[ci];
        let brk = w.brk.get_or_insert_with(WordBreak::default);
        brk.kind = 1;
        if rtl {
            w.writing_direction = Some(1);
        } else if ltr {
            w.writing_direction = Some(0);
        }
        let mut sum = 0.0f64;
        for &si in &w.symbols {
            w.text.push_str(&symbols[si].text);
            sum += symbols[si].confidence as f64;
        }
        w.box_ = union_start(&symbols[w.symbols[0]].box_);
        for &si in &w.symbols {
            expand_box_to_contain_box(&symbols[si].box_, &mut w.box_);
        }
        w.confidence = (sum / w.symbols.len() as f64) as f32;
        if !w.text.is_empty() {
            *last = Some(ci);
        }
    };

    let mut end = symbols.len();
    while end > 0 && is_whitespace_text(&symbols[end - 1].text) {
        end -= 1;
    }
    let mut offset = 0usize;
    for (i, s) in symbols.iter().enumerate().take(end) {
        offset += s.text.len();
        if cur.is_none()
            && let Some(li) = last
            && words[li].brk.is_none()
        {
            words[li].brk = Some(WordBreak::default());
        }
        if is_whitespace_text(&s.text) {
            if cur.is_some() {
                finalize(&mut words, &mut cur, &mut last, rtl, ltr);
            }
            if let Some(li) = last {
                let b = words[li].brk.as_mut().unwrap();
                b.kind = if b.kind == 2 { 3 } else { 2 };
                let bb = b.box_.get_or_insert_with(RotatedBox::default);
                expand_box_to_contain_box(&s.box_, bb);
            }
            continue;
        }
        if cur.is_none() {
            words.push(RecWord::default());
            cur = Some(words.len() - 1);
            rtl = false;
            ltr = false;
        }
        let punct = is_punctuation_text(&s.text);
        rtl = rtl || (has_any_rtl(&s.text) && !punct);
        ltr = ltr || (has_any_ltr(&s.text) && !punct);
        words[cur.unwrap()].symbols.push(i);
        if token_ends.contains(&offset) {
            finalize(&mut words, &mut cur, &mut last, rtl, ltr);
        }
    }
    if cur.is_some() {
        finalize(&mut words, &mut cur, &mut last, rtl, ltr);
    }
    words
}

pub fn recompute_space_word_break_boxes(
    symbols: &[RecSymbol],
    vertical: bool,
    words: &mut [RecWord],
) {
    for i in 0..words.len().saturating_sub(1) {
        let has_valid_break = words[i]
            .brk
            .as_ref()
            .is_some_and(|b| (b.kind == 2 || b.kind == 3) && b.box_.is_some());
        if !has_valid_break || words[i].symbols.is_empty() || words[i + 1].symbols.is_empty() {
            continue;
        }
        let la = &symbols[*words[i].symbols.last().unwrap()].box_;
        let fb = &symbols[words[i + 1].symbols[0]].box_;
        let mut u = union_start(la);
        expand_box_to_contain_box(la, &mut u);
        expand_box_to_contain_box(fb, &mut u);
        let gap = if vertical {
            u.height - la.height - fb.height
        } else {
            u.width - la.width - fb.width
        };
        let len = gap.max(0).max(1);
        let wbox = words[i].box_.clone();
        let bb = words[i].brk.as_mut().unwrap().box_.as_mut().unwrap();
        if vertical {
            bb.top = wbox.top + wbox.height;
            bb.height = len;
        } else {
            bb.left = wbox.left + wbox.width;
            bb.width = len;
        }
    }
}

fn otsu(hist: &[usize; 256], n: usize) -> (i32, usize) {
    let mut cum = [0usize; 256];
    let mut mom = [0usize; 256];
    cum[0] = hist[0];
    for i in 1..256 {
        cum[i] = cum[i - 1] + hist[i];
        mom[i] = mom[i - 1] + hist[i] * i;
    }
    let total = cum[255];
    let total_mom = mom[255];
    let nf = (if n <= 1 { 1 } else { n }) as f32;
    let mut best = -1.0f32;
    let mut t = -1i32;
    for i in 0..256 {
        let c = cum[i];
        if c == 0 || c == total {
            continue;
        }
        let rest = total_mom - mom[i];
        let d = ((mom[i] / c) as i32) as f32 - ((rest / (total - c)) as i32) as f32;
        let s = d * (((c as f32 / nf) * (rest as f32 / nf)) * d);
        if s > best {
            best = s;
            t = i as i32;
        }
    }
    (t, if t < 0 { 0 } else { cum[t as usize] })
}

fn steps(count: usize) -> (usize, usize) {
    let mut xs = 1usize;
    let mut ys = 1usize;
    if count < 5001 {
        return (xs, ys);
    }
    let mut i = 0usize;
    let fc = (count as u32) as f32;
    loop {
        ys <<= i & 1;
        xs <<= if (i & 1) == 0 { 1 } else { 0 };
        i += 1;
        if fc / (xs * ys) as f32 <= 5000.0 {
            break;
        }
    }
    (xs, ys)
}

pub fn estimate_word_colors(img: &GrayImage, symbols: &[RecSymbol], words: &mut [RecWord]) {
    let w = img.width as i32;
    let h = img.height as i32;
    let clamp = |b: &RotatedBox| -> (i32, i32, i32, i32) {
        let c = |v: i32, hi: i32| if v < 0 { 0 } else { v.min(hi) };
        (
            c(b.top, h - 1),
            c(b.top + b.height, h - 1),
            c(b.left, w - 1),
            c(b.left + b.width, w - 1),
        )
    };
    let sample = |x0: i32,
                  x1: i32,
                  y0: i32,
                  y1: i32,
                  count: i32,
                  hist: &mut [usize; 256],
                  coords: &mut [(i32, i32); 256]|
     -> usize {
        if y1 <= y0 || x1 <= x0 {
            return 0;
        }
        let (xs, ys) = steps(count.max(0) as usize);
        let mut n = 0usize;
        let mut y = y0;
        while y < y1 {
            let mut x = x0;
            while x < x1 {
                let v = img.data[y as usize * img.width + x as usize] as usize;
                hist[v] += 1;
                coords[v] = (x, y);
                n += 1;
                x += xs as i32;
            }
            y += ys as i32;
        }
        n
    };

    for wi in 0..words.len() {
        let mut bg_hist = [0usize; 256];
        let mut fg_hist = [0usize; 256];
        let mut lists = [[(-1i32, -1i32); 256]; 4];
        let mut fg_coords = [(-1i32, -1i32); 256];
        let word_box = words[wi].box_.clone();
        let cb = clamp(&word_box);
        let m = (word_box.height as f32) * 0.3;

        let a0 = (cb.0 as f32 - m) as i32;
        let a0 = a0.max(0);
        let mut bg_n = sample(
            cb.2,
            cb.3,
            a0,
            cb.0,
            (cb.0 - a0) * (cb.3 - cb.2),
            &mut bg_hist,
            &mut lists[1],
        );
        let b1 = h.min((m + cb.1 as f32) as i32);
        bg_n += sample(
            cb.2,
            cb.3,
            cb.1 + 1,
            b1,
            (b1 - (cb.1 + 1)) * (cb.3 - cb.2),
            &mut bg_hist,
            &mut lists[2],
        );
        let mut lim = w;
        if let Some(bb) = words[wi].brk.as_ref().and_then(|b| b.box_.as_ref()) {
            lim = lim.min(bb.left + bb.width);
        }
        lim = lim.min((m + cb.3 as f32) as i32);
        bg_n += sample(
            cb.3 + 1,
            lim,
            cb.0,
            cb.1,
            (lim - (cb.3 + 1)) * (cb.1 - cb.0),
            &mut bg_hist,
            &mut lists[3],
        );
        let mut prev = 0i32;
        if wi > 0
            && let Some(pb) = words[wi - 1].brk.as_ref().and_then(|b| b.box_.as_ref())
        {
            prev = pb.left.max(0);
        }
        let lo = prev.max((cb.2 as f32 - m) as i32);
        bg_n += sample(
            lo,
            cb.2,
            0,
            cb.1,
            (cb.2 - lo) * cb.1,
            &mut bg_hist,
            &mut lists[2],
        );
        let bg_regions = bg_n;
        if bg_n == 0 {
            bg_n = sample(
                cb.2,
                cb.3,
                cb.0,
                cb.1,
                (cb.3 - cb.2) * (cb.1 - cb.0),
                &mut bg_hist,
                &mut lists[0],
            );
        }
        let mut fg_n = 0usize;
        for &si in &words[wi].symbols {
            let c = clamp(&symbols[si].box_);
            fg_n += sample(
                c.2,
                c.3,
                c.0,
                c.1,
                (c.3 - c.2) * (c.1 - c.0),
                &mut fg_hist,
                &mut fg_coords,
            );
        }
        let mut all = [0usize; 256];
        for i in 0..256 {
            all[i] = bg_hist[i] + fg_hist[i];
        }
        let t = otsu(&all, fg_n + bg_n).0;
        let mut bg_below = 0usize;
        let mut fg_below = 0usize;
        if t >= 0 {
            for v in 0..=(t.min(255) as usize) {
                bg_below += bg_hist[v];
                fg_below += fg_hist[v];
            }
        }
        let fbg = bg_n as f32;
        let mut dark = (bg_n as f32) / 2.0 < bg_below as f32;
        if bg_regions != 0 && fbg * 0.3 < bg_below as f32 && fbg * 0.6 >= bg_below as f32 {
            let mut word_hist = [0usize; 256];
            let mut unused = [(-1i32, -1i32); 256];
            let cnt = sample(
                cb.2,
                cb.3,
                cb.0,
                cb.1,
                (cb.3 - cb.2) * (cb.1 - cb.0),
                &mut word_hist,
                &mut unused,
            );
            let (t2, below2) = otsu(&word_hist, cnt);
            let mut fg_below2 = 0usize;
            if t2 >= 0 {
                for v in 0..=(t2.min(255) as usize) {
                    fg_below2 += fg_hist[v];
                }
            }
            let r1 = below2 as f32 / cnt as f32;
            let r2 = fg_below2 as f32 / fg_n as f32;
            dark = r1 >= r2 + 0.1 || (dark && r1 > r2 - 0.1);
        }
        let nb = if dark { bg_below } else { bg_n - bg_below };
        let nf = if dark { fg_n - fg_below } else { fg_below };
        let hb = nb / 2;
        let hf = nf / 2;
        let mut cbg = 0usize;
        let mut cfg = 0usize;
        let mut bg = -1i32;
        let mut fg = -1i32;
        let mut bg_samples = Vec::new();
        let mut fg_sample = (-1i32, -1i32);
        for v in 0..256 {
            let vi = v as i32;
            if dark {
                if vi > t {
                    cfg += fg_hist[v];
                } else {
                    cbg += bg_hist[v];
                }
            } else if vi > t {
                cbg += bg_hist[v];
            } else {
                cfg += fg_hist[v];
            }
            if cbg >= hb && bg == -1 {
                for l in &lists {
                    if l[v].0 != -1 && l[v].1 != -1 {
                        bg_samples.push(l[v]);
                    }
                }
                bg = vi;
            }
            if cfg >= hf && fg == -1 {
                fg_sample = fg_coords[v];
                fg = vi;
            }
        }
        if bg == -1 || fg == -1 {
            continue;
        }
        words[wi].colors = Some(Colors {
            foreground_gray: fg,
            background_gray: bg,
            foreground_rgb: None,
            background_rgb: None,
            foreground_gray_threshold: Some(t),
            foreground_samples: vec![fg_sample],
            background_samples: bg_samples,
        });
    }
}
