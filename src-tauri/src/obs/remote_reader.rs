use super::super::{err, Obs};
use base64::{engine::general_purpose::STANDARD, Engine};
use gsm_overlay::{
    engines::Engines,
    pipeline::{self, Projection, TextBox},
};
use gsm_runtime::remote_capture::SnapshotMode;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    hash::{DefaultHasher, Hash, Hasher},
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::Manager;
use tokio::sync::{mpsc, watch};
use uuid::Uuid;

#[derive(Default)]
pub(super) struct Reader {
    active: Mutex<Option<Session>>,
    scan: tokio::sync::Mutex<()>,
}

type FrameReceiver = watch::Receiver<Option<Arc<Frame>>>;

struct Session {
    identity: String,
    scene: String,
    id: Uuid,
    obs_input: Option<String>,
    pending: Arc<Mutex<Option<OcrFrame>>>,
    wake: mpsc::Sender<()>,
    ready: FrameReceiver,
    // Keep the sentences of frames actually opened on the client. Automatic
    // recognition can advance many times while the player reads one popup.
    opened: VecDeque<(Uuid, Arc<HashMap<String, String>>)>,
    frozen: Option<(Uuid, Arc<image::RgbaImage>, u128)>,
}

struct OcrFrame {
    image: image::RgbaImage,
    lines: Vec<TextBox>,
    language: String,
    captured_at: u128,
}

struct Frame {
    id: Uuid,
    pixels: u64,
    packet: Value,
    sentences: Arc<HashMap<String, String>>,
}

impl Frame {
    fn new(
        bytes: &[u8],
        size: (u32, u32),
        pixels: u64,
        language: &str,
        boxes: Vec<TextBox>,
        warning: Option<String>,
        source: &str,
    ) -> Self {
        let rect = [0., 0., f64::from(size.0), f64::from(size.1)];
        let projection = Projection {
            monitor: rect,
            capture: rect,
            image_size: size,
        };
        let mut lines = pipeline::prepare(boxes, language, &projection)["data"].take();
        let id = Uuid::new_v4();
        let mut sentences = HashMap::new();
        for (index, line) in lines.as_array_mut().unwrap().iter_mut().enumerate() {
            let key = format!("frame/{id}/{index}");
            sentences.insert(
                key.clone(),
                line["text"].as_str().unwrap_or_default().to_owned(),
            );
            line["id"] = json!(key);
        }
        Self {
            id,
            pixels,
            sentences: Arc::new(sentences),
            packet: json!({
                "image":format!("data:image/jpeg;base64,{}", STANDARD.encode(bytes)),
                "width":size.0, "height":size.1, "lines":lines, "language":language, "warning":warning,
                "frameId":id,"ocrSource":source
            }),
        }
    }
}

impl OcrFrame {
    fn jpeg(image: &image::RgbaImage) -> Result<(Vec<u8>, (u32, u32)), String> {
        // The coordinates refer to the source image. Resizing the JPEG keeps the
        // same aspect ratio and does not change the normalized hit targets.
        let size = image.dimensions();
        let longest = size.0.max(size.1);
        let scaled;
        let preview = if longest > 1280 {
            let scale = |axis| {
                ((u64::from(axis) * 1280 + u64::from(longest) / 2) / u64::from(longest)).max(1)
                    as u32
            };
            scaled = image::imageops::thumbnail(image, scale(size.0), scale(size.1));
            &scaled
        } else {
            image
        };
        let mut bytes = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut bytes, 82)
            .encode_image(preview)
            .map_err(err)?;
        Ok((bytes, preview.dimensions()))
    }

    fn fingerprint(image: &image::RgbaImage) -> u64 {
        let mut hash = DefaultHasher::new();
        image.dimensions().hash(&mut hash);
        image.as_raw().hash(&mut hash);
        hash.finish()
    }

    fn prepare(self, source: &str, warning: Option<String>) -> Result<Frame, String> {
        let (bytes, (w, h)) = Self::jpeg(&self.image)?;
        let mut frame = Frame::new(
            &bytes,
            self.image.dimensions(),
            Self::fingerprint(&self.image),
            &self.language,
            self.lines,
            warning,
            source,
        );
        frame.packet["width"] = json!(w);
        frame.packet["height"] = json!(h);
        frame.packet["capturedAt"] = json!(self.captured_at);
        Ok(frame)
    }
}

