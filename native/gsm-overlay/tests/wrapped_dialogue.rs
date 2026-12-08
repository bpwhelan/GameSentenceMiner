use gsm_overlay::pipeline::{self, Projection, Recognition, TextBox};
use serde::Deserialize;

// Captured from the three 1280×720 screenshots in #623. Only the dialogue
// boxes are retained, in engine order, including recognition mistakes. The
// rows list the source indices in visual order. No OCR runtime is needed.
#[derive(Deserialize)]
struct Sample {
    name: String,
    size: (u32, u32),
    lines: Vec<TextBox>,
    rows: [Vec<usize>; 2],
}

#[test]
fn sakura_no_uta_keeps_wrapped_dialogue_and_lookup_boxes_in_reading_order() {
    let samples: Vec<Sample> =
        serde_json::from_str(include_str!("fixtures/sakura-no-uta-623.json")).unwrap();
    for Sample {
        name,
        size,
        lines,
        rows,
    } in samples
    {
        let expected = rows.each_ref().map(|row| {
            row.iter()
                .map(|&i| lines[i].text.as_str())
                .collect::<String>()
        });
        let projection = Projection {
            monitor: [0., 0., 1280., 720.],
            capture: [0., 0., 1280., 720.],
            image_size: size,
        };
        // Reading order must be independent of the engine's enumeration.
        for input in [lines.clone(), lines.iter().rev().cloned().collect()] {
            let output = pipeline::prepare(input.clone(), "ja", 0., &projection);
            let data = output["data"].as_array().unwrap();
            assert_eq!(output["blocks"].as_array().unwrap().len(), 1, "{name}");
            assert_eq!(data.len(), 2, "{name}");
            for (i, row) in rows.iter().enumerate() {
                assert_eq!(data[i]["text"], expected[i], "{name}");
                let words: Vec<_> = row.iter().flat_map(|&j| &lines[j].words).collect();
                let actual = data[i]["words"].as_array().unwrap();
                assert_eq!(actual.len(), words.len(), "{name}");
                for (word, expected) in actual.iter().zip(words) {
                    let projected = pipeline::from_legacy(word).unwrap();
                    assert_eq!(projected.text, expected.text, "{name}");
                    let (w, h) = (size.0 as f64, size.1 as f64);
                    let [x, y, r, b] = projected.bounds;
                    for (actual, edge) in [x * w, y * h, r * w, b * h]
                        .into_iter()
                        .zip(expected.bounds)
                    {
                        assert!((actual - edge).abs() < 1e-6, "{name}");
                    }
                }
            }
            assert_eq!(
                pipeline::text_blocks(Recognition::from_lines(input), "ja"),
                [expected.join("\n")],
                "{name}"
            );
        }
    }
}

fn line(text: &str, bounds: [f64; 4]) -> TextBox {
    TextBox {
        text: text.to_owned(),
        bounds,
        ..Default::default()
    }
}

fn blocks(lines: Vec<TextBox>) -> Vec<String> {
    pipeline::text_blocks(Recognition::from_lines(lines), "ja")
}

#[test]
fn nearby_columns_keep_their_own_continuations() {
    let lines = vec![
        line("終了する", [110., 0., 190., 20.]),
        line("続ける？", [10., 0., 90., 20.]),
        line("タイトル", [110., 30., 190., 50.]),
        line("再開する", [10., 30., 90., 50.]),
    ];
    assert_eq!(blocks(lines), ["続ける？\n再開する", "終了する\nタイトル"]);
}

#[test]
fn punctuation_alone_does_not_join_separate_controls() {
    let left = line("続ける！", [10., 0., 90., 20.]);
    let right = line("終了する", [110., 0., 190., 20.]);
    let bottom = line("再開する", [10., 30., 90., 50.]);
    let menu = line("設定画面", [10., 120., 90., 140.]);
    assert_eq!(
        blocks(vec![left.clone(), right, menu]),
        ["続ける！", "終了する", "設定画面"]
    );
    for separate in [
        line("終了する", [160., 0., 240., 20.]), // too far away
        line("終了する", [100., 5., 140., 15.]), // smaller UI font
    ] {
        assert_eq!(
            blocks(vec![left.clone(), separate, bottom.clone()]),
            ["続ける！\n再開する", "終了する"]
        );
    }
}

#[test]
fn settings_hint_stays_separate_from_the_button_below_its_neighbor() {
    // Geometry from a settings screen with a parenthetical hint and a button.
    let lines = vec![
        line("ゲーム中の表示言語を変更します。", [-10., 2., 415., 40.]),
        line(
            "（あとから設定画面でも変更できます）",
            [441., 2., 957., 39.],
        ),
        line("Ｘ オプションを表示", [-7., 49., 245., 84.]),
    ];
    let result = blocks(lines);
    assert_eq!(result.len(), 2);
    assert_eq!(result[1], "（あとから設定画面でも変更できます）");
}

#[test]
fn vertical_dialogue_stays_right_to_left_above_horizontal_dialogue() {
    let mut columns = vec![
        line("左の縦書き", [10., 10., 30., 110.]),
        line("右の縦書き！", [70., 10., 90., 130.]),
        line("中央の列", [40., 10., 60., 90.]),
    ];
    for column in &mut columns {
        column.vertical = true;
    }
    columns.extend([
        line("続きです」", [30., 200., 130., 220.]),
        line("横書きの", [130., 170., 210., 190.]),
        line("「本当？", [10., 170., 90., 190.]),
    ]);
    assert_eq!(
        blocks(columns),
        [
            "右の縦書き！\n中央の列\n左の縦書き",
            "「本当？横書きの\n続きです」"
        ]
    );
}
