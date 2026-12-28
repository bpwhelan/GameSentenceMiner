//! Typed public Tauri commands. Generic persistence/package RPC remains private
//! to the native desktop host and is not exposed to web content.
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::Manager;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub enum OverlayRequest {
    Status,
    SetEnabled { enabled: bool },
    OpenSettings,
    OpenCalibration,
}

#[tauri::command]
pub async fn overlay_lifecycle(
    request: OverlayRequest,
    token: String,
    window: tauri::WebviewWindow,
) -> Result<Value, String> {
    authorize(&window, &token)?;
    let app = window.app_handle();
    let overlay = app.state::<crate::overlay_host::OverlayHost>();
    match request {
        OverlayRequest::Status => Ok(overlay.status()),
        OverlayRequest::SetEnabled { enabled } => overlay.set_enabled(app, enabled).await,
        OverlayRequest::OpenSettings => overlay
            .open_settings(app, None)
            .await
            .map(|()| json!({"success":true})),
        OverlayRequest::OpenCalibration => overlay
            .open_offset_helper(app, window.label())
            .map(|()| json!({"success":true})),
    }
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub enum DictionaryRequest {
    OpenSettings,
    OpenJitenSettings,
    Settings,
    Select {
        reader: String,
    },
    LinkGame { scene: String },
    GameLinkStatus { scene: String },
    BrowserSources,
    BrowseProfile,
    ImportBrowser {
        directory: std::path::PathBuf,
        id: String,
    },
    UseOriginal {
        reader: String,
    },
    Lookup {
        text: String,
    },
}

#[tauri::command]
pub async fn dictionary_service(
    request: DictionaryRequest,
    token: String,
    window: tauri::WebviewWindow,
) -> Result<Value, String> {
    authorize(&window, &token)?;
    let app = window.app_handle();
    let manager = app.state::<crate::dictionary_host::DictionaryManager>();
    match request {
        DictionaryRequest::Settings => Ok(json!({
            "reader": crate::dictionary_host::reader_selection(app, &crate::dictionary_host::overlay_data_path(app)),
            "browserImport": manager.browser_import_status(app),
        })),
        DictionaryRequest::Select { reader } => {
            if !matches!(reader.as_str(), "yomitan" | "owotan" | "hachidori") {
                return Err("Invalid dictionary reader".into());
            }
            app.state::<crate::overlay_host::OverlayHost>()
                .apply_setting_updates(
                    app,
                    [("dictionaryReaderSelection".into(), json!(reader))]
                        .into_iter()
                        .collect(),
                    false,
                );
            Ok(Value::Null)
        }
        DictionaryRequest::OpenJitenSettings => {
            manager.open_jiten_options(app).await.map(|()| Value::Null)
        }
        DictionaryRequest::LinkGame { scene } => {
            if scene.trim().is_empty() || std::env::var("GSM_DB_READ_ONLY").as_deref() == Ok("1") {
                return Err("A writable game library and a scene name are required".into());
            }
            let active = crate::desktop_services::paths_for(app).active;
            let db = active.join("gsm.db");
            let history = app.state::<std::sync::Arc<gsm_history::History>>().inner().clone();
            let id = tokio::task::spawn_blocking(move || history.ensure_scene_game(&db, &scene))
                .await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())?;
            let mut url = url::Url::parse(&gsm_settings::gsm_config::gsm_backend_url(&active.join("config.json"), "/game/"))
                .map_err(|e| e.to_string())?;
            url.path_segments_mut().expect("HTTP URL").pop_if_empty().push(&id);
            url.set_fragment(Some("link-game"));
            crate::native::shell_open_external(url.as_str()).map(|()| Value::Null)
        }
        DictionaryRequest::GameLinkStatus { scene } => {
            if scene.trim().is_empty() {
                return Ok(json!({ "linked": false }));
            }
            let db = crate::desktop_services::paths_for(app).active.join("gsm.db");
            let history = app.state::<std::sync::Arc<gsm_history::History>>().inner().clone();
            let linked = tokio::task::spawn_blocking(move || history.is_scene_metadata_linked(&db, &scene))
                .await
                .map_err(|e| e.to_string())?
                .map_err(|e| e.to_string())?;
            Ok(json!({ "linked": linked }))
        }
        DictionaryRequest::BrowserSources => {
            let sources = tokio::task::spawn_blocking(crate::browser_dictionary::discover)
                .await
                .map_err(|e| e.to_string())?;
            Ok(json!(sources))
        }
        DictionaryRequest::BrowseProfile => {
            let Some(folder) = rfd::AsyncFileDialog::new().pick_folder().await else {
                return Ok(Value::Null);
            };
            let path = folder.path().to_owned();
            let sources = tokio::task::spawn_blocking(move || {
                crate::browser_dictionary::sources_in("", &path)
            })
            .await
            .map_err(|e| e.to_string())?;
            Ok(json!(sources))
        }
        DictionaryRequest::ImportBrowser { directory, id } => {
            #[cfg(windows)]
            {
                manager.import_browser_dictionary(app, directory, id).await
            }
            #[cfg(not(windows))]
            {
                let _ = (directory, id);
                Err("Browser profile import requires Windows WebView2".into())
            }
        }
        DictionaryRequest::UseOriginal { reader } => {
            manager.use_original_browser_dictionary(app, &reader).await
        }
        DictionaryRequest::OpenSettings => app
            .state::<crate::dictionary_host::DictionaryManager>()
            .open_selected_extension_options(app)
            .await
            .map(|()| Value::Null),
        DictionaryRequest::Lookup { text } => {
            crate::reader_service::lookup_reader_dictionary(app, &text).await
        }
    }
}

