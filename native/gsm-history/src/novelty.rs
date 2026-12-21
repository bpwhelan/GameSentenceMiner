use crate::{
    stats::local_date,
    tokenization::{has_archives, table_exists},
    Result,
};
use chrono::{Local, NaiveDate, NaiveTime, TimeZone};
use rusqlite::{params, types::ValueRef, Connection};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;

#[derive(Deserialize)]
#[serde(untagged)]
enum ArchiveToken {
    Number(u8),
    Bool(bool),
    Null,
}

impl ArchiveToken {
    fn is_truthy(&self) -> bool {
        match self {
            Self::Number(n) => *n != 0,
            Self::Bool(b) => *b,
            Self::Null => false,
        }
    }
}

#[derive(Deserialize)]
struct ArchivedEvent(
    f64,
    usize,
    serde::de::IgnoredAny,
    serde::de::IgnoredAny,
    Option<usize>,
    ArchiveToken,
    Option<String>,
);

const DEFAULT_GAME_BUCKET_SIZE: i64 = 10_000;
const GAME_BUCKET_SIZE_OPTIONS: &[i64] = &[10_000, 25_000, 50_000, 100_000];

fn table_has_column(conn: &Connection, table: &str, column: &str) -> bool {
    let Ok(mut stmt) = conn.prepare(&format!("PRAGMA table_info({table})")) else {
        return false;
    };
    let Ok(mut rows) = stmt.query([]) else {
        return false;
    };
    while let Ok(Some(row)) = rows.next() {
        if let Ok(name) = row.get::<_, String>(1) {
            if name == column {
                return true;
            }
        }
    }
    false
}

fn words_first_seen_expr(conn: &Connection, qualified: &str) -> Result<String> {
    let has_text: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM words WHERE first_seen >= '')",
        [],
        |r| r.get(0),
    )?;
    Ok(if has_text {
        format!("CAST({qualified} AS REAL)")
    } else {
        qualified.to_owned()
    })
}

fn has_word_novelty_support(conn: &Connection) -> bool {
    table_exists(conn, "words")
        && table_exists(conn, "word_occurrences")
        && table_exists(conn, "game_lines")
        && table_has_column(conn, "words", "first_seen")
        && table_has_column(conn, "words", "first_seen_line_id")
        && table_has_column(conn, "game_lines", "tokenized")
}

fn build_date_labels(start: Option<NaiveDate>, end: Option<NaiveDate>) -> Vec<String> {
    let (Some(mut a), Some(mut b)) = (start, end) else {
        return Vec::new();
    };
    if b < a {
        std::mem::swap(&mut a, &mut b);
    }
    let mut labels = Vec::new();
    let mut cur = a;
    while cur <= b {
        labels.push(cur.format("%Y-%m-%d").to_string());
        let Some(next) = cur.succ_opt() else {
            break;
        };
        cur = next;
    }
    labels
}

fn build_series(labels: &[String], counts: &HashMap<String, i64>) -> (Value, i64) {
    let mut daily_new = Vec::with_capacity(labels.len());
    let mut cumulative = Vec::with_capacity(labels.len());
    let mut running = 0i64;
    for label in labels {
        let c = counts.get(label).copied().unwrap_or(0);
        running += c;
        daily_new.push(c);
        cumulative.push(running);
    }
    (
        json!({
            "labels": labels,
            "dailyNew": daily_new,
            "cumulative": cumulative,
        }),
        running,
    )
}

fn local_day_bounds(start: NaiveDate, end: NaiveDate) -> (f64, f64) {
    let (a, b) = if end < start {
        (end, start)
    } else {
        (start, end)
    };
    let start_naive = a.and_time(NaiveTime::from_hms_opt(0, 0, 0).unwrap());
    let end_naive = b.and_time(NaiveTime::from_hms_micro_opt(23, 59, 59, 999_999).unwrap());
    let s = Local
        .from_local_datetime(&start_naive)
        .earliest()
        .map(|dt| dt.timestamp() as f64)
        .unwrap_or(0.0);
    let e = Local
        .from_local_datetime(&end_naive)
        .latest()
        .map(|dt| dt.timestamp() as f64 + 0.999_999)
        .unwrap_or(f64::MAX);
    (s, e)
}

