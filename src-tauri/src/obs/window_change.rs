use super::{scenes, text, Obs};
use serde_json::{json, Value};
use tauri::AppHandle;

pub(super) fn window_item<'a>(items: &'a [Value], scene: &str) -> Option<&'a Value> {
    scenes::capture_item(items, true, scene)
        .or_else(|| scenes::capture_item(items, false, scene))
        .filter(|item| {
            let kind = text(item, "inputKind");
            matches!(
                kind,
                "window_capture" | "game_capture" | "xcomposite_input" | "screen_capture"
            ) || scenes::PIPEWIRE.contains(&kind)
        })
}

pub(super) struct InputChange {
    pub name: String,
    pub before: Value,
    pub patch: Value,
}

// Keep source settings (capture method, filters, audio tracks, etc.) and scene items intact.
// A process-audio input that follows a different window belongs to the user's scene layout.
pub(super) fn changes(
    items: &[Value],
    scene: &str,
    inputs: &[Value],
) -> Result<Vec<InputChange>, String> {
    let video = window_item(items, scene).ok_or("No window capture source in this scene")?;
    let kind = text(video, "inputKind");
    let settings = &inputs.first().ok_or("Missing window capture settings")?["inputSettings"];
    let before = &video["inputSettings"];
    let patch = match kind {
        "window_capture" => json!({"window":settings["window"]}),
        "game_capture" => json!({"window":settings["window"],"capture_mode":"window"}),
        "xcomposite_input" => json!({"capture_window":settings["capture_window"]}),
        "screen_capture" => json!({"type":1,"window":settings["window"]}),
        // The native recorder stores the portal window identity on the scene itself.
        k if scenes::PIPEWIRE.contains(&k)
            && scenes::PIPEWIRE.contains(&text(&inputs[0], "inputKind")) =>
        {
            return Ok(vec![])
        }
        _ => return Err("Incompatible window capture source".into()),
    };
    if patch.as_object().unwrap().values().any(Value::is_null) {
        return Err("The selected window is unavailable for this capture source".into());
    }
    let mut edits = Vec::new();
    let mut add = |item: &Value, patch: Value| {
        let name = text(item, "sourceName");
        let before = &item["inputSettings"];
        if patch
            .as_object()
            .unwrap()
            .iter()
            .any(|(k, v)| &before[k] != v)
            && !edits.iter().any(|edit: &InputChange| edit.name == name)
        {
            edits.push(InputChange {
                name: name.into(),
                before: before.clone(),
                patch,
            });
        }
    };
    add(video, patch);
    if let Some(audio) = inputs
        .iter()
        .find(|input| input["inputKind"] == "wasapi_process_output_capture")
    {
        for item in items.iter().filter(|i| {
            i["inputKind"] == audio["inputKind"]
                && i["inputSettings"]["window"].is_string()
                && i["inputSettings"]["window"] == before["window"]
        }) {
            add(item, json!({"window":audio["inputSettings"]["window"]}));
        }
    }
    Ok(edits)
}

impl Obs {
    pub(super) async fn change_scene_window(
        &self,
        app: &AppHandle,
        mut selection: Value,
    ) -> Result<Value, String> {
        let _edit = self.0.scene_edit.lock().await;
        let id = text(&selection, "sceneUuid").to_owned();
        let scenes = self.scenes(app).await?;
        let scene = scenes
            .iter()
            .find(|s| s["id"] == id)
            .ok_or("Unknown saved game")?;
        let mut items = self.items(app, &id).await?;
        let video = window_item(&items, &id).ok_or("No window capture source in this scene")?;
        let name = text(video, "sourceName").to_owned();
        let kind = text(video, "inputKind").to_owned();
        let portal = scenes::PIPEWIRE.contains(&kind.as_str());
        if portal {
            if selection["targetKind"] != "wayland_pipewire" {
                return Err("Choose the Wayland window selector".into());
            }
        } else if selection["targetKind"] != "window" {
            return Err("Choose a window".into());
        }
        selection["captureMode"] = json!(kind);
        let platform = if cfg!(windows) {
            "win32"
        } else if cfg!(target_os = "linux") {
            "linux"
        } else {
            "darwin"
        };
        let inputs = scenes::plan(text(scene, "name"), &selection, platform)?;
        for item in items.iter_mut().filter(|i| {
            i["sourceName"] == name || i["inputKind"] == "wasapi_process_output_capture"
        }) {
            item["inputSettings"] = self.input_settings(app, item).await?;
        }
        let edits = changes(&items, &id, &inputs)?;
        let affected = |item: &Value| {
            edits.iter().any(|edit| item["sourceName"] == edit.name)
                || (portal && item["sourceName"] == name)
        };
        if portal || !edits.is_empty() {
            // OBS input settings are global. Detect references from another scene or group
            // before changing any inputs in the user's running collection.
            for other in scenes.iter().filter(|s| s["id"] != id) {
                if self
                    .items(app, text(other, "id"))
                    .await?
                    .iter()
                    .any(affected)
                {
                    return Err("shared_capture_input".into());
                }
            }
            let groups = self.call(app, "GetGroupList", json!({})).await?;
            for group in groups["groups"].as_array().into_iter().flatten() {
                let list = self
                    .call(app, "GetGroupSceneItemList", json!({"sceneName":group}))
                    .await?;
                if list["sceneItems"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(affected)
                {
                    return Err("shared_capture_input".into());
                }
            }
        }
        if portal {
            return self
                .call(app, "OpenInputPropertiesDialog", json!({"inputName":name}))
                .await;
        }
        let mut applied = 0;
        let result = async {
            for edit in &edits {
                self.call(
                    app,
                    "SetInputSettings",
                    json!({"inputName":edit.name,"inputSettings":edit.patch,"overlay":true}),
                )
                .await?;
                applied += 1;
            }
            if cfg!(windows) {
                self.update_window_rule(
                    &self.collection(app).await?,
                    &id,
                    text(&selection, "title"),
                    text(&inputs[0]["inputSettings"], "window"),
                )?;
            }
            Ok(Value::Null)
        }
        .await;
        if result.is_err() {
            for edit in edits[..applied].iter().rev() {
                self.call(
                    app,
                    "SetInputSettings",
                    json!({"inputName":edit.name,"inputSettings":edit.before,"overlay":false}),
                )
                .await?;
            }
        }
        self.refresh_session();
        self.emit(app, "scene-switcher.stateChanged", Value::Null);
        result
    }
}
