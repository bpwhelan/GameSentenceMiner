//! Bounded binary search for an approximate animated AVIF size using encoded samples.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AvifParameters {
    pub fps: u32,
    pub width: u32,
    pub crf: u32,
}

pub fn size_candidates(caps: AvifParameters, priority: &str) -> Vec<AvifParameters> {
    let mut candidates = vec![caps];
    let mut current = caps;
    let min_width = caps.width.min(240);
    let max_crf = caps.crf.max(56);

    if priority == "balanced" {
        while current.fps > 1 || current.width > min_width || current.crf < max_crf {
            let next_fps = ((current.fps as f64 * 0.85) as u32).max(1);
            let next_width = ((((current.width as f64 * 0.90) as u32) / 2) * 2).max(min_width);
            let next_crf = (current.crf + 2).min(max_crf);
            current = AvifParameters {
                fps: next_fps,
                width: next_width,
                crf: next_crf,
            };
            candidates.push(current);
        }
        return candidates;
    }

    let stages: [&str; 2] = if priority == "prefer_fps" {
        ["detail", "fps"]
    } else {
        ["fps", "detail"]
    };
    for stage in stages {
        if stage == "fps" {
            while current.fps > 1 {
                current.fps = ((current.fps as f64 * 0.75) as u32).max(1);
                candidates.push(current);
            }
        } else {
            while current.crf < max_crf {
                current.crf = (current.crf + 2).min(max_crf);
                candidates.push(current);
            }
            while current.width > min_width {
                current.width = ((((current.width as f64 * 0.75) as u32) / 2) * 2).max(min_width);
                candidates.push(current);
            }
        }
    }
    candidates
}

pub fn choose_size_parameters<F>(
    candidates: &[AvifParameters],
    target_bytes: u64,
    mut estimate: F,
) -> Result<(AvifParameters, u64), String>
where
    F: FnMut(AvifParameters) -> Result<u64, String>,
{
    let first_size = estimate(candidates[0])?;
    if first_size <= target_bytes || candidates.len() == 1 {
        return Ok((candidates[0], first_size));
    }
    let first = candidates[0];
    let quality_steps = candidates
        .iter()
        .take_while(|p| p.fps == first.fps && p.width == first.width)
        .count();
    // At constant resolution and frame rate size typically falls exponentially
    // with CRF. Use that only to pick a first probe, then verify its neighbor.
    let mut hint = if quality_steps > 1 {
        let ratio = first_size as f64 / target_bytes.max(1) as f64;
        let crf = f64::from(first.crf) + 12.0 * ratio.log2();
        Some(
            candidates[..quality_steps]
                .partition_point(|p| f64::from(p.crf) < crf)
                .clamp(1, quality_steps - 1),
        )
    } else {
        None
    };
    let mut lower = 0;
    let mut upper = candidates.len(); // No candidate is known to fit yet.
    let mut best = (first, first_size);
    let mut check_neighbor = hint.is_some();
    while upper - lower > 1 {
        let index = hint.take().unwrap_or((lower + upper) / 2);
        let params = candidates[index];
        let size = estimate(params)?;
        if size <= target_bytes {
            best = (params, size);
            upper = index;
            if check_neighbor {
                hint = Some(index - 1);
            }
        } else {
            lower = index;
            if index + 1 == candidates.len() {
                return Ok((params, size)); // Even the smallest candidate exceeds the budget.
            }
            if check_neighbor {
                hint = Some(index + 1);
            }
        }
        check_neighbor = false;
    }
    Ok(best)
}

pub fn sample_ranges(start: f64, duration: f64) -> Vec<(f64, f64)> {
    // For short clips, one full encode avoids repeated seeks and measures the
    // actual size. The winning encode can then be used as the final file.
    if duration <= 6.0 {
        return vec![(start, duration)];
    }
    vec![
        (start, 1.0),
        (start + (duration - 1.0) / 2.0, 1.0),
        (start + duration - 1.0, 1.0),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn candidates_and_binary_search() {
        let caps = AvifParameters {
            fps: 15,
            width: 960,
            crf: 28,
        };
        let c = size_candidates(caps, "balanced");
        assert!(c.len() > 5);
        assert_eq!(c.last().unwrap().fps, 1);
        assert_eq!(c.last().unwrap().width, 240);
        assert_eq!(c.last().unwrap().crf, 56);
        let (picked, _) = choose_size_parameters(&c, 50_000, |p| {
            Ok((p.fps as u64) * (p.width as u64) * (64 - p.crf as u64))
        })
        .unwrap();
        assert!((picked.fps as u64) * (picked.width as u64) * (64 - picked.crf as u64) <= 50_000);
    }

    #[test]
    fn short_clips_use_a_full_encode_and_long_clips_sample_across_the_window() {
        assert_eq!(sample_ranges(120.0, 6.0), vec![(120.0, 6.0)]);
        assert_eq!(
            sample_ranges(120.0, 7.0),
            vec![(120.0, 1.0), (123.0, 1.0), (126.0, 1.0)]
        );
    }

    #[test]
    fn search_returns_the_first_fit_without_repeating_any_encode() {
        let caps = AvifParameters {
            fps: 30,
            width: 960,
            crf: 28,
        };
        for priority in ["prefer_fps", "prefer_detail", "balanced"] {
            let candidates = size_candidates(caps, priority);
            for boundary in 0..=candidates.len() {
                let mut sampled = vec![false; candidates.len()];
                let size = |i: usize| 100 * (candidates.len() - i) as u64;
                let (params, bytes) = choose_size_parameters(&candidates, size(boundary), |p| {
                    let i = candidates.iter().position(|v| *v == p).unwrap();
                    assert!(!sampled[i]);
                    sampled[i] = true;
                    Ok(size(i))
                })
                .unwrap();
                let expected = boundary.min(candidates.len() - 1);
                assert_eq!((params, bytes), (candidates[expected], size(expected)));
            }
        }
    }
}