pub(super) struct Lease<'a>(&'a Reader);
impl Drop for Lease<'_> {
    fn drop(&mut self) {
        self.0.active.lock().unwrap().take();
    }
}

impl Reader {
    // The remote stream's exclusive lease also owns this reader session.
    pub(super) fn begin(&self, identity: &str, scene: &str) -> Lease<'_> {
        // A slow JPEG encode must not block OCR or build a queue of stale frames.
        let pending = Arc::new(Mutex::new(None::<OcrFrame>));
        let worker_slot = pending.clone();
        let (wake, mut input) = mpsc::channel(1);
        let (output, ready) = watch::channel(None);
        tauri::async_runtime::spawn(async move {
            while input.recv().await.is_some() {
                let Some(raw) = worker_slot.lock().unwrap().take() else {
                    continue;
                };
                if let Ok(Ok(frame)) =
                    tokio::task::spawn_blocking(move || raw.prepare("auto", None)).await
                {
                    if output.send(Some(Arc::new(frame))).is_err() {
                        break;
                    }
                }
            }
        });
        *self.active.lock().unwrap() = Some(Session {
            identity: identity.into(),
            scene: scene.into(),
            id: Uuid::new_v4(),
            pending,
            wake,
            ready,
            obs_input: None,
            opened: VecDeque::new(),
            frozen: None,
        });
        Lease(self)
    }

    pub(super) fn set_obs_input(&self, input: String) {
        if let Some(s) = self.active.lock().unwrap().as_mut() {
            s.obs_input = Some(input);
        }
    }

    fn subscribe(&self, identity: &str, scene: &str) -> Result<(Uuid, FrameReceiver), String> {
        self.active
            .lock()
            .unwrap()
            .as_ref()
            .filter(|s| s.identity == identity && s.scene == scene)
            .map(|s| (s.id, s.ready.clone()))
            .ok_or_else(|| "Connect and share this game before opening the screen reader.".into())
    }

    pub(super) fn sentence(
        &self,
        identity: &str,
        scene: &str,
        line: &str,
    ) -> Result<String, String> {
        self.active
            .lock()
            .unwrap()
            .as_ref()
            .filter(|s| s.identity == identity && s.scene == scene)
            .and_then(|s| s.opened.iter().find_map(|(_, lines)| lines.get(line)))
            .cloned()
            .ok_or_else(|| "This screenshot has expired. Open the screen reader again.".into())
    }
    fn open(&self, owner: Uuid, frame: &Frame) -> Result<Value, String> {
        let mut active = self.active.lock().unwrap();
        let s = active
            .as_mut()
            .filter(|s| s.id == owner)
            .ok_or("The remote session changed during OCR.")?;
        if !s.opened.iter().any(|(id, _)| *id == frame.id) {
            if s.opened.len() == 4 {
                s.opened.pop_front();
            }
            s.opened.push_back((frame.id, frame.sentences.clone()));
        }
        drop(active);
        Ok(frame.packet.clone())
    }
}

impl Obs {
    // Only capture the incoming device source. The composed OBS scene can
    // contain other sources and a desktop window/clipboard OCR has no owner.
    pub(crate) fn remote_ocr_target(
        &self,
        scene: &str,
        kind: &str,
    ) -> Option<(Uuid, Option<String>)> {
        let active = self.0.remote.reader.active.lock().unwrap();
        let s = active.as_ref().filter(|s| s.scene == scene)?;
        match kind {
            "remote" if self.native_enabled() => Some((s.id, None)),
            "obs" if !self.native_enabled() => Some((s.id, Some(s.obs_input.clone()?))),
            _ => None,
        }
    }

