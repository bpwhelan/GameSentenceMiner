use crate::math::stable_sort;
use crate::recognizer::bidi::{bidi_mirror_glyph, mirror_rtl_text};
use crate::recognizer::words::RecSymbol;
use std::collections::{HashMap, VecDeque};

fn find_bytes(s: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    if needle.is_empty() {
        return Some(from);
    }
    if s.len() < needle.len() || from > s.len() - needle.len() {
        return None;
    }
    s[from..]
        .windows(needle.len())
        .position(|w| w == needle)
        .map(|pos| from + pos)
}

fn scalars(s: &[u8]) -> Vec<u32> {
    String::from_utf8_lossy(s)
        .chars()
        .map(|c| c as u32)
        .collect()
}

fn utf8_len(c: u32) -> usize {
    if c < 0x80 {
        1
    } else if c < 0x800 {
        2
    } else if c < 0x10000 {
        3
    } else {
        4
    }
}

fn concat(v: &[Vec<u8>]) -> Vec<u8> {
    let total: usize = v.iter().map(Vec::len).sum();
    let mut out = Vec::with_capacity(total);
    for p in v {
        out.extend_from_slice(p);
    }
    out
}

#[derive(Clone)]
struct Piece {
    text: Vec<u8>,
    atoms: Vec<usize>,
}

fn join_devanagari(v: &[Vec<u8>]) -> Vec<u8> {
    let ki = "\u{093F}".as_bytes();
    let virama = "\u{094D}".as_bytes();
    let marks = ["\u{0901}".as_bytes(), "\u{0902}".as_bytes()];
    let mut out = Vec::new();
    let n = v.len();
    let mut i = 0usize;
    while i < n {
        if v[i].as_slice() != ki {
            out.extend_from_slice(&v[i]);
            i += 1;
            continue;
        }
        let mut j = i + 1;
        while j < n {
            out.extend_from_slice(&v[j]);
            if !v[j].is_empty() && (v[j].len() < 3 || !v[j].ends_with(virama)) {
                break;
            }
            j += 1;
        }
        let mut inserted = false;
        for &mark in &marks {
            if out.ends_with(mark) {
                let pos = out.len() - 3;
                out.splice(pos..pos, ki.iter().copied());
                inserted = true;
                break;
            }
        }
        if !inserted {
            out.extend_from_slice(ki);
        }
        i = j + 1;
    }
    out
}

fn join_gujarati(v: &[Vec<u8>]) -> Vec<u8> {
    let ki = "\u{0ABF}".as_bytes();
    let mut out = Vec::new();
    let n = v.len();
    let mut i = 0usize;
    while i < n {
        if i + 1 < n && v[i].as_slice() == ki {
            let mut k = i + 1;
            while k + 1 < n && v[k].is_empty() {
                k += 1;
            }
            out.extend_from_slice(&v[k]);
            out.extend_from_slice(ki);
            i = k + 1;
        } else {
            out.extend_from_slice(&v[i]);
            i += 1;
        }
    }
    let marks = ["\u{0A81}".as_bytes(), "\u{0A82}".as_bytes()];
    let mut res = Vec::with_capacity(out.len());
    let mut p = 0usize;
    while p < out.len() {
        if p + 6 <= out.len()
            && marks.iter().any(|&m| &out[p..p + 3] == m)
            && &out[p + 3..p + 6] == ki
        {
            res.extend_from_slice(ki);
            res.extend_from_slice(&out[p..p + 3]);
            p += 6;
        } else {
            res.push(out[p]);
            p += 1;
        }
    }
    res
}

