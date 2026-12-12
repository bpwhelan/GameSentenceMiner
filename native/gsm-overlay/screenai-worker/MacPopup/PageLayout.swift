import Foundation

// The page layout passed between the OCR stages (detection, then recognition). Field meanings follow the original
// engine's goodoc.PageLayoutEntity; only the fields the pipeline uses are kept.

/// Curved line geometry: a polyline along the middle of the text, plus its thickness.
struct Curve {
    var points: [(x: Double, y: Double)] = []
    var thickness: Double = 0
    /// Set on goodoc polygons, unset in the detector's copy.
    var topToBottom: Bool?
}

/// Rotated rectangle: (left, top) is the top-left corner before the rotation about it; the angle is in degrees,
/// clockwise. With a curve, the box is the curve's enclosing box.
struct RotatedBox {
    var left = 0, top = 0, width = 0, height = 0
    var angle: Float = 0
    var curve: Curve?
}

enum EntityType: Int {
    case word = 0, line = 2, paragraph = 3, block = 4, symbol = 5
}

/// google_ocr.PhotoOcrTextDetectionInfo of the lines the detector finds.
struct DetectionInfo {
    var detectionBox = RotatedBox()
    var detectionImageScale = 1000
    var averageRawDetectionsHeight: Float = 0
    var varianceRawDetectionsHeight: Float = 0
    var detectionNmsScore: Float = 0
    var numRawBoxes = 0
    var sumRawBoxesScores: Float = 0
    var leftPadding: Float = 0, rightPadding: Float = 0
    var garbageProb: Float?
    var fallbackUpscaling = false
}

struct Colors {
    var foregroundGray = 0, backgroundGray = 0
    var foregroundRgb: Int?, backgroundRgb: Int?
    var foregroundGrayThreshold: Int?
    var foregroundSamples: [(Int, Int)] = [], backgroundSamples: [(Int, Int)] = []
}

struct WordBreak {
    /// goodoc.Break.BreakType: 1 none, 2 space.
    var type = 0
    var box: RotatedBox?
}

/// aksara.TextLineResult of a line.
struct AksaraResult {
    var text: String?, language: String?, predictedScript: String?
    var confidence: Float?
    var rightToLeft: Bool?
}

struct Entity {
    var type = EntityType.line
    /// Index into `PageLayout.entities`, or -1.
    var parent = -1
    var box: RotatedBox?
    /// goodoc ContentType (0 text, 1 handwritten).
    var contentType: Int?
    var orientation: Int?, writingDirection: Int?, textlineOrder: Int?
    var confidence: Float?, detectionConfidence: Float?, typeConfidence: Float?, directionConfidence: Float?
    var predictedDirection: Int?
    /// BCP 47 tags.
    var languages: [String] = []
    var text: String?
    var recognizerScriptId: String?
    var wordBreak: WordBreak?
    var colors: Colors?
    var detection: DetectionInfo?
    var aksara: AksaraResult?
}

struct PageLayout {
    var width = 0, height = 0
    var entities: [Entity] = []
}
