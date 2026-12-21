use crate::{
    japanese_search::JapaneseSearchQuery,
    reading_index::has_line_reading_column,
    stats::table_exists,
    Result,
};
use rusqlite::{params_from_iter, types::ValueRef, Connection, Row, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    borrow::Cow,
    cmp::Ordering,
    collections::{HashMap, HashSet},
};

const SEARCH_RESULT_TEXT_MAX_LENGTH: usize = 4000;
const REGEX_MAX_CHARS: usize = 500;
const HYDRATE_CHUNK_SIZE: usize = 500;

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SortBy {
    #[default]
    Relevance,
    DateDesc,
    DateAsc,
    GameName,
    LengthDesc,
    LengthAsc,
    LastSeenDesc,
    LastSeenAsc,
    #[serde(other)]
    Other,
}

#[derive(Debug, Deserialize)]
pub struct SentenceQuery {
    pub query: String,
    #[serde(default)]
    pub game: Option<String>,
    #[serde(default)]
    pub start: Option<f64>,
    #[serde(default)]
    pub end: Option<f64>,
    #[serde(default)]
    pub sort: SortBy,
    pub page: usize,
    pub page_size: usize,
    #[serde(default)]
    pub use_regex: bool,
    #[serde(default)]
    pub use_tokenized: bool,
}

#[derive(Debug, Deserialize)]
pub struct DuplicateQuery {
    #[serde(default)]
    pub game: Option<String>,
    #[serde(default = "default_time_window_minutes")]
    pub time_window_minutes: f64,
    #[serde(default)]
    pub case_sensitive: bool,
    #[serde(default)]
    pub ignore_time_window: bool,
}

fn default_time_window_minutes() -> f64 {
    5.0
}

#[derive(Debug, Serialize)]
pub struct SearchResult {
    pub id: String,
    pub sentence: String,
    pub sentence_length: usize,
    pub sentence_truncated: bool,
    pub game_name: String,
    pub timestamp: Value,
    pub translation: Option<String>,
    pub has_audio: bool,
    pub has_screenshot: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reading: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub matched_words: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct SearchPage {
    pub results: Vec<SearchResult>,
    pub total: usize,
    pub page: usize,
    pub page_size: usize,
    pub total_pages: usize,
}

#[derive(Debug, Serialize)]
pub struct DuplicateResponse {
    pub results: Vec<SearchResult>,
    pub total: usize,
    pub duplicates_found: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub search_mode: Option<&'static str>,
}

pub(crate) enum RegexMatcher {
    Fast(regex::Regex),
    Fancy(fancy_regex::Regex),
}

impl RegexMatcher {
    pub(crate) fn compile(pattern: &str, case_sensitive: bool) -> Option<Self> {
        if let Ok(re) = regex::RegexBuilder::new(pattern)
            .case_insensitive(!case_sensitive)
            .build()
        {
            return Some(Self::Fast(re));
        }
        let fancy_pattern = if case_sensitive {
            Cow::Borrowed(pattern)
        } else {
            Cow::Owned(format!("(?i){pattern}"))
        };
        fancy_regex::RegexBuilder::new(&fancy_pattern)
            .build()
            .ok()
            .map(Self::Fancy)
    }

    #[inline]
    pub(crate) fn is_match(&self, text: &str) -> bool {
        self.try_is_match(text).unwrap_or(false)
    }

