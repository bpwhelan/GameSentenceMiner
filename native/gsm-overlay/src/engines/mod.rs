mod composite;
mod lens;
mod pixels;
use pixels::Pixels;
mod line_cache;
#[cfg(target_os = "macos")]
mod livetext;
pub mod meiki;
mod mida;
mod oneocr;
mod remote;
mod screenai;
pub use screenai::set_worker_directory as set_screenai_worker_directory;
pub mod telemetry;
pub mod vocr;
use crate::pipeline::Recognition;
use crate::scheduling::ThreadPolicy;
use anyhow::{Result, bail};
use image::RgbaImage;
use std::path::{Path, PathBuf};
pub use telemetry::ModelUsageSnapshot;

pub fn loaded_models_snapshot() -> Vec<ModelUsageSnapshot> {
    telemetry::snapshot()
}

/// PID of the active out-of-process ScreenAI worker, if one is currently running.
pub fn screenai_worker_pid() -> Option<u32> {
    screenai::worker_pid()
}

/// Release shared OCR engines once no capture worker has used them for the idle interval.
pub fn release_idle_models(idle_for: std::time::Duration) -> bool {
    let oneocr = oneocr::release_idle(idle_for);
    screenai::release_idle(idle_for) || oneocr
}

pub struct Engines {
    root: PathBuf,
    policy: ThreadPolicy,
    remote: Option<remote::Remote>,
    meiki: Option<meiki::Meiki>,
    mida: Option<mida::Finder>,
    mida_reader: Option<vocr::Vocr>,
    vocr: Option<vocr::Vocr>,
    finder: Option<vocr::Finder>,
    lens: Option<lens::Lens>,
}
impl Engines {
    pub fn new(profile: &Path) -> Self {
        Self::with_thread_policy(profile, ThreadPolicy::default())
    }
    pub fn with_thread_policy(profile: &Path, policy: ThreadPolicy) -> Self {
        Self {
            root: profile.to_owned(),
            policy,
            remote: None,
            meiki: None,
            mida: None,
            mida_reader: None,
            vocr: None,
            finder: None,
            lens: None,
        }
    }
    /// Update the ONNX session thread policy. Drops cached multi-thread ONNX sessions
    /// so they recreate their worker pools with the new affinity/priority/thread count.
    pub fn set_thread_policy(&mut self, policy: ThreadPolicy) -> bool {
        if self.policy == policy {
            return false;
        }
        self.policy = policy;
        self.meiki = None;
        self.mida = None;
        true
    }
    /// Keep both passes/composite dependencies, but drop models left behind by
    /// an engine change. Recognition itself must not evict the other pass.
    pub fn retain_for(&mut self, selected: &[&str]) {
        if !selected
            .iter()
            .any(|name| matches!(*name, "meikiocr" | "meiki_text_detector"))
        {
            self.meiki = None;
        }
        if !selected
            .iter()
            .any(|name| matches!(*name, "mida_detector" | "mida_vocr"))
        {
            self.mida = None;
        }
        if !selected.contains(&"mida_vocr") {
            self.mida_reader = None;
        }
        if !selected.contains(&"vitaocr") {
            self.vocr = None;
        }
        if !selected
            .iter()
            .any(|name| matches!(*name, "vocr_detector" | "vocr_lens"))
        {
            self.finder = None;
        }
        if !selected
            .iter()
            .any(|name| matches!(*name, "lens" | "glens" | "vocr_lens"))
        {
            self.lens = None;
        }
        if !selected.iter().any(|name| matches!(*name, "bing" | "gvision")) {
            self.remote = None;
        }
    }
    pub fn recognize(
        &mut self,
        image: &RgbaImage,
        engine: &str,
        language: &str,
    ) -> Result<Recognition> {
        self.read(Pixels::Rgba(image), engine, language)
    }

    /// For callers that also display the source image, process only the OCR copy.
    pub fn recognize_configured(
        &mut self,
        image: &RgbaImage,
        engine: &str,
        language: &str,
        preprocess_images: bool,
    ) -> Result<Recognition> {
        let mode = crate::ocr::Preprocess::for_engine(engine, preprocess_images);
        match mode.convert_rgba(image) {
            Some(gray) => self.read(Pixels::Gray(&gray), engine, language),
            None => self.recognize(image, engine, language),
        }
    }

    /// Keep one-channel frames compact until a particular model requires RGBA.
    pub fn recognize_frame(
        &mut self,
        image: &image::DynamicImage,
        engine: &str,
        language: &str,
    ) -> Result<Recognition> {
        self.read(Pixels::from_frame(image)?, engine, language)
    }

