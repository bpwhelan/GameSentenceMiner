//! Borrow either capture format without copying the full image for each pass.
use anyhow::{Result, bail};
use image::{DynamicImage, GrayImage, ImageEncoder, RgbaImage, imageops};
use std::borrow::Cow;

#[derive(Clone, Copy)]
pub(super) enum Pixels<'a> {
    Rgba(&'a RgbaImage),
    Gray(&'a GrayImage),
}

impl<'a> Pixels<'a> {
    pub fn from_frame(frame: &'a DynamicImage) -> Result<Self> {
        match frame {
            DynamicImage::ImageRgba8(image) => Ok(Self::Rgba(image)),
            DynamicImage::ImageLuma8(image) => Ok(Self::Gray(image)),
            _ => bail!("Unsupported OCR pixel format"),
        }
    }

    pub fn dimensions(self) -> (u32, u32) {
        match self {
            Self::Rgba(image) => image.dimensions(),
            Self::Gray(image) => image.dimensions(),
        }
    }

    pub fn rgba(self) -> Cow<'a, RgbaImage> {
        match self {
            Self::Rgba(image) => Cow::Borrowed(image),
            Self::Gray(image) => {
                use image::buffer::ConvertBuffer;
                Cow::Owned(image.convert())
            }
        }
    }

    pub fn resize(self, w: u32, h: u32, filter: imageops::FilterType) -> DynamicImage {
        match self {
            Self::Rgba(image) => imageops::resize(image, w, h, filter).into(),
            Self::Gray(image) => imageops::resize(image, w, h, filter).into(),
        }
    }

    pub fn png(self) -> Result<Vec<u8>> {
        use image::ExtendedColorType::{L8, Rgba8};
        let (w, h) = self.dimensions();
        let gray;
        let (bytes, format): (&[u8], _) = match self {
            Self::Gray(image) => (image.as_raw(), L8),
            // Composite OCR and other RGBA-only callers can also supply gray
            // pixels. Collapse only when decoded color AND alpha are identical.
            Self::Rgba(image)
                if image
                    .as_raw()
                    .chunks_exact(4)
                    .all(|p| p[0] == p[1] && p[1] == p[2] && p[3] == 255) =>
            {
                gray = image
                    .as_raw()
                    .chunks_exact(4)
                    .map(|p| p[0])
                    .collect::<Vec<_>>();
                (&gray, L8)
            }
            Self::Rgba(image) => (image.as_raw(), Rgba8),
        };
        let mut buf = Vec::new();
        image::codecs::png::PngEncoder::new(&mut buf).write_image(bytes, w, h, format)?;
        Ok(buf)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uploads_use_one_channel_only_when_lossless() {
        let gray = GrayImage::from_raw(4, 1, vec![0, 11, 192, 255]).unwrap();
        let mut rgba = Pixels::Gray(&gray).rgba().into_owned();
        for input in [Pixels::Gray(&gray), Pixels::Rgba(&rgba)] {
            let decoded = image::load_from_memory(&input.png().unwrap()).unwrap();
            assert_eq!(decoded.as_luma8(), Some(&gray));
            assert_eq!(decoded.into_rgba8(), rgba);
        }
        for last in [[255, 254, 255, 255], [255, 255, 255, 254]] {
            rgba.get_pixel_mut(3, 0).0 = last;
            let bytes = Pixels::Rgba(&rgba).png().unwrap();
            let decoded = image::load_from_memory(&bytes).unwrap();
            assert_eq!(decoded.as_rgba8(), Some(&rgba));
        }
    }
}
