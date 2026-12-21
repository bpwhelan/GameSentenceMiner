//! Background search-reading indexer (`game_lines.line_reading`).
//!
//! Live captured lines go through a high-priority lane so newly arrived lines
//! become searchable by romaji/hiragana within milliseconds. Historical lines
//! backfill newest-first in bounded batches without stalling capture or UI.
use gsm_history::{
    reading_index::{ComputedReading, PendingReading},
    History,
};
use gsm_settings::gsm_config::{active_profile, dictionary_edition};
use gsm_sudachi::{
    mining::{contains_kanji, non_kanji_reading, MiningDictionary},
    LanguageService,
};
use std::{
    path::PathBuf,
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, SystemTime},
};
use tauri::{AppHandle, Manager};
use tokio::sync::{mpsc, oneshot, Notify};

const LIVE_BATCH: usize = 64;
const BACKFILL_BATCH: usize = 256;

enum Job {
    Lines(Vec<String>),
    Flush(oneshot::Sender<()>),
}

#[derive(Clone)]
pub struct ReadingIndex {
    path: PathBuf,
    language: Arc<LanguageService>,
    sender: mpsc::Sender<Job>,
    backfill_notify: Arc<Notify>,
}

type CachedEdition = (PathBuf, u64, SystemTime, String);

fn read_configured_edition(db_path: &std::path::Path) -> String {
    static CACHE: OnceLock<Mutex<Option<CachedEdition>>> = OnceLock::new();
    let config_path = db_path.with_file_name("config.json");
    let meta = std::fs::metadata(&config_path)
        .ok()
        .and_then(|m| Some((m.len(), m.modified().ok()?)));
    let cache = CACHE.get_or_init(|| Mutex::new(None));
    if let Some((len, modified)) = meta {
        if let Ok(guard) = cache.lock() {
            if let Some((cached_path, cached_len, cached_mod, edition)) = guard.as_ref() {
                if cached_path == &config_path && *cached_len == len && *cached_mod == modified {
                    return edition.clone();
                }
            }
        }
    }
    let edition = gsm_settings::read_object(&config_path)
        .ok()
        .map(|doc| dictionary_edition(&doc).to_owned())
        .unwrap_or_else(|| "small".to_owned());
    if let Some((len, modified)) = meta {
        if let Ok(mut guard) = cache.lock() {
            *guard = Some((config_path, len, modified, edition.clone()));
        }
    }
    edition
}

fn should_auto_install_sudachi(db_path: &std::path::Path) -> (bool, String) {
    let config_path = db_path.with_file_name("config.json");
    let Ok(doc) = gsm_settings::read_object(&config_path) else {
        return (true, "small".to_owned());
    };
    let language = active_profile(&doc)
        .and_then(|p| p.get("general"))
        .and_then(|g| g["target_language"].as_str())
        .map(str::trim)
        .unwrap_or("ja");
    let is_ja = language.is_empty() || language.eq_ignore_ascii_case("ja");
    (is_ja, dictionary_edition(&doc).to_owned())
}

async fn compute_batch(
    rows: Vec<PendingReading>,
    dictionary: Option<MiningDictionary>,
) -> Vec<ComputedReading> {
    if rows.is_empty() {
        return Vec::new();
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            if let Some(simple) = non_kanji_reading(&row.text) {
                out.push(ComputedReading {
                    id: row.id,
                    text: row.text,
                    reading: simple,
                });
                continue;
            }
            if let Some(ref dict) = dictionary {
                if let Ok(reading) = dict.hiragana_reading(&row.text) {
                    out.push(ComputedReading {
                        id: row.id,
                        text: row.text,
                        reading,
                    });
                }
            }
        }
        out
    })
    .await
    .unwrap_or_default()
}

