mod ctc_decoder;
mod detector;
mod engine;
mod image;
mod language_id;
mod language_model;
mod layout;
mod libyuv_scale;
mod line_cache;
mod lite;
mod math;
mod ocr_language;
mod page_layout;
mod proto;
mod recognizer;
mod resources;
mod tables;

use crate::engine::{ScreenAIEngine, ScreenAILine};
use crate::image::GrayImage;
use crate::layout::ocr_layout::{RecognizedLine, in_reading_order, lay_out_exact};
use crate::lite::init_tflite;
use crate::math::{Rect, Size};
use crate::ocr_language::screenai_recognizers;
use crate::proto::ProtoWriter;
use anyhow::{Result, ensure};
use std::io::{self, BufReader, ErrorKind, Read, Write};
use std::path::PathBuf;

fn write_rect(b: Rect, max_w: i64, max_h: i64) -> ProtoWriter {
    let mut r = ProtoWriter::new();
    let x = (b.min_x().round() as i64).clamp(0, (max_w - 1).max(0));
    let y = (b.min_y().round() as i64).clamp(0, (max_h - 1).max(0));
    let right = (b.max_x().round() as i64).clamp(x + 1, max_w.max(x + 1));
    let bottom = (b.max_y().round() as i64).clamp(y + 1, max_h.max(y + 1));
    r.int(1, x);
    r.int(2, y);
    r.int(3, right - x);
    r.int(4, bottom - y);
    r
}

fn annotate(lines: Vec<ScreenAILine>, language: &str, image: &GrayImage) -> Vec<u8> {
    let max_w = image.width as i64;
    let max_h = image.height as i64;
    let frame = Rect::new(0.0, 0.0, image.width as f64, image.height as f64);
    let items: Vec<(ScreenAILine, crate::layout::ocr_layout::LayoutLine)> = lines
        .into_iter()
        .map(|line| {
            let words: Vec<(String, Rect)> = line
                .words
                .iter()
                .flat_map(|word| {
                    if word.symbols.is_empty() {
                        vec![(word.text.clone(), word.box_.bounds())]
                    } else {
                        word.symbols
                            .iter()
                            .map(|(t, b)| (t.clone(), b.bounds()))
                            .collect()
                    }
                })
                .collect();
            let item = RecognizedLine {
                text: line.text.clone(),
                box_: line.box_.bounds(),
                words,
                corners: if line.box_.angle == 0.0 {
                    None
                } else {
                    Some(line.box_.corners())
                },
                vertical: line.vertical.then_some(true),
            };
            let layout = lay_out_exact(&item, Size::new(1.0, 1.0));
            (line, layout)
        })
        .collect();

    let cjk = matches!(language, "ja" | "zh" | "yue" | "ko");
    let mut page = ProtoWriter::new();
    for (line, layout) in in_reading_order(items, |it| &it.1) {
        let bounds = layout.box_.intersection(frame);
        if bounds.is_empty() || line.text.is_empty() {
            continue;
        }
        let mut row = ProtoWriter::new();
        let mut add = |text: &str, b: Rect| {
            let clipped = b.intersection(frame);
            if clipped.is_empty() || text.chars().all(char::is_whitespace) {
                return;
            }
            let mut word = ProtoWriter::new();
            word.message(2, &write_rect(clipped, max_w, max_h));
            word.string(3, text);
            row.message(1, &word);
        };
        if cjk {
            for c in &layout.chars {
                add(&c.text, c.box_);
            }
        } else {
            for word in &line.words {
                add(&word.text, word.box_.bounds());
            }
        }
        row.message(2, &write_rect(bounds, max_w, max_h));
        row.string(3, &line.text);
        row.int(7, if layout.vertical { 3 } else { 1 });
        page.message(2, &row);
    }
    page.bytes
}

