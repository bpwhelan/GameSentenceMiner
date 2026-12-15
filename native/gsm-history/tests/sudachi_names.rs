use gsm_history::History;
use serde_json::json;
use std::collections::BTreeMap;
use std::fs;

fn read_csv_map(path: &std::path::Path) -> BTreeMap<String, String> {
    csv::ReaderBuilder::new()
        .has_headers(false)
        .from_path(path)
        .unwrap()
        .records()
        .map(|r| {
            let r = r.unwrap();
            assert_eq!(r.len(), 19);
            (r[0].to_owned(), r[11].to_owned())
        })
        .collect()
}

#[test]
fn sudachi_sources_reuse_the_installed_hash_and_restore_a_missing_csv() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("gsm.db");
    let db = gsm_db::open_profile(&path, "ja").unwrap();
    let people = json!({"characters":{
        "main":[
            {"name":"Katou Umi","name_original":"加藤 うみ",
             "aliases":["ウミ","プリシア","a,b","Nick","たけるさん","加藤"],
             "image_base64":"data:image/png;base64,unused"},
            {"name":"Niimi Sora","name_original":"新海 天","aliases":[]},
            {"name":"Kousaka Haruka","name_original":"香坂 春風","aliases":[]},
            {"name":"First Princess","name_original":"姉姫","aliases":[]},
            {"name":"King","name_original":"王","aliases":[]},
            {"name":"Al Azif","name_original":"アル・アジフ","aliases":[]},
            {"name":"Ross Midou","name_original":"ロス＝御堂","aliases":[]}
        ],
        "side":[{"name":"Katou Umi","name_original":"加藤 うみ"}]
    }});
    db.execute(
        "INSERT INTO games(id,obs_scene_name,title_original,vndb_character_data) VALUES('g','scene','ゲーム',?)",
        [people.to_string()],
    )
    .unwrap();
    let history = History::default();
    let generation = history.generation().unwrap();
    let write = || {
        history
            .export_sudachi_names(&path, "g", generation)
            .unwrap()
    };
    assert!(write());
    let root = dir.path().join("dictionaries/sudachi");
    let csv = root.join("csv/gsm-characters.csv");
    let meta = root.join("metadata/gsm-characters.json");
    let map = read_csv_map(&csv);

    // Full names (no embedded spaces) and 2+ char kanji parts are included
    assert_eq!(map.get("加藤うみ").map(String::as_str), Some("カトウウミ"));
    assert_eq!(map.get("加藤").map(String::as_str), Some("カトウ"));
    assert_eq!(map.get("新海天").map(String::as_str), Some("ニイミソラ"));
    assert_eq!(map.get("新海").map(String::as_str), Some("ニイミ"));
    assert_eq!(map.get("香坂春風").map(String::as_str), Some("コウサカハルカ"));
    assert_eq!(map.get("香坂").map(String::as_str), Some("コウサカ"));
    assert_eq!(map.get("春風").map(String::as_str), Some("ハルカ"));
    assert_eq!(map.get("アル・アジフ").map(String::as_str), Some("アルアジフ"));
    assert_eq!(map.get("アジフ").map(String::as_str), Some("アジフ"));
    assert_eq!(map.get("ロス＝御堂").map(String::as_str), Some("ロスミドウ"));
    assert_eq!(map.get("御堂").map(String::as_str), Some("ミドウ"));
    assert_eq!(map.get("プリシア").map(String::as_str), Some("プリシア"));

    // Unsafe / non-Japanese / 1-char / space-separated / honorific-suffixed entries are excluded
    assert!(!map.contains_key("加藤 うみ"));
    assert!(!map.contains_key("天"));
    assert!(!map.contains_key("うみ"));
    assert!(!map.contains_key("ウミ"));
    assert!(!map.contains_key("姉姫"));
    assert!(!map.contains_key("王"));
    assert!(!map.contains_key("a,b"));
    assert!(!map.contains_key("Nick"));
    assert!(!map.contains_key("たけるさん"));

    let metadata: serde_json::Value = serde_json::from_slice(&fs::read(&meta).unwrap()).unwrap();
    assert_eq!(metadata["row_count"], map.len());
    assert_eq!(metadata["title"], "ゲーム");
    assert_eq!(metadata["game_id"], "g");

    // Idempotent when unchanged; restores if CSV is deleted
    assert!(!write());
    fs::remove_file(&csv).unwrap();
    assert!(write());

    // Clearing removes managed files but preserves manually placed CSVs
    let manual = root.join("csv/custom-manual.csv");
    fs::write(&manual, "custom\n").unwrap();
    assert!(history
        .sync_sudachi_character_names(&path, None, generation)
        .unwrap());
    assert!(!csv.exists());
    assert!(!meta.exists());
    assert!(manual.is_file());

    history.close().unwrap();
    assert!(history
        .export_sudachi_names(&path, "g", generation)
        .is_err());
    assert!(history
        .export_sudachi_names(&path, "../outside", history.generation().unwrap())
        .is_err());
}

#[test]
fn anilist_western_order_and_legacy_cleanup_work() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("gsm.db");
    let db = gsm_db::open_profile(&path, "ja").unwrap();
    let anilist = json!({
        "media_id": 9253,
        "media_type": "ANIME",
        "characters": {
            "main": [
                {"name": "Rintarou Okabe", "name_original": "岡部 倫太郎", "aliases": []},
                {"name": "Kurisu Makise", "name_original": "牧瀬 紅莉栖", "aliases": ["クリス"]}
            ]
        }
    });
    db.execute(
        "INSERT INTO games(id,obs_scene_name,title_original,vndb_character_data) VALUES('sg','SG','STEINS;GATE',?)",
        [anilist.to_string()],
    )
    .unwrap();

    // Seed a legacy per-game export plus a manual user CSV
    let root = dir.path().join("dictionaries/sudachi");
    fs::create_dir_all(root.join("csv")).unwrap();
    fs::create_dir_all(root.join("metadata")).unwrap();
    fs::write(root.join("csv/old-game.csv"), "old\n").unwrap();
    fs::write(
        root.join("metadata/old-game.json"),
        json!({"game_id":"old-game","title":"Old","obs_scene_name":"Old","row_count":1,"source_hash":"abc"}).to_string(),
    )
    .unwrap();
    fs::write(root.join("csv/my-custom.csv"), "keep\n").unwrap();

    let history = History::default();
    let generation = history.generation().unwrap();
    assert!(history
        .sync_sudachi_character_names(&path, Some("sg"), generation)
        .unwrap());

    assert!(!root.join("csv/old-game.csv").exists());
    assert!(!root.join("metadata/old-game.json").exists());
    assert!(root.join("csv/my-custom.csv").is_file());

    let map = read_csv_map(&root.join("csv/gsm-characters.csv"));
    assert_eq!(map.get("岡部倫太郎").map(String::as_str), Some("オカベリンタロウ"));
    assert_eq!(map.get("岡部").map(String::as_str), Some("オカベ"));
    assert_eq!(map.get("倫太郎").map(String::as_str), Some("リンタロウ"));
    assert_eq!(map.get("牧瀬紅莉栖").map(String::as_str), Some("マキセクリス"));
    assert_eq!(map.get("牧瀬").map(String::as_str), Some("マキセ"));
    assert_eq!(map.get("紅莉栖").map(String::as_str), Some("クリス"));
    assert_eq!(map.get("クリス").map(String::as_str), Some("クリス"));
}
