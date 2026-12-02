//! Magpie supplies pixels only for the game HWND named by its scaling session.
use super::text;
use serde_json::{json, Value};

const PREFIX: &str = "GSM Magpie (";
#[cfg(windows)]
mod audio;

pub(super) fn original_item(scene: &str, source: &str) -> Option<i64> {
    let (owner, item) = source
        .strip_prefix(PREFIX)?
        .strip_suffix(')')?
        .rsplit_once(", ")?;
    (owner == scene).then(|| item.parse().ok()).flatten()
}

pub(super) fn paired_item(scene: &str, source: &str) -> Option<i64> {
    original_item(scene, source.strip_suffix(" Audio").unwrap_or(source))
}

#[cfg(windows)]
fn ready(item: &Value) -> bool {
    // A crop filter can report a 1x1 placeholder before WGC has a frame.
    ["sourceWidth", "sourceHeight"].iter().all(|key| {
        item["sceneItemTransform"][*key]
            .as_f64()
            .is_some_and(|size| size > 1.0)
    })
}

#[cfg(windows)]
fn source_name(scene: &str, item: i64) -> String {
    format!("{PREFIX}{scene}, {item})")
}

/// OBS stops supplying screenshots for a window capture once its scene item is hidden.
pub(super) fn visible_source<'a>(scene: &str, items: &'a [Value], game: &Value) -> Option<&'a str> {
    let id = game["sceneItemId"].as_i64()?;
    if game["sceneItemEnabled"] != false {
        return None;
    }
    items.iter().find_map(|item| {
        let name = text(item, "sourceName");
        (item["sceneItemEnabled"] == true && original_item(scene, name) == Some(id)).then_some(name)
    })
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Rect {
    x: i32,
    y: i32,
    w: i32,
    h: i32,
}

impl Rect {
    fn relative_crop(self, bounds: Self) -> Option<Value> {
        let x = self.x - bounds.x;
        let y = self.y - bounds.y;
        (x >= 0
            && y >= 0
            && self.w > 0
            && self.h > 0
            && x + self.w <= bounds.w
            && y + self.h <= bounds.h)
            .then(|| {
                json!({"x":x,"y":y,"width":self.w,"height":self.h,
                "reference_width":bounds.w,"reference_height":bounds.h})
            })
    }

    // A saved crop is relative to the full game window. Magpie may scale only
    // its client area. Intersect in game coordinates before mapping to output.
    fn project_axis(
        start: i32,
        length: i32,
        src: (i32, i32),
        dst: (i32, i32),
    ) -> Option<(i32, i32)> {
        let a = (start - src.0).max(0);
        let b = (start + length - src.0).min(src.1);
        if a >= b || src.1 <= 0 {
            return None;
        }
        let map = |v: i32| (f64::from(v) * f64::from(dst.1) / f64::from(src.1)).round() as i32;
        Some((dst.0 + map(a), map(b) - map(a)))
    }
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct Presentation {
    hwnd: u64,
    pid: u32,
    window: Rect,
    image: Rect,
    game: Rect,
    scaled_region: Rect,
}

impl Presentation {
    fn output_region(&self, crop: &Value) -> Option<Rect> {
        if crop.is_null() {
            return Some(self.image);
        }
        let axis =
            |offset: &str, length: &str, reference: &str, origin: i32, size: i32, src, dst| {
                let reference = crop[reference].as_u64()? as f64;
                let start = crop[offset].as_u64()? as f64;
                let end = start + crop[length].as_u64()? as f64;
                if reference <= 0.0 || end > reference {
                    return None;
                }
                let a = (start * f64::from(size) / reference).floor() as i32;
                let b = (end * f64::from(size) / reference).ceil() as i32;
                Rect::project_axis(origin + a, b - a, src, dst)
            };
        let (x, w) = axis(
            "x",
            "width",
            "reference_width",
            self.game.x,
            self.game.w,
            (self.scaled_region.x, self.scaled_region.w),
            (self.image.x, self.image.w),
        )?;
        let (y, h) = axis(
            "y",
            "height",
            "reference_height",
            self.game.y,
            self.game.h,
            (self.scaled_region.y, self.scaled_region.h),
            (self.image.y, self.image.h),
        )?;
        Some(Rect { x, y, w, h })
    }

