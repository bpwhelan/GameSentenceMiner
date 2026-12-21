//! Own the scope of mining settings. Existing consumers read fully resolved
//! profiles from config.json. Globals, inheritance and those projections commit
//! together under the same file lock.
use crate::{read_object, with_lock, write_atomic, Result, MINING_DEFAULTS};
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::Path, sync::LazyLock};

mod schema;
use schema::{
    available_options, editable, is_capture_recording_field, range, validate_value, Field, Scope,
    FIELDS,
};

const LAYERS: &str = "profile_layers";
/// Lowest stable frame rate for automatic static-screenshot capture across
/// OBS, native GPU/FFmpeg replay encoders, black-bar probing, frame selection,
/// and replay tail audio alignment.
pub const AUTO_STATIC_CAPTURE_FPS: u32 = 5;

pub fn capture_per_profile(doc: &Value) -> bool {
    doc.get("capture_settings_scope").and_then(Value::as_str) == Some("profile")
}

fn effective_scope(doc: &Value, key: &str, field: &Field) -> Scope {
    if field.scope == Scope::Shared && is_capture_recording_field(key) && capture_per_profile(doc) {
        Scope::Profile
    } else {
        field.scope
    }
}

pub fn animated_capture_fps(profile: &Value) -> Option<(u32, &'static str)> {
    let screenshot = &profile["screenshot"];
    let animated = screenshot["animated"] == true;
    let video = !animated
        && profile["anki"]["video"]["enabled"] != false
        && profile["anki"]["video"]["name"]
            .as_str()
            .is_some_and(|name| !name.trim().is_empty());
    if !animated && !video {
        return None;
    }
    let fps = screenshot["animated_settings"]["fps"]
        .as_u64()
        .unwrap_or(15)
        .clamp(1, 120) as u32;
    Some((fps, if animated { "animated" } else { "video" }))
}

pub fn effective_obs_fps(profile: &Value) -> u32 {
    let obs = &profile["obs"];
    let mode = obs["fps_mode"].as_str().unwrap_or("auto");
    if mode == "custom" {
        let fps = obs["recording_fps"].as_u64().unwrap_or(15).clamp(1, 120) as u32;
        if let Some((animated, "animated")) = animated_capture_fps(profile) {
            fps.max(animated)
        } else {
            fps
        }
    } else {
        animated_capture_fps(profile)
            .map_or(AUTO_STATIC_CAPTURE_FPS, |(fps, _)| fps)
            .clamp(1, 120)
    }
}

pub fn effective_native_capture_fps(profile: &Value) -> u32 {
    let capture = &profile["native_capture"];
    let obs = &profile["obs"];
    let mode = capture["fps_mode"].as_str().unwrap_or("auto");
    if mode == "custom" {
        let fps = capture["fps"]
            .as_u64()
            .or_else(|| obs["recording_fps"].as_u64())
            .unwrap_or(15)
            .clamp(1, 60) as u32;
        if let Some((animated, "animated")) = animated_capture_fps(profile) {
            fps.max(animated.min(60))
        } else {
            fps
        }
    } else {
        animated_capture_fps(profile)
            .map_or(AUTO_STATIC_CAPTURE_FPS, |(fps, _)| fps)
            .clamp(1, 60)
    }
}

fn get<'a>(root: &'a Value, path: &str) -> Option<&'a Value> {
    path.split('.').try_fold(root, |v, k| v.get(k))
}
fn set(root: &mut Value, path: &str, value: Value) -> Result<()> {
    let mut place = root;
    for part in path.split('.') {
        if place.is_null() {
            *place = json!({});
        }
        place = place
            .as_object_mut()
            .ok_or_else(|| format!("Invalid settings section for {path}"))?
            .entry(part)
            .or_insert(Value::Null);
    }
    *place = value;
    Ok(())
}
fn profiles(doc: &Value) -> Result<&serde_json::Map<String, Value>> {
    doc["configs"]
        .as_object()
        .ok_or_else(|| "Invalid mining profile collection".into())
}
fn current(doc: &Value) -> Result<&str> {
    doc["current_profile"]
        .as_str()
        .filter(|n| doc["configs"][*n].is_object())
        .ok_or_else(|| "Missing current profile".into())
}
pub fn parent<'a>(doc: &'a Value, name: &str) -> Option<&'a str> {
    doc[LAYERS]["scenes"][name]["parent"].as_str()
}

