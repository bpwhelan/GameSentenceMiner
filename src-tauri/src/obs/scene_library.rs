//! Edit the selected local scene collection when the recorder runs without OBS.
use super::{config, scenes, text};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
};

pub(super) struct Collection {
    file: PathBuf,
    original: Option<Vec<u8>>,
    pub data: Value,
}

fn collection_file(root: &Path) -> Result<PathBuf, String> {
    for ini in ["user.ini", "global.ini"] {
        let Ok(contents) = fs::read_to_string(root.join(ini)) else {
            continue;
        };
        let mut basic = false;
        for line in contents.lines().map(str::trim) {
            if line.starts_with('[') {
                basic = line == "[Basic]";
            }
            if let Some(name) = line.strip_prefix("SceneCollectionFile=").filter(|_| basic) {
                let name = name.trim();
                if name.is_empty()
                    || Path::new(name).file_name().and_then(|s| s.to_str()) != Some(name)
                {
                    return Err("Invalid active OBS collection filename".into());
                }
                let file = if name.ends_with(".json") {
                    name.into()
                } else {
                    format!("{name}.json")
                };
                return Ok(root.join("basic/scenes").join(file));
            }
        }
    }
    Ok(root.join("basic/scenes/Untitled.json"))
}

impl Collection {
    pub fn location(paths: &config::Paths) -> Result<PathBuf, String> {
        let local = paths.obs();
        let root = if local.join("basic/scenes").is_dir() || paths.managed()? {
            local
        } else {
            dirs::config_dir()
                .ok_or("Missing OBS configuration directory")?
                .join("obs-studio")
        };
        collection_file(&root)
    }

    pub fn revision(
        paths: &config::Paths,
    ) -> Result<(PathBuf, Option<std::time::SystemTime>), String> {
        let path = Self::location(paths)?;
        let modified = match fs::metadata(&path) {
            Ok(info) => Some(info.modified().map_err(super::err)?),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(e.to_string()),
        };
        Ok((path, modified))
    }

