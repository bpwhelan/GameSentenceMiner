//! Character comparisons for OCR. Keep difflib's earliest-a/earliest-b
//! tie breaking for matching blocks. Indel similarity uses the LCS separately.

use smallvec::SmallVec;
use std::collections::HashMap;

/// Exact bit-parallel longest common subsequence (Hyyrö's recurrence).
/// Process 64 columns at a time. Only one carry per row crosses a block
/// boundary, so ordinary OCR lines need no heap storage or character vectors.
pub(crate) fn lcs_len(long: &str, short: &str, short_len: usize) -> usize {
    // Typewriter text often differs only at one end or in a few middle glyphs.
    fn common_bytes(pairs: impl Iterator<Item = (char, char)>) -> usize {
        pairs
            .take_while(|(a, b)| a == b)
            .map(|(a, _)| a.len_utf8())
            .sum()
    }
    let prefix = common_bytes(long.chars().zip(short.chars()));
    let (long, short) = (&long[prefix..], &short[prefix..]);
    let suffix = common_bytes(long.chars().rev().zip(short.chars().rev()));
    let (long, short) = (&long[..long.len() - suffix], &short[..short.len() - suffix]);
    if short.is_empty() {
        return short_len;
    }
    let rows = short.chars().count();
    let mut score = short_len - rows;
    let mut carries = SmallVec::<[bool; 256]>::new();
    carries.resize(rows, false);
    let mut columns = long.chars();
    while !columns.as_str().is_empty() {
        // At most 64 distinct Unicode scalars. A half-full table always has
        // an empty slot. A zero mask denotes emptiness, including for NUL.
        let mut masks = [0u64; 128];
        let mut keys = ['\0'; 128];
        let slot = |ch: char, keys: &[char; 128], masks: &[u64; 128]| {
            let mut i = ((ch as u32).wrapping_mul(0x9e37_79b9) >> 25) as usize;
            while masks[i] != 0 && keys[i] != ch {
                i = (i + 1) & 127;
            }
            i
        };
        for (i, ch) in columns.by_ref().take(64).enumerate() {
            let index = slot(ch, &keys, &masks);
            keys[index] = ch;
            masks[index] |= 1 << i;
        }
        // A zero bit marks an increase in the LCS along this row. Adding
        // the matching positions propagates an increase to the next word.
        let mut state = u64::MAX;
        for (ch, carry) in short.chars().zip(carries.iter_mut()) {
            let matches = state & masks[slot(ch, &keys, &masks)];
            let (sum, overflow) = state.carrying_add(matches, *carry);
            state = sum | (state - matches);
            *carry = overflow;
        }
        score += state.count_zeros() as usize;
    }
    score
}

type Block = (usize, usize, usize);
// Most characters of a dialogue line occur once or twice.
type Positions = HashMap<char, SmallVec<[usize; 2]>, foldhash::fast::RandomState>;

#[derive(Debug, PartialEq)]
pub struct MatchMetrics {
    pub covered: usize,
    pub longest: usize,
    pub matched: usize,
    pub reference_len: usize,
    pub candidate_len: usize,
}

fn longest_match(
    a: &[char],
    positions: &Positions,
    row: &mut [(usize, usize)],
    alo: usize,
    ahi: usize,
    blo: usize,
    bhi: usize,
) -> Block {
    let mut best = (alo, blo, 0);
    // Absolute coordinates allow every subproblem to reuse the same row.
    // Only an entry from i-1 inside this rectangle can extend the match.
    for (i, ch) in a.iter().enumerate().take(ahi).skip(alo) {
        let Some(indices) = positions.get(ch) else {
            continue;
        };
        let start = if blo == 0 {
            0
        } else {
            indices.partition_point(|&j| j < blo)
        };
        let end = if bhi == row.len() {
            indices.len()
        } else {
            indices.partition_point(|&j| j < bhi)
        };
        // Descending j leaves the previous row's j-1 entry intact.
        for &j in indices[start..end].iter().rev() {
            let size = if j > blo && i > alo && row[j - 1].0 == i - 1 {
                row[j - 1].1 + 1
            } else {
                1
            };
            row[j] = (i, size);
            let block = (i + 1 - size, j + 1 - size, size);
            if size > best.2 || (size == best.2 && (block.0, block.1) < (best.0, best.1)) {
                best = block;
            }
        }
    }
    best
}

pub fn match_metrics(reference: &str, candidate: &str, minimum: usize) -> MatchMetrics {
    let reference_len = reference.chars().count();
    let candidate_len = candidate.chars().count();
    let mut metrics = MatchMetrics {
        covered: 0,
        longest: 0,
        matched: 0,
        reference_len,
        candidate_len,
    };
    if reference == candidate {
        metrics.covered = if reference_len >= minimum {
            reference_len
        } else {
            0
        };
        metrics.longest = reference_len;
        metrics.matched = reference_len;
        return metrics;
    }
    for (_, _, size) in blocks(reference, candidate, reference_len, candidate_len) {
        metrics.matched += size;
        metrics.longest = metrics.longest.max(size);
        if size >= minimum {
            metrics.covered += size;
        }
    }
    metrics
}