fn read_header(reader: &mut impl Read) -> io::Result<Option<[u32; 3]>> {
    let mut buf = [0u8; 12];
    let mut pos = 0usize;
    while pos < buf.len() {
        match reader.read(&mut buf[pos..]) {
            Ok(0) => {
                if pos == 0 {
                    return Ok(None);
                }
                return Err(io::Error::new(
                    ErrorKind::UnexpectedEof,
                    "Truncated ScreenAI header",
                ));
            }
            Ok(n) => pos += n,
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    Ok(Some([
        u32::from_le_bytes(buf[0..4].try_into().unwrap()),
        u32::from_le_bytes(buf[4..8].try_into().unwrap()),
        u32::from_le_bytes(buf[8..12].try_into().unwrap()),
    ]))
}

fn serve() -> Result<()> {
    let args: Vec<String> = std::env::args().collect();
    ensure!(args.len() == 3, "Expected models and metadata");
    let models = PathBuf::from(&args[1]);
    let metadata = PathBuf::from(&args[2]);
    init_tflite(&models, &metadata)?;
    let mut engine = ScreenAIEngine::new(models, metadata)?;

    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut input = BufReader::new(stdin.lock());
    let mut output = stdout.lock();
    output.write_all(b"GSA1")?;
    output.flush()?;

    let mut lang_buf = Vec::new();
    let mut gray_buf = Vec::new();
    let mut reply_buf = Vec::new();

    while let Some([w, h, len]) = read_header(&mut input)? {
        let width = w as usize;
        let height = h as usize;
        let length = len as usize;
        ensure!(
            (1..32768).contains(&width)
                && (1..32768).contains(&height)
                && width * height <= 64 * 1024 * 1024
                && length <= 128,
            "Invalid frame"
        );
        lang_buf.resize(length, 0);
        input.read_exact(&mut lang_buf)?;
        let language = String::from_utf8_lossy(&lang_buf).into_owned();

        gray_buf.resize(width * height, 0);
        input.read_exact(&mut gray_buf)?;
        let gray = GrayImage::from_raw(width, height, std::mem::take(&mut gray_buf));
        let recs = screenai_recognizers(&language);
        let lines = engine.recognize(&gray, recs.as_ref())?;
        let payload = annotate(lines, &language, &gray);
        gray_buf = gray.data;

        ensure!(payload.len() <= 16 * 1024 * 1024, "Oversized reply");
        reply_buf.clear();
        reply_buf.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        reply_buf.extend_from_slice(&payload);
        output.write_all(&reply_buf)?;
        output.flush()?;
    }
    Ok(())
}

fn main() {
    if let Err(err) = serve() {
        let _ = writeln!(io::stderr(), "ScreenAI worker: {err:#}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::{Box2D, RecognizedWord};
    use crate::libyuv_scale::{FilterMode, scale_plane};
    use crate::line_cache::{CacheKey, LineCache};
    use crate::math::{RBox, box_overlap_area, libcxx_sort, normalize_angle};
    use crate::proto::ProtoReader;

    fn b2d(left: i32, top: i32, width: i32, height: i32) -> Box2D {
        Box2D {
            left,
            top,
            width,
            height,
            angle: 0.0,
        }
    }

    #[test]
    fn proto_roundtrip_and_annotate_encoding() {
        let img = GrayImage::new(200, 100);
        let line = ScreenAILine {
            text: "日本語".into(),
            box_: b2d(10, 20, 60, 20),
            confidence: 0.99,
            language: "ja".into(),
            vertical: false,
            words: vec![RecognizedWord {
                text: "日本語".into(),
                box_: b2d(10, 20, 60, 20),
                symbols: vec![
                    ("日".into(), b2d(10, 20, 20, 20)),
                    ("本".into(), b2d(30, 20, 20, 20)),
                    ("語".into(), b2d(50, 20, 20, 20)),
                ],
                space: false,
            }],
        };
        let encoded = annotate(vec![line], "ja", &img);
        assert!(!encoded.is_empty());

        let mut reader = ProtoReader::new(&encoded);
        let mut line_count = 0usize;
        let mut line_text = String::new();
        let mut word_texts = Vec::new();
        while reader.next() {
            if reader.field == 2 {
                line_count += 1;
                let mut lr = ProtoReader::new(reader.bytes);
                while lr.next() {
                    match lr.field {
                        1 => {
                            let mut wr = ProtoReader::new(lr.bytes);
                            while wr.next() {
                                if wr.field == 3 {
                                    word_texts.push(wr.string());
                                }
                            }
                        }
                        3 => line_text = lr.string(),
                        _ => {}
                    }
                }
            }
        }
        assert!(reader.ok);
        assert_eq!(line_count, 1);
        assert_eq!(line_text, "日本語");
        assert_eq!(word_texts, vec!["日", "本", "語"]);
    }

    #[test]
    fn recognizer_selection_matches_gsm_languages() {
        assert_eq!(
            screenai_recognizers("ja").unwrap(),
            ["Jpan", "Hani"].into_iter().map(String::from).collect()
        );
        assert_eq!(
            screenai_recognizers("en").unwrap(),
            std::collections::HashSet::new()
        );
        assert!(screenai_recognizers("auto").is_none());
        assert!(screenai_recognizers("zh").unwrap().contains("Hani"));
        assert!(screenai_recognizers("ko").unwrap().contains("Kore"));
    }

    #[test]
    fn line_cache_evicts_after_four_readings() {
        let cache = LineCache::new();
        let k1 = CacheKey::new(&[1, 2, 3, 4], &(4usize, 1usize));
        cache.insert(k1, 42);
        assert_eq!(cache.get(k1), Some(42));
        for _ in 0..3 {
            cache.end_reading();
        }
        assert_eq!(cache.get(k1), Some(42));
        for _ in 0..4 {
            cache.end_reading();
        }
        assert_eq!(cache.get(k1), None);
    }

    #[test]
    fn math_sort_overlap_and_libyuv_scale() {
        let mut data: Vec<i32> = (0..100).rev().collect();
        libcxx_sort(&mut data, |a, b| a < b);
        assert!(data.windows(2).all(|w| w[0] <= w[1]));

        assert_eq!(normalize_angle(270.0), -90.0);
        assert_eq!(normalize_angle(-270.0), 90.0);

        let a = RBox::new(0.0, 0.0, 10.0, 10.0, 0.0);
        let b = RBox::new(5.0, 5.0, 10.0, 10.0, 0.0);
        assert!((box_overlap_area(a, b) - 25.0).abs() < 1e-4);

        let src = vec![128u8; 64 * 64];
        let mut dst = vec![0u8; 32 * 32];
        scale_plane(&src, 64, 64, 64, &mut dst, 32, 32, 32, FilterMode::Box);
        assert!(dst.iter().all(|&v| v == 128));
    }

    #[test]
    fn read_header_handles_eof_and_fields() {
        let empty: &[u8] = &[];
        assert_eq!(read_header(&mut &empty[..]).unwrap(), None);

        let mut packet = Vec::new();
        packet.extend_from_slice(&640u32.to_le_bytes());
        packet.extend_from_slice(&480u32.to_le_bytes());
        packet.extend_from_slice(&2u32.to_le_bytes());
        assert_eq!(
            read_header(&mut &packet[..]).unwrap(),
            Some([640, 480, 2])
        );
    }

    fn decode_words(encoded: &[u8]) -> Vec<(String, [i32; 4])> {
        let mut out = Vec::new();
        let mut reader = ProtoReader::new(encoded);
        while reader.next() {
            if reader.field != 2 {
                continue;
            }
            let mut lr = ProtoReader::new(reader.bytes);
            while lr.next() {
                if lr.field != 1 {
                    continue;
                }
                let mut text = String::new();
                let mut rect = [0i32; 4];
                let mut wr = ProtoReader::new(lr.bytes);
                while wr.next() {
                    match wr.field {
                        2 => {
                            let mut rr = ProtoReader::new(wr.bytes);
                            while rr.next() {
                                if (1..=4).contains(&rr.field) {
                                    rect[(rr.field - 1) as usize] = rr.int();
                                }
                            }
                        }
                        3 => text = wr.string(),
                        _ => {}
                    }
                }
                out.push((text, rect));
            }
        }
        assert!(reader.ok);
        out
    }

    #[test]
    fn annotate_keeps_tight_outer_edges_uniform_line_height_and_non_overlapping_joins() {
        let img = GrayImage::new(400, 120);
        // Simulate raw ScreenAI symbol boxes for "さ、さあ" with an odd 5px gap between "さ" and "あ".
        let line = ScreenAILine {
            text: "さ、さあ".into(),
            box_: b2d(40, 20, 130, 32),
            confidence: 0.99,
            language: "ja".into(),
            vertical: false,
            words: vec![RecognizedWord {
                text: "さ、さあ".into(),
                box_: b2d(40, 20, 130, 32),
                symbols: vec![
                    ("さ".into(), b2d(40, 22, 25, 30)),
                    ("、".into(), b2d(74, 42, 6, 6)),
                    ("さ".into(), b2d(107, 22, 25, 30)),
                    ("あ".into(), b2d(137, 22, 30, 30)),
                ],
                space: false,
            }],
        };
        let words = decode_words(&annotate(vec![line], "ja", &img));
        assert_eq!(words.len(), 4);
        // Outer edges never expand into empty space; punctuation keeps tight X while spanning the full line Y.
        assert_eq!(words[0], ("さ".into(), [40, 22, 25, 30]));
        assert_eq!(words[1], ("、".into(), [74, 22, 6, 30]));
        // Between "さ" (107..132) and "あ" (137..167), gap is 5px -> split at 134.5 -> round to 135, zero overlap.
        assert_eq!(words[2], ("さ".into(), [107, 22, 28, 30]));
        assert_eq!(words[3], ("あ".into(), [135, 22, 32, 30]));
        assert_eq!(words[2].1[0] + words[2].1[2], words[3].1[0]);
    }

    #[test]
    fn annotate_preserves_wide_gaps_spaces_and_uniform_height_across_mixed_scripts() {
        let img = GrayImage::new(400, 120);
        let spaced = ScreenAILine {
            text: "松乃".into(),
            box_: b2d(116, 20, 84, 28),
            confidence: 0.99,
            language: "ja".into(),
            vertical: false,
            words: vec![RecognizedWord {
                text: "松乃".into(),
                box_: b2d(116, 20, 84, 28),
                symbols: vec![
                    ("松".into(), b2d(116, 20, 31, 28)),
                    ("乃".into(), b2d(169, 20, 31, 28)),
                ],
                space: false,
            }],
        };
        let jp = decode_words(&annotate(vec![spaced], "ja", &img));
        assert_eq!(jp[0], ("松".into(), [116, 20, 31, 28]));
        assert_eq!(jp[1], ("乃".into(), [169, 20, 31, 28]));

        // Mixed CJK + full-width/ASCII Latin + ellipsis/period all share the full line height.
        let mixed = ScreenAILine {
            text: "怪FAX…･。".into(),
            box_: b2d(10, 18, 190, 32),
            confidence: 0.99,
            language: "ja".into(),
            vertical: false,
            words: vec![RecognizedWord {
                text: "怪FAX…･。".into(),
                box_: b2d(10, 18, 190, 32),
                symbols: vec![
                    ("怪".into(), b2d(10, 18, 28, 32)),
                    ("F".into(), b2d(42, 23, 20, 22)),
                    ("A".into(), b2d(66, 20, 22, 26)),
                    ("X".into(), b2d(92, 20, 22, 26)),
                    ("…".into(), b2d(125, 34, 26, 5)),
                    ("･".into(), b2d(156, 30, 8, 8)),
                    ("。".into(), b2d(170, 40, 10, 10)),
                ],
                space: false,
            }],
        };
        let mx = decode_words(&annotate(vec![mixed], "ja", &img));
        assert_eq!(mx.len(), 7);
        for (ch, r) in &mx {
            assert_eq!(r[1], 18, "{ch} should share line top");
            assert_eq!(r[3], 32, "{ch} should share full line height");
        }
        // Punctuation keeps tight X width without expanding horizontally.
        assert_eq!(mx[4].1[2], 26);
        assert_eq!(mx[5].1[2], 8);
        assert_eq!(mx[6].1[2], 10);

        let english = ScreenAILine {
            text: "Go on".into(),
            box_: b2d(10, 10, 90, 28),
            confidence: 0.99,
            language: "en".into(),
            vertical: false,
            words: vec![
                RecognizedWord {
                    text: "Go".into(),
                    box_: b2d(10, 10, 36, 28),
                    symbols: vec![
                        ("G".into(), b2d(10, 10, 18, 28)),
                        ("o".into(), b2d(30, 18, 16, 20)),
                    ],
                    space: true,
                },
                RecognizedWord {
                    text: "on".into(),
                    box_: b2d(62, 18, 34, 20),
                    symbols: vec![
                        ("o".into(), b2d(62, 18, 16, 20)),
                        ("n".into(), b2d(80, 18, 16, 20)),
                    ],
                    space: false,
                },
            ],
        };
        let en = decode_words(&annotate(vec![english], "ja", &img));
        // Full line height covers 'G' (top=10, h=28), and the space between 'o' (46) and 'o' (62) is not bridged.
        for (_, r) in &en {
            assert_eq!(r[1], 10);
            assert_eq!(r[3], 28);
        }
        assert_eq!(en[1].1[0] + en[1].1[2], 46);
        assert_eq!(en[2].1[0], 62);
    }

    #[test]
    fn annotate_vertical_cjk_keeps_outer_ends_tight_and_column_width_uniform() {
        let img = GrayImage::new(120, 220);
        let line = ScreenAILine {
            text: "日本。".into(),
            box_: b2d(40, 20, 32, 120),
            confidence: 0.99,
            language: "ja".into(),
            vertical: true,
            words: vec![RecognizedWord {
                text: "日本。".into(),
                box_: b2d(40, 20, 32, 120),
                symbols: vec![
                    ("日".into(), b2d(42, 20, 28, 28)),
                    ("本".into(), b2d(40, 56, 32, 28)),
                    ("。".into(), b2d(40, 128, 10, 10)),
                ],
                space: false,
            }],
        };
        let words = decode_words(&annotate(vec![line], "ja", &img));
        assert_eq!(words.len(), 3);
        // Top of first glyph stays at 20; 8px gap to 本 splits at 52 with zero overlap.
        assert_eq!(words[0], ("日".into(), [40, 20, 32, 32]));
        assert_eq!(words[1], ("本".into(), [40, 52, 32, 32]));
        // Period spans the full vertical column width while staying tight along Y.
        assert_eq!(words[2], ("。".into(), [40, 128, 32, 10]));
    }

    #[test]
    fn sparse_dequantize_emits_oov_fallback_when_all_logits_fall_below_threshold() {
        use crate::ctc_decoder::sparse_dequantize_frame;

        // Every class (including blank) below zero_point=128 -> OOV frame.
        let mut logits = vec![80u8; 16];
        logits[15] = 112; // blank suppressed below 0.0
        let oov = sparse_dequantize_frame(&logits, 16, 128, 0.078431375, 5, Some(14));
        assert!(oov.iter().all(|&(id, val)| id == 14.0 && val == 0.0));

        // Without a fallback class, preserve original class-0 zero-init behavior.
        let legacy = sparse_dequantize_frame(&logits, 16, 128, 0.078431375, 5, None);
        assert!(legacy.iter().all(|&(id, val)| id == 0.0 && val == 0.0));

        // As soon as any class meets threshold, return it normally without fallback.
        logits[15] = 255;
        let normal = sparse_dequantize_frame(&logits, 16, 128, 0.078431375, 5, Some(14));
        assert_eq!(normal[0].0, 15.0);
        assert!(normal[0].1 > 9.0);
    }
}
