import Foundation

/// Borrowed until the next call on this interpreter. Each batch keeps its
/// interpreter checked out until it has copied the dense heads and top logits.
struct Tensor {
    let shape: [Int]
    let bytes: UnsafeBufferPointer<UInt8>

    init(_ tensor: UnsafeMutableRawPointer, isFloat: Bool) throws {
        let dims = TfLiteTensorNumDims(tensor)
        guard (1...4).contains(dims), TfLiteTensorType(tensor) == (isFloat ? 1 : 3),
              let data = TfLiteTensorData(tensor) else { throw ScreenAIError("Unsupported output") }
        shape = (0..<dims).map { Int(TfLiteTensorDim(tensor, $0)) }
        let n = TfLiteTensorByteSize(tensor)
        guard n == shape.reduce(1, *) * (isFloat ? 4 : 1) else { throw ScreenAIError("Bad tensor shape") }
        bytes = UnsafeBufferPointer(start: data.assumingMemoryBound(to: UInt8.self), count: n)
    }
}

/// Chrome exposes the TensorFlow Lite C API alongside PerformOCR. Use the original
/// quantized graphs, including the detector's four inputs in one invocation.
final class Interpreter {
    private let model: UnsafeMutableRawPointer
    private let data: NSData  // TfLiteModelCreate borrows this buffer.
    private let interpreter: UnsafeMutableRawPointer
    private let delegate: UnsafeMutableRawPointer
    private var last: [[Int32]] = []
    private let outputs: [String]
    private let isDetector: Bool

    init(_ path: URL, metadata: URL, detector: Bool) throws {
        data = try NSData(contentsOf: path, options: .mappedIfSafe)
        let json = try Data(contentsOf: metadata.appendingPathComponent("names.json"))
        let names = try JSONDecoder().decode([String: [String: [String]]].self, from: json)
        guard let outputNames = names[path.deletingPathExtension().lastPathComponent]?["output"] else {
            throw ScreenAIError("Unknown model")
        }
        outputs = outputNames
        isDetector = detector
        guard let options = TfLiteInterpreterOptionsCreate() else { throw ScreenAIError("No TFLite options") }
        defer { TfLiteInterpreterOptionsDelete(options) }
        guard let m = TfLiteModelCreate(data.bytes, data.length) else { throw ScreenAIError("Cannot open \(path)") }
        model = m
        guard let d = Self.makeDelegate() else {
            TfLiteModelDelete(m)
            throw ScreenAIError("No XNNPACK")
        }
        delegate = d
        // Keep operations outside the explicit XNNPACK delegate single-threaded.
        TfLiteInterpreterOptionsSetNumThreads(options, 1)
        TfLiteInterpreterOptionsAddDelegate(options, d)
        guard let i = TfLiteInterpreterCreate(m, options) else {
            TfLiteXNNPackDelegateDelete(d)
            TfLiteModelDelete(m)
            throw ScreenAIError("Cannot load \(path)")
        }
        interpreter = i
    }

    private static func makeDelegate() -> UnsafeMutableRawPointer? {
        #if os(Linux) || os(macOS)
        // A different component can change the size of the struct returned
        // by value. Only use that ABI with the matching TFLite release.
        #if os(Linux)
        let version = "2.22.0"
        #else
        let version = "2.11.0"
        #endif
        if let current = TfLiteVersion(), String(cString: current) == version {
            var options = TfLiteXNNPackDelegateOptionsDefault()
            options.num_threads = Int32(min(4, max(1, ProcessInfo.processInfo.activeProcessorCount)))
            return TfLiteXNNPackDelegateCreate(&options)
        }
        #endif
        return TfLiteXNNPackDelegateCreate(nil)
    }

    deinit {
        TfLiteInterpreterDelete(interpreter)
        TfLiteXNNPackDelegateDelete(delegate)
        TfLiteModelDelete(model)
    }

    func run(_ shapes: [[Int32]], fill: (Int, UnsafeMutablePointer<UInt8>) -> Void) throws -> [String: Tensor] {
        let it = interpreter
        guard TfLiteInterpreterGetInputTensorCount(it) == shapes.count,
              TfLiteInterpreterGetOutputTensorCount(it) == outputs.count else { throw ScreenAIError("Unexpected model") }
        if shapes != last {
            for (k, dims) in shapes.enumerated() {
                guard TfLiteInterpreterResizeInputTensor(it, Int32(k), dims, Int32(dims.count)) == 0 else {
                    throw ScreenAIError("Resize failed")
                }
            }
            guard TfLiteInterpreterAllocateTensors(it) == 0 else { throw ScreenAIError("Allocation failed") }
            last = shapes
        }
        for (k, dims) in shapes.enumerated() {
            guard let input = TfLiteInterpreterGetInputTensor(it, Int32(k)), TfLiteTensorType(input) == 3,
                  TfLiteTensorByteSize(input) == dims.map(Int.init).reduce(1, *),
                  let p = TfLiteTensorData(input) else { throw ScreenAIError("Bad input") }
            p.initializeMemory(as: UInt8.self, repeating: 0, count: TfLiteTensorByteSize(input))
            fill(k, p.assumingMemoryBound(to: UInt8.self))
        }
        guard TfLiteInterpreterInvoke(it) == 0 else { throw ScreenAIError("Inference failed") }
        var result = [String: Tensor]()
        for (k, name) in outputs.enumerated() {
            guard let output = TfLiteInterpreterGetOutputTensor(it, Int32(k)) else { throw ScreenAIError("No \(name)") }
            result[name] = try Tensor(output, isFloat: isDetector)
        }
        return result
    }
}

final class BatchPool {
    private let url: URL, metadata: URL
    private let lock = NSLock()
    private var pool = [Interpreter]()

    init(_ url: URL, metadata: URL) {
        self.url = url
        self.metadata = metadata
    }

    func take() throws -> Interpreter {
        if let it = lock.withLock({ pool.popLast() }) { return it }
        return try Interpreter(url, metadata: metadata, detector: false)
    }

    func give(_ it: Interpreter) { lock.withLock { pool.append(it) } }
}
