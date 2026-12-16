//! Helpers for GSM root `config.json`, Python display locale syncing, and
//! desktop `electron/config.json` snapshots matching Electron's store defaults.
use crate::preferences::Preferences;
use crate::{read_object, with_lock, write_atomic, Result};
use serde_json::{json, Map, Value};
use std::path::Path;

pub const DEFAULT_GSM_SINGLE_PORT: u16 = 7275;
pub const DEFAULT_SUDACHI_DICTIONARY: &str = "small";

pub fn to_python_locale(locale: &str) -> &'static str {
    match locale.trim().to_ascii_lowercase().as_str() {
        "ja" => "ja_jp",
        "ukr" => "ukr_ua",
        "zh" => "zh_cn",
        "ko" => "ko_kr",
        "es" => "es_es",
        _ => "en_us",
    }
}

/// Syncs `electron_locale` into `<base>/config.json` (`locale` field) if the file exists.
/// Returns `Ok(true)` if the Python config changed and was persisted atomically.
pub fn sync_python_display_locale(electron_locale: &str, config_path: &Path) -> Result<bool> {
    if !config_path.exists() {
        return Ok(false);
    }
    let next_locale = to_python_locale(electron_locale);
    with_lock(config_path, || {
        let mut document = read_object(config_path)?;
        if document.get("locale").and_then(Value::as_str) == Some(next_locale) {
            return Ok(false);
        }
        if let Some(map) = document.as_object_mut() {
            map.insert("locale".into(), json!(next_locale));
        }
        write_atomic(config_path, &document)?;
        Ok(true)
    })
}

pub fn active_profile(config: &Value) -> Option<&Map<String, Value>> {
    let root = config.as_object()?;
    let Some(configs) = root.get("configs").and_then(Value::as_object) else {
        return Some(root);
    };
    let current = root
        .get("current_profile")
        .and_then(Value::as_str)
        .unwrap_or("Default");
    if let Some(profile) = configs.get(current).and_then(Value::as_object) {
        return Some(profile);
    }
    if let Some(default_profile) = configs.get("Default").and_then(Value::as_object) {
        return Some(default_profile);
    }
    configs.values().find_map(Value::as_object)
}

fn parse_port(value: &Value) -> Option<u16> {
    let raw = match value {
        Value::Number(num) => num.as_f64(),
        Value::String(text) => text.trim().parse::<f64>().ok(),
        _ => None,
    }?;
    if !raw.is_finite() {
        return None;
    }
    let truncated = raw.trunc();
    if truncated <= 0.0 || truncated > u16::MAX as f64 {
        return None;
    }
    Some(truncated as u16)
}

pub fn resolve_single_port_from_config_data(config_data: &Value) -> u16 {
    active_profile(config_data).and_then(|p| p.get("general")).and_then(Value::as_object)
        .map(primary_port).unwrap_or(DEFAULT_GSM_SINGLE_PORT)
}

pub fn primary_port(general: &Map<String, Value>) -> u16 {
    general.get("single_port").or_else(|| general.get("texthooker_port"))
        .and_then(parse_port)
        .filter(|&port| port != 55000)
        .unwrap_or(DEFAULT_GSM_SINGLE_PORT)
}

fn migrate_ports(root: &mut Value) -> bool {
    fn migrate(profile: &mut Value) -> bool {
        let Some(general) = profile.get_mut("general").and_then(Value::as_object_mut) else { return false };
        if !general.contains_key("texthooker_port") && general.get("single_port").and_then(parse_port) != Some(55000) {
            return false;
        }
        let port = primary_port(general);
        general.insert("single_port".into(), json!(port));
        general.remove("texthooker_port");
        true
    }
    if let Some(profiles) = root.get_mut("configs").and_then(Value::as_object_mut) {
        let mut changed = false;
        for profile in profiles.values_mut() {
            changed |= migrate(profile);
        }
        changed
    } else {
        migrate(root)
    }
}

pub fn migrate_texthooker_ports(path: &Path) -> Result<()> {
    if migrate_ports(&mut read_object(path)?) {
        with_lock(path, || {
            let mut latest = read_object(path)?;
            if migrate_ports(&mut latest) { write_atomic(path, &latest)?; }
            Ok(())
        })?;
    }
    Ok(())
}

pub fn get_configured_single_port(config_path: &Path) -> u16 {
    match read_object(config_path) {
        Ok(data) => resolve_single_port_from_config_data(&data),
        Err(_) => DEFAULT_GSM_SINGLE_PORT,
    }
}

