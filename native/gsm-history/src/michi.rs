//! Rows for Michi, which ignores the ones it already has.
use crate::{History, Result};
use std::{
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

// Michi accepts 1 MB per request.
const LIMIT: usize = 900_000;
const ROWS: &str = "WITH lines AS (SELECT * FROM game_lines WHERE coalesce(CAST(last_modified AS REAL),0)>=?1)
    SELECT json_object('table','game_lines','id',id,'timestamp',timestamp,'line_text',line_text,'game_id',game_id,'game_name',game_name,
        'note_ids',note_ids,'screenshot_in_anki',screenshot_in_anki,'audio_in_anki',audio_in_anki) FROM lines
    UNION ALL SELECT json_object('table','games','id',id,'title_original',title_original,'title_romaji',title_romaji,
        'title_english',title_english,'type',type) FROM games WHERE id IN (SELECT game_id FROM lines)
    UNION ALL SELECT json_object('table','stats_reading_breaks','id',id,'timestamp',CAST(timestamp AS REAL))
        FROM stats_reading_breaks WHERE CAST(timestamp AS REAL)>=?1";

impl History {
    /// Request bodies with everything new since the last success, and the time to pass to `finish_michi`.
    pub fn michi_rows(&self, path: &Path, generation: u64, address: &str) -> Result<(Vec<String>, f64)> {
        // Overlap runs: a line gets its last_modified just before it is committed.
        let start = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs_f64() - 60.;
        self.with_reader_generation(path, Some(generation), |db| {
            let last: f64 = db.query_row(
                "SELECT coalesce(max(CAST(last_successful_export_at AS REAL)),0) FROM stats_export_state WHERE format_key='michi:'||?",
                [address],
                |r| r.get(0),
            )?;
            let mut batches = Vec::<String>::new();
            let mut stmt = db.prepare(ROWS)?;
            let mut rows = stmt.query([last])?;
            while let Some(row) = rows.next()? {
                let row = row.get_ref(0)?.as_str()?;
                match batches.last_mut() {
                    Some(batch) if batch.len() + row.len() < LIMIT => {
                        batch.push(',');
                        batch.push_str(row);
                    }
                    _ => batches.push(format!("{{\"rows\":[{row}")),
                }
            }
            batches.iter_mut().for_each(|batch| batch.push_str("]}"));
            Ok((batches, start))
        })
    }

    pub fn finish_michi(&self, path: &Path, generation: u64, address: &str, start: f64) -> Result<()> {
        self.with_writer_generation(path, Some(generation), |db| {
            db.execute(
                "INSERT OR REPLACE INTO stats_export_state(format_key,last_successful_export_at) VALUES('michi:'||?,?)",
                (address, start),
            )?;
            Ok(())
        })
    }
}
