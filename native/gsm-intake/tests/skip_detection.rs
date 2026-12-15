use gsm_intake::{Clock, Event, Policy, Stream};
use serde_json::json;

fn raw_policy(scene: &str) -> Policy {
    Policy {
        processing: json!({"processor_order": []}).into(),
        scene: scene.into(),
        ..Default::default()
    }
}

fn ns(seconds: f64) -> i64 {
    ((seconds + 100.0) * 1e9).round() as i64
}

fn ingest_with(
    stream: &mut Stream,
    policy: &Policy,
    text: &str,
    seconds: f64,
    source: &str,
    skip_control: bool,
) -> (serde_json::Value, Vec<Event>) {
    let mut events = Vec::new();
    let payload = json!({
        "observation_id": format!("{source}-{}-{seconds}", policy.scene),
        "source": source,
        "source_instance": source,
        "text": text,
        "metadata": {
            "scene": policy.scene,
            "skip_control_active": skip_control,
        }
    });
    let ack = stream.ingest(&payload, policy, Clock::at(ns(seconds)), &mut events);
    (ack, events)
}

fn ingest(stream: &mut Stream, policy: &Policy, text: &str, seconds: f64) -> Vec<Event> {
    ingest_with(stream, policy, text, seconds, "texthook", false).1
}

fn settle(stream: &mut Stream, seconds: f64) -> Vec<Event> {
    let mut events = Vec::new();
    stream.maintain(Clock::at(ns(seconds)), 60, &mut events);
    events
}

fn statuses(stream: &Stream) -> Vec<&'static str> {
    stream.records().map(|r| r.stats_status).collect()
}

fn distinct_multiline_batch(lines: usize, line_len: usize) -> String {
    (0..lines)
        .map(|i| {
            let lead = char::from_u32(0x3042 + i as u32).unwrap();
            format!("{lead}{}", "あ".repeat(line_len - 1))
        })
        .collect::<Vec<_>>()
        .join("\n")
}

#[test]
fn batched_skip_excludes_first_batches_before_stats_commit() {
    let mut stream = Stream::default();
    let policy = raw_policy("game");
    for i in 0..8 {
        let ch = char::from_u32(0x3041 + i).unwrap().to_string();
        ingest(&mut stream, &policy, &ch.repeat(250), i as f64 * 0.25);
    }
    assert!(statuses(&stream).iter().all(|&s| s == "skipped"));
    assert!(!settle(&mut stream, 4.0)
        .iter()
        .any(|e| matches!(e, Event::StatsReady(_))));
}

#[test]
fn large_agent_batch_followed_by_smaller_advances_is_skipping() {
    for policy in [
        raw_policy("game"),
        Policy {
            scene: "game".into(),
            ..Default::default()
        },
    ] {
        let mut stream = Stream::default();
        let batch = if policy.processing.is_null() {
            distinct_multiline_batch(11, 24)
        } else {
            vec!["あ".repeat(24); 11].join("\n")
        };
        ingest(&mut stream, &policy, &batch, 0.0);
        ingest(&mut stream, &policy, &"い".repeat(38), 0.50);
        let events = ingest(&mut stream, &policy, &"う".repeat(57), 0.98);
        assert!(events.iter().any(|e| matches!(e, Event::SkipStarted(_))));
        assert_eq!(statuses(&stream), vec!["skipped"; 3]);
        assert!(settle(&mut stream, 4.0)
            .iter()
            .any(|e| matches!(e, Event::SkipEnded(_))));
    }
}

#[test]
fn large_agent_batch_and_brief_prompt_remain_eligible() {
    let mut stream = Stream::default();
    let policy = raw_policy("game");
    let batch = vec!["あ".repeat(24); 11].join("\n");
    ingest(&mut stream, &policy, &batch, 0.0);
    ingest(&mut stream, &policy, "選択肢を選ぶ。", 0.5);
    settle(&mut stream, 4.0);
    assert_eq!(statuses(&stream), vec!["accepted"; 2]);
}

#[test]
fn large_agent_batch_and_one_substantial_follow_up_can_confirm_a_burst() {
    for policy in [
        raw_policy("game"),
        Policy {
            scene: "game".into(),
            ..Default::default()
        },
    ] {
        let mut stream = Stream::default();
        let batch = if policy.processing.is_null() {
            distinct_multiline_batch(9, 28)
        } else {
            vec!["あ".repeat(28); 9].join("\n")
        };
        ingest(&mut stream, &policy, &batch, 0.0);
        ingest(&mut stream, &policy, &"い".repeat(60), 0.43);
        assert_eq!(statuses(&stream), vec!["skipped"; 2]);
    }
}

