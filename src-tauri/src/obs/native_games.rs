//! Project the active OBS collection into capture targets. Only recorder state is mode-specific.
use super::{config, scene_library::Collection, scenes, scenes::selector_parts, text};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::Path;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum MatchPriority {
    Title,
    Executable,
    Class,
}

impl MatchPriority {
    fn from_obs(settings: &Value) -> Option<Self> {
        match settings["priority"].as_i64()? {
            0 => Some(Self::Class),
            1 => Some(Self::Title),
            2 => Some(Self::Executable),
            _ => None,
        }
    }

    pub(super) fn supported(self, rule: &Value) -> bool {
        let field = match self {
            Self::Title => "title",
            Self::Executable => "app",
            Self::Class => "window_class",
        };
        rule["kind"] == "window" && !text(rule, field).is_empty()
    }
}

pub(super) fn load(paths: &config::Paths) -> Result<Value, String> {
    let cached = config::read_json(&paths.base.join("capture.json"))?;
    if cached.get("schema_version").is_some() && cached["schema_version"] != 1 {
        return Err("Unsupported native capture game library".into());
    }
    let mut collection = Collection::open(paths)?;
    // Carry games created by the separate experimental picker forward exactly once.
    if cached["shared_collection"] != true {
        let mut migrated = false;
        for old in cached["targets"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|t| t["collection"] == "Native capture")
        {
            let current = project(&collection.data);
            let old_rule = &old["match"];
            if current["targets"].as_array().unwrap().iter().any(|t| {
                t["id"] == old["id"]
                    || (t["match"].is_object()
                        && t["match"]["kind"] == old_rule["kind"]
                        && t["match"]["title"] == old_rule["title"]
                        && app_key(text(&t["match"], "app")) == app_key(text(old_rule, "app")))
            }) {
                continue;
            }
            let base = text(old, "name");
            if base.is_empty() {
                continue;
            }
            let mut name = base.to_owned();
            let mut n = 2;
            while collection.data["sources"]
                .as_array()
                .unwrap()
                .iter()
                .any(|s| s["name"] == name)
            {
                name = format!("{base} ({n})");
                n += 1;
            }
            let inputs = inputs_for(&name, &Value::Null, old_rule)?;
            let previous = collection.data["current_program_scene"].clone();
            let preview = collection.data["current_scene"].clone();
            collection.put(&name, text(old, "id"), &inputs, old_rule.clone())?;
            if old["id"] != cached["selected_target_id"] {
                collection.data["current_program_scene"] = previous;
                collection.data["current_scene"] = preview;
            }
            migrated = true;
        }
        if migrated {
            collection.save()?;
        }
    }
    let library = project(&collection.data);
    if library != cached {
        store(&paths.base, &library)?;
    }
    Ok(library)
}

pub(super) fn project(collection: &Value) -> Value {
    let mut targets = Vec::new();
    import(collection, &mut targets);
    // GetSceneList returns the frontend scene order in reverse.
    if let Some(order) = collection["scene_order"].as_array() {
        targets
            .sort_by_key(|s| std::cmp::Reverse(order.iter().position(|e| e["name"] == s["name"])));
    }
    let current = targets
        .iter()
        .find(|t| t["name"] == collection["current_program_scene"])
        .or_else(|| {
            targets
                .iter()
                .find(|t| t["name"] == collection["current_scene"])
        });
    json!({"schema_version":1,"shared_collection":true,"collection":collection["name"],
        "selected_target_id":current.map(|v| &v["id"]), "targets":targets})
}

pub(super) fn rule(source: &Value) -> Value {
    json!({"kind":source["kind"],"title":source["name"],"app":source["app"],"window_class":source["window_class"]})
}

// The worker catalog also includes presentation windows used for capturing pixels.
pub(super) fn is_game_source(source: &Value) -> bool {
    !crate::overlay_magpie::is_scaling_window_class(text(source, "window_class"))
}

fn windows_window_id(id: &str) -> Option<(u64, u32)> {
    let (handle, pid) = id.strip_prefix("windows:window:")?.split_once(':')?;
    let hwnd = u64::from_str_radix(handle.trim_start_matches("0x"), 16).ok()?;
    Some((hwnd, pid.parse().ok()?))
}