pub fn scene_id<'a>(doc: &'a Value, name: &str) -> Option<&'a str> {
    doc[LAYERS]["scenes"][name]["sceneId"]
        .as_str()
        .filter(|id| !id.is_empty())
}

#[cfg(feature = "profile-upgrade")]
pub(crate) fn prepare(doc: &mut Value, previous: &Value, file: &Path) -> Result<()> {
    if !doc[LAYERS].is_null() && doc[LAYERS]["version"] != 1 {
        return Err("Unsupported mining settings version".into());
    }
    let active = current(doc)?.to_owned();
    if doc[LAYERS].is_null() {
        // Legacy desktop consumers used the root overlay for every game.
        let overlay = doc["overlay"].clone();
        for entry in doc["configs"].as_object_mut().unwrap().values_mut() {
            for (k, v) in overlay.as_object().ok_or("Invalid overlay configuration")? {
                if MINING_DEFAULTS["overlay"].get(k).is_some() {
                    set(entry, &format!("overlay.{k}"), v.clone())?;
                }
            }
        }
    }
    let mut shared_values = doc[LAYERS]["global"]
        .as_object()
        .cloned()
        .unwrap_or_default();
    let per_profile = capture_per_profile(doc);
    let mut conflict = false;
    // The native recorder previously took its frame rate from the OBS settings.
    if !per_profile
        && !shared_values.contains_key("native_capture.fps")
        && previous["configs"][&active]["native_capture"]["fps"].is_null()
    {
        if let Some(fps) = shared_values
            .get("obs.recording_fps")
            .unwrap_or(&doc["configs"][&active]["obs"]["recording_fps"])
            .as_u64()
        {
            shared_values.insert("native_capture.fps".into(), json!(fps.clamp(1, 60)));
        }
    }
    for (key, field) in FIELDS
        .iter()
        .filter(|(k, f)| effective_scope(doc, k, f) == Scope::Shared)
    {
        if !shared_values.contains_key(key) {
            let chosen = get(&doc["configs"][&active], key).unwrap_or(&field.default);
            conflict |= profiles(doc)?
                .values()
                .any(|p| get(p, key).is_some_and(|v| v != chosen));
            shared_values.insert(key.clone(), chosen.clone());
        }
    }
    if conflict {
        // Retain the exact original document, including keys supplied by plugins.
        let mut backup = file.with_file_name("config.pre-scopes.json");
        if backup.try_exists().map_err(|e| e.to_string())? {
            backup =
                file.with_file_name(format!("config.pre-scopes-{}.json", uuid::Uuid::new_v4()));
        }
        write_atomic(&backup, previous)?;
        doc[LAYERS]["migrationBackup"] = json!(backup.file_name().unwrap().to_string_lossy());
        doc[LAYERS]["migrationProfile"] = json!(active);
    }
    doc[LAYERS]["version"] = json!(1);
    doc[LAYERS]["global"] = Value::Object(shared_values);
    if doc[LAYERS]["scenes"].is_null() {
        doc[LAYERS]["scenes"] = json!({});
    }
    // Older scene profiles could pin OBS settings, including in frozen copies.
    if let Some(scenes) = doc[LAYERS]["scenes"].as_object_mut() {
        for scene in scenes.values_mut() {
            if let Some(overrides) = scene.get_mut("overrides").and_then(Value::as_object_mut) {
                overrides.retain(|key, _| {
                    !((key.starts_with("obs.") || key.starts_with("native_capture."))
                        && FIELDS.get(key).is_some_and(|f| {
                            f.scope == Scope::Shared
                                && !(per_profile && is_capture_recording_field(key))
                        }))
                });
            }
        }
    }
    resolve(doc)
}

