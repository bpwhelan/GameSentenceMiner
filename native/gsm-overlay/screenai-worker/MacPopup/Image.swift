import Foundation

/// 8-bit gray image, rows packed (stride == width).
struct GrayImage {
    var width = 0, height = 0
    var data: [UInt8] = []

    init() {}

    init(width: Int, height: Int, data: [UInt8]? = nil) {
        self.width = width
        self.height = height
        self.data = data ?? [UInt8](repeating: 0, count: width * height)
    }

    /// Copies `rows` runs of `count` bytes from `src` (starting at `srcStart`, `srcStride` apart) into `dst`
    /// (starting at `dstStart`, `dstStride` apart).
    static func copyRows(_ src: [UInt8], _ srcStart: Int, _ srcStride: Int, _ dst: inout [UInt8], _ dstStart: Int,
                         _ dstStride: Int, count: Int, rows: Int) {
        guard count > 0 else { return }
        src.withUnsafeBufferPointer { s in
            dst.withUnsafeMutableBufferPointer { d in
                for y in 0..<rows {
                    (d.baseAddress! + dstStart + y * dstStride).update(from: s.baseAddress! + srcStart + y * srcStride, count: count)
                }
            }
        }
    }

    subscript(x: Int, y: Int) -> UInt8 {
        get { data[y * width + x] }
        set { data[y * width + x] = newValue }
    }
}
