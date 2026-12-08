import Foundation
#if canImport(CoreGraphics)
import CoreGraphics
#endif

/// A line of recognized text. Boxes are normalized to the image (0–1, origin at the top left).
public struct RecognizedLine {
    public var text: String
    public var box: CGRect
    /// Its words in order (for Japanese, usually single characters).
    public var words: [(text: String, box: CGRect)]
    /// Its corners (top left, top right, bottom right, bottom left), normalized as the box is, from engines that give
    /// how a line is turned (Live Text, OneOCR, Screen AI, Google Lens, Bing); nil for the box itself.
    public var corners: [CGPoint]?

    public init(text: String, box: CGRect, words: [(text: String, box: CGRect)], corners: [CGPoint]? = nil) {
        self.text = text
        self.box = box
        self.words = words
        self.corners = corners
    }

    /// Its corners as readings are saved (ocr-cli read, the simulator's cache): [[x, y], …], nil without them.
    public var savedCorners: [[Double]]? {
        corners?.map { [Double($0.x), Double($0.y)] }
    }

    /// Corners from a saved reading (see savedCorners).
    public static func corners(saved value: Any?) -> [CGPoint]? {
        guard let points = value as? [[Any]], points.count == 4 else { return nil }
        return points.map { point in
            let numbers = point.map { ($0 as? NSNumber)?.doubleValue ?? 0 }
            return CGPoint(x: numbers.first ?? 0, y: numbers.dropFirst().first ?? 0)
        }
    }
}

extension CGRect {
    /// The smallest rectangle around `points` (at least one).
    public init(bounding points: [CGPoint]) {
        let xs = points.map(\.x), ys = points.map(\.y)
        self.init(x: xs.min()!, y: ys.min()!, width: xs.max()! - xs.min()!, height: ys.max()! - ys.min()!)
    }
}

/// Live Text's boxes for individual characters are estimates: in a line of evenly spaced Japanese
/// text they drift by up to most of a character, and a character it missed is absorbed by its
/// neighbor. Games and most Japanese text put every full-width character in a cell of the same
/// size, so the cells are found from the picture instead (where the gaps between glyphs are) and
/// the recognized characters are assigned to them in order.
public enum OCRLayout {
    public struct Char {
        public var text: String
        /// In image pixels, or window points in a Line.
        public var box: CGRect

        public init(text: String, box: CGRect) {
            self.text = text
            self.box = box
        }
    }

    /// A recognized line, in window points.
    public struct Line {
        public var text: String
        public var box: CGRect
        public var vertical: Bool
        public var chars: [Char]
        /// Where its ink is across it; nil without the picture.
        public var ink: Ink?
        /// Its corners (see RecognizedLine.corners), or nil for its box.
        public var corners: [CGPoint]?

        public init(text: String, box: CGRect, vertical: Bool, chars: [Char], ink: Ink? = nil, corners: [CGPoint]? = nil) {
            self.text = text
            self.box = box
            self.vertical = vertical
            self.chars = chars
            self.ink = ink
            self.corners = corners
        }

        /// How far it's turned from upright or from straight down, in radians (clockwise, within a quarter turn either
        /// way): the mean of its top and bottom edges' angles. 0 without corners (an engine that doesn't give them, or
        /// Screen AI for a line that's upright); nil for a line under 2.5 times as long as it's thick, whose angle says
        /// little (a character or two: engines read some vertical text as such pieces, at any angle).
        var tilt: CGFloat? {
            guard let c = corners, c.count == 4 else { return 0 }
            let sides = (hypot(c[1].x - c[0].x, c[1].y - c[0].y), hypot(c[3].x - c[0].x, c[3].y - c[0].y))
            guard max(sides.0, sides.1) >= min(sides.0, sides.1) * 2.5 else { return nil }
            let angle = atan2((c[1].y - c[0].y) + (c[2].y - c[3].y), (c[1].x - c[0].x) + (c[2].x - c[3].x))
            return angle - (angle / (.pi / 2)).rounded() * (.pi / 2)
        }

        /// Whether it could be digits set sideways in a vertical column (縦中横): a horizontal line a character or two
        /// long (under 2.5 times as wide as it's tall) of digits, Latin letters, ! and ?, the only text set that way. Other
        /// short lines running the other way are mostly misreadings (a character from each of two rows read as a column).
        var isSideways: Bool {
            !vertical && box.width < box.height * 2.5
                && text.range(of: "^[0-9A-Za-z０-９Ａ-Ｚａ-ｚ!?！？]+$", options: .regularExpression) != nil
        }

        /// How long it is along its text (its longer side), which its tilt counts for in a mean of tilts: a character's
        /// is a poor guide to its paragraph's.
        var length: CGFloat {
            guard let c = corners, c.count == 4 else { return max(box.width, box.height) }
            return max(hypot(c[1].x - c[0].x, c[1].y - c[0].y), hypot(c[3].x - c[0].x, c[3].y - c[0].y))
        }

        /// How it's drawn over its text: turned by its own tilt, or its paragraph's (`paragraphTilt`, see paragraphs)
        /// when it has none, with its box as seen turned back by that about its middle (upright, along its text). Nil
        /// when it's turned less than leastTilt or has no corners.
        public func turn(paragraphTilt: CGFloat) -> (angle: CGFloat, box: CGRect)? {
            guard let corners, corners.count == 4 else { return nil }
            let angle = tilt ?? paragraphTilt
            guard abs(angle) >= OCRLayout.leastTilt else { return nil }
            let middle = CGPoint(x: corners.reduce(0) { $0 + $1.x } / 4, y: corners.reduce(0) { $0 + $1.y } / 4)
            let (c, s) = (cos(angle), sin(angle))
            let turned = corners.map { point in
                let (x, y) = (point.x - middle.x, point.y - middle.y)
                return CGPoint(x: middle.x + x * c + y * s, y: middle.y - x * s + y * c)
            }
            return (angle, CGRect(bounding: turned))
        }