fn val_str(val: ValueRef<'_>) -> String {
    match val {
        ValueRef::Null => String::new(),
        ValueRef::Text(b) => String::from_utf8_lossy(b).into_owned(),
        ValueRef::Integer(i) => i.to_string(),
        ValueRef::Real(f) => f.to_string(),
        ValueRef::Blob(b) => String::from_utf8_lossy(b).into_owned(),
    }
}

fn val_f64(val: ValueRef<'_>) -> Option<f64> {
    match val {
        ValueRef::Null => None,
        ValueRef::Real(f) => Some(f),
        ValueRef::Integer(i) => Some(i as f64),
        ValueRef::Text(b) => std::str::from_utf8(b).ok()?.parse::<f64>().ok(),
        ValueRef::Blob(_) => None,
    }
}

fn round1(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}

fn round2(value: f64) -> f64 {
    (value * 100.0).round() / 100.0
}

pub(crate) fn tokenization_status_snapshot(conn: &Connection, enabled: bool) -> Result<Value> {
    if !enabled {
        return Ok(json!({ "enabled": false, "percentComplete": 0.0 }));
    }
    if !table_exists(conn, "game_lines") || !table_has_column(conn, "game_lines", "tokenized") {
        return Ok(json!({ "enabled": true, "percentComplete": 0.0 }));
    }
    let (mut total, mut tokenized): (i64, i64) = conn.query_row(
        "SELECT COUNT(*), COALESCE(SUM(CASE WHEN tokenized = 1 THEN 1 ELSE 0 END), 0) FROM game_lines",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    if table_exists(conn, "archived_game_days") {
        let (arch_lines, arch_tok): (i64, i64) = conn.query_row(
            "SELECT COALESCE(SUM(line_count), 0), COALESCE(SUM(tokenized_lines), 0) \
             FROM archived_game_days",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        total += arch_lines;
        tokenized += arch_tok;
    }
    let pct = if total > 0 {
        round2((tokenized as f64 / total as f64) * 100.0)
    } else {
        0.0
    };
    Ok(json!({ "enabled": true, "percentComplete": pct }))
}

fn game_display_titles(conn: &Connection) -> HashMap<String, String> {
    let mut titles = HashMap::new();
    if !table_exists(conn, "games") {
        return titles;
    }
    let Ok(mut stmt) =
        conn.prepare("SELECT id, title_original, title_romaji, title_english FROM games")
    else {
        return titles;
    };
    let Ok(mut rows) = stmt.query([]) else {
        return titles;
    };
    while let Ok(Some(row)) = rows.next() {
        let id = row.get_ref(0).ok().map(val_str).unwrap_or_default();
        if id.is_empty() {
            continue;
        }
        let orig = row.get_ref(1).ok().map(val_str).unwrap_or_default();
        let romaji = row.get_ref(2).ok().map(val_str).unwrap_or_default();
        let eng = row.get_ref(3).ok().map(val_str).unwrap_or_default();
        let title = if !orig.is_empty() {
            orig
        } else if !romaji.is_empty() {
            romaji
        } else {
            eng
        };
        if !title.is_empty() {
            titles.insert(id, title);
        }
    }
    titles
}

#[derive(Debug, Deserialize)]
pub struct GlobalNoveltyQuery {
    pub start_date: Option<NaiveDate>,
    pub end_date: Option<NaiveDate>,
    pub tokenization_enabled: bool,
}

#[derive(Debug, Deserialize)]
pub struct GameNoveltyQuery {
    pub game_id: String,
    pub first_date: Option<NaiveDate>,
    pub last_date: Option<NaiveDate>,
    pub tokenization_enabled: bool,
}

pub(crate) fn build_global_word_novelty(
    conn: &Connection,
    start_date: Option<NaiveDate>,
    end_date: Option<NaiveDate>,
    tokenization_enabled: bool,
) -> Result<Value> {
    let labels = build_date_labels(start_date, end_date);
    let status = tokenization_status_snapshot(conn, tokenization_enabled)?;
    let empty = || {
        let (empty_series, _) = build_series(&labels, &HashMap::new());
        json!({
            "tokenizationStatus": status,
            "vocabularyStats": {
                "uniqueWordsSeen": 0,
                "newWordsFirstSeen": 0,
                "newWordsPer10kChars": 0.0,
            },
            "newWordsSeries": empty_series,
            "newWordsByGame": { "labels": [], "totals": [] },
        })
    };
    if !tokenization_enabled || !has_word_novelty_support(conn) {
        return Ok(empty());
    }
    let (Some(start_d), Some(end_d)) = (start_date, end_date) else {
        return Ok(empty());
    };
    if has_archives(conn) {
        return build_word_novelty_with_archives(conn, status, start_date, end_date, None);
    }

    let (start_ts, end_ts) = local_day_bounds(start_d, end_d);
    let timestamp = crate::game_stats::timestamp_expression(conn)?;
    let first_seen = words_first_seen_expr(conn, "first_seen")?;
    let w_first_seen = words_first_seen_expr(conn, "w.first_seen")?;
    let unique_words_seen = unique_words(conn, start_ts, end_ts.next_up(), None, false)?;
    let tokenized_chars: i64 = conn.query_row(
        &format!(
            "SELECT COALESCE(SUM(LENGTH(COALESCE(line_text, ''))), 0) \
             FROM game_lines \
             WHERE likely(tokenized = 1) AND {timestamp} >= ?1 AND {timestamp} <= ?2"
        ),
        params![start_ts, end_ts],
        |r| r.get(0),
    )?;
    let mut counts: HashMap<String, i64> = HashMap::new();
    {
        let mut stmt = conn.prepare(&format!(
            "SELECT first_seen FROM words \
             WHERE first_seen IS NOT NULL \
               AND {first_seen} >= ?1 AND {first_seen} <= ?2"
        ))?;
        let mut rows = stmt.query(params![start_ts, end_ts])?;
        while let Some(row) = rows.next()? {
            if let Some(ts) = val_f64(row.get_ref(0)?) {
                if let Ok(d) = local_date(ts) {
                    *counts.entry(d.format("%Y-%m-%d").to_string()).or_insert(0) += 1;
                }
            }
        }
    }
    let (series, new_words_first_seen) = build_series(&labels, &counts);
    let per_10k = if tokenized_chars > 0 {
        round1((new_words_first_seen as f64 / tokenized_chars as f64) * 10_000.0)
    } else {
        0.0
    };

    let titles = game_display_titles(conn);
    let mut ranked: Vec<(String, i64)> = Vec::new();
    {
        let mut stmt = conn.prepare(&format!(
            "SELECT gl.game_id, gl.game_name, COUNT(*) AS cnt \
             FROM words w JOIN game_lines gl ON gl.id = w.first_seen_line_id \
             WHERE w.first_seen IS NOT NULL AND likely(gl.tokenized = 1) \
               AND {w_first_seen} >= ?1 AND {w_first_seen} <= ?2 \
             GROUP BY gl.game_id, gl.game_name"
        ))?;
        let mut rows = stmt.query(params![start_ts, end_ts])?;
        while let Some(row) = rows.next()? {
            let cnt: i64 = row.get(2)?;
            if cnt <= 0 {
                continue;
            }
            let gid = val_str(row.get_ref(0)?);
            let gname = val_str(row.get_ref(1)?);
            let title = titles
                .get(&gid)
                .cloned()
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    let trimmed = gname.trim();
                    (!trimmed.is_empty()).then(|| trimmed.to_owned())
                })
                .or_else(|| {
                    let trimmed = gid.trim();
                    (!trimmed.is_empty()).then(|| trimmed.to_owned())
                });
            if let Some(t) = title {
                ranked.push((t, cnt));
            }
        }
    }
    ranked.sort_by(|a, b| {
        b.1.cmp(&a.1)
            .then_with(|| a.0.to_lowercase().cmp(&b.0.to_lowercase()))
            .then_with(|| a.0.cmp(&b.0))
    });
    let game_labels: Vec<String> = ranked.iter().map(|(t, _)| t.clone()).collect();
    let game_totals: Vec<i64> = ranked.iter().map(|(_, c)| *c).collect();

    Ok(json!({
        "tokenizationStatus": status,
        "vocabularyStats": {
            "uniqueWordsSeen": unique_words_seen,
            "newWordsFirstSeen": new_words_first_seen,
            "newWordsPer10kChars": per_10k,
        },
        "newWordsSeries": series,
        "newWordsByGame": {
            "labels": game_labels,
            "totals": game_totals,
        },
    }))
}

