//! Compare complete automatic scans, before the user's newline preferences.
use super::{duplicate_chunks, normalize, normalized_chars, number, prefix, ratio};
use serde_json::Value;
use unicode_segmentation::UnicodeSegmentation;

const MIN_INLINE: usize = 5;
const MAX_OVERLAP: usize = 512;
const STOPS: [char; 8] = ['。', '！', '？', '」', '』', '.', '!', '?'];

/// Return a slice of the *original* OCR text. The caller remembers the full
/// screen on delivery, never the suffix or a transient, truncated duplicate.
pub fn new_dialogue<'a>(previous: &str, incoming: &'a str, settings: &Value) -> Option<&'a str> {
    if previous.is_empty() || incoming.is_empty() {
        return Some(incoming);
    }
    if previous == incoming {
        return None;
    }
    let lines = |text: &str| {
        text.lines()
            .map(normalize)
            .filter(|line| !line.is_empty())
            .collect::<Vec<_>>()
    };
    let before = lines(previous);
    let after = lines(incoming);
    let (Some(last), Some(first)) = (before.last(), after.first()) else {
        return (previous.trim() != incoming.trim()).then_some(incoming);
    };
    let old = before.concat();
    let new = after.concat();
    if old.contains(&new) {
        return None;
    }
    let fixed_rows = before
        .iter()
        .zip(&after)
        .take_while(|(a, b)| a == b)
        .count();
    let shared = before[..fixed_rows].iter().map(String::len).sum::<usize>();

    // Check for growth *before* fuzzy duplicate scoring. Even one new
    // character can be a whole reply, or have appeared elsewhere on screen.
    let known = overlap(&old, &new, last, first, settings).or_else(|| {
        // A speaker name can stay above a scrolling box. Require at least
        // one whole repeated dialogue row in addition to the fixed label.
        if shared == 0 || shared == old.len() {
            return None;
        }
        let row = after.get(fixed_rows)?;
        let body = overlap(&old[shared..], &new[shared..], last, row, settings)?;
        (body.len() >= row.len()).then_some(&new[..shared + body.len()])
    });
    if let Some(known) = known {
        // Scrolling can briefly leave just the name and an old bottom row.
        if known.len() == new.len() {
            return None;
        }
        // If a short partial is too ambiguous to trim, retain the whole
        // line instead of losing the newly recognized characters.
        return Some(continuation(incoming, known, previous).unwrap_or(incoming));
    }
    if duplicate_chunks(&before, &old, &after, settings) {
        return None;
    }
    // A fixed block can also stay above a changing bottom line. Require
    // matching whole rows here so two sentences sharing an opening survive.
    if shared > 0
        && new[..shared].chars().count() >= MIN_INLINE
        && let Some(rest) = continuation(incoming, &new[..shared], previous)
    {
        return Some(rest);
    }
    Some(incoming)
}

/// Match only the end of the previous screen to the beginning of the next.
/// Scrolling windows can lose the first rows. Bound the search on long pages.
fn overlap<'a>(
    old: &str,
    new: &'a str,
    last_row: &str,
    first_row: &str,
    settings: &Value,
) -> Option<&'a str> {
    if new.starts_with(old) {
        return Some(&new[..old.len()]);
    }
    let start = old
        .char_indices()
        .rev()
        .nth(MAX_OVERLAP - 1)
        .map_or(0, |(i, _)| i);
    for (i, _) in old[start..].char_indices() {
        let tail = &old[start + i..];
        if !new.starts_with(tail) {
            continue;
        }
        // A short match needs a row boundary. The engine may split a
        // formerly merged paragraph into separate rows on the new scan.
        let len = tail.chars().count();
        if len >= 8
            || (len >= MIN_INLINE && tail.len() >= first_row.len())
            || (len >= 2 && tail.len() >= last_row.len())
        {
            return Some(&new[..tail.len()]);
        }
    }

    // Only try fuzzy alignment at known boundaries, never every possible
    // suffix of the old page.
    fuzzy_prefix(old, new, first_row, settings).or_else(|| {
        if old == last_row {
            None
        } else {
            fuzzy_prefix(last_row, new, first_row, settings)
        }
    })
}