fn resolve(doc: &mut Value) -> Result<()> {
    let layers = &doc[LAYERS];
    if layers.is_null() {
        return Ok(());
    }
    if layers["version"] != 1 {
        return Err("Unsupported mining settings version".into());
    }
    let global = layers["global"]
        .as_object()
        .ok_or("Invalid global settings")?
        .clone();
    let scenes = layers["scenes"]
        .as_object()
        .ok_or("Invalid scene settings")?
        .clone();
    for (child, link) in &scenes {
        let base = link["parent"].as_str().ok_or("Missing base profile")?;
        let overrides = link["overrides"]
            .as_object()
            .ok_or("Invalid scene overrides")?;
        let configs = profiles(doc)?;
        if !configs.contains_key(child) || !configs.contains_key(base) || scenes.contains_key(base)
        {
            return Err(format!("Invalid base profile for {child}"));
        }
        let changes: Vec<_> = FIELDS
            .iter()
            .filter(|(k, f)| effective_scope(doc, k, f) == Scope::Profile)
            .filter_map(|(k, _)| {
                overrides
                    .get(k)
                    .or_else(|| get(&configs[base], k))
                    .map(|v| (k, v.clone()))
            })
            .collect();
        let entry = &mut doc["configs"][child];
        for (key, v) in changes {
            set(entry, key, v)?;
        }
    }
    let overlay = doc["overlay"].clone();
    let per_profile = capture_per_profile(doc);
    for p in doc["configs"]
        .as_object_mut()
        .ok_or("Invalid mining profiles")?
        .values_mut()
    {
        for (key, value) in &global {
            if FIELDS.get(key).is_some_and(|f| {
                f.scope == Scope::Shared && !(per_profile && is_capture_recording_field(key))
            }) {
                set(p, key, value.clone())?;
            }
        }
        for key in [
            "websocket_port",
            "monitor_to_capture",
            "monitor_to_capture_id",
            "monitor_to_capture_bounds",
        ] {
            if let Some(value) = overlay.get(key) {
                set(p, &format!("overlay.{key}"), value.clone())?;
            }
        }
    }
    let name = current(doc)?.to_owned();
    activate(doc, &name)?;
    Ok(())
}

pub fn activate(doc: &mut Value, name: &str) -> Result<()> {
    if !profiles(doc)?.contains_key(name) {
        return Err("Profile no longer exists".into());
    }
    doc["current_profile"] = json!(name);
    if doc[LAYERS].is_object() {
        doc["overlay"] = doc["configs"][name]["overlay"].clone();
    }
    Ok(())
}

/// Apply edits from an existing desktop control to the same layer as the editor.
pub fn update<T>(path: &Path, edit: impl FnOnce(&mut Value) -> Result<T>) -> Result<T> {
    with_lock(path, || {
        let before = read_object(path)?;
        let mut doc = before.clone();
        let result = edit(&mut doc)?;
        if doc != before {
            if doc[LAYERS].is_object() {
                // Older editors write the active overlay at the root.
                if before["current_profile"] == doc["current_profile"]
                    && before["overlay"] != doc["overlay"]
                {
                    let name = current(&doc)?.to_owned();
                    for (k, _) in FIELDS
                        .iter()
                        .filter(|(k, f)| k.starts_with("overlay.") && f.scope == Scope::Profile)
                    {
                        if let Some(v) = get(&doc, k)
                            .filter(|v| get(&before, k) != Some(*v))
                            .cloned()
                        {
                            set(&mut doc["configs"][&name], k, v)?;
                        }
                    }
                }
                let mut edits = Vec::new();
                for (name, p) in profiles(&doc)? {
                    let Some(old) = before["configs"].get(name) else {
                        continue;
                    };
                    for (key, field) in FIELDS.iter().filter(|(_, f)| f.scope != Scope::Root) {
                        if let Some(value) = get(p, key).filter(|v| get(old, key) != Some(*v)) {
                            edits.push((
                                name.clone(),
                                key,
                                effective_scope(&doc, key, field),
                                value.clone(),
                            ));
                        }
                    }
                }
                for (name, key, scope, value) in edits {
                    if scope == Scope::Shared {
                        doc[LAYERS]["global"][key] = value;
                    } else if parent(&doc, &name).is_some() {
                        doc[LAYERS]["scenes"][&name]["overrides"][key] = value;
                    }
                }
                resolve(&mut doc)?;
            }
            write_atomic(path, &doc)?;
        }
        Ok(result)
    })
}

#[derive(Clone, Copy, PartialEq)]
enum View {
    Scope,
    Mining,
    Obs,
    Capture,
}

