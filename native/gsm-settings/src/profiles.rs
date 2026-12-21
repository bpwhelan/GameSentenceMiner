use crate::{read_object, read_object_cached, with_lock, write_atomic, Result};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex, OnceLock},
};

fn normalized_cache() -> &'static Mutex<HashMap<PathBuf, (Arc<Value>, Arc<Value>)>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, (Arc<Value>, Arc<Value>)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub struct Profiles {
    pub file: PathBuf,
}
impl Profiles {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self {
            file: root.into().join("texthook/profiles.json"),
        }
    }
    fn list_cached(&self) -> Result<Arc<Value>> {
        let raw = read_object_cached(&self.file)?;
        {
            let guard = normalized_cache().lock().unwrap_or_else(|p| p.into_inner());
            if let Some((cached_raw, cached_norm)) = guard.get(&self.file) {
                if Arc::ptr_eq(cached_raw, &raw) {
                    return Ok(Arc::clone(cached_norm));
                }
            }
        }
        let norm = Arc::new(normalized(&raw));
        let mut guard = normalized_cache().lock().unwrap_or_else(|p| p.into_inner());
        if guard.len() >= 32 {
            guard.clear();
        }
        guard.insert(self.file.clone(), (raw, Arc::clone(&norm)));
        Ok(norm)
    }
    pub fn list(&self) -> Result<Value> {
        Ok((*self.list_cached()?).clone())
    }
    pub fn get(&self, exe: &str, scene: Option<&str>) -> Result<Value> {
        let all = self.list_cached()?;
        Ok(Self::lookup(&all, exe, scene).clone())
    }
    /// Look up a profile in a normalized snapshot returned by `list`.
    pub fn lookup<'a>(all: &'a Value, exe: &str, scene: Option<&str>) -> &'a Value {
        all.get(key(exe, scene))
            .unwrap_or_else(|| &all[key(exe, None)])
    }
    pub fn upsert(&self, patch: Value) -> Result<Value> {
        let exe = patch["exeName"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .ok_or("Missing profile executable")?;
        let target = key(exe, patch["sceneId"].as_str());
        with_lock(&self.file, || {
            let mut all = read_object(&self.file)?;
            let map = all.as_object_mut().unwrap();
            // Preserve legacy key spelling and all fields not changed by this edit.
            let existing = map
                .keys()
                .find(|k| k.to_lowercase() == target)
                .cloned()
                .unwrap_or(target);
            let mut value = map
                .get(&existing)
                .filter(|v| v.is_object())
                .cloned()
                .unwrap_or(json!({}));
            migrate_combined_hook(&mut value);
            for (key, field) in patch.as_object().ok_or("Expected profile object")? {
                value[key] = field.clone();
            }
            value["exeName"] = json!(exe.trim().to_lowercase());
            value["flushDelayMs"] = json!(delay(&value["flushDelayMs"]));
            value["lastUsed"] = json!(now());
            map.insert(existing, value.clone());
            write_atomic(&self.file, &all)?;
            Ok(normalize(&value).unwrap())
        })
    }
    pub fn delete(&self, exe: &str, scene: Option<&str>) -> Result<()> {
        let target = key(exe, scene);
        with_lock(&self.file, || {
            let mut all = read_object(&self.file)?;
            all.as_object_mut()
                .unwrap()
                .retain(|k, _| k.to_lowercase() != target);
            write_atomic(&self.file, &all)
        })
    }
}
fn key(exe: &str, scene: Option<&str>) -> String {
    match scene.map(str::trim).filter(|s| !s.is_empty()) {
        Some(scene) => format!("scene:{}", scene.to_lowercase()),
        None => exe.trim().to_lowercase(),
    }
}
pub fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn delay(value: &Value) -> u64 {
    value
        .as_f64()
        .or_else(|| value.as_str()?.parse().ok())
        .filter(|v| v.is_finite())
        .unwrap_or(100.0)
        .round()
        .clamp(0.0, 5000.0) as u64
}
fn normalized(all: &Value) -> Value {
    Value::Object(
        all.as_object()
            .unwrap()
            .iter()
            .filter_map(|(key, value)| normalize(value).map(|v| (key.to_lowercase(), v)))
            .collect(),
    )
}