fn fuzzy_prefix<'a>(old: &str, new: &'a str, first_row: &str, settings: &Value) -> Option<&'a str> {
    let n = old.chars().count();
    let m = new.chars().count();
    if !(10..=MAX_OVERLAP).contains(&n) || m <= n {
        return None;
    }
    let same_start = new.starts_with(prefix(old, 2));
    let end = &old[prefix(old, n - 3).len()..];
    let threshold = number(settings, "evolving_prefix_similarity_threshold", 85.)
        .max(number(settings, "duplicate_similarity_threshold", 80.))
        .max(90.)
        .max(100. - 200. / n as f64);
    [n, n - 1, n + 1]
        .into_iter()
        .filter(|&len| len < m)
        .map(|len| prefix(new, len))
        .find(|part| {
            // Inside a line, align both ends. At a whole row of the same
            // length, the line break can confirm one misread edge instead.
            let same_end = part.ends_with(end);
            let whole_row = *part == first_row && part.chars().count() == n;
            ((same_start && same_end) || (whole_row && (same_start || same_end)))
                && ratio(old, part) >= threshold
        })
}

fn continuation<'a>(incoming: &'a str, known: &str, previous: &str) -> Option<&'a str> {
    // NFKC can expand one glyph or compose several. Never use an offset
    // from the normalized string as a byte index into the source.
    let mut remaining = known.chars();
    for (i, glyph) in incoming.grapheme_indices(true) {
        for ch in normalized_chars(glyph) {
            if remaining.next() != Some(ch) {
                return None;
            }
        }
        if !remaining.as_str().is_empty() {
            continue;
        }
        let (matched, tail) = incoming.split_at(i + glyph.len());
        // An incidental suffix match must not cut a new word in half
        // ("a question" followed by "questionable advice").
        if glyph.ends_with(|c: char| c.is_ascii_alphabetic())
            && tail.starts_with(|c: char| c.is_ascii_alphabetic())
        {
            return None;
        }
        let tail = tail.trim_start_matches([' ', '\t', '　']);
        let previous = previous.trim_end();
        // A nameplate or a common short word alone is weak evidence.
        let len = known.chars().count();
        let closed = tail.starts_with(STOPS) && previous.ends_with(STOPS);
        if len <= 8 && !matched.contains('\n') && tail.trim_start().starts_with(['「', '『', '“'])
        {
            return None;
        }
        // Consume the old row's closing punctuation but preserve the next
        // speaker's opening quotes, punctuation and internal line breaks.
        let rest = tail
            .trim_start_matches(|ch| {
                STOPS.contains(&ch)
                    || matches!(ch, '、' | ',' | '，' | '．' | '】' | '）' | ')' | '”' | '’')
                    || (matches!(ch, '…' | '"' | '\'') && previous.ends_with(ch))
            })
            .trim_start_matches([' ', '\t', '　']);
        if len < MIN_INLINE && !closed && (len < 2 || !rest.starts_with(['\r', '\n'])) {
            return None;
        }
        let rest = rest.trim_start();
        return (!rest.is_empty()).then_some(rest);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn replay(frames: &[&str]) -> Vec<String> {
        let mut previous = "";
        let mut delivered = vec![];
        for &frame in frames {
            if let Some(text) = new_dialogue(previous, frame, &json!({})) {
                delivered.push(text.to_owned());
                previous = frame;
            }
        }
        delivered
    }

    #[test]
    fn growing_visual_novel_pages_deliver_each_passage_once() {
        let a = "美也「ん？これは『にいにへ』って宛名で、";
        let b = "玄関に置いてあったの」";
        let c = "橘「え、玄関に？」";
        let d = "美也「多分お隣";
        let e = "さんからのお見舞いじゃないかな？";
        let f = "昨日飲んでみたけど、い～香り";
        for sep in ["", " ", "\n"] {
            let ab = format!("{a}{sep}{b}");
            let abc = format!("{ab}{sep}{c}");
            let de = format!("{d}{sep}{e}");
            let def = format!("{de}{sep}{f}");
            assert_eq!(
                replay(&[a, &ab, &abc, &abc, d, &de, &def]),
                [a, b, c, d, e, f]
            );
        }
        // ScreenAI alternated between small and full-size kana on these
        // rows even though the text at the top of the box hadn't changed.
        let small = a.replace("にいに", "にぃに");
        let ab = format!("{a}{b}");
        let abc = format!("{small}{b}{c}");
        assert_eq!(replay(&[&small, &ab, &abc]), [small.as_str(), b, c]);
    }

    #[test]
    fn a_short_addition_wins_over_whole_line_similarity() {
        let first = "今夜はとても寒いですね。";
        assert_eq!(
            replay(&[first, "今夜はとても寒いですね。え？"]),
            [first, "え？"]
        );
        assert_eq!(
            replay(&[first, "今夜はとても寒いですね。\n「今？」"]),
            [first, "「今？」"]
        );
    }

    #[test]
    fn rewraps_ocr_noise_and_normalization_preserve_the_original_suffix() {
        let a = "美也「これはＡＢＣの\nカフェだよ！」";
        let b = "美也「これはABCのカフェだよ!」　『次は\nどこ？』";
        assert_eq!(replay(&[a, b]), [a, "『次は\nどこ？』"]);
        assert_eq!(
            replay(&[
                "こちらは喫茶店のカフェが",
                "こちらは喫茶店のｶﾌｪか\u{3099}美味しい"
            ]),
            ["こちらは喫茶店のカフェが", "美味しい"]
        );
        assert_eq!(
            replay(&["ここのピザは", "ここのﾋﾟｻﾞは美味しい"]),
            ["ここのピザは", "美味しい"]
        );
        assert_eq!(
            replay(&["Are you there?", "Are you there? please answer."]),
            ["Are you there?", "please answer."]
        );
        let old = "これはとても不思議な話なんです";
        assert_eq!(
            replay(&[old, "これはとでも不思議な話なんです。続きです"]),
            [old, "続きです"]
        );
    }

    #[test]
    fn rolling_lines_and_temporary_dropouts_keep_the_last_full_screen() {
        let ab = "一段目の文章です。\n二段目の文章です。";
        let bc = "二段目の\n文章です。\n新しい行だよ。";
        let cd = "新しい行だよ。さらに次の行！";
        assert_eq!(
            replay(&[ab, "二段目の文章です。", ab, bc, bc, cd]),
            [ab, "新しい行だよ。", "さらに次の行！"]
        );
    }

    #[test]
    fn scrolling_survives_changed_row_boundaries_and_one_interior_misread() {
        assert_eq!(
            replay(&[
                "さっきまで寝てた。お腹が空いた。",
                "お腹が空いた。\n何か食べよう"
            ]),
            ["さっきまで寝てた。お腹が空いた。", "何か食べよう"]
        );
        assert_eq!(
            replay(&["そのまま待って。\nきっと来る", "きっと来る！\n「本当に？」"]),
            ["そのまま待って。\nきっと来る", "「本当に？」"]
        );
        let before = "先頭の古い文章です。\nこちらは以前の長い文章なんです。";
        let after = "こちらは以前の長い文車なんです。\n次のお話です";
        assert_eq!(replay(&[before, after]), [before, "次のお話です"]);
        let strict = json!({"duplicate_similarity_threshold": 100});
        assert_eq!(new_dialogue(before, after, &strict), Some(after));
    }

    #[test]
    fn shared_speakers_and_incidental_fragments_are_not_a_repeated_page() {
        let a = "美也\n「今日はどこに行くの？」";
        let b = "美也\n「今日は何を食べたい？」";
        let c = "玄関で、待っている";
        let d = "いるのは誰ですか？";
        assert_eq!(replay(&[a, b, c, d, a]), [a, b, c, d, a]);
        assert_eq!(
            replay(&["美也", "美也「おはよう」"]),
            ["美也", "美也「おはよう」"]
        );
        assert_eq!(
            replay(&[
                "長い話者の名前\n「おはよう」",
                "長い話者の名前\n「こんにちは」"
            ]),
            [
                "長い話者の名前\n「おはよう」",
                "長い話者の名前\n「こんにちは」"
            ]
        );
        assert_eq!(
            replay(&["Hello world", "worldwide delivery"]),
            ["Hello world", "worldwide delivery"]
        );
        assert_eq!(
            replay(&["I have a question", "questionable advice"]),
            ["I have a question", "questionable advice"]
        );
        assert_eq!(
            replay(&["Young.", "Younger brother"]),
            ["Young.", "Younger brother"]
        );
        assert_eq!(replay(&["今日は", "今日は雨"]), ["今日は", "今日は雨"]);
    }

    #[test]
    fn whole_rows_can_stay_above_changing_text() {
        let first = "以前の長い段落。\nどこへ行こう";
        assert_eq!(
            replay(&[first, "以前の長い段落。\nもう帰りたい"]),
            [first, "もう帰りたい"]
        );
        assert_eq!(replay(&["前の行", "前の行\n次の行"]), ["前の行", "次の行"]);
        assert_eq!(
            replay(&["はい。", "はい。次はこちら"]),
            ["はい。", "次はこちら"]
        );
        assert_eq!(
            replay(&["「え？」", "「え？」\n「どうした？」"]),
            ["「え？」", "「どうした？」"]
        );
        assert_eq!(
            replay(&["さようなら…", "さようなら…\n…次の日"]),
            ["さようなら…", "…次の日"]
        );
    }

    #[test]
    fn a_stationary_nameplate_can_hide_scrolling_dialogue() {
        let before = "美也\n「これを見て。\n玄関に置いてあったの」";
        let partial = "美也\n玄関に置いてあったの」";
        let after = "美也\n玄関に置いてあったの」\n「何だと思う？」";
        let later = "美也\n「何だと思う？」\nたぶんお隣さんからよ。";
        assert_eq!(
            replay(&[before, partial, before, after, later]),
            [before, "「何だと思う？」", "たぶんお隣さんからよ。"]
        );
        let different = "美也\n「今度は何を食べようか？」";
        assert_eq!(replay(&[before, different]), [before, different]);
        let short = "美也\nもうひとつ\nお願い";
        assert_eq!(
            replay(&[short, "美也\nお願い\n「何？」"]),
            [short, "「何？」"]
        );
    }

    #[test]
    fn a_row_boundary_can_confirm_an_edge_misread_before_a_new_line() {
        let before = "美也「ん？これは『にいにへ』って宛名で、";
        for misread in [
            "美也「ん？これは『にいにへ』って宛名て、",
            "羊也「ん？これは『にいにへ』って宛名で、",
        ] {
            let next = format!("{misread}\n玄関に置いてあったの」");
            assert_eq!(replay(&[before, &next]), [before, "玄関に置いてあったの」"]);
            let strict = json!({"duplicate_similarity_threshold": 100});
            assert_eq!(new_dialogue(before, &next, &strict), Some(next.as_str()));
        }
    }

    #[test]
    fn normalization_does_not_cut_inside_a_ligature_or_lose_a_combining_mark() {
        assert_eq!(
            replay(&["Le café", "Le cafe\u{301}　déjà vu"]),
            ["Le café", "déjà vu"]
        );
        assert_eq!(replay(&["abcffi", "abcﬃ XYZ"]), ["abcffi", "XYZ"]);
        assert_eq!(replay(&["abcff", "abcﬃ XYZ"]), ["abcff", "abcﬃ XYZ"]);
    }
}