#[cfg(windows)]
pub(super) fn retained_window(previous: &Value) -> Option<Value> {
    use windows::Win32::{
        Foundation::HWND,
        UI::WindowsAndMessaging::{GetWindowLongW, IsIconic, IsWindowVisible, GWL_EXSTYLE},
    };

    // Enumeration can miss a live window while Windows animates its restore.
    // Verify the stored handle and owner, then match the current title as usual.
    let (id, pid) = windows_window_id(text(previous, "id"))?;
    let hwnd = HWND(usize::try_from(id).ok()? as *mut _);
    let minimized = unsafe { IsIconic(hwnd).as_bool() };
    let style = unsafe { GetWindowLongW(hwnd, GWL_EXSTYLE) } as u32;
    if !unsafe { IsWindowVisible(hwnd).as_bool() }
        || (!minimized && super::window_state::invisible_surface(hwnd, style))
    {
        return None;
    }
    let title = crate::process_probe::window_title_for_target(id, pid)?;
    let mut window = previous.clone();
    window["name"] = json!(title);
    window["on_screen"] = json!(!minimized);
    window["bounds"] = Value::Null;
    Some(window)
}

/// The shared Windows picker returns a decimal HWND/PID pair. Match both
/// against a fresh worker catalog so a recycled window cannot be selected.
pub(super) fn picker_source<'a>(id: &str, sources: &'a Value) -> Option<&'a Value> {
    let mut sources = sources.as_array()?.iter().filter(|s| is_game_source(s));
    if let Some(rest) = id.strip_prefix("window:") {
        let (hwnd, pid) = rest.split_once(':')?;
        let hwnd = hwnd.parse::<u64>().ok()?;
        let pid = pid.parse::<u32>().ok().filter(|p| *p != 0)?;
        return sources.find(|s| windows_window_id(text(s, "id")) == Some((hwnd, pid)));
    }
    sources.find(|s| s["id"] == id)
}

pub(super) fn inputs_for(
    name: &str,
    selection: &Value,
    rule: &Value,
) -> Result<Vec<Value>, String> {
    let value = text(selection, "value");
    if cfg!(windows) {
        if rule["kind"] != "window" {
            return Err("Native Windows capture requires a game window".into());
        }
        if !value.starts_with("windows:")
            && (selection["captureValues"]["window_capture"].is_string()
                || selection["captureValues"]["game_capture"].is_string())
        {
            return scenes::plan(name, selection, "win32");
        }
        let encode = |s: &str| s.replace('#', "#22").replace(':', "#3A");
        let app = text(rule, "app");
        let exe = if app.is_empty() || app.to_ascii_lowercase().ends_with(".exe") {
            app.to_owned()
        } else {
            format!("{app}.exe")
        };
        let selector = format!(
            "{}:{}:{}",
            encode(text(rule, "title")),
            encode(text(rule, "window_class")),
            encode(&exe)
        );
        return scenes::plan(
            name,
            &json!({"value":selector,"captureMode":selection["captureMode"].as_str().unwrap_or("window_capture")}),
            "win32",
        );
    }
    let input = |kind: &str, settings: Value| {
        vec![
            json!({"inputKind":kind,"inputName":format!("{name} - Capture"),"inputSettings":settings}),
        ]
    };
    let handle = value.split(':').nth(2).and_then(|s| s.parse::<u64>().ok());
    if cfg!(target_os = "macos") {
        return Ok(input(
            "screen_capture",
            json!({"type":if rule["kind"] == "window" {1} else {0},"window":handle,"display":handle,"show_cursor":false}),
        ));
    }
    if value.starts_with("portal:")
        || value.starts_with("gamescope:")
        || selection["targetKind"] == "wayland_pipewire"
    {
        return Ok(input(
            "pipewire-screen-capture-source",
            json!({"ShowCursor":false}),
        ));
    }
    if rule["kind"] == "display" {
        return Ok(input(
            "xshm_input",
            json!({"screen":handle.unwrap_or(0),"show_cursor":false}),
        ));
    }
    let selector = format!(
        "{}\r\n{}\r\n{}",
        handle.unwrap_or(0),
        text(rule, "title"),
        text(rule, "window_class")
    );
    let mut capture = selection.clone();
    if !capture["captureValues"]["xcomposite_input"].is_string() {
        capture = json!({"captureValues":{"xcomposite_input":selector}});
    }
    scenes::plan(name, &capture, "linux")
}