fn replace_delimited(
    s: &[u8],
    caret_first: bool,
    mut body: impl FnMut(usize) -> Option<(usize, Vec<u8>)>,
) -> Vec<u8> {
    let nl = b'\n';
    let mut out = Vec::with_capacity(s.len());
    let mut pos = 0usize;
    let order = if caret_first {
        [true, false]
    } else {
        [false, true]
    };
    let mut p = 0usize;
    while p <= s.len() {
        let mut matched = None;
        for use_caret in order {
            let start = if use_caret {
                if p != 0 {
                    continue;
                }
                0
            } else {
                if p >= s.len() || s[p] != nl {
                    continue;
                }
                p + 1
            };
            let Some((end, replacement)) = body(start) else {
                continue;
            };
            let mut r = if use_caret { Vec::new() } else { vec![nl] };
            r.extend_from_slice(&replacement);
            if end == s.len() {
                matched = Some((end, r));
                break;
            }
            if end < s.len() && s[end] == nl {
                r.push(nl);
                matched = Some((end + 1, r));
                break;
            }
        }
        if let Some((end, repl)) = matched {
            out.extend_from_slice(&s[pos..p]);
            out.extend_from_slice(&repl);
            pos = end;
            p = end;
            if p == s.len() {
                break;
            }
            continue;
        }
        p += 1;
    }
    out.extend_from_slice(&s[pos.min(s.len())..]);
    out
}

fn join_kannada(v: &[Vec<u8>]) -> Vec<u8> {
    let nl = b'\n';
    let cr = b'\r';
    let mut s = Vec::new();
    for (i, p) in v.iter().enumerate() {
        if i > 0 {
            s.push(nl);
        }
        s.extend_from_slice(p);
    }
    let mut collapsed = Vec::with_capacity(s.len());
    for c in s {
        if !(c == nl && collapsed.last() == Some(&nl)) {
            collapsed.push(c);
        }
    }
    let mut s = collapsed;
    let sub_ra = "\u{0CCD}\u{0CB0}".as_bytes();
    let vowels = ["\u{0CBE}".as_bytes(), "\u{0CC1}".as_bytes()];

    let s1 = s.clone();
    s = replace_delimited(&s1, false, |q| {
        for &vowel in &vowels {
            let e = q + vowel.len();
            if e + 1 + sub_ra.len() <= s1.len()
                && &s1[q..e] == vowel
                && s1[e] == nl
                && &s1[e + 1..e + 1 + sub_ra.len()] == sub_ra
            {
                let mut rep = Vec::with_capacity(sub_ra.len() + 1 + vowel.len());
                rep.extend_from_slice(sub_ra);
                rep.push(nl);
                rep.extend_from_slice(vowel);
                return Some((e + 1 + sub_ra.len(), rep));
            }
        }
        None
    });

    let s2 = s.clone();
    s = replace_delimited(&s2, true, |q| {
        let mut e = q;
        while e < s2.len() && s2[e] != nl && s2[e] != cr {
            e += 1;
        }
        if e + 1 + sub_ra.len() <= s2.len()
            && s2[e] == nl
            && &s2[e + 1..e + 1 + sub_ra.len()] == sub_ra
        {
            let mut rep = Vec::with_capacity(sub_ra.len() + 1 + (e - q));
            rep.extend_from_slice(sub_ra);
            rep.push(nl);
            rep.extend_from_slice(&s2[q..e]);
            return Some((e + 1 + sub_ra.len(), rep));
        }
        None
    });

    let s3 = s.clone();
    s = replace_delimited(&s3, false, |q| {
        if q + sub_ra.len() <= s3.len() && &s3[q..q + sub_ra.len()] == sub_ra {
            return Some((q + sub_ra.len(), "\u{0CB0}\u{0CCD}".as_bytes().to_vec()));
        }
        None
    });

    s.retain(|&c| c != nl);
    s
}

fn join_tamil(input: &[Vec<u8>]) -> Vec<u8> {
    let mut v: Vec<Vec<u8>> = input.iter().filter(|s| !s.is_empty()).cloned().collect();
    let left = [
        "\u{0BC6}".as_bytes(),
        "\u{0BC7}".as_bytes(),
        "\u{0BC8}".as_bytes(),
    ];
    let mut i = 0usize;
    while i < v.len() {
        if left.contains(&v[i].as_slice()) && i + 1 < v.len() {
            v.swap(i, i + 1);
            i += 1;
        }
        i += 1;
    }
    concat(&v)
}