    pub(crate) fn try_is_match(&self,text:&str) -> fancy_regex::Result<bool> {
        match self {
            Self::Fast(re) => Ok(re.is_match(text)),
            Self::Fancy(re) => re.is_match(text),
        }
    }
}

fn escape_like(needle: &str) -> String {
    let mut out = String::with_capacity(needle.len() + 2);
    out.push('%');
    for ch in needle.chars() {
        match ch {
            '\\' | '%' | '_' => {
                out.push('\\');
                out.push(ch);
            }
            _ => out.push(ch),
        }
    }
    out.push('%');
    out
}

fn truncate_sentence(raw: &str) -> (String, usize, bool) {
    if raw.len() <= SEARCH_RESULT_TEXT_MAX_LENGTH {
        let char_len = raw.chars().count();
        return (raw.to_owned(), char_len, false);
    }
    let mut split_byte = None;
    let mut char_len = 0usize;
    for (byte_idx, _) in raw.char_indices() {
        if char_len == SEARCH_RESULT_TEXT_MAX_LENGTH {
            split_byte = Some(byte_idx);
        }
        char_len += 1;
    }
    match split_byte {
        Some(idx) => (raw[..idx].to_owned(), char_len, true),
        None => (raw.to_owned(), char_len, false),
    }
}

fn value_to_string(val: ValueRef<'_>) -> String {
    match val {
        ValueRef::Null => String::new(),
        ValueRef::Text(bytes) => String::from_utf8_lossy(bytes).into_owned(),
        ValueRef::Integer(i) => i.to_string(),
        ValueRef::Real(f) => f.to_string(),
        ValueRef::Blob(bytes) => String::from_utf8_lossy(bytes).into_owned(),
    }
}

fn value_to_f64(val: ValueRef<'_>) -> f64 {
    match val {
        ValueRef::Null => 0.0,
        ValueRef::Real(f) => f,
        ValueRef::Integer(i) => i as f64,
        ValueRef::Text(bytes) => std::str::from_utf8(bytes)
            .ok()
            .and_then(|s| s.parse::<f64>().ok())
            .unwrap_or(0.0),
        ValueRef::Blob(_) => 0.0,
    }
}

fn value_to_i64(val: ValueRef<'_>) -> Option<i64> {
    match val {
        ValueRef::Integer(i) => Some(i),
        ValueRef::Text(bytes) => std::str::from_utf8(bytes).ok()?.trim().parse::<i64>().ok(),
        ValueRef::Real(f) if f.is_finite() => Some(f as i64),
        _ => None,
    }
}

fn value_is_truthy_str(val: ValueRef<'_>) -> bool {
    match val {
        ValueRef::Null => false,
        ValueRef::Text(bytes) => !bytes.is_empty(),
        ValueRef::Blob(bytes) => !bytes.is_empty(),
        ValueRef::Integer(i) => i != 0,
        ValueRef::Real(f) => f != 0.0,
    }
}

fn serialize_timestamp(ts: f64) -> Value {
    if ts == 0.0 || !ts.is_finite() {
        json!(0)
    } else {
        json!(ts)
    }
}

fn search_result_from_row(
    row: &Row<'_>,
    offset: usize,
    reading_col: Option<usize>,
) -> rusqlite::Result<SearchResult> {
    let id = value_to_string(row.get_ref(offset)?);
    let raw_sentence = value_to_string(row.get_ref(offset + 1)?);
    let (sentence, sentence_length, sentence_truncated) = truncate_sentence(&raw_sentence);
    let raw_game = value_to_string(row.get_ref(offset + 2)?);
    let game_name = if raw_game.is_empty() {
        "Unknown Game".to_owned()
    } else {
        raw_game
    };
    let ts = value_to_f64(row.get_ref(offset + 3)?);
    let raw_translation = value_to_string(row.get_ref(offset + 4)?);
    let translation = if raw_translation.is_empty() {
        None
    } else {
        Some(raw_translation)
    };
    let has_audio = value_is_truthy_str(row.get_ref(offset + 5)?);
    let has_screenshot = value_is_truthy_str(row.get_ref(offset + 6)?);
    let reading = if !sentence_truncated {
        match reading_col {
            Some(idx) => {
                let raw_reading = value_to_string(row.get_ref(idx)?);
                if raw_reading.is_empty() {
                    None
                } else {
                    Some(raw_reading)
                }
            }
            None => None,
        }
    } else {
        None
    };
    Ok(SearchResult {
        id,
        sentence,
        sentence_length,
        sentence_truncated,
        game_name,
        timestamp: serialize_timestamp(ts),
        translation,
        has_audio,
        has_screenshot,
        reading,
        matched_words: Vec::new(),
    })
}

fn hydrate_by_rowids(
    conn: &Connection,
    rowids: &[i64],
    include_reading: bool,
) -> Result<Vec<SearchResult>> {
    if rowids.is_empty() {
        return Ok(Vec::new());
    }
    let reading_col = if include_reading { ", line_reading" } else { "" };
    let reading_idx = if include_reading { Some(8) } else { None };
    let mut by_rowid: HashMap<i64, SearchResult> = HashMap::with_capacity(rowids.len());
    for chunk in rowids.chunks(HYDRATE_CHUNK_SIZE) {
        let mut sql = format!(
            "SELECT rowid, id, line_text, game_name, timestamp, translation, audio_path, screenshot_path{reading_col} \
             FROM game_lines WHERE rowid IN ("
        );
        for i in 0..chunk.len() {
            if i > 0 {
                sql.push(',');
            }
            sql.push('?');
        }
        sql.push(')');
        let mut stmt = conn.prepare(&sql)?;
        let mut rows = stmt.query(params_from_iter(chunk.iter().copied()))?;
        while let Some(row) = rows.next()? {
            let rowid: i64 = row.get(0)?;
            let item = search_result_from_row(row, 1, reading_idx)?;
            by_rowid.insert(rowid, item);
        }
    }
    let mut ordered = Vec::with_capacity(rowids.len());
    for rowid in rowids {
        if let Some(item) = by_rowid.remove(rowid) {
            ordered.push(item);
        }
    }
    Ok(ordered)
}

fn total_pages(total: usize, page_size: usize) -> usize {
    if total == 0 || page_size == 0 {
        0
    } else {
        total.div_ceil(page_size)
    }
}

fn select_page<T, F>(items: &mut [T], offset: usize, page_size: usize, mut cmp: F) -> &[T]
where
    F: FnMut(&T, &T) -> Ordering,
{
    let total = items.len();
    if offset >= total || page_size == 0 {
        return &[];
    }
    let end = offset.saturating_add(page_size).min(total);
    if end < total {
        items.select_nth_unstable_by(end, &mut cmp);
    }
    let prefix = &mut items[..end];
    if offset > 0 {
        prefix.select_nth_unstable_by(offset, &mut cmp);
    }
    let page = &mut prefix[offset..end];
    page.sort_unstable_by(cmp);
    page
}

impl SentenceQuery {
    pub fn run(&self, tx: &Transaction<'_>) -> Result<Value> {
        let page = self.page.max(1);
        let page_size = self.page_size.clamp(1, 100_000_000);
        let game = self.game.as_deref().filter(|g| !g.is_empty());

        if self.use_tokenized {
            match self.run_tokenized(tx, game, page, page_size) {
                Ok(result) => return Ok(serde_json::to_value(result)?),
                Err(TokenizedError::SchemaMissing) => {
                    // Fall through to LIKE/regex search, matching Python behavior.
                }
                Err(TokenizedError::Other(err)) => return Err(err),
            }
        }

        let (use_regex, query): (bool, &str) =
            if self.use_regex && (self.query == ".*" || self.query == "^.*$") {
                (false, "")
            } else {
                (self.use_regex, self.query.as_str())
            };

        if use_regex {
            if query.chars().count() > REGEX_MAX_CHARS {
                return Ok(json!({ "fallback": "regexTooLong" }));
            }
            let Some(matcher) = RegexMatcher::compile(query, false) else {
                return Ok(json!({ "fallback": "invalidRegex" }));
            };
            let result = self.run_regex(tx, &matcher, game, page, page_size)?;
            return Ok(serde_json::to_value(result)?);
        }

        let result = self.run_like(tx, query, game, page, page_size)?;
        Ok(serde_json::to_value(result)?)
    }

