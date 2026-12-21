use crate::{anki_games, open, Request, Result};
use rusqlite::Connection;
use serde_json::Value;
use std::{
    mem::discriminant,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

#[derive(PartialEq)]
pub(super) enum Key {
    Library(&'static str, bool),
    Earliest(String),
    Kanji(String, String, Option<i64>, Option<i64>),
    Games(anki_games::Report),
    Retention(anki_games::Report),
}

impl Key {
    fn is_library(&self) -> bool {
        matches!(self, Self::Library(..))
    }

    pub(super) fn from_request(request: &Request) -> Option<Self> {
        match request {
            Request::AnkiEarliestNote { parent_tag } => Some(Self::Earliest(parent_tag.clone())),
            Request::AnkiNoteKanji {
                parent_tag,
                word_field,
                start,
                end,
            } => Some(Self::Kanji(
                parent_tag.clone(),
                word_field.clone(),
                *start,
                *end,
            )),
            Request::AnkiGameStats(report) => Some(Self::Games(report.clone())),
            Request::AnkiContentRetention(report) => Some(Self::Retention(report.clone())),
            _ => None,
        }
    }
}

#[derive(PartialEq, Eq)]
enum AnkiStamp {
    DataVersion(i64),
    Tables {
        notes: i64,
        notes_max_rowid: i64,
        notes_max_synced: String,
        cards: i64,
        cards_max_rowid: i64,
        reviews: i64,
        reviews_max_rowid: i64,
    },
}

fn read_anki_stamp(conn: &Connection, data_version: i64) -> Result<AnkiStamp> {
    let has_tables = crate::stats::table_exists(conn, "anki_notes")?
        && crate::stats::table_exists(conn, "anki_cards")?
        && crate::stats::table_exists(conn, "anki_reviews")?;
    if !has_tables {
        return Ok(AnkiStamp::DataVersion(data_version));
    }
    let has_synced_at: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('anki_notes') WHERE name = 'synced_at')",
        [],
        |r| r.get(0),
    )?;
    if !has_synced_at {
        return Ok(AnkiStamp::DataVersion(data_version));
    }
    let stamp = conn.query_row(
        "SELECT
            (SELECT count(*) FROM anki_notes),
            (SELECT coalesce(max(rowid), 0) FROM anki_notes),
            (SELECT coalesce(CAST(max(synced_at) AS TEXT), '') FROM anki_notes),
            (SELECT count(*) FROM anki_cards),
            (SELECT coalesce(max(rowid), 0) FROM anki_cards),
            (SELECT count(*) FROM anki_reviews),
            (SELECT coalesce(max(rowid), 0) FROM anki_reviews)",
        [],
        |r| {
            Ok(AnkiStamp::Tables {
                notes: r.get(0)?,
                notes_max_rowid: r.get(1)?,
                notes_max_synced: r.get(2)?,
                cards: r.get(3)?,
                cards_max_rowid: r.get(4)?,
                reviews: r.get(5)?,
                reviews_max_rowid: r.get(6)?,
            })
        },
    )?;
    Ok(stamp)
}

// SQLite's data_version is comparable only on the same connection. This
// read-only observer never holds a transaction between requests. Cold queries
// run on independent readers so simultaneous dashboard sections can overlap.
// Library reports invalidate on every DB write (`data_version`), whereas Anki
// reports check a lightweight stamp over `anki_*` tables only when
// `data_version` advances so live dialogue capture never wipes the Anki cache.
struct Observer {
    path: PathBuf,
    connection: Connection,
    data_version: Option<i64>,
    library_snapshot: Arc<()>,
    library_results: Vec<(Key, Value)>,
    anki_checked_version: Option<i64>,
    anki_stamp: Option<AnkiStamp>,
    anki_snapshot: Arc<()>,
    anki_results: Vec<(Key, Value)>,
}

#[derive(Default)]
pub(super) struct Cache(Mutex<Option<Observer>>);

impl Cache {
    pub(super) fn close(&self) -> Result<()> {
        self.0
            .lock()
            .map_err(|_| "Report cache unavailable")?
            .take();
        Ok(())
    }

