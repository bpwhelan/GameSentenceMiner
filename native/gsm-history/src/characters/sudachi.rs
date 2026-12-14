//! Active-game Sudachi character CSV consumed by `gsm-sudachi`.
//!
//! Writes at most one managed file (`dictionaries/sudachi/csv/gsm-characters.csv`)
//! so Sudachi never hits its 14-user-dictionary limit and characters from other
//! games never leak into the active game's furigana or tokenization.
//! Project only names and aliases while deserializing; portraits can be large.
use super::names::{contains_kanji, hiragana, is_japanese_surface, katakana, strict_reading};
use crate::{History, Result};
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs::{self, OpenOptions},
    io::Write,
    path::Path,
};
use tempfile::NamedTempFile;

const MANAGED_STEM: &str = "gsm-characters";
const KANJI_DEFAULT_COST: &str = "4000";
const KANA_DEFAULT_COST: &str = "5000";

#[derive(Default, Deserialize)]
#[serde(default)]
struct Name {
    name: Option<String>,
    name_original: Option<String>,
    aliases: Option<Vec<Value>>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Groups {
    main: Vec<Name>,
    primary: Vec<Name>,
    side: Vec<Name>,
    appears: Vec<Name>,
}

#[derive(Deserialize)]
struct Document {
    #[serde(default)]
    media_id: Option<Value>,
    characters: Groups,
}

fn split_two_parts(text: &str) -> Option<(&str, &str)> {
    let mut parts = text.split(|c: char| c == ' ' || c == '\u{3000}').filter(|s| !s.is_empty());
    let first = parts.next()?;
    let second = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    Some((first, second))
}

fn is_valid_part_length(surface: &str) -> bool {
    let count = surface.chars().count();
    if contains_kanji(surface) {
        count >= 2
    } else {
        count >= 3
    }
}

fn ends_with_honorific(text: &str) -> bool {
    const HONORIFICS: &[&str] = &[
        "さん",
        "ちゃん",
        "くん",
        "さま",
        "どの",
        "せんぱい",
        "せんせい",
        "サン",
        "チャン",
        "クン",
        "サマ",
    ];
    HONORIFICS
        .iter()
        .any(|suffix| text.len() > suffix.len() && text.ends_with(suffix))
}

impl Name {
    fn surfaces(self, western_roman_order: bool, out: &mut BTreeMap<String, String>) {
        let roman = self.name.as_deref().unwrap_or("").trim();
        let name = self
            .name_original
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("");
        if name.is_empty() {
            return;
        }

        let mut add = |term: &str, hira: &str| {
            let term = term.trim();
            let kata = katakana(&hira.replace(' ', ""));
            if term.is_empty()
                || kata.is_empty()
                || !is_japanese_surface(term)
                || term.contains(['\\', '\n', '\r', '\t'])
                || term.chars().count() < 2
            {
                return;
            }
            out.entry(term.to_owned()).or_insert(kata);
        };

        if let Some((orig_a, orig_b)) = split_two_parts(name) {
            let (rom_a, rom_b) = match split_two_parts(roman) {
                Some((r1, r2)) => {
                    // Check kana hint first if one original part has no kanji;
                    // otherwise AniList uses Western "Given Family" order while
                    // VNDB uses Japanese "Family Given" order.
                    let reversed = if !contains_kanji(orig_b)
                        && strict_reading(orig_b, "")
                            .is_some_and(|k| super::names::strict_romaji_to_hiragana(r1).as_deref() == Some(k.as_str()))
                    {
                        true
                    } else if !contains_kanji(orig_a)
                        && strict_reading(orig_a, "")
                            .is_some_and(|k| super::names::strict_romaji_to_hiragana(r1).as_deref() == Some(k.as_str()))
                    {
                        false
                    } else {
                        western_roman_order
                    };
                    if reversed { (r2, r1) } else { (r1, r2) }
                }
                None => (roman, ""),
            };

            let read_a = strict_reading(orig_a, rom_a);
            let read_b = strict_reading(orig_b, rom_b);

            // Combined full name without space (safe for Anki furigana and Sudachi)
            if let (Some(ra), Some(rb)) = (&read_a, &read_b) {
                let combined = format!("{orig_a}{orig_b}");
                let full = format!("{ra}{rb}");
                add(&combined, &full);
            }
            // Individual surname and given name (2+ chars for kanji, 3+ chars for kana)
            if let Some(ra) = &read_a {
                if is_valid_part_length(orig_a) {
                    add(orig_a, ra);
                }
            }
            if let Some(rb) = &read_b {
                if is_valid_part_length(orig_b) {
                    add(orig_b, rb);
                }
            }
        } else if name.contains(['・', '＝']) {
            // Foreign or mixed names like "アル・アジフ", "ロス＝御堂", "ストールマン・孔"
            let orig_parts: Vec<&str> = name
                .split(['・', '＝'])
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .collect();
            let rom_parts: Vec<&str> = roman
                .split(|c: char| c.is_whitespace() || c == '・' || c == '＝')
                .filter(|s| !s.is_empty())
                .collect();

            if !contains_kanji(name) && is_japanese_surface(name) {
                if let Some(full_read) = strict_reading(name, "") {
                    if name.chars().count() >= 3 {
                        add(name, &full_read);
                    }
                }
                for part in &orig_parts {
                    if part.chars().count() >= 3 {
                        if let Some(read) = strict_reading(part, "") {
                            add(part, &read);
                        }
                    }
                }
            } else if orig_parts.len() == rom_parts.len() && !orig_parts.is_empty() {
                let mut combined_reading = String::new();
                let mut all_ok = true;
                for (orig, rom) in orig_parts.iter().zip(rom_parts.iter()) {
                    if let Some(read) = strict_reading(orig, rom) {
                        combined_reading.push_str(&read);
                        if is_valid_part_length(orig) {
                            add(orig, &read);
                        }
                    } else {
                        all_ok = false;
                    }
                }
                if all_ok && is_japanese_surface(name) {
                    add(name, &combined_reading);
                }
            }
        } else {
            let normalized_roman = if western_roman_order {
                if let Some((r1, r2)) = split_two_parts(roman) {
                    format!("{r2} {r1}")
                } else {
                    roman.to_owned()
                }
            } else {
                roman.to_owned()
            };
            if let Some(read) = strict_reading(name, &normalized_roman) {
                if is_valid_part_length(name) {
                    add(name, &read);
                }
            }
        }

        // Only emit pure Japanese kana aliases (>= 3 chars, no honorific suffix, no English/other scripts)
        for alias in self.aliases.into_iter().flatten() {
            let Some(text) = alias
                .as_str()
                .or_else(|| alias["name"].as_str())
                .map(str::trim)
                .filter(|s| {
                    !s.is_empty()
                        && !contains_kanji(s)
                        && is_japanese_surface(s)
                        && s.chars().count() >= 3
                        && !ends_with_honorific(s)
                })
            else {
                continue;
            };
            let kana = hiragana(&text.replace([' ', '\u{3000}', '・', '＝'], ""));
            if !kana.is_empty() {
                add(text, &kana);
            }
        }
    }
}

fn row<'a>(term: &'a str, kana: &'a str) -> [&'a str; 19] {
    let cost = if contains_kanji(term) {
        KANJI_DEFAULT_COST
    } else {
        KANA_DEFAULT_COST
    };
    [
        term,
        "4787",
        "4787",
        cost,
        term,
        "名詞",
        "固有名詞",
        "人名",
        "一般",
        "*",
        "*",
        kana,
        term,
        "*",
        "A",
        "*",
        "*",
        "*",
        "*",
    ]
}

