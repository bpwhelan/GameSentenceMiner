//! A WebKit-only page for the duration of a portable transfer. Wry creates
//! its WebsiteDataManager before a webview exists, and WebKitGTK's storage
//! allowance can only be set at construction. The reader opens this same
//! origin and data directory *after* the import has closed its databases.
use super::{legacy_import_script, DictionaryManager, LoadedExtension};
use crate::assets::Assets;
use serde_json::Value;
use std::{path::Path, sync::Arc, time::Duration};
use tauri::{http::Request, AppHandle};
use tokio::sync::{mpsc, oneshot};
use webkit2gtk::{
    gio, glib, glib::prelude::*, SecurityManagerExt, URISchemeRequest, URISchemeRequestExt,
    URISchemeResponse, URISchemeResponseExt, UserContentManager, UserContentManagerExt, WebContext,
    WebContextExt, WebView, WebViewExt, WebsiteDataManager,
};

type Events = mpsc::UnboundedSender<Result<Value, String>>;

pub(super) async fn restore(
    manager: &DictionaryManager,
    app: &AppHandle,
    overlay_data: &Path,
    extension: &LoadedExtension,
    destination: &Path,
) -> Result<Value, String> {
    let data = overlay_data.join("tauri-webview");
    std::fs::create_dir_all(&data).map_err(|e| e.to_string())?;
    let assets = Arc::new(Assets::default());
    assets.mount("snapshot", destination)?;
    let origin = extension.base.clone();
    let (events, mut updates) = mpsc::unbounded_channel();
    let (lifetime, closed) = oneshot::channel::<()>();
    app.run_on_main_thread(move || {
        match create_page(&data, &origin, assets, &events) {
            Ok(page) => {
                // Keep the non-Send GTK object on the main thread. Dropping
                // the request on any exit path also releases the page.
                glib::MainContext::default().spawn_local(async move {
                    let _ = closed.await;
                    page.stop_loading();
                });
            }
            Err(error) => {
                let _ = events.send(Err(error));
            }
        }
    })
    .map_err(|e| e.to_string())?;

    loop {
        // A heartbeat reports that the page is alive even if a transaction
        // takes a long time. There is no timeout on the size of the transfer.
        let state = tokio::time::timeout(Duration::from_secs(60), updates.recv())
            .await
            .map_err(|_| "WebKit stopped reporting dictionary import progress")?
            .ok_or("WebKit closed the dictionary import page")??;
        if let Some(result) = manager.import_status(app, extension, state)? {
            drop(lifetime);
            return Ok(result);
        }
    }
}

fn create_page(
    data: &Path,
    origin: &str,
    assets: Arc<Assets>,
    events: &Events,
) -> Result<WebView, String> {
    let mut builder = glib::Object::builder::<WebsiteDataManager>()
        .property("base-data-directory", data.to_string_lossy().as_ref())
        .property("base-cache-directory", data.to_string_lossy().as_ref());
    // WebKitGTK 2.42 added this construct-only property. Its default 1 GiB
    // per origin is too small for large Yomitan libraries. Limit just this
    // local importer to 15% of the volume and leave other views unchanged.
    if glib::object::ObjectClass::from_type(WebsiteDataManager::static_type())
        .is_some_and(|class| class.find_property("origin-storage-ratio").is_some())
    {
        builder = builder.property("origin-storage-ratio", 0.15f64);
    }
    let context = WebContext::builder()
        .website_data_manager(&builder.build())
        .build();
    let scheme = origin
        .split_once("://")
        .ok_or("Invalid dictionary origin")?
        .0;
    let security = context
        .security_manager()
        .ok_or("Missing WebKit security manager")?;
    security.register_uri_scheme_as_secure(scheme);
    security.register_uri_scheme_as_cors_enabled(scheme);

    // Only the built-in importer and its own snapshot are exposed here.
    // This view has no desktop IPC, extension scripts, or other asset mounts.
    let script = legacy_import_script(origin, false);
    let html = format!(
        r#"<!doctype html><meta charset="utf-8"><script>
        document.addEventListener('DOMContentLoaded', () => {{
            const report = state => window.webkit.messageHandlers.transfer.postMessage(JSON.stringify(state));
            try {{
                if (!(() => {{ {script} }})()) throw Error('Dictionary import page was not ready');
                const tick = () => report(globalThis.__GSM_TRANSFER__);
                tick();
                setInterval(tick, 500);
            }} catch (error) {{ report({{status:'failed',error:String(error)}}); }}
        }});
        </script>"#
    );
    context.register_uri_scheme(scheme, move |request| {
        let path = request.path().unwrap_or_default();
        if path == "/__gsm_migration__.html" {
            finish(
                request,
                200,
                "text/html; charset=utf-8",
                html.as_bytes().to_vec(),
            );
            return;
        }
        let request = request.clone();
        let assets = assets.clone();
        glib::MainContext::default().spawn_local(async move {
            let response = tauri::async_runtime::spawn_blocking(move || {
                let input = Request::builder()
                    .uri(format!("gsm://localhost/snapshot{path}"))
                    .body(Vec::new())
                    .ok()?;
                Some(assets.response(input))
            })
            .await;
            if let Ok(Some(response)) = response {
                let (parts, bytes) = response.into_parts();
                let mime = parts
                    .headers
                    .get("content-type")
                    .and_then(|s| s.to_str().ok())
                    .unwrap_or("application/octet-stream");
                finish(&request, parts.status.as_u16(), mime, bytes);
            } else {
                finish(&request, 500, "text/plain", Vec::new());
            }
        });
    });
    let messages = UserContentManager::new();
    let sender = events.clone();
    messages.connect_script_message_received(Some("transfer"), move |_, message| {
        let state = message
            .js_value()
            .ok_or_else(|| "Empty WebKit transfer status".to_string())
            .and_then(|value| serde_json::from_str(&value.to_string()).map_err(|e| e.to_string()));
        let _ = sender.send(state);
    });
    if !messages.register_script_message_handler("transfer") {
        return Err("Could not register WebKit transfer progress".into());
    }
    let page = WebView::builder()
        .web_context(&context)
        .user_content_manager(&messages)
        .build();
    let sender = events.clone();
    page.connect_load_failed(move |_, _, _, error| {
        let _ = sender.send(Err(format!("Loading dictionary import page: {error}")));
        true
    });
    let sender = events.clone();
    page.connect_web_process_terminated(move |_, reason| {
        let _ = sender.send(Err(format!("WebKit dictionary import stopped: {reason:?}")));
    });
    page.load_uri(&format!("{origin}/__gsm_migration__.html"));
    Ok(page)
}

fn finish(request: &URISchemeRequest, status: u16, mime: &str, data: Vec<u8>) {
    let bytes = glib::Bytes::from_owned(data);
    let stream = gio::MemoryInputStream::from_bytes(&bytes);
    let response = URISchemeResponse::new(&stream, bytes.len() as i64);
    response.set_content_type(mime);
    response.set_status(status.into(), None);
    request.finish_with_response(&response);
}