#[test]
fn large_agent_batch_and_same_frame_fragments_remain_eligible() {
    let mut stream = Stream::default();
    let policy = raw_policy("game");
    let batch = vec!["あ".repeat(24); 11].join("\n");
    ingest(&mut stream, &policy, &batch, 0.0);
    ingest(&mut stream, &policy, &"い".repeat(38), 0.01);
    ingest(&mut stream, &policy, &"う".repeat(57), 0.02);
    settle(&mut stream, 4.0);
    assert_eq!(statuses(&stream), vec!["accepted"; 3]);
}

#[test]
fn same_frame_batch_fragments_followed_by_brief_prompt_remain_eligible() {
    let mut stream = Stream::default();
    let policy = raw_policy("game");
    let batch = distinct_multiline_batch(11, 24);
    ingest(&mut stream, &policy, &batch, 0.0);
    ingest(&mut stream, &policy, &"い".repeat(38), 0.01);
    ingest(&mut stream, &policy, &"う".repeat(57), 0.02);
    let events = ingest(&mut stream, &policy, "選択肢を選ぶ。", 0.50);
    assert!(!events.iter().any(|e| matches!(e, Event::SkipStarted(_))));
    settle(&mut stream, 4.0);
    assert_eq!(statuses(&stream), vec!["accepted"; 4]);
}

#[test]
fn brief_speaker_name_before_same_frame_fragments_remains_eligible() {
    let mut stream = Stream::default();
    let policy = raw_policy("game");
    ingest(&mut stream, &policy, "太郎", 0.0);
    let batch = distinct_multiline_batch(11, 24);
    ingest(&mut stream, &policy, &batch, 0.50);
    ingest(&mut stream, &policy, &"い".repeat(38), 0.51);
    let events = ingest(&mut stream, &policy, &"う".repeat(57), 0.52);
    assert!(!events.iter().any(|e| matches!(e, Event::SkipStarted(_))));
    settle(&mut stream, 4.0);
    assert_eq!(statuses(&stream), vec!["accepted"; 4]);
}

#[test]
fn brief_line_does_not_turn_same_frame_replacements_into_rapid_control_or_sustained_burst() {
    // Rapid / sustained check: 3 same-frame replacements + brief prompt 0.5s later
    let mut stream = Stream::default();
    let policy = raw_policy("game");
    ingest(&mut stream, &policy, &"あ".repeat(112), 0.0);
    ingest(&mut stream, &policy, &"い".repeat(33), 0.01);
    ingest(&mut stream, &policy, &"う".repeat(28), 0.02);
    let events = ingest(&mut stream, &policy, "はい。", 0.50);
    assert!(!events.iter().any(|e| matches!(e, Event::SkipStarted(_))));
    settle(&mut stream, 4.0);
    assert_eq!(statuses(&stream), vec!["accepted"; 4]);

    // Ctrl burst check: brief uncontrolled name + 2 same-frame controlled fragments
    let mut stream = Stream::default();
    ingest_with(&mut stream, &policy, "太郎", 0.0, "texthook", false);
    ingest_with(
        &mut stream,
        &policy,
        &"あ".repeat(30),
        0.50,
        "texthook",
        true,
    );
    let (_, events) = ingest_with(
        &mut stream,
        &policy,
        &"い".repeat(30),
        0.51,
        "texthook",
        true,
    );
    assert!(!events.iter().any(|e| matches!(e, Event::SkipStarted(_))));
    settle(&mut stream, 4.0);
    assert_eq!(statuses(&stream), vec!["accepted"; 3]);

    // Sustained burst check: 3 same-frame replacements + brief prompt after WINDOW expires
    let mut stream = Stream::default();
    ingest(&mut stream, &policy, &"あ".repeat(90), 0.0);
    ingest(&mut stream, &policy, &"い".repeat(80), 0.01);
    ingest(&mut stream, &policy, &"う".repeat(80), 0.02);
    let events = ingest(&mut stream, &policy, "はい。", 1.60);
    assert!(!events.iter().any(|e| matches!(e, Event::SkipStarted(_))));
    settle(&mut stream, 5.0);
    assert_eq!(statuses(&stream), vec!["accepted"; 4]);
}