fn migrate_combined_hook(profile: &mut Value) {
    if profile["engine"] != "combined" {
        return;
    }
    match profile["hookId"].as_str().and_then(|id| id.split_once(':')) {
        Some((engine @ ("luna" | "textractor"), id)) if !id.is_empty() => {
            let id = json!(id);
            profile["engine"] = json!(engine);
            profile["hookId"] = id;
        }
        _ => {
            profile["engine"] = json!("luna");
            profile["hookId"] = Value::Null;
            profile["hookFunction"] = Value::Null;
            profile["processorOverrides"] = Value::Null;
        }
    }
}

pub fn normalize(value: &Value) -> Option<Value> {
    let exe = value["exeName"].as_str()?.trim();
    if exe.is_empty() {
        return None;
    }
    let mut result = value.clone();
    migrate_combined_hook(&mut result);
    result["exeName"] = json!(exe.to_lowercase());
    let engine = match result["engine"].as_str() {
        Some("agent") => "agent",
        Some("textractor") => "textractor",
        Some("mages") => "mages",
        _ => "luna",
    };
    result["engine"] = json!(engine);
    result["autoHook"] = json!(value["autoHook"] != false);
    result["flushDelayMs"] = json!(delay(&value["flushDelayMs"]));
    result["adaptiveFlushDelay"] = json!(value["adaptiveFlushDelay"] != false);
    for field in [
        "hookId",
        "hookFunction",
        "manualHookCode",
        "agentScriptPath",
    ] {
        result[field] = result[field]
            .as_str()
            .map(|s| {
                json!(if matches!(field, "manualHookCode" | "agentScriptPath") {
                    s.trim()
                } else {
                    s
                })
            })
            .unwrap_or(Value::Null);
    }
    result["agentDetached"] = json!(engine == "agent" && value["agentDetached"] != false);
    result["copyToClipboard"] = json!(value["copyToClipboard"] == true);
    result["lastUsed"] = value["lastUsed"]
        .as_u64()
        .map_or(json!(now()), |v| json!(v));
    Some(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retired_combined_profiles_keep_the_selected_engine_and_hook() {
        let root = tempfile::tempdir().unwrap();
        let profiles = Profiles::new(root.path());
        for engine in ["textractor", "luna"] {
            let exe = format!("{engine}.exe");
            let saved = profiles.upsert(json!({
                "exeName":exe, "engine":"combined", "hookId":format!("{engine}:43"),
                "hookFunction":"Dialogue", "processorOverrides":{"remove_numbers":false}
            })).unwrap();
            let updated = profiles.upsert(json!({"exeName":exe,"flushDelayMs":225})).unwrap();
            for profile in [saved, updated, profiles.get(&exe, None).unwrap()] {
                assert_eq!(profile["engine"], engine);
                assert_eq!(profile["hookId"], "43");
                assert_eq!(profile["hookFunction"], "Dialogue");
                assert_eq!(profile["processorOverrides"]["remove_numbers"], false);
            }
        }
        let empty = normalize(&json!({"exeName":"game.exe","engine":"combined"})).unwrap();
        assert_eq!(empty["engine"], "luna");
        assert!(empty["hookId"].is_null());
    }

    #[test]
    fn scene_lookup_falls_back_to_legacy_executable_profile() {
        let dir = tempfile::tempdir().unwrap();
        let profiles = Profiles::new(dir.path());
        profiles
            .upsert(json!({"exeName":"Game.EXE", "engine":"agent", "agentScriptPath":"game.js"}))
            .unwrap();
        assert_eq!(
            profiles.get("GAME.exe", Some("new-scene")).unwrap()["agentScriptPath"],
            "game.js"
        );
        profiles.upsert(json!({"exeName":"game.exe", "sceneId":"New-Scene", "engine":"luna", "autoHook":false})).unwrap();
        let scene = profiles.get("game.exe", Some("NEW-SCENE")).unwrap();
        assert_eq!(scene["engine"], "luna");
        assert_eq!(scene["autoHook"], false);
    }
}