    fn run_tokenized(
        &self,
        tx: &Transaction<'_>,
        game: Option<&str>,
        page: usize,
        page_size: usize,
    ) -> std::result::Result<SearchPage, TokenizedError> {
        let jp = JapaneseSearchQuery::new(&self.query);
        let mut word_terms: Vec<String> = vec![jp.raw.clone()];
        for variant in &jp.text_variants {
            if !word_terms.contains(variant) {
                word_terms.push(variant.clone());
            }
        }
        let mut reading_terms: Vec<String> = Vec::new();
        if let Some(ref kata) = jp.reading_katakana {
            reading_terms.push(kata.clone());
        }
        if let Some(ref hira) = jp.reading_hiragana {
            if !reading_terms.contains(hira) {
                reading_terms.push(hira.clone());
            }
        }

        let mut lookup_clauses = vec![format!("word IN ({})", vec!["?"; word_terms.len()].join(","))];
        let mut lookup_params: Vec<rusqlite::types::Value> =
            word_terms.into_iter().map(Into::into).collect();
        if !reading_terms.is_empty() {
            lookup_clauses.push(format!(
                "reading IN ({})",
                vec!["?"; reading_terms.len()].join(",")
            ));
            lookup_params.extend(reading_terms.into_iter().map(Into::into));
        }

        let lookup_sql = format!(
            "SELECT id, word FROM words WHERE {} LIMIT 500",
            lookup_clauses.join(" OR ")
        );
        let word_rows: Vec<(i64, String)> = {
            let mut stmt = tx.prepare(&lookup_sql).map_err(|err| {
                if is_schema_error(&err) {
                    TokenizedError::SchemaMissing
                } else {
                    TokenizedError::Other(err.into())
                }
            })?;
            let rows = stmt
                .query_map(params_from_iter(lookup_params.iter()), |row| {
                    Ok((row.get(0)?, value_to_string(row.get_ref(1)?)))
                })
                .map_err(|err| {
                    if is_schema_error(&err) {
                        TokenizedError::SchemaMissing
                    } else {
                        TokenizedError::Other(err.into())
                    }
                })?;
            let mut pairs = Vec::new();
            for row in rows {
                pairs.push(row.map_err(|err| TokenizedError::Other(err.into()))?);
            }
            pairs
        };

        if word_rows.is_empty() {
            return Ok(SearchPage {
                results: Vec::new(),
                total: 0,
                page,
                page_size,
                total_pages: 0,
            });
        }

        let single_word = word_rows.len() == 1;
        let include_matched_words = jp.has_reading_expansion();
        let word_by_id: HashMap<i64, String> = if include_matched_words {
            word_rows
                .iter()
                .filter(|(_, word)| !word.is_empty())
                .map(|(id, word)| (*id, word.clone()))
                .collect()
        } else {
            HashMap::new()
        };
        let single_matched_word = if single_word && include_matched_words {
            word_rows
                .first()
                .map(|(_, word)| word.clone())
                .filter(|word| !word.is_empty())
        } else {
            None
        };
        let mut where_sql = if single_word {
            String::from("WHERE wo.word_id = ?")
        } else {
            format!("WHERE wo.word_id IN ({})", vec!["?"; word_rows.len()].join(","))
        };
        let mut params: Vec<rusqlite::types::Value> =
            word_rows.into_iter().map(|(id, _)| id.into()).collect();
        let gl_ts = if crate::game_stats::timestamp_expression(tx)
            .map_err(TokenizedError::Other)?
            == "timestamp"
        {
            "gl.timestamp"
        } else {
            "CAST(gl.timestamp AS REAL)"
        };
        if let Some(g) = game {
            where_sql.push_str(" AND gl.game_name = ?");
            params.push(g.to_owned().into());
        }
        if let Some(start) = self.start {
            where_sql.push_str(&format!(" AND {gl_ts} >= ?"));
            params.push(start.into());
        }
        if let Some(end) = self.end {
            where_sql.push_str(&format!(" AND {gl_ts} <= ?"));
            params.push(end.into());
        }

        let count_sql = if single_word {
            format!(
                "SELECT COUNT(*) FROM game_lines gl \
                 INNER JOIN word_occurrences wo ON gl.id = wo.line_id {where_sql}"
            )
        } else {
            format!(
                "SELECT COUNT(DISTINCT gl.id) FROM game_lines gl \
                 INNER JOIN word_occurrences wo ON gl.id = wo.line_id {where_sql}"
            )
        };
        let total: usize = match tx.query_row(&count_sql, params_from_iter(params.iter()), |row| {
            row.get::<_, i64>(0)
        }) {
            Ok(c) => c.max(0) as usize,
            Err(err) if is_schema_error(&err) => return Err(TokenizedError::SchemaMissing),
            Err(err) => return Err(TokenizedError::Other(err.into())),
        };

        let offset = page.saturating_sub(1).saturating_mul(page_size);
        if total == 0 || offset >= total {
            return Ok(SearchPage {
                results: Vec::new(),
                total,
                page,
                page_size,
                total_pages: total_pages(total, page_size),
            });
        }

        let group_sql = if single_word { "" } else { "GROUP BY gl.id" };
        let order_sql = match self.sort {
            SortBy::LastSeenDesc => {
                if single_word {
                    "ORDER BY (SELECT COALESCE(w.last_seen, 0) FROM words w WHERE w.id = wo.word_id) DESC"
                } else {
                    "ORDER BY MAX(COALESCE((SELECT w.last_seen FROM words w WHERE w.id = wo.word_id), 0)) DESC, gl.timestamp DESC"
                }
            }
            SortBy::LastSeenAsc => {
                if single_word {
                    "ORDER BY (SELECT COALESCE(w.last_seen, 0) FROM words w WHERE w.id = wo.word_id) ASC"
                } else {
                    "ORDER BY MIN(COALESCE((SELECT w.last_seen FROM words w WHERE w.id = wo.word_id), 0)) ASC, gl.timestamp ASC"
                }
            }
            SortBy::DateAsc => "ORDER BY gl.timestamp ASC",
            SortBy::GameName => "ORDER BY gl.game_name, gl.timestamp DESC",
            SortBy::LengthDesc => "ORDER BY LENGTH(gl.line_text) DESC",
            SortBy::LengthAsc => "ORDER BY LENGTH(gl.line_text) ASC",
            SortBy::DateDesc | SortBy::Relevance | SortBy::Other => "ORDER BY gl.timestamp DESC",
        };

        let select_reading = jp.reading_hiragana.is_some() && has_line_reading_column(tx);
        let reading_col = if select_reading {
            ", gl.line_reading"
        } else {
            ""
        };
        let reading_idx = if select_reading { Some(7) } else { None };
        let select_grouped_word_ids = include_matched_words && !single_word;
        let grouped_word_ids_col = if select_grouped_word_ids {
            ", GROUP_CONCAT(DISTINCT wo.word_id)"
        } else {
            ""
        };
        let grouped_word_ids_idx = if select_grouped_word_ids {
            Some(7 + usize::from(select_reading))
        } else {
            None
        };

        let select_sql = format!(
            "SELECT gl.id, gl.line_text, gl.game_name, gl.timestamp, gl.translation, gl.audio_path, gl.screenshot_path{reading_col}{grouped_word_ids_col} \
             FROM game_lines gl INNER JOIN word_occurrences wo ON gl.id = wo.line_id \
             {where_sql} {group_sql} {order_sql} LIMIT ? OFFSET ?"
        );
        params.push((page_size as i64).into());
        params.push((offset as i64).into());

        let mut stmt = tx.prepare(&select_sql).map_err(|err| {
            if is_schema_error(&err) {
                TokenizedError::SchemaMissing
            } else {
                TokenizedError::Other(err.into())
            }
        })?;
        let mut rows = stmt
            .query(params_from_iter(params.iter()))
            .map_err(|err| TokenizedError::Other(err.into()))?;
        let mut results = Vec::with_capacity(page_size.min(total - offset));
        while let Some(row) = rows.next().map_err(|err| TokenizedError::Other(err.into()))? {
            let mut item = search_result_from_row(row, 0, reading_idx)
                .map_err(|err| TokenizedError::Other(err.into()))?;
            if let Some(ref word) = single_matched_word {
                item.matched_words.push(word.clone());
            } else if let Some(idx) = grouped_word_ids_idx {
                let raw_ids = value_to_string(
                    row.get_ref(idx)
                        .map_err(|err| TokenizedError::Other(err.into()))?,
                );
                let mut words = Vec::new();
                for token in raw_ids.split(',') {
                    if let Ok(word_id) = token.trim().parse::<i64>() {
                        if let Some(word) = word_by_id.get(&word_id) {
                            if !words.contains(word) {
                                words.push(word.clone());
                            }
                        }
                    }
                }
                words.sort_unstable();
                item.matched_words = words;
            }
            results.push(item);
        }

        Ok(SearchPage {
            results,
            total,
            page,
            page_size,
            total_pages: total_pages(total, page_size),
        })
    }

