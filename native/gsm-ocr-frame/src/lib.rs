//! Pixel conversion shared by the capture helper and the in-process OCR path.
//! The helper can send Gray8 without linking any OCR runtimes.

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GrayMode {
    Grayscale,
    /// Rounded 8-bit fixed-point approximation of BT.601 luma.
    #[serde(alias = "screen_ai")]
    Bt601,
}

impl GrayMode {
    /// Shared with the WGC and replay Gray8 shaders.
    pub fn shader_id(self) -> u32 {
        match self {
            Self::Grayscale => 1,
            Self::Bt601 => 2,
        }
    }

    pub fn convert(self, rgba: &[u8]) -> Vec<u8> {
        let mut out = vec![0; rgba.len() / 4];
        self.write(&mut out, rgba);
        out
    }

    pub fn write(self, out: &mut [u8], rgba: &[u8]) {
        assert_eq!(out.len(), rgba.len() / 4);
        debug_assert_eq!(rgba.len() % 4, 0);
        let pixels = rgba.chunks_exact(4);
        match self {
            // Match image::imageops::grayscale, including integer truncation.
            Self::Grayscale => out.iter_mut().zip(pixels).for_each(|(l, p)| {
                *l = ((2126 * u32::from(p[0]) + 7152 * u32::from(p[1]) + 722 * u32::from(p[2]))
                    / 10000) as u8;
            }),
            // BT.601 weights scaled by 256, with rounding to nearest.
            Self::Bt601 => out.iter_mut().zip(pixels).for_each(|(l, p)| {
                *l = ((77 * u32::from(p[0]) + 150 * u32::from(p[1]) + 29 * u32::from(p[2]) + 128)
                    >> 8) as u8;
            }),
        }
    }
}
