use gsm_mining::{
    clips::{
        find_saved_clip_for_lines, find_saved_folder, load_clip, ClipFolders, ClipTiming,
        ClipWindow,
    },
    config::ProfileConfig,
    ffmpeg::MediaTools,
    frame_selector::Layout,
    pause_gaps::PauseHistory,
    text::GameLine,
};
use serde_json::json;
use std::{
    fs,
    time::{Duration, UNIX_EPOCH},
};

fn line(id: &str, time: f64) -> GameLine {
    serde_json::from_value(json!({"id":id,"text":id,"time_epoch":time})).unwrap()
}

fn line_with_source(id: &str, text: &str, time: f64, source: &str) -> GameLine {
    serde_json::from_value(json!({
        "id": id,
        "text": text,
        "time_epoch": time,
        "source": source,
        "scene": "VN"
    }))
    .unwrap()
}

#[test]
fn recording_window_waits_for_context_and_clamps_to_the_replay() {
    let mut w = ClipWindow::single(line("選", 100.), vec![line("前", 93.)], vec![]);
    assert_eq!(w.wait_seconds(100.), 20.);
    // Issue #632: when no next line arrives, offsets must keep the full 20s tail that
    // wait_seconds waited for instead of discarding footage after +2s.
    assert_eq!(w.offsets(120., 30.).unwrap(), (1., 30.));
    // Even if the replay continues past +20s, the clip stays bounded to the 20s tail.
    assert_eq!(w.offsets(135., 45.).unwrap(), (1., 30.));

    w.after = vec![line("次", 104.), line("終", 106.)];
    assert_eq!(w.wait_seconds(105.), 3.);
    assert_eq!(w.offsets(110., 15.).unwrap(), (0., 13.));
    assert!(w.offsets(130., 15.).is_err());
    assert_eq!(w.entries(95., 100.).len(), 1);
}

#[test]
fn single_next_line_stops_wait_promptly_while_preserving_minimum_tail() {
    // Rapid follow-up line (0.5s later): still keeps at least min_after_selected (6s).
    let rapid = ClipWindow::single(line("選", 100.), vec![], vec![line("次", 100.5)]);
    assert_eq!(rapid.bounds(&ClipTiming::default()), (98., 106.));
    assert_eq!(rapid.wait_seconds(100.5), 5.5);
    assert_eq!(rapid.offsets(110., 15.).unwrap(), (3., 11.));

    // Normal reading pace (8s later): stops waiting 2s after the next line instead of
    // waiting another 10s for a second following line.
    let normal = ClipWindow::single(line("選", 100.), vec![], vec![line("次", 108.)]);
    assert_eq!(normal.bounds(&ClipTiming::default()), (98., 110.));
    assert_eq!(normal.wait_seconds(108.5), 1.5);
    assert_eq!(normal.wait_seconds(111.), 0.);
    assert_eq!(normal.offsets(112., 20.).unwrap(), (6., 18.));
}

#[test]
fn distant_context_lines_do_not_bloat_clip_window() {
    let w = ClipWindow::single(
        line("選", 500.),
        vec![line("古", 100.), line("前", 495.)],
        vec![line("次", 507.), line("遠", 800.)],
    );
    assert_eq!(w.bounds(&ClipTiming::default()), (493., 509.));

    // When both previous and next lines are far away (e.g. AFK / pause), fall back to
    // the selected line's own pre-padding and no-next-line tail.
    let isolated = ClipWindow::single(
        line("選", 500.),
        vec![line("古", 100.)],
        vec![line("遠", 800.)],
    );
    assert_eq!(isolated.bounds(&ClipTiming::default()), (498., 520.));
}