fn import(collection: &Value, targets: &mut Vec<Value>) {
    let Some(sources) = collection["sources"].as_array() else {
        return;
    };
    for scene in sources.iter().filter(|v| v["id"] == "scene") {
        let name = text(scene, "name");
        let fallback = uuid::Uuid::new_v5(
            &uuid::Uuid::NAMESPACE_URL,
            format!("gsm:{}:{name}", text(collection, "name")).as_bytes(),
        )
        .to_string();
        let id = scene["uuid"].as_str().unwrap_or(&fallback);
        if name.is_empty()
            || name.eq_ignore_ascii_case(super::scenes::HELPER)
            || targets.iter().any(|v| v["id"] == id)
        {
            continue;
        }
        let mut selectors = Vec::new();
        let mut mode = None;
        let native_rule = &scene["private_settings"]["gsm_native_match"];
        let paired: Vec<_> = scene["settings"]["items"].as_array().into_iter().flatten()
            .filter_map(|i| super::magpie_capture::original_item(id,text(i,"name"))).collect();
        for item in scene["settings"]["items"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|i| super::magpie_capture::original_item(id,text(i,"name")).is_none() &&
                (i["visible"] != false || i["id"].as_i64().is_some_and(|id|paired.contains(&id))))
        {
            let Some(source) = sources.iter().find(|s| s["name"] == item["name"]) else {
                continue;
            };
            let settings = &source["settings"];
            let selector = match text(source, "id") {
                "window_capture" | "game_capture"
                    if text(settings, "window").matches(':').count() >= 2 =>
                {
                    mode = Some(text(source, "id"));
                    let (title, class, app) = selector_parts(text(settings, "window"));
                    json!({"kind":"window","title":title,"app":app,"window_class":class,
                        "priority":MatchPriority::from_obs(settings)})
                }
                "xcomposite_input" => {
                    let mut fields = text(settings, "capture_window").split("\r\n").skip(1);
                    let Some(title) = fields.next().filter(|t| !t.is_empty()) else {
                        continue;
                    };
                    let class = fields.next().unwrap_or("");
                    // Earlier native X11 selectors stored the process name in the class slot.
                    let legacy_class =
                        native_rule.get("window_class").is_none() && native_rule["app"] == class;
                    let same_binding = native_rule["title"] == title
                        && (text(native_rule, "window_class") == class || legacy_class);
                    let app = if same_binding {
                        text(native_rule, "app")
                    } else {
                        ""
                    };
                    let class = if same_binding && legacy_class {
                        ""
                    } else {
                        class
                    };
                    json!({"kind":"window","title":title,"app":app,"window_class":class})
                }
                _ => continue,
            };
            if !selectors.contains(&selector) {
                selectors.push(selector);
            }
        }
        if selectors.is_empty() && native_rule.is_object() {
            selectors.push(native_rule.clone());
        }
        if let [rule] = selectors.as_mut_slice() {
            if rule["kind"] == "window" {
                let priority = [
                    &scene["private_settings"]["gsm_native_match_priority"],
                    &rule["priority"],
                ]
                .into_iter()
                .filter_map(|p| serde_json::from_value::<MatchPriority>(p.clone()).ok())
                .find(|p| p.supported(rule))
                .unwrap_or_else(|| {
                    if MatchPriority::Executable.supported(rule) {
                        MatchPriority::Executable
                    } else {
                        MatchPriority::Title
                    }
                });
                rule["priority"] = json!(priority);
            }
        }
        let crop = &scene["private_settings"]["gsm_native_crop"];
        let crop_auto =
            !crop.is_null() && scene["private_settings"]["gsm_native_crop_auto"] == true;
        targets.push(json!({"mode":mode,"id":id,"name":name,"crop":crop,"crop_auto":crop_auto,"collection":collection["name"],"needs_selection":selectors.len()!=1,
            "match":if selectors.len()==1 { selectors.pop() } else { None }}));
    }
}

pub(super) fn selected(data: &Value) -> Option<&Value> {
    data["targets"]
        .as_array()?
        .iter()
        .find(|v| v["id"] == data["selected_target_id"])
}

fn app_key(app: &str) -> String {
    let app = app.rsplit(['/', '\\']).next().unwrap_or("").to_lowercase();
    app.strip_suffix(".exe").unwrap_or(&app).into()
}