pub fn gsm_backend_url(config_path: &Path, route_path: &str) -> String {
    format!("http://localhost:{}{}", get_configured_single_port(config_path), route_path)
}

// Same accepted values as CommonLanguages in the mining profile schema.
pub fn learning_languages() -> impl Iterator<Item = &'static str> {
    const CODES: &str = "af ak am apd ar arq ary arz as azb be bg bgc bho bm bn bo brx bs ca ceb cnr crs cs ctg cy da \
        dcc de doi dz ee el en es et eu fa fi fj fo fr ga gan gd gl gu ha hak he hi hns hr ht hu hy \
        id ig is it ja jam jv ka kea kg kk kl km kmr kn ko kok ks lb ln lo lt lua lv mad mag mai mfe \
        mg mi min mk ml mn mni mr mt my nan ne nl no nr or pap pbu pcm pl pnb ps pt ro ru rw sat sd \
        si sk skr sl sm sn so sq sr ss st su sv sw syl ta te th ti tl tn to ts twi ug uk ur uz ve vi \
        wo wuu xh yo yue zh zu";
    CODES.split_ascii_whitespace()
}

pub fn is_learning_language(code: &str) -> bool {
    learning_languages().any(|entry| entry == code)
}

pub fn save_target_language(path: &Path, language: &str) -> Result<()> {
    if !is_learning_language(language) {
        return Err("Unsupported learning language.".into());
    }
    crate::mining_scopes::update(path, |doc| {
        if !path.try_exists().map_err(|e| e.to_string())? {
            *doc = json!({"current_profile":"Default","configs":{"Default":{}}});
        }
        let profile = if doc.get("configs").is_some() || doc.get("current_profile").is_some() {
            let current = doc["current_profile"].as_str().unwrap_or("Default").to_owned();
            let profiles = doc["configs"].as_object_mut().ok_or("Invalid profile collection")?;
            let name = if profiles.contains_key(&current) { current.as_str() } else { "Default" };
            profiles.get_mut(name).ok_or("No active profile found")?
        } else {
            // Profile-less files keep their original shape until the backend migrates them.
            doc
        };
        let profile = profile.as_object_mut().ok_or("Invalid active profile")?;
        let general = profile.entry("general").or_insert_with(|| json!({}));
        let fields = general.as_object_mut().ok_or("Invalid general settings")?;
        fields.insert("target_language".into(), json!(language));
        Ok(())
    })
}

pub fn get_configured_target_language(config_path: &Path) -> String {
    let Ok(config) = read_object(config_path) else {
        return "ja".into();
    };
    target_language_from_config(&config)
}

pub fn target_language_from_config(config: &Value) -> String {
    active_profile(config)
        .and_then(|profile| profile.get("general"))
        .and_then(|general| general.get("target_language"))
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "ja".into())
}

pub fn dictionary_edition(document: &Value) -> &'static str {
    let value = document["experimental"]["tokenization_sudachi_dictionary"]
        .as_str()
        .unwrap_or("")
        .trim();
    if value.eq_ignore_ascii_case("full") {
        "full"
    } else if value.eq_ignore_ascii_case("core") {
        "core"
    } else {
        DEFAULT_SUDACHI_DICTIONARY
    }
}

pub fn get_legacy_notification_features(config_path: &Path) -> Value {
    let Ok(config) = read_object(config_path) else {
        return json!({});
    };
    active_profile(&config)
        .and_then(|profile| profile.get("features"))
        .filter(|v| v.is_object())
        .cloned()
        .unwrap_or_else(|| json!({}))
}

pub fn resolve_gsm_profiles_from_config_data(config_data: &Value) -> Value {
    let Some(configs) = config_data.get("configs").and_then(Value::as_object) else {
        return json!({
            "profiles": [],
            "currentProfile": "",
            "profileScenes": {},
        });
    };
    let profiles: Vec<String> = configs.keys().cloned().collect();
    let current_profile = config_data
        .get("current_profile")
        .and_then(Value::as_str)
        .filter(|candidate| profiles.iter().any(|p| p == candidate))
        .map(ToOwned::to_owned)
        .or_else(|| profiles.first().cloned())
        .unwrap_or_default();

    let mut profile_scenes = Map::new();
    for (name, profile_data) in configs {
        let scenes = profile_data
            .get("scenes")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| item.as_str().map(|s| Value::String(s.to_owned())))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        profile_scenes.insert(name.clone(), Value::Array(scenes));
    }

    json!({
        "profiles": profiles,
        "currentProfile": current_profile,
        "profileScenes": profile_scenes,
    })
}

