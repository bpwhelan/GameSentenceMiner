/// 8-bit gray image, rows packed (stride == width).
#[derive(Clone, Default)]
pub struct GrayImage {
    pub width: usize,
    pub height: usize,
    pub data: Vec<u8>,
}

impl GrayImage {
    pub fn new(width: usize, height: usize) -> Self {
        Self {
            width,
            height,
            data: vec![0; width * height],
        }
    }

    pub fn from_raw(width: usize, height: usize, data: Vec<u8>) -> Self {
        debug_assert_eq!(data.len(), width * height);
        Self {
            width,
            height,
            data,
        }
    }

    /// Copies `rows` runs of `count` bytes from `src` (starting at `src_start`, `src_stride` apart)
    /// into `dst` (starting at `dst_start`, `dst_stride` apart).
    #[inline]
    #[allow(clippy::too_many_arguments)]
    pub fn copy_rows(
        src: &[u8],
        src_start: usize,
        src_stride: usize,
        dst: &mut [u8],
        dst_start: usize,
        dst_stride: usize,
        count: usize,
        rows: usize,
    ) {
        if count == 0 {
            return;
        }
        for y in 0..rows {
            let s = src_start + y * src_stride;
            let d = dst_start + y * dst_stride;
            dst[d..d + count].copy_from_slice(&src[s..s + count]);
        }
    }
}