impl View {
    fn from_request(request: &Value) -> Result<Self> {
        match request["view"].as_str() {
            None => Ok(Self::Scope),
            Some("mining") => Ok(Self::Mining),
            Some("obs") => Ok(Self::Obs),
            Some("capture") => Ok(Self::Capture),
            _ => Err("Unknown settings view".into()),
        }
    }

    fn includes(self, key: &str) -> bool {
        match self {
            Self::Scope => true,
            Self::Mining => ![
                "obs.",
                "native_capture.",
                "overlay.",
                "text_processing.",
                "advanced.cloud_sync_",
            ]
            .iter()
            .any(|prefix| key.starts_with(prefix)),
            Self::Obs => key.starts_with("obs."),
            Self::Capture => key.starts_with("obs.") || key.starts_with("native_capture."),
        }
    }

    fn capture_page(self) -> bool {
        matches!(self, Self::Obs | Self::Capture)
    }

    fn shows(self, scope: Scope, target: Option<&str>) -> bool {
        match scope {
            Scope::Profile => target.is_some(),
            _ => self != Self::Scope || target.is_none(),
        }
    }
}

fn snapshot(doc: &Value, target: Option<&str>, view: View) -> Result<Value> {
    let profiles = profiles(doc)?;
    if target.is_some_and(|n| !profiles.contains_key(n)) {
        return Err("Profile no longer exists".into());
    }
    let mut fields = Vec::new();
    for (key, f) in FIELDS.iter().filter(|(k, f)| {
        editable(k) && view.includes(k) && view.shows(effective_scope(doc, k, f), target)
    }) {
        let scope = effective_scope(doc, key, f);
        let value = match scope {
            Scope::Root => get(doc, key),
            Scope::Shared => doc[LAYERS]["global"].get(key),
            Scope::Profile => get(&profiles[target.unwrap()], key),
        }
        .unwrap_or(&f.default);
        let is_profile = scope == Scope::Profile;
        fields.push(json!({"path":key,"value":value,"global":!is_profile,"options":available_options(key,doc,value),"range":range(key),
            "baseValue":if is_profile { target.and_then(|n|parent(doc,n)).and_then(|n|get(&profiles[n],key)) } else { None },
            "pinned":is_profile && target.is_some_and(|n|doc[LAYERS]["scenes"][n]["overrides"].get(key).is_some())}));
    }
    if let Some(n) = target.filter(|n| view.includes("profiles.scenes") && parent(doc, n).is_none())
    {
        fields.push(json!({"path":"profiles.scenes","value":profiles[n]["scenes"],"options":[],"pinned":false}));
    }
    let choices: Vec<_> = profiles
        .iter()
        .map(|(n, p)| json!({"name":n,"parent":parent(doc,n),"scenes":p["scenes"]}))
        .collect();
    let active = current(doc)?;
    let fps_profile = if view.capture_page() {
        target.or(Some(active))
    } else {
        target
    };
    let (auto_capture_fps, auto_capture_reason) = match fps_profile.and_then(|n| profiles.get(n)) {
        Some(p) => match animated_capture_fps(p) {
            Some((fps, reason)) => (
                Some(if view == View::Capture {
                    fps.min(60)
                } else {
                    fps
                }),
                Some(reason),
            ),
            None => (Some(AUTO_STATIC_CAPTURE_FPS), Some("static")),
        },
        None => (None, None),
    };
    Ok(
        json!({"target":target,"active":active,"profiles":choices,"fields":fields,
        "captureSettingsScope":if capture_per_profile(doc) { "profile" } else { "global" },
        "sourceDefaults":if view == View::Mining { Some(&FIELDS["general.websocket_sources"].default) } else { None },
        "ankiFields":if view == View::Mining { target.and_then(|n|get(&profiles[n],"anki.available_fields")) } else { None },
        "animatedLockFps":fps_profile.and_then(|n| {
            (get(&profiles[n], "screenshot.animated").and_then(Value::as_bool) == Some(true))
                .then(|| get(&profiles[n], "screenshot.animated_settings.fps").and_then(Value::as_u64))
                .flatten()
        }),
        "autoCaptureFps":auto_capture_fps,
        "autoCaptureReason":auto_capture_reason,
        "migrationBackup":doc[LAYERS]["migrationBackup"],"migrationProfile":doc[LAYERS]["migrationProfile"]}),
    )
}