    fn run_regex(
        &self,
        tx: &Transaction<'_>,
        matcher: &RegexMatcher,
        game: Option<&str>,
        page: usize,
        page_size: usize,
    ) -> Result<SearchPage> {
        self.run_streaming_filter(
            tx,
            game,
            page,
            page_size,
            true,
            false,
            false,
            |text, _, _| matcher.is_match(text),
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn run_streaming_filter<F>(
        &self,
        tx: &Transaction<'_>,
        game: Option<&str>,
        page: usize,
        page_size: usize,
        skip_zero_ts_on_date_filter: bool,
        select_reading: bool,
        select_id: bool,
        mut matches: F,
    ) -> Result<SearchPage>
    where
        F: FnMut(&str, Option<&str>, Option<&str>) -> bool,
    {
        let mut where_sql = String::from("WHERE line_text IS NOT NULL AND line_text != ''");
        let mut params: Vec<rusqlite::types::Value> = Vec::new();
        let ts_expr = crate::game_stats::timestamp_expression(tx)?;
        if let Some(g) = game {
            where_sql.push_str(" AND game_name = ?");
            params.push(g.to_owned().into());
        }
        if self.start.is_some() || self.end.is_some() {
            if skip_zero_ts_on_date_filter {
                where_sql.push_str(&format!(
                    " AND timestamp IS NOT NULL AND timestamp != '' AND {ts_expr} != 0.0"
                ));
            }
            if let Some(start) = self.start {
                where_sql.push_str(&format!(" AND {ts_expr} >= ?"));
                params.push(start.into());
            }
            if let Some(end) = self.end {
                where_sql.push_str(&format!(" AND {ts_expr} <= ?"));
                params.push(end.into());
            }
        }

        let reading_col = if select_reading { ", line_reading" } else { "" };
        let id_col = if select_id { ", id" } else { "" };
        let read_opt_str = |row: &Row<'_>, idx: usize| -> Option<String> {
            match row.get_ref(idx).ok()? {
                ValueRef::Text(bytes) => std::str::from_utf8(bytes).ok().map(str::to_owned),
                _ => None,
            }
        };

        let offset = page.saturating_sub(1).saturating_mul(page_size);
        let (total, page_rowids) = match self.sort {
            SortBy::GameName => {
                let sql = format!(
                    "SELECT rowid, line_text, COALESCE(game_name, ''), COALESCE(CAST(timestamp AS REAL), 0.0){reading_col}{id_col} \
                     FROM game_lines {where_sql}"
                );
                let mut stmt = tx.prepare(&sql)?;
                let mut rows = stmt.query(params_from_iter(params.iter()))?;
                let mut hits: Vec<(String, f64, i64)> = Vec::new();
                while let Some(row) = rows.next()? {
                    let ValueRef::Text(bytes) = row.get_ref(1)? else {
                        continue;
                    };
                    let Ok(text) = std::str::from_utf8(bytes) else {
                        continue;
                    };
                    let reading = if select_reading {
                        match row.get_ref(4)? {
                            ValueRef::Text(b) => std::str::from_utf8(b).ok(),
                            _ => None,
                        }
                    } else {
                        None
                    };
                    let id_idx = 4 + usize::from(select_reading);
                    let line_id = if select_id {
                        read_opt_str(row, id_idx)
                    } else {
                        None
                    };
                    if text.is_empty() || !matches(text, reading, line_id.as_deref()) {
                        continue;
                    }
                    let rowid: i64 = row.get(0)?;
                    let g = value_to_string(row.get_ref(2)?);
                    let ts = value_to_f64(row.get_ref(3)?);
                    hits.push((g, ts, rowid));
                }
                let total = hits.len();
                let selected = select_page(&mut hits, offset, page_size, |a, b| {
                    a.0.cmp(&b.0)
                        .then_with(|| b.1.total_cmp(&a.1))
                        .then_with(|| a.2.cmp(&b.2))
                });
                let rowids = selected.iter().map(|h| h.2).collect::<Vec<_>>();
                (total, rowids)
            }
            SortBy::LengthDesc | SortBy::LengthAsc => {
                let sql = format!(
                    "SELECT rowid, line_text{reading_col}{id_col} FROM game_lines {where_sql}"
                );
                let mut stmt = tx.prepare(&sql)?;
                let mut rows = stmt.query(params_from_iter(params.iter()))?;
                let mut hits: Vec<(usize, i64)> = Vec::new();
                while let Some(row) = rows.next()? {
                    let ValueRef::Text(bytes) = row.get_ref(1)? else {
                        continue;
                    };
                    let Ok(text) = std::str::from_utf8(bytes) else {
                        continue;
                    };
                    let reading = if select_reading {
                        match row.get_ref(2)? {
                            ValueRef::Text(b) => std::str::from_utf8(b).ok(),
                            _ => None,
                        }
                    } else {
                        None
                    };
                    let id_idx = 2 + usize::from(select_reading);
                    let line_id = if select_id {
                        read_opt_str(row, id_idx)
                    } else {
                        None
                    };
                    if text.is_empty() || !matches(text, reading, line_id.as_deref()) {
                        continue;
                    }
                    let rowid: i64 = row.get(0)?;
                    hits.push((text.chars().count(), rowid));
                }
                let total = hits.len();
                let desc = self.sort == SortBy::LengthDesc;
                let selected = select_page(&mut hits, offset, page_size, |a, b| {
                    let primary = if desc { b.0.cmp(&a.0) } else { a.0.cmp(&b.0) };
                    primary.then_with(|| a.1.cmp(&b.1))
                });
                let rowids = selected.iter().map(|h| h.1).collect::<Vec<_>>();
                (total, rowids)
            }
            SortBy::DateAsc
            | SortBy::DateDesc
            | SortBy::Relevance
            | SortBy::LastSeenDesc
            | SortBy::LastSeenAsc
            | SortBy::Other => {
                let sql = format!(
                    "SELECT rowid, line_text, COALESCE(CAST(timestamp AS REAL), 0.0){reading_col}{id_col} \
                     FROM game_lines {where_sql}"
                );
                let mut stmt = tx.prepare(&sql)?;
                let mut rows = stmt.query(params_from_iter(params.iter()))?;
                let mut hits: Vec<(f64, i64)> = Vec::new();
                while let Some(row) = rows.next()? {
                    let ValueRef::Text(bytes) = row.get_ref(1)? else {
                        continue;
                    };
                    let Ok(text) = std::str::from_utf8(bytes) else {
                        continue;
                    };
                    let reading = if select_reading {
                        match row.get_ref(3)? {
                            ValueRef::Text(b) => std::str::from_utf8(b).ok(),
                            _ => None,
                        }
                    } else {
                        None
                    };
                    let id_idx = 3 + usize::from(select_reading);
                    let line_id = if select_id {
                        read_opt_str(row, id_idx)
                    } else {
                        None
                    };
                    if text.is_empty() || !matches(text, reading, line_id.as_deref()) {
                        continue;
                    }
                    let rowid: i64 = row.get(0)?;
                    let ts = value_to_f64(row.get_ref(2)?);
                    hits.push((ts, rowid));
                }
                let total = hits.len();
                let asc = self.sort == SortBy::DateAsc;
                let selected = select_page(&mut hits, offset, page_size, |a, b| {
                    let primary = if asc {
                        a.0.total_cmp(&b.0)
                    } else {
                        b.0.total_cmp(&a.0)
                    };
                    primary.then_with(|| a.1.cmp(&b.1))
                });
                let rowids = selected.iter().map(|h| h.1).collect::<Vec<_>>();
                (total, rowids)
            }
        };

        let results = hydrate_by_rowids(tx, &page_rowids, select_reading)?;
        Ok(SearchPage {
            results,
            total,
            page,
            page_size,
            total_pages: total_pages(total, page_size),
        })
    }

    fn run_like(
        &self,
        tx: &Transaction<'_>,
        query: &str,
        game: Option<&str>,
        page: usize,
        page_size: usize,
    ) -> Result<SearchPage> {
        // Avoid two full-table SQLite LIKE scans (COUNT + ORDER BY) when the
        // query has no SQLite wildcards by scanning once in Rust.
        if !query.is_empty() && !query.contains('%') && !query.contains('_') {
            let jp = JapaneseSearchQuery::new(query);
            let select_reading =
                jp.reading_hiragana.is_some() && has_line_reading_column(tx);
            let mut fallback_words = load_word_reading_fallback_words(
                tx,
                &jp,
                select_reading,
                game,
                self.start,
                self.end,
            )?;
            let select_id = !fallback_words.is_empty();
            let mut result_page = self.run_streaming_filter(
                tx,
                game,
                page,
                page_size,
                false,
                select_reading,
                select_id,
                |text, reading, line_id| {
                    jp.matches_line(text, reading)
                        || (reading.is_none()
                            && line_id.is_some_and(|id| fallback_words.contains_key(id)))
                },
            )?;
            if !fallback_words.is_empty() {
                for item in &mut result_page.results {
                    if item.reading.is_none() {
                        if let Some(words) = fallback_words.remove(&item.id) {
                            item.matched_words = words;
                        }
                    }
                }
            }
            return Ok(result_page);
        }
        let mut where_sql = String::from("WHERE ");
        let mut params: Vec<rusqlite::types::Value> = Vec::new();
        if query.is_empty() {
            where_sql.push_str("line_text IS NOT NULL AND line_text != ''");
        } else {
            where_sql.push_str("line_text LIKE ?");
            params.push(format!("%{query}%").into());
        }
        if let Some(g) = game {
            where_sql.push_str(" AND game_name = ?");
            params.push(g.to_owned().into());
        }
        if let Some(start) = self.start {
            where_sql.push_str(" AND CAST(timestamp AS REAL) >= ?");
            params.push(start.into());
        }
        if let Some(end) = self.end {
            where_sql.push_str(" AND CAST(timestamp AS REAL) <= ?");
            params.push(end.into());
        }

        let count_sql = format!("SELECT COUNT(*) FROM game_lines {where_sql}");
        let total: usize = tx
            .query_row(&count_sql, params_from_iter(params.iter()), |row| {
                row.get::<_, i64>(0)
            })?
            .max(0) as usize;

        let offset = page.saturating_sub(1).saturating_mul(page_size);
        if total == 0 || offset >= total {
            return Ok(SearchPage {
                results: Vec::new(),
                total,
                page,
                page_size,
                total_pages: total_pages(total, page_size),
            });
        }

        let order_sql = match self.sort {
            SortBy::DateDesc => "ORDER BY CAST(timestamp AS REAL) DESC",
            SortBy::DateAsc => "ORDER BY CAST(timestamp AS REAL) ASC",
            SortBy::GameName => "ORDER BY game_name, timestamp DESC",
            SortBy::LengthDesc => "ORDER BY LENGTH(line_text) DESC",
            SortBy::LengthAsc => "ORDER BY LENGTH(line_text) ASC",
            SortBy::Relevance | SortBy::LastSeenDesc | SortBy::LastSeenAsc | SortBy::Other => {
                "ORDER BY timestamp DESC"
            }
        };

        let select_sql = format!(
            "SELECT id, line_text, game_name, timestamp, translation, audio_path, screenshot_path \
             FROM game_lines {where_sql} {order_sql} LIMIT ? OFFSET ?"
        );
        params.push((page_size as i64).into());
        params.push((offset as i64).into());

        let mut stmt = tx.prepare(&select_sql)?;
        let mut rows = stmt.query(params_from_iter(params.iter()))?;
        let mut results = Vec::with_capacity(page_size.min(total - offset));
        while let Some(row) = rows.next()? {
            results.push(search_result_from_row(row, 0, None)?);
        }

        Ok(SearchPage {
            results,
            total,
            page,
            page_size,
            total_pages: total_pages(total, page_size),
        })
    }
}

impl DuplicateQuery {
    pub fn run(&self, tx: &Transaction<'_>) -> Result<DuplicateResponse> {
        let game = self.game.as_deref().filter(|g| !g.is_empty());
        let (sql, params): (&str, Vec<rusqlite::types::Value>) = match game {
            Some(g) => (
                "SELECT rowid, COALESCE(NULLIF(game_name, ''), 'Unknown Game') AS g, \
                        line_text, COALESCE(CAST(timestamp AS REAL), 0.0) AS ts \
                 FROM game_lines WHERE game_name = ?1 \
                 ORDER BY g ASC, ts ASC, rowid ASC",
                vec![g.to_owned().into()],
            ),
            None => (
                "SELECT rowid, COALESCE(NULLIF(game_name, ''), 'Unknown Game') AS g, \
                        line_text, COALESCE(CAST(timestamp AS REAL), 0.0) AS ts \
                 FROM game_lines \
                 ORDER BY g ASC, ts ASC, rowid ASC",
                Vec::new(),
            ),
        };

        let time_window_seconds = self.time_window_minutes * 60.0;
        let mut stmt = tx.prepare(sql)?;
        let mut rows = stmt.query(params_from_iter(params.iter()))?;

        let mut has_any_rows = false;
        let mut current_game = String::new();
        let mut seen_all: HashSet<String> = HashSet::new();
        let mut last_seen: HashMap<String, f64> = HashMap::new();
        let mut duplicates: Vec<(String, f64, i64)> = Vec::new();

        while let Some(row) = rows.next()? {
            has_any_rows = true;
            let rowid: i64 = row.get(0)?;
            let row_game = match row.get_ref(1)? {
                ValueRef::Text(bytes) => std::str::from_utf8(bytes).unwrap_or("Unknown Game"),
                _ => "Unknown Game",
            };
            if row_game != current_game {
                current_game.clear();
                current_game.push_str(row_game);
                seen_all.clear();
                last_seen.clear();
            }

            let ValueRef::Text(bytes) = row.get_ref(2)? else {
                continue;
            };
            let Ok(text) = std::str::from_utf8(bytes) else {
                continue;
            };
            if text.trim().is_empty() {
                continue;
            }

            let ts = value_to_f64(row.get_ref(3)?);
            let norm: Cow<'_, str> = if self.case_sensitive {
                Cow::Borrowed(text)
            } else {
                Cow::Owned(text.to_lowercase())
            };

            if self.ignore_time_window {
                if seen_all.contains(norm.as_ref()) {
                    duplicates.push((norm.into_owned(), ts, rowid));
                } else {
                    seen_all.insert(norm.into_owned());
                }
            } else {
                if let Some(prev_ts) = last_seen.get_mut(norm.as_ref()) {
                    if ts - *prev_ts <= time_window_seconds {
                        duplicates.push((norm.into_owned(), ts, rowid));
                    }
                    *prev_ts = ts;
                } else {
                    last_seen.insert(norm.into_owned(), ts);
                }
            }
        }