    #[cfg(windows)]
    fn obs_transform(&self, transform: &Value) -> Value {
        let mut desired = json!({});
        for key in [
            "alignment",
            "positionX",
            "positionY",
            "rotation",
            "boundsType",
            "boundsAlignment",
            "cropToBounds",
        ] {
            if let Some(v) = transform.get(key) {
                desired[key] = v.clone();
            }
        }
        // OBS reports zero bounds for unbounded items but rejects zero in setters.
        for key in ["boundsWidth", "boundsHeight"] {
            if transform[key].as_f64().is_some_and(|n| n >= 1.0) {
                desired[key] = transform[key].clone();
            }
        }
        let rect = self.image;
        let w = transform["sourceWidth"]
            .as_f64()
            .filter(|w| *w > 0.0)
            .unwrap_or(self.scaled_region.w as f64);
        let h = transform["sourceHeight"]
            .as_f64()
            .filter(|h| *h > 0.0)
            .unwrap_or(self.scaled_region.h as f64);
        let crop =
            |key: &str, ratio: f64| (transform[key].as_f64().unwrap_or(0.0) * ratio).round() as i32;
        let rx = rect.w as f64 / w;
        let ry = rect.h as f64 / h;
        for (key, ratio) in [
            ("cropLeft", rx),
            ("cropRight", rx),
            ("cropTop", ry),
            ("cropBottom", ry),
        ] {
            desired[key] = json!(crop(key, ratio));
        }
        for (key, ratio) in [("scaleX", rx), ("scaleY", ry)] {
            desired[key] = json!(transform[key].as_f64().unwrap_or(1.0) / ratio);
        }
        desired
    }

    // Apply the letterbox crop on the helper input. Its source screenshots then
    // contain the same game image that the scene item positions on the canvas.
    #[cfg(windows)]
    async fn crop_input(
        &self,
        obs: &super::Obs,
        app: &tauri::AppHandle,
        name: &str,
        existing: bool,
    ) -> Result<(), String> {
        const FILTER: &str = "GSM Magpie image";
        let window = self.window;
        let image = self.image;
        let margins = json!({"relative":true, "left":image.x-window.x, "top":image.y-window.y,
            "right":window.x+window.w-image.x-image.w, "bottom":window.y+window.h-image.y-image.h});
        let filters = if existing {
            obs.call(app, "GetSourceFilterList", json!({"sourceName":name}))
                .await?
        } else {
            Value::Null
        };
        let current = filters["filters"]
            .as_array()
            .and_then(|filters| filters.iter().find(|f| f["filterName"] == FILTER));
        let mut request = json!({"sourceName":name, "filterName":FILTER});
        if image == window {
            if current.is_some() {
                obs.call(app, "RemoveSourceFilter", request).await?;
            }
        } else if let Some(current) = current {
            if !margins
                .as_object()
                .unwrap()
                .iter()
                .all(|(k, v)| current["filterSettings"][k] == *v)
            {
                request["filterSettings"] = margins;
                obs.call(app, "SetSourceFilterSettings", request.clone())
                    .await?;
            }
            if current["filterEnabled"] == false {
                request["filterEnabled"] = json!(true);
                obs.call(app, "SetSourceFilterEnabled", request).await?;
            }
        } else {
            request["filterSettings"] = margins;
            request["filterKind"] = json!("crop_filter");
            obs.call(app, "CreateSourceFilter", request).await?;
        }
        Ok(())
    }

    pub fn native_request(&self, crop: &Value) -> Option<Value> {
        let crop = self.output_region(crop)?.relative_crop(self.window)?;
        Some(
            json!({"source_id":format!("windows:window:0x{:X}:{}",self.hwnd,self.pid),"crop":crop}),
        )
    }
}

#[cfg(windows)]
pub(super) fn resolve(state: &Value) -> Option<Presentation> {
    use windows::Win32::{
        Foundation::{HWND, RECT},
        Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS},
        UI::WindowsAndMessaging::{
            GetWindowDisplayAffinity, GetWindowRect, GetWindowThreadProcessId,
        },
    };
    let info = &state["window_state"]["magpie_info"];
    let source = state["target_id"].as_u64()?;
    if Some(source) != info["source_hwnd"].as_u64() {
        return None;
    }
    let scaling = info["scaling_hwnd"].as_u64()?;
    let handle = |id| HWND(id as usize as *mut _);
    let bounds = |id| {
        let mut rect = RECT::default();
        unsafe {
            DwmGetWindowAttribute(
                handle(id),
                DWMWA_EXTENDED_FRAME_BOUNDS,
                (&mut rect as *mut RECT).cast(),
                size_of::<RECT>() as u32,
            )
            .or_else(|_| GetWindowRect(handle(id), &mut rect))
            .ok()?;
        }
        Some(Rect {
            x: rect.left,
            y: rect.top,
            w: rect.right - rect.left,
            h: rect.bottom - rect.top,
        })
    };
    let current = crate::overlay_magpie::read_native_magpie_info()?;
    if current.hwnd != scaling || current.source_hwnd != source {
        return None;
    }
    let rect = |edges: crate::overlay_magpie::EdgeRect| Rect {
        x: edges.left as i32,
        y: edges.top as i32,
        w: edges.width() as i32,
        h: edges.height() as i32,
    };
    let mut pid = 0;
    let mut affinity = 0;
    unsafe {
        GetWindowThreadProcessId(handle(scaling), Some(&mut pid));
        if GetWindowDisplayAffinity(handle(scaling), &mut affinity).is_ok() && affinity != 0 {
            return None;
        }
    }
    let output = Presentation {
        hwnd: scaling,
        pid,
        window: bounds(scaling)?,
        image: rect(current.window_bounds),
        game: bounds(source)?,
        scaled_region: rect(current.source_window_bounds),
    };
    output.image.relative_crop(output.window)?;
    (pid != 0).then_some(output)
}

