use arboard::{Clipboard, ImageData};
use std::{borrow::Cow, sync::Mutex};

// Keep one arboard handle alive while running (preserving X11 selection ownership)
// and drop it explicitly on RunEvent::Exit before process::exit.
static CLIPBOARD: Mutex<Option<Clipboard>> = Mutex::new(None);

fn with_clipboard<T>(
    f: impl FnOnce(&mut Clipboard) -> Result<T, arboard::Error>,
) -> Result<T, String> {
    let mut guard = CLIPBOARD.lock().unwrap_or_else(|e| e.into_inner());
    if guard.is_none() {
        *guard = Some(Clipboard::new().map_err(|e| e.to_string())?);
    }
    f(guard.as_mut().expect("clipboard initialized")).map_err(|e| e.to_string())
}

pub(crate) fn read_text() -> Result<String, String> {
    with_clipboard(|c| c.get_text())
}

pub(crate) fn write_text<'a>(text: impl Into<Cow<'a, str>>) -> Result<(), String> {
    with_clipboard(|c| c.set_text(text))
}

pub(crate) fn read_image() -> Result<image::RgbaImage, String> {
    let data = with_clipboard(|c| c.get_image())?;
    image::RgbaImage::from_raw(
        data.width as u32,
        data.height as u32,
        data.bytes.into_owned(),
    )
    .ok_or_else(|| "Invalid clipboard image".into())
}

pub(crate) fn write_image(image: &tauri::image::Image<'_>) -> Result<(), String> {
    with_clipboard(|c| {
        c.set_image(ImageData {
            bytes: Cow::Borrowed(image.rgba()),
            width: image.width() as usize,
            height: image.height() as usize,
        })
    })
}

pub(crate) fn cleanup() {
    let mut guard = CLIPBOARD.lock().unwrap_or_else(|e| e.into_inner());
    guard.take();
}