    pub(crate) fn prepare_remote_ocr_frame(
        &self,
        owner: Uuid,
        image: image::RgbaImage,
        lines: &[TextBox],
        language: &str,
        captured_at: u128,
    ) {
        let active = self.0.remote.reader.active.lock().unwrap();
        if let Some(s) = active.as_ref().filter(|s| s.id == owner) {
            *s.pending.lock().unwrap() = Some(OcrFrame {
                image,
                lines: lines.to_vec(),
                language: language.into(),
                captured_at,
            });
            // A pending wake also covers a newer frame placed in the same slot.
            let _ = s.wake.try_send(());
        }
    }

    pub(super) async fn reader_snapshot(
        &self,
        app: &tauri::AppHandle,
        identity: &str,
        scene: &str,
        mode: SnapshotMode,
    ) -> Result<Value, String> {
        let reader = &self.0.remote.reader;
        let (owner, mut ready) = reader.subscribe(identity, scene)?;
        let session = self.game_session();
        if session["remote_capture"] != true || session["scene"] != scene {
            return Err("The shared game is no longer the active capture.".into());
        }
        if let SnapshotMode::Result(id) = mode {
            let _scan = reader.scan.lock().await;
            let (image, at) = {
                let active = reader.active.lock().unwrap();
                let (_, image, at) = active
                    .as_ref()
                    .filter(|s| s.id == owner)
                    .and_then(|s| s.frozen.as_ref())
                    .filter(|f| f.0 == id)
                    .ok_or("This screenshot has expired. Refresh the reader.")?;
                (image.clone(), *at)
            };
            let mut result = self
                .recognize_reader_image(app, owner, (*image).clone(), at)
                .await?;
            result.as_object_mut().unwrap().remove("image");
            return Ok(result);
        }
        let status = app
            .state::<crate::ocr::Ocr>()
            .command(json!({"action":"status"}))?;
        if matches!(mode, SnapshotMode::Latest)
            && status["isRunning"] == true
            && status["manual"] == false
            && status["paused"] == false
        {
            let latest = ready.borrow_and_update().clone();
            if let Some(frame) = latest {
                return reader.open(owner, &frame);
            }
            // The shortcut can arrive while the first automatic scan is finishing.
            if let Ok(Ok(frame)) =
                tokio::time::timeout(Duration::from_secs(1), ready.wait_for(|r| r.is_some())).await
            {
                if let Some(frame) = frame.as_ref() {
                    return reader.open(owner, frame);
                }
            }
        }
        let captured_at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        let image = if self.native_enabled() {
            self.native_ocr_frame(scene, true).await?
        } else {
            let id = session["scene_id"]
                .as_str()
                .ok_or("Missing remote OBS scene")?;
            let input = self
                .items(app, id)
                .await?
                .into_iter()
                .find(|item| {
                    item["sceneItemEnabled"] == true
                        && (item["sourceName"] == format!("GSM Remote Live ({id})")
                            || item["sourceName"] == format!("GSM Remote Media ({id})"))
                })
                .ok_or("The remote OBS source is unavailable")?;
            let response = self
                .call(
                    app,
                    "GetSourceScreenshot",
                    json!({"sourceName":input["sourceName"],
                "imageFormat":"jpg","imageWidth":1280,"imageCompressionQuality":82}),
                )
                .await?;
            let image = response["imageData"]
                .as_str()
                .and_then(|s| s.split_once(','))
                .ok_or("Missing game screenshot")?;
            let bytes = STANDARD.decode(image.1).map_err(err)?;
            tokio::task::spawn_blocking(move || {
                image::load_from_memory(&bytes).map(|i| i.into_rgba8())
            })
            .await
            .map_err(err)?
            .map_err(err)?
        };
        if matches!(mode, SnapshotMode::Fresh) {
            let latest = ready.borrow().clone();
            let id = Uuid::new_v4();
            if let Some(frame) = latest.filter(|f| f.pixels == OcrFrame::fingerprint(&image)) {
                return reader.open(owner, &frame);
            }
            let (image, preview) = tokio::task::spawn_blocking(move || -> Result<_, String> {
                let (bytes,(w,h)) = OcrFrame::jpeg(&image)?;
                let preview = json!({"width":w,"height":h,"lines":[],"capturedAt":captured_at,"pending":id,
                    "image":format!("data:image/jpeg;base64,{}", STANDARD.encode(bytes))});
                Ok((image, preview))
            }).await.map_err(err)??;
            let mut active = reader.active.lock().unwrap();
            let session = active
                .as_mut()
                .filter(|s| s.id == owner)
                .ok_or("The shared game changed.")?;
            session.frozen = Some((id, Arc::new(image), captured_at));
            return Ok(preview);
        }
        let _scan = reader
            .scan
            .try_lock()
            .map_err(|_| "A screenshot is already being read.")?;
        self.recognize_reader_image(app, owner, image, captured_at)
            .await
    }