fn authorize(window: &tauri::WebviewWindow, token: &str) -> Result<(), String> {
    crate::authorize(window, token)?;
    if window
        .app_handle()
        .state::<crate::desktop_state::DesktopState>()
        .window_scope(window.label())
        .as_deref()
        != Some("desktop")
    {
        return Err("This window cannot control desktop settings".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn open_python_dialog(request: crate::gui_dialog::Dialog, token: String, window: tauri::WebviewWindow) -> Result<Value, String> {
    authorize(&window, &token)?;
    crate::gui_dialog::open(window.app_handle(), request).await
}

#[tauri::command]
pub async fn desktop_resource_usage(
    token: String,
    window: tauri::WebviewWindow,
) -> Result<Value, String> {
    authorize(&window, &token)?;
    #[cfg(windows)]
    {
        let usage = crate::resource_usage::measure(window.app_handle()).await?;
        serde_json::to_value(usage).map_err(|error| error.to_string())
    }
    #[cfg(not(windows))]
    Err("Resource usage is currently available on Windows".into())
}

#[tauri::command]
pub async fn desktop_hachidori_memory(
    token: String,
    window: tauri::WebviewWindow,
) -> Result<Value, String> {
    authorize(&window, &token)?;
    #[cfg(windows)]
    {
        window.state::<crate::dictionary_host::DictionaryManager>()
            .inspect_hachidori_memory(window.app_handle()).await
    }
    #[cfg(not(windows))]
    Err("Dictionary memory inspection is currently available on Windows".into())
}
#[derive(Deserialize)]
#[serde(tag="action",rename_all="camelCase")]
pub enum BackendRequest { State, Start, Stop, Restart }
#[tauri::command]
pub async fn backend_lifecycle(request:BackendRequest,token:String,window:tauri::WebviewWindow)->Result<String,String> {
    authorize(&window,&token)?;
    let action=match request {BackendRequest::State=>"state",BackendRequest::Start=>"start",BackendRequest::Stop=>"stop",BackendRequest::Restart=>"restart"};
    crate::backend::dispatch(window.app_handle(),json!({"action":action,"params":{}})).await.map(|v|v.to_string())
}
#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum InstallationRequest {
    Snapshot,
    Retry { #[serde(rename = "sessionId")] session_id: String, attempt: u64 },
}
#[derive(Deserialize)]
#[serde(tag="action", rename_all="camelCase")]
pub enum PythonEnvironmentRequest { Info, Packages, CleanCache }
#[tauri::command]
pub async fn python_environment(request: PythonEnvironmentRequest, token: String, window: tauri::WebviewWindow) -> Result<String,String> {
    authorize(&window,&token)?;
    let action=match request {PythonEnvironmentRequest::Info=>"info",PythonEnvironmentRequest::Packages=>"packages",PythonEnvironmentRequest::CleanCache=>"cleanCacheStrict"};
    crate::python_install::environment(window.app_handle(),action).await.map(|v|v.to_string())
}
#[tauri::command]
pub async fn installation_session(request: InstallationRequest, token: String, window: tauri::WebviewWindow) -> Result<String, String> {
    authorize(&window, &token)?;
    let app = window.app_handle();
    let value = match request {
        InstallationRequest::Snapshot => app.state::<crate::install_session::InstallSessions>().model.snapshot("renderer"),
        InstallationRequest::Retry { session_id, attempt } => crate::install_session::retry(app, window.label(), gsm_packages::install_session::Lease { session_id, attempt }).await,
    };
    Ok(value.to_string())
}
#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum ProfilesRequest {
    List,
    Get {
        #[serde(rename = "exeName")]
        exe_name: String,
        #[serde(rename = "sceneId")]
        scene_id: Option<String>,
    },
    Save {
        profile: Value,
    },
    Delete {
        #[serde(rename = "exeName")]
        exe_name: String,
        #[serde(rename = "sceneId")]
        scene_id: Option<String>,
    },
}
#[tauri::command]
pub async fn hook_profiles(
    request: ProfilesRequest,
    token: String,
    window: tauri::WebviewWindow,
) -> Result<Value, String> {
    authorize(&window, &token)?;
    let (action, args) = match request {
        ProfilesRequest::List => ("profiles.list", json!({})),
        ProfilesRequest::Get { exe_name, scene_id } => (
            "profiles.get",
            json!({"exeName":exe_name,"sceneId":scene_id}),
        ),
        ProfilesRequest::Save { profile } => ("profiles.upsert", profile),
        ProfilesRequest::Delete { exe_name, scene_id } => (
            "profiles.delete",
            json!({"exeName":exe_name,"sceneId":scene_id}),
        ),
    };
    let result =
        crate::settings::dispatch(window.app_handle(), json!({"action":action,"params":args}))
            .await;
    match action {
        "profiles.upsert" => Ok(match result {
            Ok(profile) => json!({"success":true,"profile":profile}),
            Err(error) => json!({"success":false,"error":error}),
        }),
        "profiles.delete" => result.map(|_| json!({"success":true})),
        _ => result,
    }
}
#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum UpdatesRequest {
    Status,
    Check,
    Download,
    Version { version: String },
    Automatic { enabled: bool },
}
#[tauri::command]
pub async fn hook_updates(
    request: UpdatesRequest,
    token: String,
    window: tauri::WebviewWindow,
) -> Result<Value, String> {
    authorize(&window, &token)?;
    let (action, args) = match request {
        UpdatesRequest::Status => ("state", Value::Null),
        UpdatesRequest::Check => ("check", Value::Null),
        UpdatesRequest::Download => ("download", Value::Null),
        UpdatesRequest::Version { version } => ("version", json!(version)),
        UpdatesRequest::Automatic { enabled } => ("automatic", json!(enabled)),
    };
    crate::hook_updates::dispatch(window.app_handle(), action, args).await
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum MiningRequest {
    LoadText, SaveText { config: Value }, Preview { payload: Value }, LatestText,
    Exclusions, AddExclusion { game: String, text: String }, RemoveExclusion { game: String, text: String },
    LoadSpeech { scene: Value }, SaveSpeech { scene: Value, settings: Value },
    StartSpeech { scene: Value, settings: Value }, StopSpeech, SpeechStatus,
}
#[tauri::command]
pub async fn mining_workspace(request: MiningRequest, token: String, window: tauri::WebviewWindow) -> Result<String, String> {
    authorize(&window, &token)?;
    let (channel, payload) = match request {
        MiningRequest::LoadText => ("textprocess.load", Value::Null),
        MiningRequest::SaveText { config } => ("textprocess.save", config),
        MiningRequest::Preview { payload } => ("textprocess.preview", payload),
        MiningRequest::LatestText => ("textprocess.latestText", Value::Null),
        MiningRequest::Exclusions => ("textprocess.exclusions.list", Value::Null),
        MiningRequest::AddExclusion { game, text } => ("textprocess.exclusions.add", json!({"game":game,"text":text})),
        MiningRequest::RemoveExclusion { game, text } => ("textprocess.exclusions.remove", json!({"game":game,"text":text})),
        MiningRequest::LoadSpeech { scene } => ("speech-recognition.loadScene", json!({"scene":scene})),
        MiningRequest::SaveSpeech { scene, settings } => ("speech-recognition.saveScene", json!({"scene":scene,"settings":settings})),
        MiningRequest::StartSpeech { scene, settings } => ("speech-recognition.start", json!({"scene":scene,"settings":settings})),
        MiningRequest::StopSpeech => ("speech-recognition.stop", Value::Null),
        MiningRequest::SpeechStatus => ("speech-recognition.getStatus", Value::Null),
    };
    // Tauri's postMessage fallback evaluates small JSON objects as JS literals.
    // A JSON string preserves arbitrary game keys (including __proto__) as data.
    crate::mining_workspace::invoke(window.app_handle(), channel, payload).await
        .map(|value| value.to_string())
}