pub(super) fn resolve<'a>(target: &Value, sources: &'a [Value]) -> Option<&'a Value> {
    let rule = &target["match"];
    if target["needs_selection"] == true || !rule.is_object() || !is_game_source(rule) {
        return None;
    }
    let app = app_key(text(rule, "app"));
    let class = text(rule, "window_class");
    let title = text(rule, "title");
    let mut best = None;
    let mut best_rank = None;
    for source in sources
        .iter()
        .filter(|s| s["kind"] == rule["kind"] && is_game_source(s))
    {
        let same_app = !app.is_empty() && app_key(text(source, "app")) == app;
        let same_class =
            !class.is_empty() && class.eq_ignore_ascii_case(text(source, "window_class"));
        let same_title = !title.is_empty() && title.eq_ignore_ascii_case(text(source, "name"));
        let eligible = match rule["priority"].as_str() {
            Some("class") => same_class,
            Some("executable") => same_app,
            _ => same_title,
        };
        if !eligible {
            continue;
        }
        let rank = Some((same_title, same_app, same_class));
        if rank > best_rank {
            best_rank = rank;
            best = Some(source);
        } else if rank == best_rank {
            best = None;
        }
    }
    best
}

pub(super) fn store(base: &Path, data: &Value) -> Result<(), String> {
    config::write_json(&base.join("capture.json"), data)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn both_backends_share_the_active_collection_order_ids_and_edits() {
        let f = config::tests::Fixture::new();
        let root = f.0.obs();
        let file = root.join("basic/scenes/Current.json");
        let source =
            |name: &str| json!({"id":"scene","name":name,"uuid":name,"settings":{"items":[]}});
        config::write_json(&file,&json!({"name":"Current","sources":[source("One"), source("Two")],
            "scene_order":[{"name":"One"},{"name":"Two"}],"current_program_scene":"Two","custom_plugin":{"keep":1}})).unwrap();
        config::write_json(
            &root.join("basic/scenes/Other.json"),
            &json!({"name":"Other","sources":[source("Hidden")]}),
        )
        .unwrap();
        std::fs::write(
            root.join("user.ini"),
            "[Basic]\nSceneCollectionFile=Current.json\n",
        )
        .unwrap();
        let list = load(&f.0).unwrap();
        assert_eq!(list["targets"][0]["name"], "Two");
        assert_eq!(list["targets"].as_array().unwrap().len(), 2);
        let mut collection = Collection::open(&f.0).unwrap();
        let inputs = scenes::plan(
            "Saved game",
            &json!({"value":"Window:Class:Game.exe","captureMode":"window_capture"}),
            "win32",
        )
        .unwrap();
        collection
            .put(
                "Saved game",
                "new-id",
                &inputs,
                json!({"title":"Window","app":"Game","kind":"window"}),
            )
            .unwrap();
        collection.set_mode("new-id", "game_capture").unwrap();
        collection
            .set_match_priority("new-id", MatchPriority::Class)
            .unwrap();
        let crop = json!({"x":80,"y":0,"width":640,"height":600,"reference_width":800,"reference_height":600});
        collection
            .set_native_crop("new-id", crop.clone(), false)
            .unwrap();
        collection
            .rename_or_remove("new-id", Some("New name"))
            .unwrap();
        collection.save().unwrap();
        let saved = load(&f.0).unwrap();
        assert_eq!(selected(&saved).unwrap()["id"], "new-id");
        assert_eq!(selected(&saved).unwrap()["mode"], "game_capture");
        assert_eq!(selected(&saved).unwrap()["match"]["priority"], "class");
        assert_eq!(selected(&saved).unwrap()["match"]["window_class"], "Class");
        assert_eq!(selected(&saved).unwrap()["crop"], crop);
        assert_eq!(selected(&saved).unwrap()["crop_auto"], false);
        assert!(saved["targets"][1]["crop"].is_null());
        assert_eq!(saved["targets"][1]["crop_auto"], false);
        assert_eq!(saved["targets"][0]["name"], "New name");

        // Auto black-bar crops record provenance; editing manually or clearing removes it.
        let mut collection = Collection::open(&f.0).unwrap();
        collection
            .set_native_crop("new-id", crop.clone(), true)
            .unwrap();
        collection.save().unwrap();
        assert_eq!(selected(&load(&f.0).unwrap()).unwrap()["crop_auto"], true);
        let mut collection = Collection::open(&f.0).unwrap();
        let title_bar_crop = json!({"x":0,"y":28,"width":800,"height":572,"reference_width":800,"reference_height":600});
        collection
            .set_native_crop("new-id", title_bar_crop.clone(), false)
            .unwrap();
        collection.save().unwrap();
        let updated = load(&f.0).unwrap();
        assert_eq!(selected(&updated).unwrap()["crop"], title_bar_crop);
        assert_eq!(selected(&updated).unwrap()["crop_auto"], false);
        let mut collection = Collection::open(&f.0).unwrap();
        collection
            .set_native_crop("new-id", Value::Null, true)
            .unwrap();
        collection.save().unwrap();
        let cleared = load(&f.0).unwrap();
        assert!(selected(&cleared).unwrap()["crop"].is_null());
        assert_eq!(selected(&cleared).unwrap()["crop_auto"], false);
        let mut obs = config::read_json(&file).unwrap();
        assert_eq!(obs["custom_plugin"]["keep"], 1);
        // An OBS edit while in the other mode must supersede the old recorder cache.
        obs["sources"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|s| s["uuid"] == "new-id")
            .unwrap()["name"] = json!("OBS rename");
        obs["scene_order"]
            .as_array_mut()
            .unwrap()
            .last_mut()
            .unwrap()["name"] = json!("OBS rename");
        config::write_json(&file, &obs).unwrap();
        assert_eq!(load(&f.0).unwrap()["targets"][0]["name"], "OBS rename");
        let mut collection = Collection::open(&f.0).unwrap();
        collection.rename_or_remove("new-id", None).unwrap();
        collection.save().unwrap();
        let remaining = config::read_json(&file).unwrap();
        assert_eq!(remaining["sources"], json!([source("One"), source("Two")]));
        assert_eq!(load(&f.0).unwrap()["targets"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn changing_an_inactive_window_preserves_its_scene_items_and_the_active_games_source() {
        let f = config::tests::Fixture::new();
        let path = f.0.obs().join("basic/scenes/Untitled.json");
        let old = "Original:Class:old.exe";
        let new = "Replacement:NewClass:new.exe";
        let original_items = json!([{"name":"Shared video","id":7,"pos":{"x":32}},
            {"name":"Game audio","id":9},{"name":"Voice chat","id":10},{"name":"Overlay","id":11}]);
        config::write_json(&path, &json!({"name":"Untitled","current_program_scene":"Playing",
            "sources":[
                {"id":"scene","uuid":"active","name":"Playing","settings":{"items":[{"name":"Shared video","id":1}]}},
                {"id":"scene","uuid":"edit","name":"Saved game","settings":{"items":original_items},
                    "private_settings":{"gsm_native_match_priority":"title"}},
                {"id":"game_capture","uuid":"shared","name":"Shared video","settings":{"window":old,"cursor":true}},
                {"id":"wasapi_process_output_capture","name":"Game audio","settings":{"window":old},"volume":0.7},
                {"id":"wasapi_process_output_capture","name":"Voice chat","settings":{"window":"Chat:Voice:chat.exe"}},
                {"id":"image_source","name":"Overlay","settings":{"file":"overlay.png"}}
            ]})).unwrap();
        let inputs = scenes::plan("Saved game", &json!({"value":new,"captureMode":"game_capture"}), "win32").unwrap();
        let mut collection = Collection::open(&f.0).unwrap();
        collection.change_window("edit", &inputs, json!({"kind":"window","title":"Replacement"})).unwrap();
        collection.save().unwrap();
        let saved = Collection::open(&f.0).unwrap();
        let library = project(&saved.data);
        assert_eq!(selected(&library).unwrap()["id"], "active");
        assert_eq!(selected(&library).unwrap()["match"]["title"], "Original");
        let edited = library["targets"].as_array().unwrap().iter().find(|g| g["id"] == "edit").unwrap();
        assert_eq!(edited["name"], "Saved game");
        assert_eq!(edited["mode"], "game_capture");
        assert_eq!(edited["match"]["title"], "Replacement");
        assert_eq!(edited["match"]["priority"], "title");
        let sources = saved.data["sources"].as_array().unwrap();
        let source = |name: &str| sources.iter().find(|s| s["name"] == name).unwrap();
        let items = &source("Saved game")["settings"]["items"];
        assert_eq!(items.as_array().unwrap().len(), 4);
        assert_eq!(items[0]["id"], 7);
        assert_eq!(items[0]["pos"]["x"], 32);
        assert_eq!(source(text(&items[0], "name"))["settings"]["cursor"], true);
        assert_eq!(source("Game audio")["settings"]["window"], new);
        assert_eq!(source("Game audio")["volume"], 0.7);
        assert_eq!(source("Voice chat")["settings"]["window"], "Chat:Voice:chat.exe");
        assert_eq!(items[3], original_items[3]);
    }

    #[test]
    fn previous_picker_games_migrate_once_without_resurrecting_deleted_games() {
        let f = config::tests::Fixture::new();
        std::fs::create_dir_all(f.0.obs().join("basic/scenes")).unwrap();
        config::write_json(
            &f.0.base.join("capture.json"),
            &json!({
                "schema_version":1, "paused":true, "selected_target_id":"legacy-id","targets":[
                    {"collection":"Native capture","id":"legacy-id","name":"Saved via trial",
                     "match":{"kind":"window","title":"Game window","app":"game"}},
                    {"collection":"Other collection","id":"stale-id","name":"Stale import"}
                ]
            }),
        )
        .unwrap();
        let library = load(&f.0).unwrap();
        assert_eq!(library["targets"].as_array().unwrap().len(), 1);
        assert_eq!(selected(&library).unwrap()["id"], "legacy-id");
        assert!(config::read_json(&f.0.base.join("capture.json")).unwrap().get("paused").is_none());
        assert_eq!(load(&f.0).unwrap(), library);
        let mut collection = Collection::open(&f.0).unwrap();
        collection.rename_or_remove("legacy-id", None).unwrap();
        collection.save().unwrap();
        assert!(load(&f.0).unwrap()["targets"]
            .as_array()
            .unwrap()
            .is_empty());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn replacing_a_portal_window_keeps_the_game_and_updates_its_match() {
        let f = config::tests::Fixture::new();
        std::fs::create_dir_all(f.0.obs().join("basic/scenes")).unwrap();
        let mut collection = Collection::open(&f.0).unwrap();
        let old = json!({"kind":"window","name":"Shared window","id":"portal:window:14"});
        let new = json!({"kind":"window","name":"New title","app":"Game.exe","id":"portal:window:72:15"});
        let plan = |source: &Value| inputs_for("My game", &json!({"value":source["id"]}), &rule(source)).unwrap();
        let id = collection.put("My game", "game", &plan(&old), rule(&old)).unwrap();
        collection.change_window(&id, &plan(&new), rule(&new)).unwrap();
        let library = project(&collection.data);
        let game = selected(&library).unwrap();
        assert_eq!(game["name"], "My game");
        assert_eq!(game["match"]["title"], "New title");
        assert_eq!(game["match"]["app"], "Game.exe");
        assert_eq!(resolve(game, &[old, new.clone()]), Some(&new));
    }

    #[test]
    fn native_picker_requires_the_same_window_and_owner() {
        let sources = json!([{"id":"windows:window:0x000A:42"}]);
        assert!(picker_source("window:10:42", &sources).is_some());
        assert!(picker_source("window:10:13", &sources).is_none());
        assert!(picker_source("window:11:42", &sources).is_none());
    }

    #[test]
    fn magpie_presentation_cannot_replace_the_muv_luv_game_window() {
        let class = crate::overlay_magpie::MAGPIE_SCALING_WINDOW_CLASS;
        let sources = json!([
            {"id":"windows:window:0xA:42","kind":"window","app":"Magpie.exe","window_class":class},
            {"id":"windows:window:0xB:43","kind":"window","app":"muvluv16.exe",
                "name":"Muv-Luv - AGES 7.0","window_class":"relic UGP Frame Class"}
        ]);
        assert!(picker_source("window:10:42", &sources).is_none());
        assert!(picker_source("windows:window:0xA:42", &sources).is_none());
        assert_eq!(picker_source("window:11:43", &sources), Some(&sources[1]));
        let stale = json!({"match":{"kind":"window","app":"Magpie.exe","window_class":class,"priority":"executable"}});
        let game = json!({"match":{"kind":"window","app":"muvluv16.exe","title":"Muv-Luv - AGES 7.0 - Power Save Mode",
            "window_class":"relic UGP Frame Class","priority":"executable"}});
        let catalog = sources.as_array().unwrap();
        assert!(resolve(&stale, catalog).is_none());
        assert_eq!(resolve(&game, catalog), Some(&sources[1]));
    }

    #[test]
    fn imports_identity_and_requires_an_unambiguous_window() {
        let mut collection = json!({"sources":[{"name":"video","id":"window_capture","settings":{"window":"Game:Class:game.exe"}},
          {"name":"My Game","uuid":"old-id","id":"scene","settings":{"items":[{"name":"video"}]}}]});
        let targets = project(&collection)["targets"].clone();
        assert_eq!(targets[0]["id"], "old-id");
        assert_eq!(targets[0]["match"]["priority"], "executable");
        let other = json!({"kind":"window","name":"Different","app":"GAME"});
        assert!(resolve(&targets[0], &[other.clone(), other.clone()]).is_none());
        assert_eq!(
            resolve(&targets[0], std::slice::from_ref(&other)),
            Some(&other)
        );
        for (value, priority) in [(0, "class"), (1, "title"), (2, "executable")] {
            collection["sources"][0]["settings"]["priority"] = json!(value);
            assert_eq!(
                project(&collection)["targets"][0]["match"]["priority"],
                priority
            );
        }
    }

    #[test]
    fn window_priorities_resolve_only_an_unambiguous_eligible_window() {
        let game =
            json!({"kind":"window","name":"Trails","app":"SORA_1ST","window_class":"FDKAppClass"});
        let steam =
            json!({"kind":"window","name":"Trails","app":"Steam","window_class":"SteamWindow"});
        let mut renamed_game = game.clone();
        renamed_game["name"] = json!("Chapter 2");
        let mut other_game = renamed_game.clone();
        other_game["app"] = json!("Other");
        let sources = [
            steam.clone(),
            other_game.clone(),
            renamed_game.clone(),
            game.clone(),
        ];
        let mut target = json!({"match":{"kind":"window","title":"Trails","app":"sora_1st.exe","window_class":"fdkappclass"}});
        for priority in ["title", "executable", "class"] {
            target["match"]["priority"] = json!(priority);
            assert_eq!(resolve(&target, &sources), Some(&game));
            assert!(resolve(&target, &[game.clone(), game.clone()]).is_none());
        }
        target["match"]["priority"] = json!("title");
        assert!(resolve(&target, std::slice::from_ref(&renamed_game)).is_none());
        target["match"]["priority"] = json!("executable");
        assert_eq!(resolve(&target, &sources[..3]), Some(&renamed_game));
        assert!(resolve(&target, std::slice::from_ref(&steam)).is_none());
        target["match"]["priority"] = json!("class");
        assert_eq!(
            resolve(&target, std::slice::from_ref(&other_game)),
            Some(&other_game)
        );
        assert!(resolve(&target, std::slice::from_ref(&steam)).is_none());
    }

    #[cfg(windows)]
    #[test]
    fn focusing_a_game_selects_its_scene_independently_of_recording() {
        let f = config::tests::Fixture::new();
        let file = f.0.obs().join("basic/scenes/Untitled.json");
        config::write_json(&file, &json!({"name":"Untitled","current_program_scene":"Other",
            "sources":[{"id":"scene","uuid":"other","name":"Other"},{"id":"scene","uuid":"trails","name":"Trails"}]})).unwrap();
        config::write_json(&f.0.desktop(), &json!({"windowSceneSwitcher":{"collections":[
            {"collectionName":"Untitled","rules":[{"sceneUuid":"trails","titlePattern":"Trails in the Sky",
                "executableName":"sora_1st.exe","enabled":true}]}]}})).unwrap();
        let settings = config::read_json(&f.0.desktop()).unwrap();
        let rules = settings["windowSceneSwitcher"]["collections"][0]["rules"].as_array().unwrap();
        let mut focus =
            json!({"title":"Trails in the Sky 1st Chapter","executableName":"steamwebhelper.exe"});
        assert!(super::super::switcher::matching_candidates(rules.clone(), &focus).is_empty());
        focus["executableName"] = json!("sora_1st.exe");
        let candidates = super::super::switcher::matching_candidates(rules.clone(), &focus);
        assert_eq!(candidates.len(), 1);
        let mut collection = Collection::open(&f.0).unwrap();
        collection.select(text(&candidates[0], "sceneUuid")).unwrap();
        collection.save().unwrap();
        assert_eq!(load(&f.0).unwrap()["selected_target_id"], "trails");
        assert_eq!(config::read_json(&file).unwrap()["current_program_scene"], "Trails");
    }
}
