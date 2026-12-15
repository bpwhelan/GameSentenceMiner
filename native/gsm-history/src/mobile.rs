//! Uploads are insert-only. Receipts outlive line edits, archive moves and deletion.
use crate::{capture, rollup, History, ReportCleaner, Result};
use chrono::{DateTime, Local};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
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

pub struct MobileMineAck<'a> {
    pub identity: &'a str,
    pub device: &'a str,
    pub event: &'a str,
    pub mine: &'a str,
    pub note: i64,
    pub screenshot: Option<String>,
    pub audio: Option<String>,
    pub translation: Option<String>,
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
        CREATE TABLE IF NOT EXISTS mobile_mines(device TEXT NOT NULL, mine TEXT NOT NULL, note INTEGER NOT NULL,
        PRIMARY KEY(device,mine));
        CREATE TABLE IF NOT EXISTS mobile_drafts(device TEXT NOT NULL, mine TEXT NOT NULL,
        collection TEXT NOT NULL, options TEXT NOT NULL, note INTEGER, PRIMARY KEY(device,mine));
        CREATE INDEX IF NOT EXISTS mobile_receipt_context ON mobile_receipts(device,session,timestamp);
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

    pub fn mobile_mine_source(&self, path: &Path, identity: &str, device: &str, mine: &str, event: &str,
        game: &str) -> Result<(Option<i64>, String, String)> {
        self.with_writer(path, |conn| {
            if library(conn)? != identity { return Err("Wrong desktop library".into()); }
            let note = conn.query_row("SELECT note FROM mobile_mines WHERE device=? AND mine=?",
                params![device,mine], |r| r.get(0)).optional()?;
            if note.is_some() { return Ok((note, String::new(), String::new())); }
            let (sentence, scene) = conn.query_row("SELECT g.line_text,g.game_name FROM mobile_receipts r
                JOIN game_lines g ON g.timestamp=r.timestamp WHERE r.device=? AND r.event=? AND g.game_id=?",
                params![device,event,game], |r| Ok((r.get(0)?,r.get(1)?))).optional()?
                .ok_or("Could not find this phone's original sentence in the mapped game")?;
            Ok((None, sentence, scene))
        })
    }

    /// Chronological context around the selected phone event, scoped to its original game and session.
    pub fn mobile_mine_context(&self, path: &Path, device: &str, event: &str, game: &str, radius: i32) -> Result<Vec<Value>> {
        self.with_reader(path, |conn| {
            let mut statement = conn.prepare("WITH target AS (
                SELECT session,timestamp FROM mobile_receipts WHERE device=?1 AND event=?2
            ), earlier AS (
                SELECT g.id,g.line_text,g.timestamp,r.event,r.session,g.game_name FROM target t JOIN mobile_receipts r
                ON r.device=?1 AND r.session=t.session AND r.timestamp<t.timestamp
                JOIN game_lines g ON g.timestamp=r.timestamp AND g.game_id=?3
                ORDER BY r.timestamp DESC LIMIT ?4
            ), later AS (
                SELECT g.id,g.line_text,g.timestamp,r.event,r.session,g.game_name FROM target t JOIN mobile_receipts r
                ON r.device=?1 AND r.session=t.session AND r.timestamp>=t.timestamp
                JOIN game_lines g ON g.timestamp=r.timestamp AND g.game_id=?3
                ORDER BY r.timestamp LIMIT ?5
            ) SELECT * FROM earlier UNION ALL SELECT * FROM later ORDER BY timestamp")?;
            let before = i64::from(radius.max(-1));
            let after = if before == -1 { -1 } else { before + 1 };
            let rows = statement.query_map(params![device,event,game,before,after], |r| {
                Ok(json!({"id":r.get::<_,String>(0)?, "text":r.get::<_,String>(1)?,
                    "time_epoch":r.get::<_,f64>(2)?, "event":r.get::<_,String>(3)?,
                    "session_id":r.get::<_,String>(4)?, "scene":r.get::<_,String>(5)?, "source":"mobile"}))
            })?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        })
    }

    /// Bind retries to the original note and destination, including after grouping or deletion.
    pub fn mobile_draft(&self, path: &Path, device: &str, mine: &str) -> Result<Option<(String, Value, Option<u64>)>> {
        self.with_reader(path, |conn| {
            let row = conn.query_row("SELECT collection,options,note FROM mobile_drafts WHERE device=? AND mine=?",
                params![device,mine], |r| Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,Option<u64>>(2)?))).optional()?;
            row.map(|(collection,options,note)| Ok((collection,serde_json::from_str(&options)?,note))).transpose()
        })
    }

    pub fn begin_mobile_draft(&self, path: &Path, device: &str, mine: &str, collection: &str, options: &Value) -> Result<()> {
        self.with_writer(path, |conn| {
            conn.execute("INSERT INTO mobile_drafts(device,mine,collection,options) VALUES(?,?,?,?)",
                params![device,mine,collection,serde_json::to_string(options)?])?;
            Ok(())
        })
    }

    pub fn record_mobile_draft(&self, path: &Path, device: &str, mine: &str, note: u64) -> Result<()> {
        self.with_writer(path, |conn| {
            conn.execute("UPDATE mobile_drafts SET note=? WHERE device=? AND mine=?",params![note,device,mine])?;
            Ok(())
        })
    }

    pub fn finish_mobile_draft(&self, path: &Path, device: &str, mine: &str, note: u64) -> Result<()> {
        self.with_writer(path, |conn| {
            let tx = conn.transaction()?;
            tx.execute("INSERT OR IGNORE INTO mobile_mines(device,mine,note) VALUES(?,?,?)",params![device,mine,note])?;
            tx.execute("DELETE FROM mobile_drafts WHERE device=? AND mine=?",params![device,mine])?;
            tx.commit()?;
            Ok(())
        })
    }

    pub fn acknowledge_mobile_mine(&self, path: &Path, ack: MobileMineAck<'_>) -> Result<()> {
        self.with_writer(path, |conn| {
            let tx = conn.transaction()?;
            if library(&tx)? != ack.identity { return Err("Desktop library changed".into()); }
            let inserted = tx.execute("INSERT OR IGNORE INTO mobile_mines(device,mine,note) VALUES(?,?,?)", params![ack.device,ack.mine,ack.note])?;
            if inserted != 0 {
                let line = tx.query_row("SELECT g.id FROM mobile_receipts r JOIN game_lines g ON g.timestamp=r.timestamp
                    WHERE r.device=? AND r.event=?", params![ack.device,ack.event], |r| r.get::<_,String>(0)).optional()?;
                if let Some(line_id) = line {
                    crate::mining::MinedLine { line_id, screenshot_in_anki: ack.screenshot, audio_in_anki: ack.audio,
                        screenshot_path: None, audio_path: None, replay_path: None, translation: ack.translation,
                        note_id: Some(crate::mining::NoteId::Integer(ack.note)) }.update(&tx)?;
                }
            }
            tx.commit()?;
            Ok(())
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
