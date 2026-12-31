//! Opt-in Windows compatibility check. See docs/MIGAKU_WEBVIEW2.md.
use super::{enable, evaluate, list, load};
use crate::dictionary_host::{apply_shared_webview_options, extension_id_for_directory, read_manifest};
use std::{
    fs,
    os::windows::fs::MetadataExt,
    path::{Path, PathBuf},
    time::Duration,
};
use tauri::{WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use webview2_com::{Microsoft::Web::WebView2::Win32::*, WebResourceRequestedEventHandler};
use windows::{
    core::{Interface, HSTRING, PWSTR},
    Win32::{Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT, UI::Shell::SHCreateMemStream},
};

const MIGAKU: &str = "lkhiljgmbeecmljiogckofcalncmfnfo";
const OVERLAY: &str = "http://gsm.localhost/overlay/index.html";
const FEED: &str = "http://127.0.0.1:7275/textfeed";
const OVERLAY_FIXTURE: &str =
    "<!doctype html><html lang=ja><meta charset=utf-8><p id=sample>今日は良い天気です。</p>";
const TEXT_FEED: &str = include_str!("../../../resources/web/templates/index.html");
const OFFLINE_ARGS: &str = concat!(
    "--disable-background-networking --mute-audio --disable-background-timer-throttling ",
    "--proxy-server=http://127.0.0.1:1 --proxy-bypass-list=<-loopback>",
);

// Loading a store installation in place can delete its _metadata files. Use
// independent files, even when the browser and temp directory share a volume.
fn copy_package(source: &Path, dest: &Path) -> std::io::Result<()> {
    let meta = fs::symlink_metadata(source)?;
    if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
        return Err(std::io::Error::other("Unexpected link in extension package"));
    }
    if meta.is_dir() {
        fs::create_dir(dest)?;
        for entry in fs::read_dir(source)? {
            let entry = entry?;
            if entry.file_name() != "_metadata" {
                copy_package(&entry.path(), &dest.join(entry.file_name()))?;
            }
        }
    } else {
        fs::copy(source, dest)?;
    }
    Ok(())
}

#[test]
fn staging_preserves_browser_metadata_and_locales() {
    let tmp = tempfile::tempdir().unwrap();
    let source = tmp.path().join("installed");
    let staged = tmp.path().join("staged");
    fs::create_dir_all(source.join("_metadata")).unwrap();
    fs::create_dir_all(source.join("_locales/en")).unwrap();
    fs::write(source.join("_metadata/verified_contents.json"), "{}").unwrap();
    fs::write(source.join("_locales/en/messages.json"), "{}").unwrap();
    copy_package(&source, &staged).unwrap();
    assert!(!staged.join("_metadata").exists());
    assert!(source.join("_metadata/verified_contents.json").is_file());
    assert_eq!(
        fs::read_to_string(staged.join("_locales/en/messages.json")).unwrap(),
        "{}"
    );
    fs::write(staged.join("_locales/en/messages.json"), "changed").unwrap();
    assert_eq!(
        fs::read_to_string(source.join("_locales/en/messages.json")).unwrap(),
        "{}"
    );
}

// Serve the packaged Text Feed and a minimal overlay in memory. Block live
// HTTP(S) requests, including those from the worker, and the page's WebSocket.
fn isolate(window: &WebviewWindow, profile: PathBuf) -> Result<(), String> {
    let (tx, rx) = std::sync::mpsc::channel();
    window
        .with_webview(move |view| unsafe {
            let install = || -> windows::core::Result<()> {
                let env = view.environment();
                let mut path = PWSTR::null();
                env.cast::<ICoreWebView2Environment7>()?
                    .UserDataFolder(&mut path)?;
                let actual = PathBuf::from(webview2_com::take_pwstr(path));
                let expected = fs::canonicalize(profile).ok();
                if expected.is_none() || fs::canonicalize(actual).ok() != expected {
                    return Err(windows::Win32::Foundation::E_ACCESSDENIED.into());
                }
                let mut version = PWSTR::null();
                env.BrowserVersionString(&mut version)?;
                println!("WebView2 {}", webview2_com::take_pwstr(version));
                let web = view.controller().CoreWebView2()?;
                web.Settings()?.SetAreDefaultScriptDialogsEnabled(false)?;
                for filter in ["http://*", "https://*"] {
                    web.cast::<ICoreWebView2_22>()?
                        .AddWebResourceRequestedFilterWithRequestSourceKinds(
                            &HSTRING::from(filter),
                            COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
                            COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL,
                        )?;
                }
                let handler = WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
                    let Some(args) = args else { return Ok(()) };
                    let mut uri = PWSTR::null();
                    args.Request()?.Uri(&mut uri)?;
                    let (status, reason, body) = match webview2_com::take_pwstr(uri).as_str() {
                        OVERLAY => (200, "OK", OVERLAY_FIXTURE),
                        FEED => (200, "OK", TEXT_FEED),
                        _ => (403, "Offline", "offline"),
                    };
                    let stream = SHCreateMemStream(Some(body.as_bytes()));
                    let response = env.CreateWebResourceResponse(
                        stream.as_ref(),
                        status,
                        &HSTRING::from(reason),
                        &HSTRING::from(concat!(
                            "Content-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\n",
                            "Content-Security-Policy: connect-src 'none'\r\n",
                        )),
                    )?;
                    args.SetResponse(&response)
                }));
                let mut token = 0;
                web.add_WebResourceRequested(&handler, &mut token)
            };
            let _ = tx.send(install().map_err(|e| e.to_string()));
        })
        .map_err(|e| e.to_string())?;
    rx.recv_timeout(Duration::from_secs(10))
        .map_err(|e| e.to_string())?
}

