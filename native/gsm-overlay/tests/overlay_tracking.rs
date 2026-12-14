use gsm_overlay::{
    adaptive::{Focus, HookTiming, LearnedDelay, Region, Retry, normalize},
    pipeline::{TextBox, remap_line},
    presence::{Decision, Presence, match_lines},
};
use image::{Rgba, RgbaImage};

fn line(text: &str, bounds: [f64; 4]) -> TextBox {
    TextBox {
        text: text.into(),
        bounds,
        ..Default::default()
    }
}

#[test]
fn focus_follows_dialogue_and_refreshes_the_full_frame() {
    let mut focus = Focus::default();
    let lines = vec![
        line("背景の表示", [300., 180., 1400., 400.]),
        line("おまえらの目の前にある", [220., 915., 1100., 980.]),
        line("発光した扉だ", [220., 995., 870., 1050.]),
    ];
    focus.observe(
        &lines,
        (2000, 1200),
        "おまえらの目の前にある発光した扉だ",
        0.,
        true,
    );
    let region = focus.region((2000, 1200), 0.1).unwrap();
    assert!(region.top > 400 && region.bottom >= 1050);
    assert!(region.left <= 220 && region.right >= 1800);
    assert!(region.width() * region.height() < 2000 * 1200 / 2);
    assert!(focus.region((2000, 1200), 3.1).is_none());
    assert!(focus.region((800, 600), 0.2).is_none());
}

#[test]
fn crop_falls_back_on_blank_unrelated_or_clipped_text() {
    let r = Region {
        left: 100,
        top: 200,
        right: 900,
        bottom: 500,
    };
    assert!(Focus::needs_full(&[], "", r, (1000, 600)));
    assert!(Focus::needs_full(
        &[line("unrelated", [60., 60., 300., 100.])],
        "日本語の文章",
        r,
        (1000, 600)
    ));
    assert!(Focus::needs_full(
        &[line("growing", [4., 60., 250., 110.])],
        "",
        r,
        (1000, 600)
    ));
    assert!(!Focus::needs_full(
        &[line("growing", [4., 60., 250., 110.])],
        "",
        Region { left: 0, ..r },
        (1000, 600)
    ));
}

#[test]
fn crop_offset_moves_words_as_well_as_lines() {
    let mut l = line("日本語", [10., 20., 80., 40.]);
    l.words.push(line("日", [10., 20., 30., 40.]));
    remap_line(&mut l, (100., 400.), (1., 1.));
    assert_eq!(l.bounds, [110., 420., 180., 440.]);
    assert_eq!(l.words[0].bounds, [110., 420., 130., 440.]);
}

#[test]
fn retries_follow_typewriter_growth_and_do_not_finish_on_a_short_pause() {
    let mut retry = Retry::new("日本語の文章", 6, true);
    assert!(!retry.observe("日", 0., 0.04).finished);
    let step = retry.observe("日本", 0.15, 0.19);
    assert!(!step.finished && step.delay <= 0.01);
    assert!(!retry.observe("日本", 1.5, 1.55).finished);
    assert!(retry.observe("日本語の文章", 1.7, 1.75).finished);
}

#[test]
fn retries_back_off_on_blanks_and_have_a_deadline() {
    let mut retry = Retry::new("expected", 6, true);
    let first = retry.observe("", 0., 0.02);
    let second = retry.observe("", 0.15, 0.17);
    assert!(second.delay > first.delay);
    assert!(retry.observe("", 6., 6.02).finished);
    assert!(
        Retry::new("expected", 1, true)
            .observe("", 0., 0.1)
            .finished
    );
}

#[test]
fn slow_ocr_does_not_turn_close_captures_into_quiet_agreement() {
    let mut retry = Retry::new("", 6, true);
    retry.observe("same", 0., 0.01);
    assert!(!retry.observe("same", 0.1, 1.2).finished);
    assert!(retry.observe("same", 1.3, 1.4).finished);
}

#[test]
fn learned_hook_delay_requires_repeated_confirmed_late_reveals() {
    let mut learned = LearnedDelay::default();
    let mut timing = HookTiming::new("日本語の文章");
    timing.observe("", 0.02);
    timing.observe("日本語の文章", 0.2);
    for _ in 0..3 {
        learned.record(&timing);
    }
    assert!((learned.delay - 0.05).abs() < 0.001);
    assert_eq!(
        timing.summary(0., learned.delay),
        "initial delay: 0ms -> 50ms, initial match: 0%, timing: late_reveal, first capture: 20ms, ready capture: 200ms"
    );
    let mut partial = HookTiming::new("日本語の文章");
    partial.observe("日本語", 0.);
    partial.observe("日本語の文章", 0.5);
    assert!(
        partial
            .summary(0.05, 0.05)
            .contains("initial match: 50%, timing: partial_text")
    );
    for _ in 0..10 {
        learned.record(&partial);
    }
    assert!((learned.delay - 0.05).abs() < 0.001);
}