#[test]
fn scrolling_log_extensions_do_not_hide_batched_skip_volume() {
    let mut stream = Stream::default();
    let policy = raw_policy("game");
    let mut acc = String::new();
    for i in 0..8 {
        let ch = char::from_u32(0x3041 + i).unwrap().to_string();
        acc.push_str(&ch.repeat(250));
        ingest(&mut stream, &policy, &acc, i as f64 * 0.15);
    }
    settle(&mut stream, 4.0);
    assert!(statuses(&stream).iter().all(|&s| s == "skipped"));
}

#[test]
fn tiny_fragment_flood_still_confirms_volume_skip() {
    let mut stream = Stream::default();
    let policy = raw_policy("game");
    for i in 0..40 {
        let lead = char::from_u32(0x3041 + (i % 40)).unwrap();
        let text = format!("{lead}{}", "あ".repeat(7));
        ingest(&mut stream, &policy, &text, i as f64 * 0.02);
    }
    settle(&mut stream, 5.0);
    assert!(statuses(&stream).iter().all(|&s| s == "skipped"));
}

#[test]
fn large_single_line_and_name_are_not_skipping() {
    let mut stream = Stream::default();
    let policy = raw_policy("game");
    ingest(&mut stream, &policy, "太郎", 0.0);
    ingest(&mut stream, &policy, &"長い文章".repeat(200), 0.1);
    settle(&mut stream, 3.0);
    assert_eq!(statuses(&stream), vec!["accepted"; 2]);
}

#[test]
fn typewriter_prefixes_do_not_count_as_replaced_dialogue() {
    let mut stream = Stream::default();
    let policy = raw_policy("game");
    let text = "普通に文字が少しずつ表示されている文章を読んでいる。".repeat(3);
    let chars: Vec<char> = text.chars().collect();
    for i in 1..=chars.len() {
        let prefix: String = chars[..i].iter().collect();
        ingest(&mut stream, &policy, &prefix, i as f64 * 0.05);
    }
    settle(&mut stream, 8.0);
    assert!(statuses(&stream).iter().all(|&s| s == "accepted"));
}

#[test]
fn duplicate_redraws_do_not_extend_skip_or_inflate_volume() {
    let mut stream = Stream::default();
    let policy = raw_policy("game");
    let text = "表示中の普通の文章。".repeat(10);
    for i in 0..30 {
        ingest(&mut stream, &policy, &text, i as f64 * 0.05);
    }
    settle(&mut stream, 4.0);
    assert_eq!(statuses(&stream), vec!["accepted"]);
}

#[test]
fn short_replies_and_manual_input_remain_eligible() {
    let mut stream = Stream::default();
    let policy = raw_policy("game");
    for (i, text) in ["え？", "うん。", "はい。", "どうして？", "そうか。"]
        .into_iter()
        .enumerate()
    {
        ingest(&mut stream, &policy, text, i as f64 * 0.3);
    }
    let (_, events) = ingest_with(
        &mut stream,
        &policy,
        &"明示的に選択した文章".repeat(100),
        1.3,
        "manual",
        false,
    );
    assert!(matches!(
        events.last(),
        Some(Event::Append(r)) if r.stats_status == "pending_manual"
    ));
    settle(&mut stream, 4.0);
    assert_eq!(statuses(&stream), vec!["accepted"; 6]);
}

#[test]
fn quiet_recovery_fires_without_new_text_and_keeps_final_batch_excluded() {
    let mut stream = Stream::default();
    let policy = raw_policy("game");
    for i in 0..4 {
        let ch = char::from_u32(0x3041 + i).unwrap().to_string();
        ingest(&mut stream, &policy, &ch.repeat(300), i as f64 * 0.25);
    }
    let ended = settle(&mut stream, 3.0)
        .iter()
        .filter(|e| matches!(e, Event::SkipEnded(_)))
        .count();
    assert_eq!(ended, 1);
    assert!(!settle(&mut stream, 4.0)
        .iter()
        .any(|e| matches!(e, Event::SkipEnded(_))));
    assert_eq!(statuses(&stream), vec!["skipped"; 4]);
    ingest(&mut stream, &policy, "ここからは普通の文章に戻る。", 5.0);
    settle(&mut stream, 8.0);
    assert_eq!(stream.records().last().unwrap().stats_status, "accepted");
}

#[test]
fn scene_change_does_not_carry_skip_into_next_game() {
    let mut stream = Stream::default();
    let game = raw_policy("game");
    for i in 0..4 {
        let ch = char::from_u32(0x3041 + i).unwrap().to_string();
        ingest(&mut stream, &game, &ch.repeat(300), i as f64 * 0.25);
    }
    let other = raw_policy("other");
    ingest(&mut stream, &other, "別のゲームの普通の文章。", 1.0);
    settle(&mut stream, 4.0);
    assert_eq!(stream.records().last().unwrap().stats_status, "accepted");
}