        /// The line with its box as seen turned back by `angle` (about the origin): upright when that's its tilt.
        func turnedBack(by angle: CGFloat) -> Line {
            guard angle != 0 else { return self }
            let points = corners ?? [CGPoint(x: box.minX, y: box.minY), CGPoint(x: box.maxX, y: box.minY),
                                     CGPoint(x: box.maxX, y: box.maxY), CGPoint(x: box.minX, y: box.maxY)]
            let (c, s) = (cos(angle), sin(angle))
            let turned = points.map { CGPoint(x: $0.x * c + $0.y * s, y: -$0.x * s + $0.y * c) }
            var line = self
            line.box = CGRect(bounding: turned)
            return line
        }
    }

    /// Lines turned less than this (radians, 3°) are taken as upright: engines' corners for straight text are often a
    /// degree or two off.
    static let leastTilt: CGFloat = 3 * .pi / 180
    /// Lines whose tilts differ by more than this (radians, 8°) aren't one paragraph: the rows of a game's slanted
    /// dialogue were 6–7.8° apart, and a sign turned 8–10° beside straight dialogue joined it when 12° was allowed.
    static let mostTiltDifference: CGFloat = 8 * .pi / 180

    /// The tilt two lines are compared at: 0 when they're about upright, their mean when they're turned alike (text
    /// set at an angle, as games' dialogue sometimes is), and nil when they're turned differently.
    static func sharedTilt(_ a: Line, _ b: Line) -> CGFloat? {
        if let tiltA = a.tilt, let tiltB = b.tilt, abs(tiltA - tiltB) > mostTiltDifference { return nil }
        return meanTilt([a, b])
    }

    /// The lines' tilt, the mean of those they have by their lengths; 0 when that's under leastTilt or none has one
    /// (only short pieces have none, see tilt).
    static func meanTilt(_ lines: [Line]) -> CGFloat {
        let tilted = lines.compactMap { line in line.tilt.map { (tilt: $0, length: line.length) } }
        let total = tilted.reduce(0) { $0 + $1.length }
        guard total > 0 else { return 0 }
        let mean = tilted.reduce(0) { $0 + $1.tilt * $1.length } / total
        return abs(mean) < leastTilt ? 0 : mean
    }

    /// Where a line's ink is across it (x in vertical lines, y in horizontal ones), in window points: runs of rows or
    /// columns with strokes, between gaps without, with how much ink each has (see inkRuns). Measured from the picture
    /// when first asked for, as only the furigana check needs them, for lines it pairs.
    public final class Ink {
        public typealias Run = (start: CGFloat, end: CGFloat, amount: Int)

        /// nil when the strokes can't be told from the background.
        public private(set) lazy var runs: [Run]? = measure()
        private let measure: () -> [Run]?

        public init(_ measure: @escaping () -> [Run]?) {
            self.measure = measure
        }
    }

    /// Items by their lines' paragraphs in reading order (see inParagraphs), each with its tilt (see meanTilt).
    public static func paragraphs<Item>(_ items: [Item], line: (Item) -> Line) -> [(items: [Item], tilt: CGFloat)] {
        inParagraphs(items, line: line).map { ($0, meanTilt($0.map(line))) }
    }

    /// The lines in reading order, a paragraph at a time (see inParagraphs).
    public static func inReadingOrder(_ lines: [Line]) -> [Line] {
        inReadingOrder(lines) { $0 }
    }

    /// Items in the reading order of their lines (see above).
    public static func inReadingOrder<Item>(_ items: [Item], line: (Item) -> Line) -> [Item] {
        inParagraphs(items, line: line).flatMap { $0 }
    }

    /// Items by the paragraphs their lines make, in reading order: rows from the top, each from the left, or in
    /// vertical text columns from the right, each from the top. A paragraph is the lines that go on from one another
    /// (see joins), in that order among themselves; the paragraphs are put in it by their bounds, as rows or columns
    /// as most of the lines run. Ordering paragraphs rather than lines keeps each together: sorting all the columns of
    /// a manga page from the right interleaved the columns of speech bubbles one above the other (about half the
    /// bubbles of Manga109-s pages). The page matches WebSocket lines through the lines in this order. Every engine's
    /// lines are put in it: Live Text and OneOCR don't give them in reading order (OneOCR lists vertical columns from
    /// the left), and the order of those that do (Screen AI's layout analysis, Google Lens' and Bing's paragraphs) kept
    /// manga speech bubbles and game sentences together less often than this one (2026-11-25).
    public static func inParagraphs<Item>(_ items: [Item], line: (Item) -> Line) -> [[Item]] {
        let lines = items.map(line)
        var parent = Array(lines.indices)
        func root(_ index: Int) -> Int {
            var index = index
            while parent[index] != index {
                parent[index] = parent[parent[index]]
                index = parent[index]
            }
            return index
        }
        // Each paragraph's tilts, kept within mostTiltDifference: lines turned differently could otherwise join a few
        // degrees at a time (straight dialogue, a label turned 8°, a sign turned 17° beside it).
        var tilts = lines.map { line in line.tilt.map { (least: $0, most: $0) } }
        for i in lines.indices {
            for j in lines.indices where j > i && joins(lines[i], lines[j]) {
                let (a, b) = (root(i), root(j))
                guard a != b else { continue }
                if let tiltsA = tilts[a], let tiltsB = tilts[b] {
                    let range = (least: min(tiltsA.least, tiltsB.least), most: max(tiltsA.most, tiltsB.most))
                    guard range.most - range.least <= mostTiltDifference else { continue }
                    tilts[a] = range
                } else {
                    tilts[a] = tilts[a] ?? tilts[b]
                }
                parent[b] = a
            }
        }
        var members: [Int: [Int]] = [:]
        for index in lines.indices { members[root(index), default: []].append(index) }
        let paragraphs = members.keys.sorted().map { key -> (indices: [Int], box: CGRect) in
            let indices = members[key]!
            let vertical = indices.filter { lines[$0].vertical }.count * 2 > indices.count
            // Its rows as they run, when it's turned.
            let angle = meanTilt(indices.map { lines[$0] })
            return (inRows(indices, box: { lines[$0].turnedBack(by: angle).box }, vertical: vertical),
                    indices.reduce(CGRect.null) { $0.union(lines[$1].box) })
        }
        let vertical = lines.filter(\.vertical).count * 2 > lines.count
        return inRows(paragraphs, box: \.box, vertical: vertical).map { $0.indices.map { items[$0] } }
    }