#[cfg(not(windows))]
pub(super) fn resolve(_: &Value) -> Option<Presentation> {
    None
}

pub(super) fn native_request(state: &Value, source: &str, crop: &Value) -> Option<Value> {
    let hwnd = state["target_id"].as_u64()?;
    let pid = state["target_pid"].as_u64()?;
    if source != format!("windows:window:0x{hwnd:X}:{pid}") {
        return None;
    }
    resolve(state)?.native_request(crop)
}
// A helper name records exactly which initially enabled scene item to restore,
// including after a websocket reconnect or a GSM process restart.
#[cfg(windows)]
#[derive(Default)]
pub(super) struct Switch {
    scene: Option<String>,
    applied: Option<(String, i64, Presentation)>,
    hidden_game: Option<(i64, String)>,
    last_error: Option<String>,
    retry: Option<std::time::Instant>,
}

#[cfg(windows)]
impl Switch {
    async fn restore(
        &mut self,
        obs: &super::Obs,
        app: &tauri::AppHandle,
        scene: &str,
        items: &[Value],
        keep: Option<i64>,
    ) -> Result<(), String> {
        // The user can remove the helper in OBS while the game item is hidden.
        if let Some((id, uuid)) = &self.hidden_game {
            if items.iter().any(|i| {
                i["sceneItemId"] == *id
                    && i["sourceUuid"] == uuid.as_str()
                    && i["sceneItemEnabled"] == false
            }) && !items
                .iter()
                .any(|i| original_item(scene, text(i, "sourceName")) == Some(*id))
            {
                obs.call(
                    app,
                    "SetSceneItemEnabled",
                    json!({"sceneUuid":scene,"sceneItemId":id,"sceneItemEnabled":true}),
                )
                .await?;
            }
        }
        for item in items {
            let Some(original) = paired_item(scene, text(item, "sourceName")) else {
                continue;
            };
            if keep == Some(original) {
                continue;
            }
            if items
                .iter()
                .any(|i| i["sceneItemId"] == original && i["sceneItemEnabled"] == false)
            {
                obs.call(
                    app,
                    "SetSceneItemEnabled",
                    json!({"sceneUuid":scene,"sceneItemId":original,"sceneItemEnabled":true}),
                )
                .await?;
            }
            obs.call(
                app,
                "RemoveSceneItem",
                json!({"sceneUuid":scene,"sceneItemId":item["sceneItemId"]}),
            )
            .await?;
        }
        Ok(())
    }

    pub(super) async fn release(
        &mut self,
        obs: &super::Obs,
        app: &tauri::AppHandle,
    ) -> Result<(), String> {
        if let Some(scene) = self.scene.clone() {
            match obs.items(app, &scene).await {
                Ok(items) => self.restore(obs, app, &scene, &items, None).await?,
                Err(e) if e.ends_with("(600)") => (),
                Err(e) => return Err(e),
            }
        }
        self.scene = None;
        self.hidden_game = None;
        self.applied = None;
        Ok(())
    }