/// Difflib-compatible matching spans, shared by retries and character correction.
pub fn matching_blocks(reference: &str, candidate: &str) -> Vec<(usize, usize, usize)> {
    blocks(
        reference,
        candidate,
        reference.chars().count(),
        candidate.chars().count(),
    )
}

fn blocks(reference: &str, candidate: &str, a_len: usize, b_len: usize) -> Vec<Block> {
    if a_len == 0 || b_len == 0 {
        return Vec::new();
    }
    if reference == candidate {
        return vec![(0, 0, a_len)];
    }
    let mut a = Vec::with_capacity(a_len);
    a.extend(reference.chars());
    let mut positions = Positions::with_capacity_and_hasher(b_len.min(48), Default::default());
    for (j, ch) in candidate.chars().enumerate() {
        positions.entry(ch).or_default().push(j);
    }
    let mut row = vec![(usize::MAX, 0); b_len];
    let mut pending = SmallVec::<[_; 8]>::new();
    pending.push((0, a_len, 0, b_len));
    let mut blocks = Vec::new();
    while let Some((alo, ahi, blo, bhi)) = pending.pop() {
        let (i, j, size) = longest_match(&a, &positions, &mut row, alo, ahi, blo, bhi);
        if size == 0 {
            continue;
        }
        blocks.push((i, j, size));
        if alo < i && blo < j {
            pending.push((alo, i, blo, j));
        }
        if i + size < ahi && j + size < bhi {
            pending.push((i + size, ahi, j + size, bhi));
        }
    }
    blocks.sort_unstable();
    blocks.dedup_by(|block, last| {
        if last.0 + last.2 == block.0 && last.1 + last.2 == block.1 {
            last.2 += block.2;
            true
        } else {
            false
        }
    });
    blocks
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn word_parallel_lcs_matches_scalar_scores_at_block_boundaries() {
        let mut seed = 12345u32;
        let mut make = |len, alphabet: &[char]| -> String {
            (0..len)
                .map(|_| {
                    seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                    alphabet[seed as usize % alphabet.len()]
                })
                .collect()
        };
        // Include matching hash slots, repeated glyphs, NUL and non-BMP characters.
        let alphabet: Vec<_> = "日あ😀𠀀\0文語無日，abc".chars().chain('!'..='~').collect();
        for n in [1, 2, 31, 63, 64, 65, 95, 127, 128, 129, 255, 256, 257, 351] {
            for size in [2, 5, 13, alphabet.len()] {
                let a = make(n + 30, &alphabet[..size]);
                let b = make(n, &alphabet[..size]);
                let mut row = vec![0; n + 1];
                for ac in a.chars() {
                    let mut diagonal = 0;
                    for (j, bc) in b.chars().enumerate() {
                        let previous = row[j + 1];
                        row[j + 1] = if ac == bc {
                            diagonal + 1
                        } else {
                            previous.max(row[j])
                        };
                        diagonal = previous;
                    }
                }
                assert_eq!(lcs_len(&a, &b, n), row[n]);
            }
        }
    }

    #[test]
    fn ties_follow_difflib_and_are_asymmetric() {
        assert_eq!(match_metrics("tide", "diet", 1).matched, 1);
        assert_eq!(match_metrics("diet", "tide", 1).matched, 2);
        assert_eq!(match_metrics("ab", "acab", 2).longest, 2);
    }

    #[test]
    fn counts_characters_and_filters_small_blocks() {
        let result = match_metrics("日😀本", "日𠀀本", 2);
        assert_eq!(result.covered, 0);
        assert_eq!(result.longest, 1);
        assert_eq!(result.matched, 2);
        assert_eq!(result.candidate_len, 3);
        assert_eq!(match_metrics("", "", 1).matched, 0);
    }

    #[test]
    fn popular_characters_are_never_junk() {
        let a = "ab".repeat(200);
        let b = "ba".repeat(200);
        assert_eq!(match_metrics(&a, &b, 2).matched, 399);
    }

    #[test]
    fn split_ranges_do_not_extend_across_their_start() {
        assert_eq!(
            matching_blocks("ab日ab日cd日ab", "xab日xyab日zzcd日ab"),
            [(0, 1, 3), (3, 6, 3), (6, 11, 5)]
        );
        assert_eq!(
            matching_blocks("🍡句、句。句。", "句🍡句。句、句。"),
            [(0, 1, 1), (1, 4, 4)]
        );
        assert_eq!(matching_blocks("🍡句", "🍡句"), [(0, 0, 2)]);
        assert!(matching_blocks("", "").is_empty());
    }
}