    /// Items by their boxes in rows from the top, each from the left, or when `vertical` in columns from the right,
    /// each from the top.
    private static func inRows<Item>(_ items: [Item], box: (Item) -> CGRect, vertical: Bool) -> [Item] {
        // Across the rows (top to bottom, or right to left), and along them.
        let across = { (box: CGRect) in vertical ? (start: -box.maxX, end: -box.minX) : (start: box.minY, end: box.maxY) }
        let along = { (box: CGRect) in vertical ? box.minY : box.minX }
        var rows: [(start: CGFloat, end: CGFloat, items: [(item: Item, box: CGRect)])] = []
        for item in items.map({ (item: $0, box: box($0)) }).sorted(by: { across($0.box).start < across($1.box).start }) {
            let extent = across(item.box)
            // In the last row when they cover at least half of each other across (a much taller line, e.g. a large
            // label beside the text, is a row of its own rather than joining the rows beside it into one).
            if let row = rows.last,
               min(extent.end, row.end) - max(extent.start, row.start) >= max(extent.end - extent.start, row.end - row.start) / 2 {
                rows[rows.count - 1].items.append(item)
                rows[rows.count - 1].end = max(row.end, extent.end)
            } else {
                rows.append((extent.start, extent.end, [item]))
            }
        }
        return rows.flatMap { row in row.items.sorted { along($0.box) < along($1.box) }.map(\.item) }
    }

    /// Whether two lines are in one paragraph: one goes on along the other's row (see continues), or they're
    /// consecutive rows or columns (see isNextRow), as seen turned back by their shared tilt (see sharedTilt).
    static func joins(_ a: Line, _ b: Line) -> Bool {
        guard let angle = sharedTilt(a, b) else { return false }
        let (a, b) = (a.turnedBack(by: angle), b.turnedBack(by: angle))
        return continues(b, a) || continues(a, b) || isNextRow(b, after: a) || isNextRow(a, after: b)
    }

    /// Whether `next` is the row after `line` (the column to its left in vertical text) in a paragraph: about as thick,
    /// at most a little over a row's thickness from it, and overlapping it along the row. As continuesParagraph in
    /// web/src/lib/ocr-layer.js, which measures the characters' boxes instead (and their spacing, where those are thin).
    private static func isNextRow(_ next: Line, after line: Line) -> Bool {
        guard next.vertical == line.vertical else { return false }
        let (a, b) = (line.box, next.box)
        let (sizeA, sizeB) = line.vertical ? (a.width, b.width) : (a.height, b.height)
        let size = max(sizeA, sizeB)
        guard min(sizeA, sizeB) >= size * 0.6 else { return false }
        let gap = line.vertical ? a.minX - b.maxX : b.minY - a.maxY
        let overlaps = line.vertical ? b.minY < a.maxY && a.minY < b.maxY : b.minX < a.maxX && a.minX < b.maxX
        return gap > -size * 0.5 && gap < size * 1.2 && overlaps
    }

    /// Whether `next` continues `line` on the same row, at about the same size, with a gap of at most two characters.
    /// The gap allows for the full-width space Japanese puts after ！ and ？, where engines sometimes split a line. Digits
    /// set sideways in a vertical column (see Line.isSideways) go on along it: engines read them as a horizontal line of
    /// their own (Live Text's "35" in 「合計35万人を」).
    private static func continues(_ next: Line, _ line: Line) -> Bool {
        guard next.vertical == line.vertical || (line.vertical && next.isSideways) || (next.vertical && line.isSideways)
        else { return false }
        let vertical = line.vertical || next.vertical
        let end = vertical ? line.box.maxY : line.box.maxX
        let nextStart = vertical ? next.box.minY : next.box.minX
        let across = { (box: CGRect) in vertical ? (box.minX, box.maxX) : (box.minY, box.maxY) }
        let (near, far) = across(line.box), (nextNear, nextFar) = across(next.box)
        let size = far - near, nextSize = nextFar - nextNear
        guard size > 0, nextSize > 0 else { return false }
        return min(far, nextFar) - max(near, nextNear) >= min(size, nextSize) / 2
            // A short speaker label can be thinner than the dialogue's fitted box.
            // Use the same thickness tolerance as isNextRow before sorting paragraphs.
            && min(size, nextSize) >= max(size, nextSize) * 0.6
            && nextStart >= end - size / 2 && nextStart <= end + size * 2
    }

