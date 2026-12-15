use crate::desktop_state::{emit_to_window, focus_window, theme_for_app, DesktopState};
use serde_json::Value;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

const LABEL: &str = "gsm-ocr-quick-capture";
static OPENING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub(super) async fn open(app: &AppHandle, title: &str) -> Result<Value, String> {
    let _opening = OPENING.lock().await;
    if let Some(window) = app.get_webview_window(LABEL) {
        focus_window(&window)?;
        return Ok(Value::Null);
    }

    let mut url = crate::app_lifecycle::desktop_renderer_url(app)?;
    url.query_pairs_mut()
        .append_pair("window", "ocr-quick-capture");
    let page = url.clone();
    let builder = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::External(url))
        .title(title)
        .inner_size(380., 160.)
        .min_inner_size(260., 140.)
        .center()
        .always_on_top(true)
        .on_navigation(move |next| next == &page)
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny);
    let builder = crate::dictionary_host::apply_profile_data_directory(
        crate::dictionary_host::apply_shared_webview_options(builder),
        &crate::dictionary_host::overlay_data_path(app),
    )?;
    let desktop = app.state::<DesktopState>();
    let token = desktop.register_window(LABEL, "ocr-quick-capture");
    let preload =
        crate::overlay_preload::render_desktop_window_preload(&token, Some(&theme_for_app(app)));
    let window = builder
        .initialization_script(preload)
        .build()
        .map_err(|err| {
            desktop.unregister_window(LABEL);
            err.to_string()
        })?;
    if std::env::var_os("GSM_SMOKE_TEST").is_none() {
        let _ = focus_window(&window);
    }
    Ok(Value::Null)
}

pub(super) fn notify(app: &AppHandle) {
    emit_to_window(app, LABEL, "ocr.quick-capture-changed", &[]);
}
