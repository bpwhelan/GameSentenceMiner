//! In-process host for the `gsm_overlay_server` WebSocket input and Sudachi service.
use gsm_overlay_server::{start_in_process, ServerConfig, ServerHandle};
use gsm_sudachi::LanguageService;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use tauri::Manager;

const INPUT_SERVER_HOST: &str = "127.0.0.1";
const STOP_WAIT_STARTING: Duration = Duration::from_secs(2);

#[derive(Default)]
struct InnerState {
    started: bool,
    starting: bool,
    stopping: bool,
    port: Option<u16>,
    url: Option<String>,
    handle: Option<ServerHandle>,
}

struct Shared {
    state: Mutex<InnerState>,
    cv: Condvar,
}

impl Default for Shared {
    fn default() -> Self {
        Self {
            state: Mutex::new(InnerState::default()),
            cv: Condvar::new(),
        }
    }
}

#[derive(Clone, Default)]
pub struct InputServer(Arc<Shared>);

fn gamepad_settings_path(overlay: &Path) -> PathBuf {
    overlay.join("settings.json")
}

pub fn start_background(app: &tauri::AppHandle) {
    let Some(server) = app.try_state::<InputServer>() else {
        return;
    };
    if let Ok(env_url) = std::env::var("GSM_INPUT_SERVER_URL") {
        if !env_url.trim().is_empty() && std::env::var("GSM_SMOKE_TEST").is_ok() {
            return;
        }
    }
    let shared = server.0.clone();
    let overlay_dir = crate::dictionary_host::overlay_data_path(app);
    let settings_path = gamepad_settings_path(&overlay_dir);
    let language = app.state::<Arc<LanguageService>>().inner().clone();
    start_shared(Some(app.clone()), shared, settings_path, language);
}

fn start_shared(
    app: Option<tauri::AppHandle>,
    shared: Arc<Shared>,
    settings_path: PathBuf,
    language: Arc<LanguageService>,
) {
    {
        let mut guard = shared.state.lock().unwrap();
        if guard.started || guard.stopping {
            return;
        }
        guard.started = true;
        guard.starting = true;
    }

    let config = ServerConfig {
        host: INPUT_SERVER_HOST.to_string(),
        port: 0,
        enable_features: Vec::new(),
        gamepad_settings_path: Some(settings_path),
    };

    tauri::async_runtime::spawn(async move {
        match start_in_process(config, language).await {
            Ok(handle) => {
                let port = handle.port();
                let url = handle.url();
                let stop_immediately = {
                    let mut guard = shared.state.lock().unwrap();
                    guard.starting = false;
                    if guard.stopping {
                        shared.cv.notify_all();
                        Some(handle)
                    } else {
                        guard.port = Some(port);
                        guard.url = Some(url.clone());
                        guard.handle = Some(handle);
                        shared.cv.notify_all();
                        None
                    }
                };
                if let Some(handle) = stop_immediately {
                    handle.shutdown_async().await;
                } else {
                    crate::desktop_log::emit_rust(
                        app.as_ref(),
                        "input-server",
                        "BACKGROUND",
                        &format!("Listening on {url}"),
                    );
                }
            }
            Err(error) => {
                {
                    let mut guard = shared.state.lock().unwrap();
                    guard.started = false;
                    guard.starting = false;
                    shared.cv.notify_all();
                }
                crate::desktop_log::emit_rust(
                    app.as_ref(),
                    "input-server",
                    "ERROR",
                    &format!("Failed to start in-process input server: {error}"),
                );
            }
        }
    });
}

pub fn url(app: &tauri::AppHandle) -> Option<String> {
    app.try_state::<InputServer>()
        .and_then(|s| s.0.state.lock().ok().and_then(|g| g.url.clone()))
}

pub fn port(app: &tauri::AppHandle) -> Option<u16> {
    app.try_state::<InputServer>()
        .and_then(|s| s.0.state.lock().ok().and_then(|g| g.port))
}

pub fn wait_ready(app: &tauri::AppHandle, timeout: Duration) -> Option<(u16, String)> {
    let server = app.try_state::<InputServer>()?;
    wait_ready_shared(&server.0, timeout)
}

fn wait_ready_shared(shared: &Arc<Shared>, timeout: Duration) -> Option<(u16, String)> {
    let deadline = Instant::now() + timeout;
    let mut guard = shared.state.lock().ok()?;
    loop {
        if let (Some(port), Some(url)) = (guard.port, guard.url.clone()) {
            return Some((port, url));
        }
        if guard.stopping || !guard.started {
            return None;
        }
        let remaining = deadline.checked_duration_since(Instant::now())?;
        let (next, res) = shared.cv.wait_timeout(guard, remaining).ok()?;
        guard = next;
        if res.timed_out() && guard.url.is_none() {
            return None;
        }
    }
}

