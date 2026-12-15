//! Share preprocessing only when both passes can use the resulting pixels.
use super::{GrayMode, flag};
use image::{DynamicImage, GrayImage, RgbaImage};
use serde_json::Value;
use std::borrow::Cow;

pub fn preprocess_images(settings: &Value) -> bool {
    flag(settings, "preprocessImages", true)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Preprocess {
    Original,
    Bt601,
    Grayscale,
    Sharpen,
}

impl Preprocess {
    pub fn for_engine(engine: &str, enabled: bool) -> Self {
        if !enabled {
            return Self::Original;
        }
        match engine {
            "screenai" | "glens" | "lens" | "vitaocr" | "vocr_lens" => Self::Bt601,
            "oneocr" => Self::Grayscale,
            "meikiocr" => Self::Sharpen,
            // Keep the original channels for MIDA, Bing, standalone detectors
            // and engines without evidence for a preprocessing default.
            _ => Self::Original,
        }
    }

    pub fn gray_mode(self) -> Option<GrayMode> {
        match self {
            Self::Original => None,
            Self::Bt601 => Some(GrayMode::Bt601),
            Self::Grayscale | Self::Sharpen => Some(GrayMode::Grayscale),
        }
    }

    pub(super) fn finish_gray(self, gray: GrayImage) -> GrayImage {
        if self == Self::Sharpen {
            image::imageops::unsharpen(&gray, 1., 3)
        } else {
            gray
        }
    }

    /// Capture only the luma plane. Sharpen after resizing, masking and cropping.
    pub fn capture_gray(self, rgba: &RgbaImage) -> Option<GrayImage> {
        let bytes = self.gray_mode()?.convert(rgba.as_raw());
        GrayImage::from_raw(rgba.width(), rgba.height(), bytes)
    }

    pub(crate) fn convert_rgba(self, rgba: &RgbaImage) -> Option<GrayImage> {
        self.capture_gray(rgba).map(|gray| self.finish_gray(gray))
    }

    /// A prepared image is either RGBA or the shared luma plane. Never convert
    /// an existing plane using a different set of RGB weights.
    pub fn apply(self, image: &DynamicImage) -> Cow<'_, DynamicImage> {
        match image {
            DynamicImage::ImageRgba8(rgba) => match self.convert_rgba(rgba) {
                Some(gray) => Cow::Owned(gray.into()),
                None => Cow::Borrowed(image),
            },
            DynamicImage::ImageLuma8(gray) if self == Self::Sharpen => {
                Cow::Owned(image::imageops::unsharpen(gray, 1., 3).into())
            }
            _ => Cow::Borrowed(image),
        }
    }
}

pub struct PreprocessingPlan {
    pub shared: Preprocess,
    pub first: Preprocess,
    pub second: Preprocess,
}

impl PreprocessingPlan {
    pub fn new(settings: &Value, first: &str, second: &str) -> Self {
        let enabled = preprocess_images(settings);
        let first = Preprocess::for_engine(first, enabled);
        let second = Preprocess::for_engine(second, enabled);
        let shared = if first == second {
            first
        } else if first.gray_mode() == second.gray_mode() {
            // OneOCR and Meiki can share luma, but only Meiki gets sharpening.
            Preprocess::Grayscale
        } else {
            Preprocess::Original
        };
        let remaining = |mode| {
            if mode == shared {
                Preprocess::Original
            } else {
                mode
            }
        };
        Self {
            shared,
            first: remaining(first),
            second: remaining(second),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn bt601_preserves_the_capture_protocol_and_pixel_values() {
        let mode = GrayMode::Bt601;
        assert_eq!(json!(mode), "bt601");
        assert_eq!(
            serde_json::from_value::<GrayMode>(json!("screen_ai")).unwrap(),
            mode
        );
        assert_eq!(mode.shader_id(), 2);
        assert_eq!(
            mode.convert(&[255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255]),
            [77, 149, 29]
        );
    }

    #[test]
    fn defaults_are_engine_specific_and_the_toggle_overrides_legacy_settings() {
        use Preprocess::*;
        for (engine, expected) in [
            ("screenai", Bt601),
            ("lens", Bt601),
            ("glens", Bt601),
            ("vocr_lens", Bt601),
            ("vitaocr", Bt601),
            ("oneocr", Grayscale),
            ("meikiocr", Sharpen),
            ("mida_vocr", Original),
            ("bing", Original),
            ("mida_detector", Original),
            ("vocr_detector", Original),
            ("meiki_text_detector", Original),
            ("alivetext", Original),
            ("gvision", Original),
            ("unknown", Original),
        ] {
            let plan = PreprocessingPlan::new(&json!({}), engine, engine);
            assert_eq!(plan.shared, expected, "{engine}");
            assert_eq!((plan.first, plan.second), (Original, Original));
            let off =
                json!({"preprocessImages":false, "obs_capture_preprocess":"grayscale_unsharp"});
            let plan = PreprocessingPlan::new(&off, engine, "glens");
            assert_eq!(
                (plan.shared, plan.first, plan.second),
                (Original, Original, Original)
            );
        }
        let defaults = json!({"obs_capture_preprocess":"none"});
        let plan = PreprocessingPlan::new(&defaults, "screenai", "glens");
        assert_eq!(plan.shared.gray_mode(), Some(GrayMode::Bt601));
        assert_eq!((plan.first, plan.second), (Original, Original));
    }

    #[test]
    fn mixed_passes_match_independent_processing_in_both_orders() {
        let raw = DynamicImage::from(RgbaImage::from_fn(20, 17, |x, y| {
            image::Rgba([(11 * x) as u8, (15 * y) as u8, (x * y) as u8, 255])
        }));
        let settings = json!({"preprocessImages": true});
        for a in ["oneocr", "screenai", "meikiocr", "bing", "mida_detector"] {
            for b in ["glens", "oneocr", "meikiocr", "mida_vocr", "bing"] {
                let plan = PreprocessingPlan::new(&settings, a, b);
                let shared = plan.shared.apply(&raw);
                for (mode, engine) in [(plan.first, a), (plan.second, b)] {
                    assert_eq!(
                        mode.apply(&shared),
                        Preprocess::for_engine(engine, true).apply(&raw),
                        "{a} then {b} using {engine}"
                    );
                }
            }
        }
    }
}