#[test]
fn same_frame_fragments_are_not_fast_forward() {
    let mut stream = Stream::default();
    let policy = raw_policy("game");
    for i in 0..5 {
        let ch = char::from_u32(0x3041 + i).unwrap().to_string();
        ingest(&mut stream, &policy, &ch.repeat(50), i as f64 * 0.001);
    }
    settle(&mut stream, 4.0);
    assert_eq!(statuses(&stream), vec!["accepted"; 5]);
}

#[test]
fn only_verified_landing_suffix_is_counted_once() {
    let mut stream = Stream::default();
    let policy = raw_policy("game");
    let visible = "ここで止まって読む最後の文章。";
    for i in 0..4 {
        let ch = char::from_u32(0x3041 + i).unwrap().to_string();
        ingest(
            &mut stream,
            &policy,
            &format!("{}{visible}", ch.repeat(300)),
            i as f64 * 0.25,
        );
    }
    settle(&mut stream, 3.0);
    let mut events = Vec::new();
    assert!(!stream.recover(
        "関係のないメニューや背景の文章",
        &policy,
        Clock::at(ns(4.0)),
        &mut events
    ));
    assert!(stream.recover(visible, &policy, Clock::at(ns(4.0)), &mut events));
    let accepted: Vec<_> = stream
        .records()
        .filter(|r| r.stats_status == "accepted")
        .collect();
    assert_eq!(accepted.len(), 1);
    assert_eq!(accepted[0].text.as_ref(), visible);
    assert!(accepted[0].skip_overlay);
    assert!(!stream.recover(visible, &policy, Clock::at(ns(5.0)), &mut events));
}

#[test]
fn exact_visible_landing_can_be_restored_without_a_second_record() {
    let mut stream = Stream::default();
    let policy = raw_policy("game");
    for i in 0..4 {
        let ch = char::from_u32(0x3041 + i).unwrap().to_string();
        ingest(&mut stream, &policy, &ch.repeat(200), i as f64 * 0.25);
    }
    settle(&mut stream, 3.0);
    let last_text = stream.records().last().unwrap().text.to_string();
    let mut events = Vec::new();
    assert!(stream.recover(&last_text, &policy, Clock::at(ns(4.0)), &mut events));
    assert_eq!(stream.records().len(), 4);
    assert_eq!(stream.records().last().unwrap().stats_status, "accepted");
}

#[test]
fn new_activity_invalidates_old_landing_scan() {
    let mut stream = Stream::default();
    let policy = raw_policy("game");
    for i in 0..4 {
        let ch = char::from_u32(0x3041 + i).unwrap().to_string();
        ingest(&mut stream, &policy, &ch.repeat(200), i as f64 * 0.25);
    }
    settle(&mut stream, 3.0);
    let last_text = stream.records().last().unwrap().text.to_string();
    ingest(&mut stream, &policy, "新しい場面の普通の文章", 4.0);
    assert!(!stream.recover(&last_text, &policy, Clock::at(ns(4.0)), &mut Vec::new()));
}

#[test]
fn shutdown_commits_normal_pending_text_without_waiting() {
    let mut stream = Stream::default();
    let policy = raw_policy("game");
    ingest(&mut stream, &policy, "通常の終了前の最後の文章", 0.0);
    let mut events = Vec::new();
    stream.finish(Clock::at(ns(0.1)), &mut events);
    assert!(matches!(events.last(), Some(Event::StatsReady(_))));
    assert_eq!(stream.records().last().unwrap().stats_status, "accepted");
}

#[test]
fn ctrl_supports_detection_when_hook_samples_fast_forward_sparsely() {
    let mut stream = Stream::default();
    let policy = raw_policy("game");
    for i in 0..4 {
        let ch = char::from_u32(0x3041 + i).unwrap().to_string();
        ingest_with(
            &mut stream,
            &policy,
            &ch.repeat(40),
            i as f64 * 0.6,
            "texthook",
            true,
        );
    }
    assert_eq!(statuses(&stream), vec!["skipped"; 4]);
    assert!(settle(&mut stream, 5.0)
        .iter()
        .any(|e| matches!(e, Event::SkipEnded(_))));
}

