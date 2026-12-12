use super::{Intake, Pause};
use crate::{
    mining::MiningService,
    obs::{game_pause::GamePause, Obs},
    ocr::{inputs::Dispatcher, keyboard::Keyboard},
};
use chrono::{DateTime, Local};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::{
    io::Write,
    path::{Path, PathBuf},
    sync::Arc,
};
use tauri::{AppHandle, Manager};
use tokio::sync::watch;
use tokio_tungstenite::tungstenite::Message;

const SCREENSHOTS_FOLDER_NAME: &str = "Screenshots";

const KEYS: &[(&str, &str)] = &[
    ("play_latest_audio", "replay"),
    ("manual_overlay_scan", "scan"),
    ("copy_game_screenshot", "screenshot"),
    ("pause_text_intake", "intake"),
    ("process_pause", "pause"),
    ("mute_target_window", "mute"),
];
const PAD: &[(&str, &str)] = &[
    ("play_latest_audio_gamepad", "replay"),
    ("manual_overlay_scan_gamepad", "scan"),
    ("copy_game_screenshot_gamepad", "screenshot"),
    ("pause_text_intake_gamepad", "intake"),
    ("process_pause_gamepad", "pause"),
    ("mute_target_window_gamepad", "mute"),
];

#[derive(Default)]
pub(crate) struct Hotkeys {
    settings: watch::Sender<Value>,
    screenshot: tokio::sync::Mutex<()>,
}
impl Hotkeys {
    pub(crate) fn configure(&self, next: &Value) {
        self.settings.send_if_modified(|old| {
            if old == next {
                false
            } else {
                *old = next.clone();
                true
            }
        });
    }
    #[cfg(windows)]
    pub(crate) fn unmute_on_focus(&self) -> bool {
        self.settings.borrow()["unmute_target_window_on_focus"] != false
    }
}

async fn dispatch(app: &AppHandle, action: &str) -> Result<(), String> {
    let intake = app.state::<Intake>();
    match action {
        "intake" => {intake.control_pause(app,Pause::Toggle)?;}
        "replay" => {
            let id = {
                let s=intake.state.lock().unwrap();
                let last = s.reader.active().next_back();
                last.map(|i|s.reader.row(i).id.clone())
            }.ok_or("No captured line to replay")?;
            let (status,reply)=crate::mining::reader_audio::queue(app,&json!({"id":id,"trim_with_vad":false,"playback_mode":"native"}));
            if !status.is_success(){return Err(reply["error"].as_str().unwrap_or("Audio replay failed").into());}
        }
        "scan" => intake.overlay_event(json!({"type":"native-overlay-command","action":"scan","manual":true,"source":"hotkey"})),
        "pause" => app.state::<GamePause>().request(app,"process_pause_hotkey","toggle")?,
        "screenshot" => {
            use tauri_plugin_clipboard_manager::ClipboardExt;
            let keys=app.state::<Hotkeys>();
            let Ok(_guard)=keys.screenshot.try_lock() else {return Ok(())};
            let obs=app.state::<Obs>();
            let bytes=obs.clipboard_screenshot(app).await?;
            let scene=obs.area_scene(app).await;
            let app=app.clone();
            tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
                let frame=tauri::image::Image::from_bytes(&bytes).map_err(|e|e.to_string())?;
                app.clipboard().write_image(&frame).map_err(|e|e.to_string())?;
                if let Some(mining) = app.try_state::<Arc<MiningService>>() {
                    match mining.load_config() {
                        Ok(config) => {
                            let output_folder = config.paths.output_folder.trim();
                            if !output_folder.is_empty() {
                                match save_clipboard_screenshot(
                                    Path::new(output_folder),
                                    &scene,
                                    &bytes,
                                    Local::now(),
                                ) {
                                    Ok(path) => crate::desktop_log::info(
                                        &app,
                                        "hotkey",
                                        format!("Saved clipboard screenshot to {}", path.display()),
                                    ),
                                    Err(error) => crate::desktop_log::warn(
                                        &app,
                                        "hotkey",
                                        format!("Failed to save clipboard screenshot: {error}"),
                                    ),
                                }
                            }
                        }
                        Err(error) => crate::desktop_log::warn(
                            &app,
                            "hotkey",
                            format!(
                                "Failed to load output folder for clipboard screenshot: {error}"
                            ),
                        ),
                    }
                }
                Ok(())
            }).await.map_err(|e|e.to_string())??;
        }
        #[cfg(windows)]
        "mute" => crate::obs::game_audio::toggle(app)?,
        _=>{}
    }
    Ok(())
}