fn frame(text: bool, noise: u8) -> RgbaImage {
    RgbaImage::from_fn(240, 100, |x, y| {
        let value = if text
            && (25..180).contains(&x)
            && (30..65).contains(&y)
            && ((x % 16 < 4) || (y % 16 < 3))
        {
            240
        } else {
            30 + ((x * 7 + y * 13 + noise as u32 * 11) % 20) as u8
        };
        Rgba([value, value, value, 255])
    })
}

#[test]
fn presence_ignores_background_noise_confirms_misses_and_restores() {
    for gray in [false, true] {
        let pixels = |text, noise| {
            let rgba = frame(text, noise);
            if gray {
                image::DynamicImage::from(image::imageops::grayscale(&rgba))
            } else {
                rgba.into()
            }
        };
        let expected = vec![line("日本語の文章", [23., 28., 182., 67.])];
        let mut presence = Presence::new(&pixels(true, 0), expected).unwrap();
        assert_eq!(presence.observe(&pixels(true, 5)), Decision::Unchanged);
        assert_eq!(presence.observe(&pixels(false, 0)), Decision::Unchanged);
        assert_eq!(presence.observe(&pixels(false, 1)), Decision::Confirm);
        presence.invalidate();
        assert_eq!(presence.observe(&pixels(false, 2)), Decision::Unchanged);
        assert_eq!(presence.observe(&pixels(true, 9)), Decision::Restore);
    }
}

#[test]
fn matching_all_previous_lines_handles_wrapping_width_and_small_misreads() {
    let expected = vec![
        line("今日は、いい天気ですね！", [0.; 4]),
        line("１２３", [0.; 4]),
    ];
    let actual = vec![
        line("MENU", [0.; 4]),
        line("123", [0.; 4]),
        line("今日はいい", [0.; 4]),
        line("天汽ですね", [0.; 4]),
    ];
    let matched = match_lines(&expected, &actual).unwrap();
    assert_eq!(
        matched.iter().map(|l| l.text.as_str()).collect::<Vec<_>>(),
        vec!["123", "今日はいい", "天汽ですね"]
    );
    assert!(match_lines(&expected, &actual[..3]).is_none());
    assert!(
        match_lines(
            &[line("OCR", [0.; 4]), line("OCR", [0.; 4])],
            &[line("OCR", [0.; 4])]
        )
        .is_none()
    );
    assert_eq!(normalize("１２３、 日本 語！"), "123日本語");
}

#[test]
fn stable_short_prefix_cannot_finish_a_known_sentence() {
    let mut retry = Retry::new("日本語の長い文章", 6, true);
    retry.observe("日本", 0., 0.1);
    assert!(!retry.observe("日本", 1.2, 1.3).finished);
    assert!(retry.observe("日本", 6., 6.1).finished);
}

#[test]
fn retries_stop_early_after_repeated_extremely_low_match_scans() {
    let reference = "ここから、食堂やプール施設に行くことができるわ。";
    // Non-adaptive: stops on the 3rd unrelated read instead of running all 6+ tries.
    let mut normal = Retry::new(reference, 6, false);
    assert!(!normal.observe("移動 見る 話す 調べる", 0., 0.12).finished);
    assert!(!normal.observe("今はまだ誰にも知られたくないんだ", 1.12, 1.24).finished);
    assert!(normal.observe("それにしても今日はいい天気だからどこかへ出かけようかなと思っているんだ", 2.24, 2.36).finished);

    // Adaptive: tolerates brief transitions, then stops after >= 3 low-match reads spanning >= 0.65s.
    let mut adaptive = Retry::new(reference, 6, true);
    let mut t = 0.;
    let mut tries = 0;
    let reads = [
        "",
        "それ",
        "それについ",
        "それについては後で詳しく話しましょうか",
        "それについては後で詳しく話しましょうか",
    ];
    for text in reads {
        tries += 1;
        let step = adaptive.observe(text, t, t + 0.12);
        if step.finished {
            break;
        }
        // Growing unrelated text must not reset adaptive backoff to 10ms.
        assert!(step.delay >= 0.1, "unexpected fast retry on unrelated text: {}", step.delay);
        t += 0.12 + step.delay;
    }
    assert_eq!(tries, 4);
    assert!(t < 1.5, "should stop quickly instead of running 5-10s, took {t:.2}s");

    // English unrelated screens share many scattered letters by LCS, but very few contiguous blocks.
    let mut english = Retry::new("Hello world, how are you doing today?", 6, false);
    assert!(!english.observe("Click here to open the settings menu", 0., 0.1).finished);
    assert!(!english.observe("Click here to open the settings menu", 1.1, 1.2).finished);
    assert!(english.observe("Click here to open the settings menu", 2.2, 2.3).finished);
}