    pub(super) async fn update(
        &mut self,
        obs: &super::Obs,
        app: &tauri::AppHandle,
        source: Option<&super::session::Source>,
        output: Option<Presentation>,
        refreshed: bool,
    ) {
        use std::time::{Duration, Instant};
        let scene = source.map_or("", |s| s.id.as_str());
        let has_helper = source.is_some_and(|s| s.has_magpie);
        let embedded_audio = source.and_then(|s| s.embedded_audio.as_ref());
        let target = source.and_then(|s| s.item_id).zip(output);
        let desired = target.map(|(item, output)| (scene.to_owned(), item, output));
        if self.scene.is_none() && desired.is_none() && !has_helper {
            return;
        }
        if (!refreshed && desired.is_some() && self.applied == desired)
            || self.retry.is_some_and(|at| Instant::now() < at)
        {
            return;
        }
        let _guard = obs.0.scene_edit.lock().await;
        if obs
            .0
            .shutting_down
            .load(std::sync::atomic::Ordering::Acquire)
        {
            return;
        }
        let result = async {
            if self.scene.as_deref().is_some_and(|s| s != scene) {
                self.release(obs, app).await?;
            }
            if scene.is_empty() || (desired.is_none() && !has_helper && self.scene.is_none()) {
                return Ok(true);
            }
            self.scene = Some(scene.into());
            let items = obs.items(app, scene).await?;
            self.restore(obs, app, scene, &items, desired.as_ref().map(|d| d.1))
                .await?;
            self.hidden_game = None;
            if let Some((_, id, presentation)) = &desired {
                self.hidden_game = items
                    .iter()
                    .find(|i| i["sceneItemId"] == *id)
                    .and_then(|i| Some((*id, i["sourceUuid"].as_str()?.to_owned())));
                return Self::activate(obs, app, scene, *id, presentation, embedded_audio, &items)
                    .await;
            }
            self.scene = None;
            Ok(true)
        }
        .await;
        match result {
            Ok(done) => {
                self.applied = desired.filter(|_| done);
                self.last_error = None;
                self.retry = (!done).then(|| Instant::now() + Duration::from_secs(1));
            }
            Err(e) => {
                if self.last_error.as_ref() != Some(&e) {
                    crate::desktop_log::warn(app, "obs", format!("Magpie capture: {e}"));
                }
                self.last_error = Some(e);
                self.applied = None;
                self.retry = Some(Instant::now() + Duration::from_secs(1));
            }
        }
    }