async fn visit(window: &WebviewWindow, url: &str, ready: &str) -> Result<(), String> {
    window.navigate(url.parse().unwrap()).map_err(|e| e.to_string())?;
    let script = format!("if (location.href.split('#')[0] !== '{url}') return false;\n{ready}");
    let mut last_error = None;
    let wait = async {
        loop {
            // Navigation can invalidate the preceding page's evaluation context.
            match evaluate(window, script.clone()).await {
                Ok(v) if v == true => break,
                result => last_error = result.err(),
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(15), wait)
        .await
        .map_err(|_| {
            format!(
                "{url} timed out: {}",
                last_error.unwrap_or_else(|| "page was not ready".into())
            )
        })?;
    println!("Verified {url}");
    Ok(())
}

async fn check(window: &WebviewWindow, package: &Path) -> Result<(), String> {
    let extension = load(window, package).await?;
    if extension["id"] != MIGAKU || extension["enabled"] != true {
        return Err(format!("Unexpected registration: {extension}"));
    }
    visit(
        window,
        OVERLAY,
        "return !!document.querySelector('#sample') && !!document.querySelector('#MigakuShadowDom');",
    )
    .await?;
    visit(
        window,
        FEED,
        r#"
        return !!document.getElementById('MigakuShadowDom') &&
            !!document.querySelector('.migaku-modal[role="dialog"]');
    "#,
    )
    .await?;
    let pages = format!("chrome-extension://{MIGAKU}/pages");
    visit(
        window,
        &format!("{pages}/menu/index.html"),
        r#"
        if (!document.querySelector('input[type=password]')) return false;
        const contexts = await chrome.runtime.getContexts({});
        return contexts.some(c => c.contextType === 'BACKGROUND') &&
            contexts.some(c => c.contextType === 'OFFSCREEN_DOCUMENT' &&
                c.documentUrl.endsWith('/pages/core-host/index.html'));
    "#,
    )
    .await?;
    visit(
        window,
        &format!("{pages}/card-creator/index.html"),
        "return chrome.runtime?.id === location.host && document.body?.innerText.trim().length > 0;",
    )
    .await?;
    visit(window, "about:blank", "return true;").await?;
    enable(window, MIGAKU.into(), false).await?;
    let extensions = list(window).await?;
    if !extensions
        .as_array()
        .is_some_and(|items| items.iter().any(|x| x["id"] == MIGAKU && x["enabled"] == false))
    {
        return Err("Migaku did not disable".into());
    }
    Ok(())
}

#[test]
#[ignore = "requires GSM_TEST_MIGAKU_DIR pointing to a trusted Migaku version folder"]
fn loads_migaku_in_isolated_webview() -> Result<(), Box<dyn std::error::Error>> {
    let source = PathBuf::from(std::env::var_os("GSM_TEST_MIGAKU_DIR").ok_or("Set GSM_TEST_MIGAKU_DIR")?);
    if !source.is_absolute() || std::env::var_os("WEBVIEW2_USER_DATA_FOLDER").is_some() {
        return Err("Use an absolute extension path and no WebView2 profile override".into());
    }
    let manifest = read_manifest(&source)?;
    if extension_id_for_directory(&source, &manifest, true) != MIGAKU {
        return Err("Expected the Migaku store extension".into());
    }
    let tmp = tempfile::Builder::new().prefix("gsm-migaku-").tempdir()?;
    let package = tmp.path().join("extension");
    let profile = tmp.path().join("profile");
    copy_package(&source, &package)?;
    println!("Testing Migaku {}", manifest["version"]);
    let mut context = tauri::generate_context!();
    context.config_mut().app.windows.clear();
    context.config_mut().app.with_global_tauri = false;
    let (tx, rx) = std::sync::mpsc::channel();
    let app = tauri::Builder::default()
        .any_thread()
        .setup(move |app| {
            let builder = WebviewWindowBuilder::new(
                app.handle(),
                "probe",
                WebviewUrl::External("about:blank".parse()?),
            );
            let window = apply_shared_webview_options(builder)
                .visible(false)
                .focused(false)
                .focusable(false)
                .skip_taskbar(true)
                .data_directory(profile.clone())
                .additional_browser_args(OFFLINE_ARGS)
                .on_navigation(|url| {
                    matches!(url.as_str(), "about:blank" | OVERLAY | FEED)
                        || (url.scheme() == "chrome-extension" && url.host_str() == Some(MIGAKU))
                })
                .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
                .on_download(|_, _| false)
                .build()?;
            isolate(&window, profile)?;
            tauri::async_runtime::spawn(async move {
                let result = tokio::time::timeout(Duration::from_secs(75), check(&window, &package))
                    .await
                    .unwrap_or_else(|_| Err("Migaku probe timed out".into()));
                let _ = tx.send(result);
                let _ = window.destroy();
            });
            Ok(())
        })
        .build(context)?;
    app.run_return(|_, _| {});
    // The browser process can briefly hold files open after the last view closes.
    for _ in 0..50 {
        if fs::remove_dir_all(tmp.path().join("profile")).is_ok() {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    tmp.close()?;
    rx.try_recv()??;
    Ok(())
}
