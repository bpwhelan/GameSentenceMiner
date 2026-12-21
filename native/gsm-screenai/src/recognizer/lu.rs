// Eigen's PartialPivLU<MatrixXf> for ApplyThinPlateSplineWarp.

fn unblocked_lu(a: &mut [f32], n: usize, r0: usize, c0: usize, w: usize) -> Vec<usize> {
    let rows = n - r0;
    let size = rows.min(w);
    let endk = if rows == w { size.saturating_sub(1) } else { size };
    let mut piv: Vec<usize> = (0..size).map(|k| r0 + k).collect();
    for k in 0..endk {
        let col = c0 + k;
        let row = r0 + k;
        let mut best = row;
        let mut best_score = a[col * n + row].abs();
        for i in (row + 1)..n {
            let s = a[col * n + i].abs();
            if s > best_score {
                best_score = s;
                best = i;
            }
        }
        piv[k] = best;
        if best_score != 0.0 {
            if best != row {
                for j in c0..(c0 + w) {
                    a.swap(j * n + row, j * n + best);
                }
            }
            let pivot = a[col * n + row];
            for i in (row + 1)..n {
                a[col * n + i] /= pivot;
            }
        }
        if row + 1 < n {
            for j in (col + 1)..(c0 + w) {
                let u = a[j * n + row];
                for i in (row + 1)..n {
                    a[j * n + i] -= u * a[col * n + i];
                }
            }
        }
    }
    piv
}

#[inline(always)]
fn gebp_dot(lhs: impl Fn(usize) -> f32, rhs: impl Fn(usize) -> f32, depth: usize, mode: u8) -> f32 {
    match mode {
        1 => {
            let peeled = depth & !7;
            let mut c = 0.0f32;
            let mut d = 0.0f32;
            let mut k = 0usize;
            while k < peeled {
                c = lhs(k).mul_add(rhs(k), c);
                d = lhs(k + 1).mul_add(rhs(k + 1), d);
                k += 2;
            }
            c += d;
            while k < depth {
                c = lhs(k).mul_add(rhs(k), c);
                k += 1;
            }
            c
        }
        2 => {
            let mut c = [0.0f32; 4];
            let end4 = (depth / 4) * 4;
            let mut k = 0usize;
            while k < end4 {
                for q in 0..4 {
                    c[q] = lhs(k + q).mul_add(rhs(k + q), c[q]);
                }
                k += 4;
            }
            let mut s = (c[0] + c[1]) + (c[2] + c[3]);
            while k < depth {
                s = lhs(k).mul_add(rhs(k), s);
                k += 1;
            }
            s
        }
        _ => {
            let mut c = 0.0f32;
            for k in 0..depth {
                c = lhs(k).mul_add(rhs(k), c);
            }
            c
        }
    }
}

fn gebp_sub(
    rows: usize,
    cols: usize,
    depth: usize,
    lhs: impl Fn(usize, usize) -> f32,
    rhs: impl Fn(usize, usize) -> f32,
    mut res: impl FnMut(usize, usize, f32),
) {
    let mc3 = (rows / 12) * 12;
    let mc2 = mc3 + ((rows - mc3) / 8) * 8;
    let mc1 = mc2 + ((rows - mc2) / 4) * 4;
    let mc_half = mc1 + ((rows - mc1) / 2) * 2;
    let cols8 = (cols / 8) * 8;
    let cols4 = (cols / 4) * 4;
    for i in 0..rows {
        for j in 0..cols {
            let mut mode = 0u8;
            if j >= cols8 && j < cols4 {
                if i >= mc2 && i < mc_half {
                    mode = 1;
                } else if i >= mc_half {
                    mode = 2;
                }
            }
            res(i, j, gebp_dot(|q| lhs(i, q), |q| rhs(q, j), depth, mode));
        }
    }
}

fn dot_redux(count: usize, term: impl Fn(usize) -> f32) -> f32 {
    if count < 16 {
        let mut s = term(0);
        for q in 1..count {
            s += term(q);
        }
        return s;
    }
    let mut acc = [0.0f32; 8];
    for (l, slot) in acc.iter_mut().enumerate() {
        *slot = term(l);
    }
    let end = count - (count % 8);
    let mut q = 8usize;
    while q < end {
        for l in 0..8 {
            acc[l] += term(q + l);
        }
        q += 8;
    }
    while q < count {
        acc[0] += term(q);
        q += 1;
    }
    ((acc[0] + acc[1]) + (acc[2] + acc[3])) + ((acc[4] + acc[5]) + (acc[6] + acc[7]))
}

