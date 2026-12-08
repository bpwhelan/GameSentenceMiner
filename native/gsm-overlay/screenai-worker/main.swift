// Binary stdin/stdout protocol shared with engines/screenai/worker.rs.
// A bad request or failed interpreter ends this worker. GSM can safely retry via PerformOCR.
import Foundation
#if canImport(CoreGraphics)
import CoreGraphics
#endif

private let input = FileHandle.standardInput
private let output = FileHandle.standardOutput

private struct EndOfStream: Error {}

private func read(_ count: Int) throws -> Data {
    var data = Data()
    while data.count < count {
        guard let part = try input.read(upToCount: count - data.count), !part.isEmpty else {
            throw EndOfStream()
        }
        data.append(part)
    }
    return data
}

private func rect(_ box: CGRect) -> ProtoWriter {
    var r = ProtoWriter()
    let x = Int(floor(box.minX)), y = Int(floor(box.minY))
    r.int(1, x)
    r.int(2, y)
    r.int(3, Int(ceil(box.maxX)) - x)
    r.int(4, Int(ceil(box.maxY)) - y)
    return r
}

private func annotate(_ lines: [ScreenAIEngine.Line], language: String, image: GrayImage) -> [UInt8] {
    let frame = CGRect(x: 0, y: 0, width: image.width, height: image.height)
    // MacPopup's exact-box layout takes normalized inputs. Working in pixels with
    // a unit scale leaves the tilt, spacing and ordering calculations unchanged.
    let items = lines.map { line -> (ScreenAIEngine.Line, OCRLayout.Line) in
        let words = line.words.flatMap { word -> [(String, CGRect)] in
            word.symbols.isEmpty ? [(word.text, word.box.bounds)] : word.symbols.map { ($0.text, $0.box.bounds) }
        }
        let item = RecognizedLine(text: line.text, box: line.box.bounds, words: words,
                                  corners: line.box.angle == 0 ? nil : line.box.corners)
        var layout = OCRLayout.layOut(item, image: image, size: CGSize(width: 1, height: 1),
                                     exactBoxes: true, toWindow: { $0 })
        if line.vertical { layout.vertical = true }
        return (line, layout)
    }
    var page = ProtoWriter()
    for (line, layout) in OCRLayout.inReadingOrder(items, line: { $0.1 }) {
        let bounds = layout.box.intersection(frame)
        guard !bounds.isEmpty, !line.text.isEmpty else { continue }
        var row = ProtoWriter()
        func add(_ text: String, _ box: CGRect) {
            let clipped = box.intersection(frame)
            guard !clipped.isEmpty, !text.allSatisfy(\.isWhitespace) else { return }
            var word = ProtoWriter()
            word.message(2, rect(clipped))
            word.string(3, text)
            row.message(1, word)
        }
        // GSM inserts spaces between word boxes for space-delimited languages.
        // Keep their true word boundaries and pass individual lookup cells for CJK.
        if ["ja", "zh", "yue", "ko"].contains(language) {
            for c in layout.chars { add(c.text, c.box) }
        } else {
            for word in line.words { add(word.text, word.box.bounds) }
        }
        row.message(2, rect(bounds))
        row.string(3, line.text)
        row.int(7, layout.vertical ? 3 : 1)
        page.message(2, row)
    }
    return page.bytes
}

private func serve() throws {
    guard CommandLine.arguments.count == 3 else { throw ScreenAIError("Expected models and metadata") }
    let models = URL(fileURLWithPath: CommandLine.arguments[1])
    #if os(Linux)
    if let error = gsm_screenai_load_library(models.appendingPathComponent("libchromescreenai.so").path) {
        throw ScreenAIError(String(cString: error))
    }
    #endif
    let engine = try ScreenAIEngine(modelsDirectory: models,
                                    metadata: URL(fileURLWithPath: CommandLine.arguments[2]))
    try output.write(contentsOf: Data("GSA1".utf8))
    while true {
        let header = try read(12)
        let fields = header.withUnsafeBytes { raw in
            [0, 4, 8].map { Int(UInt32(littleEndian: raw.loadUnaligned(fromByteOffset: $0, as: UInt32.self))) }
        }
        let (width, height, length) = (fields[0], fields[1], fields[2])
        guard (1..<32768).contains(width), (1..<32768).contains(height),
              width * height <= 64 * 1024 * 1024, length <= 128 else { throw ScreenAIError("Invalid frame") }
        let language = String(decoding: try read(length), as: UTF8.self)
        let gray = GrayImage(width: width, height: height, data: Array(try read(width * height)))
        let lines = try engine.recognize(gray, recognizers: OCRLanguage.screenAIRecognizers(for: language))
        let payload = annotate(lines, language: language, image: gray)
        guard payload.count <= 16 * 1024 * 1024 else { throw ScreenAIError("Oversized reply") }
        var reply = withUnsafeBytes(of: UInt32(payload.count).littleEndian) { Data($0) }
        reply.append(contentsOf: payload)
        try output.write(contentsOf: reply)
    }
}

do {
    try serve()
} catch is EndOfStream {
    // The parent closed its end of the pipe.
} catch {
    try? FileHandle.standardError.write(contentsOf: Data("ScreenAI worker: \(error.localizedDescription)\n".utf8))
    exit(1)
}
