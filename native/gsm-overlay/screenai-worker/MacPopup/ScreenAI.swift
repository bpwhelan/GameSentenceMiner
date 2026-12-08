import Foundation
#if canImport(CoreGraphics)
import CoreGraphics
#endif

/// Screen AI OCR: Chrome's OCR models (text line detector, line recognizers per script, language identifier),
/// run directly with TFLite and XNNPACK in the GSM worker.
public final class ScreenAIEngine: @unchecked Sendable {
    /// A line of recognized text. Boxes are in image pixels (origin at the top left), before rotation.
    public struct Line {
        public var text: String
        public var box: Box
        public var words: [Word]
        /// BCP 47.
        public var language: String
        public var confidence: Float
        /// The line is read top to bottom (vertical Japanese or Chinese).
        public var vertical: Bool
    }

    public struct Word {
        public var text: String
        public var box: Box
        public var symbols: [(text: String, box: Box)]
        /// Followed by a space.
        public var space: Bool
    }

    /// A rotated rectangle: (left, top) is its top-left corner before the rotation about it, by `angle` degrees
    /// clockwise.
    public struct Box {
        public var left: Int, top: Int, width: Int, height: Int
        public var angle: Float

        /// Its corners: top left, top right, bottom right, bottom left.
        public var corners: [CGPoint] {
            let r = Double(angle) * .pi / 180, c = cos(r), s = sin(r)
            let w = Double(width), h = Double(height), x = Double(left), y = Double(top)
            return [CGPoint(x: x, y: y), CGPoint(x: x + w * c, y: y + w * s),
                    CGPoint(x: x + w * c - h * s, y: y + w * s + h * c), CGPoint(x: x - h * s, y: y + h * c)]
        }

        /// The axis-aligned rectangle around it.
        public var bounds: CGRect {
            if angle == 0 { return CGRect(x: left, y: top, width: width, height: height) }
            let r = Double(angle) * .pi / 180, c = cos(r), s = sin(r)
            let w = Double(width), h = Double(height), x = Double(left), y = Double(top)
            let xs = [x, x + w * c, x + w * c - h * s, x - h * s]
            let ys = [y, y + w * s, y + w * s + h * c, y + h * c]
            return CGRect(x: xs.min()!, y: ys.min()!, width: xs.max()! - xs.min()!, height: ys.max()! - ys.min()!)
        }
    }

    private let resources: Resources
    private let detector: TextDetector
    private let recognizer: LineRecognizer
    /// One OCR call at a time.
    private let lock = NSLock()

    public init(modelsDirectory: URL, metadata: URL) throws {
        resources = Resources(root: modelsDirectory, metadata: metadata)
        detector = try TextDetector(resources: resources)
        recognizer = try LineRecognizer(resources: resources)
    }

    private static func filtered(_ layout: PageLayout) -> PageLayout {
        var layout = layout
        layout.setDetectionConfidence()
        layout.confidenceFilter()
        layout.pruneOverlappingWords()
        layout.fillSymbolGaps()
        layout.removeOverlapsWithCurvedLines()
        return layout
    }

    /// The layout analysis as OCR mode needs it: the filters above, then each line's box fitted to its symbols. The
    /// rest of it (ClusterSort's graph network and reading order, EstimateLines' line merging) changed nothing OCR mode
    /// shows once it ordered lines itself (2026-11-25), and is omitted here.
    private func analyzed(_ layout: PageLayout) -> PageLayout {
        var layout = Self.filtered(layout)
        var lines: [Int] = []
        layout.fitBoxes(tracking: &lines)
        // Each entity after its parent again (sorting a paragraph's lines moves them), as recognize reads them.
        layout.reorderUsingDfs()
        layout.recomputeLineTexts()
        return layout
    }

    /// The text lines of the image (not in reading order: OCR mode puts them in it, see OCRLayout.inParagraphs).
    /// - Parameter recognizers: The script recognizers to use besides the general one (ISO 15924 codes, e.g. "Jpan"), or
    ///   nil for all of them (see LineRecognizer.recognize).
    func recognize(_ gray: GrayImage, recognizers: Set<String>?) throws -> [Line] {
        let layout = try lock.withLock {
            let (detected, pyramid) = try detector.detect(gray)
            return analyzed(try recognizer.recognize(gray, detected, pyramid: pyramid, keys: recognizers))
        }
        func box(_ b: RotatedBox) -> Box { Box(left: b.left, top: b.top, width: b.width, height: b.height, angle: b.angle) }
        var lines: [Line] = []
        var lineOf: [Int: Int] = [:], wordOf: [Int: (line: Int, word: Int)] = [:]
        let children = layout.childLists()
        for (i, e) in layout.entities.enumerated() {
            switch e.type {
            case .line:
                let text = layout.text(of: i, children, ownText: false)
                guard !text.isEmpty, let b = e.box else { continue }
                lineOf[i] = lines.count
                lines.append(Line(text: text, box: box(b), words: [], language: e.languages.first ?? "und",
                                  confidence: e.confidence ?? 0, vertical: e.writingDirection == 2))
            case .word:
                guard let l = lineOf[e.parent], let b = e.box else { continue }
                wordOf[i] = (l, lines[l].words.count)
                lines[l].words.append(Word(text: e.text ?? "", box: box(b), symbols: [],
                                           space: e.wordBreak?.type == 2 || e.wordBreak?.type == 3))
            case .symbol:
                guard let w = wordOf[e.parent], let b = e.box else { continue }
                lines[w.line].words[w.word].symbols.append((e.text ?? "", box(b)))
            default:
                break
            }
        }
        return lines
    }

}