    fn read(&mut self, pixels: Pixels<'_>, engine: &str, language: &str) -> Result<Recognition> {
        match engine {
            "screenai" => return screenai::ocr_image(pixels, language, &self.policy),
            "lens" | "glens" => {
                if self.lens.is_none() {
                    self.lens = Some(lens::Lens::new()?);
                }
                return self.lens.as_ref().unwrap().recognize(pixels, language);
            }
            "bing" | "gvision" => {
                if self.remote.is_none() {
                    self.remote = Some(remote::Remote::new(&self.root)?);
                }
                return self.remote.as_mut().unwrap().recognize(pixels, engine);
            }
            _ => {}
        }
        let rgba = pixels.rgba();
        let image = rgba.as_ref();
        match engine {
            "oneocr" => oneocr::ocr_image(image),
            "meikiocr" | "meiki_text_detector" => {
                let selected = meiki::selection::Detector::read(&self.root)?;
                if self.meiki.as_ref().is_none_or(|m| m.model != selected) {
                    self.meiki = Some(meiki::Meiki::with_model_and_policy(
                        &self.root.join("ocr"),
                        selected,
                        self.policy.clone(),
                    )?);
                }
                if engine == "meiki_text_detector" {
                    Ok(Recognition {
                        detections: self.meiki.as_mut().unwrap().detect(image, 0.5)?,
                        ..Default::default()
                    })
                } else {
                    self.meiki.as_mut().unwrap().recognize(image)
                }
            }
            "mida_detector" | "mida_vocr" => {
                if self.mida.is_none() {
                    self.mida = Some(mida::Finder::with_policy(
                        &self.root.join("ocr"),
                        &self.policy,
                    )?);
                }
                let boxes = self.mida.as_mut().unwrap().detect(image)?;
                if engine == "mida_detector" {
                    return Ok(Recognition {
                        detections: boxes.iter().map(|b| b.edges()).collect(),
                        model: serde_json::json!({"checkpoint": mida::CHECKPOINT}),
                        ..Default::default()
                    });
                }
                if self.mida_reader.is_none() {
                    self.mida_reader = Some(vocr::Vocr::large_fast()?);
                }
                let mut result = self
                    .mida_reader
                    .as_mut()
                    .unwrap()
                    .read_lines(image, boxes, true)?;
                result.model = serde_json::json!({
                    "size": "large", "mode": "fast", "revision": vocr::selection::REVISION,
                    "finder": "mida", "finder_checkpoint": mida::CHECKPOINT,
                });
                Ok(result)
            }
            "vitaocr" => {
                let selected = vocr::selection::Tier::read(&self.root)?;
                if self.vocr.as_ref().is_none_or(|m| m.model != selected) {
                    self.vocr = Some(if let Some(finder) = self.finder.take() {
                        vocr::Vocr::with_finder(selected, finder)
                    } else {
                        vocr::Vocr::new(selected)?
                    });
                }
                let mut result = self.vocr.as_mut().unwrap().recognize(image)?;
                result.model = serde_json::json!({"size":selected,"revision":vocr::selection::REVISION,"backend":"onnx"});
                Ok(result)
            }
            "vocr_detector" => {
                let boxes = if let Some(vocr) = self.vocr.as_mut().filter(|v| v.has_finder()) {
                    vocr.detect(image)?
                } else {
                    if self.finder.is_none() {
                        self.finder = Some(vocr::Finder::new()?);
                    }
                    self.finder.as_mut().unwrap().detect(image)?
                };
                Ok(Recognition {
                    detections: boxes.iter().map(|b| b.edges()).collect(),
                    ..Default::default()
                })
            }
            "vocr_lens" => {
                let boxes = if let Some(vocr) = self.vocr.as_mut().filter(|v| v.has_finder()) {
                    vocr.detect(image)?
                } else {
                    if self.finder.is_none() {
                        self.finder = Some(vocr::Finder::new()?);
                    }
                    self.finder.as_mut().unwrap().detect(image)?
                };
                let mut lines = Vec::new();
                for batch in
                    composite::pack(image, &boxes.iter().map(|b| b.edges()).collect::<Vec<_>>())
                {
                    let result = self.recognize(&batch.image, "lens", language)?;
                    lines.extend(batch.restore(result.lines, language));
                }
                Ok(Recognition::from_lines(lines))
            }
            #[cfg(target_os = "macos")]
            "alivetext" => livetext::recognize(image, language),
            _ => bail!("Unsupported native overlay OCR engine: {engine}"),
        }
    }
}
#[cfg(target_os = "macos")]
fn png(image: &RgbaImage) -> Result<Vec<u8>> {
    let mut output = std::io::Cursor::new(Vec::new());
    image.write_to(&mut output, image::ImageFormat::Png)?;
    Ok(output.into_inner())
}
