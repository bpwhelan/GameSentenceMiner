//! Lightweight desktop localization for native trays, menus, and tooltips.
//! Embeds `src-tauri/locales/{en,ja,ukr,zh,ko,es}.json` at compile time.

use serde_json::Value;
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::LazyLock;

pub const SUPPORTED_LOCALES: &[&str] = &["en", "ja", "ukr", "zh", "ko", "es"];

const RAW_LOCALES: [&str; 6] = [
    include_str!("../locales/en.json"),
    include_str!("../locales/ja.json"),
    include_str!("../locales/ukr.json"),
    include_str!("../locales/zh.json"),
    include_str!("../locales/ko.json"),
    include_str!("../locales/es.json"),
];

static CATALOGS: LazyLock<[HashMap<String, String>; 6]> = LazyLock::new(|| {
    RAW_LOCALES.map(|raw| {
        let parsed: Value = serde_json::from_str(raw).expect("valid embedded desktop locale JSON");
        let mut flat = HashMap::new();
        flatten(&parsed, "", &mut flat);
        flat
    })
});

static ACTIVE_LOCALE_INDEX: AtomicUsize = AtomicUsize::new(0);

fn flatten(value: &Value, prefix: &str, out: &mut HashMap<String, String>) {
    if let Some(obj) = value.as_object() {
        for (k, v) in obj {
            let next = if prefix.is_empty() {
                k.clone()
            } else {
                format!("{prefix}.{k}")
            };
            if let Some(s) = v.as_str() {
                out.insert(next, s.to_owned());
            } else {
                flatten(v, &next, out);
            }
        }
    }
}

pub fn locale_index(raw: &str) -> usize {
    let cleaned = raw.trim().to_ascii_lowercase();
    let base = cleaned.split(['-', '_']).next().unwrap_or("en");
    match base {
        "ja" | "jp" => 1,
        "ukr" | "uk" => 2,
        "zh" => 3,
        "ko" => 4,
        "es" => 5,
        _ => 0,
    }
}

pub fn normalize_locale(raw: &str) -> &'static str {
    SUPPORTED_LOCALES[locale_index(raw)]
}

pub fn current_locale() -> &'static str {
    let idx = ACTIVE_LOCALE_INDEX.load(Ordering::Relaxed);
    SUPPORTED_LOCALES.get(idx).copied().unwrap_or("en")
}

pub fn set_active_locale(locale: &str) -> &'static str {
    let idx = locale_index(locale);
    ACTIVE_LOCALE_INDEX.store(idx, Ordering::Relaxed);
    SUPPORTED_LOCALES[idx]
}

pub fn init_from_preferences(active_dir: &Path) -> &'static str {
    let locale = gsm_settings::preferences::Preferences::new(active_dir)
        .get("locale")
        .ok()
        .flatten()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_else(|| "en".to_owned());
    set_active_locale(&locale)
}

pub fn t_for(locale: &str, key: &str) -> String {
    let idx = locale_index(locale);
    if let Some(val) = CATALOGS[idx].get(key) {
        return val.clone();
    }
    if let Some(val) = CATALOGS[0].get(key) {
        return val.clone();
    }
    key.to_owned()
}

pub fn t(key: &str) -> String {
    t_for(current_locale(), key)
}

pub fn t_vars_for(locale: &str, key: &str, vars: &[(&str, &str)]) -> String {
    let mut text = t_for(locale, key);
    for (name, value) in vars {
        text = text.replace(&format!("{{{name}}}"), value);
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    fn extract_placeholders(text: &str) -> BTreeSet<String> {
        let mut out = BTreeSet::new();
        let bytes = text.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i] == b'{' {
                if let Some(end) = text[i + 1..].find('}') {
                    let name = &text[i + 1..i + 1 + end];
                    if !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
                        out.insert(name.to_owned());
                        i += end + 2;
                        continue;
                    }
                }
            }
            i += 1;
        }
        out
    }

    #[test]
    fn all_embedded_desktop_locales_have_full_key_and_placeholder_parity() {
        let en = &CATALOGS[0];
        assert!(!en.is_empty());
        let en_keys: BTreeSet<&String> = en.keys().collect();
        for (idx, code) in SUPPORTED_LOCALES.iter().enumerate() {
            let map = &CATALOGS[idx];
            let keys: BTreeSet<&String> = map.keys().collect();
            assert_eq!(keys, en_keys, "key mismatch in src-tauri/locales/{code}.json");
            for (k, en_val) in en {
                let val = map.get(k).unwrap();
                assert!(!val.trim().is_empty(), "empty translation for {code}:{k}");
                assert_eq!(
                    extract_placeholders(val),
                    extract_placeholders(en_val),
                    "placeholder mismatch for {code}:{k}"
                );
            }
        }
    }

    #[test]
    fn normalizes_locale_aliases_and_interpolates_variables() {
        assert_eq!(normalize_locale("en-US"), "en");
        assert_eq!(normalize_locale("ja_JP"), "ja");
        assert_eq!(normalize_locale("uk"), "ukr");
        assert_eq!(normalize_locale("ukr_ua"), "ukr");
        assert_eq!(normalize_locale("zh-CN"), "zh");
        assert_eq!(normalize_locale("ko_KR"), "ko");
        assert_eq!(normalize_locale("es-ES"), "es");
        assert_eq!(normalize_locale("unknown"), "en");

        assert_eq!(
            t_vars_for("en", "tray.update.availableVersion", &[("version", "2026.12.0")]),
            "Update Available (v2026.12.0)"
        );
        assert_eq!(
            t_vars_for("ja", "tray.update.availableVersion", &[("version", "2026.12.0")]),
            "アップデートあり (v2026.12.0)"
        );
    }
}