#[test]
fn source_padding_and_profile_offsets_expand_clip_bounds() {
    let cropper = ClipWindow::single(
        line_with_source("c1", "台詞", 100., "screen_cropper"),
        vec![],
        vec![],
    );
    // screen_cropper has 5s source_padding + 2s default pre_padding = 7s before line.
    assert_eq!(cropper.bounds(&ClipTiming::default()), (93., 120.));

    let mut config = ProfileConfig::default();
    config.audio.beginning_offset = -4.0;
    config.audio.pre_vad_end_offset = 3.0;
    config.screenshot.seconds_after_line = 5.0;
    config.obs.replay_buffer_duration_seconds = 15;
    let timing = ClipTiming::from_config(&config);
    assert_eq!(timing.pre_padding, 5.0);
    assert_eq!(timing.post_padding, 4.0);
    assert_eq!(timing.min_after_selected, 7.0);

    // A 15s replay buffer caps waiting so the selected line never ages out before capture.
    let w = ClipWindow::single(line("選", 100.), vec![], vec![]);
    assert_eq!(w.wait_seconds_with(101., &timing), 9.0);
    assert_eq!(w.wait_seconds_with(111., &timing), 0.0);
}

#[test]
fn multi_line_clip_spans_all_selected_lines_and_deduplicates_by_exact_selection() {
    let l1 = line("l1", 100.);
    let l2 = line("l2", 106.);
    let w = ClipWindow {
        selected: vec![l1.clone(), l2.clone()],
        before: vec![line("prev", 96.)],
        after: vec![],
    };
    assert_eq!(w.bounds(&ClipTiming::default()), (94., 126.));

    let root = tempfile::tempdir().unwrap();
    let clip_dir = root.path().join("2026-11-21").join("01-02-03-456_multi");
    fs::create_dir_all(&clip_dir).unwrap();
    fs::write(clip_dir.join("clip.mp4"), b"video").unwrap();
    let manifest = json!({
        "clip": {"file": "clip.mp4", "end_time": "2026-11-21T01:02:26.000000"},
        "lines": [
            {"id": "l1", "text": "一つ目", "time": "2026-11-21T01:02:03.456000", "role": "selected"},
            {"id": "l2", "text": "二つ目", "time": "2026-11-21T01:02:09.456000", "role": "selected"}
        ]
    });
    fs::write(clip_dir.join("manifest.json"), manifest.to_string()).unwrap();

    let found = find_saved_clip_for_lines(root.path(), &[l1.clone(), l2.clone()]).unwrap();
    assert_eq!(found.selected.len(), 2);
    assert!(find_saved_clip_for_lines(root.path(), &[l1, line("other", 108.)]).is_none());
}

#[test]
fn finds_legacy_manifest_by_selected_id_only() {
    let root = tempfile::tempdir().unwrap();
    let folder = root.path().join("2026-11-21").join("01-02-03-456_台詞");
    fs::create_dir_all(&folder).unwrap();
    fs::write(
        folder.join("manifest.json"),
        r#"{"lines":[{"role":"previous","id":"context"},{"role":"selected","id":"saved"}]}"#,
    )
    .unwrap();
    assert_eq!(find_saved_folder(root.path(), "saved"), Some(folder));
    assert!(find_saved_folder(root.path(), "context").is_none());
}

