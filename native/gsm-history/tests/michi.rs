use gsm_history::History;
use serde_json::{json, Value};

#[test]
fn sends_everything_once_then_only_what_changed() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("gsm.db");
    let db = gsm_db::open_profile(&path, "ja").unwrap();
    db.execute_batch(
        "INSERT INTO games(id,title_original,type) VALUES('g','海','Manga'),('unread','山','Manga');
        INSERT INTO stats_reading_breaks(timestamp) VALUES(15);
        INSERT INTO game_lines(id,game_id,game_name,line_text,timestamp,last_modified) VALUES
        ('old','g','Scene','「猫」',10,NULL),('new','g','Scene','犬',20,20);
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<600)
        INSERT INTO game_lines(id,line_text,timestamp,last_modified) SELECT 'long'||i,printf('%.*c',2000,'x'),i,i FROM n;",
    )
    .unwrap();
    let history = History::default();
    let read = |address: &str| {
        let (batches, start) = history.michi_rows(&path, 0, address).unwrap();
        let mut rows = Vec::<Value>::new();
        for batch in &batches {
            assert!(batch.len() < 1_000_000);
            let mut body: Value = serde_json::from_str(batch).unwrap();
            rows.append(body["rows"].as_array_mut().unwrap());
        }
        (batches.len(), rows, start)
    };

    let (calls, rows, start) = read("a");
    assert_eq!((calls, rows.len()), (2, 604));
    assert_eq!(
        rows[0],
        json!({"table":"game_lines","id":"old","timestamp":10.0,"line_text":"「猫」","game_id":"g","game_name":"Scene",
            "note_ids":null,"screenshot_in_anki":null,"audio_in_anki":null})
    );
    assert_eq!(rows[602]["title_original"], "海");
    assert_eq!(rows[603], json!({"table":"stats_reading_breaks","id":1,"timestamp":15.0}));

    history.finish_michi(&path, 0, "a", start).unwrap();
    assert_eq!(read("a").0, 0);
    assert_eq!(read("another address").0, 2);
    db.execute_batch("UPDATE game_lines SET note_ids='[1]',last_modified=strftime('%s','now') WHERE id='new'").unwrap();
    let (_, rows, _) = read("a");
    assert_eq!((rows.len(), &rows[0]["note_ids"], &rows[1]["id"]), (2, &json!("[1]"), &json!("g")));
}
