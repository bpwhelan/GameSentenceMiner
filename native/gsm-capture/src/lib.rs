//! Process-wide capture sessions shared by all native consumers.
#[cfg(windows)]
mod wgc;
#[cfg(windows)]
pub use gsm_window_geometry::{has_visible_owner, WindowGeometry};
#[cfg(windows)]
pub use wgc::{gpu_gray_readbacks, statistics, Capture};
#[cfg(target_os = "linux")]
pub mod linux;
pub mod obs;
#[cfg(target_os = "linux")]
pub use linux::Capture;
/// One-shot thumbnails use the same session registry as long-lived consumers.
pub fn window_image(window: &xcap::Window, state: &mut Capture) -> Result<RgbaImage, String> {
    window_image_shared(window, state).map(|image| Arc::unwrap_or_clone(image).into_rgba8())
}
pub fn window_image_shared(
    window: &xcap::Window,
    state: &mut Capture,
) -> Result<Arc<DynamicImage>, String> {
    #[cfg(windows)]
    {
        let id = window.id().map_err(|e| e.to_string())?;
        state.window(id.into()).map(|(image, _)| image)
    }
    #[cfg(target_os = "linux")]
    {
        let id = window.id().map_err(|e| e.to_string())?;
        state
            .window(id.into(), window.pid().ok().map(u64::from))
            .map(|(image, _)| Arc::new(image.into()))
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let _ = state;
        Ok(Arc::new(
            window.capture_image().map_err(|e| e.to_string())?.into(),
        ))
    }
}
pub fn monitor_image(monitor: &xcap::Monitor, state: &mut Capture) -> Result<RgbaImage, String> {
    #[cfg(windows)]
    {
        let bounds = [
            monitor.x().map_err(|e| e.to_string())? as f64,
            monitor.y().map_err(|e| e.to_string())? as f64,
            monitor.width().map_err(|e| e.to_string())? as f64,
            monitor.height().map_err(|e| e.to_string())? as f64,
        ];
        state
            .monitor(bounds)
            .map(|image| Arc::unwrap_or_clone(image).into_rgba8())
    }
    #[cfg(not(windows))]
    {
        let _ = state;
        monitor.capture_image().map_err(|e| e.to_string())
    }
}
#[cfg(windows)]
pub mod desktop;
/// Fresh physical desktop pixels, with the virtual desktop's possibly negative origin.
pub struct DesktopSnapshot {
    pub left: i32,
    pub top: i32,
    pub image: RgbaImage,
}
/// A one-shot desktop read, with no persistent capture session or idle work.
#[cfg(windows)]
pub fn desktop_snapshot() -> Result<DesktopSnapshot, String> {
    let (bitmap, left, top) = desktop::capture()?;
    let (width, height) = bitmap.dimensions();
    Ok(DesktopSnapshot {
        left,
        top,
        image: bitmap.crop_rgba([0, 0, width, height]),
    })
}
#[cfg(not(windows))]
pub fn desktop_snapshot() -> Result<DesktopSnapshot, String> {
    let frames = xcap::Monitor::all()
        .map_err(|e| e.to_string())?
        .iter()
        .map(|m| {
            Ok((
                m.x().map_err(|e| e.to_string())?,
                m.y().map_err(|e| e.to_string())?,
                m.capture_image().map_err(|e| e.to_string())?,
            ))
        })
        .collect::<Result<Vec<_>, String>>()?;
    let left = frames
        .iter()
        .map(|(x, _, _)| *x)
        .min()
        .ok_or("No desktop displays")?;
    let top = frames.iter().map(|(_, y, _)| *y).min().unwrap();
    let right = frames
        .iter()
        .map(|(x, _, i)| *x as i64 + i.width() as i64)
        .max()
        .unwrap();
    let bottom = frames
        .iter()
        .map(|(_, y, i)| *y as i64 + i.height() as i64)
        .max()
        .unwrap();
    let (width, height) = ((right - left as i64) as u32, (bottom - top as i64) as u32);
    if width as u64 * height as u64 > 64_000_000 || width > 32767 || height > 32767 {
        return Err("Desktop is too large for area selection".into());
    }
    let mut image = RgbaImage::new(width, height);
    for (x, y, frame) in frames {
        image::imageops::replace(&mut image, &frame, (x - left) as i64, (y - top) as i64);
    }
    Ok(DesktopSnapshot { left, top, image })
}