/// Launcher profile pickers choose the base group even when a game has overrides.
pub fn base_profiles(path: &Path) -> Result<Value> {
    let doc = read_object(path)?;
    let mut groups = BTreeMap::<String, Vec<String>>::new();
    for (name, profile) in profiles(&doc)? {
        let scenes = groups
            .entry(parent(&doc, name).unwrap_or(name).to_owned())
            .or_default();
        for scene in profile["scenes"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            if !scenes.iter().any(|s| s == scene) {
                scenes.push(scene.to_owned());
            }
        }
    }
    let name = current(&doc)?;
    Ok(
        json!({"profiles":groups.keys().collect::<Vec<_>>(),"profileScenes":groups,"currentProfile":parent(&doc,name).unwrap_or(name)}),
    )
}

pub fn relate_scene(path: &Path, scene: &str, base: &str, create: bool) -> Result<()> {
    update(path, |doc| {
        if parent(doc, base).is_some() {
            return Err("Choose a base profile for this scene".into());
        }
        let game = profiles(doc)?
            .iter()
            .find(|(n, p)| {
                parent(doc, n).is_some()
                    && p["scenes"]
                        .as_array()
                        .is_some_and(|s| s.iter().any(|v| v == scene))
            })
            .map(|(n, _)| n.clone());
        if !profiles(doc)?.contains_key(base) {
            if !create {
                return Err("Profile no longer exists".into());
            }
            let mut next = profiles(doc)?
                .get("Default")
                .ok_or("Default profile is missing")?
                .clone();
            next["name"] = json!(base);
            next["scenes"] = json!([]);
            doc["configs"][base] = next;
        }
        for (n, p) in doc["configs"].as_object_mut().unwrap() {
            if game.as_ref() == Some(n) {
                continue;
            }
            let mut scenes = p["scenes"].as_array().cloned().unwrap_or_default();
            scenes.retain(|s| s.as_str().is_none_or(|s| s.trim() != scene));
            if n == base {
                scenes.push(json!(scene));
            }
            p["scenes"] = json!(scenes);
        }
        if let Some(n) = game {
            doc[LAYERS]["scenes"][n]["parent"] = json!(base);
        }
        Ok(())
    })
}

pub fn read(path: &Path, request: &Value) -> Result<Value> {
    let doc = read_object(path)?;
    if doc[LAYERS]["version"] != 1 {
        return Err("Mining settings have not been prepared".into());
    }
    let view = View::from_request(request)?;
    let target = if view.capture_page() {
        if capture_per_profile(&doc) {
            request["target"].as_str().or(Some(current(&doc)?))
        } else {
            None
        }
    } else if request.get("target").is_none() {
        Some(current(&doc)?)
    } else {
        request["target"].as_str()
    };
    snapshot(&doc, target, view)
}