    async fn activate(
        obs: &super::Obs,
        app: &tauri::AppHandle,
        scene: &str,
        id: i64,
        presentation: &Presentation,
        embedded_audio: Option<&Value>,
        items: &[Value],
    ) -> Result<bool, String> {
        let Some(game) = items.iter().find(|i| i["sceneItemId"] == id) else {
            return Ok(false);
        };
        let name = source_name(scene, id);
        let helper = items.iter().find(|i| i["sourceName"] == name);
        let helper_id = match helper {
            Some(item) => item["sceneItemId"]
                .as_i64()
                .ok_or("Missing Magpie scene item ID")?,
            None => {
                if game["sceneItemEnabled"] != true {
                    if items
                        .iter()
                        .any(|i| i["sourceName"] == format!("{name} Audio"))
                    {
                        obs.call(
                            app,
                            "SetSceneItemEnabled",
                            json!({"sceneUuid":scene,"sceneItemId":id,"sceneItemEnabled":true}),
                        )
                        .await?;
                    }
                    return Ok(false);
                }
                // Match Magpie's dedicated scaling class. Its window can have an empty title.
                let selector = format!(
                    ":{}:Magpie.exe",
                    crate::overlay_magpie::MAGPIE_SCALING_WINDOW_CLASS
                );
                let response = obs.call(app,"CreateInput",json!({"sceneUuid":scene,"inputName":name,"inputKind":"window_capture",
                    "inputSettings":{"window":selector,"priority":0,"method":2,"cursor":false,"client_area":false,"capture_audio":false},
                    "sceneItemEnabled":false})).await?;
                response["sceneItemId"]
                    .as_i64()
                    .ok_or("OBS did not create a Magpie scene item")?
            }
        };
        presentation
            .crop_input(obs, app, &name, helper.is_some())
            .await?;
        let desired = presentation.obs_transform(&game["sceneItemTransform"]);
        let matches = helper.is_some_and(|i| {
            desired.as_object().unwrap().iter().all(|(key, val)| {
                let current = &i["sceneItemTransform"][key];
                current == val
                    || val
                        .as_f64()
                        .zip(current.as_f64())
                        .is_some_and(|(a, b)| (a - b).abs() < 0.001)
            })
        });
        if !matches {
            obs.call(
                app,
                "SetSceneItemTransform",
                json!({"sceneUuid":scene,"sceneItemId":helper_id,"sceneItemTransform":desired}),
            )
            .await?;
        }
        // Keep unrelated sources (overlays, webcams, etc.) in their original order.
        let game_index = game["sceneItemIndex"]
            .as_i64()
            .ok_or("Missing game scene item index")?;
        let index = helper
            .and_then(|i| i["sceneItemIndex"].as_i64())
            .unwrap_or(items.len() as i64);
        let above = if index < game_index {
            game_index
        } else {
            game_index + 1
        };
        if index != above {
            obs.call(
                app,
                "SetSceneItemIndex",
                json!({"sceneUuid":scene,"sceneItemId":helper_id,"sceneItemIndex":above}),
            )
            .await?;
        }
        let helper_enabled = helper.is_some_and(|i| i["sceneItemEnabled"] == true);
        if !helper_enabled {
            obs.call(
                app,
                "SetSceneItemEnabled",
                json!({"sceneUuid":scene,"sceneItemId":helper_id,"sceneItemEnabled":true}),
            )
            .await?;
        }
        // WGC takes a few frames to acquire a newly visible source.
        let rendering = helper_enabled && helper.is_some_and(ready);
        let game_enabled = !rendering;
        if rendering {
            audio::sync(obs, app, scene, &name, game, items, embedded_audio).await?;
        }
        if game["sceneItemEnabled"] != game_enabled {
            obs.call(
                app,
                "SetSceneItemEnabled",
                json!({"sceneUuid":scene,"sceneItemId":id,"sceneItemEnabled":game_enabled}),
            )
            .await?;
        }
        if !rendering {
            audio::sync(obs, app, scene, &name, game, items, None).await?;
        }
        Ok(rendering)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn obs_screenshots_follow_only_the_hidden_games_visible_partner() {
        let game = json!({"sceneItemId":8,"sourceName":"Game","sceneItemEnabled":false});
        let mut items = vec![
            json!({"sourceName":"GSM Magpie (scene, 9)","sceneItemEnabled":true}),
            json!({"sourceName":"GSM Magpie (scene, 8) Audio","sceneItemEnabled":true}),
            json!({"sourceName":"GSM Magpie (scene, 8)","sceneItemEnabled":true}),
        ];
        assert_eq!(
            visible_source("scene", &items, &game),
            Some("GSM Magpie (scene, 8)")
        );
        assert_eq!(visible_source("other", &items, &game), None);
        let mut warming_up = game.clone();
        warming_up["sceneItemEnabled"] = json!(true);
        assert_eq!(visible_source("scene", &items, &warming_up), None);
        items[2]["sceneItemEnabled"] = json!(false);
        assert_eq!(visible_source("scene", &items, &game), None);
    }

    #[cfg(windows)]
    #[test]
    fn obs_waits_for_both_dimensions_before_hiding_the_game() {
        let item = |w, h| json!({"sceneItemTransform":{"sourceWidth":w,"sourceHeight":h}});
        assert!(!ready(&item(0, 0)));
        assert!(!ready(&item(1, 1)));
        assert!(!ready(&item(1920, 0)));
        assert!(ready(&item(1920, 1080)));
    }

    #[test]
    fn scaling_maps_a_saved_game_crop_without_borders_or_letterboxing() {
        let rect = |x, y, w, h| Rect { x, y, w, h };
        let output = Presentation {
            hwnd: 0x42,
            pid: 99,
            game: rect(100, 80, 800, 640),
            scaled_region: rect(100, 120, 800, 600),
            window: rect(-1920, 0, 1920, 1080),
            image: rect(-1680, 0, 1440, 1080),
        };
        assert_eq!(
            output.native_request(&Value::Null).unwrap(),
            json!({
            "source_id":"windows:window:0x42:99","crop":{"x":240,"y":0,"width":1440,"height":1080,
            "reference_width":1920,"reference_height":1080}})
        );
        let crop = json!({"x":100,"y":0,"width":200,"height":170,"reference_width":400,"reference_height":320});
        assert_eq!(
            output.native_request(&crop).unwrap()["crop"],
            json!({
            "x":600,"y":0,"width":720,"height":540,"reference_width":1920,"reference_height":1080})
        );
        let mut title_bar = crop;
        title_bar["height"] = json!(10);
        assert!(output.native_request(&title_bar).is_none());
    }

    #[test]
    fn saved_obs_pair_imports_as_the_original_game_even_when_hidden() {
        let helper = "GSM Magpie (scene-1, 8)";
        let collection = json!({"sources":[
            {"id":"scene","uuid":"scene-1","name":"Game","settings":{"items":[
                {"id":9,"name":helper,"visible":true},{"id":8,"name":"Game video","visible":false}]}},
            {"id":"window_capture","name":helper,"settings":{"window":":Scaling:Magpie.exe"}},
            {"id":"game_capture","name":"Game video","settings":{"window":"Game:Class:Game.exe"}}]});
        let games = super::super::native_games::project(&collection);
        assert_eq!(games["targets"][0]["match"]["app"], "Game.exe");
        assert_eq!(games["targets"][0]["mode"], "game_capture");
        assert_eq!(original_item("other-scene", helper), None);
    }
}
