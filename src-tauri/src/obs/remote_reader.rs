use super::super::{err, Obs};
use base64::{engine::general_purpose::STANDARD, Engine};
use gsm_overlay::{engines::Engines, pipeline::{self, Projection}};
use serde_json::{json, Value};
use std::{collections::{HashMap, VecDeque}, sync::Mutex};
use uuid::Uuid;

#[derive(Default)]
pub(super) struct Reader {
    active: Mutex<Option<Session>>,
    scan: tokio::sync::Mutex<()>,
}

struct Session {
    identity: String,
    scene: String,
    id: Uuid,
    frames: VecDeque<HashMap<String, String>>,
}

pub(super) struct Lease<'a>(&'a Reader);
impl Drop for Lease<'_> {
    fn drop(&mut self) { self.0.active.lock().unwrap().take(); }
}

impl Reader {
    // The remote stream's exclusive lease also owns this reader session.
    pub(super) fn begin(&self, identity: &str, scene: &str) -> Lease<'_> {
        *self.active.lock().unwrap() = Some(Session {
            identity: identity.into(), scene: scene.into(), id: Uuid::new_v4(), frames: VecDeque::new(),
        });
        Lease(self)
    }

    fn session_id(&self, identity: &str, scene: &str) -> Result<Uuid, String> {
        self.active.lock().unwrap().as_ref()
            .filter(|s| s.identity == identity && s.scene == scene).map(|s| s.id)
            .ok_or_else(|| "Connect and share this game before opening the screen reader.".into())
    }

    pub(super) fn sentence(&self, identity: &str, scene: &str, line: &str) -> Result<String, String> {
        self.active.lock().unwrap().as_ref()
            .filter(|s| s.identity == identity && s.scene == scene)
            .and_then(|s| s.frames.iter().find_map(|frame| frame.get(line))).cloned()
            .ok_or_else(|| "This screenshot has expired. Open the screen reader again.".into())
    }
}

impl Obs {
    pub(super) async fn reader_snapshot(&self, app: &tauri::AppHandle, identity: &str, scene: &str) -> Result<Value, String> {
        let reader = &self.0.remote.reader;
        let owner = reader.session_id(identity, scene)?;
        let _scan = reader.scan.try_lock().map_err(|_| "A screenshot is already being read.")?;
        let session = self.game_session();
        if session["remote_capture"] != true || session["scene"] != scene {
            return Err("The shared game is no longer the active capture.".into());
        }
        let bytes = if self.native_enabled() {
            self.native_source_jpeg(Some(scene), Some(1280)).await?
        } else {
            let id = session["scene_id"].as_str().ok_or("Missing remote OBS scene")?;
            let input = self.items(app, id).await?.into_iter().find(|item| {
                item["sceneItemEnabled"] == true && (
                    item["sourceName"] == format!("GSM Remote Live ({id})") ||
                    item["sourceName"] == format!("GSM Remote Media ({id})"))
            }).ok_or("The remote OBS source is unavailable")?;
            let response = self.call(app, "GetSourceScreenshot", json!({"sourceName":input["sourceName"],
                "imageFormat":"jpg","imageWidth":1280,"imageCompressionQuality":82})).await?;
            let image = response["imageData"].as_str().and_then(|s| s.split_once(',')).ok_or("Missing game screenshot")?;
            STANDARD.decode(image.1).map_err(err)?
        };
        let paths = self.paths()?;
        let profile = paths.profile()?;
        let policy = crate::ocr_coordinator::try_read_ocr_thread_policy(app);
        let mut result = tokio::task::spawn_blocking(move || -> Result<Value, String> {
            policy.apply_to_current_thread();
            let image = image::load_from_memory(&bytes).map_err(err)?.into_rgba8();
            let (width, height) = image.dimensions();
            let rect = [0., 0., f64::from(width), f64::from(height)];
            let projection = Projection { monitor: rect, capture: rect, image_size: (width, height) };
            let language = profile["general"]["target_language"].as_str().unwrap_or("ja");
            let fallback = if cfg!(windows) { "screenai" } else { "meikiocr" };
            let engine = profile["overlay"]["engine_v2"].as_str().unwrap_or(fallback);
            let mut engines = Engines::with_thread_policy(&paths.base, policy);
            let mut recognition = engines.recognize(&image, engine, language);
            if engine != fallback && recognition.is_err() { recognition = engines.recognize(&image, fallback, language); }
            let (lines, warning) = match recognition {
                Ok(r) => (pipeline::prepare(r.lines, language, 0., &projection)["data"].take(), None),
                Err(error) => (json!([]), Some(error.to_string())),
            };
            Ok(json!({"image":format!("data:image/jpeg;base64,{}", STANDARD.encode(bytes)),
                "width":width,"height":height,"language":language,"lines":lines,"warning":warning}))
        }).await.map_err(err)??;
        let mut active = reader.active.lock().unwrap();
        let session = active.as_mut().filter(|s| s.id == owner).ok_or("The remote session changed during OCR.")?;
        let frame_id = Uuid::new_v4();
        let mut sentences = HashMap::new();
        for (index, line) in result["lines"].as_array_mut().unwrap().iter_mut().enumerate() {
            let id = format!("frame/{frame_id}/{index}");
            sentences.insert(id.clone(), line["text"].as_str().unwrap_or_default().to_owned());
            line["id"] = json!(id);
        }
        if session.frames.len() == 4 { session.frames.pop_front(); }
        session.frames.push_back(sentences);
        Ok(result)
    }
}
