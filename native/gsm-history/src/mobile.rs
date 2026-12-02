//! Uploads are insert-only. Receipts outlive line edits, archive moves and deletion.
use crate::{capture, rollup, History, ReportCleaner, Result};
use chrono::{DateTime, Local};
use rusqlite::{params, Connection, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::BTreeSet, path::Path};
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Upload {
    pub library: String,
    pub game_id: String,
    pub events: Vec<Event>,
}

#[derive(Deserialize)]
pub struct Event {
    id: String,
    session: String,
    seq: u64,
    at: i64,
    text: String,
}

fn library(conn: &Connection) -> Result<String> {
    conn.execute_batch("CREATE TABLE IF NOT EXISTS mobile_library(id INTEGER PRIMARY KEY, identity TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS mobile_receipts(device TEXT NOT NULL, event TEXT NOT NULL, session TEXT NOT NULL,
        timestamp REAL NOT NULL, PRIMARY KEY(device,event));
        CREATE INDEX IF NOT EXISTS mobile_receipt_time ON mobile_receipts(timestamp);")?;
    conn.execute(
        "INSERT OR IGNORE INTO mobile_library VALUES(1,?1)",
        [Uuid::new_v4().to_string()],
    )?;
    Ok(
        conn.query_row("SELECT identity FROM mobile_library WHERE id=1", [], |r| {
            r.get(0)
        })?,
    )
}

impl Event {
    fn captured_at(&self) -> Result<DateTime<chrono::Utc>> {
        if self.at <= 0
            || self.at > chrono::Utc::now().timestamp_millis() + 86_400_000
            || Uuid::parse_str(&self.id).is_err()
            || Uuid::parse_str(&self.session).is_err()
            || self.seq > i64::MAX as u64
            || self.text.trim().is_empty()
            || self.text.len() > 32_768
        {
            return Err("Invalid dialogue event".into());
        }
        DateTime::from_timestamp_millis(self.at).ok_or_else(|| "Invalid capture time".into())
    }
}

impl History {
    pub fn mobile_games(&self, path: &Path) -> Result<Value> {
        // The overlay persists its effective settings at the top level, including profile switches.
        let read_settings = |file: &Path| -> Value {
            std::fs::read(file).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or(Value::Null)
        };
        let config = read_settings(&path.with_file_name("config.json"));
        let overlay = read_settings(&path.with_file_name("Overlay").join("settings.json"));
        let settings = &config["stats"];
        let widget = json!({
            "scope": if overlay["liveStatsScope"] == "today" { "today" } else { "session" },
            "session_gap_seconds":settings["session_gap_seconds"].as_f64().unwrap_or(1800.),
            "day_rollover_hour":settings["day_rollover_hour"].as_i64().unwrap_or(4),
            "extra_punctuation_regex":settings["extra_punctuation_regex"].as_str().unwrap_or(""),
            "regex_out_repetitions":settings["regex_out_repetitions"] == true,
        });
        self.with_writer(path, |conn| {
            let tx = conn.transaction()?;
            let identity = library(&tx)?;
            let games = {
                let mut stmt = tx.prepare(
                    "SELECT id,coalesce(nullif(title_original,''),obs_scene_name,id)
                    FROM games ORDER BY 2 COLLATE NOCASE",
                )?;
                let rows = stmt.query_map([], |row| {
                    Ok(json!({"id":row.get::<_,String>(0)?, "title":row.get::<_,String>(1)?}))
                })?;
                rows.collect::<rusqlite::Result<Vec<_>>>()?
            };
            tx.commit()?;
            Ok(json!({"library":identity,"games":games,"liveStats":widget}))
        })
    }

    pub fn mobile_create_game(&self, path: &Path, identity: &str, title: &str) -> Result<Value> {
        self.with_writer(path, |conn| {
            let tx = conn.transaction()?;
            if library(&tx)? != identity || title.trim().is_empty() || title.len() > 320 {
                return Err("Invalid library or title".into());
            }
            let id = capture::game_id(&tx, title.trim())?;
            tx.commit()?;
            Ok(json!({"id":id,"library":identity}))
        })
    }

    pub fn mobile_upload(
        &self,
        path: &Path,
        device: &str,
        data: &Upload,
        config: &Value,
    ) -> Result<Value> {
        self.with_writer(path, |conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if data.library != library(&tx)? {
                return Err("Select the destination GSM library again".into());
            }
            if !(1..=64).contains(&data.events.len()) {
                return Err("Invalid dialogue batch size".into());
            }
            let scene: String = tx.query_row(
                "SELECT coalesce(nullif(obs_scene_name,''),title_original)
                FROM games WHERE id=?",
                [&data.game_id],
                |row| row.get(0),
            )?;
            let mut dates = BTreeSet::new();
            let mut inserted = Vec::new();
            let mut ack = Vec::with_capacity(data.events.len());
            let now = chrono::Utc::now().timestamp_millis() as f64 / 1000.;
            for event in &data.events {
                let at = event.captured_at()?;
                ack.push(&event.id);
                let received = tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM mobile_receipts WHERE device=? AND event=?)",
                    params![device, event.id],
                    |row| row.get::<_, bool>(0),
                )?;
                if received {
                    continue;
                }

                // Archives keep the timeline after removing the original dialogue. Reserve a distinct
                // instant for simultaneous events so archived samples keep their session boundary.
                let mut seconds = event.at as f64 / 1000.;
                while tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM mobile_receipts WHERE timestamp=?1)
                    OR EXISTS(SELECT 1 FROM game_lines WHERE timestamp=?1)",
                    [seconds],
                    |r| r.get::<_, bool>(0),
                )? {
                    seconds = seconds.next_up();
                }
                tx.execute(
                    "INSERT INTO mobile_receipts(device,event,session,timestamp) VALUES(?,?,?,?)",
                    params![device, event.id, event.session, seconds],
                )?;
                let id = Uuid::new_v4().to_string();
                tx.execute(
                    capture::IMPORT_LINE,
                    params![id, scene, event.text, seconds, data.game_id, "ja", now],
                )?;
                inserted.push(id);
                dates.insert(at.with_timezone(&Local).date_naive());
            }
            let stats = &config["stats"];
            let cleaner = ReportCleaner::from_saved(
                stats["extra_punctuation_regex"].as_str().unwrap_or(""),
                stats["regex_out_repetitions"] == true,
            );
            let gap = stats["session_gap_seconds"].as_f64().unwrap_or(1800.);
            rollup::replace_dates(
                &tx,
                dates,
                &cleaner,
                gap,
                config["experimental"]["enable_tokenization"] == true,
            )?;
            tx.commit()?;
            Ok(json!({"ack":ack,"inserted":inserted,"library":data.library}))
        })
    }
}