impl ReadingIndex {
    pub fn start(path: PathBuf, history: Arc<History>, language: Arc<LanguageService>) -> Self {
        let (sender, mut receiver) = mpsc::channel(2048);
        let backfill_notify = Arc::new(Notify::new());

        // High-priority live capture lane
        {
            let path = path.clone();
            let history = history.clone();
            let language = language.clone();
            tauri::async_runtime::spawn(async move {
                while let Some(job) = receiver.recv().await {
                    match job {
                        Job::Lines(mut ids) => {
                            // Drain any queued live IDs up to LIVE_BATCH to coalesce bursts.
                            while ids.len() < LIVE_BATCH {
                                match receiver.try_recv() {
                                    Ok(Job::Lines(more)) => ids.extend(more),
                                    Ok(Job::Flush(done)) => {
                                        process_live_ids(&path, &history, &language, &ids).await;
                                        ids.clear();
                                        let _ = done.send(());
                                        break;
                                    }
                                    Err(_) => break,
                                }
                            }
                            if !ids.is_empty() {
                                for chunk in ids.chunks(LIVE_BATCH) {
                                    process_live_ids(&path, &history, &language, chunk).await;
                                }
                            }
                        }
                        Job::Flush(done) => {
                            let _ = done.send(());
                        }
                    }
                }
            });
        }

        // Background newest-first historical backfill loop
        {
            let path = path.clone();
            let history = history.clone();
            let language = language.clone();
            let notify = backfill_notify.clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    notify.notified().await;
                    run_backfill_pass(&path, &history, &language).await;
                }
            });
        }

        Self {
            path,
            language,
            sender,
            backfill_notify,
        }
    }

    pub fn enqueue(&self, ids: Vec<String>) {
        if ids.is_empty() {
            return;
        }
        if self.sender.try_send(Job::Lines(ids)).is_err() {
            // Queue full; the background backfill lane will pick up any missed NULL readings.
            self.schedule_backfill();
        }
    }

    pub fn schedule_backfill(&self) {
        self.backfill_notify.notify_one();
    }

    /// Briefly wait for recently captured live lines to finish reading computation
    /// before executing a textfeed search.
    pub async fn flush_recent(&self, timeout: Duration) {
        let (tx, rx) = oneshot::channel();
        if self.sender.try_send(Job::Flush(tx)).is_ok() {
            let _ = tokio::time::timeout(timeout, rx).await;
        }
    }

    /// Blocking-friendly wrapper for synchronous HTTP endpoints on the gateway.
    pub fn flush_recent_blocking(&self, timeout: Duration) {
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let index = self.clone();
            let (tx, rx) = std::sync::mpsc::sync_channel(1);
            handle.spawn(async move {
                index.flush_recent(timeout).await;
                let _ = tx.send(());
            });
            let _ = rx.recv_timeout(timeout + Duration::from_millis(20));
        }
    }

    /// Spawn default Sudachi installation (skipped in offline smoke tests) and
    /// kick off background reading backfill once ready.
    pub fn spawn_ensure_sudachi_and_backfill(app: AppHandle) {
        let index = app.state::<ReadingIndex>().inner().clone();
        tauri::async_runtime::spawn(async move {
            let smoke = std::env::var_os("GSM_SMOKE_TEST").is_some();
            if !smoke {
                let path = index.path.clone();
                let (want_ja, edition) = tauri::async_runtime::spawn_blocking(move || {
                    should_auto_install_sudachi(&path)
                })
                .await
                .unwrap_or((true, "small".to_owned()));
                if want_ja {
                    if let Err(error) = index.language.ensure_installed(&edition).await {
                        crate::desktop_log::warn(
                            &app,
                            "sudachi",
                            format!(
                                "Default Sudachi dictionary setup skipped or deferred: {error}"
                            ),
                        );
                    }
                }
            }
            index.schedule_backfill();
        });
    }
}

async fn process_live_ids(
    path: &PathBuf,
    history: &Arc<History>,
    language: &Arc<LanguageService>,
    ids: &[String],
) {
    if ids.is_empty() || !path.exists() {
        return;
    }
    let path_read = path.clone();
    let history_read = history.clone();
    let ids_owned = ids.to_vec();
    let rows = match tauri::async_runtime::spawn_blocking(move || {
        history_read.pending_readings_by_ids(&path_read, &ids_owned)
    })
    .await
    {
        Ok(Ok(rows)) if !rows.is_empty() => rows,
        _ => return,
    };

    let needs_sudachi = rows.iter().any(|r| contains_kanji(&r.text));
    let dictionary = if needs_sudachi {
        let path_cfg = path.clone();
        let edition = tauri::async_runtime::spawn_blocking(move || read_configured_edition(&path_cfg))
            .await
            .unwrap_or_else(|_| "small".to_owned());
        language
            .installed_mining_dictionary(&edition)
            .await
            .ok()
            .flatten()
    } else {
        None
    };

    let computed = compute_batch(rows, dictionary).await;
    if computed.is_empty() {
        return;
    }
    let path_write = path.clone();
    let history_write = history.clone();
    let _ = tauri::async_runtime::spawn_blocking(move || {
        history_write.store_readings(&path_write, &computed)
    })
    .await;
}