pub(crate) fn build_game_word_novelty(
    conn: &Connection,
    game_id: &str,
    first_date: Option<NaiveDate>,
    last_date: Option<NaiveDate>,
    tokenization_enabled: bool,
) -> Result<Value> {
    let labels = build_date_labels(first_date, last_date);
    let status = tokenization_status_snapshot(conn, tokenization_enabled)?;
    let empty = || {
        let (empty_series, _) = build_series(&labels, &HashMap::new());
        json!({
            "tokenizationStatus": status,
            "vocabulary": {
                "uniqueWordsInGame": 0,
                "globallyNewWordsFromGame": 0,
                "noveltyRate": 0.0,
                "newWordsPer10kChars": 0.0,
                "series": empty_series,
                "defaultBucketSize": DEFAULT_GAME_BUCKET_SIZE,
                "bucketSizeOptions": GAME_BUCKET_SIZE_OPTIONS,
                "totalTokenizedChars": 0,
                "newWordCharacterPositions": [],
            },
        })
    };
    if !tokenization_enabled || game_id.is_empty() || !has_word_novelty_support(conn) {
        return Ok(empty());
    }
    if has_archives(conn) {
        return build_word_novelty_with_archives(
            conn,
            status,
            first_date,
            last_date,
            Some(game_id),
        );
    }

    let timestamp = crate::game_stats::timestamp_expression(conn)?;
    let w_first_seen = words_first_seen_expr(conn, "w.first_seen")?;
    let unique_words: i64 = conn.query_row(
        "SELECT COUNT(DISTINCT wo.word_id) \
         FROM word_occurrences wo JOIN game_lines gl ON gl.id = wo.line_id \
         WHERE gl.game_id = ?1 AND likely(gl.tokenized = 1)",
        [game_id],
        |r| r.get(0),
    )?;
    let mut counts: HashMap<String, i64> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT w.first_seen \
             FROM words w JOIN game_lines gl ON gl.id = w.first_seen_line_id \
             WHERE w.first_seen IS NOT NULL AND gl.game_id = ?1",
        )?;
        let mut rows = stmt.query([game_id])?;
        while let Some(row) = rows.next()? {
            if let Some(ts) = val_f64(row.get_ref(0)?) {
                if let Ok(d) = local_date(ts) {
                    *counts.entry(d.format("%Y-%m-%d").to_string()).or_insert(0) += 1;
                }
            }
        }
    }
    let (series, globally_new) = build_series(&labels, &counts);
    let novelty_rate = if unique_words > 0 {
        round1((globally_new as f64 / unique_words as f64) * 100.0)
    } else {
        0.0
    };
    // Compute cumulative character positions for new words in this game.
    let mut cumulative = 0i64;
    let mut line_end_positions: HashMap<String, i64> = HashMap::new();
    {
        let mut stmt = conn.prepare(&format!(
            "SELECT id, LENGTH(COALESCE(line_text, '')) \
             FROM game_lines WHERE game_id = ?1 AND likely(tokenized = 1) \
             ORDER BY {timestamp} ASC, id ASC"
        ))?;
        let mut rows = stmt.query([game_id])?;
        while let Some(row) = rows.next()? {
            let id = val_str(row.get_ref(0)?);
            let chars: i64 = row.get(1)?;
            cumulative += chars;
            line_end_positions.insert(id, cumulative);
        }
    }
    let mut positions: Vec<i64> = Vec::new();
    if !line_end_positions.is_empty() {
        let mut stmt = conn.prepare(&format!(
            "SELECT w.first_seen_line_id \
             FROM words w JOIN game_lines gl ON gl.id = w.first_seen_line_id \
             WHERE w.first_seen_line_id IS NOT NULL AND gl.game_id = ?1 AND likely(gl.tokenized = 1) \
             ORDER BY {w_first_seen} ASC, w.first_seen_line_id ASC"
        ))?;
        let mut rows = stmt.query([game_id])?;
        while let Some(row) = rows.next()? {
            let lid = val_str(row.get_ref(0)?);
            if let Some(&pos) = line_end_positions.get(&lid) {
                positions.push(pos);
            }
        }
    }

    let per_10k = if cumulative > 0 {
        round1(globally_new as f64 / cumulative as f64 * 10_000.0)
    } else {
        0.0
    };

    Ok(json!({
        "tokenizationStatus": status,
        "vocabulary": {
            "uniqueWordsInGame": unique_words,
            "globallyNewWordsFromGame": globally_new,
            "noveltyRate": novelty_rate,
            "newWordsPer10kChars": per_10k,
            "series": series,
            "defaultBucketSize": DEFAULT_GAME_BUCKET_SIZE,
            "bucketSizeOptions": GAME_BUCKET_SIZE_OPTIONS,
            "totalTokenizedChars": cumulative,
            "newWordCharacterPositions": positions,
        },
    }))
}