pub fn stop(app: &tauri::AppHandle) {
    let Some(server) = app.try_state::<InputServer>() else {
        return;
    };
    stop_shared(&server.0);
}

fn stop_shared(shared: &Arc<Shared>) {
    let handle = {
        let mut guard = shared.state.lock().unwrap();
        guard.stopping = true;
        guard.port = None;
        guard.url = None;
        shared.cv.notify_all();

        let deadline = Instant::now() + STOP_WAIT_STARTING;
        while guard.starting {
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                break;
            };
            let (next, _) = shared.cv.wait_timeout(guard, remaining).unwrap();
            guard = next;
        }
        guard.handle.take()
    };

    if let Some(handle) = handle {
        handle.shutdown();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gamepad_settings_path_uses_overlay_directory() {
        let overlay = PathBuf::from("test-profile").join("overlay");
        assert_eq!(
            gamepad_settings_path(&overlay),
            overlay.join("settings.json")
        );
    }

    #[test]
    fn in_process_server_starts_serves_language_and_stops_cleanly_benchmark() {
        let shared = Arc::new(Shared::default());

        let data = tempfile::tempdir().unwrap();
        let overlay = tempfile::tempdir().unwrap();
        let fixture = std::env::var_os("GSM_TEST_SUDACHI_DICTIONARY");
        let edition = if fixture.is_some() { "small" } else { "full" };
        std::fs::create_dir(data.path().join("sudachi")).unwrap();
        std::fs::write(data.path().join("sudachi/selection.txt"), edition).unwrap();
        if let Some(source) = fixture.as_ref() {
            let directory = data.path().join("sudachi/v20260116-small");
            std::fs::create_dir(&directory).unwrap();
            let dictionary = directory.join("system_small.dic");
            if std::fs::hard_link(source, &dictionary).is_err() {
                std::fs::copy(source, dictionary).unwrap();
            }
        }
        std::fs::write(
            overlay.path().join("settings.json"),
            r#"{"gamepadXinputEnabled":false,"gamepadDinputEnabled":false}"#,
        )
        .unwrap();

        let language = Arc::new(LanguageService::new(
            data.path().to_path_buf(),
            data.path().join("user"),
        ));
        let started_at = Instant::now();
        start_shared(
            None,
            shared.clone(),
            gamepad_settings_path(overlay.path()),
            language,
        );

        let ready = wait_ready_shared(&shared, Duration::from_secs(5))
            .map(|(port, url)| (port, url, started_at.elapsed()));

        let replies = ready.as_ref().map(|(port, url, _)| -> Result<_, String> {
            use tokio_tungstenite::tungstenite::{client, Message};

            let stream = std::net::TcpStream::connect((INPUT_SERVER_HOST, *port))
                .map_err(|error| error.to_string())?;
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .map_err(|error| error.to_string())?;
            let (mut socket, _) =
                client(url.as_str(), stream).map_err(|error| error.to_string())?;
            let mut request = |payload: &str, response_type: &str| {
                socket
                    .send(Message::Text(payload.into()))
                    .map_err(|error| error.to_string())?;
                for _ in 0..16 {
                    let message = socket.read().map_err(|error| error.to_string())?;
                    if let Ok(value) = serde_json::from_str::<serde_json::Value>(
                        message.to_text().unwrap_or(""),
                    ) {
                        if value["type"] == response_type {
                            return Ok(value);
                        }
                    }
                }
                Err(format!(
                    "No {response_type} returned through the input server"
                ))
            };
            let status = request(r#"{"type":"sudachi_status"}"#, "sudachi_status")?;
            request(
                r#"{"type":"configure_features","features":["sudachi"]}"#,
                "service_features_changed",
            )?;
            let tokens = request(
                r#"{"type":"tokenize","requestId":"managed","text":"猫が来た。"}"#,
                "tokens",
            )?;
            Ok((status, tokens))
        });

        stop_shared(&shared);
        assert!(shared.state.lock().unwrap().port.is_none());
        assert!(shared.state.lock().unwrap().url.is_none());

        let (port, url, elapsed) = ready.expect("in-process input server should become ready");
        assert!(port > 0);
        assert_eq!(url, format!("ws://127.0.0.1:{port}"));
        let (status, tokens) = replies.unwrap().unwrap();
        assert_eq!(status["dictionary"], edition);
        assert_eq!(tokens["requestId"], "managed");
        if fixture.is_some() {
            assert_eq!(status["state"], "ready");
            assert_eq!(tokens["sudachiAvailable"], true);
            assert_eq!(tokens["tokens"][0]["word"], "猫");
        } else {
            assert_eq!(status["state"], "setup_required");
            assert_eq!(tokens["setupRequired"], true);
        }
        println!(
            "[bench] input_server in-process startup ready_ms={:.2}",
            elapsed.as_secs_f64() * 1000.0
        );
    }
}