#[test]
fn ctrl_held_on_one_stationary_line_does_not_exclude_it() {
    let mut stream = Stream::default();
    let policy = raw_policy("game");
    for i in 0..20 {
        ingest_with(
            &mut stream,
            &policy,
            "操作を待っている選択肢の文章。",
            i as f64 * 0.1,
            "texthook",
            true,
        );
    }
    settle(&mut stream, 5.0);
    assert_eq!(statuses(&stream), vec!["accepted"]);
}

#[test]
fn suspicion_expires_when_dialogue_returns_to_normal_cadence_or_brief_line() {
    let mut stream = Stream::default();
    let policy = raw_policy("game");
    ingest(&mut stream, &policy, &"あ".repeat(80), 0.0);
    let events = ingest(&mut stream, &policy, &"い".repeat(80), 0.2);
    assert!(events.iter().any(|e| matches!(e, Event::SkipStarted(_))));
    ingest(&mut stream, &policy, &"う".repeat(16), 1.2);
    let events = ingest(&mut stream, &policy, &"え".repeat(16), 1.8);
    assert!(events.iter().any(|e| matches!(e, Event::SkipEnded(_))));
    settle(&mut stream, 5.0);
    assert_eq!(statuses(&stream), vec!["accepted"; 4]);

    // A brief line after FAST_WINDOW must not refresh stale suspicion.
    let mut stream = Stream::default();
    ingest(&mut stream, &policy, &"あ".repeat(60), 0.0);
    let events = ingest(&mut stream, &policy, &"い".repeat(60), 0.2);
    assert!(events.iter().any(|e| matches!(e, Event::SkipStarted(_))));
    ingest(&mut stream, &policy, "え？", 0.8);
    let events = ingest(&mut stream, &policy, "うん。", 1.8);
    assert!(events.iter().any(|e| matches!(e, Event::SkipEnded(_))));
    settle(&mut stream, 5.0);
    assert_eq!(statuses(&stream), vec!["accepted"; 4]);
}