pub fn get_gsm_profile_names(config_path: &Path) -> Value {
    match read_object(config_path) {
        Ok(data) => resolve_gsm_profiles_from_config_data(&data),
        Err(_) => json!({
            "profiles": [],
            "currentProfile": "",
            "profileScenes": {},
        }),
    }
}

pub fn clamp_backup_retention(value: f64) -> i64 {
    if !value.is_finite() {
        return 2;
    }
    (value.trunc() as i64).clamp(1, 1000)
}

fn read_bool(doc: &Value, key: &str, default: bool) -> bool {
    doc.get(key).and_then(Value::as_bool).unwrap_or(default)
}

fn read_string<'a>(doc: &'a Value, key: &str, default: &'a str) -> String {
    doc.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(default)
        .to_owned()
}

/// Loads desktop settings and applies the one-time v2 tab visibility migration.
pub fn desktop_preferences_snapshot(preferences: &Preferences) -> Result<Value> {
    with_lock(&preferences.file, || {
        let mut doc = preferences.snapshot()?;
        if doc["visibleTabsVersion"].as_u64().unwrap_or(1) < 2 {
            if let Some(tabs) = doc.get_mut("visibleTabs").and_then(Value::as_array_mut) {
                if !tabs.iter().any(|tab| tab == "speech") {
                    tabs.push(json!("speech"));
                }
            }
            doc["visibleTabsVersion"] = json!(2);
            write_atomic(&preferences.file, &doc)?;
        }
        Ok(doc)
    })
}

pub fn normalize_window_close_action(value: &str) -> Option<&'static str> {
    match value {
        "ask" => Some("ask"),
        "tray" => Some("tray"),
        "quit" => Some("quit"),
        _ => None,
    }
}

pub fn resolve_window_close_action(doc: &Value) -> &'static str {
    if let Some(action) = doc
        .get("windowCloseAction")
        .and_then(Value::as_str)
        .and_then(normalize_window_close_action)
    {
        return action;
    }
    if read_bool(doc, "quitOnWindowClose", false) {
        "quit"
    } else {
        "ask"
    }
}