// For a full-history report, walk the covering word index and stop at the
// first qualifying line for each word. A short range or single game is cheaper
// in the opposite direction, starting with just the selected lines.
fn unique_words(
    conn: &Connection,
    start: f64,
    end: f64,
    game_id: Option<&str>,
    archives: bool,
) -> Result<i64> {
    let timestamp = crate::game_stats::timestamp_expression(conn)?;
    let game_filter = if game_id.is_some() {
        " AND game_id=?3"
    } else {
        ""
    };
    let mut bounds = vec![rusqlite::types::Value::from(start), end.into()];
    if let Some(id) = game_id {
        bounds.push(id.to_owned().into());
    }
    let all_live = game_id.is_none() && conn.query_row(
        &format!("SELECT NOT EXISTS(SELECT 1 FROM game_lines WHERE {timestamp}<?1)
                    AND NOT EXISTS(SELECT 1 FROM game_lines WHERE {timestamp}>=?2)
                    AND EXISTS(SELECT 1 FROM pragma_index_list('word_occurrences') i,
                        pragma_index_info(i.name) c WHERE i.partial=0 AND c.seqno=0 AND c.name='word_id')"),
        params![start, end], |row| row.get::<_, bool>(0),
    )?;
    let live = if all_live {
        format!("SELECT ids.word_id FROM (SELECT DISTINCT word_id FROM word_occurrences) ids
            WHERE EXISTS(SELECT 1 FROM word_occurrences o CROSS JOIN game_lines gl ON gl.id=o.line_id
                WHERE o.word_id=ids.word_id AND gl.tokenized=1 AND {timestamp}>=?1 AND {timestamp}<?2)")
    } else {
        format!(
            "SELECT o.word_id FROM game_lines gl CROSS JOIN word_occurrences o ON o.line_id=gl.id
            WHERE likely(gl.tokenized=1) AND {timestamp}>=?1 AND {timestamp}<?2{game_filter}"
        )
    };
    let archived = if archives {
        format!(
            " UNION ALL SELECT word_id FROM archived_word_stats
                 WHERE first_seen>=?1 AND first_seen<?2{game_filter}"
        )
    } else {
        String::new()
    };
    Ok(conn.query_row(
        &format!("SELECT COUNT(DISTINCT word_id) FROM ({live}{archived})"),
        rusqlite::params_from_iter(bounds),
        |row| row.get(0),
    )?)
}

fn build_word_novelty_with_archives(
    conn: &Connection,
    status: Value,
    start_date: Option<NaiveDate>,
    end_date: Option<NaiveDate>,
    game_id: Option<&str>,
) -> Result<Value> {
    let start_ts = start_date
        .and_then(|d| {
            Local
                .from_local_datetime(&d.and_hms_opt(0, 0, 0)?)
                .earliest()
                .map(|dt| dt.timestamp() as f64)
        })
        .unwrap_or(0.0);
    let end_ts = end_date
        .and_then(|d| d.succ_opt())
        .and_then(|d| {
            Local
                .from_local_datetime(&d.and_hms_opt(0, 0, 0)?)
                .earliest()
                .map(|dt| dt.timestamp() as f64)
        })
        .unwrap_or_else(|| Local::now().timestamp() as f64);

    let timestamp = crate::game_stats::timestamp_expression(conn)?;
    let w_first_seen = words_first_seen_expr(conn, "w.first_seen")?;
    let mut counts = HashMap::new();
    let mut games_counts = HashMap::new();
    let mut archived_origins: HashMap<String, Vec<NaiveDate>> = HashMap::new();
    let mut position_counts: HashMap<String, usize> = HashMap::new();
    let mut add_words = |gid: &str, day: NaiveDate| {
        *counts.entry(day.to_string()).or_insert(0i64) += 1;
        *games_counts.entry(gid.to_owned()).or_insert(0i64) += 1;
    };

    // Resolve live origins by primary key. Only missing origins need to be
    // matched against archive events. Multiple words can debut on one line.
    let mut words = conn.prepare(&format!(
        "SELECT w.first_seen, w.first_seen_line_id, gl.id, gl.game_id FROM words w
         LEFT JOIN game_lines gl ON gl.id=w.first_seen_line_id AND gl.tokenized=1
         WHERE w.first_seen IS NOT NULL AND {w_first_seen}>=?1 AND {w_first_seen}<?2"
    ))?;
    let mut rows = words.query(params![start_ts, end_ts])?;
    while let Some(row) = rows.next()? {
        let Some(day) = val_f64(row.get_ref(0)?).and_then(|ts| local_date(ts).ok()) else {
            continue;
        };
        let line = val_str(row.get_ref(1)?);
        if row.get_ref(2)? == ValueRef::Null {
            archived_origins.entry(line).or_default().push(day);
        } else {
            let gid = val_str(row.get_ref(3)?);
            if game_id.is_none_or(|g| g == gid) {
                add_words(&gid, day);
                if game_id.is_some() {
                    *position_counts.entry(line).or_default() += 1;
                }
            }
        }
    }

    // For global novelty, resolve archived origin line_ids from the compact
    // `archived_word_stats` index so we avoid decompressing every historical
    // `archived_game_days` blob outside [start_ts, end_ts].
    if game_id.is_none()
        && !archived_origins.is_empty()
        && table_exists(conn, "archived_word_stats")
    {
        let line_ids: Vec<&String> = archived_origins.keys().collect();
        if let Ok(ids_json) = serde_json::to_string(&line_ids) {
            if let Ok(mut stmt) = conn.prepare(
                "SELECT DISTINCT first_line_id, game_id FROM archived_word_stats \
                 WHERE first_line_id IN (SELECT value FROM json_each(?1))",
            ) {
                if let Ok(mut resolved) = stmt.query([&ids_json]) {
                    while let Ok(Some(row)) = resolved.next() {
                        let line = val_str(row.get_ref(0).unwrap_or(ValueRef::Null));
                        let gid = val_str(row.get_ref(1).unwrap_or(ValueRef::Null));
                        if !gid.is_empty() {
                            if let Some(dates) = archived_origins.remove(&line) {
                                for day in dates {
                                    add_words(&gid, day);
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // Only the per-game report needs character positions in timestamp/id order.
    let mut position_lines = Vec::new();
    let mut chars: i64 = if let Some(id) = game_id {
        let mut live = conn.prepare(
            "SELECT CAST(timestamp AS REAL), id, length(coalesce(line_text,'')) FROM game_lines
             WHERE game_id=? AND likely(tokenized=1)",
        )?;
        let mut rows = live.query([id])?;
        let mut chars = 0;
        while let Some(row) = rows.next()? {
            let ts = val_f64(row.get_ref(0)?).unwrap_or_default();
            let n: i64 = row.get(2)?;
            if start_ts <= ts && ts < end_ts {
                chars += n;
            }
            position_lines.push((ts, val_str(row.get_ref(1)?), n));
        }
        chars
    } else {
        conn.query_row(
            &format!(
                "SELECT coalesce(sum(length(coalesce(line_text,''))),0) FROM game_lines
             WHERE likely(tokenized=1) AND {timestamp}>=?1 AND {timestamp}<?2"
            ),
            params![start_ts, end_ts],
            |r| r.get(0),
        )?
    };

    let archive_sql = if game_id.is_some() {
        "SELECT game_id, events FROM archived_game_days WHERE game_id=?1"
    } else if archived_origins.is_empty() {
        "SELECT game_id, events FROM archived_game_days WHERE last_timestamp>=?1 AND first_timestamp<?2"
    } else {
        "SELECT game_id, events FROM archived_game_days"
    };
    let mut days = conn.prepare(archive_sql)?;
    let mut rows = match game_id {
        Some(id) => days.query([id])?,
        None if archived_origins.is_empty() => days.query(params![start_ts, end_ts])?,
        None => days.query([])?,
    };
    while let Some(row) = rows.next()? {
        let gid = val_str(row.get_ref(0)?);
        let events: Vec<ArchivedEvent> =
            crate::stats::decode_archive_day(row.get_ref(1)?.as_blob()?)?;
        for ev in events {
            if !ev.5.is_truthy() {
                continue;
            }
            let Some(line) = ev.6 else { continue };
            let n = ev.4.unwrap_or(ev.1) as i64;
            if start_ts <= ev.0 && ev.0 < end_ts {
                chars += n;
            }
            if let Some(dates) = archived_origins.remove(&line) {
                if game_id.is_some() {
                    position_counts.insert(line.clone(), dates.len());
                }
                for day in dates {
                    add_words(&gid, day);
                }
            }
            if game_id.is_some() {
                position_lines.push((ev.0, line, n));
            }
        }
    }
    let unique = unique_words(conn, start_ts, end_ts, game_id, true)?;

    let labels = build_date_labels(start_date, end_date);
    let (series, _) = build_series(&labels, &counts);
    let new_count: i64 = counts.values().sum();
    let per_10k = if chars > 0 {
        round1((new_count as f64 / chars as f64) * 10_000.0)
    } else {
        0.0
    };

    if game_id.is_none() {
        let titles = game_display_titles(conn);
        let mut ranked: Vec<(String, i64)> = games_counts
            .into_iter()
            .map(|(gid, n)| {
                let title = titles.get(&gid).cloned().unwrap_or(gid);
                (title, n)
            })
            .collect();
        ranked.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        return Ok(json!({
            "tokenizationStatus": status,
            "vocabularyStats": {
                "uniqueWordsSeen": unique,
                "newWordsFirstSeen": new_count,
                "newWordsPer10kChars": per_10k,
            },
            "newWordsSeries": series,
            "newWordsByGame": {
                "labels": ranked.iter().map(|(t, _)| t).collect::<Vec<_>>(),
                "totals": ranked.iter().map(|(_, n)| *n).collect::<Vec<_>>(),
            },
        }));
    }

    position_lines.sort_unstable_by(|a, b| a.0.total_cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    let mut positions = Vec::new();
    let mut total = 0;
    for (_, line, n) in position_lines {
        total += n;
        if let Some(count) = position_counts.remove(&line) {
            positions.extend(std::iter::repeat_n(total, count));
        }
    }
    let novelty_rate = if unique > 0 {
        round1((new_count as f64 / unique as f64) * 100.0)
    } else {
        0.0
    };

    Ok(json!({
        "tokenizationStatus": status,
        "vocabulary": {
            "uniqueWordsInGame": unique,
            "globallyNewWordsFromGame": new_count,
            "noveltyRate": novelty_rate,
            "newWordsPer10kChars": per_10k,
            "series": series,
            "defaultBucketSize": DEFAULT_GAME_BUCKET_SIZE,
            "bucketSizeOptions": GAME_BUCKET_SIZE_OPTIONS,
            "totalTokenizedChars": total,
            "newWordCharacterPositions": positions,
        },
    }))
}
