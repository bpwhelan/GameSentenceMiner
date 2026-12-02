use gsm_history::{mobile::Upload, History};
use serde_json::{json, Value};
use uuid::Uuid;

#[test]
fn offline_retries_rollbacks_and_session_boundaries() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("gsm.db");
    let db = gsm_db::open_profile(&path, "ja").unwrap();
    let h = History::default();
    let listing = h.mobile_games(&path).unwrap();
    let library = listing["library"].as_str().unwrap();
    let game = h
        .mobile_create_game(&path, library, "Offline pilot")
        .unwrap();
    let session = Uuid::new_v4().to_string();
    let event = |offset, seq, session: &str| {
        json!({"id":Uuid::new_v4().to_string(), "session":session, "seq":seq,
        "at":1_700_000_000_000i64 + offset, "text":"今朝は晴れた"})
    };
    let first = event(0i64, 0, &session);
    let second = event(5000, 1, &session);
    let new_session = event(9000, 0, &Uuid::new_v4().to_string());
    let batch = |library: &str, rows: Value| -> Upload {
        serde_json::from_value(json!({"library":library,"gameId":game["id"],"events":rows}))
            .unwrap()
    };
    let send = |upload| h.mobile_upload(&path, "phone", &upload, &json!({}));
    let rows = json!([first, second, new_session]);
    assert!(send(batch("other-library", rows.clone())).is_err());
    let mut invalid = new_session.clone();
    invalid["text"] = json!("");
    assert!(send(batch(library, json!([first, invalid]))).is_err());
    let reply = send(batch(library, rows.clone())).unwrap();
    assert_eq!(reply["inserted"].as_array().unwrap().len(), 3);
    assert_eq!(
        reply["ack"],
        json!([first["id"], second["id"], new_session["id"]])
    );
    assert_eq!(db.query_row("SELECT CAST(total_lines AS INTEGER),CAST(total_characters AS INTEGER),CAST(total_reading_time_seconds AS REAL) FROM game_daily_rollup WHERE game_id=?1", [game["id"].as_str().unwrap()],
        |r| Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,r.get::<_,f64>(2)?))).unwrap(),(3,18,5.));
    db.execute(
        "DELETE FROM game_lines WHERE id=?",
        [reply["inserted"][0].as_str().unwrap()],
    )
    .unwrap();
    assert_eq!(send(batch(library, rows)).unwrap()["inserted"], json!([]));
    assert_eq!(
        db.query_row("SELECT count(*) FROM game_lines", [], |r| r
            .get::<_, usize>(0))
            .unwrap(),
        2
    );
}