    pub(super) fn read(
        &self,
        path: &Path,
        key: Key,
        query: impl FnOnce() -> Result<Value>,
    ) -> Result<Value> {
        let is_library = key.is_library();
        let snapshot = {
            let mut state = self.0.lock().map_err(|_| "Report cache unavailable")?;
            if state.as_ref().is_none_or(|o| o.path != path) {
                *state = Some(Observer {
                    path: path.to_owned(),
                    connection: open(path, false)?,
                    data_version: None,
                    library_snapshot: Arc::new(()),
                    library_results: Vec::new(),
                    anki_checked_version: None,
                    anki_stamp: None,
                    anki_snapshot: Arc::new(()),
                    anki_results: Vec::new(),
                });
            }
            let observer = state.as_mut().ok_or("Missing report observer")?;
            let version: i64 =
                observer
                    .connection
                    .pragma_query_value(None, "data_version", |r| r.get(0))?;
            if observer.data_version != Some(version) {
                observer.data_version = Some(version);
                observer.library_results.clear();
                observer.library_snapshot = Arc::new(());
            }
            if is_library {
                if let Some((_, value)) = observer
                    .library_results
                    .iter()
                    .find(|(stored, _)| stored == &key)
                {
                    return Ok(value.clone());
                }
                Arc::clone(&observer.library_snapshot)
            } else {
                if observer.anki_checked_version != Some(version) {
                    let next_stamp = read_anki_stamp(&observer.connection, version)?;
                    observer.anki_checked_version = Some(version);
                    if observer.anki_stamp.as_ref() != Some(&next_stamp) {
                        observer.anki_stamp = Some(next_stamp);
                        observer.anki_results.clear();
                        observer.anki_snapshot = Arc::new(());
                    }
                }
                if let Some((_, value)) = observer
                    .anki_results
                    .iter()
                    .find(|(stored, _)| stored == &key)
                {
                    return Ok(value.clone());
                }
                Arc::clone(&observer.anki_snapshot)
            }
        };
        let value = query()?;
        if !value.is_null() {
            let mut state = self.0.lock().map_err(|_| "Report cache unavailable")?;
            if let Some(observer) = state.as_mut() {
                let (current_snapshot, results) = if is_library {
                    (&observer.library_snapshot, &mut observer.library_results)
                } else {
                    (&observer.anki_snapshot, &mut observer.anki_results)
                };
                if Arc::ptr_eq(current_snapshot, &snapshot) {
                    // Keep only the latest filter selection for each of the reports.
                    results.retain(|(old, _)| discriminant(old) != discriminant(&key));
                    results.push((key, value.clone()));
                }
            }
        }
        Ok(value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::Barrier;

    #[test]
    fn old_snapshot_finishing_late_cannot_replace_a_newer_report() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("gsm.db");
        let db = Connection::open(&path).unwrap();
        db.execute_batch("CREATE TABLE updates(id INTEGER)")
            .unwrap();
        let cache = Cache::default();
        let barrier = Barrier::new(2);
        let key = || Key::Earliest("Game".into());
        std::thread::scope(|s| {
            let old = s.spawn(|| {
                cache
                    .read(&path, key(), || {
                        barrier.wait();
                        barrier.wait();
                        Ok(json!(1))
                    })
                    .unwrap()
            });
            barrier.wait();
            db.execute("INSERT INTO updates VALUES(2)", []).unwrap();
            assert_eq!(cache.read(&path, key(), || Ok(json!(2))).unwrap(), 2);
            barrier.wait();
            assert_eq!(old.join().unwrap(), 1);
        });
        assert_eq!(
            cache
                .read(&path, key(), || panic!("expected newer cached value"))
                .unwrap(),
            2
        );
    }

    #[test]
    fn gameplay_writes_keep_anki_reports_cached_while_invalidating_library() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("gsm.db");
        let db = Connection::open(&path).unwrap();
        db.execute_batch(
            "CREATE TABLE game_lines(id TEXT PRIMARY KEY, line_text TEXT);
             CREATE TABLE anki_notes(note_id TEXT PRIMARY KEY, synced_at TEXT);
             CREATE TABLE anki_cards(card_id TEXT PRIMARY KEY, note_id TEXT);
             CREATE TABLE anki_reviews(review_id TEXT PRIMARY KEY, card_id TEXT);
             INSERT INTO anki_notes VALUES('1', '100.0');",
        )
        .unwrap();
        let cache = Cache::default();
        let anki_key = || Key::Earliest("Game".into());
        let lib_key = || Key::Library("list", false);

        assert_eq!(cache.read(&path, anki_key(), || Ok(json!(10))).unwrap(), 10);
        assert_eq!(cache.read(&path, lib_key(), || Ok(json!(20))).unwrap(), 20);

        // Live dialogue capture bumps PRAGMA data_version without touching Anki tables.
        db.execute("INSERT INTO game_lines VALUES('l1', 'hello')", [])
            .unwrap();
        assert_eq!(
            cache
                .read(&path, anki_key(), || panic!("Anki cache should survive gameplay writes"))
                .unwrap(),
            10
        );
        assert_eq!(cache.read(&path, lib_key(), || Ok(json!(21))).unwrap(), 21);

        // Anki sync updates anki_notes and invalidates the Anki cache.
        db.execute("UPDATE anki_notes SET synced_at = '200.0' WHERE note_id = '1'", [])
            .unwrap();
        assert_eq!(cache.read(&path, anki_key(), || Ok(json!(11))).unwrap(), 11);
    }
}