#[test]
fn manual_stats_wait_for_earlier_automatic_text_without_being_skip_classified() {
    let mut stream = Stream::default();
    let policy = raw_policy("game");
    let (first, _) = ingest_with(
        &mut stream,
        &policy,
        "先に到着した自動取り込みの文章。",
        0.0,
        "texthook",
        false,
    );
    let (second, _) = ingest_with(
        &mut stream,
        &policy,
        "後から手動で取り込んだ文章。",
        0.1,
        "manual",
        false,
    );
    let ready: Vec<_> = settle(&mut stream, 3.0)
        .into_iter()
        .filter_map(|e| match e {
            Event::StatsReady(r) => Some(r.line_id.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(
        ready,
        vec![
            first["line_id"].as_str().unwrap().to_owned(),
            second["line_id"].as_str().unwrap().to_owned()
        ]
    );
}

#[test]
fn batched_two_flush_skip_is_excluded() {
    let mut stream = Stream::default();
    let policy = raw_policy("game");
    ingest(&mut stream, &policy, &"あ".repeat(97), 0.0);
    ingest(&mut stream, &policy, &"い".repeat(153), 1.07);
    settle(&mut stream, 5.0);
    assert_eq!(statuses(&stream), vec!["skipped"; 2]);
}

#[test]
fn fast_asymmetric_batched_burst_is_excluded() {
    let mut stream = Stream::default();
    let policy = raw_policy("game");
    ingest(&mut stream, &policy, &"あ".repeat(59), 0.0);
    ingest(&mut stream, &policy, &"い".repeat(373), 0.57);
    settle(&mut stream, 5.0);
    assert_eq!(statuses(&stream), vec!["skipped"; 2]);
}

#[test]
fn three_batched_rapid_replacements_are_excluded() {
    let mut stream = Stream::default();
    let policy = raw_policy("game");
    ingest(&mut stream, &policy, &"あ".repeat(112), 0.0);
    ingest(&mut stream, &policy, &"い".repeat(33), 0.11);
    ingest(&mut stream, &policy, &"う".repeat(28), 0.23);
    settle(&mut stream, 5.0);
    assert_eq!(statuses(&stream), vec!["skipped"; 3]);
}

#[test]
fn sustained_multi_second_batched_skip_is_excluded() {
    let mut stream = Stream::default();
    let policy = raw_policy("game");
    ingest(&mut stream, &policy, &"あ".repeat(70), 0.0);
    ingest(&mut stream, &policy, &"い".repeat(69), 1.05);
    ingest(&mut stream, &policy, &"う".repeat(61), 1.70);
    ingest(&mut stream, &policy, &"え".repeat(75), 2.35);
    settle(&mut stream, 6.0);
    let st = statuses(&stream);
    assert!(st[1..].iter().all(|&s| s == "skipped"));
    assert!(st.iter().filter(|&&s| s == "skipped").count() >= 3);
}

#[test]
fn confirmed_skip_does_not_reset_mid_streak_during_continuation_or_brief_fade() {
    let mut stream = Stream::default();
    let policy = raw_policy("game");
    ingest(&mut stream, &policy, &"あ".repeat(120), 0.0);
    ingest(&mut stream, &policy, &"い".repeat(130), 0.25);
    assert_eq!(statuses(&stream), vec!["skipped"; 2]);
    ingest(&mut stream, &policy, &"う".repeat(65), 1.20);
    ingest(&mut stream, &policy, &"え".repeat(60), 2.10);
    ingest(&mut stream, &policy, &"お".repeat(65), 3.00);
    ingest(&mut stream, &policy, &"か".repeat(110), 4.70);
    settle(&mut stream, 8.0);
    assert_eq!(statuses(&stream), vec!["skipped"; 6]);
}

#[test]
fn suspended_suspicion_holds_first_batch_until_confirmation() {
    let mut stream = Stream::default();
    let policy = raw_policy("game");
    ingest(&mut stream, &policy, &"あ".repeat(80), 0.0);
    let events = ingest(&mut stream, &policy, &"い".repeat(80), 0.25);
    assert!(events.iter().any(|e| matches!(e, Event::SkipStarted(_))));
    ingest(&mut stream, &policy, &"う".repeat(110), 1.65);
    settle(&mut stream, 5.0);
    assert_eq!(statuses(&stream), vec!["skipped"; 3]);
}

#[test]
fn fast_real_reading_is_not_classified_as_skipping() {
    let policy = raw_policy("game");

    // Fast Japanese skimming (~90k chars/hr: 35 compact chars every 1.4s)
    let mut stream = Stream::default();
    for i in 0..12 {
        let ch = char::from_u32(0x3041 + (i % 40)).unwrap().to_string();
        ingest(&mut stream, &policy, &ch.repeat(35), i as f64 * 1.4);
    }
    settle(&mut stream, 20.0);
    assert!(statuses(&stream).iter().all(|&s| s == "accepted"));

    // Rapid short emotional dialogue (18 compact chars every 0.55s)
    let mut stream = Stream::default();
    for i in 0..8 {
        let ch = char::from_u32(0x3041 + (i % 40)).unwrap().to_string();
        ingest(&mut stream, &policy, &ch.repeat(18), i as f64 * 0.55);
    }
    settle(&mut stream, 10.0);
    assert!(statuses(&stream).iter().all(|&s| s == "accepted"));

    // Fast English reading (~500 WPM: 65 alphanumeric chars every 2.0s)
    let mut stream = Stream::default();
    for i in 0..10 {
        let ch = char::from_u32('a' as u32 + (i % 26)).unwrap().to_string();
        ingest(&mut stream, &policy, &ch.repeat(65), i as f64 * 2.0);
    }
    settle(&mut stream, 25.0);
    assert!(statuses(&stream).iter().all(|&s| s == "accepted"));
}

#[test]
fn normal_line_before_large_nvl_wall_and_two_short_clicks_are_accepted() {
    let policy = raw_policy("game");

    // Fast read of a 55-char line (1.3s) followed by a large 280-char narration wall
    let mut stream = Stream::default();
    ingest(&mut stream, &policy, &"あ".repeat(55), 0.0);
    ingest(&mut stream, &policy, &"い".repeat(280), 1.3);
    settle(&mut stream, 5.0);
    assert_eq!(statuses(&stream), vec!["accepted"; 2]);

    // Two quick 15-char lines landing on a 180-char narration wall
    let mut stream = Stream::default();
    ingest(&mut stream, &policy, &"あ".repeat(15), 0.0);
    ingest(&mut stream, &policy, &"い".repeat(15), 0.2);
    ingest(&mut stream, &policy, &"う".repeat(180), 0.4);
    settle(&mut stream, 5.0);
    assert_eq!(statuses(&stream), vec!["accepted"; 3]);

    // Two 140-char NVL pages 2.5s apart
    let mut stream = Stream::default();
    ingest(&mut stream, &policy, &"あ".repeat(140), 0.0);
    ingest(&mut stream, &policy, &"い".repeat(140), 2.5);
    settle(&mut stream, 7.0);
    assert_eq!(statuses(&stream), vec!["accepted"; 2]);
}