#[test]
fn save_clip_without_next_line_keeps_full_tail_respects_replay_end_override_and_sanitizes_dots() {
    let dir = tempfile::tempdir().unwrap();
    let media = MediaTools::discover(None, dir.path().join("temp"));
    if std::process::Command::new(&media.ffmpeg)
        .arg("-version")
        .output()
        .is_err()
    {
        return;
    }

    // Create a real 30s MP4 replay with 2s keyframes and audio.
    let replay = dir.path().join("replay.mp4");
    let args: Vec<String> = vec![
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=s=160x120:r=15:d=30",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=30",
        "-c:v",
        "libx264",
        "-g",
        "30",
        "-keyint_min",
        "30",
        "-sc_threshold",
        "0",
        "-c:a",
        "aac",
        "-y",
        &replay.to_string_lossy(),
    ]
    .into_iter()
    .map(String::from)
    .collect();
    media.run_ffmpeg_checked(&args, 0).unwrap();

    let true_replay_end = 1_760_000_130.0;
    // Simulate OBS disk-write lag: file mtime is 1.5s AFTER the actual last frame.
    let lagged_mtime = UNIX_EPOCH + Duration::from_secs_f64(true_replay_end + 1.5);
    fs::OpenOptions::new()
        .write(true)
        .open(&replay)
        .unwrap()
        .set_modified(lagged_mtime)
        .unwrap();

    // Selected line at 105.0 (5s into the 30s replay), NO next line, trailing ASCII dots.
    let selected = line_with_source("dot-line", "それは...", 1_760_000_105.0, "hooker");
    let window = ClipWindow::single(selected.clone(), vec![], vec![]);
    let clips_root = dir.path().join("Clips");
    let pauses = PauseHistory::new(dir.path());
    let timing = ClipTiming::default();

    let folder = window
        .save_with_options(
            &clips_root,
            &replay,
            Some(true_replay_end),
            &timing,
            &media,
            &pauses,
        )
        .unwrap();

    // Trailing dots must be stripped so Windows folder paths resolve cleanly.
    let folder_name = folder.file_name().unwrap().to_string_lossy();
    assert!(!folder_name.ends_with('.'), "folder name ended with dot: {folder_name}");
    let clip_id = folder
        .strip_prefix(&clips_root)
        .unwrap()
        .to_string_lossy()
        .replace(std::path::MAIN_SEPARATOR, "/");
    let library = ClipFolders::open(&clips_root).unwrap();
    assert!(library.resolve(&clip_id).is_some());

    // Saving the same line again returns the existing folder instead of duplicating.
    assert_eq!(window.existing(&clips_root), Some(folder.clone()));

    let saved = load_clip(&folder).unwrap();
    let saved_duration = media.get_video_duration(&saved.clip_path);
    let tail_after_line = saved.clip_end_epoch - selected.time_epoch;
    assert!(
        tail_after_line >= 19.5 && tail_after_line <= 21.0,
        "expected ~20s tail after selected line without next line, got {tail_after_line:.2}s (duration={saved_duration:.2}s)"
    );
    // Explicit replay_end_override must eliminate the 1.5s lagged mtime shift:
    // the clip ends at ~125.0 (selected 105.0 + 20.0), not ~126.5.
    assert!(
        (saved.clip_end_epoch - (selected.time_epoch + 20.0)).abs() < 0.6,
        "clip_end_epoch drifted from true replay end: {:.3} vs {:.3}",
        saved.clip_end_epoch,
        selected.time_epoch + 20.0
    );

    // Mining hours later with saved.clip_end_epoch must locate the exact line position
    // (not the 0.0 fallback that happens if current wall-clock time is passed instead).
    let cfg = ProfileConfig::default();
    let (_, line_pos, _, clip_len) = media.get_video_timings(
        &saved.clip_path,
        &saved.selected[0],
        Some(saved.clip_end_epoch),
        &cfg,
    );
    assert!(
        line_pos > 1.0 && line_pos < 6.0 && (clip_len - line_pos) >= 19.5,
        "unexpected line position in saved clip: line_pos={line_pos:.2}s, clip_len={clip_len:.2}s"
    );

    // Verify screenshot selector can reach frames far beyond +2s (e.g. +15s after the line).
    let ss_time = media.get_screenshot_time(
        &saved.clip_path,
        Some(&saved.selected[0]),
        None,
        false,
        Some(saved.clip_end_epoch),
        &cfg,
    );
    let layout = Layout::probe(&media, &saved.clip_path, ss_time, "beginning").unwrap();
    let page0 = layout.page(0);
    let max_selectable = page0.last().unwrap().seconds;
    assert!(
        max_selectable - ss_time >= 10.0,
        "screenshot selector should cover >=10s past initial frame, got {:.2}s",
        max_selectable - ss_time
    );
}
