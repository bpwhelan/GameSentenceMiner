// The page layout passed between the OCR stages (detection, then recognition).

/// Curved line geometry: a polyline along the middle of the text, plus its thickness.
#[derive(Clone, Default, Debug)]
pub struct Curve {
    pub points: Vec<(f64, f64)>,
    pub thickness: f64,
    /// Set on goodoc polygons, unset in the detector's copy.
    pub top_to_bottom: Option<bool>,
}

/// Rotated rectangle: (left, top) is the top-left corner before the rotation about it;
/// the angle is in degrees, clockwise. With a curve, the box is the curve's enclosing box.
#[derive(Clone, Default, Debug)]
pub struct RotatedBox {
    pub left: i32,
    pub top: i32,
    pub width: i32,
    pub height: i32,
    pub angle: f32,
    pub curve: Option<Curve>,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
#[repr(i32)]
#[allow(dead_code)]
pub enum EntityType {
    Word = 0,
    #[default]
    Line = 2,
    Paragraph = 3,
    Block = 4,
    Symbol = 5,
}

/// google_ocr.PhotoOcrTextDetectionInfo of the lines the detector finds.
#[derive(Clone, Debug)]
#[allow(dead_code)]
pub struct DetectionInfo {
    pub detection_box: RotatedBox,
    pub detection_image_scale: i32,
    pub average_raw_detections_height: f32,
    pub variance_raw_detections_height: f32,
    pub detection_nms_score: f32,
    pub num_raw_boxes: i32,
    pub sum_raw_boxes_scores: f32,
    pub left_padding: f32,
    pub right_padding: f32,
    pub garbage_prob: Option<f32>,
    pub fallback_upscaling: bool,
}

impl Default for DetectionInfo {
    fn default() -> Self {
        Self {
            detection_box: RotatedBox::default(),
            detection_image_scale: 1000,
            average_raw_detections_height: 0.0,
            variance_raw_detections_height: 0.0,
            detection_nms_score: 0.0,
            num_raw_boxes: 0,
            sum_raw_boxes_scores: 0.0,
            left_padding: 0.0,
            right_padding: 0.0,
            garbage_prob: None,
            fallback_upscaling: false,
        }
    }
}

#[derive(Clone, Default, Debug)]
#[allow(dead_code)]
pub struct Colors {
    pub foreground_gray: i32,
    pub background_gray: i32,
    pub foreground_rgb: Option<i32>,
    pub background_rgb: Option<i32>,
    pub foreground_gray_threshold: Option<i32>,
    pub foreground_samples: Vec<(i32, i32)>,
    pub background_samples: Vec<(i32, i32)>,
}

#[derive(Clone, Default, Debug)]
pub struct WordBreak {
    /// goodoc.Break.BreakType: 1 none, 2 space, 3 hyphen/break.
    pub kind: i32,
    pub box_: Option<RotatedBox>,
}

/// aksara.TextLineResult of a line.
#[derive(Clone, Default, Debug)]
pub struct AksaraResult {
    pub text: Option<String>,
    pub language: Option<String>,
    pub predicted_script: Option<String>,
    pub confidence: Option<f32>,
    pub right_to_left: Option<bool>,
}

#[derive(Clone, Debug)]
pub struct Entity {
    pub entity_type: EntityType,
    /// Index into `PageLayout.entities`, or -1.
    pub parent: i32,
    pub box_: Option<RotatedBox>,
    /// goodoc ContentType (0 text, 1 handwritten).
    pub content_type: Option<i32>,
    pub orientation: Option<i32>,
    pub writing_direction: Option<i32>,
    pub textline_order: Option<i32>,
    pub confidence: Option<f32>,
    pub detection_confidence: Option<f32>,
    pub type_confidence: Option<f32>,
    pub direction_confidence: Option<f32>,
    pub predicted_direction: Option<i32>,
    /// BCP 47 tags.
    pub languages: Vec<String>,
    pub text: Option<String>,
    pub recognizer_script_id: Option<String>,
    pub word_break: Option<WordBreak>,
    pub colors: Option<Colors>,
    pub detection: Option<DetectionInfo>,
    pub aksara: Option<AksaraResult>,
}

impl Default for Entity {
    fn default() -> Self {
        Self {
            entity_type: EntityType::Line,
            parent: -1,
            box_: None,
            content_type: None,
            orientation: None,
            writing_direction: None,
            textline_order: None,
            confidence: None,
            detection_confidence: None,
            type_confidence: None,
            direction_confidence: None,
            predicted_direction: None,
            languages: Vec::new(),
            text: None,
            recognizer_script_id: None,
            word_break: None,
            colors: None,
            detection: None,
            aksara: None,
        }
    }
}

#[derive(Clone, Default, Debug)]
pub struct PageLayout {
    pub width: i32,
    pub height: i32,
    pub entities: Vec<Entity>,
}