fn lu_decompose(a: &mut [f32], n: usize) -> Vec<usize> {
    if n <= 16 {
        return unblocked_lu(a, n, 0, 0, n);
    }
    let block_size = ((n / 8 / 16) * 16).clamp(8, 256);
    let mut trans = vec![0usize; n];
    let mut k = 0usize;
    while k < n {
        let bs = (n - k).min(block_size);
        let tsize = n - k - bs;
        let piv = unblocked_lu(a, n, k, k, bs);
        trans[k..k + bs].copy_from_slice(&piv[..bs]);
        for j in (0..k).chain((k + bs)..n) {
            for i in k..(k + bs) {
                if trans[i] != i {
                    a.swap(j * n + i, j * n + trans[i]);
                }
            }
        }
        if tsize > 0 {
            let packet_cols = if tsize >= 4 { (tsize / 4) * 4 } else { 0 };
            for jj in 0..tsize {
                let j = k + bs + jj;
                if tsize < 4 {
                    let mut k1 = 0usize;
                    while k1 < bs {
                        let w = (bs - k1).min(12);
                        for c in k1..(k1 + w) {
                            let y = a[j * n + k + c];
                            for r in (c + 1)..(k1 + w) {
                                a[j * n + k + r] -= y * a[(k + c) * n + k + r];
                            }
                        }
                        for r in (k1 + w)..bs {
                            let mut acc = 0.0f32;
                            for c in k1..(k1 + w) {
                                acc = a[(k + c) * n + k + r].mul_add(a[j * n + k + c], acc);
                            }
                            a[j * n + k + r] -= acc;
                        }
                        k1 += w;
                    }
                    continue;
                }
                for r in 1..bs {
                    for c in 0..r {
                        let l = a[(k + c) * n + k + r];
                        let y = a[j * n + k + c];
                        if jj < packet_cols {
                            a[j * n + k + r] = (-l).mul_add(y, a[j * n + k + r]);
                        } else {
                            a[j * n + k + r] -= y * l;
                        }
                    }
                }
            }
            let r0 = k + bs;
            if bs + tsize + tsize < 20 {
                let packet_rows = (tsize / 4) * 4;
                for jj in 0..tsize {
                    for ii in 0..tsize {
                        let acc = if ii < packet_rows {
                            let mut s = 0.0f32;
                            for q in 0..bs {
                                s = a[(k + q) * n + r0 + ii]
                                    .mul_add(a[(r0 + jj) * n + k + q], s);
                            }
                            s
                        } else {
                            dot_redux(bs, |q| {
                                a[(k + q) * n + r0 + ii] * a[(r0 + jj) * n + k + q]
                            })
                        };
                        a[(r0 + jj) * n + r0 + ii] -= acc;
                    }
                }
            } else {
                let mut snapshot = a.to_vec();
                gebp_sub(
                    tsize,
                    tsize,
                    bs,
                    |i, q| a[(k + q) * n + r0 + i],
                    |q, j| a[(r0 + j) * n + k + q],
                    |i, j, v| {
                        snapshot[(r0 + j) * n + r0 + i] -= v;
                    },
                );
                a.copy_from_slice(&snapshot);
            }
        }
        k += bs;
    }
    trans
}

pub fn lu_solve(a: &mut [f32], n: usize, rhs: &mut [f32], m: usize) {
    let perm = lu_decompose(a, n);
    for (k, &pk) in perm.iter().enumerate() {
        if pk != k {
            for j in 0..m {
                rhs.swap(j * n + k, j * n + pk);
            }
        }
    }
    const PANEL: usize = 12;
    for j in 0..m {
        let o = j * n;
        let mut k1 = 0usize;
        while k1 < n {
            let w = (n - k1).min(PANEL);
            for k in k1..(k1 + w) {
                let x = rhs[o + k];
                for i in (k + 1)..(k1 + w) {
                    rhs[o + i] -= x * a[k * n + i];
                }
            }
            if k1 + w < n {
                for i in (k1 + w)..n {
                    let mut acc = 0.0f32;
                    for k in k1..(k1 + w) {
                        acc = a[k * n + i].mul_add(rhs[o + k], acc);
                    }
                    rhs[o + i] -= acc;
                }
            }
            k1 += w;
        }
        let mut top = n;
        while top > 0 {
            let w = top.min(PANEL);
            let start = top - w;
            for k in (start..top).rev() {
                let x = rhs[o + k] * (1.0 / a[k * n + k]);
                rhs[o + k] = x;
                for i in start..k {
                    rhs[o + i] -= x * a[k * n + i];
                }
            }
            if start > 0 {
                for i in 0..start {
                    let mut acc = 0.0f32;
                    for k in start..top {
                        acc = a[k * n + i].mul_add(rhs[o + k], acc);
                    }
                    rhs[o + i] -= acc;
                }
            }
            top = start;
        }
    }
}