    pub fn open(paths: &config::Paths) -> Result<Self, String> {
        let file = Self::location(paths)?;
        let original = match fs::read(&file) {
            Ok(bytes) => Some(bytes),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(e.to_string()),
        };
        let mut data: Value = serde_json::from_slice(
            original
                .as_deref()
                .unwrap_or(include_bytes!("default-scene.json")),
        )
        .map_err(super::err)?;
        if original.is_none() {
            data["name"] = json!(file
                .file_stem()
                .and_then(|n| n.to_str())
                .unwrap_or("Untitled"));
        }
        if !data["sources"].is_array() {
            return Err("Invalid OBS scene collection".into());
        }
        let collection_name = text(&data, "name").to_owned();
        for scene in data["sources"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .filter(|s| s["id"] == "scene" && !s["uuid"].is_string())
        {
            scene["uuid"] = json!(uuid::Uuid::new_v5(
                &uuid::Uuid::NAMESPACE_URL,
                format!("gsm:{collection_name}:{}", text(scene, "name")).as_bytes()
            ));
        }
        if !data["scene_order"].is_array() {
            data["scene_order"] = json!(data["sources"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|s| s["id"] == "scene")
                .map(|s| json!({"name":s["name"]}))
                .collect::<Vec<_>>());
        }
        Ok(Self {
            file,
            original,
            data,
        })
    }

    pub fn save(&self) -> Result<(), String> {
        // OBS and the user can edit their collection between opening the form and saving.
        match fs::read(&self.file) {
            Ok(bytes) if self.original.as_ref() == Some(&bytes) => (),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && self.original.is_none() => (),
            _ => {
                return Err("The OBS scene collection changed. Refresh Games and try again.".into())
            }
        }
        config::write_json(&self.file, &self.data)
    }

    fn index(&self, id: &str) -> Result<usize, String> {
        self.data["sources"]
            .as_array()
            .unwrap()
            .iter()
            .position(|s| {
                s["id"] == "scene"
                    && s["uuid"] == id
                    && !text(s, "name").eq_ignore_ascii_case(scenes::HELPER)
            })
            .ok_or_else(|| "Unknown saved game".into())
    }

    pub fn select(&mut self, id: &str) -> Result<(), String> {
        let name = self.data["sources"][self.index(id)?]["name"].clone();
        self.data["current_scene"] = name.clone();
        self.data["current_program_scene"] = name;
        Ok(())
    }

    pub fn set_native_crop(
        &mut self,
        id: &str,
        crop: Value,
        auto_black_bars: bool,
    ) -> Result<(), String> {
        let index = self.index(id)?;
        let auto = auto_black_bars && !crop.is_null();
        let settings = &mut self.data["sources"][index]["private_settings"];
        settings["gsm_native_crop"] = crop;
        if auto {
            settings["gsm_native_crop_auto"] = json!(true);
        } else if let Some(map) = settings.as_object_mut() {
            map.remove("gsm_native_crop_auto");
        }
        Ok(())
    }

    pub fn set_match_priority(
        &mut self,
        id: &str,
        priority: super::native_games::MatchPriority,
    ) -> Result<(), String> {
        let index = self.index(id)?;
        self.data["sources"][index]["private_settings"]["gsm_native_match_priority"] =
            json!(priority);
        Ok(())
    }

    pub fn change_window(&mut self, id: &str, inputs: &[Value], binding: Value) -> Result<(), String> {
        let index = self.index(id)?;
        let sources = self.data["sources"].as_array().unwrap();
        let scene_items = sources[index]["settings"]["items"].as_array().ok_or("Missing scene items")?;
        let items: Vec<_> = scene_items.iter().filter_map(|item| {
            let src = sources.iter().find(|s| s["name"] == item["name"])?;
            Some(json!({"sourceName":src["name"],"inputKind":src["id"],"inputSettings":src["settings"],
                "sceneItemId":item["id"],"sceneItemEnabled":item["visible"]}))
        }).collect();
        let edits = super::window_change::changes(&items, id, inputs)?;
        for edit in edits {
            let shared = ["sources", "groups"].iter().any(|key| self.data[key].as_array().into_iter().flatten()
                .filter(|s| s["uuid"] != id)
                .any(|s| s["settings"]["items"].as_array().into_iter().flatten().any(|i| i["name"] == edit.name)));
            let sources = self.data["sources"].as_array_mut().unwrap();
            let src = sources.iter_mut().find(|s| s["name"] == edit.name).unwrap();
            let mut updated = src.clone();
            updated["settings"].as_object_mut().ok_or("Invalid capture source settings")?
                .extend(edit.patch.as_object().unwrap().clone());
            if !shared {
                *src = updated;
                continue;
            }
            // Give this scene its own copy of a shared source, including its filters.
            let base = format!("{} - {}", text(&sources[index], "name"), edit.name);
            let mut name = base.clone();
            let mut suffix = 2;
            while sources.iter().any(|s| s["name"] == name) {
                name = format!("{base} ({suffix})");
                suffix += 1;
            }
            updated["name"] = json!(name);
            updated["uuid"] = json!(uuid::Uuid::new_v4());
            updated["private_settings"]["gsm_library_input"] = json!(true);
            for item in sources[index]["settings"]["items"].as_array_mut().unwrap().iter_mut().filter(|i| i["name"] == edit.name) {
                item["name"] = updated["name"].clone();
                item["source_uuid"] = updated["uuid"].clone();
            }
            sources.push(updated);
        }
        self.data["sources"][index]["private_settings"]["gsm_native_match"] = binding;
        Ok(())
    }

    fn prune_owned_inputs(&mut self) {
        let mut referenced = std::collections::HashSet::new();
        for key in ["sources", "groups"] {
            for source in self.data[key].as_array().into_iter().flatten() {
                for item in source["settings"]["items"].as_array().into_iter().flatten() {
                    referenced.insert(text(item, "source_uuid").to_owned());
                    referenced.insert(text(item, "name").to_owned());
                }
            }
        }
        self.data["sources"].as_array_mut().unwrap().retain(|s| {
            s["private_settings"]["gsm_library_input"] != true
                || referenced.contains(text(s, "name"))
                || referenced.contains(text(s, "uuid"))
        });
    }

    pub fn put(
        &mut self,
        name: &str,
        id: &str,
        inputs: &[Value],
        rule: Value,
    ) -> Result<String, String> {
        if name.trim().is_empty() || name.eq_ignore_ascii_case(scenes::HELPER) {
            return Err("A game name is required".into());
        }
        let sources = self.data["sources"].as_array_mut().unwrap();
        // Adding a game must never replace an existing scene, including its custom sources.
        if sources.iter().any(|source| source["name"] == name) {
            return Err(scenes::GAME_NAME_IN_USE.into());
        }
        let index = sources.len();
        sources.push(json!({"id":"scene","versioned_id":"scene","uuid":id,"name":name,"settings":{}}));
        let mut items = Vec::new();
        for input in inputs {
            // Never overwrite a source shared with a different scene.
            let base = text(input, "inputName");
            let mut name = base.to_owned();
            let mut n = 2;
            while sources.iter().any(|s| s["name"] == name) {
                name = format!("{base} ({n})");
                n += 1;
            }
            let uuid = uuid::Uuid::new_v4().to_string();
            let kind = &input["inputKind"];
            sources.push(json!({"id":kind,"versioned_id":kind,"name":name,"uuid":uuid,
                "settings":input["inputSettings"],"private_settings":{"gsm_library_input":true},"enabled":true,"volume":1.0,"mixers":255}));
            items.push(
                json!({"name":name,"source_uuid":uuid,"id":items.len()+1,"visible":true,
                "align":5,"scale":{"x":1.0,"y":1.0},"pos":{"x":0.0,"y":0.0}}),
            );
        }
        let scene = &mut sources[index];
        scene["settings"]["items"] = json!(items);
        scene["settings"]["id_counter"] = json!(items.len());
        scene["private_settings"]["gsm_native_match"] = rule;
        let id = text(scene, "uuid").to_owned();
        let order = self.data["scene_order"].as_array_mut().unwrap();
        if !order.iter().any(|s| s["name"] == name) {
            order.push(json!({"name":name}));
        }
        self.select(&id)?;
        self.prune_owned_inputs();
        Ok(id)
    }

    pub fn rename_or_remove(&mut self, id: &str, new: Option<&str>) -> Result<(), String> {
        let i = self.index(id)?;
        let sources = self.data["sources"].as_array_mut().unwrap();
        let old = sources[i]["name"].clone();
        if let Some(name) = new {
            if name.is_empty()
                || name.eq_ignore_ascii_case(scenes::HELPER)
                || sources
                    .iter()
                    .enumerate()
                    .any(|(j, s)| j != i && s["name"] == name)
            {
                return Err("Choose a unique game name".into());
            }
            sources[i]["name"] = json!(name);
        } else {
            sources.remove(i);
        }
        for key in ["sources", "groups"] {
            for source in self
                .data
                .get_mut(key)
                .and_then(Value::as_array_mut)
                .into_iter()
                .flatten()
            {
                if let Some(items) = source
                    .pointer_mut("/settings/items")
                    .and_then(Value::as_array_mut)
                {
                    items.retain_mut(|item| {
                        if item["source_uuid"] != id
                            && (item["source_uuid"].is_string() || item["name"] != old)
                        {
                            return true;
                        }
                        if let Some(name) = new {
                            item["name"] = json!(name);
                        }
                        new.is_some()
                    });
                }
            }
        }
        let order = self.data["scene_order"].as_array_mut().unwrap();
        order.retain_mut(|entry| {
            if entry["name"] != old {
                return true;
            }
            if let Some(name) = new {
                entry["name"] = json!(name);
            }
            new.is_some()
        });
        let replacement = new.map(|n| json!(n)).unwrap_or_else(|| {
            order
                .last()
                .map(|s| s["name"].clone())
                .unwrap_or(Value::Null)
        });
        for key in ["current_scene", "current_program_scene"] {
            if self.data[key] == old {
                self.data[key] = replacement.clone();
            }
        }
        self.prune_owned_inputs();
        Ok(())
    }

    pub fn set_mode(&mut self, id: &str, mode: &str) -> Result<(), String> {
        if !matches!(mode, "game_capture" | "window_capture") {
            return Err("Unsupported capture mode".into());
        }
        let i = self.index(id)?;
        let sources = self.data["sources"].as_array_mut().unwrap();
        let items = sources[i]["settings"]["items"]
            .as_array()
            .ok_or("Missing scene items")?;
        let (index, mut input) = items
            .iter()
            .enumerate()
            .find_map(|(n, item)| {
                if super::magpie_capture::original_item(id, text(item,"name")).is_some() { return None; }
                let src = sources.iter().find(|s| {
                    s["name"] == item["name"]
                        && matches!(text(s, "id"), "window_capture" | "game_capture")
                        && s["settings"]["window"].is_string()
                })?;
                Some((n, src.clone()))
            })
            .ok_or("No switchable capture source")?;
        let spec = scenes::windows_video(
            text(&sources[i], "name"),
            mode,
            text(&input["settings"], "window"),
        );
        let uuid = uuid::Uuid::new_v4().to_string();
        let base = text(&spec, "inputName");
        let mut name = base.to_owned();
        let mut suffix = 2;
        while sources.iter().any(|s| s["name"] == name) {
            name = format!("{base} ({suffix})");
            suffix += 1;
        }
        input["uuid"] = json!(uuid);
        input["name"] = json!(name);
        input["id"] = json!(mode);
        input["versioned_id"] = json!(mode);
        let priority = input["settings"]["priority"].clone();
        input["settings"] = spec["inputSettings"].clone();
        if !priority.is_null() {
            input["settings"]["priority"] = priority;
        }
        input["private_settings"]["gsm_library_input"] = json!(true);
        sources.push(input);
        let item = &mut sources[i]["settings"]["items"][index];
        item["source_uuid"] = json!(uuid);
        item["name"] = json!(name);
        self.prune_owned_inputs();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adding_a_game_cannot_replace_a_saved_scene_or_an_input() {
        let original = json!({
            "sources": [
                {"id":"scene", "uuid":"game", "name":"Story", "settings":{"items":[
                    {"name":"Microphone", "source_uuid":"mic", "visible":true}
                ]}},
                {"id":"wasapi_input_capture", "uuid":"mic", "name":"Microphone"}
            ],
            "scene_order":[{"name":"Story"}],
            "current_program_scene":"Story"
        });
        let mut collection = Collection {
            file: PathBuf::new(),
            original: None,
            data: original.clone(),
        };
        for name in ["Story", "Microphone"] {
            assert_eq!(
                collection.put(name, "new", &[], Value::Null).unwrap_err(),
                scenes::GAME_NAME_IN_USE
            );
            assert_eq!(collection.data, original);
        }
        collection.put("Story 2", "new", &[], Value::Null).unwrap();
        assert_eq!(collection.data["sources"][0], original["sources"][0]);
        assert_eq!(collection.data["sources"][1], original["sources"][1]);
    }
}
