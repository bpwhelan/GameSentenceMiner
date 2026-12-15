//! Store precomputed kana search readings (`game_lines.line_reading`) outside
//! the capture hot path. Reads run on the reader pool; writes batch in small
//! transactions with a compare-and-swap on `line_text`.
use crate::{History, Result};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use std::path::Path;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingReading {
    pub rowid: i64,
    pub id: String,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ComputedReading {
    pub id: String,
    pub text: String,
    pub reading: String,
}

pub(crate) fn has_line_reading_column(conn: &Connection) -> bool {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('game_lines') WHERE name='line_reading')",
        [],
        |row| row.get::<_, bool>(0),
    )
    .unwrap_or(false)
}

impl History {
    pub fn pending_readings_by_ids(
        &self,
        path: &Path,
        ids: &[String],
    ) -> Result<Vec<PendingReading>> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        self.with_reader(path, |conn| {
            if !has_line_reading_column(conn) {
                return Ok(Vec::new());
            }
            let mut stmt = conn.prepare_cached(
                "SELECT rowid, id, coalesce(CAST(line_text AS TEXT), '')
                 FROM game_lines
                 WHERE id = ?1 AND line_reading IS NULL AND line_text IS NOT NULL AND line_text != ''",
            )?;
            let mut out = Vec::with_capacity(ids.len());
            for id in ids {
                if let Some(row) = stmt
                    .query_row([id], |r| {
                        Ok(PendingReading {
                            rowid: r.get(0)?,
                            id: r.get(1)?,
                            text: r.get(2)?,
                        })
                    })
                    .optional()?
                {
                    out.push(row);
                }
            }
            Ok(out)
        })
    }

    pub fn next_reading_page(
        &self,
        path: &Path,
        before_rowid: Option<i64>,
        limit: usize,
    ) -> Result<Vec<PendingReading>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        self.with_reader(path, |conn| {
            if !has_line_reading_column(conn) {
                return Ok(Vec::new());
            }
            let mut out = Vec::with_capacity(limit);
            if let Some(before) = before_rowid {
                let mut stmt = conn.prepare_cached(
                    "SELECT rowid, id, coalesce(CAST(line_text AS TEXT), '')
                     FROM game_lines
                     WHERE line_reading IS NULL AND line_text IS NOT NULL AND line_text != ''
                       AND rowid < ?2
                     ORDER BY rowid DESC
                     LIMIT ?1",
                )?;
                let mut rows = stmt.query(params![limit as i64, before])?;
                while let Some(row) = rows.next()? {
                    out.push(PendingReading {
                        rowid: row.get(0)?,
                        id: row.get(1)?,
                        text: row.get(2)?,
                    });
                }
            } else {
                let mut stmt = conn.prepare_cached(
                    "SELECT rowid, id, coalesce(CAST(line_text AS TEXT), '')
                     FROM game_lines
                     WHERE line_reading IS NULL AND line_text IS NOT NULL AND line_text != ''
                     ORDER BY rowid DESC
                     LIMIT ?1",
                )?;
                let mut rows = stmt.query(params![limit as i64])?;
                while let Some(row) = rows.next()? {
                    out.push(PendingReading {
                        rowid: row.get(0)?,
                        id: row.get(1)?,
                        text: row.get(2)?,
                    });
                }
            }
            Ok(out)
        })
    }

    pub fn store_readings(&self, path: &Path, entries: &[ComputedReading]) -> Result<usize> {
        if entries.is_empty() {
            return Ok(0);
        }
        self.with_writer(path, |conn| {
            if !has_line_reading_column(conn) {
                return Ok(0);
            }
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let mut updated = 0usize;
            {
                let mut stmt = tx.prepare_cached(
                    "UPDATE game_lines
                     SET line_reading = ?1
                     WHERE id = ?2 AND coalesce(CAST(line_text AS TEXT), '') = ?3",
                )?;
                for entry in entries {
                    updated += stmt.execute(params![entry.reading, entry.id, entry.text])?;
                }
            }
            tx.commit()?;
            Ok(updated)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pages_newest_first_and_only_stores_when_line_text_matches() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("gsm.db");
        let conn = gsm_db::open_profile(&path, "ja").unwrap();
        conn.execute_batch(
            "INSERT INTO game_lines (id, game_name, line_text, timestamp) VALUES
             ('l1', 'Game', '適当に選ぶ', 100.0),
             ('l2', 'Game', 'ゲームする', 200.0),
             ('l3', 'Game', '', 300.0),
             ('l4', 'Game', '学校へ行く', 400.0);",
        )
        .unwrap();
        drop(conn);

        let history = History::default();
        let page1 = history.next_reading_page(&path, None, 2).unwrap();
        assert_eq!(
            page1.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
            vec!["l4", "l2"]
        );
        let page2 = history
            .next_reading_page(&path, Some(page1.last().unwrap().rowid), 2)
            .unwrap();
        assert_eq!(
            page2.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
            vec!["l1"]
        );

        let updated = history
            .store_readings(
                &path,
                &[
                    ComputedReading {
                        id: "l1".into(),
                        text: "適当に選ぶ".into(),
                        reading: "てきとうにえらぶ".into(),
                    },
                    ComputedReading {
                        id: "l4".into(),
                        text: "stale text".into(),
                        reading: "wrong".into(),
                    },
                ],
            )
            .unwrap();
        assert_eq!(updated, 1);

        let remaining = history
            .pending_readings_by_ids(&path, &["l1".into(), "l2".into(), "l4".into()])
            .unwrap();
        assert_eq!(
            remaining.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
            vec!["l2", "l4"]
        );
    }
}