    /// A line with one box per character, in window points. The engines give boxes per word (Live Text: single characters
    /// for Japanese; meikiocr and Screen AI: always characters); longer words are divided evenly, and the spaces between
    /// words fill the gaps. Lines of evenly spaced full-width text are then snapped to their cells (see
    /// snapToGrid), unless the engine's own boxes for its characters can be kept (see fillingGaps).
    /// - Parameters:
    ///   - image: The image that was read, whose pixels the line's normalized boxes refer to.
    ///   - exactBoxes: The engine's boxes for its words are where they are, and evenly divided they're closer to
    ///     where the characters are than the cells (meikiocr's, Screen AI's, OneOCR's, PP-OCRv6_manga's and Google
    ///     Lens'; not Live Text's, often a cell off).
    ///   - toWindow: Converts a box normalized to `image` to window points.
    static func layOut(
        _ line: RecognizedLine, image: GrayImage?, size: CGSize, exactBoxes: Bool = false, toWindow: (CGRect) -> CGRect
    ) -> Line {
        // Work in image pixels, which keep the aspect ratio.
        let toPixels = { (box: CGRect) in
            CGRect(x: box.minX * size.width, y: box.minY * size.height, width: box.width * size.width, height: box.height * size.height)
        }
        let lineBox = toPixels(line.box)
        let wordBoxes = line.words.map { toPixels($0.box) }
        let isVertical: Bool = {
            if let first = wordBoxes.first, let last = wordBoxes.last, wordBoxes.count > 1 {
                return abs(last.midY - first.midY) > abs(last.midX - first.midX)
            }
            return lineBox.height > lineBox.width * 1.5
        }()
        var chars: [Char] = []
        func add(_ text: String, in box: CGRect) {
            let characters = text.map(String.init)
            guard !characters.isEmpty else { return }
            let count = CGFloat(characters.count)
            for (index, character) in characters.enumerated() {
                let i = CGFloat(index)
                let rect = isVertical
                    ? CGRect(x: box.minX, y: box.minY + box.height * i / count, width: box.width, height: box.height / count)
                    : CGRect(x: box.minX + box.width * i / count, y: box.minY, width: box.width / count, height: box.height)
                chars.append(Char(text: character, box: rect))
            }
        }
        if line.words.isEmpty {
            add(line.text, in: lineBox)
        } else {
            var remaining = Substring(line.text)
            var previous: CGRect?
            for (word, box) in zip(line.words, wordBoxes) {
                if let range = remaining.range(of: word.text) {
                    // Text between words (spaces) goes in the gap between their boxes.
                    let between = String(remaining[remaining.startIndex..<range.lowerBound])
                    if !between.isEmpty, let previous {
                        let gap = isVertical
                            ? CGRect(x: box.minX, y: previous.maxY, width: box.width, height: max(1, box.minY - previous.maxY))
                            : CGRect(x: previous.maxX, y: box.minY, width: max(1, box.minX - previous.maxX), height: box.height)
                        add(between, in: gap)
                    }
                    remaining = remaining[range.upperBound...]
                }
                add(word.text, in: box)
                previous = box
            }
        }
        if exactBoxes, let filled = placingBlanks(chars, vertical: isVertical, { fillingGaps($0, vertical: isVertical) }) {
            chars = filled
        } else if let image, let snapped = snapToGrid(chars, line: lineBox, vertical: isVertical, image: image) {
            chars = snapped
        }
        func toWindowFromPixels(_ box: CGRect) -> CGRect {
            toWindow(CGRect(x: box.minX / size.width, y: box.minY / size.height, width: box.width / size.width, height: box.height / size.height))
        }
        let windowBox = toWindow(line.box)
        let windowCorners = line.corners.map { $0.map { toWindow(CGRect(origin: $0, size: .zero)).origin } }
        // In window points, scaled as the line's box is.
        let ink = image.map { image in
            Ink {
                let (pixelStart, pixelSize) = isVertical ? (lineBox.minX, lineBox.width) : (lineBox.minY, lineBox.height)
                let (windowStart, windowSize) = isVertical ? (windowBox.minX, windowBox.width) : (windowBox.minY, windowBox.height)
                guard pixelSize > 0 else { return nil }
                let scale = windowSize / pixelSize
                return inkRuns(in: lineBox, vertical: isVertical, image: image)?.map { run in
                    (start: windowStart + (run.start - pixelStart) * scale, end: windowStart + (run.end - pixelStart) * scale, amount: run.amount)
                }
            }
        }
        return Line(
            text: chars.map(\.text).joined(),
            box: windowBox,
            vertical: isVertical,
            chars: chars.map { Char(text: $0.text, box: toWindowFromPixels($0.box)) },
            ink: ink,
            corners: windowCorners
        )
    }

    /// Where the ink is across a line's box (in pixels): runs of rows (columns in vertical text) with pixels far from
    /// the box's median brightness (its background), split where under 3% as many are, with how many each has. nil
    /// when under half the box is near that brightness: text over a picture (e.g. subtitles over video), whose edges
    /// would count as strokes.
    static func inkRuns(in box: CGRect, vertical: Bool, image: GrayImage) -> [Ink.Run]? {
        let alongCount = vertical ? image.height : image.width, acrossCount = vertical ? image.width : image.height
        let a0 = max(Int(vertical ? box.minY : box.minX), 0), a1 = min(Int((vertical ? box.maxY : box.maxX).rounded(.up)), alongCount - 1)
        let c0 = max(Int(vertical ? box.minX : box.minY), 0), c1 = min(Int((vertical ? box.maxX : box.maxY).rounded(.up)), acrossCount - 1)
        guard a1 > a0, c1 > c0 else { return nil }
        let pixel = { (a: Int, c: Int) in Int(image.data[(vertical ? a : c) * image.width + (vertical ? c : a)]) }
        var histogram = [Int](repeating: 0, count: 256)
        for a in a0...a1 { for c in c0...c1 { histogram[pixel(a, c)] += 1 } }
        let total = (a1 - a0 + 1) * (c1 - c0 + 1)
        var count = 0
        let background = histogram.indices.first { count += histogram[$0]; return count * 2 >= total } ?? 0
        guard 2 * histogram[max(background - 24, 0)...min(background + 24, 255)].reduce(0, +) >= total else { return nil }
        let amounts = (c0...c1).map { c in (a0...a1).reduce(0) { $0 + (abs(pixel($1, c) - background) > 64 ? 1 : 0) } }
        let peak = amounts.max() ?? 0
        guard peak > 0 else { return nil }
        var runs: [Ink.Run] = []
        var start: Int?
        for index in 0...amounts.count {
            if index < amounts.count, Double(amounts[index]) > Double(peak) * 0.03 {
                if start == nil { start = index }
            } else if let first = start {
                runs.append((CGFloat(c0 + first), CGFloat(c0 + index), amounts[first..<index].reduce(0, +)))
                start = nil
            }
        }
        return runs
    }

    static func isFullWidth(_ text: String) -> Bool {
        guard let scalar = text.unicodeScalars.first?.value else { return false }
        return scalar >= 0x2000 && !(0xFF61...0xFF9F).contains(scalar)
    }

