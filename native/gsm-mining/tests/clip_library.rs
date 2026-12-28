use gsm_mining::clips::{catalog, find_saved_clip_for_lines, load_clip, ClipFolders};
use serde_json::json;
use std::fs;

#[test]
fn saved_replay_lookup_skips_incomplete_and_missing_copies_of_the_same_line() {
    let root = tempfile::tempdir().unwrap();
    let first = json!({"id":"one","role":"selected","time":"2026-09-01T12:00:00","text":"一"});
    let second = json!({"id":"two","role":"selected","time":"2026-09-01T12:00:02","text":"二"});
    let write = |name: &str, lines: serde_json::Value, video: bool| {
        let folder = root.path().join("2026-09-01").join(name);
        fs::create_dir_all(&folder).unwrap();
        let manifest = json!({
            "clip": {"file": "clip.mkv", "end_time": "2026-09-01T12:00:10"},
            "lines": lines,
        });
        fs::write(folder.join("manifest.json"), manifest.to_string()).unwrap();
        if video {
            fs::write(folder.join("clip.mkv"), b"video").unwrap();
        }
        folder
    };
    let mut context = first.clone();
    context["role"] = json!("context");
    write("12-00-00-000_0", json!([context, second]), true);
    let single = write("12-00-00-000_a", json!([first]), true);
    write("12-00-00-000_b", json!([first, second]), false);
    let both = write("12-00-00-000_c", json!([first, second]), true);
    let wanted = load_clip(&both).unwrap().selected;
    let find = |lines| find_saved_clip_for_lines(root.path(), lines).map(|clip| clip.folder);
    assert_eq!(find(&wanted[..1]), Some(single));
    assert_eq!(find(&wanted), Some(both.clone()));

    // Renamed clips still participate in the fallback library scan.
    let legacy = both.with_file_name("legacy");
    fs::rename(both, &legacy).unwrap();
    assert_eq!(find(&wanted), Some(legacy.clone()));
    fs::remove_file(legacy.join("clip.mkv")).unwrap();
    assert_eq!(find(&wanted), None);
}

#[test]
fn catalogue_orders_clips_and_handles_missing_media_and_malformed_manifests() {
    let root = tempfile::tempdir().unwrap();
    for (id, text) in [
        ("a/one", "古い"),
        ("b/two", "新しい"),
        ("b/unreadable", "broken"),
    ] {
        let folder = root.path().join(id);
        fs::create_dir_all(&folder).unwrap();
        let manifest = json!({"clip":{"file":"clip.mkv","end_time":"2026-09-01T00:00:05"},
            "lines":[{"id":"previous","role":"previous","time":"2026-09-01T00:00:00","text":"前"},
            {"id":"selected","role":"selected","time":"2026-09-01T00:00:02","text":text}]});
        fs::write(
            folder.join("manifest.json"),
            if text == "broken" {
                String::from("{}")
            } else {
                manifest.to_string()
            },
        )
        .unwrap();
    }
    fs::write(root.path().join("a/one/clip.mkv"), b"abcd").unwrap();
    let result = catalog(Some(root.path()));
    assert_eq!(
        result,
        json!({"clips":[{"id":"b/two","size_bytes":0,"lines":[{"id":"selected","text":"新しい"}]},
        {"id":"a/one","size_bytes":4,"lines":[{"id":"selected","text":"古い"}]}]})
    );
    assert!(catalog(None)["error"].is_string());
    let library = ClipFolders::open(root.path()).unwrap();
    assert!(library.resolve("b/two").is_some());
    for invalid in [
        "",
        ".",
        "..",
        "../outside",
        "b",
        "b/../b/two",
        "b/two/child",
        "b/missing",
        "/outside",
        "C:/outside",
    ] {
        assert!(library.resolve(invalid).is_none(), "{invalid}");
    }
}