#[derive(Serialize, Deserialize)]
struct Metadata {
    game_id: String,
    title: String,
    obs_scene_name: String,
    row_count: usize,
    source_hash: String,
}

fn cleanup_legacy_game_files(root: &Path) {
    let meta_dir = root.join("metadata");
    let csv_dir = root.join("csv");
    let Ok(entries) = fs::read_dir(&meta_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let meta_path = entry.path();
        if meta_path
            .extension()
            .and_then(|e| e.to_str())
            .is_none_or(|e| !e.eq_ignore_ascii_case("json"))
        {
            continue;
        }
        let Some(stem) = meta_path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        if stem == MANAGED_STEM {
            continue;
        }
        // Only remove files created by GSM's older per-game Sudachi exporter.
        let is_legacy_gsm = fs::read(&meta_path)
            .ok()
            .and_then(|buf| serde_json::from_slice::<Metadata>(&buf).ok())
            .is_some_and(|meta| meta.game_id == stem);
        if is_legacy_gsm {
            let _ = fs::remove_file(csv_dir.join(format!("{stem}.csv")));
            let _ = fs::remove_file(&meta_path);
            let _ = fs::remove_file(meta_dir.join(format!("{stem}.lock")));
        }
    }
}

fn remove_managed_files(root: &Path) -> Result<bool> {
    let csv_path = root.join("csv").join(format!("{MANAGED_STEM}.csv"));
    let meta_path = root.join("metadata").join(format!("{MANAGED_STEM}.json"));
    let mut removed = false;
    if csv_path.is_file() {
        fs::remove_file(&csv_path)?;
        removed = true;
    }
    if meta_path.is_file() {
        fs::remove_file(&meta_path)?;
        removed = true;
    }
    cleanup_legacy_game_files(root);
    Ok(removed)
}