    async fn recognize_reader_image(
        &self,
        app: &tauri::AppHandle,
        owner: Uuid,
        image: image::RgbaImage,
        captured_at: u128,
    ) -> Result<Value, String> {
        let paths = self.paths()?;
        let profile = paths.profile()?;
        let (policy, preprocess) = crate::ocr_coordinator::ocr_worker_settings(app);
        let frame = tokio::task::spawn_blocking(move || -> Result<Frame, String> {
            policy.apply_to_current_thread();
            let language = profile["general"]["target_language"]
                .as_str()
                .unwrap_or("ja");
            let fallback = if cfg!(windows) {
                "screenai"
            } else {
                "meikiocr"
            };
            let engine = profile["overlay"]["engine_v2"].as_str().unwrap_or(fallback);
            let mut engines = Engines::with_thread_policy(&paths.base, policy);
            let mut recognition = engines.recognize_configured(&image, engine, language, preprocess);
            if engine != fallback && recognition.is_err() {
                recognition = engines.recognize_configured(&image, fallback, language, preprocess);
            }
            let (lines, warning) = match recognition {
                Ok(r) => (r.lines, None),
                Err(error) => (Vec::new(), Some(error.to_string())),
            };
            OcrFrame {
                image,
                lines,
                language: language.to_owned(),
                captured_at,
            }
            .prepare("on-demand", warning)
        })
        .await
        .map_err(err)??;
        self.0.remote.reader.open(owner, &frame)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn prepared_frames_keep_open_sentences_and_cannot_cross_streams() {
        let reader = Reader::default();
        let lease = reader.begin("device", "game");
        let (owner, mut ready) = reader.subscribe("device", "game").unwrap();
        assert!(reader.subscribe("another device", "game").is_err());

        for n in 0..7 {
            {
                let active = reader.active.lock().unwrap();
                let s = active.as_ref().unwrap();
                *s.pending.lock().unwrap() = Some(OcrFrame {
                    image: image::RgbaImage::new(160, 80),
                    lines: vec![TextBox {
                        text: "日本".into(),
                        bounds: [40., 20., 120., 60.],
                        ..TextBox::default()
                    }],
                    language: "ja".into(),
                    captured_at: n,
                });
                s.wake.try_send(()).unwrap();
            }
            ready.changed().await.unwrap();
            let frame = ready.borrow_and_update().clone().unwrap();
            if n == 0 {
                let first = reader.open(owner, &frame).unwrap();
                assert_eq!(first["ocrSource"], "auto");
                assert_eq!(first["lines"][0]["bounding_rect"]["x1"], 0.25);
                assert_eq!(first["lines"][0]["bounding_rect"]["y3"], 0.75);
                let again = reader.open(owner, &frame).unwrap();
                assert_eq!(first["frameId"], again["frameId"]);
            }
            assert_eq!(frame.packet["capturedAt"], json!(n));
        }

        let id = {
            let active = reader.active.lock().unwrap();
            let opened = &active.as_ref().unwrap().opened;
            assert_eq!(opened.len(), 1);
            opened[0].1.keys().next().unwrap().clone()
        };
        assert_eq!(reader.sentence("device", "game", &id).unwrap(), "日本");
        let old = ready.borrow().clone().unwrap();
        drop(lease);
        let _next = reader.begin("device", "game");
        assert!(reader.sentence("device", "game", &id).is_err());
        assert!(reader.open(owner, &old).is_err());
        assert!(reader
            .subscribe("device", "game")
            .unwrap()
            .1
            .borrow()
            .is_none());
    }
}