    /// Returns the characters moved to the line's cells, or nil if the line doesn't look like full-width
    /// text (then the engine's boxes are kept). When the cells can't be found (e.g. the glyphs are too
    /// unevenly spaced, or the engine's line box takes in too much else), the boxes are only narrowed
    /// across the line to where the text's strokes are.
    ///
    /// Whitespace takes no cell of its own: OCR puts spaces between words where the text has none (OneOCR
    /// around an ellipsis, e.g. "「 …… 厄介"), and a blank cell is skipped anyway (see placingBlanks).
    static func snapToGrid(_ chars: [Char], line: CGRect, vertical: Bool, image: GrayImage) -> [Char]? {
        placingBlanks(chars, vertical: vertical) { snapVisible($0, line: line, vertical: vertical, image: image) }
    }

    /// The characters other than whitespace laid out by `layOut`, and the whitespace in the gap between the boxes of
    /// the characters around it, which is empty where they touch; nil if `layOut` gives nil or there are none.
    private static func placingBlanks(_ chars: [Char], vertical: Bool, _ layOut: ([Char]) -> [Char]?) -> [Char]? {
        let isBlank = { (char: Char) in char.text.allSatisfy(\.isWhitespace) }
        guard let snapped = layOut(chars.filter { !isBlank($0) }), !snapped.isEmpty else { return nil }
        var result: [Char] = []
        var next = 0
        var index = chars.startIndex
        while index < chars.endIndex {
            guard isBlank(chars[index]) else {
                result.append(snapped[next])
                next += 1
                index += 1
                continue
            }
            // A run of whitespace shares the gap evenly.
            let run = chars[index...].prefix(while: isBlank)
            let before = next > 0 ? snapped[next - 1].box : nil
            let after = next < snapped.count ? snapped[next].box : nil
            let neighbor = (before ?? after)!
            let start = before.map { vertical ? $0.maxY : $0.maxX } ?? (vertical ? neighbor.minY : neighbor.minX)
            let end = max(start, after.map { vertical ? $0.minY : $0.minX } ?? start)
            let size = (end - start) / CGFloat(run.count)
            for (offset, char) in run.enumerated() {
                let a = start + CGFloat(offset) * size
                let box = vertical
                    ? CGRect(x: neighbor.minX, y: a, width: neighbor.width, height: size)
                    : CGRect(x: a, y: neighbor.minY, width: size, height: neighbor.height)
                result.append(Char(text: char.text, box: box))
            }
            index += run.count
        }
        return result
    }

    /// The engine's boxes for characters (without whitespace), filled out to make the line's: across the line, each
    /// reaches as far as any does (a "ー"'s or a small kana's box is thinner than the line); along it, each meets the
    /// next halfway across the gap between them, but goes at most a quarter of the line's thickness past its own box
    /// (a wider gap is between words), and the first and last reach as far outward as they do inward.
    static func fillingGaps(_ chars: [Char], vertical: Bool) -> [Char] {
        let start = { (box: CGRect) in vertical ? box.minY : box.minX }, end = { (box: CGRect) in vertical ? box.maxY : box.maxX }
        let near = chars.map { vertical ? $0.box.minX : $0.box.minY }.min() ?? 0
        let far = chars.map { vertical ? $0.box.maxX : $0.box.maxY }.max() ?? 0
        // How far each box reaches past its own toward the next.
        let reach = zip(chars, chars.dropFirst()).map { char, next in
            min(max(start(next.box) - end(char.box), 0) / 2, (far - near) / 4)
        }
        return chars.indices.map { index in
            let before = index > 0 ? reach[index - 1] : reach.first ?? 0
            let after = index < reach.count ? reach[index] : reach.last ?? 0
            let a0 = start(chars[index].box) - before, a1 = end(chars[index].box) + after
            let box = vertical
                ? CGRect(x: near, y: a0, width: far - near, height: a1 - a0)
                : CGRect(x: a0, y: near, width: a1 - a0, height: far - near)
            return Char(text: chars[index].text, box: box)
        }
    }