async fn run_backfill_pass(
    path: &PathBuf,
    history: &Arc<History>,
    language: &Arc<LanguageService>,
) {
    if !path.exists() {
        return;
    }
    let path_cfg = path.clone();
    let edition = tauri::async_runtime::spawn_blocking(move || read_configured_edition(&path_cfg))
        .await
        .unwrap_or_else(|_| "small".to_owned());
    let mut cached_dict: Option<Option<MiningDictionary>> = None;
    let mut before_rowid: Option<i64> = None;

    loop {
        let path_read = path.clone();
        let history_read = history.clone();
        let rows = match tauri::async_runtime::spawn_blocking(move || {
            history_read.next_reading_page(&path_read, before_rowid, BACKFILL_BATCH)
        })
        .await
        {
            Ok(Ok(rows)) if !rows.is_empty() => rows,
            _ => break,
        };

        let next_before = rows.last().map(|r| r.rowid);
        let needs_sudachi = rows.iter().any(|r| contains_kanji(&r.text));
        let dictionary = if needs_sudachi {
            if cached_dict.is_none() {
                cached_dict = Some(
                    language
                        .installed_mining_dictionary(&edition)
                        .await
                        .ok()
                        .flatten(),
                );
            }
            cached_dict.as_ref().and_then(Clone::clone)
        } else {
            None
        };

        let computed = compute_batch(rows, dictionary).await;
        if !computed.is_empty() {
            let path_write = path.clone();
            let history_write = history.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || {
                history_write.store_readings(&path_write, &computed)
            })
            .await;
        }

        if next_before == before_rowid {
            break;
        }
        before_rowid = next_before;
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn live_lane_and_backfill_index_non_kanji_without_sudachi_and_leave_kanji_pending() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("gsm.db");
        let conn = gsm_db::open_profile(&path, "ja").unwrap();
        conn.execute_batch(
            "INSERT INTO game_lines (id, game_name, line_text, timestamp) VALUES
             ('kana', 'Game', 'ゲーム する', 100.0),
             ('plain', 'Game', 'てきとう', 200.0),
             ('kanji', 'Game', '適当に選ぶ', 300.0);",
        )
        .unwrap();
        drop(conn);

        let history = Arc::new(History::default());
        let language = Arc::new(LanguageService::new(
            dir.path().to_path_buf(),
            dir.path().join("user"),
        ));
        let index = ReadingIndex::start(path.clone(), history, language);
        index.enqueue(vec!["kana".into(), "plain".into(), "kanji".into()]);
        index.flush_recent(Duration::from_secs(2)).await;

        let conn = rusqlite::Connection::open(&path).unwrap();
        let kana: Option<String> = conn
            .query_row("SELECT line_reading FROM game_lines WHERE id='kana'", [], |r| r.get(0))
            .unwrap();
        let plain: Option<String> = conn
            .query_row("SELECT line_reading FROM game_lines WHERE id='plain'", [], |r| r.get(0))
            .unwrap();
        let kanji: Option<String> = conn
            .query_row("SELECT line_reading FROM game_lines WHERE id='kanji'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(kana.as_deref(), Some("げーむする"));
        assert_eq!(plain.as_deref(), Some(""));
        assert_eq!(kanji, None);
    }

    #[tokio::test]
    #[ignore = "requires GSM_TEST_SUDACHI_DICTIONARY pointing to an installed system dictionary"]
    async fn real_sudachi_reading_index_enables_romaji_and_hiragana_kanji_search() {
        let source_dic = PathBuf::from(std::env::var("GSM_TEST_SUDACHI_DICTIONARY").unwrap());
        let dir = tempfile::tempdir().unwrap();
        let dic_dir = dir.path().join("sudachi").join("v20260116-small");
        std::fs::create_dir_all(&dic_dir).unwrap();
        std::fs::copy(&source_dic, dic_dir.join("system_small.dic")).unwrap();

        let db_path = dir.path().join("gsm.db");
        let conn = gsm_db::open_profile(&db_path, "ja").unwrap();
        conn.execute_batch(
            "INSERT INTO game_lines (id, game_name, line_text, timestamp) VALUES
             ('l1', 'GameA', 'それは適当に選んだ', 100.0),
             ('l2', 'GameA', '全然関係ない文', 200.0);",
        )
        .unwrap();
        drop(conn);

        let history = Arc::new(History::default());
        let language = Arc::new(LanguageService::new(
            dir.path().to_path_buf(),
            dir.path().join("user"),
        ));
        let index = ReadingIndex::start(db_path.clone(), history.clone(), language);
        index.enqueue(vec!["l1".into(), "l2".into()]);
        index.flush_recent(Duration::from_secs(5)).await;

        let res = history
            .run(
                &db_path,
                gsm_history::Request::ReaderHistory(gsm_history::reader_history::ReaderHistoryQuery {
                    scene: "GameA".into(),
                    limit: 40,
                    before_timestamp: None,
                    before_rowid: None,
                    query: Some("tekitou".into()),
                    all_matches: true,
                }),
            )
            .unwrap();
        let lines = res["lines"].as_array().unwrap();
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0]["id"], "l1");
        assert_eq!(lines[0]["text"], "それは適当に選んだ");
        assert_eq!(lines[0]["reading"], "それはてきとうにえらんだ");
    }
}