use fast_image_resize::Resizer;
use image::{DynamicImage, RgbaImage};
use std::borrow::Cow;
use std::cell::RefCell;
use std::sync::Arc;

thread_local! {
    static OCR_RESIZER: RefCell<Resizer> = RefCell::new(Resizer::new());
}

/// OCR workers outlive their capture sessions. Return the full-size scratch
/// plane on the worker thread when it releases its other capture resources.
pub fn release_ocr_resize_buffers() {
    OCR_RESIZER.with_borrow_mut(Resizer::reset_internal_buffers);
}

pub fn scale_for_ocr(image: DynamicImage, scale: f64) -> DynamicImage {
    scale_ocr_input(Cow::Owned(image), scale).into_owned()
}

/// The full-resolution image may still be needed for the second pass.
/// Resize straight from its pixels and preserve ownership for a no-op resize.
pub fn scale_ocr_input(image: Cow<'_, DynamicImage>, scale: f64) -> Cow<'_, DynamicImage> {
    use fast_image_resize::{FilterType, ResizeAlg, ResizeOptions};

    if scale >= 1. || image.as_bytes().is_empty() {
        return image;
    }
    let width = (image.width() as f64 * scale).max(1.) as u32;
    let height = (image.height() as f64 * scale).max(1.) as u32;
    let mut scaled = DynamicImage::new(width, height, image.color());
    // Match the previous triangle filter with independent RGBA channels.
    let options = ResizeOptions::new()
        .resize_alg(ResizeAlg::Convolution(FilterType::Bilinear))
        .use_alpha(false);
    let resized = OCR_RESIZER
        .with_borrow_mut(|resizer| resizer.resize(image.as_ref(), &mut scaled, &options));
    if resized.is_err() {
        return Cow::Owned(image.resize_exact(
            width,
            height,
            image::imageops::FilterType::Triangle,
        ));
    }
    Cow::Owned(scaled)
}

use serde_json::Value;
#[cfg(not(any(windows, target_os = "linux")))]
#[derive(Default)]
pub struct Capture;
#[cfg(not(any(windows, target_os = "linux")))]
impl Capture {
    pub fn clear(&mut self) {}
}
fn monitor(config: &Value) -> Result<xcap::Monitor, String> {
    let monitors = xcap::Monitor::all().map_err(|e| e.to_string())?;
    let b = &config["settings"]["monitor_to_capture_bounds"];
    let id = config["settings"]["monitor_to_capture_id"]
        .as_str()
        .unwrap_or("");
    monitors
        .iter()
        .find(|m| {
            (!id.is_empty() && m.id().ok().map(|n| n.to_string()).as_deref() == Some(id))
                || (b["left"].as_i64() == m.x().ok().map(i64::from)
                    && b["top"].as_i64() == m.y().ok().map(i64::from)
                    && b["width"].as_u64() == m.width().ok().map(u64::from))
        })
        .cloned()
        .or_else(|| {
            monitors
                .get(
                    config["settings"]["monitor_to_capture"]
                        .as_f64()
                        .unwrap_or(0.)
                        .max(0.) as usize,
                )
                .cloned()
        })
        .ok_or("Selected overlay monitor is unavailable".into())
}
/// Overlay display geometry, also available from the desktop host on Wayland
/// desktops without XRandR.
pub fn monitor_projection(config: &Value) -> Result<[f64; 4], String> {
    let bounds = &config["display_bounds"];
    // The overlay host resolves this rectangle in the capture backend's
    // coordinate space whenever the display layout or selection changes.
    if bounds.is_object() {
        if let (Some(x), Some(y), Some(w), Some(h)) = (
            bounds["left"].as_f64(),
            bounds["top"].as_f64(),
            bounds["width"].as_f64(),
            bounds["height"].as_f64(),
        ) {
            if w > 0. && h > 0. {
                return Ok([x, y, w, h]);
            }
        }
    }
    let m = monitor(config)?;
    Ok([
        m.x().map_err(|e| e.to_string())? as f64,
        m.y().map_err(|e| e.to_string())? as f64,
        m.width().map_err(|e| e.to_string())? as f64,
        m.height().map_err(|e| e.to_string())? as f64,
    ])
}

/// Geometry for an OBS frame, without taking an additional desktop screenshot.
pub fn source_projection(config: &Value) -> Result<([f64; 4], [f64; 4]), String> {
    let bounds = monitor_projection(config)?;
    let Some(id) = config["target_id"].as_u64().filter(|id| *id != 0) else {
        return Ok((bounds, bounds));
    };
    #[cfg(windows)]
    {
        use windows::Win32::{
            Foundation::HWND,
            UI::WindowsAndMessaging::{IsIconic, IsWindow},
        };
        let hwnd = HWND(id as usize as *mut _);
        if unsafe { !IsWindow(Some(hwnd)).as_bool() || IsIconic(hwnd).as_bool() } {
            return Err("Capture target is closed or minimized".into());
        }
        let geometry = WindowGeometry::read(hwnd).map_err(|e| e.to_string())?;
        Ok((bounds, geometry.client_bounds()))
    }
    #[cfg(not(windows))]
    {
        let window = xcap::Window::all()
            .map_err(|e| e.to_string())?
            .into_iter()
            .find(|w| w.id().ok().map(u64::from) == Some(id))
            .ok_or("Capture target closed")?;
        Ok((
            bounds,
            [
                window.x().map_err(|e| e.to_string())? as f64,
                window.y().map_err(|e| e.to_string())? as f64,
                window.width().map_err(|e| e.to_string())? as f64,
                window.height().map_err(|e| e.to_string())? as f64,
            ],
        ))
    }
}
pub fn capture(
    config: &Value,
    background: bool,
    state: &mut Capture,
) -> Result<(RgbaImage, [f64; 4], [f64; 4]), String> {
    capture_shared(config, background, state)
        .map(|(image, monitor, bounds)| (Arc::unwrap_or_clone(image).into_rgba8(), monitor, bounds))
}

pub type SharedCapture = (Arc<DynamicImage>, [f64; 4], [f64; 4]);

/// Borrow cached capture pixels for read-only conversion before scaling or masking.
pub fn capture_shared(
    config: &Value,
    background: bool,
    state: &mut Capture,
) -> Result<SharedCapture, String> {
    #[cfg(not(any(windows, target_os = "linux")))]
    let _ = state;
    #[cfg(target_os = "linux")]
    if !background {
        if let Some(id) = config["target_id"].as_u64() {
            let bounds = monitor_projection(config)?;
            let (image, capture) = state.window(id, config["target_pid"].as_u64())?;
            return Ok((Arc::new(image.into()), bounds, capture));
        }
    }
    #[cfg(windows)]
    let bounds = monitor_projection(config)?;
    #[cfg(not(windows))]
    let (monitor, bounds) = {
        let monitor = monitor(config)?;
        let err = |e: xcap::XCapError| e.to_string();
        let bounds = [
            monitor.x().map_err(err)? as f64,
            monitor.y().map_err(err)? as f64,
            monitor.width().map_err(err)? as f64,
            monitor.height().map_err(err)? as f64,
        ];
        (monitor, bounds)
    };
    let (image, capture) = if background || config["target_id"].is_null() {
        #[cfg(windows)]
        let image = state.monitor(bounds)?;
        #[cfg(not(windows))]
        let image = Arc::new(monitor.capture_image().map_err(|e| e.to_string())?.into());
        (image, bounds)
    } else {
        let id = config["target_id"]
            .as_u64()
            .ok_or("Select a game window before scanning the overlay")?;
        #[cfg(windows)]
        {
            state.window(id)?
        }
        #[cfg(not(windows))]
        {
            let err = |e: xcap::XCapError| e.to_string();
            let window = xcap::Window::all()
                .map_err(err)?
                .into_iter()
                .find(|w| w.id().ok().map(u64::from) == Some(id))
                .ok_or("Overlay game window is closed")?;
            if window.is_minimized().map_err(err)? {
                return Err("Overlay game window is minimized".into());
            }
            let capture = [
                window.x().map_err(err)? as f64,
                window.y().map_err(err)? as f64,
                window.width().map_err(err)? as f64,
                window.height().map_err(err)? as f64,
            ];
            (
                Arc::new(window.capture_image().map_err(err)?.into()),
                capture,
            )
        }
    };
    Ok((image, bounds, capture))
}

/// Use the authoritative HWND directly, without enumerating desktop windows
/// or monitors on every OCR tick.
#[cfg(windows)]
pub fn capture_window(config: &Value, state: &mut Capture) -> Result<image::RgbaImage, String> {
    let id = config["target_id"]
        .as_u64()
        .filter(|id| *id != 0)
        .ok_or("No game capture target")?;
    state
        .window(id)
        .map(|(image, _)| Arc::unwrap_or_clone(image).into_rgba8())
}

#[cfg(target_os = "linux")]
pub fn capture_window(config: &Value, state: &mut Capture) -> Result<RgbaImage, String> {
    let id = config["target_id"]
        .as_u64()
        .ok_or("No game capture target")?;
    state
        .window(id, config["target_pid"].as_u64())
        .map(|(image, _)| image)
}

#[cfg(not(any(windows, target_os = "linux")))]
pub fn capture_window(config: &Value, state: &mut Capture) -> Result<image::RgbaImage, String> {
    capture(config, false, state).map(|(image, _, _)| image)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn idle_ocr_worker_releases_resize_buffers_and_can_resume() {
        let frame = DynamicImage::new_rgba8(320, 180);
        let resize = || scale_ocr_input(Cow::Borrowed(&frame), 0.75);
        let first = resize();
        assert!(OCR_RESIZER.with_borrow(Resizer::size_of_internal_buffers) > 0);
        release_ocr_resize_buffers();
        assert_eq!(
            OCR_RESIZER.with_borrow(Resizer::size_of_internal_buffers),
            0
        );
        assert_eq!(resize(), first);
    }

    #[test]
    fn two_pass_resize_borrows_the_original_and_keeps_the_same_pixels() {
        let frame: DynamicImage = RgbaImage::from_fn(113, 87, |x, y| {
            image::Rgba([x as u8, y as u8, (x * y) as u8, (x ^ y) as u8])
        })
        .into();
        for image in [&frame, &DynamicImage::from(frame.to_luma8())] {
            let unchanged = scale_ocr_input(Cow::Borrowed(image), 1.);
            assert!(std::ptr::eq(unchanged.as_ref(), image));
            let smaller = scale_ocr_input(Cow::Borrowed(image), 0.75);
            assert_eq!(smaller.as_ref(), &scale_for_ocr(image.clone(), 0.75));
        }
    }

    #[test]
    fn grayscale_ocr_resize_keeps_one_channel_and_matches_triangle_filter() {
        let image = image::GrayImage::from_fn(65, 37, |x, y| image::Luma([(x * y) as u8]));
        for scale in [0.25, 0.5, 0.75, 1.] {
            let expected = image::imageops::resize(
                &image,
                (65. * scale) as u32,
                (37. * scale) as u32,
                image::imageops::FilterType::Triangle,
            );
            let resized = scale_for_ocr(image.clone().into(), scale);
            let actual = resized.as_luma8().unwrap();
            assert_eq!(actual.dimensions(), expected.dimensions());
            assert!(actual
                .as_raw()
                .iter()
                .zip(expected.as_raw())
                .all(|(a, b)| a.abs_diff(*b) <= 1));
        }
    }

    #[test]
    fn ocr_resize_preserves_triangle_filter_and_frame_dimensions() {
        let image = RgbaImage::from_fn(65, 37, |x, y| {
            image::Rgba([
                (x * 7) as u8,
                (y * 11) as u8,
                ((x + y) * 5) as u8,
                (x * y) as u8,
            ])
        });
        let original = scale_for_ocr(image.clone().into(), 1.);
        assert_eq!(original.as_rgba8(), Some(&image));
        for scale in [0.25, 0.5, 0.75, 0.95] {
            let width = (image.width() as f64 * scale) as u32;
            let height = (image.height() as f64 * scale) as u32;
            let expected = image::imageops::resize(
                &image,
                width,
                height,
                image::imageops::FilterType::Triangle,
            );
            let resized = scale_for_ocr(image.clone().into(), scale);
            let actual = resized.as_rgba8().unwrap();
            assert_eq!(actual.dimensions(), expected.dimensions());
            assert!(actual
                .as_raw()
                .iter()
                .zip(expected.as_raw())
                .all(|(a, b)| a.abs_diff(*b) <= 1));
        }
    }
}