pub(crate) fn start(app: &AppHandle) {
    let mut changes = app.state::<Hotkeys>().settings.subscribe();
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            let settings = changes.borrow_and_update().clone();
            let mut keyboard = Keyboard::with_actions(&settings, KEYS);
            let keys = keyboard.keys();
            let pad = PAD.iter().any(|(k, _)| {
                settings[*k].as_str().is_some_and(|v| !v.trim().is_empty())
                    || settings[*k].as_u64().is_some()
            });
            if !keys.is_empty() || pad {
                if let Some(endpoint) = crate::input_server::url(&app) {
                    if let Ok((mut socket, _)) = tokio_tungstenite::connect_async(endpoint).await {
                        let mut dispatcher = Dispatcher::default();
                        let requests = [
                            json!({"type":"configure_features","features":if keys.is_empty() {vec![]} else {vec!["keyboard"]}}),
                            json!({"type":"configure_keyboard_subscription","keys":keys}),
                            json!({"type":"get_state"}),
                        ];
                        let mut messages = futures_util::stream::iter(
                            requests.map(|request| Ok(Message::text(request.to_string()))),
                        );
                        if socket.send_all(&mut messages).await.is_ok() {
                            loop {
                                let frame = tokio::select! {
                                    changed = changes.changed() => {
                                        if changed.is_err() { return; }
                                        break;
                                    },
                                    frame=socket.next()=>frame,
                                };
                                let Some(Ok(frame)) = frame else { break };
                                match frame {
                                    Message::Text(raw) => {
                                        let Ok(event) = serde_json::from_str::<Value>(&raw) else {
                                            continue;
                                        };
                                        let actions = if event["type"] == "keyboard_event" {
                                            keyboard.receive(&event, true)
                                        } else if pad {
                                            dispatcher.receive_with(&event, &settings, PAD)
                                        } else {
                                            continue;
                                        };
                                        for action in actions {
                                            let handle = app.clone();
                                            tauri::async_runtime::spawn(async move {
                                                if let Err(e) = dispatch(&handle, action).await {
                                                    crate::desktop_log::warn(&handle, "hotkey", e);
                                                }
                                            });
                                        }
                                    }
                                    Message::Ping(_) => {
                                        if socket.flush().await.is_err() {
                                            break;
                                        }
                                    }
                                    Message::Close(_) => break,
                                    _ => {}
                                }
                            }
                        }
                        if *changes.borrow() != settings {
                            continue;
                        }
                    }
                }
                tokio::select! {
                    _=tokio::time::sleep(std::time::Duration::from_secs(2))=>{},
                    changed=changes.changed()=>if changed.is_err(){return;}
                }
            } else if changes.changed().await.is_err() {
                return;
            }
        }
    });
}

fn save_clipboard_screenshot(
    output_folder: &Path,
    scene: &str,
    bytes: &[u8],
    now: DateTime<Local>,
) -> Result<PathBuf, String> {
    let folder = output_folder.join(SCREENSHOTS_FOLDER_NAME);
    std::fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
    let prefix: String = gsm_mining::text::sanitize_filename(scene.trim())
        .chars()
        .take(64)
        .collect();
    let prefix = prefix.trim_matches('.');
    let prefix = if prefix.is_empty() {
        "screenshot"
    } else {
        prefix
    };
    let stem = format!("{prefix}_{}", now.format("%Y-%m-%d-%H-%M-%S-%3f"));
    let mut path = folder.join(format!("{stem}.png"));
    let mut file = {
        let mut attempt = 1u32;
        loop {
            match std::fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(&path)
            {
                Ok(file) => break file,
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    attempt += 1;
                    path = folder.join(format!("{stem}_{attempt}.png"));
                }
                Err(e) => return Err(e.to_string()),
            }
        }
    };
    if let Err(error) = file.write_all(bytes) {
        drop(file);
        let _ = std::fs::remove_file(&path);
        return Err(error.to_string());
    }
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn sample_time() -> DateTime<Local> {
        Local
            .with_ymd_and_hms(2026, 12, 11, 20, 18, 34)
            .single()
            .unwrap()
            + chrono::Duration::milliseconds(123)
    }

    #[test]
    fn saves_clipboard_screenshot_into_screenshots_subfolder() {
        let root = tempfile::tempdir().unwrap();
        let bytes = b"\x89PNG\r\n\x1a\nfake-image-bytes";
        let path =
            save_clipboard_screenshot(root.path(), "My Game: Part 1", bytes, sample_time())
                .unwrap();

        assert_eq!(path.parent().unwrap(), root.path().join("Screenshots"));
        assert_eq!(
            path.file_name().unwrap().to_str().unwrap(),
            "MyGamePart1_2026-12-11-20-18-34-123.png"
        );
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
    }

    #[test]
    fn falls_back_to_screenshot_prefix_when_scene_sanitizes_empty() {
        let root = tempfile::tempdir().unwrap();
        let now = sample_time();
        let a = save_clipboard_screenshot(root.path(), "", b"one", now).unwrap();
        let b = save_clipboard_screenshot(root.path(), " ... :/?* ", b"two", now).unwrap();

        assert_eq!(
            a.file_name().unwrap().to_str().unwrap(),
            "screenshot_2026-12-11-20-18-34-123.png"
        );
        assert_eq!(
            b.file_name().unwrap().to_str().unwrap(),
            "screenshot_2026-12-11-20-18-34-123_2.png"
        );
        assert_eq!(std::fs::read(&a).unwrap(), b"one");
        assert_eq!(std::fs::read(&b).unwrap(), b"two");
    }

    #[test]
    fn truncates_long_scene_names_and_avoids_overwrites() {
        let root = tempfile::tempdir().unwrap();
        let now = sample_time();
        let long_scene = "あ".repeat(80);
        let first = save_clipboard_screenshot(root.path(), &long_scene, b"first", now).unwrap();
        let second = save_clipboard_screenshot(root.path(), &long_scene, b"second", now).unwrap();

        let expected_prefix = "あ".repeat(64);
        assert_eq!(
            first.file_name().unwrap().to_str().unwrap(),
            format!("{expected_prefix}_2026-12-11-20-18-34-123.png")
        );
        assert_eq!(
            second.file_name().unwrap().to_str().unwrap(),
            format!("{expected_prefix}_2026-12-11-20-18-34-123_2.png")
        );
        assert_eq!(std::fs::read(&first).unwrap(), b"first");
        assert_eq!(std::fs::read(&second).unwrap(), b"second");
    }
}
