use gsm_overlay::{
    engines::{vocr, Engines},
    pipeline::text_blocks,
};
use jni::{
    objects::{JByteBuffer, JClass, JString},
    sys::jstring,
    JNIEnv,
};
use std::{path::PathBuf, sync::Mutex};

static ENGINE: Mutex<Option<Engines>> = Mutex::new(None);

#[no_mangle]
pub extern "system" fn Java_org_gamesentenceminer_remote_ReadingPace_values(
    mut env: JNIEnv,
    _: JClass,
    rows: JString,
    game: JString,
    session: JString,
    options: JString,
    now: i64,
) -> jstring {
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(
        || -> Result<String, String> {
            let mut read = |s: &JString| {
                env.get_string(s)
                    .map(String::from)
                    .map_err(|e| e.to_string())
            };
            let rows = serde_json::from_str(&read(&rows)?).map_err(|e| e.to_string())?;
            let options = serde_json::from_str(&read(&options)?).map_err(|e| e.to_string())?;
            gsm_history::live::offline_widget_values(
                rows,
                &read(&game)?,
                &read(&session)?,
                &options,
                now as f64 / 1000.,
            )
            .map(|v| v.to_string())
            .map_err(|e| e.to_string())
        },
    ))
    .unwrap_or_else(|_| Err("Could not compute live reading stats".into()));
    match result {
        Ok(text) => env
            .new_string(text)
            .map(|s| s.into_raw())
            .unwrap_or(std::ptr::null_mut()),
        Err(e) => {
            let _ = env.throw_new("java/lang/IllegalStateException", e);
            std::ptr::null_mut()
        }
    }
}
#[no_mangle]
pub extern "system" fn Java_org_gamesentenceminer_remote_LocalOcr_recognize(
    mut env: JNIEnv,
    _: JClass,
    dir: JString,
    engine: JString,
    buffer: JByteBuffer,
    width: i32,
    height: i32,
) -> jstring {
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(
        || -> Result<String, String> {
            let dir: PathBuf =
                String::from(env.get_string(&dir).map_err(|e| e.to_string())?).into();
            let name: String = env.get_string(&engine).map_err(|e| e.to_string())?.into();
            if !matches!(name.as_str(), "meikiocr" | "mida_vocr")
                || !(1..=8192).contains(&width)
                || !(1..=8192).contains(&height)
            {
                return Err("Invalid OCR input".into());
            }
            let size = (width as usize) * (height as usize) * 4;
            if env
                .get_direct_buffer_capacity(&buffer)
                .map_err(|e| e.to_string())?
                != size
            {
                return Err("Invalid RGBA frame".into());
            }
            let p = env
                .get_direct_buffer_address(&buffer)
                .map_err(|e| e.to_string())?;
            // The Java capture worker owns this direct buffer for the entire JNI call.
            let bytes = unsafe { std::slice::from_raw_parts(p, size) }.to_vec();
            let image = image::RgbaImage::from_raw(width as u32, height as u32, bytes)
                .ok_or("Invalid frame")?;
            vocr::set_asset_directory(dir.join("vocr"), dir.join("cache"))
                .map_err(|e| e.to_string())?;
            let mut state = ENGINE.lock().map_err(|e| e.to_string())?;
            let runtime = state.get_or_insert_with(|| Engines::new(&dir));
            runtime.retain_for(&[&name]);
            let result = runtime
                .recognize(&image, &name, "ja")
                .map_err(|e| e.to_string())?;
            Ok(text_blocks(result, "ja").join("\n"))
        },
    ))
    .unwrap_or_else(|_| Err("OCR runtime failed".into()));
    match result {
        Ok(text) => env
            .new_string(text)
            .map(|s| s.into_raw())
            .unwrap_or(std::ptr::null_mut()),
        Err(error) => {
            let _ = env.throw_new("java/lang/IllegalStateException", error);
            std::ptr::null_mut()
        }
    }
}

#[no_mangle]
pub extern "system" fn Java_org_gamesentenceminer_remote_LocalOcr_release(_: JNIEnv, _: JClass) {
    if let Ok(mut engine) = ENGINE.lock() {
        *engine = None
    }
}
