use crate::detector::TextDetector;
use crate::image::GrayImage;
use crate::math::{Point, Rect};
use crate::page_layout::{EntityType, PageLayout, RotatedBox};
use crate::recognizer::LineRecognizer;
use crate::resources::Resources;
use anyhow::Result;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

#[derive(Clone, Copy, Debug)]
pub struct Box2D {
    pub left: i32,
    pub top: i32,
    pub width: i32,
    pub height: i32,
    pub angle: f32,
}

impl Box2D {
    fn from_rotated(b: &RotatedBox) -> Self {
        Self {
            left: b.left,
            top: b.top,
            width: b.width,
            height: b.height,
            angle: b.angle,
        }
    }

    pub fn corners(&self) -> [Point; 4] {
        let r = (self.angle as f64) * std::f64::consts::PI / 180.0;
        let (s, c) = r.sin_cos();
        let w = self.width as f64;
        let h = self.height as f64;
        let x = self.left as f64;
        let y = self.top as f64;
        [
            Point::new(x, y),
            Point::new(x + w * c, y + w * s),
            Point::new(x + w * c - h * s, y + w * s + h * c),
            Point::new(x - h * s, y + h * c),
        ]
    }

    pub fn bounds(&self) -> Rect {
        if self.angle == 0.0 {
            return Rect::new(
                self.left as f64,
                self.top as f64,
                self.width as f64,
                self.height as f64,
            );
        }
        let pts = self.corners();
        let mut min_x = pts[0].x;
        let mut max_x = pts[0].x;
        let mut min_y = pts[0].y;
        let mut max_y = pts[0].y;
        for p in &pts[1..] {
            min_x = min_x.min(p.x);
            max_x = max_x.max(p.x);
            min_y = min_y.min(p.y);
            max_y = max_y.max(p.y);
        }
        Rect::new(min_x, min_y, max_x - min_x, max_y - min_y)
    }
}

pub struct RecognizedWord {
    pub text: String,
    pub box_: Box2D,
    pub symbols: Vec<(String, Box2D)>,
    #[allow(dead_code)]
    pub space: bool,
}

pub struct ScreenAILine {
    pub text: String,
    pub box_: Box2D,
    pub words: Vec<RecognizedWord>,
    #[allow(dead_code)]
    pub language: String,
    #[allow(dead_code)]
    pub confidence: f32,
    pub vertical: bool,
}

pub struct ScreenAIEngine {
    resources: Resources,
    detector: TextDetector,
    recognizer: LineRecognizer,
}

impl ScreenAIEngine {
    pub fn new(models_directory: PathBuf, metadata: PathBuf) -> Result<Self> {
        let resources = Resources::new(models_directory, metadata)?;
        let detector = TextDetector::new(&resources)?;
        let recognizer = LineRecognizer::new(&resources)?;
        Ok(Self {
            resources,
            detector,
            recognizer,
        })
    }

    fn filtered(mut layout: PageLayout) -> PageLayout {
        layout.set_detection_confidence();
        layout.confidence_filter();
        layout.prune_overlapping_words();
        layout.fill_symbol_gaps();
        layout.remove_overlaps_with_curved_lines();
        layout
    }

    fn analyzed(layout: PageLayout) -> PageLayout {
        let mut layout = Self::filtered(layout);
        let mut lines = Vec::new();
        layout.fit_boxes(&mut lines);
        layout.reorder_using_dfs();
        layout.recompute_line_texts();
        layout
    }

    pub fn recognize(
        &mut self,
        gray: &GrayImage,
        recognizers: Option<&HashSet<String>>,
    ) -> Result<Vec<ScreenAILine>> {
        let (detected, pyramid) = self.detector.detect(gray)?;
        let recognized = self.recognizer.recognize(
            &self.resources,
            gray,
            detected,
            &pyramid,
            recognizers,
            false,
        )?;
        let layout = Self::analyzed(recognized);
        let mut lines: Vec<ScreenAILine> = Vec::new();
        let mut line_of: HashMap<i32, usize> = HashMap::new();
        let mut word_of: HashMap<i32, (usize, usize)> = HashMap::new();
        let children = layout.child_lists();
        for (i, e) in layout.entities.iter().enumerate() {
            match e.entity_type {
                EntityType::Line => {
                    let text = layout.text(i, &children, false);
                    let Some(ref b) = e.box_ else {
                        continue;
                    };
                    if text.is_empty() {
                        continue;
                    }
                    line_of.insert(i as i32, lines.len());
                    lines.push(ScreenAILine {
                        text,
                        box_: Box2D::from_rotated(b),
                        words: Vec::new(),
                        language: e
                            .languages
                            .first()
                            .cloned()
                            .unwrap_or_else(|| "und".to_owned()),
                        confidence: e.confidence.unwrap_or(0.0),
                        vertical: e.writing_direction == Some(2),
                    });
                }
                EntityType::Word => {
                    let Some(&l) = line_of.get(&e.parent) else {
                        continue;
                    };
                    let Some(ref b) = e.box_ else {
                        continue;
                    };
                    word_of.insert(i as i32, (l, lines[l].words.len()));
                    let brk = e.word_break.as_ref().map(|wb| wb.kind);
                    lines[l].words.push(RecognizedWord {
                        text: e.text.clone().unwrap_or_default(),
                        box_: Box2D::from_rotated(b),
                        symbols: Vec::new(),
                        space: matches!(brk, Some(2 | 3)),
                    });
                }
                EntityType::Symbol => {
                    let Some(&(li, wi)) = word_of.get(&e.parent) else {
                        continue;
                    };
                    let Some(ref b) = e.box_ else {
                        continue;
                    };
                    lines[li].words[wi]
                        .symbols
                        .push((e.text.clone().unwrap_or_default(), Box2D::from_rotated(b)));
                }
                _ => {}
            }
        }
        Ok(lines)
    }
}