impl History {
    /// Synchronize the single managed Sudachi character dictionary (`gsm-characters.csv`)
    /// to match `id`, or clear it when `id` is `None` or has no character entries.
    pub fn sync_sudachi_character_names(
        &self,
        path: &Path,
        id: Option<&str>,
        generation: u64,
    ) -> Result<bool> {
        if let Some(id) = id {
            if id.is_empty() || id == "." || id == ".." || id.contains(['/', '\\', ':', '\0']) {
                return Err("Invalid game dictionary filename".into());
            }
        }
        if self.generation()? != generation {
            return Err("Database changed before dictionary export".into());
        }
        let root = path
            .parent()
            .ok_or("Missing profile directory")?
            .join("dictionaries/sudachi");

        let selected = match id {
            Some(id) => self.with_reader(path, |db| {
                let mut stmt = db.prepare_cached(
                    "SELECT coalesce(title_original,''),coalesce(obs_scene_name,''),vndb_character_data
                    FROM games WHERE id=? AND vndb_character_data IS NOT NULL",
                )?;
                Ok(stmt
                    .query_row([id], |r| {
                        let people =
                            serde_json::from_slice::<Document>(r.get_ref(2)?.as_bytes()?).ok();
                        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, people))
                    })
                    .optional()?)
            })?,
            None => None,
        };

        let Some((game_id, title, obs_scene_name, doc)) =
            id.zip(selected).and_then(|(id, (title, scene, doc))| {
                doc.map(|doc| (id, title, scene, doc))
            })
        else {
            if !root.exists() {
                return Ok(false);
            }
            let meta_dir = root.join("metadata");
            if meta_dir.is_dir() {
                let lock = OpenOptions::new()
                    .create(true)
                    .truncate(false)
                    .read(true)
                    .write(true)
                    .open(meta_dir.join(format!("{MANAGED_STEM}.lock")))?;
                lock.lock()?;
                return remove_managed_files(&root);
            }
            return remove_managed_files(&root);
        };

        let mut terms = BTreeMap::new();
        let western_roman_order = doc.media_id.is_some();
        let groups = doc.characters;
        for name in groups
            .main
            .into_iter()
            .chain(groups.primary)
            .chain(groups.side)
            .chain(groups.appears)
        {
            name.surfaces(western_roman_order, &mut terms);
        }

        let meta_dir = root.join("metadata");
        if terms.is_empty() {
            if !root.exists() {
                return Ok(false);
            }
            if meta_dir.is_dir() {
                let lock = OpenOptions::new()
                    .create(true)
                    .truncate(false)
                    .read(true)
                    .write(true)
                    .open(meta_dir.join(format!("{MANAGED_STEM}.lock")))?;
                lock.lock()?;
                return remove_managed_files(&root);
            }
            return remove_managed_files(&root);
        }

        fs::create_dir_all(&meta_dir)?;
        let lock = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(meta_dir.join(format!("{MANAGED_STEM}.lock")))?;
        lock.lock()?;
        cleanup_legacy_game_files(&root);

        let rows = terms
            .iter()
            .map(|(surface, kana)| row(surface, kana))
            .collect::<Vec<_>>();
        let mut digest = Sha256::new();
        serde_json::to_writer(&mut digest, &rows)?;
        let source_hash = format!("{:x}", digest.finalize());
        let csv_dir = root.join("csv");
        let csv_path = csv_dir.join(format!("{MANAGED_STEM}.csv"));
        let meta_path = meta_dir.join(format!("{MANAGED_STEM}.json"));
        if csv_path.is_file()
            && fs::read(&meta_path)
                .ok()
                .and_then(|buf| serde_json::from_slice::<Metadata>(&buf).ok())
                .is_some_and(|stored| {
                    stored.game_id == game_id && stored.source_hash == source_hash
                })
        {
            return Ok(false);
        }
        fs::create_dir_all(&csv_dir)?;
        let mut csv = NamedTempFile::new_in(&csv_dir)?;
        {
            let mut writer = csv::Writer::from_writer(csv.as_file_mut());
            for fields in &rows {
                writer.write_record(*fields)?
            }
            writer.flush()?;
        }
        let mut metadata = NamedTempFile::new_in(&meta_dir)?;
        serde_json::to_writer_pretty(
            metadata.as_file_mut(),
            &Metadata {
                game_id: game_id.into(),
                title,
                obs_scene_name,
                row_count: rows.len(),
                source_hash,
            },
        )?;
        metadata.flush()?;
        csv.as_file().sync_all()?;
        metadata.as_file().sync_all()?;
        self.with_writer_generation(path, Some(generation), |_| {
            // Publish the digest last. Interrupted runs will repeat the CSV write.
            csv.persist(&csv_path)?;
            metadata.persist(&meta_path)?;
            Ok(true)
        })
    }

    pub fn export_sudachi_names(&self, path: &Path, id: &str, generation: u64) -> Result<bool> {
        self.sync_sudachi_character_names(path, Some(id), generation)
    }
}