/// Builds the full `settings.getSettings` payload matching Electron `ui/settings.ts`.
pub fn desktop_settings_snapshot(preferences: &Preferences, gsm_config_path: &Path) -> Result<Value> {
    let doc = desktop_preferences_snapshot(preferences)?;
    let visible_tabs = doc
        .get("visibleTabs")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_else(|| vec![json!("speech"), json!("launcher"), json!("stats"), json!("console")]);

    let retention = doc
        .get("databaseBackupRetentionCount")
        .and_then(|v| {
            v.as_f64()
                .or_else(|| v.as_str().and_then(|s| s.parse::<f64>().ok()))
        })
        .map(clamp_backup_retention)
        .unwrap_or(2);

    let setup_wizard_version = doc
        .get("setupWizardVersion")
        .and_then(Value::as_i64)
        .unwrap_or(0);

    let console_mode = match doc.get("consoleMode").and_then(Value::as_str) {
        Some("advanced") => "advanced",
        _ => "simple",
    };
    let ui_mode = match doc.get("uiMode").and_then(Value::as_str) {
        Some("advanced") => "advanced",
        _ => "basic",
    };
    let window_close_action = resolve_window_close_action(&doc);

    Ok(json!({
        "autoUpdateGSMApp": read_bool(&doc, "autoUpdateGSMApp", false),
        "autoUpdateElectron": read_bool(&doc, "autoUpdateElectron", false),
        "pullPreReleases": read_bool(&doc, "pullPreReleases", false),
        "startConsoleMinimized": read_bool(&doc, "startConsoleMinimized", false),
        "customPythonPackage": doc.get("customPythonPackage").and_then(Value::as_str).unwrap_or("GameSentenceMiner"),
        "runOverlayOnStartup": read_bool(&doc, "runOverlayOnStartup", false),
        "runOverlayWithActiveGame": read_bool(&doc, "runOverlayWithActiveGame", false),
        "windowCloseAction": window_close_action,
        "quitOnWindowClose": window_close_action == "quit",
        "textCaptureWizardEnabled": read_bool(&doc, "textCaptureWizardEnabled", true),
        "visibleTabs": visible_tabs,
        "statsEndpoint": read_string(&doc, "statsEndpoint", "overview"),
        "statsView": match doc.get("statsView").and_then(Value::as_str) {
            Some("webapp") => "webapp",
            _ => "native",
        },
        "databaseBackupEnabled": doc.get("databaseBackupEnabled").and_then(Value::as_bool).unwrap_or(true),
        "databaseBackupDirectory": doc.get("databaseBackupDirectory").and_then(Value::as_str).unwrap_or("").trim(),
        "databaseBackupRetentionCount": retention,
        "singlePort": get_configured_single_port(gsm_config_path),
        "iconStyle": read_string(&doc, "iconStyle", "gsm"),
        "locale": doc.get("locale").and_then(Value::as_str).unwrap_or("en"),
        "theme": read_string(&doc, "theme", "gsm-dark"),
        "showTitlebarThemeButton": read_bool(&doc, "showTitlebarThemeButton", true),
        "seasonalEffectsDisabled": read_bool(&doc, "seasonalEffectsDisabled", false),
        "consoleMode": console_mode,
        "setupWizardVersion": setup_wizard_version,
        "uiMode": ui_mode,
        "hasCompletedSetup": read_bool(&doc, "hasCompletedSetup", false),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn retires_the_old_listener_in_every_saved_profile() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("config.json");
        migrate_texthooker_ports(&path).unwrap();
        assert!(!path.exists());
        let profiles = json!({"current_profile":"modern","configs":{
            "old":{"general":{"texthooker_port":"55000","unknown":true}},
            "migrated":{"general":{"single_port":"55000","texthooker_port":9999}},
            "custom":{"general":{"texthooker_port":6002}},
            "modern":{"general":{"single_port":8123,"texthooker_port":55000}}
        }});
        write_atomic(&path, &profiles).unwrap();
        migrate_texthooker_ports(&path).unwrap();
        let mut saved = read_object(&path).unwrap();
        for (name, port) in [("old",7275),("migrated",7275),("custom",6002),("modern",8123)] {
            assert_eq!(saved["configs"][name]["general"]["single_port"], port);
            assert!(saved["configs"][name]["general"].get("texthooker_port").is_none());
        }
        assert_eq!(saved["configs"]["old"]["general"]["unknown"], true);
        assert!(!migrate_ports(&mut saved));
        let mut flat = json!({"general":{"texthooker_port":55000}});
        assert!(migrate_ports(&mut flat));
        assert_eq!(flat, json!({"general":{"single_port":7275}}));
    }

    #[test]
    fn resolves_single_port_profiles_and_target_language() {
        let dir = tempdir().unwrap();
        let config_path = dir.path().join("config.json");
        assert_eq!(get_configured_single_port(&config_path), 7275);
        for general in [json!({"texthooker_port": "55000"}), json!({"single_port":55000})] {
            assert_eq!(resolve_single_port_from_config_data(&json!({"general":general})),7275);
        }
        assert_eq!(get_configured_target_language(&config_path), "ja");

        fs::write(
            &config_path,
            "\u{FEFF}{\"current_profile\":\"JP\",\"configs\":{\"Default\":{\"general\":{\"single_port\":7275}},\"JP\":{\"general\":{\"single_port\":8181,\"target_language\":\" ZH \"},\"scenes\":[\"Scene A\"]}}}",
        )
        .unwrap();

        assert_eq!(get_configured_single_port(&config_path), 8181);
        assert_eq!(get_configured_target_language(&config_path), "zh");
        let profiles = get_gsm_profile_names(&config_path);
        assert_eq!(profiles["currentProfile"], json!("JP"));
        assert_eq!(profiles["profileScenes"]["JP"], json!(["Scene A"]));
    }

    #[test]
    fn saves_learning_language_in_new_legacy_and_named_profiles() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("config.json");
        save_target_language(&path, "ko").unwrap();
        assert_eq!(read_object(&path).unwrap()["configs"]["Default"]["general"]["target_language"], "ko");
        for (before, pointer) in [
            (json!({"general":{"other":3},"extra":4}), "/general/target_language"),
            (json!({"current_profile":"Game","configs":{"Game":{"general":{"other":3}},"Default":{"general":{"target_language":"ja"}}}}), "/configs/Game/general/target_language"),
        ] {
            write_atomic(&path, &before).unwrap();
            save_target_language(&path, "yue").unwrap();
            let mut expected = before;
            let section = expected.pointer_mut(pointer.rsplit_once('/').unwrap().0).unwrap();
            section["target_language"] = json!("yue");
            assert_eq!(read_object(&path).unwrap(), expected);
            assert!(save_target_language(&path, "invalid").is_err());
            assert_eq!(read_object(&path).unwrap(), expected);
        }
        let damaged = r#"{"general":[]}"#;
        fs::write(&path, damaged).unwrap();
        assert!(save_target_language(&path, "fr").is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), damaged);
    }

    #[test]
    fn syncs_python_locale_only_when_config_exists_and_value_differs() {
        let dir = tempdir().unwrap();
        let config_path = dir.path().join("config.json");
        assert!(!sync_python_display_locale("ja", &config_path).unwrap());

        fs::write(&config_path, r#"{"locale":"en_us","other":true}"#).unwrap();
        assert!(sync_python_display_locale("ja", &config_path).unwrap());
        assert!(!sync_python_display_locale("ja", &config_path).unwrap());

        let updated = read_object(&config_path).unwrap();
        assert_eq!(updated["locale"], json!("ja_jp"));
        assert_eq!(updated["other"], json!(true));
    }

    #[test]
    fn upgrades_saved_visible_tabs_once_and_preserves_later_opt_outs() {
        for (original, expected) in [
            (json!([]), json!(["speech"])),
            (json!(["stats", "custom"]), json!(["stats", "custom", "speech"])),
            (json!(["speech", "console"]), json!(["speech", "console"])),
        ] {
            let dir = tempdir().unwrap();
            let prefs = Preferences::new(dir.path());
            prefs.patch(&json!({"visibleTabs": original, "theme": "light"})).unwrap();
            let config_path = dir.path().join("config.json");
            let upgraded = desktop_settings_snapshot(&prefs, &config_path).unwrap();
            assert_eq!(upgraded["visibleTabs"], expected);
            assert_eq!(prefs.snapshot().unwrap(), json!({
                "visibleTabs": expected, "visibleTabsVersion": 2, "theme": "light"
            }));
            prefs.patch(&json!({"visibleTabs": []})).unwrap();
            let reopened = Preferences::new(dir.path());
            assert_eq!(desktop_settings_snapshot(&reopened, &config_path).unwrap()["visibleTabs"], json!([]));
        }
    }

    #[test]
    fn desktop_settings_snapshot_uses_electron_defaults_when_empty() {
        let dir = tempdir().unwrap();
        let prefs = Preferences::new(dir.path());
        let config_path = dir.path().join("config.json");
        let snap = desktop_settings_snapshot(&prefs, &config_path).unwrap();
        assert_eq!(snap["visibleTabs"], json!(["speech", "launcher", "stats", "console"]));
        assert_eq!(snap["singlePort"], json!(7275));
        assert_eq!(snap["locale"], json!("en"));
        assert_eq!(snap["theme"], json!("gsm-dark"));
        assert_eq!(snap["showTitlebarThemeButton"], json!(true));
        assert_eq!(snap["iconStyle"], json!("gsm"));
        assert_eq!(snap["databaseBackupEnabled"], json!(true));
        assert_eq!(snap["databaseBackupRetentionCount"], json!(2));
        assert_eq!(snap["textCaptureWizardEnabled"], json!(true));
        assert_eq!(snap["consoleMode"], json!("simple"));
        assert_eq!(snap["uiMode"], json!("basic"));
        assert_eq!(snap["windowCloseAction"], json!("ask"));
        assert_eq!(snap["quitOnWindowClose"], json!(false));
    }

    #[test]
    fn resolves_window_close_action_from_legacy_and_explicit_preferences() {
        assert_eq!(resolve_window_close_action(&json!({})), "ask");
        assert_eq!(
            resolve_window_close_action(&json!({"quitOnWindowClose": false})),
            "ask"
        );
        assert_eq!(
            resolve_window_close_action(&json!({"quitOnWindowClose": true})),
            "quit"
        );
        assert_eq!(
            resolve_window_close_action(&json!({"windowCloseAction": "tray", "quitOnWindowClose": true})),
            "tray"
        );
        assert_eq!(
            resolve_window_close_action(&json!({"windowCloseAction": "ask", "quitOnWindowClose": true})),
            "ask"
        );
        assert_eq!(
            resolve_window_close_action(&json!({"windowCloseAction": "quit", "quitOnWindowClose": false})),
            "quit"
        );
        assert_eq!(
            resolve_window_close_action(&json!({"windowCloseAction": "invalid", "quitOnWindowClose": true})),
            "quit"
        );
    }
}