fn edit_fields(doc: &mut Value, target: Option<&str>, changes: &Value, view: View) -> Result<()> {
    for change in changes.as_array().ok_or("Missing settings changes")? {
        let key = change["path"].as_str().ok_or("Missing setting path")?;
        if !view.includes(key) {
            return Err("Setting belongs to a different view".into());
        }
        if key == "profiles.scenes" {
            let name = target
                .filter(|n| parent(doc, n).is_none())
                .ok_or("Choose a base profile")?;
            if change.get("before") != doc["configs"][name].get("scenes") {
                return Err("Scene bindings changed while editing".into());
            }
            let mut scenes = Vec::new();
            for scene in change["value"]
                .as_array()
                .ok_or("Expected a list of scenes")?
            {
                let name = scene.as_str().ok_or("Invalid OBS scene name")?.trim();
                if !name.is_empty() && !scenes.contains(&name) {
                    scenes.push(name);
                }
            }
            doc["configs"][name]["scenes"] = json!(scenes);
            continue;
        }
        let field = FIELDS
            .get(key)
            .filter(|f| editable(key) && view.shows(effective_scope(doc, key, f), target))
            .ok_or("Setting belongs to a different scope")?;
        let scope = effective_scope(doc, key, field);
        let link = target.filter(|n| scope == Scope::Profile && parent(doc, n).is_some());
        let pinned = link.is_some_and(|n| doc[LAYERS]["scenes"][n]["overrides"].get(key).is_some());
        let old = match scope {
            Scope::Root => get(doc, key),
            Scope::Shared => doc[LAYERS]["global"].get(key),
            Scope::Profile => get(&doc["configs"][target.unwrap()], key),
        }
        .unwrap_or(&field.default);
        // The webview sends whole-valued floats such as 0.0 back as JSON integers.
        let unchanged = change.get("before").is_some_and(|before| {
            old == before || (old.is_f64() && old.as_f64() == before.as_f64())
        });
        if !unchanged || change["pinned"].as_bool() != Some(pinned) {
            return Err(format!("Setting changed while editing: {key}"));
        }
        if change["inherit"] == true {
            let child = link.ok_or("Only scene settings inherit")?;
            doc[LAYERS]["scenes"][child]["overrides"]
                .as_object_mut()
                .ok_or("Invalid overrides")?
                .remove(key);
            continue;
        }
        let v = change.get("value").ok_or("Missing setting value")?;
        validate_value(key, v, &field.default)?;
        match (scope, link) {
            (Scope::Root, _) => set(doc, key, v.clone())?,
            (Scope::Shared, _) => {
                doc[LAYERS]["global"][key] = v.clone();
            }
            (_, Some(child)) => {
                doc[LAYERS]["scenes"][child]["overrides"][key] = v.clone();
            }
            _ => set(&mut doc["configs"][target.unwrap()], key, v.clone())?,
        }
    }
    Ok(())
}