fn is_telugu_non_sep_mark(c: u32) -> bool {
    (0x0C3E..=0x0C44).contains(&c)
        || (0x0C46..=0x0C4C).contains(&c)
        || c == 0x0C55
        || c == 0x0C56
        || c == 0x0C62
        || c == 0x0C63
        || c == 0x0C00
}

fn join_telugu(input: &[Vec<u8>]) -> Vec<u8> {
    let mut v: Vec<Vec<u8>> = input.iter().filter(|s| !s.is_empty()).cloned().collect();
    let virama = "\u{0C4D}".as_bytes();
    let n = v.len();
    let mut i = 0usize;
    while i < n {
        let cps = scalars(&v[i]);
        let mut m = cps.len();
        while m > 0 && is_telugu_non_sep_mark(cps[m - 1]) {
            m -= 1;
        }
        if m == cps.len() {
            i += 1;
            continue;
        }
        let base_bytes: usize = cps[..m].iter().map(|&c| utf8_len(c)).sum();
        let mut base = v[i][..base_bytes].to_vec();
        let marks = v[i][base_bytes..].to_vec();
        let mut j = i + 1;
        let mut k = i;
        while j < n && v[j].len() >= 3 && v[j].starts_with(virama) {
            let mut combined = base;
            combined.extend_from_slice(&v[j]);
            v[k] = combined;
            base = Vec::new();
            j += 1;
            k += 1;
        }
        let mut last = base;
        last.extend_from_slice(&marks);
        v[k] = last;
        i = k + 1;
    }
    concat(&v)
}

fn join_bengali(input: &[Vec<u8>]) -> Vec<u8> {
    let mut v: Vec<Vec<u8>> = input.iter().filter(|s| !s.is_empty()).cloned().collect();
    let n = v.len();
    let hasants = [
        "\u{09CD}".as_bytes(),
        "\u{09CD}\u{200C}".as_bytes(),
        "\u{09CD}\u{200D}".as_bytes(),
    ];
    let ya_phalas = [
        "\u{09CD}\u{09AF}".as_bytes(),
        "\u{09CD}\u{200C}\u{09AF}".as_bytes(),
        "\u{09CD}\u{200D}\u{09AF}".as_bytes(),
    ];
    let pre_base = [
        "\u{09BF}".as_bytes(),
        "\u{09C7}".as_bytes(),
        "\u{09C8}".as_bytes(),
    ];
    let candrabindu = "\u{0981}".as_bytes();
    let mut i = 0usize;
    while i < n {
        if !pre_base.contains(&v[i].as_slice()) || i + 1 >= n {
            i += 1;
            continue;
        }
        let saved = v[i].clone();
        let mut src = i + 1;
        let mut dst = i;
        while src < n && hasants.iter().any(|&h| v[src].ends_with(h)) {
            v[dst] = v[src].clone();
            dst += 1;
            src += 1;
        }
        if src == n {
            v[dst] = saved;
            break;
        }
        v[dst] = v[src].clone();
        let mut next = src;
        if src + 1 < n && ya_phalas.contains(&v[src + 1].as_slice()) {
            v[src] = v[src + 1].clone();
            next = src + 1;
        }
        v[next] = saved;
        if v[next - 1].ends_with(candrabindu) {
            let new_len = v[next - 1].len() - 3;
            v[next - 1].truncate(new_len);
            v[next].extend_from_slice(candrabindu);
        }
        i = next + 1;
    }
    concat(&v)
}