        if !has_any_rows {
            return Ok(DuplicateResponse {
                results: Vec::new(),
                total: 0,
                duplicates_found: 0,
                search_mode: None,
            });
        }

        duplicates.sort_unstable_by(|a, b| {
            a.0.cmp(&b.0)
                .then_with(|| a.1.total_cmp(&b.1))
                .then_with(|| a.2.cmp(&b.2))
        });

        let rowids: Vec<i64> = duplicates.iter().map(|d| d.2).collect();
        let results = hydrate_by_rowids(tx, &rowids, false)?;
        let count = results.len();
        Ok(DuplicateResponse {
            results,
            total: count,
            duplicates_found: count,
            search_mode: Some("duplicates"),
        })
    }
}

fn load_word_reading_fallback_words(
    tx: &Transaction<'_>,
    jp: &JapaneseSearchQuery,
    has_reading_col: bool,
    game: Option<&str>,
    start: Option<f64>,
    end: Option<f64>,
) -> Result<HashMap<String, Vec<String>>> {
    let (Some(ref hira), Some(ref kata)) = (&jp.reading_hiragana, &jp.reading_katakana) else {
        return Ok(HashMap::new());
    };
    if !table_exists(tx, "words")? || !table_exists(tx, "word_occurrences")? {
        return Ok(HashMap::new());
    }
    if has_reading_col {
        let has_missing: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM game_lines WHERE line_reading IS NULL AND line_text IS NOT NULL AND line_text != '' LIMIT 1)",
            [],
            |r| r.get(0),
        )?;
        if !has_missing {
            return Ok(HashMap::new());
        }
    }
    let mut word_stmt = tx.prepare(
        "SELECT id, word FROM words WHERE reading LIKE ?1 ESCAPE '\\' OR reading LIKE ?2 ESCAPE '\\' LIMIT 500",
    )?;
    let word_rows: Vec<(i64, String)> = word_stmt
        .query_map(rusqlite::params![escape_like(kata), escape_like(hira)], |r| {
            Ok((r.get(0)?, value_to_string(r.get_ref(1)?)))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if word_rows.is_empty() {
        return Ok(HashMap::new());
    }
    let word_by_id: HashMap<i64, String> = word_rows
        .iter()
        .filter(|(_, word)| !word.is_empty())
        .map(|(id, word)| (*id, word.clone()))
        .collect();
    let ph = vec!["?"; word_rows.len()].join(",");
    let gl_ts = if crate::game_stats::timestamp_expression(tx)? == "timestamp" {
        "gl.timestamp"
    } else {
        "CAST(gl.timestamp AS REAL)"
    };
    let mut occ_where = format!("WHERE wo.word_id IN ({ph})");
    let mut occ_params: Vec<rusqlite::types::Value> =
        word_rows.iter().map(|(id, _)| (*id).into()).collect();
    if has_reading_col {
        occ_where.push_str(" AND gl.line_reading IS NULL");
    }
    if let Some(g) = game {
        occ_where.push_str(" AND gl.game_name = ?");
        occ_params.push(g.to_owned().into());
    }
    if let Some(s) = start {
        occ_where.push_str(&format!(" AND {gl_ts} >= ?"));
        occ_params.push(s.into());
    }
    if let Some(e) = end {
        occ_where.push_str(&format!(" AND {gl_ts} <= ?"));
        occ_params.push(e.into());
    }
    let sql = format!(
        "SELECT DISTINCT wo.line_id, wo.word_id \
         FROM word_occurrences wo \
         INNER JOIN game_lines gl ON gl.id = wo.line_id \
         {occ_where}"
    );
    let mut occ_stmt = tx.prepare(&sql)?;
    let mut rows = occ_stmt.query(params_from_iter(occ_params.iter()))?;
    let mut by_line: HashMap<String, Vec<String>> = HashMap::new();
    while let Some(row) = rows.next()? {
        let line_id = value_to_string(row.get_ref(0)?);
        if line_id.is_empty() {
            continue;
        }
        let entry = by_line.entry(line_id).or_default();
        if let Some(word_id) = value_to_i64(row.get_ref(1)?) {
            if let Some(word) = word_by_id.get(&word_id) {
                if !entry.contains(word) {
                    entry.push(word.clone());
                }
            }
        }
    }
    for words in by_line.values_mut() {
        words.sort_unstable();
    }
    Ok(by_line)
}

enum TokenizedError {
    SchemaMissing,
    Other(Box<dyn std::error::Error + Send + Sync>),
}

fn is_schema_error(err: &rusqlite::Error) -> bool {
    match err {
        rusqlite::Error::SqliteFailure(_, Some(msg)) => {
            msg.contains("no such table") || msg.contains("no such column")
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup_search_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE game_lines (
                id TEXT PRIMARY KEY,
                game_name TEXT,
                line_text TEXT,
                timestamp REAL,
                translation TEXT,
                audio_path TEXT,
                screenshot_path TEXT,
                line_reading TEXT
             );
             CREATE TABLE words (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                word TEXT UNIQUE,
                reading TEXT,
                pos TEXT,
                last_seen REAL
             );
             CREATE TABLE word_occurrences (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                word_id TEXT,
                line_id TEXT
             );
             INSERT INTO game_lines VALUES
                ('l1', 'GameA', 'それは適当に選んだ', 100.0, '', '', '', 'それはてきとうにえらんだ'),
                ('l2', 'GameA', '敵党が勝った', 200.0, '', '', '', 'てきとうがかった'),
                ('l3', 'GameA', 'てきとうにやる', 300.0, '', '', '', ''),
                ('l4', 'GameA', '学校へ行く', 400.0, '', '', '', NULL);
             INSERT INTO words(id, word, reading, pos, last_seen) VALUES
                (1, '適当', 'テキトウ', '形状詞', 100.0),
                (2, 'てきとう', 'テキトウ', '名詞', 300.0),
                (3, '学校', 'ガッコウ', '名詞', 400.0);
             INSERT INTO word_occurrences(word_id, line_id) VALUES
                ('1', 'l1'),
                ('2', 'l3'),
                ('3', 'l4');",
        )
        .unwrap();
        conn
    }

    #[test]
    fn sentence_search_matches_romaji_hiragana_and_preserves_exact_kanji() {
        let mut conn = setup_search_db();
        let tx = conn.transaction().unwrap();

        let romaji = SentenceQuery {
            query: "tekitou".into(),
            game: None,
            start: None,
            end: None,
            sort: SortBy::DateAsc,
            page: 1,
            page_size: 20,
            use_regex: false,
            use_tokenized: false,
        }
        .run(&tx)
        .unwrap();
        let ids: Vec<&str> = romaji["results"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, vec!["l1", "l2", "l3"]);
        assert_eq!(romaji["results"][0]["reading"], "それはてきとうにえらんだ");
        assert_eq!(romaji["results"][1]["reading"], "てきとうがかった");
        assert!(romaji["results"][2].get("reading").is_none());
        assert!(romaji["results"][0].get("matched_words").is_none());

        let exact_kanji = SentenceQuery {
            query: "適当".into(),
            game: None,
            start: None,
            end: None,
            sort: SortBy::DateAsc,
            page: 1,
            page_size: 20,
            use_regex: false,
            use_tokenized: false,
        }
        .run(&tx)
        .unwrap();
        let kanji_ids: Vec<&str> = exact_kanji["results"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["id"].as_str().unwrap())
            .collect();
        assert_eq!(kanji_ids, vec!["l1"]);
        assert!(exact_kanji["results"][0].get("reading").is_none());
        assert!(exact_kanji["results"][0].get("matched_words").is_none());

        // Fallback via words/word_occurrences while line_reading IS NULL (TEXT word_id affinity)
        let fallback = SentenceQuery {
            query: "gakkou".into(),
            game: None,
            start: None,
            end: None,
            sort: SortBy::DateAsc,
            page: 1,
            page_size: 20,
            use_regex: false,
            use_tokenized: false,
        }
        .run(&tx)
        .unwrap();
        let fb_ids: Vec<&str> = fallback["results"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["id"].as_str().unwrap())
            .collect();
        assert_eq!(fb_ids, vec!["l4"]);
        assert!(fallback["results"][0].get("reading").is_none());
        assert_eq!(fallback["results"][0]["matched_words"], json!(["学校"]));

        // Tokenized Word Search resolves romaji/hiragana -> kanji word_ids and returns reading + matched_words
        let tokenized = SentenceQuery {
            query: "tekitou".into(),
            game: None,
            start: None,
            end: None,
            sort: SortBy::DateAsc,
            page: 1,
            page_size: 20,
            use_regex: false,
            use_tokenized: true,
        }
        .run(&tx)
        .unwrap();
        let tok_ids: Vec<&str> = tokenized["results"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["id"].as_str().unwrap())
            .collect();
        assert_eq!(tok_ids, vec!["l1", "l3"]);
        assert_eq!(tokenized["results"][0]["reading"], "それはてきとうにえらんだ");
        assert_eq!(tokenized["results"][0]["matched_words"], json!(["適当"]));
        assert!(tokenized["results"][1].get("reading").is_none());
        assert_eq!(tokenized["results"][1]["matched_words"], json!(["てきとう"]));

        // Single-word tokenized search with NULL line_reading still exposes matched_words
        let tokenized_single = SentenceQuery {
            query: "gakkou".into(),
            game: None,
            start: None,
            end: None,
            sort: SortBy::DateAsc,
            page: 1,
            page_size: 20,
            use_regex: false,
            use_tokenized: true,
        }
        .run(&tx)
        .unwrap();
        assert_eq!(tokenized_single["results"][0]["id"], "l4");
        assert!(tokenized_single["results"][0].get("reading").is_none());
        assert_eq!(tokenized_single["results"][0]["matched_words"], json!(["学校"]));
    }

    #[test]
    fn truncated_sentence_omits_reading() {
        let mut conn = setup_search_db();
        let long_sentence = format!("適当{}", "あ".repeat(SEARCH_RESULT_TEXT_MAX_LENGTH + 50));
        let long_reading = format!("てきとう{}", "あ".repeat(SEARCH_RESULT_TEXT_MAX_LENGTH + 50));
        conn.execute(
            "INSERT INTO game_lines VALUES ('long', 'GameA', ?1, 500.0, '', '', '', ?2)",
            rusqlite::params![long_sentence, long_reading],
        )
        .unwrap();
        let tx = conn.transaction().unwrap();
        let res = SentenceQuery {
            query: "tekitou".into(),
            game: None,
            start: None,
            end: None,
            sort: SortBy::DateDesc,
            page: 1,
            page_size: 5,
            use_regex: false,
            use_tokenized: false,
        }
        .run(&tx)
        .unwrap();
        assert_eq!(res["results"][0]["id"], "long");
        assert_eq!(res["results"][0]["sentence_truncated"], true);
        assert!(res["results"][0].get("reading").is_none());
    }
}