#[test]
fn advancing_past_a_partial_line_stops_after_consecutive_low_match_scans() {
    let mut retry = Retry::new("ここから、食堂やプール施設に行くことができるわ。", 6, true);
    assert!(!retry.observe("ここから食堂", 0., 0.12).finished);
    assert!(!retry.observe("", 0.22, 0.34).finished);
    assert!(!retry.observe("移動 見る 話す", 0.54, 0.66).finished);
    assert!(retry.observe("移動 見る 話す", 1.06, 1.18).finished);
}

#[test]
fn late_reveals_and_slow_typewriter_with_hud_still_finish_the_sentence() {
    let reference = "ここから、食堂やプール施設に行くことができるわ。";
    // Late reveal after ~500ms of blank/previous text resets the low-match streak.
    let mut late = Retry::new(reference, 6, true);
    assert!(!late.observe("", 0., 0.03).finished);
    assert!(!late.observe("前の会話のセリフ", 0.13, 0.16).finished);
    assert!(!late.observe("", 0.36, 0.39).finished);
    assert!(!late.observe("ここから", 0.79, 0.82).finished);
    assert!(late.observe(reference, 1.1, 1.13).finished);

    // Long sentence typing slowly alongside static HUD text keeps retrying.
    let long_ref = "これは非常に長い日本語の文章で少しずつ画面に表示されていく様子を確認するテストです";
    let mut hud = Retry::new(long_ref, 6, true);
    assert!(!hud.observe("SAVE LOAD AUTO こ", 0., 0.05).finished);
    let step = hud.observe("SAVE LOAD AUTO これ", 0.15, 0.20);
    assert!(!step.finished && step.delay <= 0.01);
    assert!(!hud.observe("SAVE LOAD AUTO これ", 0.26, 0.31).finished);
    let step = hud.observe("SAVE LOAD AUTO これは", 0.41, 0.46);
    assert!(!step.finished && step.delay <= 0.01);
    assert!(!hud.observe("SAVE LOAD AUTO これは非", 0.80, 0.85).finished);
    assert!(hud.observe(&format!("SAVE LOAD AUTO {long_ref}"), 2.5, 2.55).finished);

    // Scans without a reference sentence are not abandoned by low-match checks.
    let mut no_ref = Retry::new("", 6, true);
    assert!(!no_ref.observe("", 0., 0.05).finished);
    assert!(!no_ref.observe("", 0.5, 0.55).finished);
    assert!(!no_ref.observe("", 1.2, 1.25).finished);
}

#[test]
fn timing_does_not_learn_from_unconfirmed_or_partial_text_and_is_bounded() {
    let mut learned = LearnedDelay::default();
    let mut unconfirmed = HookTiming::new("日本語の文章");
    unconfirmed.observe("", 0.);
    for _ in 0..10 {
        learned.record(&unconfirmed);
    }
    assert_eq!(learned.delay, 0.);
    for _ in 0..30 {
        let mut late = HookTiming::new("日本語の文章");
        late.observe("", 0.);
        late.observe("日本語の文章", 1.);
        learned.record(&late);
    }
    assert!((learned.delay - 0.15).abs() < 0.001);
    for _ in 0..8 {
        let mut ready = HookTiming::new("日本語の文章");
        ready.observe("日本語の文章", 0.);
        learned.record(&ready);
    }
    assert!((learned.delay - 0.145).abs() < 0.001);
}

#[test]
fn landing_probe_is_bounded_even_with_animation() {
    let mut gate = gsm_overlay::presence::Landing::default();
    for i in 0..8 {
        let image = RgbaImage::from_pixel(100, 100, Rgba([if i % 2 == 0 { 0 } else { 255 }; 4]));
        assert_eq!(gate.observe(&image.into()), i == 7);
    }
}

#[test]
fn presence_checks_each_text_region_without_using_the_scenery_between_them() {
    let first = frame(true, 0);
    let mut image = RgbaImage::from_pixel(240, 300, Rgba([50, 50, 50, 255]));
    image::imageops::replace(&mut image, &first, 0, 0);
    image::imageops::replace(&mut image, &first, 0, 200);
    let lines = vec![
        line("first", [23., 28., 182., 67.]),
        line("second", [23., 228., 182., 267.]),
    ];
    let mut image = image::DynamicImage::from(image);
    let mut presence = Presence::new(&image, lines).unwrap();
    for y in 90..200 {
        for x in 0..240 {
            image.as_mut_rgba8().unwrap().put_pixel(
                x,
                y,
                Rgba([((x * 13 + y * 17) % 256) as u8; 4]),
            );
        }
    }
    assert_eq!(presence.observe(&image), Decision::Unchanged);
    image::imageops::replace(image.as_mut_rgba8().unwrap(), &frame(false, 0), 0, 200);
    assert_eq!(presence.observe(&image), Decision::Unchanged);
    assert_eq!(presence.observe(&image), Decision::Confirm);
}