    /// snapToGrid for characters without whitespace.
    private static func snapVisible(_ chars: [Char], line: CGRect, vertical: Bool, image: GrayImage) -> [Char]? {
        guard chars.count >= 3,
              Double(chars.filter { isFullWidth($0.text) }.count) >= Double(chars.count) * 0.7 else { return nil }

        // Along the line (a) and across it (c), in pixels.
        let a0 = Int(vertical ? line.minY : line.minX), a1 = Int(vertical ? line.maxY : line.maxX)
        let c0 = Int(vertical ? line.minX : line.minY), c1 = Int(vertical ? line.maxX : line.maxY)
        let crossSize = c1 - c0
        guard a1 - a0 > 8, crossSize > 4 else { return nil }
        let pixel = { (a: Int, c: Int) -> Int in
            let x = min(max(vertical ? c : a, 0), image.width - 1), y = min(max(vertical ? a : c, 0), image.height - 1)
            return Int(image.data[y * image.width + x])
        }

        // Text is usually drawn in one fill color, the lightest or darkest in its line (edges aren't
        // usable: what's behind a game's text box often has more of them than the glyphs).
        var histogram = [Int](repeating: 0, count: 256)
        for a in stride(from: a0, through: a1, by: 2) {
            for c in stride(from: c0, to: c1, by: 2) { histogram[pixel(a, c)] += 1 }
        }
        let total = histogram.reduce(0, +)
        func percentile(_ fraction: Double) -> Int {
            var count = 0
            for (level, n) in histogram.enumerated() {
                count += n
                if Double(count) >= Double(total) * fraction { return level }
            }
            return 255
        }
        let levels = [percentile(0.98), percentile(0.02)]

        // Where the text's strokes are across the line: the engines' line boxes often reach well past
        // them (Live Text's up to twice their thickness), and can take in the furigana over the line or
        // what's next to it. Those are beyond a gap without ink, which the line's own glyphs together
        // never leave, so the part with the most ink between such gaps is the line's.
        func strokes(level: Int) -> (first: Int, last: Int)? {
            let energy = (c0...c1).map { c in
                stride(from: a0, through: a1, by: 2).reduce(0) { $0 + (abs(pixel($1, c) - level) <= 32 ? 1 : 0) }
            }
            let peak = Double(energy.max() ?? 0)
            guard peak > 0 else { return nil }
            var parts: [ClosedRange<Int>] = []
            var start: Int?
            for (index, value) in energy.enumerated() {
                if Double(value) > peak * 0.03 {
                    if start == nil { start = index }
                } else if let first = start {
                    parts.append(first...(index - 1))
                    start = nil
                }
            }
            if let start { parts.append(start...(energy.count - 1)) }
            let ink = { (part: ClosedRange<Int>) in part.reduce(0) { $0 + energy[$1] } }
            guard let part = parts.max(by: { ink($0) < ink($1) }),
                  let first = part.first(where: { Double(energy[$0]) > peak * 0.12 }),
                  let last = part.last(where: { Double(energy[$0]) > peak * 0.12 }),
                  last - first >= crossSize / 3 else { return nil }
            return (c0 + first, c0 + last)
        }

        // Without cells: the boxes across the line cover the strokes of the text's color, which is the one
        // that doesn't fill the whole line box (the other one is the background's).
        func narrowed() -> [Char]? {
            guard let band = levels.compactMap({ strokes(level: $0) }).min(by: { $0.last - $0.first < $1.last - $1.first }),
                  band.last - band.first < crossSize * 9 / 10 else { return nil }
            return chars.map { char in
                var box = char.box
                if vertical {
                    box.origin.x = CGFloat(band.first)
                    box.size.width = CGFloat(band.last + 1 - band.first)
                } else {
                    box.origin.y = CGFloat(band.first)
                    box.size.height = CGFloat(band.last + 1 - band.first)
                }
                return Char(text: char.text, box: box)
            }
        }

        // How many cells the characters take at least (a run of dots, dashes or tildes one).
        var cells = 0.0
        for (index, char) in chars.enumerated() {
            let kind = lookalikeKind(char.text)
            if kind == nil || index == 0 || kind != lookalikeKind(chars[index - 1].text) { cells += isFullWidth(char.text) ? 1 : 0.5 }
        }
        // The line box only reaches the ink, which punctuation at either end has in a part of its cell.
        let isPunctuation = { (char: Char) in char.text.unicodeScalars.allSatisfy { CharacterSet.punctuationCharacters.contains($0) } }
        cells -= 0.7 * Double([chars.first, chars.last].compactMap { $0 }.filter(isPunctuation).count)

        var best: (score: Double, pitch: Double, phase: Double, level: Int)?
        for level in levels {
            // Pixels of the text's color in each column across the line (rows for vertical text), only
            // where its strokes are.
            let ink = { (a: Int, c: Int) in abs(pixel(a, c) - level) <= 32 }
            let band = strokes(level: level).map { $0.first...$0.last } ?? c0...(c1 - 1)
            var raw = [Double](repeating: 0, count: a1 - a0 + 1)
            for a in a0...a1 {
                var count = 0
                for c in band where ink(a, c) { count += 1 }
                raw[a - a0] = Double(count)
            }
            let energy = raw.indices.map { index in
                let range = max(0, index - 1)...min(raw.count - 1, index + 1)
                return raw[range].reduce(0, +) / Double(range.count)
            }
            let mean = energy.reduce(0, +) / Double(energy.count)
            guard mean > 0 else { continue }
            // The text's color is in every character that was read. Semi-transparent text takes on the
            // brightness of what's behind it, so where that changes along the line, the color of some of its
            // characters is only the background's elsewhere: their boxes have a glyph, of another color.
            // Thin glyphs (ー, 。) have less of it than most characters, but not just stray pixels, and a
            // character without it but without much of a glyph either is one whose box missed it.
            let spans = chars.map { char -> ClosedRange<Int>? in
                let start = max(Int(vertical ? char.box.minY : char.box.minX), a0)
                let end = min(Int(vertical ? char.box.maxY : char.box.maxX), a1)
                return start <= end ? start...end : nil
            }
            let amounts = spans.map { span in span.map { raw[($0.lowerBound - a0)...($0.upperBound - a0)].reduce(0, +) } ?? 0 }
            let typical = amounts.sorted()[amounts.count / 2]
            let missing = amounts.indices.filter { amounts[$0] <= typical * 0.05 }
            guard Double(missing.count) <= Double(chars.count) * 0.1 else { continue }
            if !missing.isEmpty {
                // Pixels away from the brightness most of the box has.
                let glyph = spans.map { span -> Double in
                    guard let span else { return 0 }
                    var values: [Int] = []
                    for a in span { for c in band { values.append(pixel(a, c)) } }
                    let median = values.sorted()[values.count / 2]
                    return Double(values.filter { abs($0 - median) > 32 }.count)
                }
                let typicalGlyph = glyph.sorted()[glyph.count / 2]
                guard !missing.contains(where: { glyph[$0] >= typicalGlyph * 0.5 }) else { continue }
            }

            // The cell size and offset whose boundaries fall in the gaps. Full-width cells are about
            // as long as the text is thick (kana and flat kanji like 一 less), and the line has at least
            // about as many cells as characters (fewer only where a run of dots or dashes was read as
            // more characters than are drawn): a size of several cells can fit the gaps too.
            let length = Double(a1 - a0)
            let thickness = Double(band.count)
            var pitch = thickness * 0.6
            while pitch <= min(thickness * 1.5, length / cells * 1.2) {
                if length / pitch >= 2.5 {
                    var phase = 0.0
                    while phase < pitch {
                        var sum = 0.0, count = 0
                        var t = phase
                        while t <= length {
                            sum += energy[Int(t)]
                            count += 1
                            t += pitch
                        }
                        let score = sum / Double(max(count, 1)) / mean
                        if score < best?.score ?? .infinity { best = (score, pitch, phase, level) }
                        phase += 1
                    }
                }
                pitch += max(0.25, pitch / 400)
            }
        }
        guard let best, best.score < 0.25 else { return narrowed() }
        let length = Double(a1 - a0)

        // Assign the characters to half-cells in order (a half-width character takes one, a full-width
        // one two). A character goes in a cell with text in it, and a cell with text is left empty only
        // when that helps match where Live Text put the characters (the text there wasn't recognized).
        // Live Text's boxes can all be off by most of a cell, so they're compared after removing a
        // common offset, and by their start, since a box that absorbed a missed character grows past it.
        let half = best.pitch / 2
        let origin = Double(a0) + best.phase - best.pitch
        let units = Int(((length - best.phase) / best.pitch + 2).rounded(.up)) * 2
        let widths = chars.map { isFullWidth($0.text) ? 2 : 1 }
        let starts = chars.map { vertical ? Double($0.box.minY) : Double($0.box.minX) }
        let ends = chars.map { vertical ? Double($0.box.maxY) : Double($0.box.maxX) }
        let strokeBand = strokes(level: best.level)
        let band = strokeBand.map { $0.first...$0.last } ?? c0...(c1 - 1)
        // The engines' line boxes can cut off the outer stroke of a bracket at either end ("「" at the start, "」" at the
        // end). Where the character read there is one, a half-cell the box cuts is measured on its part inside (unless
        // that's only a sliver, where a few pixels of the next glyph would be enough), and the cell can have its ink a
        // little past the box. Not where it's another character: there that ink would more often be a character the
        // engine missed (an opening bracket, a dash), which the ones it read shouldn't move into.
        let isBracket = { (char: Char, categories: [Unicode.GeneralCategory]) in
            char.text.unicodeScalars.allSatisfy { categories.contains($0.properties.generalCategory) }
        }
        let cutAtStart = isBracket(chars[chars.startIndex], [.openPunctuation, .initialPunctuation])
        let cutAtEnd = isBracket(chars[chars.endIndex - 1], [.closePunctuation, .finalPunctuation])
        let margin = Int(best.pitch / 4)
        // How much ink a half-cell has (over 1 for text), within the line box or also `past` it where it can be cut.
        func ink(_ unit: Int, past: Bool) -> Double {
            let from = past && cutAtStart ? max(a0 - margin, 0) : a0
            let to = past && cutAtEnd ? min(a1 + margin, vertical ? image.height : image.width) : a1
            let cellStart = Int(origin + Double(unit) * half), cellEnd = Int(origin + Double(unit + 1) * half)
            let start = max(cellStart, from), end = max(min(cellEnd, to), start)
            var count = 0
            for a in start..<end {
                for c in stride(from: band.lowerBound, through: band.upperBound, by: 2) where abs(pixel(a, c) - best.level) <= 32 { count += 1 }
            }
            // Thin glyphs (an ellipsis's dots, a closing bracket) have little ink in a half-cell.
            let cut = start > cellStart && cutAtStart || end < cellEnd && cutAtEnd
            return Double(count) / (Double(band.count) * 0.015 * (cut ? max(Double(end - start), half / 2) : half) / 2)
        }
        let unitInk = (0..<units).map { ink($0, past: false) > 1 }
        // How far a half-cell is from empty, for placing a character in it: a faint glyph (a small "。") can have a
        // little less ink than counts as text.
        let fill = (0..<units).map { min(max(ink($0, past: true) * 2 - 1, 0), 1) }
        guard units > 0 else { return narrowed() }
        // A run of dots, dashes or tildes is one item, which takes from one cell up to one per character:
        // Live Text often reads an ellipsis or a long dash as more characters than the cells it's drawn
        // in (e.g. "……" as seven "・"). As when matching WebSocket lines (see web/src/lib/ocr-layer.js).
        var items: [Range<Int>] = []
        for index in chars.indices {
            if let last = items.last, let kind = lookalikeKind(chars[index].text), kind == lookalikeKind(chars[last.lowerBound].text) {
                items[items.count - 1] = last.lowerBound..<(index + 1)
            } else {
                items.append(index..<(index + 1))
            }
        }
        let m = items.count
        let emptyCost = best.pitch
        let skipInkCost = best.pitch * 0.6
        // Full-width characters half a cell off the grid: a half-width character puts the ones before or
        // after it there (e.g. "「8時"), so they can be, but only next to one, and starting off the grid
        // costs a little (lines without half-width characters stay on it). The grid fits most of the line,
        // so the characters off it before a half-width one are fewer than half of them.
        let offGridCost = best.pitch * 0.3
        let widenCost = best.pitch * 0.1
        let inkSkipped = { (from: Int, to: Int) -> Double in
            from < to ? Double((from..<to).filter { unitInk[$0] }.count) / 2 * skipInkCost : 0
        }

        func assign(offset: Double) -> (cost: Double, placements: [(start: Int, width: Int)])? {
            // cost[i][e * 3 + p]: best cost placing items 0...i with item i ending at unit e, where p is 0 on
            // the grid, 1 off it before a half-width character and 2 off it after one (see offGridCost).
            var cost = [[Double]](repeating: [Double](repeating: .infinity, count: (units + 1) * 3), count: m)
            var from = [[(state: Int, start: Int)]](repeating: [(state: Int, start: Int)](repeating: (-1, -1), count: (units + 1) * 3), count: m)
            // Whether fewer than half of the items up to `item` are off the grid on the best way to its `state`.
            func isMinority(_ item: Int, _ state: Int) -> Bool {
                var count = 0, item = item, state = state
                while item >= 0, state >= 0, state % 3 != 0 {
                    count += 1
                    state = from[item][state].state
                    item -= 1
                }
                return count * 2 < m
            }
            for i in 0..<m {
                let first = items[i].lowerBound
                // Full-width characters take whole cells, half-width ones half. A character read as half-width
                // can also take a whole cell, as a full-width one: engines read full-width digits and letters
                // (e.g. "２挺") as ASCII ones.
                let step = widths[first]
                let single = step == 1 && items[i].count == 1
                let widthOptions = single ? [1, 2] : Array(stride(from: step, through: step * items[i].count, by: step))
                for width in widthOptions {
                    // Whether the item is placed as half-width characters.
                    let kind = single ? width : step
                    for start in stride(from: 0, through: units - width, by: 1) {
                        let end = start + width
                        var place = abs(starts[first] - offset - (origin + Double(start) * half))
                        place += emptyCost * (1 - (start..<(start + width)).map { fill[$0] }.max()!)
                        // Read as half-width, so it's more likely to be one.
                        if kind != step {
                            place += widenCost
                        }
                        // How many cells a run takes is otherwise a tie when its cells look alike (e.g.
                        // an ellipsis's dots are too thin to count as text): then it ends where it was read.
                        if items[i].count > 1 {
                            place += abs(ends[items[i].upperBound - 1] - offset - (origin + Double(end) * half)) * 0.01
                        }
                        func consider(_ total: Double, _ p: Int, from previous: Int) {
                            let state = end * 3 + p
                            if total < cost[i][state] {
                                cost[i][state] = total
                                from[i][state] = (previous, start)
                            }
                        }
                        let offGrid = kind == 2 && start % 2 == 1
                        if i == 0 {
                            consider(place + inkSkipped(0, start) + (offGrid ? offGridCost : 0), offGrid ? 1 : 0, from: -1)
                            continue
                        }
                        for previousEnd in 0...start {
                            for p in 0..<3 {
                                let state = previousEnd * 3 + p
                                guard cost[i - 1][state].isFinite else { continue }
                                let total = cost[i - 1][state] + inkSkipped(previousEnd, start) + place
                                let adjacent = start == previousEnd
                                if !offGrid {
                                    // Back on the grid: off-grid characters before a half-width one need it
                                    // right after them.
                                    if p == 0 || p == 2 && isMinority(i - 1, state) || p == 1 && kind == 1 && adjacent && isMinority(i - 1, state) {
                                        consider(total, 0, from: state)
                                    }
                                } else if p == 1 {
                                    if adjacent { consider(total, 1, from: state) }
                                } else if p == 2 || previousEnd % 2 == 1 {
                                    // After a half-width character (an odd end on the grid is one).
                                    consider(total, 2, from: state)
                                } else {
                                    consider(total + offGridCost, 1, from: state)
                                }
                            }
                        }
                    }
                }
            }
            // Text after the last item that it didn't take counts as skipped too.
            let finalCost = (0...units).map { end -> (cost: Double, state: Int) in
                let candidates = [end * 3, end * 3 + 2].filter { cost[m - 1][$0].isFinite && ($0 % 3 == 0 || isMinority(m - 1, $0)) }
                let best = candidates.min { cost[m - 1][$0] < cost[m - 1][$1] } ?? end * 3
                return (cost[m - 1][best] + inkSkipped(end, units), best)
            }
            guard let bestEnd = finalCost.indices.min(by: { finalCost[$0].cost < finalCost[$1].cost }), finalCost[bestEnd].cost.isFinite else { return nil }
            let total = finalCost[bestEnd].cost
            var state = finalCost[bestEnd].state
            var end = bestEnd
            var placements = [(start: Int, width: Int)](repeating: (0, 0), count: m)
            for i in stride(from: m - 1, through: 0, by: -1) {
                let start = from[i][state].start
                placements[i] = (start, end - start)
                state = from[i][state].state
                end = state / 3
            }
            return (total, placements)
        }
        var assignment: (cost: Double, placements: [(start: Int, width: Int)])?
        for step in -18...18 {
            if let candidate = assign(offset: Double(step) * best.pitch / 20), candidate.cost < assignment?.cost ?? .infinity {
                assignment = candidate
            }
        }
        guard let assignment else { return narrowed() }
        // Characters a whole cell or more past either end of the line box (punctuation there leaves less of its cell
        // without ink) don't fit in the line on this grid: then the text isn't evenly spaced, like a proportional
        // font's, whose small kana and punctuation are narrower than the other characters. Only characters read where
        // the text is count, with ink in most of their box (Live Text reads things that aren't, e.g. a "™" before a
        // name, whose box reaches into the name), and of their cells those with ink if any (a run of dots can take
        // empty cells, see above).
        let read = items.indices.filter { item in
            let from = max(Int(((starts[items[item].lowerBound] - origin) / half).rounded(.down)), 0)
            let to = min(Int(((ends[items[item].upperBound - 1] - origin) / half).rounded(.up)), units)
            return from < to && (from..<to).filter { unitInk[$0] }.count * 2 >= to - from
        }
        if let first = read.first.map({ assignment.placements[$0] }), let last = read.last.map({ assignment.placements[$0] }) {
            let firstCells = first.start..<(first.start + first.width), lastCells = last.start..<(last.start + last.width)
            let start = firstCells.first { fill[$0] > 0 } ?? first.start
            let end = lastCells.last { fill[$0] > 0 }.map { $0 + 1 } ?? lastCells.upperBound
            if origin + Double(start) * half <= Double(a0) - best.pitch || origin + Double(end) * half >= Double(a1) + best.pitch {
                return narrowed()
            }
        }

        // Across the line, keep only the part with strokes. Only ever shrink it: beyond it are the
        // neighboring lines.
        let cross = strokeBand.map { (Double($0.first), Double($0.last + 1)) } ?? (Double(c0), Double(c1))

        // The characters of a run share its cells evenly.
        var result: [Char] = []
        for (item, placement) in zip(items, assignment.placements) {
            let size = Double(placement.width) * half / Double(item.count)
            for (offset, index) in item.enumerated() {
                let start = origin + Double(placement.start) * half + Double(offset) * size
                let box = vertical
                    ? CGRect(x: cross.0, y: start, width: cross.1 - cross.0, height: size)
                    : CGRect(x: start, y: cross.0, width: size, height: cross.1 - cross.0)
                result.append(Char(text: chars[index].text, box: box))
            }
        }
        return result
    }

    /// Which of dots, dashes or tildes a character is (also an ellipsis, as dots), or nil: Live Text
    /// reads runs of them as more or fewer characters than are drawn. The same kinds as LOOKALIKES in
    /// web/src/lib/ocr-layer.js.
    static func lookalikeKind(_ text: String) -> Int? {
        let key = text.precomposedStringWithCompatibilityMapping
        guard !key.isEmpty else { return nil }
        return [".・·⋯", "-‐‑‒–—―─━ー", "~〜"].firstIndex { kind in key.allSatisfy { kind.contains($0) } }
    }
}
