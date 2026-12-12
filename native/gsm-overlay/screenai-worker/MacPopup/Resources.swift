import Foundation

/// Read the original ScreenAI component in place. The worker ships tensor descriptions only.
struct Resources {
    let root: URL
    let metadata: URL

    func url(_ name: String) -> URL {
        if name == "langid.json" || name == "recognizers.json" { return metadata.appendingPathComponent(name) }
        return root.appendingPathComponent(name)
    }

    /// Nil when the file is missing or empty.
    func read(_ relativePath: String) -> [UInt8]? {
        guard let data = try? Data(contentsOf: url(relativePath)), !data.isEmpty else { return nil }
        return [UInt8](data)
    }
}

struct ScreenAIError: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}