pub fn apply(path: &Path, req: &Value) -> Result<Value> {
    with_lock(path, || {
        let mut doc = read_object(path)?;
        if doc[LAYERS]["version"] != 1 {
            return Err("Mining settings have not been prepared".into());
        }
        let view = View::from_request(req)?;
        if view.capture_page() && !matches!(req["op"].as_str(), Some("edit" | "setCaptureScope")) {
            return Err("Expected a capture settings edit".into());
        }
        let per_profile = capture_per_profile(&doc);
        let mut target: Option<String> = if view.capture_page() {
            if per_profile {
                req["target"]
                    .as_str()
                    .map(str::to_owned)
                    .or_else(|| current(&doc).ok().map(str::to_owned))
            } else {
                None
            }
        } else {
            req["target"].as_str().map(str::to_owned)
        };
        if target
            .as_deref()
            .is_some_and(|n| !doc["configs"][n].is_object())
        {
            return Err("Profile no longer exists".into());
        }
        let requested_name = || {
            req["name"]
                .as_str()
                .map(str::trim)
                .filter(|n| !n.is_empty() && !n.chars().any(char::is_control))
                .ok_or("Enter a name")
        };
        match req["op"].as_str() {
            Some("setCaptureScope") => {
                let scope = req["scope"].as_str().ok_or("Missing capture scope")?;
                if !matches!(scope, "global" | "profile") {
                    return Err("Invalid capture scope".into());
                }
                let next_per_profile = scope == "profile";
                if per_profile && !next_per_profile {
                    let source_name = req["target"]
                        .as_str()
                        .filter(|n| doc["configs"][*n].is_object())
                        .unwrap_or(current(&doc)?)
                        .to_owned();
                    for (key, field) in FIELDS.iter().filter(|(k, _)| is_capture_recording_field(k))
                    {
                        let val = get(&doc["configs"][&source_name], key)
                            .unwrap_or(&field.default)
                            .clone();
                        doc[LAYERS]["global"][key] = val;
                    }
                    if let Some(scenes) = doc[LAYERS]["scenes"].as_object_mut() {
                        for scene in scenes.values_mut() {
                            if let Some(overrides) =
                                scene.get_mut("overrides").and_then(Value::as_object_mut)
                            {
                                overrides.retain(|k, _| !is_capture_recording_field(k));
                            }
                        }
                    }
                }
                doc["capture_settings_scope"] = json!(scope);
                resolve(&mut doc)?;
                let next_target = if next_per_profile {
                    req["target"]
                        .as_str()
                        .filter(|n| doc["configs"][*n].is_object())
                        .or_else(|| current(&doc).ok())
                } else {
                    None
                };
                let result = snapshot(&doc, next_target, view)?;
                write_atomic(path, &doc)?;
                return Ok(result);
            }
            Some(op @ ("createProfile" | "createScene")) => {
                let base = req["base"]
                    .as_str()
                    .filter(|n| doc["configs"][*n].is_object() && parent(&doc, n).is_none())
                    .ok_or("Choose a base profile")?;
                let name = requested_name()?;
                let scene = op == "createScene";
                let scene_id = req["sceneId"].as_str().filter(|id| !id.is_empty());
                let mut id = name.to_owned();
                if scene {
                    if doc[LAYERS]["scenes"]
                        .as_object()
                        .ok_or("Invalid scene collection")?
                        .keys()
                        .any(|n| match (self::scene_id(&doc, n), scene_id) {
                            (Some(a), Some(b)) => a == b,
                            _ => doc["configs"][n]["scenes"]
                                .as_array()
                                .is_some_and(|ss| ss.iter().any(|s| s == name)),
                        })
                    {
                        return Err("Scene already has settings".into());
                    }
                    if profiles(&doc)?.contains_key(name) {
                        id = format!("{name} ({base})");
                    }
                }
                if profiles(&doc)?.contains_key(&id) {
                    return Err("Name already in use".into());
                }
                let mut entry = doc["configs"][base].clone();
                entry["name"] = json!(id);
                entry["scenes"] = if scene { json!([name]) } else { json!([]) };
                if scene {
                    let mut overrides = serde_json::Map::new();
                    if req["follow"].as_bool() == Some(false) {
                        for (k, _) in FIELDS
                            .iter()
                            .filter(|(k, f)| effective_scope(&doc, k, f) == Scope::Profile)
                        {
                            if let Some(v) = get(&entry, k) {
                                overrides.insert(k.clone(), v.clone());
                            }
                        }
                    }
                    doc[LAYERS]["scenes"][&id] =
                        json!({"parent":base,"overrides":overrides,"sceneId":scene_id});
                }
                doc["configs"][&id] = entry;
                resolve(&mut doc)?;
                let result = snapshot(&doc, Some(&id), view)?;
                write_atomic(path, &doc)?;
                return Ok(result);
            }
            Some("edit") => edit_fields(&mut doc, target.as_deref(), &req["changes"], view)?,
            Some("rename") => {
                let old = target.as_deref().ok_or("Choose a profile")?;
                if old == "Default" {
                    return Err("Keep the default profile name".into());
                }
                let name = requested_name()?;
                if profiles(&doc)?.contains_key(name) {
                    return Err("Name already in use".into());
                }
                let configs = doc["configs"].as_object_mut().unwrap();
                let mut profile = configs.remove(old).unwrap();
                profile["name"] = json!(name);
                configs.insert(name.to_owned(), profile);
                let scenes = doc[LAYERS]["scenes"]
                    .as_object_mut()
                    .ok_or("Invalid scene collection")?;
                if let Some(binding) = scenes.remove(old) {
                    scenes.insert(name.to_owned(), binding);
                }
                for binding in scenes.values_mut().filter(|link| link["parent"] == old) {
                    binding["parent"] = json!(name);
                }
                if doc["current_profile"] == old {
                    doc["current_profile"] = json!(name);
                }
                target = Some(name.to_owned());
            }
            Some("delete") => {
                let name = target.as_deref().ok_or("Choose a profile")?;
                if name == "Default"
                    || profiles(&doc)?.len() == 1
                    || profiles(&doc)?
                        .keys()
                        .any(|n| parent(&doc, n) == Some(name))
                {
                    return Err("Keep the default profile and profiles with linked scenes".into());
                }
                let fallback = parent(&doc, name).unwrap_or("Default").to_owned();
                doc["configs"].as_object_mut().unwrap().remove(name);
                doc[LAYERS]["scenes"].as_object_mut().unwrap().remove(name);
                if doc["current_profile"] == name {
                    let next = if profiles(&doc)?.contains_key(&fallback) {
                        &fallback
                    } else {
                        profiles(&doc)?.keys().next().unwrap()
                    };
                    doc["current_profile"] = json!(next);
                }
                target = None;
            }
            _ => return Err("Unknown mining settings action".into()),
        }
        resolve(&mut doc)?;
        let result = snapshot(&doc, target.as_deref(), view)?;
        write_atomic(path, &doc)?;
        Ok(result)
    })
}