enum ManipKind {
    Join(fn(&[Vec<u8>]) -> Vec<u8>, &'static [(&'static str, &'static str)]),
    Mirror,
}

fn normalize(norm: &[(&str, &str)], s: &mut Vec<u8>) {
    for &(composed, decomposed) in norm {
        let comp = composed.as_bytes();
        let dec = decomposed.as_bytes();
        let mut out = Vec::with_capacity(s.len());
        let mut pos = 0usize;
        while let Some(f) = find_bytes(s, dec, pos) {
            out.extend_from_slice(&s[pos..f]);
            out.extend_from_slice(comp);
            pos = f + dec.len();
        }
        out.extend_from_slice(&s[pos..]);
        *s = out;
    }
}

fn align_text_to_pieces(
    text: &[u8],
    pieces: &[Piece],
    first: usize,
    last: usize,
) -> Option<Vec<usize>> {
    let mut positions: HashMap<u32, VecDeque<usize>> = HashMap::new();
    for (i, c) in scalars(text).into_iter().enumerate() {
        positions.entry(c).or_default().push_back(i);
    }
    let mut order = Vec::with_capacity(last - first + 1);
    for (offset, p) in pieces[first..=last].iter().enumerate() {
        let mut min_pos = text.len() + 1;
        for c in scalars(&p.text) {
            let list = positions.get_mut(&c)?;
            min_pos = min_pos.min(list.pop_front().unwrap());
            if list.is_empty() {
                positions.remove(&c);
            }
        }
        order.push((offset, min_pos));
    }
    if !positions.is_empty() {
        return None;
    }
    stable_sort(&mut order, |a, b| a.1 < b.1);
    let mut alignment = vec![0usize; order.len()];
    for (r, (piece, _)) in order.into_iter().enumerate() {
        alignment[piece] = r;
    }
    Some(alignment)
}

fn map_symbols(symbols: &mut [Piece]) -> bool {
    let joined = concat(&symbols.iter().map(|p| p.text.clone()).collect::<Vec<_>>());
    let output = mirror_rtl_text(&String::from_utf8_lossy(&joined)).into_bytes();
    let cps = scalars(&output);
    if cps.len() != scalars(&joined).len() {
        return false;
    }
    let mut pos = 0usize;
    let mut byte = 0usize;
    for sym in symbols.iter_mut() {
        if sym.text.is_empty() {
            continue;
        }
        let mut len = 0usize;
        for _ in 0..scalars(&sym.text).len() {
            len += utf8_len(cps[pos]);
            pos += 1;
        }
        sym.text = output[byte..byte + len].to_vec();
        byte += len;
    }
    true
}

fn join_symbols(kind: &ManipKind, symbols: &mut Vec<Piece>) -> bool {
    match kind {
        ManipKind::Mirror => map_symbols(symbols),
        ManipKind::Join(join_fn, norm) => {
            let inputs: Vec<Vec<u8>> = symbols.iter().map(|p| p.text.clone()).collect();
            let output = join_fn(&inputs);
            if output == concat(&inputs) {
                let mut normalized = output.clone();
                normalize(norm, &mut normalized);
                if normalized == output {
                    return true;
                }
            }
            let mut joined = Vec::new();
            let mut offset = 0usize;
            let mut pos = 0usize;
            let n = symbols.len();
            while offset < output.len() {
                if pos >= n {
                    return false;
                }
                let mut j = pos;
                let mut len = 0usize;
                let alignment;
                loop {
                    if j >= n {
                        return false;
                    }
                    len += inputs[j].len();
                    if offset + len > output.len() {
                        return false;
                    }
                    if let Some(a) = align_text_to_pieces(&output[offset..offset + len], symbols, pos, j)
                    {
                        let rest = &output[offset..];
                        let mut straddles = false;
                        for &(_, dec) in *norm {
                            let db = dec.as_bytes();
                            if let Some(f) = find_bytes(rest, db, 0)
                                && f < len
                                && f + db.len() > len
                            {
                                straddles = true;
                                break;
                            }
                        }
                        if !straddles {
                            alignment = a;
                            break;
                        }
                    }
                    j += 1;
                }
                if j == pos {
                    let mut p = symbols[pos].clone();
                    if !norm.is_empty() {
                        normalize(norm, &mut p.text);
                    }
                    joined.push(p);
                } else {
                    let mut slots: Vec<Vec<usize>> = vec![Vec::new(); j - pos + 1];
                    for k in pos..=j {
                        slots[alignment[k - pos]] = symbols[k].atoms.clone();
                    }
                    let mut p = Piece {
                        text: output[offset..offset + len].to_vec(),
                        atoms: slots.into_iter().flatten().collect(),
                    };
                    if !norm.is_empty() {
                        normalize(norm, &mut p.text);
                    }
                    joined.push(p);
                }
                offset += len;
                pos = j + 1;
            }
            *symbols = joined;
            true
        }
    }
}

const BENGALI_NORM: &[(&str, &str)] = &[
    ("\u{09CB}", "\u{09C7}\u{09BE}"),
    ("\u{09CC}", "\u{09C7}\u{09D7}"),
];
const TAMIL_NORM: &[(&str, &str)] = &[
    ("\u{0B94}", "\u{0B92}\u{0BD7}"),
    ("\u{0BCA}", "\u{0BC6}\u{0BBE}"),
    ("\u{0BCB}", "\u{0BC7}\u{0BBE}"),
    ("\u{0BCC}", "\u{0BC6}\u{0BD7}"),
];

pub fn join_symbols_logical(symbols: &mut Vec<RecSymbol>) {
    let manipulators = [
        ManipKind::Join(join_bengali, BENGALI_NORM),
        ManipKind::Join(join_devanagari, &[]),
        ManipKind::Join(join_gujarati, &[]),
        ManipKind::Join(join_kannada, &[]),
        ManipKind::Mirror,
        ManipKind::Join(join_tamil, TAMIL_NORM),
        ManipKind::Join(join_telugu, &[]),
    ];
    let mut pieces: Vec<Piece> = symbols
        .iter()
        .enumerate()
        .map(|(idx, s)| Piece {
            text: s.text.as_bytes().to_vec(),
            atoms: vec![idx],
        })
        .collect();
    for m in manipulators.iter().rev() {
        if !join_symbols(m, &mut pieces) {
            return;
        }
    }
    let changed = pieces.len() != symbols.len()
        || pieces
            .iter()
            .zip(symbols.iter())
            .any(|(p, s)| p.text.as_slice() != s.text.as_bytes());
    if !changed {
        return;
    }
    let mut out = Vec::with_capacity(pieces.len());
    for p in pieces {
        let mut s = RecSymbol {
            text: String::from_utf8_lossy(&p.text).into_owned(),
            ..Default::default()
        };
        let mut labels = p.atoms;
        labels.sort_unstable();
        let mut x0 = i32::MAX;
        let mut y0 = i32::MAX;
        let mut x1 = i32::MIN;
        let mut y1 = i32::MIN;
        let mut conf = 1.0f64;
        for &a in &labels {
            let at = &symbols[a];
            x0 = x0.min(at.box_.left);
            y0 = y0.min(at.box_.top);
            x1 = x1.max(at.box_.left + at.box_.width);
            y1 = y1.max(at.box_.top + at.box_.height);
            conf *= at.confidence as f64;
        }
        if labels.len() == 1 {
            s.box_ = symbols[labels[0]].box_.clone();
        } else if !labels.is_empty() {
            s.box_ = symbols[labels[0]].box_.clone();
            s.box_.left = x0;
            s.box_.top = y0;
            s.box_.width = x1 - x0;
            s.box_.height = y1 - y0;
        }
        s.confidence = conf as f32;
        if labels.len() == 1 {
            let atom_text = symbols[labels[0]].text.as_bytes();
            let now = scalars(&p.text);
            let atom = scalars(atom_text);
            s.mirrored = p.text.as_slice() != atom_text
                && now.len() == 1
                && atom.len() == 1
                && bidi_mirror_glyph(now[0]) == atom[0];
        }
        out.push(s);
    }
    *symbols = out;
}
